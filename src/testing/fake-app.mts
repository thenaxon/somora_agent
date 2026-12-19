// The app's side of a paired machine, for tests: does on this machine,
// below one folder, what the real app does on a Mac. Small on purpose;
// what it refuses and when is the part that has to be right.

import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { WebSocket } from 'ws';
import { CHANNEL, PIECE, decodeData, encodeData, type Allows, type Hello, type ToPeer } from '../clients/protocol.ts';

export interface FakeApp {
  ws: WebSocket;
  /** Resolves with the name the server knows it by, or rejects with why not. */
  ready: Promise<string>;
  closed: Promise<{ code: number; reason: string }>;
  /** Every operation asked for, as it came. */
  asked: Array<Record<string, unknown>>;
  set(allows: Allows, paused: boolean): void;
}

export function fakeApp(url: string, device: string, home: string, hello: Partial<Hello> = {}, helloAfter: Promise<unknown> = Promise.resolve()): FakeApp {
  const ws = new WebSocket(url, { headers: { 'x-somora-device': device } });
  let allows: Allows = hello.allows ?? 'files and commands';
  let paused = hello.paused ?? false;
  const asked: FakeApp['asked'] = [];
  const inputs = new Map<number, Buffer[]>();
  const commands = new Map<number, ChildProcess>();
  const send = (m: unknown) => ws.send(JSON.stringify(m));
  const data = (id: number, channel: number, d: Buffer) => {
    for (let at = 0; at < d.byteLength; at += PIECE) ws.send(encodeData(id, channel, d.subarray(at, at + PIECE)));
  };
  const kill = (c: ChildProcess) => {
    try {
      process.kill(-c.pid!, 'SIGKILL');
    } catch {
      /* gone */
    }
  };

  async function perform(m: Record<string, any> & { id: number }): Promise<unknown> {
    switch (m.op) {
      case 'info':
        return { home, user: 'ada', host: 'fake', os: 'macOS 27', uptime: 'up 1 day' };
      case 'stat': {
        const s = await fs.stat(m.path);
        return { size: s.size, mtime: Math.floor(s.mtimeMs / 1000), mode: s.mode };
      }
      case 'realpath':
        return fs.realpath(m.path);
      case 'list':
        return Promise.all(
          (await fs.readdir(m.path)).map(async (name) => {
            const s = await fs.lstat(`${m.path}/${name}`);
            return { name, size: s.size, mtime: Math.floor(s.mtimeMs / 1000), mode: s.mode };
          }),
        );
      case 'read':
        data(m.id, CHANNEL.output, await fs.readFile(m.path));
        return null;
      case 'mkdir':
        await fs.mkdir(m.path, { recursive: true });
        return null;
      case 'write': {
        const content = Buffer.concat(inputs.get(m.id)!);
        if (m.mode === 'append') await fs.appendFile(m.path, content);
        else await fs.writeFile(m.path, content, m.mode === 'create' ? { flag: 'wx' } : {});
        if (m.permissions !== undefined) await fs.chmod(m.path, m.permissions);
        return null;
      }
      case 'search':
        return run(m, 'rg', m.pattern === undefined ? ['--files', '--', m.path] : ['--json', '--regexp', m.pattern, '--', m.path], undefined);
      case 'run':
        return run(m, 'sh', ['-c', m.command], m.cwd);
      default:
        throw Object.assign(new Error(`unknown operation ${m.op}`), { code: 'unknown-operation' });
    }
  }

  function run(m: Record<string, any> & { id: number }, program: string, args: string[], cwd: string | undefined): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = spawn(program, args, { cwd: cwd ?? home, detached: true });
      commands.set(m.id, child);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        kill(child);
      }, m.timeoutMs ?? 2 ** 31 - 1);
      child.stdout.on('data', (d: Buffer) => data(m.id, CHANNEL.output, d));
      child.stderr.on('data', (d: Buffer) => data(m.id, CHANNEL.errors, d));
      child.on('error', reject);
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (commands.delete(m.id)) resolve({ code, signal, truncated: false, ...(timedOut ? { ended: 'timeout' } : {}) });
      });
    });
  }

  function answer(m: Record<string, any> & { id: number }): void {
    perform(m).then(
      (result) => send({ t: 'done', id: m.id, result }),
      (err) => send({ t: 'fail', id: m.id, code: err.code ?? 'failed', message: err.message }),
    );
  }

  function refusal(op: string): string | null {
    if (op === 'info') return null;
    if (paused) return 'paused';
    if (allows === 'nothing') return 'nothing-allowed';
    return op === 'run' && allows === 'files' ? 'files-only' : null;
  }

  function stopCommands(code: string): void {
    for (const [id, child] of commands) {
      commands.delete(id);
      kill(child);
      send({ t: 'fail', id, code });
    }
  }

  const ready = new Promise<string>((resolve, reject) => {
    ws.on('open', () => void helloAfter.then(() => send({ t: 'hello', protocol: 1, app: '0.4', home, user: 'ada', host: 'fake', os: 'macOS 27', programs: [], hostKeys: [], ...hello, allows, paused })));
    ws.on('unexpected-response', (_req, res) => {
      reject(new Error(`status ${res.statusCode}`));
      ws.terminate();
    });
    ws.on('error', reject);
    ws.on('close', (code, reason) => {
      for (const c of commands.values()) kill(c);
      commands.clear();
      reject(new Error(`closed ${code} ${reason.toString()}`));
    });
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (isBinary) {
        const d = decodeData(raw)!;
        inputs.get(d.id)?.push(Buffer.from(d.data));
        return;
      }
      const m = JSON.parse(raw.toString()) as ToPeer | { t: 'welcome'; name: string } | { t: 'name'; name: string };
      if (m.t === 'welcome') resolve(m.name);
      else if (m.t === 'open') {
        asked.push(m as never);
        const no = refusal(m.op);
        if (no) send({ t: 'fail', id: m.id, code: no });
        else if (m.op === 'write') {
          inputs.set(m.id, []);
          pending.set(m.id, m as never);
        } else answer(m as never);
      } else if (m.t === 'end') {
        const w = pending.get(m.id);
        pending.delete(m.id);
        if (w) answer(w);
      } else if (m.t === 'cancel') {
        const c = commands.get(m.id);
        commands.delete(m.id);
        if (c) kill(c);
      }
    });
  });
  const pending = new Map<number, Record<string, any> & { id: number }>();
  ready.catch(() => undefined);
  return {
    ws,
    ready,
    asked,
    closed: new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }))),
    set(a, p) {
      allows = a;
      paused = p;
      send({ t: 'state', allows, paused });
      if (paused || allows !== 'files and commands') stopCommands('stopped');
    },
  };
}
