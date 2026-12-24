// A lock per memory note that holds across processes.
//
// memory_edit reads a note, changes it and writes it back. With
// claude-cli every query runs its tools in a separate MCP process, so two
// sessions of one agent can edit the same note at the same time; an
// in-process queue alone would let one of them overwrite the other.
//
// The lock is a file under ~/.somora/locks/memory/ holding "<pid> <token>".
// It is written in full under a unique name first and then linked into
// place, which fails while the lock exists — so a lock is never seen half
// written. All editors run on this machine, so a lock is stale only when
// its process is gone (or it is older than OLD_MS: pids are reused); a
// slow editor keeps its lock. Removing a stale
// lock happens under a second, short guard (`<lock>.reclaim`): the one
// process holding it checks again that the path still is the very file
// judged stale (same inode, dead owner) before the unlink, so a waiter can
// never remove a lock another one has just acquired. The guard is made
// like the lock (written in full, linked into place) and goes stale the
// same way. Only a reclaimer that dies between its check
// and its unlink, while two others race for its guard, could still let two
// editors in; that needs a crash inside a few microseconds and is
// accepted. Release removes a file only while it still holds our token.
// Every failed attempt counts against the deadline.

import { createHash, randomBytes } from 'node:crypto';
import { link, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SOMORA_HOME_DIR } from '../../server/logger.ts';

const WAIT_MS = 15_000;
const POLL_MS = 25;
const OLD_MS = 10 * 60_000;

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

/** What a lock file holds now: its text and inode, `gone` when it
 *  vanished, or `unreadable` (left alone until the deadline). The type is
 *  checked before reading, so nothing but a plain file is ever opened. */
async function look(path: string): Promise<{ text: string; ino: number; mtimeMs: number } | 'gone' | 'unreadable'> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return 'unreadable';
    return { text: await readFile(path, 'utf8'), ino: info.ino, mtimeMs: info.mtimeMs };
  } catch (err) {
    return code(err) === 'ENOENT' ? 'gone' : 'unreadable';
  }
}

/** Is the lock still held? Its process must exist — and since a pid can
 *  be given to another program after a crash or a restart, a lock older
 *  than OLD_MS counts as left over too (an edit takes milliseconds). */
const held = (seen: { text: string; mtimeMs: number }): boolean =>
  Date.now() - seen.mtimeMs < OLD_MS && alive(Number.parseInt(seen.text, 10));

/** A lock file that is ours: written in full under a unique name, then
 *  linked into place. Its inode, or null while another one holds `path`. */
async function claim(path: string, content: string): Promise<number | null> {
  const draft = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(draft, content);
  try {
    await link(draft, path);
    return (await stat(draft)).ino;
  } catch (err) {
    if (code(err) === 'EEXIST') return null;
    throw err;
  } finally {
    await unlink(draft).catch(() => {});
  }
}

/** Removes `path` if it still is the file `judged` (same inode) and its
 *  owner is still gone. */
async function removeIfStale(path: string, judged: { ino: number }): Promise<void> {
  const now = await look(path);
  if (now !== 'gone' && now !== 'unreadable' && now.ino === judged.ino && !held(now)) {
    await unlink(path).catch(() => {});
  }
}

/** Removes our own lock file: only while it still is ours (inode and token). */
async function release(path: string, ino: number, content: string): Promise<void> {
  const now = await look(path);
  if (now !== 'gone' && now !== 'unreadable' && now.ino === ino && now.text === content) await unlink(path).catch(() => {});
}

/** Removes a lock judged stale, under the reclaim guard. True when the
 *  guard was ours (the next round may try at once). */
async function takeOver(path: string, judged: { ino: number }): Promise<boolean> {
  const guard = `${path}.reclaim`;
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const ino = await claim(guard, mine).catch(() => null);
  if (ino === null) {
    // Another reclaimer holds the guard — or died holding it.
    const other = await look(guard);
    if (other !== 'gone' && other !== 'unreadable' && !held(other)) await removeIfStale(guard, other);
    return false;
  }
  try {
    await removeIfStale(path, judged);
    return true;
  } finally {
    await release(guard, ino, mine);
  }
}

/** Where the lock for one note lives: a fixed-length name, so a note with
 *  a long slug stays editable. Exported for tests. */
export function noteLockPath(agent: string, slug: string, home: string = SOMORA_HOME_DIR): string {
  const id = createHash('sha256').update(`${agent}\0${slug}`).digest('hex').slice(0, 32);
  return join(home, 'locks', 'memory', `${id}.lock`);
}

/** Runs `fn` while holding the note's lock. Throws when the lock stays
 *  taken for WAIT_MS, so a stuck edit cannot hang the agent's turn. */
export async function withNoteLock<T>(agent: string, slug: string, fn: () => Promise<T>, opts: { home?: string; waitMs?: number } = {}): Promise<T> {
  const path = noteLockPath(agent, slug, opts.home);
  await mkdir(join(path, '..'), { recursive: true });
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + (opts.waitMs ?? WAIT_MS);
  let ino: number;
  for (;;) {
    const got = await claim(path, mine);
    if (got !== null) {
      ino = got;
      break;
    }
    const seen = await look(path);
    // A stale lock is removed and the next round tries at once; a held,
    // unreadable or vanishing one waits a moment. Either way the
    // deadline holds, so nothing can spin forever.
    const stale = seen !== 'gone' && seen !== 'unreadable' && !held(seen);
    const cleared = stale && (await takeOver(path, seen));
    if (Date.now() > deadline) {
      throw new Error(`memory note '${slug}' is being edited by another session — try again in a moment`);
    }
    if (!cleared) await new Promise((r) => setTimeout(r, seen === 'gone' ? 1 : POLL_MS));
  }
  try {
    return await fn();
  } finally {
    // Only our own lock: never one that replaced it.
    await release(path, ino, mine);
  }
}
