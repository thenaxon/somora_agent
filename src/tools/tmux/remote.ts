// Remote tmux command helpers — same operations as local, routed
// through ssh/exec.ts:remoteExec. Each call opens a short-lived
// ssh exec; the actual tmux session lives on the resource and
// persists across our calls.
//
// All `-t` targets are `=name`-prefixed for exact-match-or-error —
// see the rationale in local.ts (Juni-Audit 2026-06).
//
// Why this works robustly: tmux on the remote is a long-running
// daemon (the tmux server) that owns the session. Our individual
// `tmux send-keys` / `tmux capture-pane` calls just talk to that
// daemon over short ssh connections. Network blip between calls
// = no problem; the session keeps running on the remote.

import { agentMachine, expandPath, type Machine, platformOf } from '../../machines/index.ts';
import { logger } from '../../server/logger.ts';
import { AGENT_PANE_SIZE, fixWindowSize } from './local.ts';
import { REMOTE_PATH_PREFIX } from '../../tmux/remote-sessions.ts';

const DEFAULT_CAPTURE_LINES = 200;

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// Mirrors local.ts:buildSendKeysScript — see there for the
// multilineSafe / M-Enter rationale, the `--` end-of-flags guard, and
// the trailing-\n strip-before-split (the bug report 2026-05-07).
function buildSendKeysScript(name: string, keys: string, multilineSafe: boolean): string {
  const endsWithNewline = keys.endsWith('\n');
  const body = endsWithNewline ? keys.slice(0, -1) : keys;
  const parts = body.split('\n');
  const cmds: string[] = [];
  parts.forEach((part, idx) => {
    if (part.length > 0) {
      cmds.push(`tmux send-keys -t ${shQuote(`=${name}:`)} -l -- ${shQuote(part)}`);
    }
    if (idx < parts.length - 1) {
      const keyName = multilineSafe ? 'M-Enter' : 'Enter';
      cmds.push(`tmux send-keys -t ${shQuote(`=${name}:`)} ${keyName}`);
    }
  });
  if (endsWithNewline) {
    if (cmds.length > 0) {
      cmds.push('sleep 0.1');
    }
    cmds.push(`tmux send-keys -t ${shQuote(`=${name}:`)} Enter`);
  }
  return cmds.join(' && ');
}

export interface TmuxRemoteResult {
  ok: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
}

/** Whose session it is about, for the person at a paired machine. */
interface Asking {
  agent: string;
  session?: string;
}

async function runRemoteTmux(
  who: Asking,
  target: string,
  command: string | ((machine: Machine) => Promise<string>),
  timeoutMs: number = 10_000,
): Promise<TmuxRemoteResult> {
  const there = await agentMachine(who.agent, target, who.session);
  if (!there) {
    throw new Error(
      `tmux: target '${target}' is not a configured resource (or denied for this agent). ` +
        `Use resource_list to see available targets.`,
    );
  }
  if ((await platformOf(there.machine)).os === 'windows') {
    return { ok: false, exit_code: null, stdout: '', stderr: `'${target}' is Windows: there is no tmux there. Use exec for commands.` };
  }
  const r = await there.machine.run(REMOTE_PATH_PREFIX + (typeof command === 'string' ? command : await command(there.machine)), { timeoutMs });
  // 127: the shell did not find it.
  const missing = r.code === 127 && /tmux/.test(r.stderr) && /not found/i.test(r.stderr);
  return {
    ok: r.code === 0,
    exit_code: r.code,
    stdout: r.stdout,
    stderr: missing ? `tmux is not installed on '${target}'. On a Mac with Homebrew: brew install tmux. On Linux: install the package tmux.` : r.stderr,
  };
}

/** A Runner for panes on an SSH resource (src/tmux/observe.ts). The
 *  resource is resolved per call, with the agent's visibility rules. */
export function remoteRunner(agent: string, target: string, session?: string) {
  return (command: string, timeoutMs: number = 10_000): Promise<TmuxRemoteResult> =>
    runRemoteTmux({ agent, ...(session ? { session } : {}) }, target, command, timeoutMs);
}

export async function tmuxRemoteCreate(
  who: Asking,
  target: string,
  name: string,
  cwd?: string,
): Promise<TmuxRemoteResult> {
  logger.info({ msg: 'tmux.remote.create', target, name, cwd });
  return runRemoteTmux(who, target, async (machine) => {
    // Expanded here: tmux takes `~/x` as it is and starts in the home.
    const cwdFlag = cwd ? ` -c ${shQuote(await expandPath(machine, cwd))}` : '';
    const create = `tmux new-session -d -s ${shQuote(name)} ${AGENT_PANE_SIZE}${cwdFlag} && ${fixWindowSize(name)}`;
    return machine.markSession ? `${create} && ${machine.markSession(name)}` : create;
  });
}

export async function tmuxRemoteSend(
  who: Asking,
  target: string,
  name: string,
  keys: string,
  multilineSafe = false,
): Promise<TmuxRemoteResult> {
  const cmd = buildSendKeysScript(name, keys, multilineSafe);
  if (!cmd) {
    return { ok: true, exit_code: 0, stdout: '', stderr: '' };
  }
  logger.info({ msg: 'tmux.remote.send', target, name, keys_len: keys.length, multilineSafe });
  return runRemoteTmux(who, target, cmd);
}

// Mirrors local.ts:tmuxLocalSendKey — see there for rationale.
export async function tmuxRemoteSendKey(
  who: Asking,
  target: string,
  name: string,
  key: string,
): Promise<TmuxRemoteResult> {
  const tokens = key.trim().split(/\s+/);
  const cmd = `tmux send-keys -t ${shQuote(`=${name}:`)} ${tokens.join(' ')}`;
  logger.info({ msg: 'tmux.remote.send_key', target, name, key });
  return runRemoteTmux(who, target, cmd);
}

export async function tmuxRemoteCapture(
  who: Asking,
  target: string,
  name: string,
  lines: number = DEFAULT_CAPTURE_LINES,
  includeAnsi = false,
): Promise<TmuxRemoteResult> {
  const ansiFlag = includeAnsi ? ' -e' : '';
  const cmd = `tmux capture-pane -t ${shQuote(`=${name}:`)} -p${ansiFlag} -S -${lines}`;
  return runRemoteTmux(who, target, cmd);
}

export async function tmuxRemoteList(
  who: Asking,
  target: string,
): Promise<{ ok: boolean; sessions: Array<{ name: string; created_at: number; windows: number }> }> {
  const cmd = `tmux list-sessions -F '#{session_name}|#{session_created}|#{session_windows}' 2>/dev/null || true`;
  const r = await runRemoteTmux(who, target, cmd);
  if (!r.stdout.trim()) {
    return { ok: true, sessions: [] };
  }
  const sessions = r.stdout
    .trim()
    .split('\n')
    .map((line) => {
      const [name, created, windows] = line.split('|');
      return {
        name: name ?? '',
        created_at: parseInt(created ?? '0', 10) * 1000,
        windows: parseInt(windows ?? '0', 10),
      };
    })
    .filter((s) => s.name.length > 0);
  return { ok: true, sessions };
}

export async function tmuxRemoteKill(
  who: Asking,
  target: string,
  name: string,
): Promise<TmuxRemoteResult> {
  const cmd = `tmux kill-session -t ${shQuote(`=${name}`)}`;
  logger.info({ msg: 'tmux.remote.kill', target, name });
  return runRemoteTmux(who, target, cmd);
}
