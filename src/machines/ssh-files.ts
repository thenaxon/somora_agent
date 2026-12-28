// Files on an SSH resource, over SFTP: binary-clean, no shell quoting.

import { posix } from 'node:path';
import type { Client, SFTPWrapper, Stats } from 'ssh2';
import { logger } from '../server/logger.ts';
import { normalizeRemote, toSftpPath, withoutAliases } from './platform.ts';
import { isNoSuchFile, type DirEntry, type FileStat, type MachineFiles, type WriteContext } from './types.ts';

/** Per-call unique remote tmp filename — same reasoning as local.ts'
 *  uniqueTmpPath. Two parallel writes to the same remote path used to
 *  share the fixed `.somora-tmp` and race on rename. */
function uniqueRemoteTmp(remotePath: string): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${remotePath}.somora-tmp.${process.pid}.${ts}.${rand}`;
}

/** The subset of ssh2's SFTPWrapper that renameOverwrite needs — kept
 *  minimal so a unit test can pass a recording stub. */
export interface SftpRenameOps {
  rename(from: string, to: string, cb: (err?: Error | null) => void): void;
  unlink(path: string, cb: (err?: Error | null) => void): void;
  /** OpenSSH `posix-rename@openssh.com`. Optional: older ssh2 builds
   *  lack the method; ssh2 also throws SYNCHRONOUSLY ("Server does not
   *  support this extended request") when the server did not advertise
   *  the extension. */
  ext_openssh_rename?(from: string, to: string, cb: (err?: Error | null) => void): void;
}

/** ssh2 maps SSH_FX_FAILURE to the bare message 'Failure' (and code 4).
 *  OpenSSH's sftp-server answers that for SSH_FXP_RENAME when the target
 *  already exists. */
function isSftpFailure(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === 4 || /^Failure\b/.test(String(e?.message ?? err));
}

function isExtensionUnsupported(err: unknown): boolean {
  return /does not support|unsupported|not supported/i.test(String((err as Error)?.message ?? err));
}

function cbToPromise(run: (cb: (err?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      run((err) => (err ? reject(err) : resolve()));
    } catch (err) {
      // ssh2's ext_* methods throw synchronously when unsupported.
      reject(err);
    }
  });
}

/**
 * Rename `from` onto `to`, replacing `to` if it exists.
 *
 * Plain SSH_FXP_RENAME (SFTP v3, what ssh2 speaks) is *not* allowed to
 * overwrite: OpenSSH's sftp-server replies SSH_FX_FAILURE when the
 * target exists, which ssh2 surfaces as a bare `Error: Failure`. That
 * meant every tmp-file → rename write path here could create files on
 * an SSH resource but never modify them (verified live 2026-09-01).
 *
 * Strategy:
 *   1. `posix-rename@openssh.com` (ssh2: `ext_openssh_rename`) — atomic
 *      replace with POSIX semantics. Preferred whenever available.
 *   2. Extension missing / server does not support it / it answers
 *      Failure → `unlink(to)` (ENOENT ignored) then plain `rename`.
 *      Non-atomic for an instant, but correct.
 *   3. Plain rename answering Failure with no extension → same fallback.
 *
 * On final failure the error is rewritten to name the op, resource, both
 * paths and a hint — never a bare 'Failure'. `from` (the tmp file) is
 * removed best-effort, EXCEPT when we already unlinked the target: then
 * the tmp file is the only remaining copy of the content and is kept,
 * and the message says so.
 */
export async function renameOverwrite(
  sftp: SftpRenameOps,
  from: string,
  to: string,
  ctx: WriteContext = { op: 'sftp', resource: 'remote' },
): Promise<void> {
  const plainRename = () => cbToPromise((cb) => sftp.rename(from, to, cb));
  const unlinkTarget = async (): Promise<boolean> => {
    try {
      await cbToPromise((cb) => sftp.unlink(to, cb));
      return true;
    } catch (err) {
      if (isNoSuchFile(err)) return false;
      throw err;
    }
  };

  let lastErr: unknown;
  let hint: string;
  let targetUnlinked = false;

  // Step 1: OpenSSH posix-rename extension.
  if (typeof sftp.ext_openssh_rename === 'function') {
    try {
      await cbToPromise((cb) => sftp.ext_openssh_rename!(from, to, cb));
      return;
    } catch (err) {
      lastErr = err;
      if (!isExtensionUnsupported(err) && !isSftpFailure(err)) {
        // A real error (permission denied, no such directory …) — the
        // fallback would not fare better and might unlink the target
        // for nothing.
        hint = 'posix-rename@openssh.com failed';
        await cleanupTmp(sftp, from);
        throw enrich(ctx, from, to, err, hint);
      }
      logger.debug({
        msg: 'tool.file.sftp_rename.ext_fallback',
        resource: ctx.resource,
        to,
        err: String((err as Error)?.message ?? err),
      });
    }
  } else {
    // Step 3: plain rename first — it works when the target is absent.
    try {
      await plainRename();
      return;
    } catch (err) {
      lastErr = err;
      if (!isSftpFailure(err)) {
        await cleanupTmp(sftp, from);
        throw enrich(ctx, from, to, err, 'rename failed');
      }
    }
  }

  // Step 2: unlink target, then plain rename.
  try {
    targetUnlinked = await unlinkTarget();
    await plainRename();
    return;
  } catch (err) {
    lastErr = err;
  }

  if (targetUnlinked) {
    hint =
      `target was removed but the rename still failed — the new content is left in '${from}' ` +
      `and the server lacks posix-rename@openssh.com`;
    throw enrich(ctx, from, to, lastErr, hint);
  }
  hint = isSftpFailure(lastErr)
    ? 'target may exist and the server lacks posix-rename@openssh.com'
    : 'target could not be replaced and the server lacks posix-rename@openssh.com';
  await cleanupTmp(sftp, from);
  throw enrich(ctx, from, to, lastErr, hint);
}

function enrich(ctx: WriteContext, from: string, to: string, err: unknown, hint: string): Error {
  const reason = String((err as Error)?.message ?? err).trim() || 'unknown error';
  const out = new Error(
    `${ctx.op} on '${ctx.resource}': SFTP rename of '${from}' onto '${to}' refused (${reason}) — ${hint}`,
  );
  (out as Error & { cause?: unknown }).cause = err;
  return out;
}

async function cleanupTmp(sftp: SftpRenameOps, tmp: string): Promise<void> {
  try {
    await cbToPromise((cb) => sftp.unlink(tmp, cb));
  } catch {
    // best-effort — a stray .somora-tmp file is better than masking the real error
  }
}

function sftpMkdirP(sftp: SFTPWrapper, path: string): Promise<void> {
  // SFTP doesn't have recursive mkdir built in — walk components.
  return new Promise(async (resolve, reject) => {
    const parts = path.split('/').filter(Boolean);
    let acc = path.startsWith('/') ? '' : '.';
    for (const part of parts) {
      acc = acc === '' ? `/${part}` : posix.join(acc, part);
      const stats = await new Promise<Stats | null>((res) => {
        sftp.stat(acc, (err, s) => (err ? res(null) : res(s)));
      });
      if (stats) continue; // already exists
      await new Promise<void>((res, rej) => {
        sftp.mkdir(acc, (err) => (err ? rej(err) : res()));
      }).catch((err) => {
        // Idempotent: if another caller created it between stat+mkdir, ignore.
        if (!String(err).includes('Failure')) reject(err);
      });
    }
    resolve();
  });
}

const done = (run: (cb: (err?: Error | null) => void) => void) => new Promise<void>((res, rej) => run((err) => (err ? rej(err) : res())));

const toStat = (s: { size: number; mtime: number; mode: number }): FileStat => ({ size: s.size, mtime: s.mtime, mode: s.mode });

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;

/** A folder on Windows that is a junction: its SFTP server shows it as a
 *  folder, and only readlink tells it apart: "Bad message" where a plain
 *  folder gives "Failure" (OpenSSH for Windows, Windows 11 26H2). Any other
 *  answer tells nothing, and is taken as a junction: where it leads is
 *  not known. */
function isJunction(sftp: SFTPWrapper, path: string): Promise<boolean> {
  return new Promise((res) => sftp.readlink(path, (err) => res(!err || !/^failure$/i.test(err.message.trim()))));
}

/**
 * Where a Windows symlink at `link` (in folder `dir`) leads, from what its
 * SFTP server's readlink says. It puts a `/` before each absolute target
 * (Windows 11 26H2): `C:\\x` comes as `/C:/x`, `\\x` (the root of the link's
 * drive) as `//x`, a share `\\\\server\\x` as `///server/x`; a relative
 * one comes as it is.
 */
export function linkTarget(link: string, dir: string, said: string): string {
  const t = toSftpPath(said);
  if (/^\/[A-Za-z]:(\/|$)/.test(t)) return t;
  if (t.startsWith('///')) throw new Error(`'${link}' leads to a network path; somora reaches only the drives of the machine itself`);
  if (t.startsWith('/')) return `${link.slice(0, 3)}/${t.replace(/^\/+/, '')}`;
  return `${dir}/${t}`;
}

/**
 * realpath on Windows, which its SFTP server does not do: it answers the
 * path as given. Each part is looked at; a symlink is followed, a
 * junction is refused (where it leads cannot be told). A part that is not there ends it, with the rest
 * as given, as remoteRealpath does for a file to create.
 */
async function windowsRealpath(sftp: SFTPWrapper, path: string): Promise<string> {
  const lstat = (p: string) => new Promise<Stats | null>((res, rej) => sftp.lstat(p, (err, s) => (err ? (isNoSuchFile(err) ? res(null) : rej(err)) : res(s))));
  const readlink = (p: string) => new Promise<string>((res, rej) => sftp.readlink(p, (err, t) => (err ? rej(err) : res(t))));
  if (!/^\/[A-Za-z]:(\/|$)/.test(path)) throw new Error(`'${path}' has no drive; on Windows a path starts with one, as /C:/`);
  let todo = normalizeRemote(path).split('/').filter(Boolean);
  let done = `/${todo.shift() ?? ''}`;
  for (let hops = 0; todo.length > 0; ) {
    const part = todo.shift()!;
    const next = posix.join(done, part);
    const st = await lstat(next);
    if (!st) return posix.join(next, ...todo);
    if ((st.mode & S_IFMT) === S_IFLNK) {
      if (++hops > 40) throw new Error(`too many links in '${path}'`);
      const at = linkTarget(next, done, await readlink(next));
      todo = [...normalizeRemote(at).split('/').filter(Boolean), ...todo];
      done = `/${todo.shift() ?? ''}`;
      continue;
    }
    // Where a junction leads its SFTP server does not say; a name proves
    // nothing (a data drive may have any folder of that name).
    if ((st.mode & S_IFMT) === S_IFDIR && (await isJunction(sftp, next))) {
      const known = withoutAliases(next);
      throw new Error(`'${next}' is a junction, which somora cannot follow on Windows; use the folder it points to${known === next ? '' : ` (on Windows usually '${known}')`}`);
    }
    done = next;
  }
  return done;
}

function filesOver(sftp: SFTPWrapper, windows: boolean): MachineFiles {
  return {
    stat: (path) => new Promise((res, rej) => sftp.stat(path, (err, s) => (err ? rej(err) : res(toStat(s))))),
    realpath: (path) =>
      windows ? windowsRealpath(sftp, path) : new Promise((res, rej) => sftp.realpath(path, (err, p) => (err ? rej(err) : res(p)))),
    readdir: (path) =>
      new Promise<DirEntry[]>((res, rej) => sftp.readdir(path, (err, list) => (err ? rej(err) : res(list.map((d) => ({ name: d.filename, ...toStat(d.attrs) })))))).then(
        // On Windows a junction is listed as a link, not as the folder it
        // leads to (some lead back to themselves).
        (entries) =>
          windows
            ? Promise.all(
                entries.map(async (e) =>
                  (e.mode & S_IFMT) === S_IFDIR && (await isJunction(sftp, posix.join(path, e.name)))
                    ? { ...e, mode: (e.mode & ~S_IFMT) | S_IFLNK }
                    : e,
                ),
              )
            : entries,
      ),
    read: (path) => new Promise((res, rej) => sftp.readFile(path, (err, data) => (err ? rej(err) : res(data)))),
    create: (path, content) => done((cb) => sftp.writeFile(path, content, { flag: 'wx' }, cb)),
    append: (path, content) => done((cb) => sftp.appendFile(path, content, cb)),
    async replace(path, content, mode, ctx) {
      const tmp = uniqueRemoteTmp(path);
      await done((cb) => sftp.writeFile(tmp, content, cb));
      if (mode !== undefined) {
        await done((cb) => sftp.chmod(tmp, mode, cb)).catch(async (err) => {
          await cleanupTmp(sftp as unknown as SftpRenameOps, tmp);
          throw err;
        });
      }
      await renameOverwrite(sftp as unknown as SftpRenameOps, tmp, path, ctx);
    },
    mkdir: (path) => sftpMkdirP(sftp, path),
  };
}

/** One SFTP channel for what `fn` does. */
export async function withSshFiles<T>(client: Client, fn: (files: MachineFiles) => Promise<T>, windows = false): Promise<T> {
  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((err, s) => (err ? reject(err) : resolve(s)));
  });
  try {
    return await fn(filesOver(sftp, windows));
  } finally {
    sftp.end();
  }
}
