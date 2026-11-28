// Dream-Mode tool surface (Phase 2-Stufe-D, DECISIONS pending). Lets the
// agent walk pending dreams with the user step-by-step, applying or
// dismissing each finding. dream_apply translates a finding into the
// equivalent memory_* action — no creative logic at apply-time, just
// confirmation of the extractor's proposal.
//
//   dream_list                            — overview of pending (non-processed) dreams
//   dream_get(dream_id)                   — full content + per-finding state
//   dream_apply(dream_id, finding_id)     — execute a finding's action; auto-archive
//                                            when all findings resolved
//   dream_dismiss(dream_id, finding_id?)  — reject a single finding; without finding_id:
//                                            whole dream dismissed

import { resolveDreamWorker } from '../../dream/worker-model.ts';
import { z } from 'zod';
import {
  dismissEntireDream,
  listDreams,
  readDreamById,
  updateFindingStatus,
} from '../../dream/storage.ts';
import type { Finding } from '../../dream/types.ts';
import { loopbackFetch } from '../../server/loopback-fetch.ts';
import type { ToolDefinition } from '../types.ts';
import type { DeepWorker } from '../../dream/deep-worker.ts';
import type { LucidWorker } from '../../dream/lucid-worker.ts';
import {
  dismissEntireLucidRun,
  listLucidRuns,
  readLucidRunById,
  setRunStatus,
  updateLucidFindingStatus,
  writeLucidRun,
} from '../../dream/lucid-storage.ts';
import { resolveAnyRef } from '../../config/types.ts';
import type { LucidFinding, LucidRun } from '../../dream/lucid-types.ts';
import { applyLucidFinding } from '../../dream/lucid-actions.ts';
import {
  clearLoopState,
  getLoopState,
  getMaxWikiCallsPerTurn,
  setLoopState,
} from '../../dream/loop-state.ts';
import { resolveObsidianSource } from '../../memory/registry.ts';
import { rename } from 'node:fs/promises';
import { isValidSlug, normalizeSlug } from '../../memory/slug.ts';
import { join } from 'node:path';

// ── Shared helpers ────────────────────────────────────────────────────

const DreamIdSchema = z.string().min(1).regex(/^[A-Za-z0-9_-]+$/, 'invalid dream id');

function findingSummary(f: Finding): string {
  const parts: string[] = [`#${f.id} ${f.action} → ${f.slug}`];
  if (f.status !== 'pending') parts.push(`(${f.status})`);
  return parts.join(' ');
}

// ── dream_list ────────────────────────────────────────────────────────

const ListInput = z.object({
  include_processed: z.boolean().optional(),
});

export const dreamList: ToolDefinition<z.infer<typeof ListInput>> = {
  name: 'dream_list',
  // Changes nothing: may run beside other such calls of a round.
  concurrent: true,
  toolset: 'dream',
  description:
    'List pending dreams awaiting user review. Returns both per-agent memory dreams (REM phase: ' +
    'atomic findings from your sessions, scoped to YOUR agent) and global wiki-cleanup runs ' +
    '(Lucid phase: contradictions, dead links, wanted pages, link suggestions, duplicate pages — and, in a wiki on the folder template, misfiled and oversized pages — in the shared ' +
    "wiki, same for every agent). Each entry has a `kind` field = 'memory' or 'wiki_lucid' so the " +
    'agent can describe them differently to the user. Pass include_processed=true to also see ' +
    'already-resolved entries. Use this first when the user asks "did you dream anything?" or ' +
    '"anything to clean up?" — pick the oldest and walk through it with `dream_get`. ' +
    "Entries with status='failed' are extraction runs that hit backend errors — the same session " +
    'range retries automatically on the next trigger, so prefer waiting for the retried dream; ' +
    'mention the failure (see `error` field) to the user instead of walking a failed dream.',
  inputSchema: ListInput,
  jsonSchema: {
    type: 'object',
    properties: {
      include_processed: {
        type: 'boolean',
        description: 'Include dreams whose findings have all been resolved (default false).',
      },
    },
    additionalProperties: false,
  },
  async handler(input, ctx) {
    const includeProcessed = input.include_processed === true;
    const memoryDreams = await listDreams(ctx.agent, { includeProcessed });
    const lucidRuns = await listLucidRuns();
    const memEntries = memoryDreams.map((d) => ({
      id: d.meta.id,
      kind: 'memory' as const,
      trigger: d.meta.trigger,
      source_session: d.meta.source_session,
      status: d.meta.status,
      created_at: d.meta.created_at,
      completed_at: d.meta.completed_at,
      findings_total: d.meta.findings.length,
      findings_pending: d.meta.findings.filter((f) => f.status === 'pending').length,
      findings_applied: d.meta.findings.filter((f) => f.status === 'applied').length,
      findings_dismissed: d.meta.findings.filter((f) => f.status === 'dismissed').length,
      findings_resolved_manually: d.meta.findings.filter((f) => f.status === 'resolved_manually')
        .length,
      // Failed extractions stay visible here (failed ≠ empty, report
      // 2026-07-24) — surface why so the agent can tell the user.
      ...(d.meta.error ? { error: d.meta.error } : {}),
      ...(typeof d.meta.chunks_failed === 'number' && d.meta.chunks_failed > 0
        ? { chunks_failed: d.meta.chunks_failed }
        : {}),
    }));
    const lucidEntries = lucidRuns
      .filter((r) => includeProcessed || r.status !== 'processed')
      .map((r) => ({
        id: r.id,
        kind: 'wiki_lucid' as const,
        trigger: r.trigger,
        status: r.status,
        created_at: r.created_at,
        completed_at: r.completed_at,
        pages_scanned: r.pages_scanned,
        findings_total: r.findings.length,
        findings_pending: r.findings.filter((f) => f.status === 'pending').length,
        findings_applied: r.findings.filter((f) => f.status === 'applied').length,
        findings_dismissed: r.findings.filter((f) => f.status === 'dismissed').length,
        findings_resolved_manually: r.findings.filter((f) => f.status === 'resolved_manually')
          .length,
      }));
    return {
      count: memEntries.length + lucidEntries.length,
      by_kind: { memory: memEntries.length, wiki_lucid: lucidEntries.length },
      dreams: [...memEntries, ...lucidEntries],
    };
  },
};

// ── dream_get ─────────────────────────────────────────────────────────

const GetInput = z.object({
  dream_id: DreamIdSchema,
});

export const dreamGet: ToolDefinition<z.infer<typeof GetInput>> = {
  name: 'dream_get',
  // Changes nothing: may run beside other such calls of a round.
  concurrent: true,
  toolset: 'dream',
  description:
    'Fetch the full content of a dream — all findings with their proposed actions, reasons, and ' +
    'per-finding status. Works for both memory dreams (kind=memory, per-agent) and wiki-cleanup ' +
    "runs (kind=wiki_lucid, global). The output's `kind` field tells the agent which type so it " +
    'can describe findings appropriately. Use after `dream_list`.',
  inputSchema: GetInput,
  jsonSchema: {
    type: 'object',
    properties: {
      dream_id: { type: 'string', description: 'The id of the dream/lucid run to retrieve.' },
    },
    required: ['dream_id'],
    additionalProperties: false,
  },
  async handler(input, ctx) {
    // Try memory-dream first; fall back to lucid run.
    const memFile = await readDreamById(ctx.agent, input.dream_id);
    if (memFile) {
      return {
        id: memFile.meta.id,
        kind: 'memory' as const,
        trigger: memFile.meta.trigger,
        source_session: memFile.meta.source_session,
        status: memFile.meta.status,
        created_at: memFile.meta.created_at,
        completed_at: memFile.meta.completed_at,
        processed_at: memFile.meta.processed_at,
        worker_model_ref: memFile.meta.worker_model_ref,
        ...(memFile.meta.worker_fallback_ref ? { worker_fallback_ref: memFile.meta.worker_fallback_ref } : {}),
        ...(memFile.meta.worker_switch ? { worker_switch: memFile.meta.worker_switch } : {}),
        ...(memFile.meta.error ? { error: memFile.meta.error } : {}),
        ...(typeof memFile.meta.chunks_failed === 'number' && memFile.meta.chunks_failed > 0
          ? { chunks_failed: memFile.meta.chunks_failed }
          : {}),
        findings: memFile.meta.findings,
        pending_count: memFile.meta.findings.filter((f) => f.status === 'pending').length,
      };
    }
    const lucidRun = await readLucidRunById(input.dream_id);
    if (lucidRun) {
      return {
        id: lucidRun.id,
        kind: 'wiki_lucid' as const,
        trigger: lucidRun.trigger,
        status: lucidRun.status,
        created_at: lucidRun.created_at,
        completed_at: lucidRun.completed_at,
        processed_at: lucidRun.processed_at,
        pages_scanned: lucidRun.pages_scanned,
        worker_model_ref: lucidRun.worker_model_ref,
        ...(lucidRun.error ? { error: lucidRun.error } : {}),
        findings: lucidRun.findings,
        pending_count: lucidRun.findings.filter((f) => f.status === 'pending').length,
      };
    }
    throw new Error(`dream '${input.dream_id}' not found (checked memory + wiki_lucid)`);
  },
};

// ── dream_apply ───────────────────────────────────────────────────────

const ApplyInput = z.object({
  dream_id: DreamIdSchema,
  finding_id: z.number().int().positive(),
});

export const dreamApply: ToolDefinition<z.infer<typeof ApplyInput>> = {
  name: 'dream_apply',
  toolset: 'dream',
  description:
    'Accept a single finding from a dream — executes its proposed memory action and marks the finding ' +
    'as applied. After the last finding of a dream is resolved, the dream auto-archives to processed/. ' +
    'Returns whether the dream is now fully done so the agent knows when to stop walking. ' +
    'IMPORTANT: pass `dream_id` and `finding_id` EXACTLY as returned by `dream_list` / `dream_get` ' +
    '— do not invent or guess values. Finding ids start at 1.',
  inputSchema: ApplyInput,
  jsonSchema: {
    type: 'object',
    properties: {
      dream_id: { type: 'string', description: 'Dream containing the finding.' },
      finding_id: {
        type: 'integer',
        minimum: 1,
        description: 'Numeric finding id (`id` field within the dream\'s findings array).',
      },
    },
    required: ['dream_id', 'finding_id'],
    additionalProperties: false,
  },
  async handler(input, ctx) {
    // Try memory dream first.
    const memFile = await readDreamById(ctx.agent, input.dream_id);
    if (memFile) {
      return await applyMemoryFinding(memFile, input.dream_id, input.finding_id, ctx);
    }
    // Fall through to lucid run.
    const lucidRun = await readLucidRunById(input.dream_id);
    if (lucidRun) {
      return await applyLucidFindingFromRun(lucidRun, input.dream_id, input.finding_id, ctx);
    }
    // Neither store has it — return a structured, machine-readable error
    // so the model self-corrects deterministically (2026-07-23 report:
    // an agent guessed a dummy id and then improvised from the prose
    // error). Returned (not thrown) on purpose: the shape is the API.
    return await dreamNotFoundResponse(ctx.agent, input.dream_id);
  },
};

/** Shared structured not-found payload for dream_apply / dream_dismiss. */
async function dreamNotFoundResponse(agent: string, requestedId: string): Promise<unknown> {
  const memDreams = await listDreams(agent);
  const lucidRuns = await listLucidRuns();
  const validIds = [
    ...memDreams.map((d) => ({ id: d.meta.id, kind: 'memory' as const })),
    ...lucidRuns.map((r) => ({ id: r.id, kind: 'wiki_lucid' as const })),
  ];
  return {
    error: 'dream_not_found',
    requested_id: requestedId,
    valid_ids: validIds,
    recommended_next_tool: validIds.length > 0 ? 'dream_get' : 'dream_list',
    message:
      validIds.length > 0
        ? 'No dream with that id. Use one of valid_ids EXACTLY as listed — fetch it with dream_get and confirm with the user before applying/dismissing.'
        : 'No dream with that id and no pending dreams exist. Call dream_list to verify — do not invent ids.',
  };
}

/**
 * When the thing a REM finding records was SAID — the end of the
 * conversation range the dream read, not the moment the finding is
 * applied. A note's `created` is the apply time; for a conversation
 * that was dreamed late (an archive from May read in September) that is
 * months off, and Deep would take a May statement for September news.
 */
function statedAtOf(meta: { range_through_ts?: number; source_session?: string }): Record<string, unknown> {
  if (typeof meta.range_through_ts !== 'number' || meta.range_through_ts <= 0) return {};
  return {
    stated_at: new Date(meta.range_through_ts).toISOString(),
    ...(meta.source_session ? { stated_in: meta.source_session } : {}),
  };
}

async function applyMemoryFinding(
  memFile: NonNullable<Awaited<ReturnType<typeof readDreamById>>>,
  dreamId: string,
  findingId: number,
  ctx: import('../types.ts').ToolContext,
): Promise<unknown> {
  const finding = memFile.meta.findings.find((f) => f.id === findingId);
  if (!finding) {
    const validIds = memFile.meta.findings.map((f) => f.id);
    throw new Error(
      `finding ${findingId} not in dream '${dreamId}'. Valid finding ids: ${
        validIds.length ? validIds.join(', ') : '(none)'
      }. Note: finding ids start at 1, not 0.`,
    );
  }
  if (finding.status !== 'pending') {
    throw new Error(
      `finding ${findingId} is already ${finding.status} (resolved at ${finding.resolved_at ?? 'unknown'})`,
    );
  }
  const mgr = await ctx.getMemoryManager();
  let executed: { description: string };
  // Findings extracted before slugs were normalised at the source can
  // still carry umlauts / capitals; fix them here rather than failing
  // the apply (2026-09-03 report). The note lands under the normalised
  // slug and the response says so.
  const slug = isValidSlug(finding.slug) ? finding.slug : normalizeSlug(finding.slug);
  const slugNote = slug !== finding.slug ? ` (slug normalised from '${finding.slug}')` : '';
  if (!slug) {
    throw new Error(`finding ${findingId}: slug '${finding.slug}' cannot be normalised to a valid slug`);
  }
  switch (finding.action) {
    case 'memory_write': {
      if (!finding.proposed_content) {
        throw new Error(`finding ${findingId}: memory_write needs proposed_content`);
      }
      const fm = {
        ...(finding.frontmatter_tags && finding.frontmatter_tags.length > 0 ? { tags: finding.frontmatter_tags } : {}),
        ...statedAtOf(memFile.meta),
      };
      await mgr.writeNote(slug, finding.proposed_content, fm);
      executed = { description: `wrote memory/${slug}.md${slugNote}` };
      break;
    }
    case 'memory_edit': {
      if (!finding.proposed_content) {
        throw new Error(`finding ${findingId}: memory_edit needs proposed_content`);
      }
      // Between extraction and review Deep may have promoted the target
      // note into the wiki and deleted the memory file. The finding's
      // content is still valid knowledge — write it as a fresh note
      // (Deep picks it up next run) instead of failing with "does not
      // exist" and forcing a manual memory_write + resolved_manually
      // (2026-09-03 report, 2× in one review). Same downgrade the REM
      // dedup stage applies at extraction time.
      const existing = await mgr.getNote(slug).catch(() => null);
      if (existing) {
        await mgr.writeNote(slug, finding.proposed_content, statedAtOf(memFile.meta), { mustExist: true });
        executed = { description: `edited memory/${slug}.md${slugNote}` };
      } else {
        await mgr.writeNote(slug, finding.proposed_content, statedAtOf(memFile.meta));
        executed = {
          description:
            `memory/${slug}.md no longer existed (promoted to the wiki or deleted since extraction) — ` +
            `wrote the proposed content as a fresh note instead${slugNote}`,
        };
      }
      break;
    }
    case 'memory_delete': {
      const ok = await mgr.deleteNote(slug);
      executed = { description: ok ? `deleted memory/${slug}.md` : `memory/${slug}.md was already gone` };
      break;
    }
    case 'vault_hint': {
      executed = {
        description: `vault hint acknowledged (no auto-write to vault from agents — Deep/Lucid handle vault)`,
      };
      break;
    }
    default: {
      throw new Error(`finding ${findingId}: unknown action '${(finding as { action: string }).action}'`);
    }
  }
  const result = await updateFindingStatus(ctx.agent, dreamId, findingId, 'applied');
  const remaining = result.dream.meta.findings.filter((f) => f.status === 'pending').length;
  return {
    kind: 'memory',
    applied: true,
    finding: findingSummary(finding),
    executed: executed.description,
    remaining,
    dream_done: result.allResolved,
  };
}

async function applyLucidFindingFromRun(
  lucidRun: LucidRun,
  runId: string,
  findingId: number,
  ctx: import('../types.ts').ToolContext,
): Promise<unknown> {
  const finding: LucidFinding | undefined = lucidRun.findings.find((f) => f.id === findingId);
  if (!finding) {
    const validIds = lucidRun.findings.map((f) => f.id);
    throw new Error(
      `finding ${findingId} not in lucid run '${runId}'. Valid finding ids: ${
        validIds.length ? validIds.join(', ') : '(none)'
      }. Note: finding ids start at 1, not 0.`,
    );
  }
  if (finding.status !== 'pending') {
    throw new Error(
      `finding ${findingId} is already ${finding.status} (resolved at ${finding.resolved_at ?? 'unknown'})`,
    );
  }
  const obs = resolveObsidianSource(ctx.config.obsidian);
  if (!obs?.vaultPath) {
    throw new Error('lucid apply: no obsidian vault configured');
  }
  const wikiAbs = join(obs.vaultPath, ctx.config.wiki.vaultSubfolder);
  const model = resolveDreamWorker(ctx.config, 'lucid').model ?? resolveDreamWorker(ctx.config, 'deep').model;
  const outcome = await applyLucidFinding(finding, {
    wikiAbs,
    language: ctx.config.wiki.language ?? 'de',
    ...(model ? { model } : {}),
    ...(ctx.config.wiki.lucid.thinking ? { thinking: ctx.config.wiki.lucid.thinking } : {}),
  });
  if (outcome.kind === 'failed') {
    throw new Error(`lucid apply failed: ${outcome.error}`);
  }
  // Both 'applied' and 'skipped' close the slot — agent reviews the
  // outcome string, user dismisses explicitly if they want to retry.
  const result = await updateLucidFindingStatus(runId, findingId, 'applied');
  const remaining = result?.run.findings.filter((f) => f.status === 'pending').length ?? 0;
  return {
    kind: 'wiki_lucid',
    applied: outcome.kind === 'applied',
    finding: `#${finding.id} ${finding.kind}`,
    executed:
      outcome.kind === 'applied' ? outcome.detail : `skipped: ${outcome.reason}`,
    remaining,
    dream_done: remaining === 0,
  };
}

// ── dream_dismiss ─────────────────────────────────────────────────────

const DismissInput = z.object({
  dream_id: DreamIdSchema,
  finding_id: z.number().int().positive().optional(),
  reason: z.string().optional(),
  resolved_manually: z.boolean().optional(),
});

export const dreamDismiss: ToolDefinition<z.infer<typeof DismissInput>> = {
  name: 'dream_dismiss',
  toolset: 'dream',
  description:
    'Close a finding without executing its memory action. Pass finding_id to close one; ' +
    'omit it to close the whole dream (all still-pending findings, dream auto-archives). ' +
    'Use the no-finding-id form for "this whole dream was off-base". ' +
    'Two terminal states: default marks the finding(s) `dismissed` (content rejected / wrong). ' +
    'If the content was CORRECT but already handled outside the dream flow (user edited the wiki ' +
    'themselves, it was documented in chat, fixed as part of other work), pass ' +
    '`resolved_manually: true` — the finding is then marked `resolved_manually` instead, so the ' +
    'history reads "done elsewhere", not "rejected". ' +
    'Pass `reason` for anything other than plain content-rejection — it lands in the audit trail. ' +
    'IMPORTANT: pass `dream_id` and (if used) `finding_id` EXACTLY as returned by `dream_list` / ' +
    '`dream_get`. Finding ids start at 1.',
  inputSchema: DismissInput,
  jsonSchema: {
    type: 'object',
    properties: {
      dream_id: { type: 'string', description: 'Dream id.' },
      finding_id: {
        type: 'integer',
        minimum: 1,
        description: 'Optional. Without it, the entire dream is dismissed.',
      },
      reason: {
        type: 'string',
        description:
          'Optional free-text reason recorded on the closed finding(s), e.g. ' +
          '"user updated the wiki page directly". Strongly recommended together ' +
          'with resolved_manually.',
      },
      resolved_manually: {
        type: 'boolean',
        description:
          'Optional. true = the finding content was correct but was handled outside ' +
          'the dream flow — mark it `resolved_manually` instead of `dismissed`.',
      },
    },
    required: ['dream_id'],
    additionalProperties: false,
  },
  async handler(input, ctx) {
    // Both terminal shapes share the whole flow; only the recorded
    // status differs. `status` in the result echoes what was written
    // so the model can phrase its confirmation correctly.
    const finalStatus = input.resolved_manually ? ('resolved_manually' as const) : ('dismissed' as const);
    // Try memory dream first.
    const memFile = await readDreamById(ctx.agent, input.dream_id);
    if (memFile) {
      if (input.finding_id !== undefined) {
        if (!memFile.meta.findings.some((f) => f.id === input.finding_id)) {
          const validIds = memFile.meta.findings.map((f) => f.id);
          throw new Error(
            `finding ${input.finding_id} not in dream '${input.dream_id}'. Valid finding ids: ${
              validIds.length ? validIds.join(', ') : '(none)'
            }. Note: finding ids start at 1, not 0.`,
          );
        }
        const result = await updateFindingStatus(
          ctx.agent,
          input.dream_id,
          input.finding_id,
          finalStatus,
          input.reason,
        );
        const remaining = result.dream.meta.findings.filter((f) => f.status === 'pending').length;
        return {
          kind: 'memory',
          status: finalStatus,
          finding_id: input.finding_id,
          ...(input.reason ? { reason_recorded: true } : {}),
          remaining,
          dream_done: result.allResolved,
        };
      }
      const result = await dismissEntireDream(ctx.agent, input.dream_id, input.reason, finalStatus);
      return {
        kind: 'memory',
        status: finalStatus,
        whole_dream: true,
        closed_count: result.dismissedCount,
        dream_done: true,
      };
    }
    // Fall through to lucid run.
    const lucidRun = await readLucidRunById(input.dream_id);
    if (lucidRun) {
      if (input.finding_id !== undefined) {
        if (!lucidRun.findings.some((f) => f.id === input.finding_id)) {
          const validIds = lucidRun.findings.map((f) => f.id);
          throw new Error(
            `finding ${input.finding_id} not in lucid run '${input.dream_id}'. Valid finding ids: ${
              validIds.length ? validIds.join(', ') : '(none)'
            }. Note: finding ids start at 1, not 0.`,
          );
        }
        const result = await updateLucidFindingStatus(
          input.dream_id,
          input.finding_id,
          finalStatus,
          input.reason,
        );
        const remaining = result?.run.findings.filter((f) => f.status === 'pending').length ?? 0;
        return {
          kind: 'wiki_lucid',
          status: finalStatus,
          finding_id: input.finding_id,
          ...(input.reason ? { reason_recorded: true } : {}),
          remaining,
          dream_done: remaining === 0,
        };
      }
      const result = await dismissEntireLucidRun(input.dream_id, input.reason, finalStatus);
      const closedCount = result?.findings.filter((f) => f.status === finalStatus).length ?? 0;
      return {
        kind: 'wiki_lucid',
        status: finalStatus,
        whole_dream: true,
        closed_count: closedCount,
        dream_done: true,
      };
    }
    // Neither — structured not-found, same shape as dream_apply.
    return await dreamNotFoundResponse(ctx.agent, input.dream_id);
  },
};

// ── dream_run ─────────────────────────────────────────────────────────
//
// Manual trigger for Deep (memory→wiki consolidation) and Lucid
// (wiki cleanup). Single tool with `phase` arg covers both — keeps
// the dream_*-Toolset tight. See `private/dream-system-v2.md` for
// the full Phase model (REM/Deep/Lucid).

interface DreamRunDeps {
  deepWorker: DeepWorker;
  lucidWorker: LucidWorker;
}

let injectedDreamRunDeps: DreamRunDeps | null = null;

/** Server boot wires the DeepWorker reference here so the in-process
 *  tool handler can call runNow() directly. The MCP child doesn't
 *  get this — it falls back to the HTTP endpoint. */
export function configureDreamRunTool(deps: DreamRunDeps): void {
  injectedDreamRunDeps = deps;
}

const RunInput = z.object({
  phase: z.enum(['deep', 'lucid', 'rem']).optional(),
  wait: z.boolean().optional(),
  force: z.boolean().optional(),
});

export const dreamRun: ToolDefinition<z.infer<typeof RunInput>> = {
  name: 'dream_run',
  toolset: 'dream',
  description:
    'Manually trigger a platform-wide dream phase.\n' +
    '\n' +
    "phase='deep' (default): Memory → Wiki consolidation. Reads each agent's " +
    'short-term memory, decides via Opus which entries are wiki-worthy, writes them ' +
    'as consolidated wiki pages with cross-references, deletes the source memory ' +
    'files after successful consolidation. Memory entries already covered in the ' +
    'wiki get merged into the existing page; transient/scratchpad entries get skipped.\n' +
    "phase='lucid': Wiki cleanup — a periodic check for contradictions between pages, " +
    'dead links, pages that are linked but missing, and links worth adding. It does NOT ' +
    'judge whether a claim is out of date. Works through the wiki one subfolder at a time ' +
    'plus one pass across folders that sees only the opening lines of each page. ' +
    'Findings need user approval before any wiki edits apply.\n' +
    "phase='rem': Session → Memory for YOUR agent — reads your conversations that REM has " +
    'not covered yet (after a worker outage, or a long stretch without idle time) right ' +
    'now instead of waiting for the idle timer. Runs in the background, one session after ' +
    'another; chat activity pauses it as usual. Returns started / busy / nothing_to_do.\n' +
    '\n' +
    'CALLING CONVENTION — read carefully:\n' +
    '\n' +
    '* Default is fire-and-forget. Just call dream_run({}) (or dream_run({phase:"deep"})). ' +
    'The run starts in the background and the tool returns IMMEDIATELY with ' +
    '`{started: true}`. Hand the response back to the user, the conversation continues, ' +
    'the run finishes in 1-3 minutes (deep) or 5-30s (lucid) in the background. ' +
    'Results land in the Obsidian Vault (Deep) or as pending findings via dream_list (Lucid).\n' +
    '\n' +
    '* DO NOT pass wait:true unless the user EXPLICITLY says "warte bis fertig" / ' +
    '"block until done" / "lauf synchron" / equivalent. ' +
    'Asking the user "did this run?" or wanting to give a comprehensive summary in your ' +
    'reply is NOT a reason to use wait:true — the agent-blocking duration is bad UX. ' +
    'The async response is the correct response in 99% of cases.\n' +
    '\n' +
    "* Use sparingly — Deep's scheduler runs every 12h by default, Lucid weekly. " +
    'Manual triggers are for "I just added several substantial memory notes and want ' +
    'them in the wiki now" or "let me cleanup the wiki right now".\n' +
    '\n' +
    "* force:true — phase='deep': bypasses the per-agent skip-cache so every " +
    "memory file is re-evaluated; phase='lucid': runs although a previous run still has open findings " +
    '(otherwise Lucid waits until that run was reviewed).\n' +
    "* (deep detail) force:true bypasses the per-agent skip-cache so every " +
    'memory file gets re-evaluated with a fresh LLM call. Use when a memory note ' +
    "should have ended up in the wiki but didn't, or after a Deep prompt change. " +
    'Costs extra tokens (no cached skips), so reach for it deliberately.',
  inputSchema: RunInput,
  jsonSchema: {
    type: 'object',
    properties: {
      phase: {
        type: 'string',
        enum: ['deep', 'lucid', 'rem'],
        description:
          "Which dream phase to fire. Default 'deep' (Memory→Wiki). 'lucid' triggers wiki cleanup. " +
          "'rem' catches up YOUR unread conversations now (always in the background; wait/force do not apply).",
      },
      wait: {
        type: 'boolean',
        description:
          'OMIT in normal use. Default behavior is async (fire-and-forget) — the tool returns ' +
          'immediately and the run continues in the background. Set wait:true ONLY when the ' +
          'user has explicitly asked for synchronous/blocking behavior (e.g. "warte bis der ' +
          'Run fertig ist", "lauf synchron", "block this turn until done"). Wanting to ' +
          'summarize results in your reply is NOT a valid reason to use wait:true.',
      },
      force: {
        type: 'boolean',
        description:
          "ONLY for phase='deep'. Default false. When true, ignore the per-agent skip-cache " +
          'and re-evaluate every memory file with the LLM. Use after Deep prompt changes, ' +
          'when debugging why a specific memory was skipped, or when a memory file should ' +
          "have been consolidated but didn't show up in the wiki. Costs extra tokens — " +
          "most runs shouldn't need this.",
      },
    },
    additionalProperties: false,
  },
  async handler(input, ctx) {
    const phase = input.phase ?? 'deep';
    if (phase === 'rem') return runRemViaHttp(ctx.agent);
    const wait = input.wait ?? false;
    const force = input.force ?? false;
    if (!ctx.config.wiki.enabled) {
      throw new Error('config.wiki.enabled is false — wiki layer not active');
    }
    if (phase === 'lucid') {
      if (injectedDreamRunDeps) {
        if (!wait) {
          void injectedDreamRunDeps.lucidWorker.runNow({ force }).catch(() => {
            /* errors logged in worker */
          });
          return {
            phase: 'lucid',
            started: true,
            wait: false,
            message:
              'Lucid started in background. Check ~/.somora/wiki-lucid/ for the run report ' +
              "or call dream_list to see findings once it's complete (~1-3min for a small wiki).",
            via: 'in-process',
          };
        }
        const result = await injectedDreamRunDeps.lucidWorker.runNow({ force });
        return {
          phase: 'lucid',
          wait: true,
          runId: result.runId,
          findingsCount: result.findingsCount,
          pagesScanned: result.pagesScanned,
          durationMs: result.durationMs,
          status: result.status,
          via: 'in-process',
        };
      }
      return runLucidViaHttp(wait, force);
    }
    // phase === 'deep'
    if (injectedDreamRunDeps) {
      if (!wait) {
        void injectedDreamRunDeps.deepWorker.runNow({ force }).catch(() => {
          /* error already logged in worker */
        });
        return {
          phase: 'deep',
          started: true,
          wait: false,
          force,
          message:
            'Deep started in background. Check ~/.somora/logs/server-*.log for ' +
            "'dream.deep.done', or inspect <vault>/<wiki-subfolder>/index.md after ~1-3min.",
          via: 'in-process',
        };
      }
      const result = await injectedDreamRunDeps.deepWorker.runNow({ force });
      const counts = result.outcomes.reduce(
        (acc, o) => {
          acc[o.kind] = (acc[o.kind] ?? 0) + 1;
          return acc;
        },
        {} as Record<string, number>,
      );
      return {
        phase: 'deep',
        wait: true,
        force,
        candidatesSeen: result.candidatesSeen,
        cachedSkips: result.cachedSkips,
        durationMs: result.durationMs,
        counts,
        outcomes: result.outcomes,
        via: 'in-process',
      };
    }
    return runDeepViaHttp(wait, force);
  },
};

/** REM lives in the main server process (idle timers, abort on chat
 *  activity), so every engine reaches it over HTTP. */
async function runRemViaHttp(agent: string): Promise<unknown> {
  const host = process.env.SOMORA_HOST || '127.0.0.1';
  const port = process.env.SOMORA_PORT || '18737';
  const scheme = process.env.SOMORA_TLS === '1' ? 'https' : 'http';
  const res = await loopbackFetch(`${scheme}://${host}:${port}/agents/${encodeURIComponent(agent)}/dream/run-rem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`dream_run rem: ${String(data.error ?? `HTTP ${res.status}`)}`);
  return { phase: 'rem', ...data };
}

async function runDeepViaHttp(wait: boolean, force: boolean): Promise<unknown> {
  const host = process.env.SOMORA_HOST || '127.0.0.1';
  const port = process.env.SOMORA_PORT || '18737';
  const scheme = process.env.SOMORA_TLS === '1' ? 'https' : 'http';
  const url = `${scheme}://${host}:${port}/dream/run-deep`;
  const res = await loopbackFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wait, force }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`dream_run HTTP fallback ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  return { phase: 'deep', ...data, via: 'http' };
}

async function runLucidViaHttp(wait: boolean, force = false): Promise<unknown> {
  const host = process.env.SOMORA_HOST || '127.0.0.1';
  const port = process.env.SOMORA_PORT || '18737';
  const scheme = process.env.SOMORA_TLS === '1' ? 'https' : 'http';
  const url = `${scheme}://${host}:${port}/dream/run-lucid`;
  const res = await loopbackFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // force too: the route reads it, and the HTTP path used to drop it
    // (Fable review, docs vs code 14).
    body: JSON.stringify({ wait, force }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`dream_run phase=lucid HTTP fallback ${res.status}: ${body.slice(0, 300)}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  return { phase: 'lucid', ...data, via: 'http' };
}

// ── dream_review ──────────────────────────────────────────────────────

const ReviewInput = z.object({
  dream_id: DreamIdSchema,
  action: z.enum(['start', 'end']),
  summary: z.string().optional(),
  dismiss_rest: z.boolean().optional(),
});

const SOMORA_HOME = process.env.SOMORA_HOME ?? `${process.env.HOME}/.somora`;
const LUCID_ROOT = join(SOMORA_HOME, 'wiki-lucid');

function runFilePath(id: string, processed: boolean): string {
  const dir = processed ? join(LUCID_ROOT, 'processed') : LUCID_ROOT;
  return join(dir, `${id}.json`);
}

export const dreamReview: ToolDefinition<z.infer<typeof ReviewInput>> = {
  name: 'dream_review',
  toolset: 'dream',
  description:
    'Open or close a wiki review loop for a Lucid run. While the loop is active, the calling ' +
    'agent gets the loop-scoped wiki tools (wiki_edit, wiki_create, wiki_delete) AND has its ' +
    'normal file_*/exec_*/agents_*/skill_*/tmux_* tools hidden — the goal is a focused ' +
    'wiki-editing conversation with the user.\n' +
    '\n' +
    "action='start': begin the loop for the named Lucid run id. Each Lucid finding will be " +
    "surfaced in the system context every turn until you call action='end'. Only ONE loop can " +
    'be active per somora instance — concurrent start fails.\n' +
    "action='end': close the loop and clear the active lock. Findings still pending STAY pending " +
    '(the run is archived only when none are left, or with dismiss_rest:true) — a later loop continues ' +
    'where this one stopped, and no new Lucid run starts while findings wait. REQUIRES `summary` arg ' +
    'covering what happened to each finding you touched (applied as edit X, dismissed as no-op, deferred — ' +
    'be explicit, no silent drops).\n' +
    '\n' +
    'Use this when the user asks "schau dir das Lucid-Ergebnis an" or similar — open the loop, ' +
    "walk the findings as a conversation, write changes through wiki_*, close with action='end' " +
    'when the user signals done. The loop auto-expires after 24h idle as a safety net.',
  inputSchema: ReviewInput,
  jsonSchema: {
    type: 'object',
    properties: {
      dream_id: { type: 'string', description: 'Lucid run id from dream_list / dream_get.' },
      action: {
        type: 'string',
        enum: ['start', 'end'],
        description: "'start' opens the loop, 'end' closes it.",
      },
      dismiss_rest: {
        type: 'boolean',
        description: "action='end' only: also dismiss every finding still pending and archive the run. Only when the person said so.",
      },
      summary: {
        type: 'string',
        description:
          "REQUIRED for action='end'. Brief outcome per finding so the user knows nothing was " +
          'silently dropped. Optional / ignored for action=start.',
      },
    },
    required: ['dream_id', 'action'],
    additionalProperties: false,
  },
  async handler(input, ctx) {
    const run = await readLucidRunById(input.dream_id);
    if (!run) {
      throw new Error(
        `dream_review: lucid run '${input.dream_id}' not found (only Lucid runs are loop-eligible; ` +
          'REM dreams are reviewed via dream_apply / dream_dismiss).',
      );
    }
    if (input.action === 'start') {
      const existing = getLoopState();
      if (existing && (existing.agent !== ctx.agent || existing.dreamId !== input.dream_id)) {
        throw new Error(
          `dream_review: another review loop is already active (agent='${existing.agent}', ` +
            `dream_id='${existing.dreamId}', startedAt='${existing.startedAt}'). End it via ` +
            'dream_review action=end before starting a new one.',
        );
      }
      const now = new Date().toISOString();
      setLoopState({
        agent: ctx.agent,
        dreamId: input.dream_id,
        startedAt: existing?.startedAt ?? now,
        lastActivityAt: now,
      });
      const open = run.findings.filter((f) => f.status === 'pending');
      // Surface the EFFECTIVE per-turn wiki cap of THIS process — the one
      // that will actually be enforced on wiki_* calls. The prompt block
      // interpolates the same value, but the loop-start response is the
      // agent's plannable, quotable source (lucid-loop report 2026-07-20).
      const cap = getMaxWikiCallsPerTurn();
      return {
        action: 'start',
        dream_id: input.dream_id,
        agent: ctx.agent,
        pending_findings: open.length,
        total_findings: run.findings.length,
        wiki_calls_per_turn: cap,
        message:
          'Wiki review loop is now active for you. The findings are now in your system context ' +
          'every turn; wiki_edit/wiki_create/wiki_delete are exposed; file_write/file_patch/' +
          "exec_*/agents_*/skill_*/tmux_* are refused until you call dream_review action='end'. " +
          `Hard limit: ${cap} wiki_* calls per user turn — plan batches accordingly. ` +
          'NOTE for MCP-served engines (claude-cli, codex-cli, grok-cli, agy-cli): the tool list is fixed ' +
          'per turn, so wiki_* become callable from your NEXT turn — finish this reply, then continue ' +
          'after the user speaks. Until then, dream_dismiss with resolved_manually=true is available.',
      };
    }
    // action === 'end'
    const existing = getLoopState();
    if (!existing) {
      throw new Error('dream_review: no review loop is currently active');
    }
    if (existing.agent !== ctx.agent) {
      throw new Error(
        `dream_review: the active loop is held by a different agent ('${existing.agent}'); ` +
          'cannot close it from this agent.',
      );
    }
    if (existing.dreamId !== input.dream_id) {
      throw new Error(
        `dream_review: the active loop is for dream_id='${existing.dreamId}', not '${input.dream_id}'.`,
      );
    }
    const summary = (input.summary ?? '').trim();
    if (!summary) {
      throw new Error(
        "dream_review: action='end' requires a non-empty `summary` describing what happened to " +
          'each finding. Do not silently drop findings.',
      );
    }
    // Mark any still-pending findings as dismissed (the loop is over —
    // they were either addressed in conversation or deferred, both
    // captured in the summary). User can re-open by triggering Lucid
    // anew.
    const now = new Date().toISOString();
    // Open findings stay open unless the caller says dismiss_rest — a
    // review that handled two of sixty must not throw the other 58
    // away (2026-09-29). The run is archived only when nothing waits.
    let stillPending = 0;
    let dismissedRest = 0;
    for (const f of run.findings) {
      if (f.status !== 'pending') continue;
      if (input.dismiss_rest === true) {
        f.status = 'dismissed';
        f.resolved_at = now;
        f.resolution_note = 'dismissed with the rest at review end';
        dismissedRest++;
      } else stillPending++;
    }
    const archive = stillPending === 0;
    if (archive) setRunStatus(run, 'processed');
    // Stash the loop summary into the run record itself so the audit
    // trail in processed/ is self-contained.
    (run as unknown as Record<string, unknown>).loop_summary = summary;
    (run as unknown as Record<string, unknown>).loop_held_by = ctx.agent;
    (run as unknown as Record<string, unknown>).loop_started_at = existing.startedAt;
    (run as unknown as Record<string, unknown>).loop_ended_at = now;
    await writeLucidRun(run);
    if (archive) {
      try {
        await rename(runFilePath(run.id, false), runFilePath(run.id, true));
      } catch (err) {
        // ENOENT is fine — could already be archived; otherwise surface.
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          throw err;
        }
      }
    }
    clearLoopState();
    return {
      action: 'end',
      dream_id: input.dream_id,
      agent: ctx.agent,
      still_pending: stillPending,
      dismissed_rest: dismissedRest,
      archived: archive,
      summary,
      message: archive
        ? 'Loop closed, run archived to processed/, lock released. Wiki tools and the hidden toolsets revert to normal on the next turn.'
        : `Loop closed, lock released; ${stillPending} finding(s) stay open in this run — start the loop again to continue, or end with dismiss_rest:true to close them. No new Lucid run starts while they wait.`,
    };
  },
};

// ── Bundle ────────────────────────────────────────────────────────────

export function dreamTools(): ToolDefinition[] {
  return [dreamList, dreamGet, dreamApply, dreamDismiss, dreamRun, dreamReview] as ToolDefinition[];
}
