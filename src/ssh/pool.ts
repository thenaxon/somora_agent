// SSH connection pool — one cached Client per resource name. Lazy
// open on first use, idle-closed after IDLE_TIMEOUT_MS, keepalive
// pings every 30s to detect broken connections quickly.
//
// Auth: private key file only (no passwords, no agent forwarding).
// The keyfile is loaded once at first connect and kept in process
// memory for the pool's lifetime.
//
// All file_* and exec tools that target a remote resource go through
// here. Single chokepoint = single place for logging, lifecycle,
// host-key verification, and (later) connection-level metrics.

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { Client, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import type { SshResource } from '../config/types.ts';
import { logger } from '../server/logger.ts';
import { isWindowsHome, type Platform, SHELL_PROBE, UNIX, windowsFromProbe } from '../machines/platform.ts';
import { remoteExec } from './exec.ts';
import { verifyHostKey } from './known-hosts.ts';

const READY_TIMEOUT_MS = 15_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const HOME_TIMEOUT_MS = 10_000;
let IDLE_TIMEOUT_MS = 5 * 60_000;
export function setIdleTimeoutForTests(ms: number): void {
  IDLE_TIMEOUT_MS = ms;
}

interface PooledConnection {
  client: Client;
  resourceName: string;
  resource: SshResource;
  lastUsedAt: number;
  idleTimer: NodeJS.Timeout | null;
  /** Resolves when the underlying client emits 'ready'. */
  readyP: Promise<Client>;
  /** Set when the connection has emitted 'error' or 'close'. */
  closed: boolean;
  /**
   * Cached absolute home path for the SSH user, resolved once via
   * SFTP `realpath('.')`. Used to expand relative paths and `~`-paths
   * for SFTP operations — SFTP itself does NOT expand tilde, so
   * passing `~/foo` literal creates a directory named `~` (the user's
   * Bug 2026-05-06). Filled lazily by getResourceHome().
   */
  home?: string;
  /** In-flight home-resolution promise, dedupe concurrent callers. */
  homeP?: Promise<string>;
  /** Which system and shell are there (getResourcePlatform), with its
   *  in-flight promise. */
  platform?: Platform;
  platformP?: Promise<Platform>;
  /** SFTP failed when the platform was asked; logged once. */
  platformUnknownLogged?: boolean;
  /** SFTP did not answer in time: until then it is not asked again on
   *  this connection, so no stalled channels pile up on it. */
  homeQuietUntil?: number;
  homeError?: Error;
  /** Who is using it right now (a running command, an open terminal, an
   *  external agent's ACP channel): while any hold is out, the idle timer
   *  does not close the connection. */
  holds: number;
}

const pool = new Map<string, PooledConnection>();

/** True when the fields that shape the actual TCP/auth session are
 *  unchanged. Anything else (workspace, description, …) can change
 *  without forcing a reconnect. */
function sameConnectTarget(a: SshResource, b: SshResource): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    a.user === b.user &&
    a.keyPath === b.keyPath &&
    a.hostKey === b.hostKey
  );
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

async function loadKey(keyPath: string): Promise<Buffer> {
  const expanded = expandHome(keyPath);
  return readFile(expanded);
}

/**
 * Acquire a ready ssh2 Client for a named resource. Reuses pooled
 * connection if alive, opens a new one otherwise. Refreshes the
 * idle timer on every call.
 */
export async function getConnection(
  resourceName: string,
  resource: SshResource,
): Promise<Client> {
  const existing = pool.get(resourceName);
  if (existing && !existing.closed) {
    if (sameConnectTarget(existing.resource, resource)) {
      bumpIdle(existing);
      return existing.readyP;
    }
    // Resource config changed under us (host/port/user/key edited in
    // config.yaml). The pool used to keep serving the OLD host for up
    // to 5 minutes until idle-close (Juni-Audit 2026-06) — drop the
    // stale connection and dial the fresh target instead.
    logger.info({
      msg: 'ssh.config_changed_reconnect',
      resource: resourceName,
      oldHost: existing.resource.host,
      newHost: resource.host,
    });
    existing.closed = true;
    if (existing.idleTimer) clearTimeout(existing.idleTimer);
    pool.delete(resourceName);
    try {
      existing.client.end();
    } catch {
      /* best-effort */
    }
  }

  const client = new Client();
  let resolveReady!: (c: Client) => void;
  let rejectReady!: (err: Error) => void;
  const readyP = new Promise<Client>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  const entry: PooledConnection = {
    client,
    resourceName,
    resource,
    lastUsedAt: Date.now(),
    idleTimer: null,
    readyP,
    closed: false,
    holds: 0,
  };
  pool.set(resourceName, entry);

  client.on('ready', () => {
    bumpIdle(entry);
    logger.info({
      msg: 'ssh.connect.ready',
      resource: resourceName,
      host: resource.host,
      port: resource.port,
      user: resource.user,
    });
    resolveReady(client);
  });
  // Set by the host-key check below when it refuses the server's key.
  let hostKeyRefusal: string | null = null;
  client.on('error', (err) => {
    entry.closed = true;
    logger.warn({
      msg: 'ssh.connect.error',
      resource: resourceName,
      err: err.message,
    });
    // ssh2 reports a refused host key as "Host denied (verification
    // failed)". The reason — which key was expected, and what to do —
    // belongs in the error the caller sees, not only in the log.
    rejectReady(hostKeyRefusal ? new Error(`ssh: ${hostKeyRefusal}`) : err);
  });
  client.on('close', () => {
    entry.closed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    // Only evict OUR entry — after a config-changed reconnect the name
    // may already point at a fresh connection, and the old socket's
    // late close must not tear that one down.
    if (pool.get(resourceName) === entry) {
      pool.delete(resourceName);
    }
    logger.info({ msg: 'ssh.connect.closed', resource: resourceName });
  });

  // Host-key verifier per ssh2's hostVerifier callback. Returns boolean
  // synchronously; we resolve TOFU/strict beforehand.
  let keyBlob: Buffer;
  try {
    keyBlob = await loadKey(resource.keyPath);
  } catch (err) {
    entry.closed = true;
    pool.delete(resourceName);
    throw new Error(
      `ssh: cannot read keyfile '${resource.keyPath}' for resource '${resourceName}': ${(err as Error).message}`,
    );
  }

  const cfg: ConnectConfig = {
    host: resource.host,
    port: resource.port,
    username: resource.user,
    privateKey: keyBlob,
    readyTimeout: READY_TIMEOUT_MS,
    keepaliveInterval: KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: 3,
    // ssh2 hostVerifier callback: sync, must return a boolean during
    // the handshake. We resolve TOFU/strict synchronously (known_hosts
    // is loaded sync from a small file) so the pin write happens BEFORE
    // we accept. On mismatch we log and return false; ssh2 then aborts
    // the handshake and emits 'error', which rejects readyP.
    hostVerifier: (hostKey: Buffer | string): boolean => {
      const buf = typeof hostKey === 'string' ? Buffer.from(hostKey, 'hex') : hostKey;
      const result = verifyHostKey({
        resourceName,
        hostKeyBuf: buf,
        expected: resource.hostKey,
      });
      if (!result.ok) {
        hostKeyRefusal = result.reason;
        logger.warn({
          msg: 'ssh.host_key.refused',
          resource: resourceName,
          reason: result.reason,
        });
      }
      return result.ok;
    },
  };

  client.connect(cfg);
  return readyP;
}

function bumpIdle(entry: PooledConnection): void {
  entry.lastUsedAt = Date.now();
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  if (entry.holds > 0) return;
  entry.idleTimer = setTimeout(() => {
    if (entry.closed) return;
    logger.info({ msg: 'ssh.idle_close', resource: entry.resourceName });
    try {
      entry.client.end();
    } catch {
      /* best-effort */
    }
  }, IDLE_TIMEOUT_MS);
}

/**
 * A ready connection that stays open until `release()` — for a channel
 * that lives longer than one command (an external agent's ACP session,
 * which may sit quiet for minutes between prompts). The idle timer
 * starts again when the last hold is released.
 */
export async function holdConnection(
  resourceName: string,
  resource: SshResource,
): Promise<{ client: Client; release: () => void }> {
  const client = await getConnection(resourceName, resource);
  const entry = pool.get(resourceName);
  if (!entry || entry.client !== client) return { client, release: () => {} };
  entry.holds += 1;
  bumpIdle(entry);
  let released = false;
  return {
    client,
    release: () => {
      if (released) return;
      released = true;
      entry.holds = Math.max(0, entry.holds - 1);
      if (!entry.closed) bumpIdle(entry);
    },
  };
}

/** The connection for as long as `fn` runs. Without the hold, a command
 *  that ran longer than the idle time lost its connection. */
export async function withConnection<T>(resourceName: string, resource: SshResource, fn: (client: Client) => Promise<T>): Promise<T> {
  const held = await holdConnection(resourceName, resource);
  try {
    return await fn(held.client);
  } finally {
    held.release();
  }
}

/**
 * Close every pooled connection. Server-shutdown hook.
 */
export async function shutdownSshPool(): Promise<void> {
  const entries = [...pool.values()];
  pool.clear();
  for (const e of entries) {
    if (e.idleTimer) clearTimeout(e.idleTimer);
    try {
      e.client.end();
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Resolve the SSH user's absolute home directory on the remote and
 * cache it on the pooled connection. SFTP starts in `$HOME` after
 * login, so `realpath('.')` returns the home. Called by remote-path
 * resolvers before passing paths to SFTP — SFTP does NOT expand
 * tilde, and a literal `~/foo` would land in a directory named `~`.
 */
export async function getResourceHome(
  resourceName: string,
  resource: SshResource,
): Promise<string> {
  const client = await getConnection(resourceName, resource);
  const entry = pool.get(resourceName);
  if (!entry) throw new Error(`ssh: connection vanished for '${resourceName}'`);
  if (entry.home) return entry.home;
  if (entry.homeError && Date.now() < (entry.homeQuietUntil ?? 0)) throw entry.homeError;
  if (entry.homeP) return entry.homeP;
  entry.homeP = new Promise<string>((resolve, reject) => {
    // A server that takes the connection but never answers for SFTP must
    // not hold every command up (getResourcePlatform asks this first). The
    // connection stays (terminals and commands on it go on); SFTP is not
    // asked again on it for a minute, and a channel that opens late is
    // closed then.
    let open: SFTPWrapper | null = null;
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      open?.end();
      entry.homeError = new Error(`ssh: '${resourceName}' did not answer for SFTP within ${HOME_TIMEOUT_MS / 1000} s`);
      entry.homeQuietUntil = Date.now() + 60_000;
      reject(entry.homeError);
    }, HOME_TIMEOUT_MS);
    // A server without SFTP (or one failing now) is not asked again on
    // this connection for a minute: each try may leave a channel open.
    const failed = (err: Error) => {
      entry.homeError = err;
      entry.homeQuietUntil = Date.now() + 60_000;
      reject(err);
    };
    client.sftp((err, sftp: SFTPWrapper) => {
      if (err) {
        clearTimeout(timer);
        return failed(err);
      }
      if (late) return sftp.end();
      open = sftp;
      sftp.realpath('.', (rpErr, abs) => {
        clearTimeout(timer);
        sftp.end();
        if (late) return;
        if (rpErr) return failed(rpErr);
        const home = posix.normalize(String(abs));
        entry.home = home;
        logger.info({ msg: 'ssh.home_resolved', resource: resourceName, home });
        resolve(home);
      });
    });
  }).finally(() => {
    entry.homeP = undefined;
  });
  return entry.homeP;
}

/** The system the resource was found to be on its open connection, if it
 *  was asked already: for hints that must not connect again. */
export function knownResourcePlatform(resourceName: string): Platform | null {
  return pool.get(resourceName)?.platform ?? null;
}

/**
 * Which system the resource is, once per connection: Windows when its
 * SFTP server names the home `/C:/…`, and then which shell runs commands
 * there (machines/platform.ts).
 */
export async function getResourcePlatform(resourceName: string, resource: SshResource): Promise<Platform> {
  // Without SFTP there (a server with the subsystem off, or it failing
  // this once) there is no home to tell by: commands go as on Unix, as
  // before Windows was known, and the next call asks again.
  const home = await getResourceHome(resourceName, resource).catch((err: Error) => {
    const entry = pool.get(resourceName);
    if (!entry || entry.closed) throw err;
    if (!entry.platformUnknownLogged) logger.warn({ msg: 'ssh.platform_unknown', resource: resourceName, err: err.message });
    entry.platformUnknownLogged = true;
    return null;
  });
  if (home === null) return UNIX;
  const entry = pool.get(resourceName);
  if (!entry) throw new Error(`ssh: connection vanished for '${resourceName}'`);
  if (entry.platform) return entry.platform;
  if (!isWindowsHome(home)) return (entry.platform = UNIX);
  if (entry.platformP) return entry.platformP;
  entry.platformP = entry.readyP
    .then((client) => remoteExec(client, SHELL_PROBE, { timeoutMs: 15_000 }))
    .then((r) => {
      // Only an answer that names the shell is kept; a slow or failed one
      // is asked again with the next call.
      const platform = r.code === 0 ? windowsFromProbe(r.stdout) : null;
      if (!platform) throw new Error(`ssh: '${resourceName}' is Windows, but its shell did not say which it is (exit ${r.code}: ${(r.stdout + r.stderr).trim().slice(0, 200)})`);
      entry.platform = platform;
      logger.info({ msg: 'ssh.platform_resolved', resource: resourceName, ...platform });
      return platform;
    })
    .finally(() => {
      entry.platformP = undefined;
    });
  return entry.platformP;
}

/**
 * Diagnostic snapshot — used by resource_test and ops/healthz later.
 */
export function poolSnapshot(): Array<{
  resource: string;
  ready: boolean;
  idleMs: number;
}> {
  const now = Date.now();
  const out: Array<{ resource: string; ready: boolean; idleMs: number }> = [];
  for (const [name, entry] of pool.entries()) {
    out.push({
      resource: name,
      ready: !entry.closed,
      idleMs: now - entry.lastUsedAt,
    });
  }
  return out;
}
