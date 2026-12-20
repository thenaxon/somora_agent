// Tools of claude-cli, codex-cli and the others run in processes of their
// own. A paired machine has one line, and the server holds it: a tool
// process opens its operations through the server, over a WebSocket on
// this machine (`/clients/relay`), signed in with the login key.

import { WebSocket } from 'ws';
import { clientKey, readKeyFile } from '../server/auth-key.ts';
import { loopbackFetch } from '../server/loopback-fetch.ts';
import { clientHub, type ClientHub, type ClientInfo } from './hub.ts';
import { Link, type Opener, type Operation } from './link.ts';
import { encodeData, decodeData, CHANNEL, type FromPeer, type Request, type ToPeer } from './protocol.ts';

function serverUrl(kind: 'http' | 'ws', path: string): string {
  const s = process.env.SOMORA_TLS === '1' ? 's' : '';
  return `${kind}${s}://${process.env.SOMORA_HOST || '127.0.0.1'}:${process.env.SOMORA_PORT || '18737'}${path}`;
}

// ── in the tool process ─────────────────────────────────────────────

interface Line {
  link: Link;
  /** The machine each new operation is for goes in here. */
  open(client: string): Opener;
}
let line: Line | null = null;

function connect(): Line {
  const key = readKeyFile() ?? clientKey();
  const ws = new WebSocket(serverUrl('ws', '/clients/relay'), { headers: key ? { authorization: `Bearer ${key}` } : {}, handshakeTimeout: 10_000 });
  // Sent once the line is up; the caller need not wait for that.
  let waiting: Array<string | Buffer> | null = [];
  const send = (d: string | Buffer) => (waiting ? void waiting.push(d) : ws.send(d));
  const link = new Link({ text: send, binary: send });
  // An idle line must not keep the process alive.
  const hold = () => {
    const socket = (ws as unknown as { _socket?: { ref(): void; unref(): void } })._socket;
    if (link.busy) socket?.ref();
    else socket?.unref();
  };
  let problem = '';
  ws.on('open', () => {
    const all = waiting!;
    waiting = null;
    for (const d of all) ws.send(d);
    hold();
  });
  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    if (isBinary) link.onBinary(raw);
    else link.onText(JSON.parse(raw.toString('utf8')) as FromPeer);
    hold();
  });
  ws.on('error', (err) => (problem = err.message));
  ws.on('close', () => {
    if (line === made) line = null;
    if (waiting) link.lost('no-server', problem || 'the connection was refused');
    else link.lost();
  });
  const made: Line = {
    link,
    open: (client) => ({
      open(request, handlers) {
        const at = waiting ? waiting.length : -1;
        const op = link.open({ ...request, client }, handlers);
        const first = at >= 0 ? waiting?.[at] : undefined;
        const id = typeof first === 'string' ? (JSON.parse(first) as { id?: number }).id : undefined;
        hold();
        return {
          ...op,
          cancel() {
            op.cancel();
            // Not sent yet: withdrawn whole, the machine never hears of it.
            if (waiting && id !== undefined) waiting = waiting.filter((d) => (typeof d === 'string' ? (JSON.parse(d) as { id?: number }).id : decodeData(d)?.id) !== id);
            hold();
          },
        };
      },
    }),
  };
  return made;
}

/** Where operations for this machine are opened, from any process. */
export function openerFor(client: string): Opener {
  const hub = clientHub();
  if (hub) return hub.at(client);
  return { open: (request, handlers) => (line ??= connect()).open(client).open(request, handlers) };
}

/** Every paired machine and whether it is connected, from any process. */
export async function clientInfos(): Promise<ClientInfo[]> {
  const hub = clientHub();
  if (hub) return hub.list();
  const res = await loopbackFetch(serverUrl('http', '/clients'));
  if (!res.ok) throw new Error(`the somora server answered with status ${res.status}`);
  return ((await res.json()) as { clients: ClientInfo[] }).clients;
}

// ── in the server ───────────────────────────────────────────────────

/** Hands on what a tool process asks for, under the numbers it chose. */
export function serveRelay(hub: ClientHub, ws: WebSocket): void {
  const running = new Map<number, Operation>();
  const answer = (m: FromPeer) => ws.send(JSON.stringify(m));
  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    if (isBinary) {
      const d = decodeData(raw);
      if (d?.channel === CHANNEL.input) running.get(d.id)?.input(d.data);
      return;
    }
    let m: ToPeer;
    try {
      m = JSON.parse(raw.toString('utf8')) as ToPeer;
    } catch {
      return;
    }
    if (typeof m.id !== 'number') return;
    const { id } = m;
    if (m.t === 'open') {
      if (running.has(id)) return;
      const { t: _t, id: _id, client, ...request } = m;
      running.set(
        id,
        hub.at(String(client)).open(request as unknown as Request, {
          onData: (channel, data) => ws.send(encodeData(id, channel, data)),
          onDone: (result) => {
            running.delete(id);
            answer({ t: 'done', id, result });
          },
          onFail: (err) => {
            running.delete(id);
            answer({ t: 'fail', id, code: err.code, message: err.message, ...(err.lastSeen ? { lastSeen: err.lastSeen } : {}) });
          },
        }),
      );
      return;
    }
    const op = running.get(id);
    if (m.t === 'end') op?.end();
    else if (m.t === 'resize') op?.resize(m.cols, m.rows);
    else if (m.t === 'cancel') {
      op?.cancel();
      running.delete(id);
    }
  });
  ws.on('error', () => undefined);
  // The process is gone: nobody waits for its operations any more.
  ws.on('close', () => {
    for (const op of running.values()) op.cancel();
    running.clear();
  });
}
