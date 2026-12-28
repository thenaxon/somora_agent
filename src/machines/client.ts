// A machine paired through the somora app (resources with `type:
// client`). The app connects to the server and does what is asked over
// that line (src/clients/); this is the asking side, and the one place
// that turns a refusal into the text an agent reads.

import type { ClientResource } from '../config/types.ts';
import { clientInfos, openerFor } from '../clients/relay.ts';
import type { Opener, Operation } from '../clients/link.ts';
import { CHANNEL, LinkError, type Request } from '../clients/protocol.ts';
import { visibleResourcesForAgentFresh } from '../tools/resources/visibility.ts';
import { isNativeWindowsPath, toNativePath, toSftpPath, UNIX, WINDOWS_APP, type Platform } from './platform.ts';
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

/** How the texts name a paired machine and its system. */
interface Kind {
  /** "Mac" or "PC". */
  machine: string;
  /** "macOS" or "Windows". */
  system: string;
}

const MAC: Kind = { machine: 'Mac', system: 'macOS' };
const PC: Kind = { machine: 'PC', system: 'Windows' };

/** What each machine was found to be, so that a refusal need not ask. */
const kinds = new Map<string, Kind>();

/** Mac or PC, by what the app said its system is; a Mac when unknown.
 *  Asked of the server at most 1.5 s: a refusal must not wait on it. */
async function kindOf(name: string): Promise<Kind> {
  const known = kinds.get(name);
  if (known) return known;
  const asked = clientInfos().then(
    (infos) => {
      const os = infos.find((c) => c.name === name)?.os;
      if (!os) return MAC;
      const kind = os.startsWith('Windows') ? PC : MAC;
      kinds.set(name, kind);
      return kind;
    },
    () => MAC,
  );
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<Kind>((resolve) => (timer = setTimeout(() => resolve(MAC), 1_500)));
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The refusals whose words name the machine or its system. */
const NAMES_THE_MACHINE = new Set(['paused', 'files-only', 'nothing-allowed']);

/** The refusal in words. `during`: what was going on when it ended. */
async function explain(err: LinkError, name: string, caller: Caller, request: Request): Promise<Error> {
  const kind = request.op === 'screen' || NAMES_THE_MACHINE.has(err.code) ? await kindOf(name) : MAC;
  if (request.op === 'screen') {
    const screen = explainScreen(err, name, request, kind);
    if (screen) return screen;
  }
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
      return say(`Agent access to '${name}' is paused on that ${kind.machine}. ${nothing}`);
    case 'files-only':
      return say(`'${name}' allows files only, not commands. The person can change this in the somora app on that ${kind.machine}.`);
    case 'nothing-allowed':
      return say(`'${name}' does not let agents do anything right now. The person can change this in the somora app on that ${kind.machine}.`);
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

/** Refusals only the screen has; null for the ones every operation shares. */
function explainScreen(err: LinkError, name: string, request: Request, kind: Kind = MAC): Error | null {
  const say = (text: string) => new Error(text);
  const hand = request.action === 'act' || request.action === 'open';
  if (hand) {
    const text = explainHand(err, name, kind);
    if (text) return say(text);
  }
  switch (err.code) {
    case 'no-screen':
    case 'files-only':
      return say(`'${name}' does not allow using its screen. The person can change this in the somora app on that ${kind.machine}.`);
    case 'no-rights':
      return say(`${kind.system} has not given somora the right '${err.message}' on '${name}'. Only the person can grant it, in ${kind === PC ? 'Windows Settings' : 'System Settings'}. Nothing was done.`);
    case 'macos-asks':
      return say(`${kind.system} is asking the person something on '${name}' and gives no picture until it is answered. Only the person can answer it there. Nothing was done.`);
    case 'locked':
      return say(`'${name}' is locked; nothing was sent.`);
    case 'no-window':
      return say(`${err.message} Call op "windows" for the windows there now.`);
    case 'protected':
      return say(`${kind.system} or somora is showing that window on '${name}', and only the person may use it. Nothing was done.`);
    case 'unknown-operation':
      return say(`The somora app on '${name}' is too old to use its screen; it needs version ${hand ? SCREEN_HANDS_APP_VERSION : SCREEN_APP_VERSION}.`);
    case 'stopped':
      return say(`The person paused or narrowed agent access to '${name}' while you looked. Nothing was done.`);
    case 'lost':
      return say(`The connection to '${name}' was lost before the answer came. Look again.`);
    case 'no-answer':
      return say(`'${name}' did not answer in time. Look again.`);
    default:
      return null;
  }
}

/** Refusals of a hand (`open`, `act`), in words. Null: as for a look. */
function explainHand(err: LinkError, name: string, kind: Kind = MAC): string | null {
  switch (err.code) {
    case 'busy':
      return `'${name}' is being used by ${err.message}; nothing was sent. Try again when that turn is over.`;
    case 'no-turn':
      return `Using the screen of '${name}' belongs to a turn, and none runs in this session; nothing was sent.`;
    case 'person-busy':
      // With the program: the person works in the very program the hand goes to.
      if (err.message && err.message !== err.code) return `The person is working in ${err.message} on '${name}' right now, and a hand there could take their keyboard focus; nothing was sent. Try again in a moment, or do something in another program meanwhile.`;
      return `The person is using '${name}' right now; nothing was sent. Do it in the background, or try again later.`;
    case 'person-stepped-in':
      return `The person took over '${name}' while it ran, and it stopped there. Look before you go on.`;
    case 'cut-short':
      return `The person stepped in on '${name}' while it typed, and it stopped: ${err.message} Look before you go on.`;
    case 'stale':
      return `${err.message} is from an earlier look, or something has changed on '${name}' since. Look again.`;
    case 'no-look':
      return `${err.message} The addresses come from op "look".`;
    case 'no-element':
      return err.message.startsWith('[') ? `${err.message} is not in that look. Use an address it lists.` : err.message;
    case 'outside':
    case 'not-here':
    case 'bad-request':
      return err.message;
    case 'covered':
      return `Another window is on top of that point on '${name}'; nothing was sent. Use an element instead of a point, or look again.`;
    case 'no-app':
      return `No program on '${name}' opens that. Nothing was opened.`;
    case 'ENOENT':
      return `${err.message} on '${name}'. Nothing was opened.`;
    case 'protected':
      return `That is somora's own window or one ${kind.system} shows for the person on '${name}'; only the person may use it. Nothing was sent.`;
    case 'stopped':
      return `The person stopped agents on '${name}' while it ran. It may have arrived partly; look before you repeat it, and do not go on with this ${kind.machine} unless the person asks.`;
    case 'lost':
      return `The connection to '${name}' was lost while it ran; whether it arrived is unknown. Look before you repeat it.`;
    case 'no-answer':
      return `'${name}' did not answer in time; it was asked to stop. Some or all of it may have arrived. Look before you repeat it, and type long text in smaller parts.`;
    default:
      return null;
  }
}

/** The first version of the app that shows its windows to agents. */
export const SCREEN_APP_VERSION = '0.8';
/** The first that lets agents use them. */
export const SCREEN_HANDS_APP_VERSION = '0.9';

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

/** One operation from start to end. A turn that is stopped withdraws it. */
function ask<T>(to: Opener, name: string, caller: Caller, request: Request, opts: { input?: Buffer; limitMs?: number; signal?: AbortSignal } = {}): Promise<Answer<T>> {
  return new Promise<Answer<T>>((resolve, reject) => {
    const { signal } = opts;
    if (signal?.aborted) return reject(new Error(`The turn was stopped; nothing was asked of '${name}'.`));
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let settled = false;
    let op: Operation | null = null;
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', withdraw);
      return true;
    };
    const fail = (err: LinkError) => {
      if (settle()) void explain(err, name, caller, request).then(reject);
    };
    const withdraw = () => {
      if (!settle()) return;
      op?.cancel();
      const hand = request.op === 'screen' && (request.action === 'act' || request.action === 'open');
      reject(new Error(hand ? `The turn was stopped while it ran on '${name}'; it may have arrived partly.` : `The turn was stopped; the request to '${name}' was withdrawn.`));
    };
    const timer = setTimeout(() => {
      op?.cancel();
      fail(new LinkError('no-answer'));
    }, opts.limitMs ?? FILE_LIMIT_MS);
    try {
      op = to.open(request, {
        onData: (channel, data) => void (channel === CHANNEL.errors ? errors : output).push(data),
        onDone: (result) => {
          if (settle()) resolve({ result: result as T, output: Buffer.concat(output), errors: Buffer.concat(errors) });
        },
        onFail: fail,
      });
    } catch (err) {
      settle();
      return reject(err);
    }
    if (settled) return;
    if (signal?.aborted) return withdraw();
    signal?.addEventListener('abort', withdraw, { once: true });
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

  // A person's home does not move: asked for once per call of a tool.
  let info: Promise<MachineInfo> | undefined;
  let known: Platform | null = null;
  const getInfo = () =>
    (info ??= one<MachineInfo>('info', {}).then((i) => {
      known = isNativeWindowsPath(i.home) ? WINDOWS_APP : UNIX;
      kinds.set(name, known === WINDOWS_APP ? PC : MAC);
      return i;
    }));
  const onWindows = async () => (await getInfo(), known === WINDOWS_APP);
  // Inside somora a Windows path is written as its SFTP server takes it
  // (/C:/x), so that the rules for paths are those of an SSH resource;
  // the app takes and gives C:\x.
  const there = async (path: string) => ((await onWindows()) ? toNativePath(path) : path);
  const here = async (path: string) => ((await onWindows()) ? toSftpPath(path) : path);

  const files: MachineFiles = {
    stat: async (path) => one<FileStat>('stat', { path: await there(path) }),
    realpath: async (path) => here(await one<string>('realpath', { path: await there(path) })),
    readdir: async (path) => one<DirEntry[]>('list', { path: await there(path) }),
    read: async (path) => (await ask(to, name, caller, request('read', { path: await there(path) }))).output,
    create: async (path, content) => one('write', { path: await there(path), mode: 'create' }, Buffer.from(content)),
    append: async (path, content) => one('write', { path: await there(path), mode: 'append' }, Buffer.from(content)),
    replace: async (path, content, mode) => one('write', { path: await there(path), mode: 'replace', ...(mode === undefined ? {} : { permissions: mode & 0o7777 }) }, Buffer.from(content)),
    mkdir: async (path) => one('mkdir', { path: await there(path) }),
  };

  const jobs: MachineJobs = {
    start: async (job, command, cwd) => one<{ pid: number } & JobFiles>('job-start', { job, command, ...(cwd ? { cwd: await there(cwd) } : {}) }),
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
    home: async () => here((await getInfo()).home),
    platform: async () => (await getInfo(), known ?? UNIX),
    knownPlatform: () => known,
    run: async (command, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? 60_000;
      return running(
        request('run', { command, timeoutMs, maxOutput: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT, ...(opts.cwd ? { cwd: await there(opts.cwd) } : {}), ...(opts.pty ? { terminal: { cols: 80, rows: 24 } } : {}) }),
        timeoutMs,
      );
    },
    search: async (query, opts = {}) => {
      const timeoutMs = opts.timeoutMs ?? 60_000;
      return running(request('search', { ...query, path: await there(query.path), timeoutMs, maxOutput: opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT }), timeoutMs);
    },
    // The app runs commands in sh on a Mac, in Windows PowerShell on a PC;
    // without one, the person's own shell there.
    openTerminal: async (command, what, handlers) =>
      openTerminal(to, name, caller, request('run', { command: command ?? ((await onWindows()) ? 'powershell.exe -NoLogo' : 'exec "${SHELL:-/bin/sh}" -l'), terminal: { cols: 80, rows: 24 } }), what, handlers),
    files: (fn) => fn(files),
    jobs,
    markSession: (session) => `tmux set-option -t '=${session.replace(/'/g, `'\\''`)}:' @somora '${caller.agent.replace(/'/g, `'\\''`)}'`,
  };
}

/** A window on a paired Mac, as `windows` lists it. */
export interface ScreenWindow {
  /** Its number there; stays the same while it is open. */
  id: number;
  app: string;
  title: string;
  /** In front of the person, on the current Space, or neither. */
  front?: boolean;
  onScreen: boolean;
  minimized?: boolean;
}

/** One element of a look, as the app reports it. */
export interface ScreenElement {
  /** Its number within this look. */
  i: number;
  role: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  depth?: number;
  /** Text only shown: it has no number and cannot be used. */
  shown?: boolean;
}

export interface ScreenLook {
  window: { id: number; app: string; title: string };
  /** Counts the looks of one session; an address is `<look>.<i>`. */
  look: number;
  elements: ScreenElement[];
  /** How many there were before `elements` was cut short. */
  total: number;
  /** More elements than are listed. */
  truncated: boolean;
  /** Why the app's description of the window is incomplete, when it is. */
  incomplete?: string;
  /** Present when a picture came along, in the output channel. */
  picture?: { width: number; height: number; mime: string };
  /** Why the picture is missing although one was wanted. */
  noPicture?: string;
}

/** A hand in a window, as the agent gave it. The app's side is `ScreenAct`. */
export interface ScreenHand {
  verb: 'click' | 'double_click' | 'right_click' | 'type' | 'set' | 'select' | 'press' | 'scroll' | 'drag' | 'menu';
  window: number;
  /** An address of a look: "7.12". */
  element?: string;
  /** A point in the last picture. */
  x?: number;
  y?: number;
  to?: string;
  toX?: number;
  toY?: number;
  text?: string;
  value?: string;
  keys?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  menu?: string[];
  front?: boolean;
  picture?: boolean;
}

/** What became of a hand. The app's side is `ScreenActed`. */
export interface ScreenActed {
  /** done: the app shows it. sent: on its way, not known to have
   *  arrived. refused: nothing was sent. */
  outcome: 'done' | 'sent' | 'refused';
  why?: string;
  /** For text: how many characters arrived, of how many. */
  arrived?: number;
  of?: number;
  front: boolean;
  app: string;
  /** The look taken after it; `changed` carries its numbers. */
  look?: number;
  changed?: ScreenElement[];
  removed?: number;
  closed?: boolean;
  opened?: ScreenWindow[];
  /** What a dropdown shows afterwards. */
  shows?: string;
  /** Typed text the field has not taken as its value yet. */
  unfinished?: boolean;
  /** set: the element does not show the value afterwards; `shows` says
   *  what it shows. */
  notShown?: boolean;
  /** Windows: typed into an element, whose cursor is at its start when the
   *  write went through (said only with outcome done). */
  cursorAtStart?: boolean;
  /** A hand in the background after which the program had the keyboard
   *  focus: back (the person's window got it again) or kept. */
  tookFocus?: 'back' | 'kept';
  picture?: { width: number; height: number; mime: string };
  incomplete?: string;
}

export interface ScreenOpened {
  outcome: 'done' | 'sent';
  app: string;
  windows: ScreenWindow[];
  /** As for a hand: the program took the keyboard focus. */
  tookFocus?: 'back' | 'kept';
}

export interface MachineScreen {
  windows(filter?: { app?: string; signal?: AbortSignal }): Promise<ScreenWindow[]>;
  look(window: number, opts: { find?: string; picture: boolean; maxEdge: number; signal?: AbortSignal }): Promise<ScreenLook & { pictureBytes?: Buffer }>;
  open(what: { app?: string; file?: string; url?: string }, opts?: { signal?: AbortSignal }): Promise<ScreenOpened>;
  act(hand: ScreenHand, opts: { maxEdge: number; signal?: AbortSignal }): Promise<ScreenActed & { pictureBytes?: Buffer }>;
  /** True when this session's turn had the screen and let go of it. */
  release(opts?: { signal?: AbortSignal }): Promise<boolean>;
}

/** How long a look may take; Cua bounds its own walk well below this. */
const LOOK_LIMIT_MS = 30_000;
/** A hand may wait up to 30 s for the person to stop, then type in
 *  pieces and look again. */
export const HAND_LIMIT_MS = 180_000;

/** The screen of a paired Mac. The Mac decides what is allowed there. */
export function clientScreen(name: string, resource: ClientResource, caller: Caller, to: Opener = openerFor(resource.id)): MachineScreen {
  const who = { agent: caller.agent, ...(caller.session ? { session: caller.session } : {}) };
  const request = (action: string, params: Record<string, unknown>): Request => ({ ...params, action, op: 'screen', ...who });
  return {
    windows: async (filter = {}) =>
      (await ask<{ windows: ScreenWindow[] }>(to, name, caller, request('windows', filter.app ? { app: filter.app } : {}), { limitMs: LOOK_LIMIT_MS, signal: filter.signal })).result.windows,
    look: async (window, opts) => {
      const { result, output } = await ask<ScreenLook>(to, name, caller, request('look', { window, picture: opts.picture, maxEdge: opts.maxEdge, ...(opts.find ? { find: opts.find } : {}) }), {
        limitMs: LOOK_LIMIT_MS,
        signal: opts.signal,
      });
      return { ...result, ...(result.picture && output.byteLength > 0 ? { pictureBytes: output } : {}) };
    },
    open: async (what, opts = {}) =>
      (await ask<ScreenOpened>(to, name, caller, request('open', what), { limitMs: HAND_LIMIT_MS, signal: opts.signal })).result,
    act: async (hand, opts) => {
      const { verb, ...rest } = hand;
      const { result, output } = await ask<ScreenActed>(to, name, caller, request('act', { ...rest, verb, maxEdge: opts.maxEdge }), { limitMs: HAND_LIMIT_MS, signal: opts.signal });
      return { ...result, ...(result.picture && output.byteLength > 0 ? { pictureBytes: output } : {}) };
    },
    release: async (opts = {}) =>
      (await ask<{ released?: boolean }>(to, name, caller, request('release', {}), { limitMs: LOOK_LIMIT_MS, signal: opts.signal })).result.released === true,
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
