// A machine other than this one, as the tools use it: run a command, hold
// a terminal open, keep a job going, read and write files. How somora
// reaches it is the machine's own business (ssh.ts, client.ts). What an
// agent may do there is decided above this: visibility, blocked commands
// and protected paths are the tools' part and the same for every kind.

import type { Platform } from './platform.ts';
import type { RemoteExecOptions, RemoteExecResult } from '../ssh/exec.ts';

export type RunOptions = RemoteExecOptions;
export type RunResult = RemoteExecResult;

export interface FileStat {
  size: number;
  /** Seconds since 1970. */
  mtime: number;
  /** Type and permission bits, as stat(2) gives them. */
  mode: number;
}

export interface DirEntry extends FileStat {
  name: string;
}

/** Who writes, for the error text. */
export interface WriteContext {
  /** Tool name, e.g. 'file_write'. */
  op: string;
  /** Resource name. */
  resource: string;
}

/** The path is not there — as against a connection that broke or a right
 *  that is missing. Code 2 is SFTP's number for it. */
export function isNoSuchFile(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 2 || /No such file/i.test(String(e?.message ?? err));
}

/** Files on the machine. Paths are absolute; each call throws when it fails. */
export interface MachineFiles {
  /** Follows symlinks. */
  stat(path: string): Promise<FileStat>;
  realpath(path: string): Promise<string>;
  /** Entries as they are: a symlink is one, not what it points to. */
  readdir(path: string): Promise<DirEntry[]>;
  read(path: string): Promise<Buffer>;
  /** A new file; fails when there is one. */
  create(path: string, content: string): Promise<void>;
  append(path: string, content: string): Promise<void>;
  /** The whole content at once: written beside `path`, then put in its
   *  place. `mode`: permission bits to keep. */
  replace(path: string, content: string, mode: number | undefined, ctx: WriteContext): Promise<void>;
  /** With the folders above it. */
  mkdir(path: string): Promise<void>;
}

/** Where a job's output is kept on the machine. */
export interface JobFiles {
  outFile: string;
  errFile: string;
}

export interface JobStatus {
  alive: boolean;
  exit_code: number | null;
  /** How long ago it ended, by that machine's clock, where it can tell. */
  endedAgoMs?: number;
}

/** A command that runs on without anyone waiting for it. Its output and
 *  exit code go to files on the machine. */
export interface MachineJobs {
  start(jobId: string, command: string, cwd: string | undefined): Promise<{ pid: number } & JobFiles>;
  status(jobId: string, pid: number): Promise<JobStatus>;
  log(jobId: string, maxBytesPerStream: number): Promise<{ stdout: string; stderr: string; truncated: boolean } & JobFiles>;
  /** `delivered` false: there was nothing left to signal. */
  kill(jobId: string, pid: number, signal: string): Promise<{ delivered: boolean }>;
}

/** A command in a terminal of its own: what the WebSocket bridge writes
 *  to, resizes and ends (the same shape as a local PTY). */
export interface MachineTerminal {
  write(s: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface TerminalHandlers {
  onData(data: Buffer): void;
  /** `lost`: the connection went away without the command exiting. What
   *  it was attached to is still there; the client should attach again. */
  onExit(reason: string, lost: boolean): void;
}

/** What ripgrep is asked for: lines that match, or without a `pattern`
 *  the files it would search. */
export interface SearchQuery {
  path: string;
  pattern?: string;
  limit?: number;
  include?: string;
  caseInsensitive?: boolean;
  context?: number;
  filesOnly?: boolean;
}

export interface Machine {
  /** The resource's name. */
  readonly name: string;
  /** The person's home folder there, absolute. */
  home(): Promise<string>;
  /** Which system and shell are there; absent: Unix with sh. */
  platform?(): Promise<Platform>;
  /** The same if already known, without asking the machine. */
  knownPlatform?(): Platform | null;
  run(command: string, opts?: RunOptions): Promise<RunResult>;
  /** ripgrep there; its output as it comes. */
  search(query: SearchQuery, opts?: Pick<RunOptions, 'timeoutMs' | 'maxOutputBytes'>): Promise<RunResult>;
  /** `what`: the command's name for the exit reason. `null`: the shell
   *  the machine itself starts for a login (Windows: no sh to run a
   *  command line in). */
  openTerminal(command: string | null, what: string, handlers: TerminalHandlers): Promise<MachineTerminal>;
  /** Several file operations in one go. */
  files<T>(fn: (files: MachineFiles) => Promise<T>): Promise<T>;
  readonly jobs: MachineJobs;
  /** Shell commands for a tmux session somora has just created there:
   *  marks it as the agent's, for the person at that machine. */
  markSession?(name: string): string;
}
