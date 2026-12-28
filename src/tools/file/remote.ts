// file_* tools with `target=<resource>`: paths, policy and results. The
// machine itself (src/machines) reads, writes and runs ripgrep.

import { posix } from 'node:path';
import type { Resource } from '../../config/types.ts';
import { expandPath, machinePath, normalizeOn } from '../../machines/index.ts';
import { isWindowsHome, NOT_THERE, toSftpPath } from '../../machines/platform.ts';
import { isNoSuchFile, type FileStat, type Machine, type MachineFiles, type WriteContext } from '../../machines/types.ts';
import { logger } from '../../server/logger.ts';
import {
  applyPatch,
  rgArgs,
  type ListEntry,
  type ListResult,
  type PatchResult,
  type ReadResult,
  type SearchOptions,
  type SearchResult,
  type WriteResult,
} from './local.ts';
import { checkRemoteReadAllowed, checkRemoteWriteAllowed } from './policy.ts';
import { formatRead } from './read-format.ts';
import { applyTextBudget, parseRgJson } from './search-window.ts';

/**
 * Resolve a remote path to an absolute server path. The machine does NOT
 * expand `~` (unlike a login shell), so we resolve the SSH user's
 * home via `realpath('.')` once per connection (cached) and join
 * relative inputs onto it. Same goes for `resource.workspace` if it's
 * tilde-prefixed. On Windows `C:\\x` and `C:/x` first become `/C:/x`,
 * the form its SFTP server takes (machines/platform.ts).
 *
 * Path resolution order:
 *  1. Absolute (`/foo/bar`) — normalize and return.
 *  2. Tilde-prefixed (`~`, `~/foo`) — expand against SSH user's home.
 *     Tilde overrides workspace; the user explicitly asked for $HOME.
 *  3. Bare relative + workspace set — join onto resolved workspace.
 *  4. Bare relative, no workspace — join onto SSH user's home.
 *
 * Bug history:
 *  - 2026-05-06: returned literal `~/_selftest/foo` for relative paths
 *    when no workspace was set; SFTP treated `~` as a real directory.
 *    Fixed by routing through expandPath.
 *  - 2026-05-09 (Ada Bug 5): when BOTH workspace was set AND user
 *    passed a `~/foo` path, the join produced `<workspace>/~/foo`
 *    (literal `~` dir under workspace) for file_write/file_patch.
 *    Fixed by branching on tilde BEFORE the workspace branch.
 */
async function resolveRemotePath(given: string, machine: Machine, resource: Resource): Promise<string> {
  // File tools need the home anyway: a path is only taken in the form
  // the machine's system really has (strict).
  const rawPath = await machinePath(machine, given, true);
  if (posix.isAbsolute(rawPath)) return normalizeOn(machine, rawPath, true);
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    return expandPath(machine, rawPath, true);
  }
  if (resource.workspace) {
    const workspaceAbs = await expandPath(machine, resource.workspace, true);
    return normalizeOn(machine, `${workspaceAbs}/${rawPath}`, true);
  }
  return expandPath(machine, rawPath, true);
}

const statOrNull = (files: MachineFiles, path: string): Promise<FileStat | null> => files.stat(path).catch(() => null);

/**
 * Replace a remote file's content atomically as an editor does: through a
 * symlink onto its target, with the target's permission bits — the same
 * rule as local.ts replaceFileContent (review 2026-11-30, C4/C5).
 * `allowTarget` re-checks the write policy when a link points somewhere
 * else.
 */
async function replaceFile(files: MachineFiles, remotePath: string, content: string, ctx: WriteContext, allowTarget: (target: string) => Promise<void>): Promise<void> {
  let dest = remotePath;
  const st = await statOrNull(files, remotePath);
  if (st) {
    dest = (await files.realpath(remotePath).catch(() => '')) || remotePath;
    if (dest !== remotePath) await allowTarget(dest);
  }
  await files.replace(dest, content, st ? st.mode & 0o7777 : undefined, ctx);
}

/** Largest remote file file_read downloads (images and PDFs are scaled
 *  or rendered afterwards; text is paged). */
export const REMOTE_READ_MAX_BYTES = 64 * 1024 * 1024;

/** Download a remote file for file_read, after the same read policy the
 *  text path applies. Refuses files over REMOTE_READ_MAX_BYTES before
 *  transferring anything. */
export async function remoteFetch(args: {
  machine: Machine;
  resource: Resource;
  path: string;
}): Promise<{ remotePath: string; buf: Buffer }> {
  const remotePath = await resolveRemotePath(args.path, args.machine, args.resource);
  const remoteHome = await args.machine.home();
  const policy = checkRemoteReadAllowed(remotePath, remoteHome);
  if (!policy.ok) throw new Error(policy.reason);
  const realPolicy = checkRemoteReadAllowed(await remoteRealpath(args.machine, remotePath), remoteHome);
  if (!realPolicy.ok) throw new Error(realPolicy.reason);
  const buf = await args.machine.files(async (files) => {
    const st = await files.stat(remotePath).catch((err: Error) => {
      throw isNoSuchFile(err) ? new Error(`file_read: no such file: ${args.machine.name}:${remotePath}`) : err;
    });
    if (st.size > REMOTE_READ_MAX_BYTES) {
      throw new Error(
        `file_read: ${remotePath} on ${args.machine.name} is ${st.size} bytes, more than file_read downloads (${REMOTE_READ_MAX_BYTES}). ` +
          'Narrow it on the remote first (head, tail, grep, ffmpeg for a frame) and read the result.',
      );
    }
    return files.read(remotePath);
  });
  return { remotePath, buf };
}

/** `/C:/x` (as Windows' SFTP server takes it) as `C:/x`: the form a shell
 *  there and an agent's next call both take. */
function shownWindowsPath(path: string): string {
  return path.replace(/^\/([A-Za-z]:)(?=\/|$)/, '$1');
}

function shownPaths(value: unknown, key?: string): unknown {
  if (typeof value === 'string') return key === 'path' || key === 'root' || key === 'files' ? shownWindowsPath(value) : value;
  if (Array.isArray(value)) return value.map((v) => shownPaths(v, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'content' ? v : shownPaths(v, k)]));
  }
  return value;
}

/** A remote file tool's result and errors with Windows paths shown as
 *  `C:/x` (PowerShell does not take `/C:/x`). Unix ones stay. */
export async function shownOn<T>(machine: Machine, run: () => Promise<T>): Promise<T> {
  const windows = machine.platform ? await machine.home().then(isWindowsHome, () => false) : false;
  try {
    const result = await run();
    return windows ? (shownPaths(result) as T) : result;
  } catch (err) {
    if (windows && err instanceof Error) err.message = err.message.replace(/(^|[\s'"`(])\/([A-Za-z]:)(?=\/|$|[\s'"`)])/g, '$1$2');
    throw err;
  }
}

/** A downloaded remote text file, shaped like localRead's result. */
export function remoteTextResult(remotePath: string, buf: Buffer, offset?: number, limit?: number): ReadResult {
  return {
    path: remotePath,
    workspace_relative: null, // remote workspace not tracked the same way
    bytes: buf.length,
    ...formatRead(buf.toString('utf8'), offset, limit),
  };
}

/** Remote write policy (see checkRemoteWriteAllowed). remoteWrite and
 *  remotePatch ran none before 2026-09-21. */
async function assertRemoteWriteAllowed(remotePath: string, machine: Machine): Promise<void> {
  const remoteHome = await machine.home();
  const policy = checkRemoteWriteAllowed(remotePath, remoteHome);
  if (!policy.ok) throw new Error(policy.reason);
  // On Unix a link is followed where the file is replaced (replaceFile).
  // On Windows a link or junction may sit anywhere on the way.
  if (isWindowsHome(remoteHome)) {
    const real = checkRemoteWriteAllowed(await remoteRealpath(machine, remotePath), remoteHome);
    if (!real.ok) throw new Error(real.reason);
  }
}

export async function remoteWrite(args: {
  machine: Machine;
  resource: Resource;
  path: string;
  content: string;
  mode: 'create' | 'overwrite' | 'append';
}): Promise<WriteResult> {
  const remotePath = await resolveRemotePath(args.path, args.machine, args.resource);
  await assertRemoteWriteAllowed(remotePath, args.machine);
  const parent = posix.dirname(remotePath);

  await args.machine.files(async (files) => {
    if (parent && parent !== '/' && parent !== '.') {
      await files.mkdir(parent);
    }
    const exists = (await statOrNull(files, remotePath)) !== null;
    if (args.mode === 'create' && exists) {
      throw new Error(`file_write: '${args.path}' already exists on '${args.machine.name}'`);
    }
    const ctx = { op: 'file_write', resource: args.machine.name };
    if (args.mode === 'append' && exists) {
      // A real append: two appenders both keep
      // their line, where read + rewrite kept only the last (C2).
      const existing = (await files.read(remotePath)).toString('utf8');
      const sep = existing.endsWith('\n') || existing.length === 0 ? '' : '\n';
      await files.append(remotePath, sep + args.content);
    } else if (args.mode === 'create') {
      // Exclusive create: refused, not overwritten, when another caller
      // made the file since the check above (C3).
      try {
        await files.create(remotePath, args.content);
      } catch (err) {
        if ((await statOrNull(files, remotePath)) !== null) throw new Error(`file_write: '${args.path}' already exists on '${args.machine.name}'`);
        throw err;
      }
    } else {
      await replaceFile(files, remotePath, args.content, ctx, (t) => assertRemoteWriteAllowed(t, args.machine));
    }
  });

  const finalStats = await args.machine.files((files) => statOrNull(files, remotePath));
  logger.info({
    msg: 'tool.file_write.remote',
    resource: args.machine.name,
    path: remotePath,
    mode: args.mode,
    bytes: finalStats?.size ?? 0,
  });
  return {
    path: remotePath,
    workspace_relative: null,
    mode: args.mode,
    bytes: finalStats?.size ?? 0,
  };
}

export async function remotePatch(args: {
  machine: Machine;
  resource: Resource;
  path: string;
  oldString: string;
  newString: string;
  replaceAll: boolean;
}): Promise<PatchResult> {
  const remotePath = await resolveRemotePath(args.path, args.machine, args.resource);
  await assertRemoteWriteAllowed(remotePath, args.machine);

  return args.machine.files(async (files) => {
    const stats = await statOrNull(files, remotePath);
    if (!stats) throw new Error(`file_patch: '${args.path}' does not exist on '${args.machine.name}'`);
    const original = (await files.read(remotePath)).toString('utf8');
    const { updated, ...described } = applyPatch(
      original,
      args.oldString,
      args.newString,
      args.replaceAll,
      true,
      `in '${args.path}' on '${args.machine.name}'`,
    );
    await replaceFile(files, remotePath, updated, { op: 'file_patch', resource: args.machine.name }, (t) => assertRemoteWriteAllowed(t, args.machine));
    return { path: remotePath, bytes: Buffer.byteLength(updated, 'utf8'), ...described };
  });
}

/**
 * Remote search with ripgrep there. File access has no content-search
 * primitive so we route through exec. JSON output for stable parsing
 * regardless of locale.
 */
export async function remoteSearch(args: {
  machine: Machine;
  resource: Resource;
  pattern: string;
  path?: string;
  limit?: number;
} & SearchOptions): Promise<SearchResult> {
  const limit = args.limit ?? 50;
  // file_search routes through ssh-exec'd ripgrep, which runs in a
  // login shell — that one DOES expand `~`. So passing
  // `resource.workspace ?? '.'` literal is fine here even with a
  // tilde, no resolution needed. Only relative path-args go
  // through resolveRemotePath for absolute disambiguation.
  // No path: '.' — the resolver puts the workspace in front itself
  // (also a `~/proj` one, which quoted for the shell below was never
  // expanded and rg found nothing). Passing the workspace here applied a
  // relative one twice (codex review).
  const remotePath = await resolveRemotePath(args.path ?? '.', args.machine, args.resource);
  // Block searching inside remote credential stores — file_search reads
  // and returns file contents (match lines), so it's a read path. Only
  // the model-supplied explicit path is checked; the workspace default
  // is operator-configured. The path is already resolved to an
  // absolute when args.path is set. (Juni-Audit 2026-06.)
  const remoteHome = await args.machine.home();
  // rg searches where the path really leads: hits are then checked where
  // they are, not under a link's name (as remoteList does).
  const realRoot = await remoteRealpath(args.machine, remotePath);
  for (const p of [remotePath, realRoot]) {
    const policy = checkRemoteReadAllowed(p, remoteHome);
    if (!policy.ok) throw new Error(policy.reason);
  }
  // The start was allowed; a hit below it may still not be (a search
  // from /etc reaching /etc/shadow, from ~ reaching ~/.aws). Drop those
  // hits, as the local search does.
  // rg on Windows names hits `C:\\x\\y`: in the form of the other paths.
  const windows = isWindowsHome(remoteHome);
  const own = (path: string): string => (windows ? toSftpPath(path) : path);
  const allowed = (path: string): boolean => checkRemoteReadAllowed(path.startsWith('/') ? path : `${realRoot.replace(/\/+$/, '')}/${path}`, remoteHome).ok;
  const { pattern, include, caseInsensitive, context, filesOnly } = args;
  const result = await args.machine.search({ path: realRoot, pattern, limit, include, caseInsensitive, context, filesOnly }, { timeoutMs: 30_000 });
  // On Windows rg is started by a script that says so (machines/platform.ts).
  if (windows && result.code === NOT_THERE) {
    throw new Error(`file_search on '${args.machine.name}': ripgrep (rg) is not installed there. Install it with 'winget install BurntSushi.ripgrep.MSVC'.`);
  }
  if (result.code !== 0 && result.stdout === '') {
    // rg returns 1 when no matches — empty hits, not an error.
    if (result.code === 1) {
      return { count: 0, truncated: false, hits: [], ...(args.filesOnly ? { files: [] } : {}) };
    }
    // 127 = command not found
    if (result.code === 127 || result.stderr.includes('command not found') || result.stderr.includes('No such file')) {
      throw new Error(
        `file_search on '${args.machine.name}': ripgrep (rg) not installed. ` +
          `Install via the remote's package manager — e.g. ` +
          `'brew install ripgrep' (macOS), ` +
          `'apt install ripgrep' (Debian/Ubuntu), ` +
          `'dnf install ripgrep' (Fedora/RHEL), or ` +
          `'pacman -S ripgrep' (Arch).`,
      );
    }
    throw new Error(`file_search on '${args.machine.name}': rg exited ${result.code}: ${result.stderr.slice(0, 300)}`);
  }
  if (args.filesOnly) {
    // A name may end in spaces or \r (Unix): only Windows' line end goes.
    const all = result.stdout.split('\n').map((l) => own(windows ? l.replace(/\r$/, '') : l)).filter((l) => l.trim() !== '' && allowed(l));
    const files = all.slice(0, limit);
    return { count: files.length, truncated: result.truncated || all.length > limit, hits: [], files };
  }
  const parsed = parseRgJson(result.stdout, limit);
  const budgeted = applyTextBudget(parsed.hits.map((h) => ({ ...h, path: own(h.path) })).filter((h) => allowed(h.path)));
  return {
    count: budgeted.hits.length,
    truncated: result.truncated || parsed.hitLimitReached || budgeted.truncated,
    hits: budgeted.hits,
  };
}

/** The path with symlinks resolved on the remote or the
 *  path itself when it does not exist yet. The read policy is checked on
 *  this one too: locally symlinks are resolved before the check, and
 *  `~/k -> ~/.ssh/id_ed25519` was readable remotely (Fable review
 *  2026-11-10 Nr. 11). */
function remoteRealpath(machine: Machine, path: string): Promise<string> {
  return machine
    .files((files) => files.realpath(path))
    .catch((err) => {
      // Only a missing path. After a broken connection the next call gets
      // a new one, and a link nobody resolved would pass the policy.
      if (isNoSuchFile(err)) return path;
      throw err;
    });
}

// ─────────────────────────────────────────────────────────────────────
// remoteList — file_list
// ─────────────────────────────────────────────────────────────────────

const REMOTE_LIST_HARD_CAP = 5_000;

export async function remoteList(args: {
  machine: Machine;
  resource: Resource;
  path: string;
  recursive?: boolean;
  sortBy?: 'mtime' | 'name' | 'size';
  limit?: number;
  glob?: string;
  /** Default true: recursive listings skip .gitignore'd paths via
   *  `rg --files` on the remote when rg is there; otherwise a walk. */
  respectGitignore?: boolean;
}): Promise<ListResult> {
  const fullPath = await resolveRemotePath(args.path, args.machine, args.resource);
  // Block listing inside remote credential stores — directory listings
  // of ~/.ssh etc. leak key filenames; the local list path enforces the
  // same. (Juni-Audit 2026-06.)
  const remoteHome = await args.machine.home();
  const listPolicy = checkRemoteReadAllowed(fullPath, remoteHome);
  if (!listPolicy.ok) throw new Error(listPolicy.reason);
  const recursive = Boolean(args.recursive);
  const matchGlob = args.glob ? compileGlob(args.glob) : null;
  const sortBy = args.sortBy ?? 'name';
  const limit = Math.min(args.limit ?? 200, REMOTE_LIST_HARD_CAP);

  const collected: ListEntry[] = [];
  // Below an open folder may lie a closed one (C:/ProgramData/ssh under
  // C:/ProgramData, /etc/ssh under /etc): it and what is in it are left out.
  const allowed = (path: string): boolean => checkRemoteReadAllowed(path, remoteHome).ok;
  await args.machine.files(async (files) => {
    const realRoot = await files.realpath(fullPath);
    // Windows' realpath (machines/ssh-files.ts) also answers for a path
    // that is not there: a folder that is not there is no empty one.
    await files.stat(realRoot).catch((err: unknown) => {
      throw isNoSuchFile(err) ? new Error(`file_list: no such folder: ${args.machine.name}:${fullPath}`) : err;
    });
    // A symlink to a blocked folder is listed as that folder.
    const realPolicy = checkRemoteReadAllowed(realRoot, remoteHome);
    if (!realPolicy.ok) throw new Error(realPolicy.reason);
    if (recursive && args.respectGitignore !== false) {
      const found = await remoteRgFiles(args.machine, realRoot);
      if (found !== null) {
        await collectFromRemoteFileList(files, realRoot, found, collected, matchGlob, allowed);
        return;
      }
    }
    await walk(files, realRoot, realRoot, recursive, collected, matchGlob, allowed);
  });

  collected.sort((a, b) => {
    if (sortBy === 'mtime') return b.mtime - a.mtime;
    if (sortBy === 'size') return b.size - a.size;
    return a.path.localeCompare(b.path);
  });

  const truncated = collected.length > limit;
  const entries = collected.slice(0, limit);

  return {
    root: fullPath,
    count: entries.length,
    truncated,
    entries,
  };
}

/**
 * Compiled glob — keeps the original-string `hasSlash` flag alongside
 * the RegExp because the regex source itself is unreliable for that
 * check (the compiled `[^/]*` always contains `/`). hasSlash decides
 * whether walk matches against the relative path or just basename.
 */
interface CompiledGlob {
  re: RegExp;
  hasSlash: boolean;
}

async function walk(
  files: MachineFiles,
  root: string,
  current: string,
  recursive: boolean,
  out: ListEntry[],
  glob: CompiledGlob | null,
  allowed: (path: string) => boolean,
): Promise<void> {
  const dirents = await files.readdir(current).catch(() => []);
  for (const d of dirents) {
    if (d.name.startsWith('.')) {
      if (!glob || !glob.re.test(d.name)) continue;
    }
    const full = posix.join(current, d.name);
    if (!allowed(full)) continue;
    // Mode bits: a directory is S_IFDIR (0o040000).
    const isDir = (d.mode & 0o170000) === 0o040000;
    const isFile = (d.mode & 0o170000) === 0o100000;
    const type: ListEntry['type'] = isDir ? 'dir' : isFile ? 'file' : 'other';
    if (glob) {
      // Without `/` in the user's pattern → basename match (so `*.md`
      // recursively finds files in subdirs). With `/` → match against
      // path relative to listing root (so `notes/*.md` is positional).
      const rel = posix.relative(root, full);
      const target = glob.hasSlash ? rel : d.name;
      if (!glob.re.test(target)) {
        if (type === 'dir' && recursive) {
          await walk(files, root, full, recursive, out, glob, allowed);
        }
        continue;
      }
    }
    out.push({
      path: full,
      workspace_relative: null,
      type,
      size: d.size,
      // Seconds; ms for parity with local.
      mtime: d.mtime * 1000,
      ctime: d.mtime * 1000, // not told by every machine
    });
    if (out.length >= REMOTE_LIST_HARD_CAP) return;
    if (type === 'dir' && recursive) {
      await walk(files, root, full, recursive, out, glob, allowed);
    }
  }
}

/** `rg --files` on the remote host — relative paths, or null when rg is
 *  missing there (the walk then takes over, without ignore rules). */
async function remoteRgFiles(machine: Machine, root: string): Promise<string[] | null> {
  const result = await machine.search({ path: root }, { timeoutMs: 30_000 });
  if (result.code === 127 || result.stderr.includes('command not found')) return null;
  if (result.code !== 0 && result.code !== 1 && result.stdout === '') return null;
  const windows = isWindowsHome(await machine.home());
  return result.stdout
    .split(windows ? /\r?\n/ : '\n')
    .filter((l) => l !== '')
    .map((p) => posix.relative(root, windows ? toSftpPath(p) : p));
}

async function collectFromRemoteFileList(
  files: MachineFiles,
  root: string,
  found: string[],
  out: ListEntry[],
  glob: CompiledGlob | null,
  allowed: (path: string) => boolean,
): Promise<void> {
  const dirs = new Set<string>();
  for (const rel of found) {
    let parent = posix.dirname(rel);
    while (parent && parent !== '.' && !dirs.has(parent)) {
      dirs.add(parent);
      parent = posix.dirname(parent);
    }
  }
  const candidates = [
    ...[...dirs].map((rel) => ({ rel, type: 'dir' as const })),
    ...found.map((rel) => ({ rel, type: 'file' as const })),
  ];
  for (const c of candidates) {
    if (glob) {
      const target = glob.hasSlash ? c.rel : posix.basename(c.rel);
      if (!glob.re.test(target)) continue;
    }
    const full = posix.join(root, c.rel);
    if (!allowed(full)) continue;
    const st = await statOrNull(files, full);
    if (!st) continue;
    out.push({
      path: full,
      workspace_relative: null,
      type: c.type,
      size: st.size,
      mtime: st.mtime * 1000,
      ctime: st.mtime * 1000,
    });
    if (out.length >= REMOTE_LIST_HARD_CAP) return;
  }
}

function compileGlob(glob: string): CompiledGlob {
  // hasSlash captures the user's intent BEFORE we expand the pattern —
  // walk uses it to decide basename vs relative-path matching.
  // The compiled regex source has `/` from `[^/]*` so it can't tell us.
  const hasSlash = glob.includes('/');
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped
    .replace(/\*\*/g, ' ')
    .replace(/\*/g, '[^/]*')
    .replace(/ /g, '.*')
    .replace(/\?/g, '[^/]');
  return { re: new RegExp(`^${pattern}$`), hasSlash };
}
