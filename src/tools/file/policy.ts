// Path policy for file_* tools — blacklist (not whitelist) since the
// user explicitly wants agents to be able to write outside the
// workspace (their own persona files, the global config, etc.).
//
// Two distinct rules apply:
//
//  - WRITE blacklist: paths the agent must never modify. Includes
//    system dirs (/etc, /usr, ...), credential stores (~/.ssh,
//    ~/.gnupg, ...), other agents' private state, and somora's own
//    internal session/index files. Realpath-resolved so symlink
//    escapes are caught.
//
//  - READ blacklist: smaller — only the things that should never be
//    fed to the model regardless of usefulness (private SSH keys,
//    /etc/shadow). Other paths are readable.
//
// What this is NOT: a security boundary against an agent that means
// harm. It is a guard rail against accidents and against feeding
// secrets to a model by mistake. Symlinks are resolved; HARDLINKS are
// not visible to realpath, and the check happens before the I/O, not on
// the open file (reports 2026-09-15). Closing that here would buy
// nothing while `exec` is available: whoever can run `ln` to set the
// trick up can run `cp` without it. A real boundary has to start at
// exec, not at file_*.
//
// Workspace resolution: relative paths resolve against the agent's
// workspace dir (per-agent override > config.workspace.default).
// Absolute paths pass through.

import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, normalize, resolve, sep } from 'node:path';
import { isWindowsHome, normalizeRemote, toSftpPath, withoutAliases } from '../../machines/platform.ts';
import type { Config } from '../../config/types.ts';
import { loadPersona } from '../../persona/loader.ts';
import { effectiveWorkspace } from '../../server/workspace.ts';
import { pinnedWorkdir } from '../../server/session-workdir.ts';

const HOME = homedir();
const SOMORA_HOME = process.env.SOMORA_HOME ?? `${HOME}/.somora`;

// System paths blocked regardless of which user/home — absolute on any
// host, so they apply unchanged to local AND remote targets.
const SYSTEM_BLOCK = [
  '/etc/shadow',
  '/etc/sudoers',
  '/etc/ssh',
  '/boot',
  '/sys',
  '/proc',
];

// Credential stores blocked relative to a user's home dir. Kept as
// home-relative suffixes so the same list resolves against the LOCAL
// home (ABSOLUTE_BLOCK below) or a REMOTE host's home
// (checkRemoteReadAllowed) — `~` differs per host.
const HOME_RELATIVE_BLOCK = ['.ssh', '.gnupg', '.aws/credentials', '.kube/config'];

// System paths and credential stores blocked for both read and write on
// the LOCAL host (somora server's own home).
const ABSOLUTE_BLOCK = [
  ...SYSTEM_BLOCK,
  ...HOME_RELATIVE_BLOCK.map((p) => `${HOME}/${p}`),
];

// Additional write-only blocks: system dirs that are reasonable to
// READ (some apps have config in /etc) but never to write.
const WRITE_ONLY_BLOCK = [
  '/etc',
  '/usr',
  '/boot',
  '/sys',
  '/proc',
  '/dev',
];

// somora's own internal state — agents must never touch these directly.
// Cross-agent persona/memory/agent.yaml IS writable (intentional —
// agents collaboratively edit each other in this design). What stays
// blocked is conversation history under any agent's sessions/, since
// that's append-only JSONL managed by the storage layer; tampering
// would corrupt cross-engine session-id meta and replay state.
const SOMORA_INTERNAL_BLOCK = [
  `${SOMORA_HOME}/known_hosts.json`, // SSH trust file
];

/**
 * Resolve a tool-input path into an absolute, realpath-checked path,
 * honouring the agent's workspace as the cwd for relative inputs.
 *
 * Returns null when the path is rejected by policy (with the reason).
 */
export interface ResolvedPath {
  absolute: string;
  workspace: string;
  /** True if the input path was relative (resolved against workspace). */
  wasRelative: boolean;
  /** Advisory: the relative path began with the workspace's own folder
   *  name, which almost always means the caller meant a workspace-
   *  relative path and is now nesting a copy. */
  warning?: string;
}

export async function resolveLocalPath(
  rawPath: string,
  agent: string,
  config: Config,
  /** The calling session: a project pinned there with a `workdir`
   *  makes that folder the root for relative paths (session-workdir.ts). */
  session?: string,
): Promise<ResolvedPath> {
  if (!rawPath || rawPath.trim().length === 0) {
    throw new Error('file path is empty');
  }
  const persona = await loadPersona(agent);
  if (!persona) throw new Error(`agent '${agent}' not found`);
  const workspace = (await pinnedWorkdir(agent, session)) ?? effectiveWorkspace(persona, config);

  const expanded = expandHome(rawPath);
  const wasRelative = !isAbsolute(expanded);
  const absolute = wasRelative ? resolve(workspace, expanded) : normalize(expanded);

  // `somoraworkspace/research/x.md` handed to a tool whose relative
  // root ALREADY IS ~/somoraworkspace lands in
  // ~/somoraworkspace/somoraworkspace/research/x.md. Persona rules
  // tend to spell paths home-relative, so flag it instead of silently
  // nesting (2026-08-08 report). Not an error — a nested dir with the
  // workspace's own name is legal, just almost never intended.
  const firstSegment = wasRelative ? expanded.split(/[\\/]/)[0] : undefined;
  const rest = firstSegment ? expanded.slice(firstSegment.length + 1) : '';
  const warning =
    firstSegment && firstSegment === basename(workspace)
      ? `path starts with '${firstSegment}/' — relative paths already resolve against the workspace ` +
        `(${workspace}), so this resolves to ${absolute}. Drop the prefix if you meant ` +
        (rest ? `'${rest}'.` : 'the workspace root.')
      : undefined;

  return { absolute, workspace, wasRelative, ...(warning ? { warning } : {}) };
}

export function expandHome(p: string): string {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return `${HOME}/${p.slice(2)}`;
  return p;
}

interface PolicyResult {
  ok: boolean;
  reason?: string;
}

/**
 * Apply the read-blacklist. Always called for file_read.
 */
export function checkReadAllowed(absolute: string): PolicyResult {
  for (const blocked of ABSOLUTE_BLOCK) {
    if (isUnder(absolute, blocked)) {
      return { ok: false, reason: `read blocked: '${absolute}' is under '${blocked}'` };
    }
  }
  return { ok: true };
}

/**
 * The full local read check in one call: the path as given AND where
 * it really points (symlinks resolved). Throws the policy reason.
 *
 * Every local tool that returns file CONTENT must go through this.
 * file_read and file_list did; file_search and the image/PDF branch of
 * file_read did not (found 2026-09-21) — `file_search` with
 * `path: "~/.ssh"` returned key lines, no exec and no trick needed.
 */
export async function assertReadAllowed(absolute: string): Promise<void> {
  const policy = checkReadAllowed(absolute);
  if (!policy.ok) throw new Error(policy.reason);
  const real = await realpathSafeAncestor(absolute);
  const policyReal = checkReadAllowed(real);
  if (!policyReal.ok) throw new Error(policyReal.reason);
}

/**
 * Write-blacklist for a REMOTE host: what may not be read there may not
 * be written either (credential stores in the remote home, the system
 * paths). Deliberately NOT the local WRITE_ONLY_BLOCK — editing /etc on
 * a managed host is ordinary admin work for an agent with a root
 * resource. Before 2026-09-21 remote write/patch ran no policy at all:
 * `file_write({target, path:"~/.ssh/authorized_keys"})` went through
 * while the same path was refused for reading.
 */
export function checkRemoteWriteAllowed(absolute: string, remoteHome: string): PolicyResult {
  const read = checkRemoteReadAllowed(absolute, remoteHome);
  if (read.ok) return read;
  return { ok: false, reason: (read.reason ?? 'read blocked').replace(/^read blocked/, 'write blocked') };
}

/**
 * Read-blacklist for a REMOTE host. Same protection as checkReadAllowed,
 * but the home-relative credential stores resolve against the REMOTE
 * user's home (passed in) since `~` differs per host; the system paths
 * are absolute and apply unchanged.
 *
 * Before the Juni-Audit 2026-06 fix, remoteRead/remoteList/remoteSearch
 * ran NO read policy at all — `file_read({path:"~/.ssh/id_ed25519",
 * target:"<resource>"})` fed a remote private key straight into model
 * context even though `exec cat ~/.ssh/...` is blacklisted. This closes
 * the local-vs-remote asymmetry.
 */
export function checkRemoteReadAllowed(absolute: string, remoteHome: string): PolicyResult {
  if (isWindowsHome(remoteHome)) return checkWindowsReadAllowed(absolute, remoteHome);
  const home = remoteHome.replace(/\/+$/, '');
  const blocks = [
    ...SYSTEM_BLOCK,
    ...(home ? HOME_RELATIVE_BLOCK.map((p) => `${home}/${p}`) : []),
  ];
  for (const blocked of blocks) {
    if (isUnder(absolute, blocked)) {
      return {
        ok: false,
        reason: `read blocked: '${absolute}' is under '${blocked}' on the remote host`,
      };
    }
  }
  return { ok: true };
}

// The SSH server's keys (with administrators_authorized_keys, which lets
// anyone named there in as an administrator) and the registry hives with
// the password hashes, as paths below a drive.
const WINDOWS_SYSTEM_BLOCK = ['/ProgramData/ssh', '/Windows/System32/config'];

// A Windows name in DOS form: `SSH~1` is `.ssh`, `PROGRA~3` ProgramData.
// Its SFTP server takes them and keeps them in realpath, so the long name
// cannot be told from it: such a path is not taken at all.
const SHORT_NAME = /^[^~]{1,6}~\d{1,6}(\.[^.~]{0,3})?$/;

/** One name as Windows opens it: a `:stream` after it and its trailing
 *  dots and spaces dropped — `.SSH. ::$INDEX_ALLOCATION` opens `.SSH`
 *  (tried on Windows 11, 26H2). */
function windowsName(seg: string): string {
  return /^[A-Za-z]:$/.test(seg) || /^\.+$/.test(seg) ? seg : seg.replace(/:.*$/s, '').replace(/[. ]+$/, '');
}

/** A Windows path as its file system reads it, to compare: no case, each
 *  name as windowsName, the names Windows keeps from XP replaced. */
function windowsComparable(path: string): string {
  const parts = toSftpPath(path).split('/').map(windowsName);
  return withoutAliases(normalizeRemote(parts.join('/'))).toLowerCase().replace(/\/+$/, '');
}

/**
 * checkRemoteReadAllowed for a Windows machine: the same stores under its
 * home and WINDOWS_SYSTEM_BLOCK.
 */
function checkWindowsReadAllowed(absolute: string, remoteHome: string): PolicyResult {
  if (toSftpPath(absolute).split('/').some((seg) => SHORT_NAME.test(windowsName(seg)))) {
    return { ok: false, reason: `read blocked: '${absolute}' has a short (8.3) name in it; write the full names of the folders` };
  }
  const home = remoteHome.replace(/\/+$/, '');
  // `/x` without a drive is on the drive somora is on there: the home's.
  const given = toSftpPath(absolute);
  const path = windowsComparable(/^\/[A-Za-z]:(\/|$)/.test(given) ? given : `${home.slice(0, 3)}${given.startsWith('/') ? '' : '/'}${given}`);
  const under = (root: string) => path === root || path.startsWith(`${root}/`);
  for (const blocked of HOME_RELATIVE_BLOCK.map((p) => `${home}/${p}`)) {
    if (under(windowsComparable(blocked))) return { ok: false, reason: `read blocked: '${absolute}' is under '${blocked}' on the remote host` };
  }
  // Windows may sit on another drive than the home: these on every drive.
  const drive = /^\/[a-z]:/.exec(path)?.[0];
  for (const blocked of WINDOWS_SYSTEM_BLOCK) {
    if (drive && under(`${drive}${blocked.toLowerCase()}`)) return { ok: false, reason: `read blocked: '${absolute}' is under '${blocked}' on the remote host` };
  }
  return { ok: true };
}

/**
 * Apply the write-blacklist. Always called for file_write/patch/delete.
 *
 * Cross-agent persona/memory/agent.yaml is intentionally writable —
 * agents are allowed to edit each other in this design. Only sessions/
 * dirs (any agent's) are blocked: those are append-only JSONL plus
 * meta files managed by the storage layer, and tampering corrupts
 * cross-engine session-id state.
 *
 * The `agent` param is unused for blacklist decisions today but kept
 * in the signature so future per-agent rules (e.g. "agent X can't
 * touch agent Y") have a place to land without churning callers.
 */
export function checkWriteAllowed(absolute: string, _agent: string): PolicyResult {
  for (const blocked of [...ABSOLUTE_BLOCK, ...WRITE_ONLY_BLOCK, ...SOMORA_INTERNAL_BLOCK]) {
    if (isUnder(absolute, blocked)) {
      return { ok: false, reason: `write blocked: '${absolute}' is under '${blocked}'` };
    }
  }
  // Block any agent's sessions/ dir — append-only JSONL conversation
  // history is managed by the storage layer; manual edits would
  // corrupt session-id meta and replay state.
  const agentsRoot = `${SOMORA_HOME}/agents`;
  if (isUnder(absolute, agentsRoot)) {
    const rel = absolute.slice(agentsRoot.length + 1).split(sep);
    if (rel.length >= 2 && rel[1] === 'sessions') {
      return {
        ok: false,
        reason: `write blocked: '${absolute}' is inside an agent's sessions/ dir (append-only conversation history, managed by the storage layer)`,
      };
    }
  }
  return { ok: true };
}

/** True for paths inside somora's own home (~/.somora): config, persona
 *  files, memory. file_patch runs exact-only there — a tolerant match
 *  landing one block off in agent.yaml or config.yaml is the costliest
 *  wrong edit there is. */
export function isSomoraInternalPath(absolute: string): boolean {
  return isUnder(absolute, SOMORA_HOME);
}

function isUnder(path: string, root: string): boolean {
  const p = normalize(path);
  const r = normalize(root);
  if (p === r) return true;
  return p.startsWith(r + sep);
}

/**
 * Realpath the closest existing ancestor of `absolute` and ensure
 * resolution can't escape via symlinks. For files that don't exist
 * yet (write-create), we walk up to find the nearest existing parent
 * and realpath that.
 */
export async function realpathSafeAncestor(absolute: string): Promise<string> {
  let probe = absolute;
  while (probe.length > 0 && probe !== sep) {
    try {
      return await realpath(probe);
    } catch {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return absolute;
}
