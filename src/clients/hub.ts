// The paired machines connected to this server right now. Lives in the
// server process only; tool processes ask it through relay.ts.

import type { WebSocket } from 'ws';
import { getFreshConfig } from '../config/loader.ts';
import { logger } from '../server/logger.ts';
import { fingerprint, knownFingerprint } from '../ssh/known-hosts.ts';
import { Link, failed, type Operation, type OperationHandlers, type Opener } from './link.ts';
import { ALLOWS, DEAD_MS, LinkError, PING_MS, PROTOCOL, type Allows, type FromPeer, type Hello, type Request } from './protocol.ts';
import { ClientStore } from './store.ts';

/** Why the server ends a line; the app acts on the number. */
export const CLOSE = { replaced: 4001, removed: 4004, protocol: 4010, dead: 4000 } as const;

export interface ClientInfo {
  id: string;
  /** The resource's name; null when config.yaml has no entry for it. */
  name: string | null;
  connected: boolean;
  paused: boolean;
  allows: Allows | null;
  /** Its windows too (Hello.screen); null when not known. */
  screen: boolean | null;
  model: string | null;
  os: string | null;
  app: string | null;
  pairedAt: string;
  lastSeen: string | null;
  /** SSH resources that are the same machine. */
  sameMachineAs: string[];
}

interface Device {
  ws: WebSocket;
  link: Link;
  hello: Hello;
  name: string;
  seenAt: number;
  timer: NodeJS.Timeout;
}

/** The resource with this id, as config.yaml has it now. */
async function nameOf(id: string): Promise<string | null> {
  const { resources } = await getFreshConfig();
  return Object.entries(resources).find(([, r]) => r.type === 'client' && r.id === id)?.[0] ?? null;
}

const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function helloOf(m: unknown): Hello | null {
  const h = m as Partial<Hello> | null;
  if (h?.t !== 'hello' || typeof h.protocol !== 'number') return null;
  if (h.protocol !== PROTOCOL) return h as Hello;
  const texts = [h.app, h.home, h.user, h.host, h.os].every((x) => typeof x === 'string');
  const screen = h.screen === undefined || typeof h.screen === 'boolean';
  return texts && screen && h.home!.startsWith('/') && ALLOWS.includes(h.allows!) && typeof h.paused === 'boolean' && isStringList(h.programs) && isStringList(h.hostKeys) ? (h as Hello) : null;
}

export class ClientHub {
  readonly store: ClientStore;
  private readonly devices = new Map<string, Device>();

  constructor(store = new ClientStore()) {
    this.store = store;
  }

  /** The app behind `ws` proved to be machine `id`. It speaks first. */
  attach(id: string, ws: WebSocket): void {
    let device: Device | null = null;
    let greeting = false;
    const secret = this.store.get(id)?.secretHash;
    const early = setTimeout(() => ws.terminate(), 10_000);

    const greet = async (m: unknown) => {
      const hello = helloOf(m);
      if (!hello || hello.protocol !== PROTOCOL) {
        ws.close(CLOSE.protocol, hello ? `this somora speaks version ${PROTOCOL} of the protocol, the app ${hello.protocol}` : 'not a hello');
        return;
      }
      const name = await nameOf(id);
      if (ws.readyState !== ws.OPEN) return;
      const known = this.store.get(id);
      if (!name || !known) {
        ws.close(CLOSE.removed, 'this machine is not in config.yaml any more');
        return;
      }
      if (known.secretHash !== secret) {
        ws.close(CLOSE.replaced, 'paired again');
        return;
      }
      const old = this.devices.get(id);
      if (old) this.drop(id, old, CLOSE.replaced, 'connected again from elsewhere');
      clearTimeout(early);
      const link = new Link({ text: (d) => ws.send(d), binary: (d) => ws.send(d) });
      device = { ws, link, hello, name, seenAt: Date.now(), timer: setInterval(() => void this.tick(id), PING_MS) };
      this.devices.set(id, device);
      this.remember(id, {
        lastSeen: new Date().toISOString(),
        app: hello.app,
        os: hello.os,
        allows: hello.allows,
        hostKeys: hello.hostKeys.map((k) => fingerprint(Buffer.from(k, 'base64'))),
      });
      ws.send(JSON.stringify({ t: 'welcome', protocol: PROTOCOL, name }));
      logger.info({ msg: 'client.connected', id, name, app: hello.app, allows: hello.allows, screen: hello.screen ?? null, paused: hello.paused });
    };

    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (device) device.seenAt = Date.now();
      if (isBinary) {
        device?.link.onBinary(raw);
        return;
      }
      let m: { t?: string } & Record<string, unknown>;
      try {
        m = JSON.parse(raw.toString('utf8')) as typeof m;
      } catch {
        return;
      }
      if (!device) {
        if (greeting) return;
        greeting = true;
        greet(m).catch((err) => {
          logger.warn({ msg: 'client.greeting_failed', id, err: (err as Error).message });
          ws.terminate();
        });
        return;
      }
      if (m.t === 'state' && ALLOWS.includes(m.allows as Allows) && typeof m.paused === 'boolean' && (m.screen === undefined || typeof m.screen === 'boolean')) {
        const { screen: _old, ...before } = device.hello;
        device.hello = { ...before, allows: m.allows as Allows, paused: m.paused, ...(typeof m.screen === 'boolean' ? { screen: m.screen } : {}) };
        this.remember(id, { allows: m.allows as Allows });
        logger.info({ msg: 'client.state', id, name: device.name, allows: m.allows, screen: m.screen ?? null, paused: m.paused });
        return;
      }
      device.link.onText(m as unknown as FromPeer);
    });
    ws.on('pong', () => {
      if (device) device.seenAt = Date.now();
    });
    ws.on('ping', () => {
      if (device) device.seenAt = Date.now();
    });
    ws.on('error', () => undefined);
    ws.on('close', () => {
      clearTimeout(early);
      if (device) this.gone(id, device);
    });
  }

  /** Every 25 s: still there, still in the configuration, still that name? */
  private async tick(id: string): Promise<void> {
    const d = this.devices.get(id);
    if (!d) return;
    if (Date.now() - d.seenAt > DEAD_MS) {
      this.drop(id, d, CLOSE.dead, 'no answer');
      return;
    }
    d.ws.ping();
    const name = await nameOf(id).catch(() => d.name);
    if (this.devices.get(id) !== d) return;
    if (!name) this.drop(id, d, CLOSE.removed, 'this machine is not in config.yaml any more');
    else if (name !== d.name) {
      d.name = name;
      d.ws.send(JSON.stringify({ t: 'name', name }));
    }
  }

  /** What is nice to know later; a full disk must not end the line. */
  private remember(id: string, change: Parameters<ClientStore['update']>[1]): void {
    try {
      this.store.update(id, change);
    } catch (err) {
      logger.warn({ msg: 'client.not_remembered', id, err: (err as Error).message });
    }
  }

  private gone(id: string, d: Device): void {
    clearInterval(d.timer);
    if (this.devices.get(id) === d) {
      this.devices.delete(id);
      this.remember(id, { lastSeen: new Date(d.seenAt).toISOString() });
      logger.info({ msg: 'client.disconnected', id, name: d.name });
    }
    d.link.lost();
  }

  private drop(id: string, d: Device, code: number, reason: string): void {
    this.gone(id, d);
    d.ws.close(code, reason);
    // A machine that is asleep never answers the goodbye.
    setTimeout(() => d.ws.terminate(), 2_000).unref();
  }

  /** Ends the pairing: the line closes at once and the secret is void.
   *  Throws, with everything as before, when that cannot be stored. */
  remove(id: string): boolean {
    const there = this.store.remove(id);
    const d = this.devices.get(id);
    if (d) this.drop(id, d, CLOSE.removed, 'removed in somora');
    return there;
  }

  /** The machine got a new secret; whoever holds the old one is out. */
  disconnect(id: string): void {
    const d = this.devices.get(id);
    if (d) this.drop(id, d, CLOSE.replaced, 'paired again');
  }

  at(id: string): Opener {
    return {
      open: (request: Request, handlers: OperationHandlers): Operation => {
        const d = this.devices.get(id);
        return d ? d.link.open(request, handlers) : failed(handlers, new LinkError('not-connected', 'not connected', this.store.get(id)?.lastSeen));
      },
    };
  }

  async list(): Promise<ClientInfo[]> {
    const { resources } = await getFreshConfig();
    const names = new Map<string, string>();
    const ssh: Array<{ name: string; key: string }> = [];
    for (const [name, r] of Object.entries(resources)) {
      if (r.type === 'client') names.set(r.id, name);
      else {
        const key = r.hostKey ?? knownFingerprint(name);
        if (key) ssh.push({ name, key });
      }
    }
    return this.store.ids().map((id) => {
      const rec = this.store.get(id)!;
      const d = this.devices.get(id);
      return {
        id,
        name: names.get(id) ?? null,
        connected: !!d,
        paused: d?.hello.paused ?? false,
        allows: d?.hello.allows ?? rec.allows ?? null,
        screen: d?.hello.screen ?? null,
        model: rec.model ?? null,
        os: rec.os ?? null,
        app: rec.app ?? null,
        pairedAt: rec.pairedAt,
        lastSeen: d ? new Date(d.seenAt).toISOString() : (rec.lastSeen ?? null),
        sameMachineAs: ssh.filter((s) => rec.hostKeys?.includes(s.key)).map((s) => s.name),
      };
    });
  }

  shutdown(): void {
    for (const [id, d] of [...this.devices]) this.drop(id, d, 1001, 'somora is stopping');
  }
}

let hub: ClientHub | null = null;

/** The server process calls this once; tool processes never do. */
export function startClientHub(store?: ClientStore): ClientHub {
  hub = new ClientHub(store);
  return hub;
}

export function clientHub(): ClientHub | null {
  return hub;
}
