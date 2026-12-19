// Machines paired through the somora app (src/clients/protocol.ts):
// pair and remove one, see which are connected, and the two WebSockets —
// the app's own line, and the one tool processes use to reach a machine
// through this server.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { upgradeWebSocket } from '@hono/node-server';
import type { Context, Hono } from 'hono';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import type { ClientHub } from '../../clients/hub.ts';
import { serveRelay } from '../../clients/relay.ts';
import { DEVICE_HEADER } from '../../clients/store.ts';
import { editConfig } from '../../config/settings/config-file.ts';
import { MissCounter } from '../auth-key.ts';
import { isThisMachine } from '../browser-guard.ts';
import { logger } from '../logger.ts';
import { remoteOf } from '../sse-liveness.ts';

export interface ClientRoutesDeps {
  hub: ClientHub;
  /** The same reload as POST /config/reload. */
  reload: () => Promise<{ ok: boolean; error?: string }>;
  /** This server's own machine, in the app's way of telling machines apart. */
  ownMachine?: () => Promise<string | null>;
}

const PairBody = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/, 'a name has letters, digits, - and _ only'),
  /** See machineMark(). */
  machine: z.string().min(1),
  model: z.string().optional(),
  os: z.string().optional(),
  description: z.string().optional(),
  workspace: z.string().optional(),
});

/** How the app names a machine: a hash of its hardware number, which
 *  itself never leaves it. */
export function machineMark(hardwareNumber: string): string {
  return createHash('sha256').update(`somora-machine:${hardwareNumber.trim().toUpperCase()}`).digest('hex');
}

async function readOwnMachine(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;
  const { stdout } = await promisify(execFile)('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 5_000 }).catch(() => ({ stdout: '' }));
  const uuid = /"IOPlatformUUID" = "([^"]+)"/.exec(stdout)?.[1];
  return uuid ? machineMark(uuid) : null;
}

/** An address inside the Tailscale network, whose traffic is encrypted. */
export function isTailscaleAddress(ip: string): boolean {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip);
  return m ? Number(m[1]) >= 64 && Number(m[1]) <= 127 : ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

/** Commands and files travel only where nobody can read or change them
 *  on the way. */
function isPrivate(c: Context): boolean {
  if (new URL(c.req.url).protocol === 'https:') return true;
  const ip = remoteOf(c)?.ip ?? '';
  return isThisMachine(ip) || isTailscaleAddress(ip);
}

class NameTaken extends Error {
  readonly suggestion: string;
  constructor(name: string, resources: Record<string, unknown>) {
    super(name === 'local' ? 'The name "local" stands for the server itself.' : `There is already a machine named "${name}".`);
    let n = 2;
    while (resources[`${name}-${n}`]) n++;
    this.suggestion = name === 'local' ? 'mac' : `${name}-${n}`;
  }
}

const NOT_PRIVATE = {
  error: 'This connection is not encrypted, so this Mac cannot be used by agents over it. Connect with https://, over Tailscale, or to a server on this Mac.',
  kind: 'not-encrypted',
};

export function registerClientRoutes(app: Hono, { hub, reload, ownMachine = readOwnMachine }: ClientRoutesDeps): void {
  const misses = new MissCounter();

  app.get('/clients', async (c) => c.json({ clients: await hub.list() }));

  app.post('/clients', async (c) => {
    if (!isPrivate(c)) return c.json(NOT_PRIVATE, 400);
    const parsed = PairBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, 400);
    const { name, description, workspace, ...about } = parsed.data;
    if (about.machine === (await ownMachine())) {
      return c.json({ error: 'The somora server runs on this Mac. Agents already work here, with the target "local".', kind: 'same-machine' }, 409);
    }
    let made: { id: string; secret: string; undo: () => void } | undefined;
    let again: string | undefined;
    try {
      // Looked up and written in one go, or two machines could get the
      // same name.
      await editConfig(({ resources }) => {
        const there = resources[name];
        // This very machine paired before under this name: it gets a new
        // secret. Anything else of that name stays as it is.
        again = there?.type === 'client' && hub.store.get(there.id)?.machine === about.machine ? there.id : undefined;
        if (name === 'local' || (there && !again)) throw new NameTaken(name, resources);
        made = hub.store.add(about, again);
        const texts = Object.entries({ description, workspace }).filter(([, v]) => v !== undefined);
        if (again) return texts.map(([field, value]) => ({ path: ['resources', name, field], value, lists: [false, false, false] }));
        return [{ path: ['resources', name], value: { type: 'client', id: made.id, ...Object.fromEntries(texts.filter(([, v]) => v)) }, lists: [false, false] }];
      }, 'client paired');
    } catch (err) {
      if (err instanceof NameTaken) return c.json({ error: err.message, kind: 'name-taken', suggestion: err.suggestion }, 409);
      logger.warn({ msg: 'client.pair_failed', name, err: (err as Error).message });
      made?.undo();
      return c.json({ error: (err as Error).message }, 500);
    }
    const { id, secret } = made!;
    if (again) hub.disconnect(again);
    const reloaded = await reload();
    logger.info({ msg: 'client.paired', id, name, again: !!again, model: about.model, reload: reloaded.ok });
    return c.json({ id, secret, name }, 201);
  });

  app.delete('/clients/:id', async (c) => {
    const id = c.req.param('id');
    // First the line, then config.yaml: the access ends even when that
    // file cannot be written.
    try {
      if (!hub.remove(id)) return c.json({ error: `no paired machine '${id}'` }, 404);
    } catch (err) {
      return c.json({ error: `The pairing could not be removed: ${(err as Error).message}` }, 500);
    }
    logger.info({ msg: 'client.removed', id });
    try {
      await editConfig(
        ({ resources }) =>
          Object.entries(resources)
            .filter(([, r]) => r.type === 'client' && r.id === id)
            .map(([name]) => ({ path: ['resources', name], remove: true as const, lists: [false, false] })),
        'client removed',
      );
    } catch (err) {
      return c.json({ error: `The access is closed, but its entry is still in config.yaml: ${(err as Error).message}` }, 500);
    }
    await reload();
    return c.json({ ok: true });
  });

  // The app's line. Its own secret opens this and nothing else, so the
  // login key is not asked for here (routes/auth.ts).
  app.get(
    '/clients/connect',
    async (c, next) => {
      const ip = remoteOf(c)?.ip ?? 'unknown';
      const local = isThisMachine(ip);
      if (!isPrivate(c)) return c.json(NOT_PRIVATE, 400);
      if (!local && misses.blocked(ip)) return c.json({ error: 'too many wrong secrets from this address — wait a minute', kind: 'auth' }, 429);
      if (!hub.store.accepts(c.req.header(DEVICE_HEADER))) {
        if (!local) misses.miss(ip);
        logger.warn({ msg: 'client.refused', ip });
        return c.json({ error: 'This Mac is not paired with this server (any more).', kind: 'auth' }, 401);
      }
      return next();
    },
    upgradeWebSocket((c) => {
      const id = hub.store.accepts(c.req.header(DEVICE_HEADER));
      return {
        onOpen(_evt, ws) {
          const raw = ws.raw as WebSocket | undefined;
          if (id && raw) hub.attach(id, raw);
          else ws.close(1011, 'not paired');
        },
      };
    }),
  );

  // For somora's own tool processes, which run on this machine. Behind
  // the login key like everything else.
  app.get(
    '/clients/relay',
    async (c, next) => (isThisMachine(remoteOf(c)?.ip ?? '') ? next() : c.json({ error: 'only for somora on this machine' }, 403)),
    upgradeWebSocket(() => ({
      onOpen(_evt, ws) {
        const raw = ws.raw as WebSocket | undefined;
        if (raw) serveRelay(hub, raw);
      },
    })),
  );
}
