// Run a compaction: pick the range to summarize, pick a worker model
// whose context window can fit it, dispatch through the matching
// engine adapter, return a Compaction object. The caller is
// responsible for appending it to `meta.compactions[]`.
//
// Architecture (DECISION #21a):
//   - Trigger and worker model are separate concerns. Trigger is
//     based on the CURRENT turn's model window (so Opus' big window
//     is fully utilized). Worker is the smallest configured model
//     whose window can fit the to-be-summarized history.
//   - Worker is engine-agnostic — claude-cli, codex-cli, or
//     openai-compatible models are all valid candidates. Each engine
//     has its own summarizeVia* dispatcher below.
//   - If no model fits: hard-fail with a clear message. Map-Reduce
//     for histories larger than any single model is Phase 3.

import { existsSync, mkdirSync } from 'node:fs';
import { isAvailabilityError } from '../engine/availability.ts';
import { markModelAvailable, markModelUnavailable, modelRef, modelUnavailable } from '../engine/model-availability.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  query,
  type CanUseTool,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { createPatientOpenAIClient } from '../server/openai-client.ts';
import { userTagParam } from '../engine/user-tag.ts';
import type { ResolvedModel } from '../config/types.ts';
import type { ReplayPair } from '../engine/replay.ts';
import { CodexAppServerClient } from '../engine/codex-app-server-client.ts';
import { codexAppServerArgv, resolveCodexLaunch } from '../engine/codex-bin.ts';
import { codexChildEnv, somoraCodexHome, syncCodexAuth } from '../engine/codex-home.ts';
import { buildCodexThreadConfig } from '../engine/codex-thread-config.ts';
import { logger } from '../server/logger.ts';
import type { NormalizedEvent } from '../types/events.ts';
import { buildSummaryPrompt } from './template.ts';
import { pickLatest, type Compaction, type CompactionConfig } from './types.ts';
import { estimateTokens } from './policy.ts';
import { grokOneShot } from '../engine/grok-cli.ts';
import { agyOneShot } from '../engine/agy-cli.ts';

const HEADROOM_FACTOR = 1.3;

/** Total chars a turn's tool trail may take in the summary input. */
const TOOL_TRAIL_MAX_CHARS = 1500;

/** One tool call as a short token: the path, command or query it
 *  worked on — enough to recall what happened, never the full payload. */
export function describeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const k of ['path', 'command', 'pattern', 'query', 'slug', 'message', 'task', 'question', 'name', 'url']) {
    const v = o[k];
    if (typeof v === 'string' && v.length > 0) return v.length > 80 ? `${v.slice(0, 77)}…` : v;
  }
  return '';
}

export function renderToolTrail(trail: string[]): string {
  const joined = trail.join('; ');
  if (joined.length <= TOOL_TRAIL_MAX_CHARS) return joined;
  const head = trail.slice(0, 8).join('; ');
  const tail = trail.slice(-8).join('; ');
  return `${head}; … (${trail.length - 16} more) …; ${tail}`.slice(0, TOOL_TRAIL_MAX_CHARS + 60);
}

interface ExtractRangeResult {
  pairs: ReplayPair[];
  throughTs: number;
  priorSummary?: string;
}

/**
 * The history after the latest compaction cut into the same pairs
 * extractCompactionRange counts: each starts at a user message and runs
 * to the next one. A pair is complete once it has a reply, or when the
 * next user message follows without one (an unanswered pair). The last
 * user message without a reply is the turn in flight: `pending`, never
 * compacted. Used to size a builder's cushion by what each pair costs
 * when replayed.
 */
export function splitReplayPairs(
  history: NormalizedEvent[],
  compactions: Compaction[] | undefined,
): { pairs: NormalizedEvent[][]; pending: NormalizedEvent[] } {
  const sinceTs = pickLatest(compactions)?.throughTs ?? 0;
  const segments: Array<{ events: NormalizedEvent[]; answered: boolean }> = [];
  for (const ev of history) {
    if (ev.ts <= sinceTs) continue;
    if (ev.kind === 'user_message') segments.push({ events: [ev], answered: false });
    else if (segments.length > 0) {
      const cur = segments[segments.length - 1]!;
      cur.events.push(ev);
      if (ev.kind === 'assistant_message') cur.answered = true;
    }
  }
  const last = segments[segments.length - 1];
  const pending = last && !last.answered ? (segments.pop(), last.events) : [];
  return { pairs: segments.map((sg) => sg.events), pending };
}

/**
 * Determine which user/assistant pairs to compact:
 *   - skip pairs already covered by a previous compaction
 *   - keep the safetyCushionPairs newest pairs intact
 *   - everything in between is the compaction target
 */
export function extractCompactionRange(
  history: NormalizedEvent[],
  config: CompactionConfig,
  compactions: Compaction[] | undefined,
): ExtractRangeResult | null {
  const latestPrior = pickLatest(compactions);
  const sinceTs = latestPrior?.throughTs ?? 0;

  const pairs: { ts: number; user: string; assistant: string }[] = [];
  let pendingUser: { ts: number; text: string } | undefined;
  // What the turn DID, beside what it said: tool calls and whether they
  // succeeded, appended to the assistant side of the pair. A builder's
  // state lives almost entirely in this trail (which file was patched,
  // which test went red); without it the summary knew only the prose.
  let trail: string[] = [];
  const callNames = new Map<string, string>();
  const flushTrail = (assistant: string): string => {
    if (trail.length === 0) return assistant;
    const t = renderToolTrail(trail);
    trail = [];
    callNames.clear();
    return `${assistant}\n\n[tools used in this turn: ${t}]`;
  };
  for (const ev of history) {
    if (ev.ts <= sinceTs) continue;
    if (ev.kind === 'user_message') {
      if (pendingUser !== undefined) {
        // The previous user turn never got an assistant reply (e.g. the
        // turn ended in an error before any text was produced). Without
        // this flush the pending message would be overwritten here and
        // vanish from the compacted context entirely. Preserve it as an
        // unanswered pair so its content survives the summary.
        pairs.push({
          ts: pendingUser.ts,
          user: pendingUser.text,
          assistant: flushTrail('[no assistant reply — the turn ended without an answer]'),
        });
      }
      trail = [];
      callNames.clear();
      pendingUser = { ts: ev.ts, text: ev.text };
    } else if (ev.kind === 'tool_call' && pendingUser !== undefined) {
      callNames.set(ev.callId, ev.tool);
      trail.push(`${ev.tool}(${describeToolInput(ev.input)})`);
    } else if (ev.kind === 'tool_result' && pendingUser !== undefined) {
      const last = trail.length - 1;
      if (last >= 0 && callNames.has(ev.callId)) trail[last] = `${trail[last]} ${ev.error ? '→ ERROR ' + String(ev.error).slice(0, 80) : '→ ok'}`;
    } else if (ev.kind === 'assistant_message' && pendingUser !== undefined) {
      pairs.push({ ts: ev.ts, user: pendingUser.text, assistant: flushTrail(ev.text) });
      pendingUser = undefined;
    }
  }
  // A still-pending user at loop end is the newest (possibly in-flight)
  // turn: it stays in live history (ts > throughTs) and is deliberately
  // NOT flushed here, so it isn't double-counted into the compaction.

  const cushion = config.safetyCushionPairs;
  if (pairs.length <= cushion) {
    return null;
  }
  const compactPairs = pairs.slice(0, pairs.length - cushion);
  const lastPair = compactPairs[compactPairs.length - 1];
  if (!lastPair) return null;
  const throughTs = lastPair.ts;

  return {
    pairs: compactPairs.map((p) => ({ user: p.user, assistant: p.assistant })),
    throughTs,
    priorSummary: latestPrior?.summary,
  };
}

/** How many workers one compaction may ask before it gives up. Each
 *  attempt is a real request the user waits on, so the cascade is short. */
/** The model `compaction.modelOverride` names: by alias, by bare model
 *  id, or as `provider/modelId` — the three spellings a model ref has
 *  everywhere else in the config. */
export function findOverrideModel(models: ResolvedModel[], ref: string): ResolvedModel | undefined {
  return models.find((m) => m.model.alias === ref || m.modelId === ref || `${m.providerName}/${m.modelId}` === ref);
}

export const MAX_WORKER_ATTEMPTS = 3;

function matchesRef(m: ResolvedModel, ref: string): boolean {
  return m.model.alias === ref || m.modelId === ref || `${m.providerName}/${m.modelId}` === ref;
}

/**
 * The worker cascade: every model this compaction may try, in order.
 *
 * With `workers` configured the list IS the cascade — configured order,
 * nothing else appended, because a model the operator left out must
 * never summarize (their reasons: cost, a subscription they don't want
 * spent on summaries, a route that is slow). Entries are honored as
 * written, without a window check: an operator naming a model means it,
 * and the model itself is the better judge of what it can take.
 *
 * Without it, auto-pick as before: every candidate whose window fits the
 * summary prompt with headroom, smallest window first, so a summary does
 * not burn the biggest model in the house.
 */
/** Drop models marked unavailable (model-availability.ts) from a ranked
 *  list — unless that would leave nothing, then the list stays. */
export function dropUnavailable(ranked: ResolvedModel[]): ResolvedModel[] {
  const kept = ranked.filter((m) => modelUnavailable(modelRef(m)) === null);
  return kept.length > 0 ? kept : ranked;
}

export function rankCompactionModels(
  estimatedTokens: number,
  candidates: ResolvedModel[],
  opts: { override?: ResolvedModel; workers?: readonly string[]; sessionModel?: ResolvedModel } = {},
): ResolvedModel[] {
  const ordered: ResolvedModel[] = [];
  const push = (m: ResolvedModel | undefined): void => {
    if (m && !ordered.includes(m)) ordered.push(m);
  };
  push(opts.override);
  // compaction.preferSessionModel: the session's own model goes before
  // the workers when it can summarize and its window fits — with the
  // same headroom the auto-pick uses, an operator's `workers` entries
  // are trusted as written but the session model was not chosen for
  // summaries, so it is checked.
  if (opts.sessionModel) {
    const m = opts.sessionModel;
    const same = candidates.find((c) => c.providerName === m.providerName && c.modelId === m.modelId) ?? m;
    const required = Math.ceil(estimatedTokens * HEADROOM_FACTOR);
    if (SUMMARIZE_ENGINES.has(same.provider.engine) && same.model.contextWindow >= required) push(same);
  }
  if (opts.workers && opts.workers.length > 0) {
    for (const ref of opts.workers) push(candidates.find((c) => matchesRef(c, ref)));
    return ordered;
  }
  const required = Math.ceil(estimatedTokens * HEADROOM_FACTOR);
  for (const c of candidates
    .filter((c) => c.model.contextWindow >= required)
    .sort((a, b) => a.model.contextWindow - b.model.contextWindow)) {
    push(c);
  }
  return ordered;
}

// ──── per-engine summarize dispatchers ────

export interface SummarizeViaInput {
  systemPrompt: string;
  userPrompt: string;
  resolvedModel: ResolvedModel;
  /** Whose history is being compacted — for the `user` request tag. */
  agent?: string;
}

export interface SummarizeViaResult {
  text: string;
  tokensIn?: number;
  tokensOut?: number;
}

async function summarizeViaOpenAiCompatible(
  input: SummarizeViaInput,
): Promise<SummarizeViaResult> {
  const { systemPrompt, userPrompt, resolvedModel } = input;
  if (resolvedModel.provider.engine !== 'openai-compatible') {
    throw new Error(
      `summarizeViaOpenAiCompatible called with non-openai-compatible provider: ${resolvedModel.provider.engine}`,
    );
  }
  const client = createPatientOpenAIClient({
    baseURL: resolvedModel.provider.baseUrl,
    apiKey: resolvedModel.provider.apiKey,
  });
  const completion = await client.chat.completions.create({
    model: resolvedModel.modelId,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    stream: false,
    ...(resolvedModel.model.maxTokens ? { max_tokens: resolvedModel.model.maxTokens } : {}),
    ...userTagParam(resolvedModel, input.agent ?? 'somora', 'compaction'),
  });
  return {
    text: completion.choices[0]?.message?.content?.trim() ?? '',
    tokensIn: completion.usage?.prompt_tokens,
    tokensOut: completion.usage?.completion_tokens,
  };
}

const KNOWN_ACCOUNT_TOOLS_FOR_SUMMARY = [
  'mcp__claude_ai_Gmail__authenticate',
  'mcp__claude_ai_Gmail__complete_authentication',
  'mcp__claude_ai_Google_Calendar__authenticate',
  'mcp__claude_ai_Google_Calendar__complete_authentication',
  'mcp__claude_ai_Google_Drive__authenticate',
  'mcp__claude_ai_Google_Drive__complete_authentication',
];

const denyAllToolsForSummary: CanUseTool = async (toolName) => ({
  behavior: 'deny',
  message: `Tool '${toolName}' is not allowed during summary generation.`,
});

async function* summaryUserInputStream(text: string): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: text },
  };
}

function resolveClaudeBin(): string | undefined {
  if (process.env.SOMORA_CLAUDE_BIN) return process.env.SOMORA_CLAUDE_BIN;
  const localBin = join(homedir(), '.local', 'bin', 'claude');
  if (existsSync(localBin)) return localBin;
  return undefined;
}

async function summarizeViaClaudeCli(
  input: SummarizeViaInput,
): Promise<SummarizeViaResult> {
  const { systemPrompt, userPrompt, resolvedModel } = input;
  const claudeBin = resolveClaudeBin();

  let result = '';
  let inputTokens = 0;
  let cacheRead = 0;
  let cacheCreate = 0;
  let outputTokens = 0;

  const stream = query({
    prompt: summaryUserInputStream(userPrompt),
    options: {
      model: resolvedModel.modelId,
      systemPrompt,
      settingSources: [],
      tools: [],
      disallowedTools: KNOWN_ACCOUNT_TOOLS_FOR_SUMMARY,
      mcpServers: {},
      canUseTool: denyAllToolsForSummary,
      includePartialMessages: false,
      ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
    },
  });

  for await (const msg of stream) {
    if (msg.type !== 'result') continue;
    if (msg.subtype === 'success') {
      result = msg.result;
      const u = msg.usage as
        | {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          }
        | undefined;
      inputTokens = u?.input_tokens ?? 0;
      cacheRead = u?.cache_read_input_tokens ?? 0;
      cacheCreate = u?.cache_creation_input_tokens ?? 0;
      outputTokens = u?.output_tokens ?? 0;
    } else {
      throw new Error(
        `claude-cli summary failed: ${msg.subtype}: ${msg.errors?.join(', ') ?? 'unknown'}`,
      );
    }
  }

  return {
    text: result.trim(),
    tokensIn: inputTokens + cacheRead + cacheCreate,
    tokensOut: outputTokens,
  };
}

/**
 * codex-cli worker: an ephemeral Codex app-server thread without dynamic
 * tools — the same client the engine adapter uses (design
 * private/codex-app-server-design.md §3.10). No rollout is written
 * (`ephemeral: true`); the final agentMessage is the summary.
 */
async function summarizeViaCodexCli(
  input: SummarizeViaInput,
): Promise<SummarizeViaResult> {
  const { systemPrompt, userPrompt, resolvedModel } = input;
  const launch = resolveCodexLaunch();
  syncCodexAuth();
  const workspace = join(somoraCodexHome(), 'workspace');
  mkdirSync(workspace, { recursive: true });
  const segments = new Map<string, string>();
  const order: string[] = [];
  let tokensIn = 0;
  let tokensOut = 0;
  let usageSeen = false;
  let outcome: { status: string; error?: string } | undefined;
  const errors: string[] = [];
  let resolveDone: (() => void) | undefined;
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  const client = await CodexAppServerClient.start({
    command: launch.command,
    args: codexAppServerArgv(launch),
    env: codexChildEnv(),
    cwd: workspace,
    logCtx: { role: 'compaction-worker', model: resolvedModel.modelId },
    onServerRequest: async () => ({ contentItems: [], success: false }),
    onNotification: (method, rawParams) => {
      const p = (rawParams ?? {}) as Record<string, unknown>;
      if (method === 'item/agentMessage/delta' && typeof p.itemId === 'string' && typeof p.delta === 'string') {
        if (!segments.has(p.itemId)) order.push(p.itemId);
        segments.set(p.itemId, `${segments.get(p.itemId) ?? ''}${p.delta}`);
      } else if (method === 'item/completed') {
        const item = p.item as { id?: unknown; type?: unknown; text?: unknown } | undefined;
        if (item?.type === 'agentMessage' && typeof item.id === 'string' && typeof item.text === 'string') {
          if (!segments.has(item.id)) order.push(item.id);
          segments.set(item.id, item.text);
        }
      } else if (method === 'thread/tokenUsage/updated') {
        const last = (p.tokenUsage as { last?: Record<string, unknown> } | undefined)?.last;
        if (last) {
          tokensIn += typeof last.inputTokens === 'number' ? last.inputTokens : 0;
          tokensOut += typeof last.outputTokens === 'number' ? last.outputTokens : 0;
          usageSeen = true;
        }
      } else if (method === 'error') {
        errors.push(typeof p.message === 'string' ? p.message : JSON.stringify(p).slice(0, 300));
      } else if (method === 'turn/completed') {
        const turn = p.turn as { status?: unknown; error?: { message?: unknown } | null } | undefined;
        outcome = {
          status: typeof turn?.status === 'string' ? turn.status : 'unknown',
          ...(turn?.error && typeof turn.error.message === 'string' ? { error: turn.error.message } : {}),
        };
        resolveDone?.();
      }
    },
  });
  void client.exited().then(() => resolveDone?.());
  try {
    const started = (await client.request(
      'thread/start',
      {
        model: resolvedModel.modelId,
        cwd: workspace,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ephemeral: true,
        serviceName: 'somora',
        personality: 'none',
        config: buildCodexThreadConfig({
          shellEnvironmentPolicy: process.env.SOMORA_CODEX_SHELL_ENV_POLICY,
        }),
        developerInstructions: systemPrompt,
        dynamicTools: [],
      },
      { timeoutMs: 60_000 },
    )) as { thread?: { id?: string } };
    const threadId = started.thread?.id;
    if (!threadId) throw new Error('thread/start returned no thread id');
    await client.request(
      'turn/start',
      {
        threadId,
        input: [{ type: 'text', text: userPrompt, text_elements: [] }],
        summary: 'none',
      },
      { timeoutMs: 60_000 },
    );
    await Promise.race([done, new Promise<void>((r) => setTimeout(r, 15 * 60_000).unref())]);
  } finally {
    client.close();
  }
  const text = order
    .map((id) => (segments.get(id) ?? '').trim())
    .filter((t) => t.length > 0)
    .join('\n\n');
  if (outcome?.status !== 'completed' || !text) {
    const detail = outcome?.error ?? (errors.length ? errors.join('; ') : `status ${outcome?.status ?? 'none (timeout or exit)'}`);
    logger.error({
      msg: 'compaction.worker_fail',
      engine: 'codex-cli',
      model: resolvedModel.modelId,
      status: outcome?.status,
      promptChars: systemPrompt.length + userPrompt.length,
      streamErrors: errors,
      stderr: client.stderrTail.slice(-600),
      hadResult: Boolean(text),
    });
    throw new Error(`codex-cli summary failed (model ${resolvedModel.modelId}): ${detail}`);
  }
  return {
    text: text.trim(),
    ...(usageSeen ? { tokensIn, tokensOut } : {}),
  };
}

/** grok-cli: a fresh Grok session without tools (src/engine/grok-cli.ts). */
async function summarizeViaGrokCli(input: SummarizeViaInput): Promise<SummarizeViaResult> {
  const r = await grokOneShot({
    model: input.resolvedModel,
    systemPrompt: input.systemPrompt,
    userMessage: input.userPrompt,
    // Same ceiling as the codex worker: a long history takes a while.
    timeoutMs: 15 * 60_000,
    logCtx: { role: 'compaction-worker', ...(input.agent ? { agent: input.agent } : {}) },
  });
  return r;
}

/** agy-cli: a new agy conversation without tools (src/engine/agy-cli.ts). */
async function summarizeViaAgyCli(input: SummarizeViaInput): Promise<SummarizeViaResult> {
  return agyOneShot({
    model: input.resolvedModel,
    systemPrompt: input.systemPrompt,
    userMessage: input.userPrompt,
    timeoutMs: 15 * 60_000,
    logCtx: { role: 'compaction-worker', ...(input.agent ? { agent: input.agent } : {}) },
  });
}

/** Engines with a one-shot summarization path. */
export const SUMMARIZE_ENGINES: ReadonlySet<string> = new Set([
  'openai-compatible',
  'claude-cli',
  'codex-cli',
  'grok-cli',
  'agy-cli',
]);

export async function summarizeViaEngine(
  engineName: string,
  input: SummarizeViaInput,
): Promise<SummarizeViaResult> {
  switch (engineName) {
    case 'openai-compatible':
      return summarizeViaOpenAiCompatible(input);
    case 'claude-cli':
      return summarizeViaClaudeCli(input);
    case 'codex-cli':
      return summarizeViaCodexCli(input);
    case 'grok-cli':
      return summarizeViaGrokCli(input);
    case 'agy-cli':
      return summarizeViaAgyCli(input);
    default:
      throw new Error(
        `engine '${engineName}' has no one-shot summarization path yet — pick a compaction worker on another engine`,
      );
  }
}

// ──── orchestration ────

export interface RunCompactionInput {
  systemPrompt: string;
  history: NormalizedEvent[];
  /** Caller's current turn model — the worker MAY differ. */
  resolvedModel: ResolvedModel;
  /** All configured models (provider/model pairs) — used to pick a worker. */
  availableModels: ResolvedModel[];
  compactions: Compaction[] | undefined;
  config: CompactionConfig;
  /** Test seam: run the summary through this instead of the real engine
   *  dispatcher, so the cascade can be exercised without a provider. */
  summarize?: (worker: ResolvedModel) => Promise<SummarizeViaResult>;
  /** A compaction asked for by hand (`/compact [focus]`). */
  manual?: { focus?: string };
}

export async function runCompaction(
  input: RunCompactionInput,
): Promise<Compaction | null> {
  const { systemPrompt, history, resolvedModel, compactions, config } = input;
  const availableModels = input.availableModels.filter((m) =>
    SUMMARIZE_ENGINES.has(m.provider.engine),
  );
  if (availableModels.length < input.availableModels.length) {
    logger.debug({
      msg: 'compaction.worker_candidates_filtered',
      dropped: input.availableModels
        .filter((m) => !SUMMARIZE_ENGINES.has(m.provider.engine))
        .map((m) => `${m.providerName}/${m.modelId}`),
      reason: 'engine has no one-shot summarization path',
    });
  }
  const range = extractCompactionRange(history, config, compactions);
  if (!range) return null;

  const { system, user } = buildSummaryPrompt({
    systemPrompt,
    pairs: range.pairs,
    priorSummary: range.priorSummary,
    ...(input.manual?.focus ? { focus: input.manual.focus } : {}),
  });

  const tokensBefore = estimateTokens(system + user);

  // Worker model selection (DECISION #21a), now a cascade.
  //
  // `modelOverride` (typically the SOMORA_COMPACTION_MODEL env) is tried
  // first if it resolves. A typo warns loudly instead of silently
  // picking something else — silent typo-fall-through would be a
  // debugging nightmare.
  let override: ResolvedModel | undefined;
  if (config.modelOverride) {
    override = findOverrideModel(availableModels, config.modelOverride);
    if (!override) {
      logger.warn({
        msg: 'compaction.override_unresolved',
        requested: config.modelOverride,
        availableAliases: availableModels.flatMap((m) => (m.model.alias ? [m.model.alias] : [])),
        availableRefs: availableModels.map((m) => `${m.providerName}/${m.modelId}`),
        hint: 'SOMORA_COMPACTION_MODEL did not match any configured alias or provider/modelId; falling back to the rest of the cascade.',
      });
    }
  }
  if (config.workers) {
    const unresolved = config.workers.filter(
      (ref) => !availableModels.some((m) => matchesRef(m, ref)),
    );
    if (unresolved.length > 0) {
      logger.warn({
        msg: 'compaction.workers_unresolved',
        requested: unresolved,
        availableAliases: availableModels.flatMap((m) => (m.model.alias ? [m.model.alias] : [])),
        availableRefs: availableModels.map((m) => `${m.providerName}/${m.modelId}`),
        hint: 'compaction.workers entries that match no configured alias or provider/modelId are skipped.',
      });
    }
  }
  const ranked = rankCompactionModels(tokensBefore, availableModels, {
    override,
    workers: config.workers,
    ...(config.preferSessionModel ? { sessionModel: resolvedModel } : {}),
  });
  if (ranked.length === 0) {
    logger.warn({
      msg: 'compaction.no_model_fits',
      estimatedTokens: tokensBefore,
      requiredWindow: Math.ceil(tokensBefore * HEADROOM_FACTOR),
      configuredWorkers: config.workers,
      candidates: availableModels.map((m) => ({
        ref: `${m.providerName}/${m.modelId}`,
        contextWindow: m.model.contextWindow,
      })),
      hint: config.workers
        ? 'No compaction.workers entry resolved to a configured model.'
        : 'Configure a larger-window model or implement Map-Reduce (Phase 3).',
    });
    throw new Error(
      config.workers
        ? `no compaction.workers entry (${config.workers.join(', ')}) resolves to a configured model that can summarize`
        : `no configured model has a context window >= ${Math.ceil(
            tokensBefore * HEADROOM_FACTOR,
          )} tokens; cannot compact ${tokensBefore} estimated tokens. Add a bigger model or implement Map-Reduce.`,
    );
  }

  // The cascade. One worker refusing is not the compaction failing: on
  // 2026-09-10 the single chosen worker was rejected by its host's
  // memory guard, the compaction gave up, the prompt still did not fit,
  // and the whole turn fell through to another chat model. somora cannot
  // know which machine sits behind which route — so it does not guess,
  // it just asks the next one.
  const cascade = dropUnavailable(ranked).slice(0, MAX_WORKER_ATTEMPTS);
  const summarize = input.summarize ?? ((worker: ResolvedModel) =>
    summarizeViaEngine(worker.provider.engine, {
      systemPrompt: system,
      userPrompt: user,
      resolvedModel: worker,
    }));
  const failures: string[] = [];
  let worker: ResolvedModel | undefined;
  let summaryResult: SummarizeViaResult | undefined;
  for (const [i, candidate] of cascade.entries()) {
    logger.info({
      msg: 'compaction.worker_chosen',
      attempt: i + 1,
      attemptsAllowed: cascade.length,
      triggerEngine: resolvedModel.provider.engine,
      triggerModel: `${resolvedModel.providerName}/${resolvedModel.modelId}`,
      workerEngine: candidate.provider.engine,
      workerModel: `${candidate.providerName}/${candidate.modelId}`,
      workerContextWindow: candidate.model.contextWindow,
      estimatedTokens: tokensBefore,
      pairsCount: range.pairs.length,
    });
    try {
      summaryResult = await summarize(candidate);
      worker = candidate;
      markModelAvailable(modelRef(candidate));
      break;
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      if (isAvailabilityError(err)) markModelUnavailable(modelRef(candidate), message);
      failures.push(`${candidate.providerName}/${candidate.modelId}: ${message}`);
      logger.warn({
        msg: 'compaction.worker_failed',
        attempt: i + 1,
        attemptsAllowed: cascade.length,
        workerModel: `${candidate.providerName}/${candidate.modelId}`,
        err: message,
        next: cascade[i + 1]
          ? `${cascade[i + 1]!.providerName}/${cascade[i + 1]!.modelId}`
          : null,
      });
    }
  }
  if (!worker || !summaryResult) {
    logger.error({
      msg: 'compaction.all_workers_failed',
      attempts: failures.length,
      remainingCandidates: ranked.length - cascade.length,
      failures,
    });
    throw new Error(
      `all ${failures.length} compaction worker(s) refused the summary — ${failures.join(' | ')}`,
    );
  }
  if (!summaryResult.text) return null;

  return {
    ts: Date.now(),
    throughTs: range.throughTs,
    summary: summaryResult.text,
    byEngine: worker.provider.engine,
    byModel: `${worker.providerName}/${worker.modelId}`,
    ...(input.manual ? { trigger: 'manual' as const } : {}),
    tokensBefore,
    tokensAfter: summaryResult.tokensOut ?? estimateTokens(summaryResult.text),
  };
}
