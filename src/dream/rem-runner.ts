// Dream-Mode runner. The universal driver that orchestrates extraction +
// storage + status transitions. Used by both manual triggers (/reset) and
// the future auto-trigger idle worker. Differences between the two reduce
// to: the trigger field on the DreamMeta, and whether an AbortSignal is
// passed (auto = signal cancels on user activity; manual = no signal,
// runs to completion regardless).

import type { ResolvedRem } from './dreams.ts';
import { readFile, unlink } from 'node:fs/promises';
import type { Config, ResolvedModel } from '../config/types.ts';
import type { MemoryManager } from '../memory/manager.ts';
import type { RemConfig } from '../persona/loader.ts';
import { logger } from '../server/logger.ts';
import { getHistory } from '../storage/sessions.ts';
import {
  dreamFilePath,
  dreamIdFor,
  pruneFailedDreams,
  readDreamById,
  transitionDreamStatus,
  writeDreamFile,
} from './storage.ts';
import { extractFromSession, resolveDreamModel } from './rem-extract.ts';
import type { DreamFile, DreamMeta, DreamTriggerKind } from './types.ts';
import { modelRef, modelUnavailable, unavailableReason } from '../engine/model-availability.ts';
import { effectiveJudgeModel, resolveJudgeModel } from './judge.ts';
import { applyRemDedup } from './rem-dedup.ts';
import { loadWikiContext } from './wiki-context.ts';
import { excludeReviewWindows } from './review-window.ts';
import { resolveObsidianSource } from '../memory/registry.ts';
import { join } from 'node:path';

export interface RunDreamArgs {
  agent: string;
  /** Source session whose JSONL delta to analyze. */
  sourceSession: string;
  trigger: DreamTriggerKind;
  /**
   * Lower bound (inclusive) of the JSONL range to extract. Use 0 for
   * "from the start of the session". Auto-trigger passes the session's
   * dreamReadThroughTs marker; manual /reset usually passes the same.
   */
  rangeFromTs: number;
  /** Upper bound (inclusive). Date.now() for "all events up to now". */
  rangeThroughTs: number;
  /** Resolved per-agent dream config (model, chunk sizes, timeouts). */
  rem: ResolvedRem;
  /** Loaded server config — used to resolve dream.model to a ResolvedModel. */
  config: Config;
  /** Per-agent memory manager (already initialized). */
  mgr: MemoryManager;
  /**
   * Optional AbortSignal — auto-trigger sets one and aborts on user
   * activity; manual trigger leaves undefined (run to completion).
   */
  signal?: AbortSignal;
}

/**
 * Build a single combined search query from all user messages in the
 * range. Used to find which vault notes would have been referenced by
 * the runtime auto-inject for this conversation. Approximation but
 * cheaper than re-running search per user message.
 */
/** Bounds for the vault/wiki recall query. It used to be EVERY user
 *  message of the range joined together — 900 messages / 275k chars on
 *  one reset, which the FTS layer then turned into ~50k OR-terms and
 *  the server stood still for minutes (2026-09-03). The recall only
 *  needs the gist of what the conversation was about: the most recent
 *  messages, human ones only (A2A traffic and injected blocks are
 *  persisted as user_message too), capped in characters. */
export const RECALL_QUERY_MAX_MESSAGES = 20;
export const RECALL_QUERY_MAX_CHARS = 4000;

export function buildVaultRecallQuery(
  events: ReadonlyArray<{ kind: string; text?: string; from_agent?: string }>,
  limits: { maxMessages?: number; maxChars?: number } = {},
): string {
  const maxMessages = limits.maxMessages ?? RECALL_QUERY_MAX_MESSAGES;
  const maxChars = limits.maxChars ?? RECALL_QUERY_MAX_CHARS;
  const texts = events
    .filter((e) => e.kind === 'user_message' && !e.from_agent && typeof e.text === 'string' && e.text.trim().length > 0)
    .map((e) => e.text as string)
    .slice(-maxMessages);
  // Newest first so the tail of the conversation survives the char cap.
  const out: string[] = [];
  let chars = 0;
  for (let i = texts.length - 1; i >= 0; i--) {
    const t = texts[i]!;
    if (chars + t.length > maxChars) {
      const room = maxChars - chars;
      if (room > 40) out.unshift(t.slice(t.length - room));
      break;
    }
    out.unshift(t);
    chars += t.length + 1;
  }
  return out.join(' ');
}

/**
 * Render the human-readable Markdown body for a completed dream.
 * Optional sources block lets the caller surface which memory + vault
 * notes were considered as input — useful to verify the extractor saw
 * the right source material.
 */
function renderBody(
  meta: DreamMeta,
  sourceTitle: string,
  sources?: {
    memorySlugs: string[];
    vaultSlugsWithScore: string[]; // pre-formatted "slug@0.74"
    wikiSlugs?: string[]; // Phase 4
  },
): string {
  const triggerWord = meta.trigger === 'manual' ? 'manual' : 'auto';
  const lines: string[] = [
    `# Dream — ${sourceTitle} (${triggerWord})`,
    '',
    `Source session: \`${meta.source_session}\`  `,
    `Range: \`${new Date(meta.range_from_ts).toISOString()}\` → \`${new Date(meta.range_through_ts).toISOString()}\`  `,
    `Worker model: \`${meta.worker_model_ref}\`${meta.worker_fallback_ref ? ` (backup: \`${meta.worker_fallback_ref}\`)` : ''}  `,
    ...(meta.worker_switch
      ? [
          `Worker switched: \`${meta.worker_switch.from}\` → \`${meta.worker_switch.to}\` from chunk ${meta.worker_switch.at_chunk} on — ${meta.worker_switch.reason}  `,
        ]
      : []),
    `Created: \`${meta.created_at}\`  `,
    `Status: **${meta.status}**`,
    '',
  ];
  if (meta.error) {
    lines.push(`> ⚠️ ${meta.error}`, '');
  }
  if (sources) {
    lines.push('## Sources analyzed', '');
    lines.push(
      `- Memory notes (full content): ${sources.memorySlugs.length === 0 ? '_none_' : sources.memorySlugs.map((s) => `\`${s}\``).join(', ')}`,
    );
    lines.push(
      `- Vault notes (recall hits): ${sources.vaultSlugsWithScore.length === 0 ? '_none_' : sources.vaultSlugsWithScore.map((s) => `\`${s}\``).join(', ')}`,
    );
    if (sources.wikiSlugs && sources.wikiSlugs.length > 0) {
      lines.push(
        `- Wiki pages (stub-derived + recall): ${sources.wikiSlugs.map((s) => `\`wiki/${s}\``).join(', ')}`,
      );
    }
    lines.push('');
  }
  if (meta.findings.length === 0) {
    if ((meta.chunks_failed ?? 0) > 0 || meta.status === 'failed') {
      lines.push(
        'Extraction did NOT complete cleanly — no findings is a failure artifact, ' +
          'not an empty result. The range will be retried.',
        '',
      );
    } else {
      lines.push('No memory-worthy findings extracted from this range.', '');
    }
  } else {
    lines.push('## Findings', '');
    for (const f of meta.findings) {
      const statusBadge =
        f.status === 'applied'
          ? '✓ applied'
          : f.status === 'dismissed'
            ? '✗ dismissed'
            : f.status === 'resolved_manually'
              ? '✔ resolved manually'
              : '· pending';
      const dupBadge = f.likely_duplicate ? ' ⚠️ likely-duplicate' : '';
      lines.push(`### ${f.id}. \`${f.action}\` → \`${f.slug}\` (${statusBadge})${dupBadge}`);
      lines.push('');
      if (f.likely_duplicate && f.duplicate_of) {
        lines.push(
          f.novel_details
            ? `> ⚠️ Topic matches \`${f.duplicate_of}\` — but the finding carries concrete ` +
                `details (numbers/dates) NOT found there. Likely a NEW fact on a known topic; ` +
                `do not batch-dismiss.`
            : `> ⚠️ Near-duplicate of \`${f.duplicate_of}\` — review with dismissal in mind.`,
        );
        if (f.matched_excerpt) {
          lines.push(`> Matched text: "${f.matched_excerpt}"`);
        }
        lines.push('');
      }
      lines.push(f.reason);
      lines.push('');
      if (f.current_excerpt) {
        lines.push('> Current memory:');
        lines.push('');
        lines.push('```');
        lines.push(f.current_excerpt);
        lines.push('```');
        lines.push('');
      }
      if (f.proposed_content) {
        lines.push('> Proposed content:');
        lines.push('');
        lines.push('```markdown');
        lines.push(f.proposed_content);
        lines.push('```');
        lines.push('');
      }
    }
  }
  return lines.join('\n');
}

/**
 * Main entry. Creates a `running` dream file, runs extraction, updates the
 * file to `paused` / `failed` / `completed` based on outcome.
 *
 * Errors in extraction are caught and result in a `failed` dream — never
 * thrown to the caller. The caller (server-side trigger) just fires this
 * and forgets. Diagnostic output goes to the Pino log.
 */
export async function runDream(args: RunDreamArgs): Promise<{ id: string; finalStatus: DreamMeta['status'] }> {
  const startedAt = new Date().toISOString();
  const id = dreamIdFor(args.agent, args.sourceSession, args.trigger);

  // Resolve worker model first — fail-loud per design (RemConfig requires
  // an explicit model when enabled, no fallback).
  let workerModel: ResolvedModel;
  // The fallback chain in config order, primary and duplicates dropped.
  const fallbackModels: ResolvedModel[] = [];
  let startSwitch: { from: string; to: string; reason: string; at_chunk: number } | undefined;
  // The coverage judge's model (rem.dedup.judge): the worker unless a
  // ref is named; validated here so a typo fails the run at its start.
  let judgeModel: ResolvedModel | undefined;
  try {
    workerModel = resolveDreamModel(args.config, args.rem.model);
    if (args.config.rem.dedup.judge.enabled) {
      judgeModel = resolveJudgeModel(args.config, args.config.rem.dedup.judge.model, workerModel);
    }
    // The backup is validated up front too: a typo in `rem.fallback`
    // must surface now, not on the day the primary is down.
    const refs = args.rem.fallback ? (Array.isArray(args.rem.fallback) ? args.rem.fallback : [args.rem.fallback]) : [];
    for (const ref of refs) {
      const m = resolveDreamModel(args.config, ref);
      const same = (a: ResolvedModel, b: ResolvedModel) => a.providerName === b.providerName && a.modelId === b.modelId;
      if (same(m, workerModel)) {
        logger.warn({ msg: 'dream.worker_fallback_is_primary', agent: args.agent, ref });
        continue;
      }
      if (fallbackModels.some((f) => same(f, m))) continue;
      fallbackModels.push(m);
    }
    // A worker marked unavailable (model-availability.ts) is not knocked
    // on again: the run starts on the first backup that is not marked,
    // recorded as a switch at chunk 0 so the file and the judge follow.
    const startMark = modelUnavailable(modelRef(workerModel));
    if (startMark) {
      const idx = fallbackModels.findIndex((m) => !modelUnavailable(modelRef(m)));
      if (idx >= 0) {
        const to = fallbackModels[idx]!;
        startSwitch = { from: modelRef(workerModel), to: modelRef(to), reason: unavailableReason(startMark), at_chunk: 0 };
        logger.info({ msg: 'dream.worker_start_on_fallback', agent: args.agent, ...startSwitch });
        const rest = fallbackModels.slice(idx + 1);
        fallbackModels.length = 0;
        fallbackModels.push(...rest);
        workerModel = to;
      }
    }
  } catch (err) {
    logger.error({
      msg: 'dream.worker_resolve_failed',
      agent: args.agent,
      err: (err as Error).message,
    });
    // Persist a failed dream so the user sees something rather than silent skip.
    const meta: DreamMeta = {
      id,
      agent: args.agent,
      source_session: args.sourceSession,
      trigger: args.trigger,
      status: 'failed',
      range_from_ts: args.rangeFromTs,
      range_through_ts: args.rangeThroughTs,
      created_at: startedAt,
      error: (err as Error).message,
      chunks_done: 0,
      chunks_total: 0,
      worker_model_ref: args.rem.model,
      findings: [],
    };
    // No `sources` block here — we never got past resolveDreamModel,
    // there's nothing to attribute.
    await writeDreamFile(args.agent, { meta, body: renderBody(meta, args.sourceSession) });
    return { id, finalStatus: 'failed' };
  }

  // Pull source events.
  const events = await getHistory(args.agent, args.sourceSession);
  // Review-loop windows are found on the FULL history, not the range:
  // a loop that started before rangeFromTs and ends inside it must
  // still be recognised as a window.
  const review = excludeReviewWindows(events);
  if (review.dropped > 0) {
    logger.info({
      msg: 'dream.rem.review_windows_skipped',
      agent: args.agent,
      session: args.sourceSession,
      windows: review.windows.map((w) => ({
        fromTs: w.fromTs,
        throughTs: Number.isFinite(w.throughTs) ? w.throughTs : null,
      })),
      dropped: review.dropped,
      hint: 'facts clarified inside a dream_review loop are written to the wiki directly; REM must not re-extract them',
    });
  }
  const eventsInRange = review.events.filter(
    (e) => e.ts > args.rangeFromTs && e.ts <= args.rangeThroughTs,
  );

  // Memory snapshot.
  const noteSummaries = await args.mgr.listNotes();
  const existingMemory: Array<{ slug: string; markdown: string }> = [];
  for (const n of noteSummaries) {
    try {
      const note = await args.mgr.getNote(n.slug);
      if (note) existingMemory.push({ slug: n.slug, markdown: note.markdown });
    } catch (err) {
      logger.warn({ msg: 'dream.memory_read_failed', slug: n.slug, err: (err as Error).message });
    }
  }

  // Vault references — single combined query. We bump the limit (40) high
  // enough that vault hits don't get crowded out by memory hits in the
  // mixed search results: existing memory is already passed in full (see
  // listNotes() above), so memory-source hits in this search are
  // effectively duplicates and we drop them. Up to 15 vault notes pass
  // through to the extractor.
  const referencedVault: Array<{ slug: string; markdown: string; score: number }> = [];
  const recallQuery = buildVaultRecallQuery(eventsInRange);
  // Logged BEFORE the two synchronous searches so a slow recall is
  // visible in the log instead of a silent gap before dream.start.
  logger.info({
    msg: 'dream.recall_query',
    agent: args.agent,
    sourceSession: args.sourceSession,
    eventsInRange: eventsInRange.length,
    queryChars: recallQuery.length,
  });
  if (recallQuery.trim().length > 0) {
    try {
      const hits = await args.mgr.search(recallQuery, { limit: 40, minScore: 0.4 });
      const vaultHits = hits.filter((h) => h.source === 'vault').slice(0, 15);
      const seenSlugs = new Set<string>();
      for (const h of vaultHits) {
        if (seenSlugs.has(h.slug)) continue;
        seenSlugs.add(h.slug);
        try {
          const raw = await readFile(h.filePath, 'utf8');
          referencedVault.push({ slug: h.slug, markdown: raw, score: h.score });
        } catch (err) {
          logger.debug({
            msg: 'dream.vault_read_failed',
            slug: h.slug,
            err: (err as Error).message,
          });
        }
      }
    } catch (err) {
      logger.warn({ msg: 'dream.vault_recall_failed', err: (err as Error).message });
    }
  }

  // Wiki context for dedup (v2.5): index.md (topology) + top-N
  // embedding-matched wiki pages with full bodies. REM uses this to
  // decide "is this fact already in the long-term wiki?" — Wiki is
  // canonical, Memory is volatile inbox.
  let wikiIndex = '';
  const referencedWiki: Array<{ slug: string; markdown: string }> = [];
  if (args.config.wiki.enabled) {
    try {
      const obs = resolveObsidianSource(args.config.obsidian);
      const wikiAbs = obs?.vaultPath
        ? join(obs.vaultPath, args.config.wiki.vaultSubfolder)
        : null;
      const ctx = await loadWikiContext({
        mgr: args.mgr,
        query: recallQuery,
        wikiAbs,
      });
      wikiIndex = ctx.indexSummary;
      for (const p of ctx.relevantPages) {
        referencedWiki.push({ slug: p.slug, markdown: p.markdown });
      }
    } catch (err) {
      logger.warn({ msg: 'dream.wiki_ctx.load_failed', agent: args.agent, err: (err as Error).message });
    }
  }

  // Sources block — used by renderBody for the audit section in the
  // dream file's Markdown body. Same shape across all subsequent
  // renderBody calls so the file always shows what was considered.
  const sources = {
    memorySlugs: existingMemory.map((m) => m.slug),
    vaultSlugsWithScore: referencedVault.map((v) => `${v.slug}@${v.score.toFixed(2)}`),
    wikiSlugs: referencedWiki.map((w) => w.slug),
  };

  // Initial running file. chunks_total is set after the first chunk-plan
  // happens inside extractFromSession; we backfill once we know.
  const meta: DreamMeta = {
    id,
    agent: args.agent,
    source_session: args.sourceSession,
    trigger: args.trigger,
    status: 'running',
    range_from_ts: args.rangeFromTs,
    range_through_ts: args.rangeThroughTs,
    created_at: startedAt,
    chunks_done: 0,
    chunks_total: 0,
    worker_model_ref: `${workerModel.providerName}/${workerModel.modelId}`,
    ...(fallbackModels.length > 0
      ? { worker_fallback_ref: fallbackModels.map((f) => `${f.providerName}/${f.modelId}`).join(', ') }
      : {}),
    ...(startSwitch ? { worker_switch: startSwitch } : {}),
    findings: [],
  };
  let file: DreamFile = {
    meta,
    body: renderBody(meta, args.sourceSession, sources),
  };
  await writeDreamFile(args.agent, file);

  logger.info({
    msg: 'dream.start',
    agent: args.agent,
    id,
    trigger: args.trigger,
    sourceSession: args.sourceSession,
    eventsInRange: eventsInRange.length,
    existingMemoryCount: existingMemory.length,
    existingMemorySlugs: existingMemory.map((m) => m.slug),
    referencedVaultCount: referencedVault.length,
    referencedVaultSlugs: referencedVault.map((v) => `${v.slug}@${v.score.toFixed(2)}`),
    referencedWikiCount: referencedWiki.length,
    referencedWikiSlugs: referencedWiki.map((w) => w.slug),
    workerModel: meta.worker_model_ref,
    workerFallback: meta.worker_fallback_ref ?? null,
  });

  try {
    const result = await extractFromSession({
      agent: args.agent,
      events: eventsInRange,
      existingMemory,
      referencedVault,
      wikiIndex,
      relevantWikiPages: referencedWiki,
      workerModel,
      ...(fallbackModels.length > 0 ? { fallbackModels } : {}),
      chunkTimeoutMs: args.rem.chunkTimeoutMs,
      chunkTokens: args.rem.chunkTokens,
      thinking: args.rem.thinking,
      signal: args.signal,
      onChunkComplete: async ({ chunkIndex, totalChunks }) => {
        // Persist progress so a crash mid-flight leaves a recoverable file.
        meta.chunks_done = chunkIndex;
        meta.chunks_total = totalChunks;
        file = { meta, body: renderBody(meta, args.sourceSession, sources) };
        await writeDreamFile(args.agent, file);
      },
      onWorkerSwitch: async (sw) => {
        // Persist the switch before the retried chunk runs, so a crash
        // right after still shows which worker was in charge.
        meta.worker_switch = { from: sw.from, to: sw.to, reason: sw.reason, at_chunk: sw.atChunk };
        file = { meta, body: renderBody(meta, args.sourceSession, sources) };
        await writeDreamFile(args.agent, file);
      },
    });

    // Mechanical dedup against already-persisted knowledge — the worker
    // model gets the same context in its prompt but small models don't
    // reliably act on it (finn 2026-07-06: 26/27 findings were
    // repeats). Exact slug collisions are dropped, near-duplicates are
    // marked for batch-dismissal. See rem-dedup.ts.
    const dedup = await applyRemDedup({
      agent: args.agent,
      dreamId: id,
      findings: result.findings,
      existingMemorySlugs: existingMemory.map((m) => m.slug),
      loadedWikiSlugs: referencedWiki.map((w) => w.slug),
      mgr: args.mgr,
      config: args.config.rem.dedup,
      ...(judgeModel
        ? {
            judge: {
              // The judge follows the worker: when the run switched to
              // rem.fallback, the primary is unreachable for the judge
              // too — unless the config names a judge model of its own.
              model: effectiveJudgeModel(
                args.config.rem.dedup.judge.model ? judgeModel : undefined,
                meta.worker_switch?.to,
                workerModel,
                fallbackModels,
              ),
              config: args.config.rem.dedup.judge,
              ...(args.config.rem.dedup.judge.thinking ? { thinking: args.config.rem.dedup.judge.thinking } : {}),
            },
          }
        : {}),
    });

    meta.findings = dedup.findings;
    meta.chunks_done = result.chunksProcessed;
    meta.chunks_total = result.totalChunks;
    if (result.failedChunks > 0) meta.chunks_failed = result.failedChunks;

    // Failed ≠ empty (bug report 2026-07-24): a run with errored chunks
    // must never take the completed/processed path — that would mask
    // backend failures as "no findings" and (via the caller's watermark
    // stamp) permanently mark the range as dreamed. Land as `failed`,
    // stay in .dreams/ root (visible in dream_list), and because the
    // caller only advances the watermark on completed/processed, the
    // same range is retried on the next trigger.
    if (result.completed && result.failedChunks > 0) {
      meta.error =
        `${result.failedChunks}/${result.totalChunks} extraction chunk(s) failed — ` +
        'range NOT marked as dreamed; it will be retried on the next REM trigger. ' +
        'Partial findings (if any) are preserved below for audit.' +
        (result.lastChunkError ? ` Last error: ${result.lastChunkError}` : '');
      await transitionDreamStatus(
        args.agent,
        // Body rendered from a status-patched copy so the human-readable
        // status line matches the frontmatter; `meta` itself keeps the
        // CURRENT status — transitionDreamStatus derives the old file
        // path from it.
        { meta, body: renderBody({ ...meta, status: 'failed' }, args.sourceSession, sources) },
        'failed',
        { error: meta.error, completed_at: new Date().toISOString() },
      );
      // Keep only this newest failure per session — retries would
      // otherwise pile up one failed file per idle cycle.
      await pruneFailedDreams(args.agent, args.sourceSession, { keepId: id });
      logger.warn({
        msg: 'dream.failed_chunks',
        agent: args.agent,
        id,
        failedChunks: result.failedChunks,
        totalChunks: result.totalChunks,
        partialFindings: meta.findings.length,
        ...(result.lastChunkError ? { lastError: result.lastChunkError } : {}),
      });
      return { id, finalStatus: 'failed' };
    }

    if (result.completed) {
      meta.completed_at = new Date().toISOString();
      // Zero-findings dreams have nothing to review — short-circuit straight
      // to processed/ so they don't loiter forever in .dreams/ active state
      // (dream_apply/dismiss can't fire on an empty findings array). Audit
      // trail is preserved in processed/.
      if (meta.findings.length === 0) {
        meta.processed_at = meta.completed_at;
        await transitionDreamStatus(
          args.agent,
          { meta, body: renderBody(meta, args.sourceSession, sources) },
          'processed',
          { completed_at: meta.completed_at, processed_at: meta.processed_at },
        );
        // A clean run supersedes earlier failed attempts on this session
        // — but only as far as it actually read.
        await pruneFailedDreams(args.agent, args.sourceSession, {
          coveredThroughTs: meta.range_through_ts,
        });
        logger.info({
          msg: 'dream.completed_empty',
          agent: args.agent,
          id,
          note: 'no findings — auto-archived to processed/',
        });
        return { id, finalStatus: 'processed' };
      }
      await transitionDreamStatus(
        args.agent,
        { meta, body: renderBody(meta, args.sourceSession, sources) },
        'completed',
        { completed_at: meta.completed_at },
      );
      await pruneFailedDreams(args.agent, args.sourceSession, {
        coveredThroughTs: meta.range_through_ts,
      });
      logger.info({
        msg: 'dream.completed',
        agent: args.agent,
        id,
        findings: meta.findings.length,
      });
      return { id, finalStatus: 'completed' };
    }
    // Cancelled mid-way — only auto-trigger should hit this path.
    await transitionDreamStatus(
      args.agent,
      { meta, body: renderBody(meta, args.sourceSession, sources) },
      'paused',
    );
    logger.info({
      msg: 'dream.paused',
      agent: args.agent,
      id,
      chunksDone: meta.chunks_done,
      chunksTotal: meta.chunks_total,
    });
    return { id, finalStatus: 'paused' };
  } catch (err) {
    meta.error = (err as Error).message;
    await transitionDreamStatus(
      args.agent,
      { meta, body: renderBody(meta, args.sourceSession, sources) },
      'failed',
      { error: meta.error },
    );
    await pruneFailedDreams(args.agent, args.sourceSession, { keepId: id });
    logger.error({
      msg: 'dream.failed',
      agent: args.agent,
      id,
      err: meta.error,
    });
    return { id, finalStatus: 'failed' };
  }
}

/**
 * Resume a previously-paused dream from where it left off. Reads the
 * current state from disk, picks up at chunks_done + 1.
 */
export async function resumeDream(args: {
  agent: string;
  id: string;
  rem: ResolvedRem;
  config: Config;
  mgr: MemoryManager;
  signal?: AbortSignal;
}): Promise<{ finalStatus: DreamMeta['status']; rangeThroughTs: number }> {
  const file = await readDreamById(args.agent, args.id);
  if (!file) throw new Error(`dream '${args.id}' not found`);
  if (file.meta.status !== 'paused') {
    throw new Error(`dream '${args.id}' is ${file.meta.status}, not paused — can't resume`);
  }

  // Delete the old paused file BEFORE kicking off the rerun. Without this,
  // the stale paused file accumulated indefinitely: runDream generates a
  // fresh timestamp-based id (dreamIdFor()), so a resume creates a new
  // `<new-id>.dream.running.md` and the original `<old-id>.dream.paused.md`
  // was never cleaned up. If the new run got aborted again (typical on
  // active accounts), the result was N+1 paused files instead of N. Across
  // a couple of days of idle cycles + user activity, paused dreams piled up
  // (bug report 2026-05-05: 5 paused, 0 findings, all from the same
  // source-session). Re-run-from-scratch was a deliberate v1 simplification
  // (see comment below) — we just have to take responsibility for the old
  // file's cleanup as part of resume's contract.
  const oldPath = dreamFilePath(args.agent, args.id, 'paused');
  try {
    await unlink(oldPath);
    logger.info({
      msg: 'dream.resume.unlink_old',
      agent: args.agent,
      id: args.id,
      sourceSession: file.meta.source_session,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn({
        msg: 'dream.resume.unlink_old_failed',
        agent: args.agent,
        id: args.id,
        err: (err as Error).message,
      });
    }
  }

  // For v1 we re-run from scratch on resume (don't preserve partial findings).
  // Reason: partial findings without dedup across the full range can produce
  // duplicates we'd then have to reconcile. Cheap for the chunk-cost; not a
  // hot path in any case (auto-trigger gives small deltas).
  return runDream({
    agent: args.agent,
    sourceSession: file.meta.source_session,
    trigger: file.meta.trigger,
    rangeFromTs: file.meta.range_from_ts,
    rangeThroughTs: file.meta.range_through_ts,
    rem: args.rem,
    config: args.config,
    mgr: args.mgr,
    signal: args.signal,
  }).then((r) => ({
    finalStatus: r.finalStatus,
    // The caller stamps the session's dreamed-marker with the range that
    // was ACTUALLY analyzed — for a resume that's the original range end,
    // not "now" (everything after it still needs its own dream).
    rangeThroughTs: file.meta.range_through_ts,
  }));
}
