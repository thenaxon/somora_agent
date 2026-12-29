// Remote execution for the `exec` tool. Two paths:
//
// 1. Sync: the machine runs the command (src/machines); 256 KB output
//    cap, timeout, cwd and pty are its part.
//
// 2. Background: a job on the machine that nobody waits for. Its output
//    lives THERE; here is only the job's meta file. How it is started
//    and asked about: src/machines/ssh-jobs.ts.

import { agentMachine, expandPath } from '../../machines/index.ts';
import { platformNote, type Platform } from '../../machines/platform.ts';
import { shellQuote } from '../../machines/ssh-jobs.ts';
import type { JobStatus } from '../../machines/types.ts';
import { logger } from '../../server/logger.ts';
import {
  ensureJobDir,
  newJobId,
  registerJob,
  type JobMeta,
} from './job-store.ts';
import { registerRemoteSlotRelease } from './concurrency.ts';
import type { LocalSyncResult } from './local.ts';

export interface RemoteSyncOptions {
  agent: string;
  session?: string;
  /** Resource name (mac-studio, media-box, ...). */
  target: string;
  command: string;
  cwd?: string;
  timeoutMs?: number;
  /** Reserved for FUTURE — pty-on-remote needs ssh2 PTY allocation
   *  and shell setup. v1 ignores this when target!='local'. */
  pty?: boolean;
}

/**
 * Run a command on a configured SSH resource and return aggregated
 * stdout/stderr/exit. Reuses the existing ssh pool + remoteExec
 * helper unchanged. Resource is resolved fresh each call so newly-
 * added entries appear without a server restart (Bug-4 hot-reload).
 */
export async function remoteExecSync(opts: RemoteSyncOptions): Promise<LocalSyncResult & { note?: string }> {
  const target = await agentMachine(opts.agent, opts.target, opts.session);
  if (!target) {
    throw new Error(
      `exec: target '${opts.target}' is not a configured resource (or denied for this agent). ` +
        `Use resource_list to see available targets.`,
    );
  }
  // Expand `~`/relative cwd against the REMOTE home (same helper the
  // file tools use). The cd-prefix quotes the path, which would defeat
  // the remote shell's own tilde expansion.
  const cwd = opts.cwd ? await expandPath(target.machine, opts.cwd) : undefined;
  const result = await target.machine.run(opts.command, {
    ...(cwd ? { cwd } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.pty ? { pty: true } : {}),
  });
  logger.info({
    msg: 'exec.remote.sync_done',
    target: opts.target,
    ...(target.resource.type === 'ssh' ? { host: target.resource.host } : {}),
    exit_code: result.code,
    ms: result.ms,
    truncated: result.truncated,
    command_head: opts.command.slice(0, 80),
  });
  // A failed command on Windows is often sh written for PowerShell.
  // Only a hint, from what is known: a lost connection must not be asked
  // again before the result comes back.
  const known = target.machine.knownPlatform?.();
  const note = result.code !== 0 && known ? platformNote(known) : null;
  return {
    exit_code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated,
    ms: result.ms,
    ...(note ? { note } : {}),
  };
}

/**
 * Background remote exec via the classical nohup-pattern. Wraps the
 * command so it survives the SSH connection dropping, captures PID
 * + output to files on the remote host, returns a job_id immediately.
 * Subsequent process_* actions open fresh short ssh connections to
 * poll/tail/kill.
 *
 * Output files live in the remote `/tmp` dir under
 * `somora-exec-<job_id>.{out,err,pid,exit}`. Cleanup is the user's
 * job — we don't auto-purge the remote tmp files (would need a
 * separate trigger). Disk impact per job is bounded only by what
 * the command itself produces.
 */
export interface RemoteBackgroundOptions {
  agent: string;
  session?: string;
  target: string;
  command: string;
  cwd?: string;
  description?: string;
  wake?: boolean;
  depth?: number;
  releaseSlot?: () => void;
}

export interface RemoteBackgroundResult {
  job_id: string;
  remote_pid: number;
  remote_out_file: string;
  remote_err_file: string;
  /** The command that deletes the job's files there, in that machine's shell. */
  cleanup: string;
}

/** Deletes `<base>.*` beside a job's output file, as that machine's shell
 *  writes it: PowerShell and cmd have no `rm --`. Unknown is sh. */
export function cleanupCommand(outFile: string, platform: Platform | null | undefined): string {
  const base = outFile.replace(/\.out$/, '');
  if (platform?.os === 'windows') {
    return platform.shell === 'cmd' ? `del /q "${base}.*"` : `Remove-Item -Path '${base.replace(/'/g, "''")}.*'`;
  }
  return `rm -- ${shellQuote(base)}.*`;
}

/** Which system is there. Known after the first answer; a background job can be the
 *  first thing asked of an app's machine, so ask when it is not known yet. */
export async function platformOf(
  machine: { platform?(): Promise<Platform>; knownPlatform?(): Platform | null },
  waitMs = 1_500,
): Promise<Platform | null> {
  const known = machine.knownPlatform?.();
  if (known) return known;
  if (!machine.platform) return null;
  // Only for a hint: the job is already started or stopped, so a machine that
  // stops answering must not hold that up.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      machine.platform().catch(() => null),
      new Promise<null>((done) => { timer = setTimeout(() => done(null), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function remoteExecBackground(
  opts: RemoteBackgroundOptions,
): Promise<RemoteBackgroundResult> {
  const target = await agentMachine(opts.agent, opts.target, opts.session);
  if (!target) {
    throw new Error(
      `exec: target '${opts.target}' is not a configured resource (or denied for this agent).`,
    );
  }

  const job_id = newJobId();
  // Same `~`/relative-cwd expansion as the sync path.
  const cwd = opts.cwd ? await expandPath(target.machine, opts.cwd) : undefined;
  const { pid: remote_pid, outFile, errFile } = await target.machine.jobs.start(job_id, opts.command, cwd);

  // Persist meta locally — same shape as local-bg, with target=resource
  // and pid=remote_pid. Logs live on the REMOTE host; we don't
  // duplicate them locally. process({action:"log", ...}) will fetch
  // tails on demand via short-lived ssh exec calls.
  const meta: JobMeta = {
    job_id,
    agent: opts.agent,
    ...(opts.session ? { session: opts.session } : {}),
    ...(opts.wake ? { wake: true } : {}),
    ...(opts.depth ? { depth: opts.depth } : {}),
    target: opts.target,
    command: opts.command,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.description ? { description: opts.description } : {}),
    started_at: Date.now(),
    state: 'running',
    pid: remote_pid,
  };
  await ensureJobDir(opts.agent, job_id);
  await registerJob(meta);

  // Hand the slot-release callback to the in-process registry so
  // poll(detected-completion) and kill paths can free the slot.
  // Without this the cap counter would leak — remote jobs have no
  // local child.on('close') hook to drive automatic release.
  if (opts.releaseSlot) {
    registerRemoteSlotRelease(job_id, opts.releaseSlot);
  }

  logger.info({
    msg: 'exec.remote.background_started',
    job_id,
    agent: opts.agent,
    target: opts.target,
    remote_pid,
  });

  return {
    job_id,
    remote_pid,
    remote_out_file: outFile,
    remote_err_file: errFile,
    cleanup: cleanupCommand(outFile, await platformOf(target.machine)),
  };
}

/**
 * Check whether a remote-background job is still running. Opens a
 * short-lived ssh connection, runs `kill -0 PID && cat exit-file`,
 * returns one of: still-running | ended-clean | ended-failed.
 *
 * Caller (process tool) uses this to update the job's meta.json
 * state from 'running' to 'done'/'failed' when the remote process
 * finishes.
 */
export type RemotePollResult = JobStatus;

export async function pollRemoteJob(
  agent: string,
  target: string,
  remotePid: number,
  jobId: string,
  session?: string,
): Promise<RemotePollResult> {
  const there = await agentMachine(agent, target, session);
  if (!there) {
    throw new Error(`exec.poll: target '${target}' no longer configured`);
  }
  return there.machine.jobs.status(jobId, remotePid);
}

export interface RemoteLogTail {
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** Where the whole output is, on that machine. */
  outFile: string;
  errFile: string;
}

/**
 * Fetch the tails of a remote job's stdout + stderr files via a
 * short-lived ssh connection. `tail -c -<n>` returns the last <n>
 * bytes — same 256 KB cap as local logs.
 */
export async function tailRemoteJobLog(
  agent: string,
  target: string,
  jobId: string,
  session?: string,
  maxBytesPerStream: number = 256 * 1024,
): Promise<RemoteLogTail> {
  const there = await agentMachine(agent, target, session);
  if (!there) {
    throw new Error(`exec.log: target '${target}' no longer configured`);
  }
  return there.machine.jobs.log(jobId, maxBytesPerStream);
}

/**
 * Send a signal to a remote job's PID. Short-lived ssh exec.
 * `kill` returns 0 on success, non-zero if the PID is gone or
 * permission denied.
 */
export async function killRemoteJob(
  agent: string,
  target: string,
  jobId: string,
  remotePid: number,
  signal: string,
  session?: string,
): Promise<{ delivered: boolean; windows?: boolean }> {
  const there = await agentMachine(agent, target, session);
  if (!there) return { delivered: false };
  const r = await there.machine.jobs.kill(jobId, remotePid, signal);
  return (await platformOf(there.machine))?.os === 'windows' ? { ...r, windows: true } : r;
}
