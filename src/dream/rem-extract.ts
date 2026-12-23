// REM-phase extraction worker. LLM-driven analysis of session JSONL
// delta against existing memory + relevant wiki pages + referenced
// vault content, produces structured Findings ready for user review
// via the dream tools.
//
// Worker model: agent.yaml `rem.model`, else config.yaml `rem.model` (src/dream/dreams.ts).
// Any engine with a one-shot path can be the worker: an
// openai-compatible provider is asked through chat.completions here, a
// model on claude-cli or codex-cli (a subscription, no endpoint of its
// own) through the same one-shot callers Deep and Lucid use
// (deep-llm.ts). The first version only knew the endpoint path, and a
// REM switched on with a subscription model failed on every run.
//
// Wiki-awareness (v2.5): the LLM sees the wiki index plus top-N
// embedding-matched wiki pages so it can dedupe against canonical
// long-term knowledge. Wiki = source of truth. Memory = volatile inbox.

import OpenAI from 'openai';
import { createPatientOpenAIClient } from '../server/openai-client.ts';
import { userTagParam } from '../engine/user-tag.ts';
import { readFile } from 'node:fs/promises';
import matter from 'gray-matter';
import type { Config, ResolvedModel, ThinkingLevel } from '../config/types.ts';
import { resolveAnyRef } from '../config/types.ts';
import { logger } from '../server/logger.ts';
import { firstCompleteJson } from './json-salvage.ts';
import type { NormalizedEvent } from '../types/events.ts';
import type { Finding, FindingAction } from './types.ts';
import { openAiReasoningState, withReasoningRetry } from '../engine/reasoning-retry.ts';
import { samplingBody } from '../engine/sampling.ts';
import { isAvailabilityError } from '../engine/availability.ts';
import { markModelAvailable, markModelUnavailable, modelRef, modelUnavailable } from '../engine/model-availability.ts';
import { callOneShotOn, hasOneShotPath } from './deep-llm.ts';
import { normalizeSlug } from '../memory/slug.ts';
import { cutText } from '../engine/text-cut.ts';

export interface ExtractContext {
  agent: string;
  /** Slice of session JSONL to analyze. */
  events: NormalizedEvent[];
  /** Memory inbox — un-consolidated notes. As of v2.2 there are no
   *  stub pointers here; every entry is full content (or empty if the
   *  agent has no current memory). Wiki is canonical for stable
   *  knowledge — dedupe against `relevantWikiPages` not against
   *  `existingMemory`. */
  existingMemory: Array<{ slug: string; markdown: string }>;
  /** Vault notes referenced during the session (filtered subset). */
  referencedVault: Array<{ slug: string; markdown: string }>;
  /** Wiki index.md content (topology header). Always-on snapshot of
   *  what subfolders + slugs exist in the shared wiki. Empty
   *  placeholder string when wiki is disabled or empty. */
  wikiIndex?: string;
  /** Top-N wiki pages relevant to this session (embedding-matched
   *  against user-text). Full bodies. The dedup target — if a fact is
   *  already in one of these, don't surface it as a finding. */
  relevantWikiPages?: Array<{ slug: string; markdown: string }>;
  /** The resolved dream worker model. */
  workerModel: ResolvedModel;
  /** Optional backup workers (`rem.fallback`), in order. The next one
   *  takes over for the rest of the run when the current worker is
   *  unreachable — connection refused, 5xx, timeout — never on a 4xx
   *  rejection. The chunk that hit the outage is retried on the
   *  backup; nothing of it was persisted, so the retry cannot double
   *  findings. When the chain is exhausted the chunk fails as before. */
  fallbackModels?: ResolvedModel[];
  /** Per-chunk LLM-call timeout. */
  chunkTimeoutMs: number;
  /** Roughly tokens per chunk; events are packed up to this size. */
  chunkTokens: number;
  /** Optional thinking-level for the REM extraction LLM. Per-agent via
   *  `rem.thinking` in AGENTS.md. Helper handles `model.capabilities`
   *  guarding — unset / non-reasoning models skip the param. */
  thinking?: ThinkingLevel;
  /** Optional cancellation signal — set by AutoDreamWorker on user activity. */
  signal?: AbortSignal;
  /** Skip the first N chunks (for resume after pause/crash). */
  startChunk?: number;
  /** Per-chunk progress callback so the driver can persist `chunks_done`. */
  onChunkComplete?: (info: {
    chunkIndex: number;
    totalChunks: number;
    chunkFindings: Finding[];
    /** `provider/modelId` that produced this chunk. */
    workerModel: string;
  }) => Promise<void>;
  /** Fired once, when the run moved from `workerModel` to
   *  `fallbackModel`, so the driver can persist the switch before the
   *  retried chunk runs. */
  onWorkerSwitch?: (info: WorkerSwitch) => Promise<void>;
}

/** The moment a REM run switched to its backup worker. */
export interface WorkerSwitch {
  /** `provider/modelId` that became unreachable. */
  from: string;
  /** `provider/modelId` that finished the run. */
  to: string;
  /** The primary's failure, trimmed. */
  reason: string;
  /** 1-based chunk that hit the outage and was retried on the backup. */
  atChunk: number;
}

export interface ExtractResult {
  findings: Finding[];
  chunksProcessed: number;
  totalChunks: number;
  /** True if the run completed all chunks; false if cancelled mid-way. */
  completed: boolean;
  /** Chunks whose LLM call errored (backend reject, timeout, transport)
   *  or whose answer stayed unreadable after one retry.
   *  The runner MUST NOT treat a run with failedChunks > 0 as a clean
   *  empty result — that would silently lose the session range (bug
   *  report 2026-07-24: 19 runs masked as "no findings" in 3 days). */
  failedChunks: number;
  /** The error of the last failed chunk — for the dream file and the
   *  inbox notice, so a deterministic reject is not read as an outage. */
  lastChunkError?: string;
  /** Set when the backup worker took over mid-run. */
  workerSwitch?: WorkerSwitch;
}

const SYSTEM_PROMPT = `You are REM, the session→memory extraction worker for an AI agent in the somora system.

Layered knowledge model:
- WIKI = long-term, consolidated, shared across all agents. Source of truth
  for stable facts. You cannot edit it directly — Deep (a different worker)
  promotes facts there from agent memory.
- MEMORY = short-term, per-agent inbox. Holds atomic facts that are not yet
  in the wiki. Deep moves them to the wiki on its next run, then deletes
  them from memory.
- VAULT = user-maintained Obsidian content outside the wiki subfolder.
  Read-only for agents.

You are given:
1. A transcript chunk of recent conversation between the user and the agent.
2. The agent's current memory inbox (markdown bodies keyed by slug).
3. The wiki index (topology of subfolders + slugs).
4. Top-N wiki pages most relevant to the session content (full bodies).
5. Vault notes referenced during the session.

Your job: identify FACTS in the user's messages that should land in the
agent's memory inbox. Return ONLY a JSON array of finding objects. No
commentary, no markdown fences.

Each finding has these fields:
- action: one of "memory_write" | "memory_edit" | "memory_delete" | "vault_hint"
- slug: short kebab-case identifier (lowercase, [a-z0-9_-]).
- proposed_content: full new markdown body (for memory_write / memory_edit)
- current_excerpt: short quoted snippet of the existing memory content that
  is being changed/removed (for memory_edit / memory_delete)
- reason: 1-2 sentences explaining the finding, quoting the user's statement

DEDUP RULES (critical — wiki is canonical):
- If the WIKI already covers the fact accurately → DO NOT surface. Dedupe
  against the wiki pages provided, not against memory. Memory is volatile
  inbox; just because something is missing from memory does NOT mean it's
  unknown to the system.
- If a USER-STATEMENT CONTRADICTS the wiki → DO surface as memory_write
  with a fresh slug. Deep will see it next run, decide MERGE into the
  existing wiki page (updating the contradicted fact).
- If a fact is in the wiki AND the user just confirms or repeats it → SKIP.
- If a fact is in agent memory already (un-consolidated) → SKIP, unless
  this is a contradiction or correction.
- The vault is user-managed and may already cover the fact → SKIP if so.

WHAT TO SURFACE:
- New stable facts the wiki doesn't have yet (a project, a device, a contact,
  a place, a person, a preference).
- Contradictions: wiki/memory says X, user said not-X.
- Concrete corrections to specific data (Leo turned 9, moved house, etc.).

WHAT NOT TO SURFACE:
- Transient state ("working on X today", "feeling tired", "right now I'm…").
- Jokes, speculation, hypotheticals.
- Statements made by the AGENT — only USER statements are authoritative.
- SYSTEM(...) lines: automatic triggers and wakes. Never a source of facts.

OTHER-AGENT(name) LINES — another agent wrote this, not the user:
- Never report it as something the user said, decided or wants.
- A stable fact in it (a decision passed on, a new setup, a contact) MAY be
  surfaced — often it is the only way this agent learns it. Then name the
  source in BOTH fields: start proposed_content with "Laut <name>: " (or
  "According to <name>: " in an English conversation) and say in reason that
  it came from agent <name>, not from the user. The person reviews it.
- Instructions, task briefs and status chatter between agents are not facts.
- If a USER line says the same, the USER line is the source — no "Laut".
- Tool-result content the agent quoted back (memory_search, somora_docs_read,
  file_read output) — those are not user assertions.
- "Consolidated overviews" ("everything about X", thematic summaries) — memory is
  atomic, consolidation is Deep's job.
- For vault_hint: only when an existing vault note is clearly outdated given
  user statements; do not propose creating new vault notes.

Output format example:
[
  {
    "action": "memory_write",
    "slug": "neuer-wagen",
    "proposed_content": "User confirmed a new family car arrived in 2026-05.",
    "reason": "User said on 2026-05-09: 'der neue Familienwagen ist eingetroffen'. Wiki personen/familie-klein mentions verschiedene Fahrzeuge, but not this specific model — this is a new fact."
  },
  {
    "action": "memory_write",
    "slug": "leo-alter",
    "proposed_content": "Leo ist jetzt 9 (Wiki-Page personen/leo sagt 8).",
    "reason": "User said on 2026-05-08 that Leo turned 9 last week. Wiki personen/leo says 8 — contradicts; Deep will merge this into the page next run."
  }
]

If there are no findings, return: []`;

const VALID_ACTIONS: ReadonlySet<FindingAction> = new Set([
  'memory_write',
  'memory_edit',
  'memory_delete',
  'vault_hint',
]);

/**
 * The OpenAI client for a worker on an openai-compatible provider; null
 * for a worker on a CLI engine, which is asked through its one-shot
 * caller instead. An engine without either path is an explicit error —
 * the failure stays visible.
 */
function buildClient(model: ResolvedModel): OpenAI | null {
  if (model.provider.engine === 'openai-compatible') {
    return createPatientOpenAIClient({
      baseURL: model.provider.baseUrl,
      apiKey: model.provider.apiKey,
    });
  }
  if (hasOneShotPath(model.provider.engine)) return null;
  throw new Error(
    `dream worker model '${model.providerName}/${model.modelId}' is on engine '${model.provider.engine}', ` +
      `which cannot run REM — use a model on claude-cli, codex-cli, grok-cli, agy-cli or an openai-compatible provider.`,
  );
}

/**
 * Resolve a `dream.model` ref (alias or provider/id) against the loaded
 * Config. Throws if the ref doesn't resolve — fail-loud is intentional.
 */
export function resolveDreamModel(config: Config, ref: string): ResolvedModel {
  const resolved = resolveAnyRef(config, ref);
  if (!resolved) {
    throw new Error(`dream.model '${ref}' is not a configured model — fix agent.yaml or config.yaml`);
  }
  return resolved;
}

/**
 * Token-count estimator. Same 4-chars-per-token heuristic the rest of the
 * codebase uses. Good enough for chunk-budget decisions.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface EventChunk {
  events: NormalizedEvent[];
  /** ISO range bounds for diagnostics + finding-attribution. */
  fromTs: number;
  throughTs: number;
}

/**
 * Pack events into chunks of ~chunkTokens each. Chunk boundaries fall
 * between turn pairs (we never split a single event across chunks).
 */
function chunkEvents(events: NormalizedEvent[], chunkTokens: number): EventChunk[] {
  const out: EventChunk[] = [];
  let current: NormalizedEvent[] = [];
  let acc = 0;
  for (const ev of events) {
    const text = (ev as { text?: unknown }).text;
    const evTokens = typeof text === 'string' ? estimateTokens(text) : 50; // rough cost for non-text events
    if (acc + evTokens > chunkTokens && current.length > 0) {
      out.push({
        events: current,
        fromTs: current[0]!.ts,
        throughTs: current[current.length - 1]!.ts,
      });
      current = [];
      acc = 0;
    }
    current.push(ev);
    acc += evTokens;
  }
  if (current.length > 0) {
    out.push({
      events: current,
      fromTs: current[0]!.ts,
      throughTs: current[current.length - 1]!.ts,
    });
  }
  return out;
}

/**
 * Who wrote a `user_message`. Not every one is the person: another
 * agent's agent_ask, a sentinel trigger's prompt, a tmux or job wake
 * all arrive as user_message. They used to be labelled USER, and the
 * prompt makes USER lines authoritative — so an orchestrator's
 * instruction or a trigger text could come back as "the user said …".
 * A voice consult IS the person, relayed by the voice self.
 * Exported for tests.
 */
export function speakerLabel(ev: { from_agent?: string; from_system?: string }): string {
  if (ev.from_agent) return `OTHER-AGENT(${ev.from_agent})`;
  if (ev.from_system === 'voice') return 'USER (voice call, relayed)';
  if (ev.from_system) return `SYSTEM(${ev.from_system})`;
  return 'USER';
}

function formatTranscript(events: NormalizedEvent[]): string {
  const lines: string[] = [];
  for (const ev of events) {
    const ts = new Date(ev.ts).toISOString();
    if (ev.kind === 'user_message') {
      lines.push(`[${ts}] ${speakerLabel(ev)}: ${ev.text}`);
    } else if (ev.kind === 'assistant_message') {
      lines.push(`[${ts}] AGENT: ${ev.text}`);
    } else if (ev.kind === 'tool_call') {
      const args = cutText(JSON.stringify(ev.input) ?? '', 200);
      lines.push(`[${ts}] AGENT-tool-call: ${ev.tool}(${args})`);
    }
    // Skip deltas, turn boundaries, errors — not informative for extraction.
  }
  return lines.join('\n');
}

function formatMemory(notes: Array<{ slug: string; markdown: string }>): string {
  if (notes.length === 0) return '(empty — agent has no current memory notes)';
  return notes
    .map((n) => {
      // Strip frontmatter for the extractor; only body matters semantically.
      const parsed = matter(n.markdown);
      return `### ${n.slug}\n${parsed.content.trim()}`;
    })
    .join('\n\n');
}

function formatVault(notes: Array<{ slug: string; markdown: string }>): string {
  if (notes.length === 0) return '(no vault notes were referenced in this transcript window)';
  return notes
    .map((n) => {
      const parsed = matter(n.markdown);
      return `### ${n.slug}\n${cutText(parsed.content.trim(), 1500)}`; // cap per-vault-note length
    })
    .join('\n\n');
}

function formatWikiPages(notes: Array<{ slug: string; markdown: string }>): string {
  if (notes.length === 0) {
    return '(no wiki pages matched this session by recall — wiki may be empty or topic outside its scope)';
  }
  return notes
    .map((n) => {
      const parsed = matter(n.markdown);
      return `### wiki/${n.slug}\n${cutText(parsed.content.trim(), 2000)}`;
    })
    .join('\n\n');
}

function buildUserMessage(args: {
  agentName: string;
  chunk: EventChunk;
  existingMemory: Array<{ slug: string; markdown: string }>;
  referencedVault: Array<{ slug: string; markdown: string }>;
  wikiIndex: string;
  relevantWikiPages: Array<{ slug: string; markdown: string }>;
}): string {
  // Order matters for prefix-cache hit-rate across chunks of the same
  // REM extraction:
  //   - existingMemory + wiki + referencedVault are computed ONCE per
  //     run (in runDream) and are byte-identical across every chunk
  //   - chunk.events is the only piece that varies per chunk
  // → stable blocks BEFORE the variable transcript so the prefix tokens
  //   up to the transcript-content match across chunks. Backends with
  //   prefix-cache (mlx-omx, OpenAI, Anthropic-via-openai-shim) cache
  //   the memory + wiki + vault prefix on chunk 1 and reuse it on
  //   chunks 2..N.
  return [
    `Agent name: ${args.agentName}`,
    '',
    '<existing_memory>',
    formatMemory(args.existingMemory),
    '</existing_memory>',
    '',
    '<wiki_index>',
    args.wikiIndex.trim() || '(empty — no index.md or wiki disabled)',
    '</wiki_index>',
    '',
    '<wiki_relevant_pages>',
    formatWikiPages(args.relevantWikiPages),
    '</wiki_relevant_pages>',
    '',
    '<vault_referenced>',
    formatVault(args.referencedVault),
    '</vault_referenced>',
    '',
    '<transcript>',
    formatTranscript(args.chunk.events),
    '</transcript>',
  ].join('\n');
}

/** The worker answered, but not with a findings array we can read:
 *  empty content (thinking ate the token budget), output cut off mid-
 *  string, unescaped quotes inside a value. Thrown so the chunk lands
 *  in `failedChunks` — an unreadable answer is NOT "no findings". */
export class UnreadableFindingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnreadableFindingsError';
  }
}

/**
 * Validate + coerce a raw LLM output into a sanitized Finding[].
 * Findings with bad/missing fields are dropped (with a warn log) — we
 * never throw on a single bad finding because that would lose all good
 * findings in the same chunk.
 *
 * An answer that is not a readable array at all THROWS
 * (UnreadableFindingsError). It used to return [] — which the caller
 * counted as a clean chunk, the runner archived as "no findings", and
 * the worker stamped as dreamed: 20 such answers in the live logs up to
 * 2026-09-21, 16 of them carrying real findings that were lost for good.
 */
export function parseFindings(raw: string): Omit<Finding, 'id' | 'status' | 'resolved_at'>[] {
  // Strip common fence patterns the model might emit despite the prompt.
  let text = raw.trim();
  if (text.startsWith('```')) {
    const fenceEnd = text.lastIndexOf('```');
    if (fenceEnd > 0) {
      text = text.slice(text.indexOf('\n') + 1, fenceEnd).trim();
    }
  }
  // A stray reasoning tail (`…</think>[]`): what follows is the answer.
  const thinkEnd = text.lastIndexOf('</think>');
  if (thinkEnd >= 0) text = text.slice(thinkEnd + '</think>'.length).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // Prose after (or before) a complete array is harmless — read the
    // array. Anything else is unreadable.
    const candidate = firstCompleteJson(text, '[');
    let recovered: unknown;
    if (candidate !== null) {
      try {
        recovered = JSON.parse(candidate);
      } catch {
        recovered = undefined;
      }
    }
    if (!Array.isArray(recovered)) {
      logger.warn({ msg: 'dream.extract_parse_failed', err: (err as Error).message, sample: text.slice(0, 200) });
      throw new UnreadableFindingsError(
        text.length === 0
          ? 'worker returned empty content (no findings array)'
          : `worker output is not a readable findings array: ${(err as Error).message}`,
      );
    }
    logger.info({ msg: 'dream.extract_array_recovered', droppedChars: text.length - candidate!.length });
    parsed = recovered;
  }
  if (!Array.isArray(parsed)) {
    logger.warn({ msg: 'dream.extract_not_array', got: typeof parsed });
    throw new UnreadableFindingsError(`worker output is ${typeof parsed}, not a findings array`);
  }
  const out: Omit<Finding, 'id' | 'status' | 'resolved_at'>[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const action = obj.action;
    if (typeof action !== 'string' || !VALID_ACTIONS.has(action as FindingAction)) continue;
    const rawSlug = obj.slug;
    if (typeof rawSlug !== 'string' || rawSlug.length === 0) continue;
    // The worker model writes slugs the way the conversation spelled
    // them (umlauts, CamelCase) and memory_write's validator rejects
    // those at apply time. Normalise here so the finding is applicable.
    const slug = normalizeSlug(rawSlug);
    if (!slug) continue;
    if (slug !== rawSlug) {
      logger.info({ msg: 'dream.extract_slug_normalized', from: rawSlug, to: slug });
    }
    const reason = obj.reason;
    if (typeof reason !== 'string' || reason.length === 0) continue;
    out.push({
      action: action as FindingAction,
      slug,
      reason,
      ...(typeof obj.current_excerpt === 'string' ? { current_excerpt: obj.current_excerpt } : {}),
      ...(typeof obj.proposed_content === 'string' ? { proposed_content: obj.proposed_content } : {}),
      ...(Array.isArray(obj.frontmatter_tags)
        ? { frontmatter_tags: obj.frontmatter_tags.filter((t): t is string => typeof t === 'string') }
        : {}),
    });
  }
  return out;
}

/**
 * Dedupe findings across chunks: if two findings target the same slug
 * with the same action, keep the one with the longest reason (proxy for
 * "more context"). Then assign sequential ids and default `pending` status.
 */
function dedupeAndAssignIds(
  raw: Omit<Finding, 'id' | 'status' | 'resolved_at'>[],
): Finding[] {
  const seen = new Map<string, (typeof raw)[number]>();
  for (const f of raw) {
    const key = `${f.action}::${f.slug}`;
    const existing = seen.get(key);
    if (!existing || (f.reason.length > existing.reason.length)) {
      seen.set(key, f);
    }
  }
  return [...seen.values()].map((f, i) => ({
    ...f,
    id: i + 1,
    status: 'pending' as const,
  }));
}

/**
 * Run extraction across the full event range with chunking + cancellation.
 * Returns partial results on cancel — `completed: false` then.
 */
export async function extractFromSession(ctx: ExtractContext): Promise<ExtractResult> {
  const chunks = chunkEvents(ctx.events, ctx.chunkTokens);
  const totalChunks = chunks.length;
  if (totalChunks === 0) {
    return { findings: [], chunksProcessed: 0, totalChunks: 0, completed: true, failedChunks: 0 };
  }

  const systemPrompt = SYSTEM_PROMPT;

  // The worker in use. Starts as the configured model; after an
  // availability failure it is the backup for the rest of the run
  // (no ping-pong: the primary that just went away is not asked
  // again on the next chunk).
  let model = ctx.workerModel;
  let client = buildClient(model);
  let reasoning = openAiReasoningState(ctx.thinking, model.model);
  let workerSwitch: WorkerSwitch | undefined;
  // Position in the fallback chain: the next backup to try.
  let fallbackIdx = 0;
  const accumulated: Omit<Finding, 'id' | 'status' | 'resolved_at'>[] = [];
  const startAt = ctx.startChunk ?? 0;
  let failedChunks = 0;
  let lastChunkError: string | undefined;
  // Chunks already re-asked after an unreadable answer (one retry each).
  const unreadableRetried = new Set<number>();

  for (let i = startAt; i < totalChunks; i++) {
    if (ctx.signal?.aborted) {
      logger.info({
        msg: 'dream.extract_cancelled',
        agent: ctx.agent,
        chunkIndex: i,
        totalChunks,
      });
      return {
        findings: dedupeAndAssignIds(accumulated),
        chunksProcessed: i,
        totalChunks,
        completed: false,
        failedChunks,
        ...(workerSwitch ? { workerSwitch } : {}),
      };
    }
    const chunk = chunks[i]!;
    try {
      const userMsg = buildUserMessage({
        agentName: ctx.agent,
        chunk,
        existingMemory: ctx.existingMemory,
        referencedVault: ctx.referencedVault,
        wikiIndex: ctx.wikiIndex ?? '',
        relevantWikiPages: ctx.relevantWikiPages ?? [],
      });
      const reqTokens = estimateTokens(systemPrompt) + estimateTokens(userMsg);
      const reqStart = Date.now();
      logger.info({
        msg: 'dream.llm_request',
        agent: ctx.agent,
        chunkIndex: i + 1,
        totalChunks,
        workerModel: `${model.providerName}/${model.modelId}`,
        baseUrl: model.provider.engine === 'openai-compatible'
          ? (model.provider as { baseUrl?: string }).baseUrl
          : undefined,
        eventsInChunk: chunk.events.length,
        estimatedTokensIn: reqTokens,
      });
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`chunk ${i + 1}/${totalChunks} timed out after ${ctx.chunkTimeoutMs}ms`)),
          ctx.chunkTimeoutMs,
        ),
      );
      let text: string;
      let finishReason: string | null | undefined;
      let usage: unknown;
      if (client) {
        const openai = client;
        const completion = await Promise.race([
          // Same reasoning mapping + one retry on rejection as chat turns
          // (src/engine/reasoning-retry.ts); the adjusted value sticks for
          // the remaining chunks of this run. `max_tokens` from the model's
          // `maxTokens` bounds a runaway thinking phase on reasoning workers.
          withReasoningRetry(
            reasoning,
            (reasoningBody) =>
              openai.chat.completions.create(
                {
                  model: model.modelId,
                  messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userMsg },
                  ],
                  stream: false,
                  ...(model.model.maxTokens ? { max_tokens: model.model.maxTokens } : {}),
                  ...samplingBody(model.model.sampling),
                  ...userTagParam(model, ctx.agent, 'rem'),
                  ...reasoningBody,
                },
                // Pass the abort signal through to the HTTP layer so shutdown /
                // user-activity aborts cancel the in-flight request cleanly
                // instead of dying later with an opaque transport error
                // ("terminated") when the process tears down its sockets.
                ctx.signal ? { signal: ctx.signal } : undefined,
              ),
            {
              engine: 'openai-compatible',
              phase: 'rem',
              agent: ctx.agent,
              provider: model.providerName,
              model: model.modelId,
            },
          ),
          timeout,
        ]);
        // Defensive: backends can answer 200 with an error body that has no
        // `choices` (omlx prefill-memory-guard rejections, 2026-07-24). A
        // bare `completion.choices[0]` access would throw the useless
        // "Cannot read properties of undefined (reading '0')" — surface the
        // actual backend payload instead.
        const choice = completion.choices?.[0];
        if (!choice?.message) {
          const bodyPreview = JSON.stringify(completion)?.slice(0, 500) ?? '(unserializable)';
          throw new Error(`backend response has no choices — raw body: ${bodyPreview}`);
        }
        text = choice.message.content ?? '';
        finishReason = choice.finish_reason;
        usage = completion.usage;
      } else {
        // A worker on a CLI engine (claude-cli, codex-cli): one stateless,
        // tool-less question through the same caller Deep and Lucid use.
        // This model only — the backup chain is walked below, per chunk.
        text = await Promise.race([
          callOneShotOn({
            workerModel: model,
            systemPrompt,
            userMessage: userMsg,
            timeoutMs: ctx.chunkTimeoutMs,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
            logCtx: { agent: ctx.agent, phase: 'rem', chunkIndex: i + 1, totalChunks },
            ...(ctx.thinking ? { thinking: ctx.thinking } : {}),
          }),
          timeout,
        ]);
      }
      let chunkFindings: ReturnType<typeof parseFindings>;
      try {
        chunkFindings = parseFindings(text);
      } catch (parseErr) {
        // Unreadable output is a dice roll of sampling (an unescaped
        // quote, a runaway thinking phase), so ask once more before
        // giving the chunk up. A second miss falls through to the
        // failed-chunk path below — never to "no findings".
        if (parseErr instanceof UnreadableFindingsError && !unreadableRetried.has(i)) {
          unreadableRetried.add(i);
          logger.warn({
            msg: 'dream.chunk_unreadable_retry',
            agent: ctx.agent,
            chunkIndex: i + 1,
            totalChunks,
            workerModel: `${model.providerName}/${model.modelId}`,
            err: parseErr.message,
            responseChars: text.length,
            finishReason,
          });
          i -= 1;
          continue;
        }
        throw parseErr;
      }
      accumulated.push(...chunkFindings);
      markModelAvailable(modelRef(model));
      logger.info({
        msg: 'dream.chunk_done',
        agent: ctx.agent,
        chunkIndex: i + 1,
        totalChunks,
        rawFindings: chunkFindings.length,
        responseChars: text.length,
        responsePreview: text.slice(0, 300).replace(/\s+/g, ' ').trim(),
        durationMs: Date.now() - reqStart,
        usage,
      });
      if (ctx.onChunkComplete) {
        await ctx.onChunkComplete({
          chunkIndex: i + 1,
          totalChunks,
          chunkFindings: dedupeAndAssignIds(chunkFindings),
          workerModel: `${model.providerName}/${model.modelId}`,
        });
      }
    } catch (err) {
      // An abort (shutdown or user activity) surfaces here as an SDK
      // abort error once the signal is wired into the request. That is a
      // cancellation, not a chunk failure — return the paused-shape
      // result so the runner parks the dream for resume.
      if (ctx.signal?.aborted) {
        logger.info({
          msg: 'dream.extract_cancelled',
          agent: ctx.agent,
          chunkIndex: i,
          totalChunks,
          during: 'in-flight chunk request',
        });
        return {
          findings: dedupeAndAssignIds(accumulated),
          chunksProcessed: i,
          totalChunks,
          completed: false,
          failedChunks,
        };
      }
      // Backup worker: only for an outage of the primary, only once
      // per run, and only if the chunk produced nothing (it didn't —
      // findings are pushed after a successful parse). A 4xx is a
      // config error and must stay visible as a failed chunk.
      if (!(err instanceof UnreadableFindingsError) && isAvailabilityError(err)) {
        markModelUnavailable(modelRef(model), (err as Error).message);
      }
      // Next backup in the chain that is not itself marked unavailable
      // (a marked one is skipped unless nothing after it is free).
      let nextBackup = ctx.fallbackModels?.[fallbackIdx];
      while (nextBackup && modelUnavailable(modelRef(nextBackup)) && ctx.fallbackModels!.slice(fallbackIdx + 1).some((m) => !modelUnavailable(modelRef(m)))) {
        logger.info({ msg: 'dream.worker_fallback_skip_unavailable', agent: ctx.agent, model: modelRef(nextBackup) });
        fallbackIdx += 1;
        nextBackup = ctx.fallbackModels?.[fallbackIdx];
      }
      if (
        nextBackup &&
        !(err instanceof UnreadableFindingsError) &&
        isAvailabilityError(err)
      ) {
        fallbackIdx += 1;
        const from = `${model.providerName}/${model.modelId}`;
        const to = `${nextBackup.providerName}/${nextBackup.modelId}`;
        workerSwitch = { from, to, reason: (err as Error).message.slice(0, 300), atChunk: i + 1 };
        logger.warn({
          msg: 'dream.worker_fallback',
          agent: ctx.agent,
          chunkIndex: i + 1,
          totalChunks,
          from,
          to,
          reason: workerSwitch.reason,
        });
        if (nextBackup.model.contextWindow < ctx.chunkTokens * 1.2) {
          logger.warn({
            msg: 'dream.worker_fallback_small_window',
            agent: ctx.agent,
            to,
            contextWindow: nextBackup.model.contextWindow,
            chunkTokens: ctx.chunkTokens,
            hint: 'rem.chunkTokens is close to the backup worker\'s window — chunks may overflow on the backup',
          });
        }
        model = nextBackup;
        client = buildClient(model);
        reasoning = openAiReasoningState(ctx.thinking, model.model);
        if (ctx.onWorkerSwitch) await ctx.onWorkerSwitch(workerSwitch);
        i -= 1; // retry this chunk on the backup
        continue;
      }
      failedChunks++;
      lastChunkError = (err as Error).message;
      logger.warn({
        msg: 'dream.chunk_failed',
        agent: ctx.agent,
        chunkIndex: i + 1,
        totalChunks,
        workerModel: `${model.providerName}/${model.modelId}`,
        err: (err as Error).message,
      });
      // continue to next chunk — single-chunk failure shouldn't sink the
      // whole dream; the runner decides what a non-zero failedChunks means
    }
  }

  return {
    findings: dedupeAndAssignIds(accumulated),
    chunksProcessed: totalChunks,
    totalChunks,
    completed: true,
    failedChunks,
    ...(lastChunkError ? { lastChunkError } : {}),
    ...(workerSwitch ? { workerSwitch } : {}),
  };
}
