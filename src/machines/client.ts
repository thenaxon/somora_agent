// A machine paired through the somora app (resources with `type:
// client`). The app connects to the server and does what is asked over
// that line (src/clients/); this is the asking side, and the one place
// that turns a refusal into the text an agent reads.

import type { ClientResource } from '../config/types.ts';
import { clientInfos, openerFor } from '../clients/relay.ts';
import type { Opener, Operation } from '../clients/link.ts';
import { CHANNEL, LinkError, type Request } from '../clients/protocol.ts';
import { visibleResourcesForAgentFresh } from '../tools/resources/visibility.ts';
import type { DirEntry, FileStat, JobFiles, JobStatus, Machine, MachineFiles, MachineJobs, MachineTerminal, RunResult, TerminalHandlers } from './types.ts';

/** Who asks, shown and noted down on the machine. */
export interface Caller {
  agent: string;
  session?: string;
}

export interface MachineInfo {
  home: string;
  user: string;
  host: string;
  os: string;
  uptime: string;
}

const DEFAULT_MAX_OUTPUT = 256 * 1024;
/** How long the server waits beyond the time limit the app keeps. */
const GRACE_MS = 15_000;
/** File operations have no limit of their own; one that takes this long hangs. */
const FILE_LIMIT_MS = 120_000;

/** `14:02`, with the date when that was another day. */
export function clock(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}

/** The refusal in words. `during`: what was going on when it ended. */
async function explain(err: LinkError, name: string, caller: Caller, request: Request): Promise<Error> {
  const command = request.op === 'run' || request.op === 'job-start';
  const say = (text: string, code?: number) => Object.assign(new Error(text), code === undefined ? {} : { code });
  const nothing = command ? 'Nothing was run.' : 'Nothing was done.';
  switch (err.code) {
    case 'not-connected': {
      const seen = err.lastSeen ? `last seen ${clock(err.lastSeen)}` : 'never seen yet';
      return say(`'${name}' is not connected (${seen}). ${nothing}${await otherWay(name, caller)}`);
    }
    case 'no-server':
      return say(`'${name}' could not be reached: no connection to the somora server (${err.message}). ${nothing}`);
    case 'paused':
      return say(`Agent access to '${name}' is paused on that Mac. ${nothing}`);
    case 'files-only':
      return say(`'${name}' allows files only, not commands. The person can change this in the somora app on that Mac.`);
    case 'nothing-allowed':
      return say(`'${name}' does not let agents do anything right now. The person can change this in the somora app on that Mac.`);
    case 'stopped':
      return say(`The person paused or narrowed agent access to '${name}' while the ${command ? 'command ran' : 'operation ran'}, and it was stopped. It may have run partly.`);
    case 'lost':
    case 'no-answer':
      if (request.op === 'job-start') {
        return say(
          `The connection to '${name}' broke before it confirmed the background command. It may be running there all the same; check before you start it again.`,
        );
      }
      if (err.code === 'no-answer') {
        return say(`'${name}' did not answer in time.${command ? ' The command may have run partly; check before you run it again.' : request.op === 'write' ? ' The file may have been written; read it before you write again.' : ''}`);
      }
      return say(
        command
          ? `The connection to '${name}' was lost while the command ran. It may have run partly; check before you run it again.`
          : `The connection to '${name}' was lost before the answer came.${request.op === 'write' ? ' The file may have been written; read it before you write again.' : ''}`,
      );
    case 'app-files':
      return say(`That folder on '${name}' belongs to the somora app and is closed to agents.`);
    case 'no-job':
      return Object.assign(say(`'${name}' does not know this background command.`), { noJob: true });
    case 'unknown-operation':
      return say(`The somora app on '${name}' is too old for this. ${nothing} It needs an update there.`);
    case 'ENOENT':
      return command ? say(`No such folder on '${name}': ${String(request.cwd ?? '')}. Nothing was run.`) : say(`No such file or folder on '${name}': ${String(request.path ?? '')}`, 2);
    default:
      return say(`${name}: ${err.message}`);
  }
}

/** The same machine under another name, when this agent may use it. */
async function otherWay(name: string, caller: Caller): Promise<string> {
  try {
    const info = (await clientInfos()).find((c) => c.name === name);
    if (!info?.sameMachineAs.length) return '';
    const visible = new Set((await visibleResourcesForAgentFresh(caller.agent)).map((v) => v.name));
    const others = info.sameMachineAs.filter((n) => visible.has(n));
    return others.length ? ` The same machine is also configured as ${others.map((n) => `'${n}'`).join(' and ')}, over SSH.` : '';
  } catch {
    return '';
  }
}

/** A command the machine knows nothing of is over, however it ended. */
const unknownJob =
  <T>(over: T) =>
  (err: unknown): T => {
    if ((err as { noJob?: boolean }).noJob) return over;
    throw err;
  };

interface Answer<T> {
  result: T;
  output: Buffer;
  errors: Buffer;
}

/** One operation from start to end. */
function ask<T>(to: Opener, name: string, caller: Caller, request: Request, opts: { input?: Buffer; limitMs?: number } = {}): Promise<Answer<T>> {
  return new Promise<Answer<T>>((resolve, reject) => {
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    const fail = (err: LinkError) => {
      clearTimeout(timer);
      void explain(err, name, caller, request).then(reject);
    };
    const timer = setTimeout(() => {
      op.cancel();
      fail(new LinkError('no-answer'));
    }, opts.limitMs ?? FILE_LIMIT_MS);
    const op: Operation = to.open(request, {
      onData: (channel, data) => void (channel === CHANNEL.errors ? errors : output).push(data),
      onDone: (result) => {
        clearTimeout(timer);
        resolve({ result: result as T, output: Buffer.concat(output), errors: Buffer.concat(errors) });
      },
      onFail: fail,
    });
    if (opts.input) {
      op.input(opts.input);
      op.end();
    }
  });
}

interface Ran {
  code?: number;
  signal?: string;
  truncated: boolean;
  /** Why the app did not wait for the output to end. */
  ended?: 'timeout' | 'held-open';
}

export function clientMachine(name: string, resource: ClientResource, caller: Caller, to: Opener = openerFor(resource.id)): Machine & { info(): Promise<MachineInfo> } {
  const who = { agent: caller.agent, ...(caller.session ? { session: caller.session } : {}) };
  const request = (op: Request['op'], params: Record<string, unknown> = {}): Request => ({ ...params, op, ...who });
  const one = async <T>(op: Request['op'], params: Record<string, unknown>, input?: Buffer): Promise<T> => (await ask<T>(to, name, caller, request(op, params), input ? { input } : {})).result;

  const running = async (req: Request, timeoutMs: number): Promise<RunResult> => {
    const start = Date.now();
    const { result, output, errors } = await ask<Ran>(to, name, caller, req, { limitMs: timeoutMs + GRACE_MS });
    const ms = Date.now() - start;
    let stderr = errors.toString('utf8');
    if (result.ended === 'timeout') {
      stderr += `\n[somora] command exceeded ${timeoutMs}ms — stopped after ${ms}ms, together with the processes it had started.`;
    } else if (result.ended === 'held-open') {
      stderr +=
        `\n[somora] the command exited (code ${result.code ?? 'none'}), but a process it left in the background still held its output open — returned without waiting. ` +
        'That process keeps running. To detach cleanly: `nohup cmd </dev/null >/tmp/cmd.log 2>&1 &`.';
    }
    return {
      stdout: output.toString('utf8'),
      stderr,
      code: result.ended === 'timeout' ? null : (result.code ?? null),
      signal: result.ended === 'timeout' ? 'TIMEOUT' : (result.signal ?? null),
      truncated: result.truncated,
      ms,
    };
  };

  const files: MachineFiles = {
    stat: (path) => one<FileStat>('stat', { path }),
    realpath: (path) => one<string>('realpath', { path }),
    readdir: (path) => one<DirEntry[]>('list', { path }),
    read: async (path) => (await ask(to, name, caller, request('read', { path }))).output,
    create: (path, content) => one('write', { path, mode: 'create' }, Buffer.from(content)),
    append: (path, content) => one('write', { path, mode: 'append' }, Buffer.from(content)),
    replace: (path, content, mode) => one('write', { path, mode: 'replace', ...(mode === undefined ? {} : { permissions: mode & 0o7777 }) }, Buffer.from(content)),
    mkdir: (path) => one('mkdir', { path }),
  };

  // A person's home does not move: asked for once per call of a tool.
  let info: Promise<MachineInfo> | undefined;
  const getInfo = () => (info ??= one<MachineInfo>('info', {}));

  const jobs: MachineJobs = {
    start: (job, command, cwd) => one<{ pid: number } & JobFiles>('job-start', { job, command, ...(cwd ? { cwd } : {}) }),
    status: async (job) => {
      const r = await one<Partial<JobStatus> & { alive: boolean }>('job-status', { job }).catch(unknownJob<Partial<JobStatus> & { alive: boolean }>({ alive: false }));
      return { alive: r.alive, exit_code: r.exit_code ?? null, ...(r.endedAgoMs === undefined ? {} : { endedAgoMs: r.endedAgoMs }) };
    },
    log: async (job, maxOutput) => {
      const { result, output, errors } = await ask<{ truncated: boolean } & JobFiles>(to, name, caller, request('job-log', { job, maxOutput }));
      return { ...result, stdout: output.toString('utf8'), stderr: errors.toString('utf8') };
    },
    kill: (job, _pid, signal) => one<{ delivered: boolean }>('job-kill', { job, signal }).catch(unknownJob({ delivered: false })),
  };

  return {
    name,
    info: getInfo,
    home: async () => (await getInfo()).home,
    run: (command, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? 60_000;
      return running(
        request('run', { command, timeoutMs, maxOutput: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT, ...(opts.cwd ? { cwd: opts.cwd } : {}), ...(opts.pty ? { terminal: { cols: 80, rows: 24 } } : {}) }),
        timeoutMs,
      );
    },
    search: (query, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? 60_000;
      return running(request('search', { ...query, timeoutMs, maxOutput: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT }), timeoutMs);
    },
    openTerminal: (command, what, handlers) => openTerminal(to, name, caller, request('run', { command, terminal: { cols: 80, rows: 24 } }), what, handlers),
    files: (fn) => fn(files),
    jobs,
    markSession: (session) => `tmux set-option -t '=${session.replace(/'/g, `'\\''`)}:' @somora '${caller.agent.replace(/'/g, `'\\''`)}'`,
  };
}

/** The command in a terminal of its own, until it exits or is closed. */
async function openTerminal(to: Opener, name: string, caller: Caller, request: Request, what: string, handlers: TerminalHandlers): Promise<MachineTerminal> {
  let ended = false;
  const end = (reason: string, lost: boolean) => {
    if (ended) return;
    ended = true;
    handlers.onExit(reason, lost);
  };
  const op = to.open(request, {
    onData: (_channel, data) => {
      if (!ended) handlers.onData(data);
    },
    onDone: (result) => end(`${what} exited (${(result as Ran).code ?? 'signal'})`, false),
    onFail: (err) => void explain(err, name, caller, request).then((e) => end(err.code === 'lost' ? `connection to ${name} lost` : e.message, err.code === 'lost' || err.code === 'not-connected')),
  });
  return {
    write: (s) => op.input(Buffer.from(s)),
    resize: (cols, rows) => op.resize(cols, rows),
    kill: () => {
      op.cancel();
      end('closed', false);
    },
  };
}
