// The tmux sessions somora started on SSH resources, for the person: the
// web client's tmux app lists them beside the local ones and attaches to
// them over the resource's SSH connection. Only sessions with an origin
// count (somora started them there); nothing else on a resource is
// listed or opened. Agents reach remote sessions through the tmux tool
// with their own resource visibility; this is the person's view, who
// owns the configuration.

import type { Client } from 'ssh2';
import { getFreshConfig } from '../config/loader.ts';
import type { SshResource } from '../config/types.ts';
import { getConnection, remoteExec } from '../ssh/index.ts';
import { holdConnection } from '../ssh/pool.ts';
import { logger } from '../server/logger.ts';
import { listTmuxOrigins, type TmuxOrigin } from './origin-store.ts';
import { parseTmuxList, TMUX_LIST_FORMAT, type TmuxSessionInfo } from './list.ts';

/** In front of every tmux command on a resource: a non-interactive SSH
 *  shell on a Mac has no Homebrew in its PATH (/usr/bin:/bin:… only),
 *  so `tmux` was not found although it is installed. The usual install
 *  places are appended, so a tmux the shell finds itself still wins. */
export const REMOTE_PATH_PREFIX = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"; export PATH; ';

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The SSH resource of that name, as the person configured it. */
export async function personSshResource(target: string): Promise<SshResource | null> {
  const config = await getFreshConfig();
  const r = (config.resources as Record<string, { type?: string; externalOnly?: boolean } | undefined>)[target];
  if (!r || r.type !== 'ssh' || r.externalOnly) return null;
  return r as SshResource;
}

/** tmux on a resource, told the terminal speaks UTF-8. An SSH exec
 *  carries no locale (a Mac then runs in "C"): tmux would print the tabs
 *  of a list format as `_` and draw a coding agent's screen without its
 *  UTF-8 characters. */
export const REMOTE_TMUX = 'tmux -u';

export interface RemoteRun {
  (target: string, command: string, timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }>;
}

/** Run a command on a resource over its pooled SSH connection. */
const sshRun: RemoteRun = async (target, command, timeoutMs) => {
  const resource = await personSshResource(target);
  if (!resource) throw new Error(`'${target}' is not a configured SSH resource`);
  const conn = await getConnection(target, resource);
  const r = await remoteExec(conn, REMOTE_PATH_PREFIX + command, { timeoutMs });
  return { ok: r.code === 0, stdout: r.stdout, stderr: r.stderr };
};

export interface RemoteListing {
  sessions: TmuxSessionInfo[];
  /** Resources with somora sessions that could not be asked this time. */
  unreachable: Array<{ target: string; error: string }>;
}

/** How long one resource's listing is reused: the tmux app polls every
 *  5 s, a resource is asked at most this often. */
const CACHE_MS = 10_000;
let LIST_TIMEOUT_MS = 5_000;

/** Tests: a shorter time limit. */
export function setRemoteListTimeoutForTests(ms: number): void {
  LIST_TIMEOUT_MS = ms;
}
const cache = new Map<string, { at: number; result: { sessions: TmuxSessionInfo[] } | { error: string } }>();

/** Forget cached listings (tests; a session just started or ended). */
export function clearRemoteListCache(): void {
  cache.clear();
  inflight.clear();
  gone.clear();
}

/** How much later than its origin a session may have started and still
 *  be the one somora created: the origin is written right after create,
 *  but on the server's clock, the session's start on the resource's. */
export const ORIGIN_CLOCK_SLACK_MS = 60_000;

/** The session somora started under this origin, not one created later
 *  under the same name (by hand, after somora's had ended). */
export function isOriginsSession(createdEpoch: number | null, origin: TmuxOrigin): boolean {
  return createdEpoch === null || createdEpoch * 1000 <= Date.parse(origin.createdAt) + ORIGIN_CLOCK_SLACK_MS;
}

/** Origins whose session a resource said is gone (key + createdAt, so a
 *  session started anew under the same name counts again). A resource
 *  left with only such origins is not asked any more. In memory: after
 *  a restart each resource is asked once again. */
const gone = new Set<string>();
const goneKey = (o: TmuxOrigin) => `${o.target}/${o.name}@${o.createdAt}`;

const inflight = new Map<string, Promise<{ sessions: TmuxSessionInfo[] } | { error: string }>>();

/** One resource's sessions that somora started there. Callers at the
 *  same time share one question. */
function listTarget(target: string, origins: TmuxOrigin[], run: RemoteRun, fresh: boolean): Promise<{ sessions: TmuxSessionInfo[] } | { error: string }> {
  const hit = cache.get(target);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.result);
  const running = inflight.get(target);
  if (running) return running;
  const p = askTarget(target, origins, run).finally(() => inflight.delete(target));
  inflight.set(target, p);
  return p;
}

/** Resolve within `ms` or fail: a resource that is off (a sleeping
 *  laptop) would otherwise hold the listing for the whole SSH connect
 *  time. The connection attempt itself goes on in the background. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000}\u00a0s`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

async function askTarget(target: string, origins: TmuxOrigin[], run: RemoteRun): Promise<{ sessions: TmuxSessionInfo[] } | { error: string }> {
  let result: { sessions: TmuxSessionInfo[] } | { error: string };
  try {
    const r = await within(run(target, `${REMOTE_TMUX} list-sessions -F ${shQuote(TMUX_LIST_FORMAT)}`, LIST_TIMEOUT_MS), LIST_TIMEOUT_MS);
    if (!r.ok && !/no server running|no sessions/i.test(r.stderr)) {
      result = { error: r.stderr.trim().split('\n').pop() || 'tmux failed' };
    } else {
      const byName = new Map(origins.map((o) => [o.name, o]));
      const sessions = (r.ok ? parseTmuxList(r.stdout, byName) : [])
        .filter((s) => s.origin && isOriginsSession(s.createdEpoch, s.origin))
        .map((s) => ({ ...s, target }));
      const there = new Set(sessions.map((s) => s.name));
      for (const o of origins) if (!there.has(o.name)) gone.add(goneKey(o));
      result = { sessions };
    }
  } catch (err) {
    result = { error: (err as Error).message };
  }
  if ('error' in result) logger.debug({ msg: 'tmux.remote_list_failed', target, err: result.error });
  cache.set(target, { at: Date.now(), result });
  return result;
}

/** The sessions somora started on SSH resources that are still there,
 *  each with its `target`. Only resources with such sessions are asked,
 *  side by side, each with a short time limit. */
export async function listRemoteTmuxSessions(opts: { run?: RemoteRun; fresh?: boolean; target?: string; maxWaitMs?: number } = {}): Promise<RemoteListing> {
  const run = opts.run ?? sshRun;
  const byTarget = new Map<string, TmuxOrigin[]>();
  for (const o of listTmuxOrigins('remote')) {
    if (!o.target || (opts.target && o.target !== opts.target) || gone.has(goneKey(o))) continue;
    byTarget.set(o.target, [...(byTarget.get(o.target) ?? []), o]);
  }
  // maxWaitMs: a caller that must not wait long (a card) gets "no answer
  // yet"; the question goes on and fills the cache for the next look.
  const ask = (target: string, origins: TmuxOrigin[]) => {
    const p = listTarget(target, origins, run, Boolean(opts.fresh));
    return opts.maxWaitMs === undefined ? p : within(p, opts.maxWaitMs).catch((err: Error) => ({ error: err.message }));
  };
  const results = await Promise.all([...byTarget].map(async ([target, origins]) => [target, await ask(target, origins)] as const));
  const out: RemoteListing = { sessions: [], unreachable: [] };
  for (const [target, r] of results) {
    if ('error' in r) out.unreachable.push({ target, error: r.error });
    else out.sessions.push(...r.sessions);
  }
  return out;
}

/** A session's window size plus its status line on a resource: the
 *  client size that shows all of it. Null when tmux cannot say. */
export async function remoteFullViewSize(target: string, name: string, run: RemoteRun = sshRun): Promise<{ cols: number; rows: number } | null> {
  try {
    const r = await run(target, `${REMOTE_TMUX} display-message -p -t ${shQuote(`=${name}:`)} '#{window_width} #{window_height} #{status}'`, LIST_TIMEOUT_MS);
    if (!r.ok) return null;
    const [w, h, status] = r.stdout.trim().split(' ');
    const cols = Number(w);
    const rows = Number(h);
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) return null;
    const statusRows = status === 'off' ? 0 : status === 'on' ? 1 : Number(status) || 1;
    return { cols, rows: rows + statusRows };
  } catch {
    return null;
  }
}

/** A terminal attached to a remote tmux session: what the WebSocket
 *  bridge writes to, resizes and ends (the same shape as a local PTY). */
export interface RemoteTerm {
  write(s: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

/** `tmux attach-session` on the resource in an SSH PTY. A session somora
 *  created keeps its own size (`-f ignore-size`), as locally. The SSH
 *  connection is held while the terminal is open. */
export async function attachRemoteTmux(
  target: string,
  name: string,
  handlers: { onData(data: Buffer): void; onExit(reason: string, lost: boolean): void },
): Promise<RemoteTerm> {
  const resource = await personSshResource(target);
  if (!resource) throw new Error(`'${target}' is not a configured SSH resource`);
  const held = await holdConnection(target, resource);
  const client: Client = held.client;
  const command = `${REMOTE_PATH_PREFIX}exec ${REMOTE_TMUX} attach-session -d -f ignore-size -t ${shQuote(`=${name}`)}`;
  return new Promise<RemoteTerm>((resolve, reject) => {
    const opened = (err: Error | undefined, stream: import('ssh2').ClientChannel) => {
      if (err) {
        held.release();
        reject(err);
        return;
      }
      let ended = false;
      let exited = false;
      // `lost`: the SSH channel went away without tmux exiting (network,
      // the pool reconnecting): the session is still there, the client
      // should attach again rather than show it as ended.
      const end = (reason: string, lost: boolean) => {
        if (ended) return;
        ended = true;
        held.release();
        handlers.onExit(reason, lost);
      };
      stream.on('data', (d: Buffer) => handlers.onData(d));
      stream.stderr.on('data', (d: Buffer) => handlers.onData(d));
      stream.on('exit', (code: number | null) => {
        exited = true;
        end(`tmux exited (${code ?? 'signal'})`, false);
      });
      stream.on('close', () => end(exited ? 'tmux exited' : `connection to ${target} lost`, !exited));
      stream.on('error', (e: Error) => end(`ssh: ${e.message}`, true));
      resolve({
        write: (s) => {
          if (!ended) stream.write(s);
        },
        resize: (cols, rows) => {
          if (!ended) stream.setWindow(rows, cols, 0, 0);
        },
        kill: () => {
          try {
            stream.close();
          } catch {
            /* already closed */
          }
          end('closed', false);
        },
      });
    };
    try {
      client.exec(command, { pty: { term: 'xterm-256color', cols: 80, rows: 24 } }, opened);
    } catch (err) {
      // ssh2 throws at once when the connection is already gone.
      held.release();
      reject(err as Error);
    }
  });
}
