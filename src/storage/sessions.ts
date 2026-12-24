// Filesystem session storage. Layout under SOMORA_HOME (default ~/.somora):
//
//   agents/<agent>/sessions/
//     main.jsonl                          ← magic, always conceptually present
//     main.meta.json
//     20260430-143022_projekt-x.jsonl     ← additional sessions
//     20260430-143022_projekt-x.meta.json
//
// JSONL = one NormalizedEvent per line (append-only, never rewritten).
// Meta JSON = free-form per-session metadata (engine session-id, slug,
// createdAt, future stats).
//
// Session resolution (DECISIONS #13):
//   ref === "main"           → "main"  (always returned, even if file missing)
//   ref matches exact-id     → that exact id (404 if file missing)
//   ref is a slug            → newest existing file with that slug (404 if none)

import { access, appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SessionMeta, SessionMetaStore } from '../engine/types.ts';
import type { NormalizedEvent } from '../types/events.ts';
import { paginateHistory, type HistoryPage } from '../server/history-page.ts';
import { isPeerSession, isQuietSession, isSubagentSession } from '../tools/gating.ts';
import { assertNotRenaming } from '../persona/rename-lock.ts';

const EXACT_ID_PATTERN = /^\d{8}-\d{6}_[A-Za-z0-9_-]+$/;
const VALID_SLUG = /^[A-Za-z0-9_-]+$/;

const SOMORA_HOME = process.env.SOMORA_HOME ?? join(homedir(), '.somora');

const VALID_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

function sanitize(name: string, kind: 'agent' | 'session'): string {
  if (!VALID_NAME.test(name)) {
    throw new Error(`invalid ${kind} name: ${JSON.stringify(name)}`);
  }
  return name;
}

function sessionDir(agent: string): string {
  return join(SOMORA_HOME, 'agents', sanitize(agent, 'agent'), 'sessions');
}

function jsonlPath(agent: string, session: string): string {
  return join(sessionDir(agent), `${sanitize(session, 'session')}.jsonl`);
}

function metaPath(agent: string, session: string): string {
  return join(sessionDir(agent), `${sanitize(session, 'session')}.meta.json`);
}

async function ensureDir(agent: string): Promise<void> {
  // Mid-rename the folder is moving: a write here would make the old
  // one again (or the new one before the move) and strand the session.
  assertNotRenaming(agent);
  await mkdir(sessionDir(agent), { recursive: true });
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function getHistory(agent: string, session: string): Promise<NormalizedEvent[]> {
  let raw: string;
  try {
    raw = await readFile(jsonlPath(agent, session), 'utf8');
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const events: NormalizedEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as NormalizedEvent);
    } catch {
      // skip malformed lines — never block readback on a single bad row
    }
  }
  return events;
}

/** Bytes read per step when reading a session from its end. */
const TAIL_CHUNK = 1 << 20;

/**
 * One page of a session's history (see paginateHistory), read from the
 * END of the JSONL: only as many 1 MiB steps as the page needs. Every
 * client asks for the last 100–200 events; reading the whole file for
 * that took 1.5–3 s on a 280 MB main session (2026-12-23). The result
 * equals paginateHistory over getHistory: reading stops only once the
 * page starts after the first event read, so the same-ts group at its
 * boundary is whole and hasMore is known.
 */
export async function getHistoryPage(
  agent: string,
  session: string,
  limit: number,
  before: number,
  chunkBytes = TAIL_CHUNK,
): Promise<HistoryPage<NormalizedEvent>> {
  let fh;
  try {
    fh = await open(jsonlPath(agent, session), 'r');
  } catch (err) {
    if (isEnoent(err)) return { events: [], hasMore: false, oldestTs: null };
    throw err;
  }
  try {
    const { size } = await fh.stat();
    let pos = size;
    let carry: Buffer = Buffer.alloc(0); // start of a line whose beginning is not read yet
    const batches: NormalizedEvent[][] = []; // newest batch first
    let older = 0; // events with ts < before read so far
    for (;;) {
      const len = Math.min(chunkBytes, pos);
      pos -= len;
      const chunk = Buffer.alloc(len);
      // read() may return fewer bytes than asked: fill the whole range.
      for (let got = 0; got < len; ) {
        const { bytesRead } = await fh.read(chunk, got, len - got, pos + got);
        if (bytesRead === 0) throw new Error(`session file shrank while reading: ${agent}/${session}`);
        got += bytesRead;
      }
      let buf = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      if (pos > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          carry = buf; // one line longer than a chunk: keep reading
          continue;
        }
        carry = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);
      } else {
        carry = Buffer.alloc(0);
      }
      const batch: NormalizedEvent[] = [];
      for (const line of buf.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const ev = JSON.parse(line) as NormalizedEvent;
          batch.push(ev);
          if (ev.ts < before) older++;
        } catch {
          // skip malformed lines, as getHistory does
        }
      }
      batches.push(batch);
      if (pos === 0 || older > limit) {
        const read = batches.reverse().flat();
        batches.length = 0;
        const page = paginateHistory(read, limit, before);
        if (pos === 0 || page.hasMore) return page;
        batches.push(read); // the boundary group reaches the oldest event read: read on
      }
    }
  } finally {
    await fh.close();
  }
}

export async function appendEvent(agent: string, session: string, ev: NormalizedEvent): Promise<void> {
  await ensureDir(agent);
  await appendFile(jsonlPath(agent, session), `${JSON.stringify(ev)}\n`);
}

// In-process per-session serialization for read-merge-write meta updates.
// A plain get()+set() from two concurrent writers (turn-end engine write
// vs /sessions stats-cache write vs activity unread/seen mark) loses
// whichever read first — the second write spreads its stale snapshot over
// the first's field. Chaining each session's update() onto a per-key
// promise makes the read-merge-write atomic WITHIN the process (where all
// these writers live — the engine loop, /sessions handler and activity
// hub all run in the main server). Cross-process safety still rests on the
// atomic tmp+rename in set(); the practical clobber was always same-process
// (Juni-Audit 2026-06).
const metaUpdateChains = new Map<string, Promise<unknown>>();

export const sessionMetaStore: SessionMetaStore = {
  async get(agent, session) {
    try {
      const raw = await readFile(metaPath(agent, session), 'utf8');
      return JSON.parse(raw) as SessionMeta;
    } catch (err) {
      if (isEnoent(err)) return {};
      throw err;
    }
  },
  async set(agent, session, meta) {
    await ensureDir(agent);
    const path = metaPath(agent, session);
    // Per-call unique tmp suffix so concurrent writers don't race the
    // same `<path>.tmp` filename. process.pid alone isn't enough when
    // multiple async paths run in the same process; add a counter +
    // randomness as well.
    const tmp = `${path}.tmp.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
    await writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    await rename(tmp, path);
  },
  async update(agent, session, merge) {
    const k = `${agent}/${session}`;
    const prev = metaUpdateChains.get(k) ?? Promise.resolve();
    // Read-merge-write runs only after any in-flight update for this key
    // settles, so two updates can't interleave their read and write.
    const run = prev.then(async () => {
      const current = await this.get(agent, session);
      const next = merge(current);
      await this.set(agent, session, next);
      return next;
    });
    // Store a non-rejecting tail so a thrown update doesn't poison the
    // next link in the chain.
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    metaUpdateChains.set(k, tail);
    try {
      return (await run) as SessionMeta;
    } finally {
      // Drop the entry only if we're still the tail (no newer update
      // queued behind us), so the map doesn't grow across short-lived
      // sessions without discarding a pending chain.
      if (metaUpdateChains.get(k) === tail) metaUpdateChains.delete(k);
    }
  },
};

function timestampForFilename(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function resolveSessionId(agent: string, ref: string): Promise<string | null> {
  // Magic: main is always usable, even before its file exists
  if (ref === 'main') return 'main';

  // Exact id (YYYYMMDD-HHMMSS_<slug>): must point to an existing file
  if (EXACT_ID_PATTERN.test(ref)) {
    return (await fileExists(jsonlPath(agent, ref))) ? ref : null;
  }

  // A file that is literally called this IS this session. Sessions
  // created before the id format was enforced (and anything that once
  // wrote a raw reference straight to disk) are listed under their own
  // name, so they must be reachable under it too. Without this, a slug
  // lookup below quietly answered with a DIFFERENT session that happened
  // to end in the same word, and archiving hit that one instead — with
  // HTTP 200 (2026-09-09 report). Ambiguity must never be resolved by
  // silently picking the other object.
  if (VALID_SLUG.test(ref) && (await fileExists(jsonlPath(agent, ref)))) return ref;

  // Slug: find latest matching file
  if (!VALID_SLUG.test(ref)) return null;
  let entries: string[];
  try {
    entries = await readdir(sessionDir(agent));
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  const matches = entries
    .filter((f) => f.endsWith(`_${ref}.jsonl`) && EXACT_ID_PATTERN.test(f.replace(/\.jsonl$/, '')))
    .sort()
    .reverse();
  if (matches.length === 0) return null;
  return matches[0]!.replace(/\.jsonl$/, '');
}

/** A live session already carries this slug (finding F2, 2026-09-23). */
export class SessionSlugTakenError extends Error {
  constructor(
    readonly agent: string,
    readonly slug: string,
    readonly existingId: string,
  ) {
    super(`session slug '${slug}' already exists for agent '${agent}' (id ${existingId}); archive or reset it, or pick another name`);
  }
}

/** The live (non-archived) session ids that carry `slug`, oldest first. */
export async function findLiveSessionsBySlug(agent: string, slug: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(sessionDir(agent));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const re = new RegExp(`^(?:\\d{8}-\\d{6}_)+${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-\\d+)?$`);
  const out: string[] = [];
  for (const f of entries.sort()) {
    if (!f.endsWith('.jsonl')) continue;
    const id = f.slice(0, -'.jsonl'.length);
    if (!re.test(id)) continue;
    const meta = await sessionMetaStore.get(agent, id);
    if (metaIsArchived(id, meta)) continue;
    if ((meta.slug ?? id.replace(/^(?:\d{8}-\d{6}_)+/, '')) !== slug) continue;
    out.push(id);
  }
  return out;
}

export async function createSession(agent: string, slug: string): Promise<string> {
  if (!VALID_SLUG.test(slug)) {
    throw new Error(`invalid slug: ${JSON.stringify(slug)}; must match [A-Za-z0-9_-]+`);
  }
  if (slug === 'main') {
    throw new Error('cannot create session with reserved slug "main"');
  }
  await ensureDir(agent);
  // One live session per slug: `/session x` in one window and the sessions
  // list would otherwise end up on two conversations of the same name.
  const taken = await findLiveSessionsBySlug(agent, slug);
  if (taken.length > 0) throw new SessionSlugTakenError(agent, slug, taken[taken.length - 1]!);
  const baseId = `${timestampForFilename()}_${slug}`;
  // Collision retry: when two callers create sessions with the same
  // slug in the same second (parallel subagent spawns are the common
  // case), the base id collides. Append `-N` until we find a free
  // slot. Use the exclusive-create flag (wx) to atomically claim the
  // jsonl filename — racing creators will get EEXIST and retry.
  for (let attempt = 0; attempt < 64; attempt++) {
    const id = attempt === 0 ? baseId : `${baseId}-${attempt}`;
    try {
      await writeFile(jsonlPath(agent, id), '', { flag: 'wx' });
      await sessionMetaStore.set(agent, id, {
        slug: attempt === 0 ? slug : `${slug}-${attempt}`,
        createdAt: new Date().toISOString(),
      });
      return id;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`createSession: could not find a free id starting from '${baseId}'`);
}

/**
 * Reset a session: archive its current jsonl + meta to a timestamped name,
 * and start the original session id fresh (empty jsonl, minimal meta).
 *
 * Use case: the magic `main` session can't be replaced — it always exists
 * for an agent. Over months of chatting, the JSONL grows past anything
 * useful and provider-side caches roll over expensively. /reset gives the
 * user a clean main while preserving the old content as a resume-able
 * archived session.
 *
 * Behavior:
 *   - If the source jsonl doesn't exist → nothing to do, returns null.
 *   - Archive name: `<UTC-timestamp>_<sourceId>-archive.jsonl|.meta.json`
 *   - The archived session can be resumed with `/session <archive-id>`
 *     just like any other session (its meta keeps the prior engine
 *     session-ids so claude/codex resume still works).
 *   - The freshly-empty original gets a meta with only `slug` (preserved
 *     from the source meta) so future turns start clean.
 */
export async function resetSession(
  agent: string,
  session: string,
): Promise<{ archivedId: string } | null> {
  await ensureDir(agent);
  const srcJsonl = jsonlPath(agent, session);
  if (!(await fileExists(srcJsonl))) return null;
  // No-op when there's nothing to archive. A prior reset leaves a fresh
  // 0-byte jsonl behind (line ~270); without this guard a second reset
  // would archive that empty file — and, in the same wall-clock second,
  // rename it over the first archive and destroy the real history
  // (Juni-Audit 2026-06). Empty source = nothing happened since reset.
  try {
    if ((await stat(srcJsonl)).size === 0) return null;
  } catch {
    return null;
  }

  const ts = timestampForFilename();
  // Collision-safe archive id. The filename timestamp has 1-second
  // resolution and rename() clobbers silently, so two archives landing
  // in the same second (rapid double-reset, double-submitted request)
  // would otherwise overwrite each other and lose a full conversation.
  // Probe for a free suffix. (Juni-Audit 2026-06.)
  let archivedId = `${ts}_${sanitize(session, 'session')}-archive`;
  for (let n = 2; await fileExists(jsonlPath(agent, archivedId)); n++) {
    archivedId = `${ts}_${sanitize(session, 'session')}-archive-${n}`;
  }
  const dstJsonl = jsonlPath(agent, archivedId);
  const dstMeta = metaPath(agent, archivedId);

  await rename(srcJsonl, dstJsonl);
  const srcMetaPath = metaPath(agent, session);
  let preservedSlug: string | undefined;
  let archivedMeta: SessionMeta | null = null;
  if (await fileExists(srcMetaPath)) {
    try {
      const raw = await readFile(srcMetaPath, 'utf8');
      const parsed = JSON.parse(raw) as SessionMeta;
      preservedSlug = typeof parsed.slug === 'string' ? parsed.slug : undefined;
      archivedMeta = parsed;
    } catch {
      // best-effort; don't block reset on a malformed meta
    }
    await rename(srcMetaPath, dstMeta);
  }
  // Flag the new archive copy explicitly so the Sessions tool surfaces it
  // in the Archived tab without relying solely on the `-archive` id-suffix
  // detection. Legacy archives created before this commit are still picked
  // up via the suffix check in metaIsArchived().
  if (archivedMeta) {
    await sessionMetaStore.set(agent, archivedId, {
      ...archivedMeta,
      archived: true,
      archivedAt: new Date().toISOString(),
      archiveReason: archivedMeta.archiveReason ?? 'auto-archive on /reset',
    });
  }

  // Fresh meta for the resurrected session id. Slug preserved so
  // listSessions still surfaces it sensibly.
  const freshMeta: SessionMeta = {
    ...(preservedSlug ? { slug: preservedSlug } : {}),
    createdAt: new Date().toISOString(),
    resetFrom: archivedId,
  };
  await writeFile(metaPath(agent, session), JSON.stringify(freshMeta, null, 2), 'utf8');

  // Touch an empty jsonl so the source session id stays resolvable.
  // Without this, resolveSessionId() returns null for non-main ids
  // (their fileExists() check fails), and any subsequent /chat/send
  // 404s. `main` would still work via its magic path, but non-main
  // sessions are equally allowed to /reset per the TUI hint.
  await appendFile(jsonlPath(agent, session), '');

  return { archivedId };
}

export interface SessionSummary {
  id: string;
  slug: string;
  isMain: boolean;
  createdAt: string | null;
  lastActivity: string | null;
  messageCount: number;
  /** True if `meta.archived === true` or the id ends in `-archive`. */
  isArchived: boolean;
  /** Bytes on disk for the jsonl file (0 if file is missing — e.g. magic main). */
  byteSize: number;
  /** Last engine that touched this session (claude-cli / codex-cli / openai-compatible). */
  engine?: string;
  /** REM read-through marker (ms since epoch) — null if never. */
  dreamCoverageTs: number | null;
  /** Number of events with ts > dreamCoverageTs (i.e. not yet REM'd). */
  dreamLagEvents: number;
  /** Optional human note from the archive call. */
  archiveReason?: string;
  /** ISO timestamp when archived (manual archive or /reset). */
  archivedAt?: string;
  /** Currently-pinned project slug, if any (Phase Projects v1). Reflects
   *  the CURRENT state of session.meta.projectSlug — over a session's
   *  lifetime this can change as /projekt switches happen. Clients that
   *  want full per-session project history derive it from JSONL
   *  `project_switched` events. */
  projectSlug?: string;
  /** ISO timestamp of the latest unread-candidate event (A2A in,
   *  sentinel in, assistant final reply). Null if none yet. Compared
   *  against `seenAt` to compute the unread-badge state. */
  unreadAt?: string | null;
  /** ISO timestamp of when the user last opened this session in any
   *  client. Updated by POST /sessions/:agent/:session/seen. */
  seenAt?: string | null;
  /** Where it comes from: `subagent` started by `startedBy`, `a2a` a
   *  conversation agents have with each other, `reset` the copy a /reset
   *  put away, `own` every other one. */
  kind: 'own' | 'subagent' | 'a2a' | 'reset';
  /** The agent that started this sub-agent. */
  startedBy?: string;
}

function kindOf(id: string, meta: SessionMeta): Pick<SessionSummary, 'kind' | 'startedBy'> {
  // First: the copy keeps what its session said about itself.
  if (RESET_ARCHIVE_ID.test(id)) return { kind: 'reset' };
  if (isSubagentSession(meta)) {
    const by = (meta.spawn as { parent_agent?: unknown }).parent_agent;
    return { kind: 'subagent', ...(typeof by === 'string' ? { startedBy: by } : {}) };
  }
  if (isPeerSession(meta) || isQuietSession(meta)) return { kind: 'a2a' };
  return { kind: 'own' };
}

/** Returns true if the session is considered archived for filtering purposes:
 *  either the meta has `archived: true` (explicit user action OR /reset
 *  writing it forward), or the id ends in `-archive` (legacy /reset output
 *  before the explicit flag — backward-compat detect). */
function metaIsArchived(id: string, meta: SessionMeta): boolean {
  return isSessionArchived(id, meta);
}

/** A reset archive's id: `<ts>_<name>-archive`, or `-archive-N` when two
 *  resets landed in the same second. */
const RESET_ARCHIVE_ID = /-archive(?:-\d+)?$/;

/** Archived = flagged, or a reset archive by its id — unless the session
 *  was restored, which writes `archived: false` explicitly. */
export function isSessionArchived(id: string, meta: SessionMeta): boolean {
  if (meta.archived === true) return true;
  if (meta.archived === false) return false;
  return RESET_ARCHIVE_ID.test(id);
}

interface CachedStats {
  jsonlMtime: number;
  messageCount: number;
  byteSize: number;
  lastEventTs: number | null;
}

/** Cached projection of jsonl stats. Reads the cache from meta and trusts it
 *  if the recorded jsonlMtime matches the current file mtime; otherwise
 *  recomputes and writes back. Active-chat sessions invalidate naturally
 *  every turn (mtime bumps) — that's OK, list calls are rare relative to
 *  turns. */
async function readSessionStats(agent: string, id: string, meta: SessionMeta): Promise<CachedStats> {
  let jsonlMtime: number;
  let byteSize: number;
  try {
    const s = await stat(jsonlPath(agent, id));
    jsonlMtime = s.mtimeMs;
    byteSize = s.size;
  } catch (err) {
    if (isEnoent(err)) {
      // Magic main without a file yet — return zeros, no cache write.
      return { jsonlMtime: 0, messageCount: 0, byteSize: 0, lastEventTs: null };
    }
    throw err;
  }
  const cache = meta.cache as CachedStats | undefined;
  if (cache && typeof cache.jsonlMtime === 'number' && cache.jsonlMtime === jsonlMtime) {
    // Hit — trust the cache for messageCount + lastEventTs, but always
    // surface the live byteSize from stat (matches the cached value since
    // mtime is the same, but cheaper to trust stat).
    return {
      jsonlMtime,
      messageCount: cache.messageCount,
      byteSize,
      lastEventTs: cache.lastEventTs ?? null,
    };
  }
  // Miss — recompute by streaming the jsonl. getHistory parses every line;
  // for very large sessions this is the slow path. Acceptable on cache-miss
  // (which only happens after a real write).
  const events = await getHistory(agent, id);
  const lastEv = events[events.length - 1];
  const messageCount = events.filter(
    (e) => e.kind === 'user_message' || e.kind === 'assistant_message',
  ).length;
  const lastEventTs = lastEv ? (lastEv.ts as number) : null;
  const stats: CachedStats = { jsonlMtime, messageCount, byteSize, lastEventTs };
  // Write back the cache via the atomic read-merge-write. getHistory above
  // can take seconds on a big session; a plain set({ ...meta, cache }) would
  // spread the turn-START `meta` snapshot and silently revert any
  // sdkSessionId/projectSlug/unreadAt a turn-end write landed in between
  // (Juni-Audit 2026-06). update() re-reads fresh under the per-session lock
  // and touches only `cache`. Best-effort — cache is regenerable.
  try {
    await sessionMetaStore.update(agent, id, (current) => ({ ...current, cache: stats }));
  } catch {
    /* best-effort cache write */
  }
  return stats;
}

/** Count events with ts > coverage. coverage=null means REM has never run,
 *  so all events are lag. */
function dreamLag(events: NormalizedEvent[], coverage: number | null): number {
  if (coverage === null || coverage === 0) return events.length;
  return events.filter((e) => (e.ts as number) > coverage).length;
}

export interface ListSessionsOptions {
  /** Include archived sessions in the result. Defaults to false — archived
   *  sessions should only surface in the dedicated Sessions tool, not in
   *  slash-command pickers or default chat-window UI. */
  includeArchived?: boolean;
}

export async function listSessions(
  agent: string,
  options: ListSessionsOptions = {},
): Promise<SessionSummary[]> {
  const includeArchived = options.includeArchived ?? false;
  let entries: string[];
  try {
    entries = await readdir(sessionDir(agent));
  } catch (err) {
    if (!isEnoent(err)) throw err;
    entries = [];
  }
  const ids = entries.filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''));

  const summaries: SessionSummary[] = [];
  for (const id of ids) {
    const isMain = id === 'main';
    // A reset archive of a named session has two timestamps
    // (`<reset>_<created>_trip-archive`); its name is `trip-archive`.
    const slug = isMain ? 'main' : (id.match(/^(?:\d{8}-\d{6}_)+(.+)$/)?.[1] ?? id);
    const meta = await sessionMetaStore.get(agent, id);
    const isArchived = metaIsArchived(id, meta);
    if (isArchived && !includeArchived) continue;
    const stats = await readSessionStats(agent, id, meta);
    // Dream-lag needs the event list — only fetch it for cache-miss or for
    // the live sessions where the coverage might lag the latest event. We
    // already paid for getHistory in the cache-miss branch above; for hits
    // we re-fetch only when there's a chance of lag (coverage < lastEventTs).
    const coverage = typeof meta.dreamReadThroughTs === 'number' ? meta.dreamReadThroughTs : null;
    let lag = 0;
    if (stats.lastEventTs !== null) {
      if (coverage === null) {
        lag = stats.messageCount; // approximate: never-dreamed → all events lag
      } else if (coverage < stats.lastEventTs) {
        // Refetch events for an exact count — list-call performance is OK
        // because this only fires for sessions with actual dream-lag.
        const events = await getHistory(agent, id);
        lag = dreamLag(events, coverage);
      }
    }
    summaries.push({
      id,
      slug,
      isMain,
      createdAt: typeof meta.createdAt === 'string' ? meta.createdAt : null,
      lastActivity: stats.lastEventTs !== null ? new Date(stats.lastEventTs).toISOString() : null,
      messageCount: stats.messageCount,
      isArchived,
      byteSize: stats.byteSize,
      engine: typeof meta.engine === 'string' ? meta.engine : undefined,
      dreamCoverageTs: coverage,
      dreamLagEvents: lag,
      archiveReason: typeof meta.archiveReason === 'string' ? meta.archiveReason : undefined,
      archivedAt: typeof meta.archivedAt === 'string' ? meta.archivedAt : undefined,
      projectSlug: typeof meta.projectSlug === 'string' ? meta.projectSlug : undefined,
      // A sub-agent's session is never unread for the person: its answer
      // goes back to the agent that asked, and that conversation is
      // marked. Older marks of such sessions are ignored here too.
      unreadAt: typeof meta.unreadAt === 'string' && !isQuietSession(meta) ? meta.unreadAt : null,
      seenAt: typeof meta.seenAt === 'string' ? meta.seenAt : null,
      ...kindOf(id, meta),
    });
  }

  // Always surface main, even if its file doesn't exist yet (and it's
  // never archived).
  if (!summaries.some((s) => s.isMain)) {
    summaries.push({
      id: 'main',
      slug: 'main',
      isMain: true,
      createdAt: null,
      lastActivity: null,
      messageCount: 0,
      isArchived: false,
      byteSize: 0,
      dreamCoverageTs: null,
      dreamLagEvents: 0,
      kind: 'own',
    });
  }

  // Sort: main first, then newest activity first
  summaries.sort((a, b) => {
    if (a.isMain && !b.isMain) return -1;
    if (b.isMain && !a.isMain) return 1;
    return (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '');
  });
  return summaries;
}

/** Mark a session archived via its meta. No file movement — the jsonl stays
 *  where it is, the meta gains `archived: true` + timestamp + optional reason.
 *  The `main` session is special: archiving main creates a `<ts>_main-archive`
 *  copy via resetSession instead (because main must always remain usable). */
export async function archiveSession(
  agent: string,
  session: string,
  reason?: string,
): Promise<void> {
  if (session === 'main') {
    throw new Error(
      "cannot archive the magic 'main' session directly — use /reset to spawn an archived copy",
    );
  }
  await sessionMetaStore.update(agent, session, (current) => ({
    ...current,
    archived: true,
    archivedAt: new Date().toISOString(),
    ...(reason ? { archiveReason: reason } : {}),
  }));
}

/** Bring a session back from the archive, as a normal session to work
 *  in. A reset archive is archived by its id (`…-archive`), so clearing a
 *  flag is not enough: it gets `archived: false`, which beats the id rule,
 *  and the name its id shows (`main-archive`, `trip-archive`) instead of
 *  the name of the session it was reset from — that name belongs to the
 *  fresh session. REM's read marker stays, so the archived part is not
 *  dreamed a second time. Returns the session's name and state after. */
export async function unarchiveSession(agent: string, session: string): Promise<{ slug: string; isArchived: boolean }> {
  const resetArchive = RESET_ARCHIVE_ID.test(session);
  const derivedSlug = session.match(/^(?:\d{8}-\d{6}_)+(.+)$/)?.[1] ?? session;
  const next = await sessionMetaStore.update(agent, session, (current) => {
    const out = { ...current };
    delete out.archived;
    delete out.archivedAt;
    delete out.archiveReason;
    if (resetArchive) {
      out.archived = false;
      out.slug = derivedSlug;
      out.restoredAt = new Date().toISOString();
    }
    return out;
  });
  return { slug: session === 'main' ? 'main' : derivedSlug, isArchived: isSessionArchived(session, next) };
}
