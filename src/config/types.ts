// Server config schema. Lives at ~/.somora/config.yaml (override via SOMORA_HOME).
// Engines are the protocol adapters (claude-cli, openai-compatible).
// Providers are concrete instances of an engine with baseUrl/apiKey and a model list.
// Personas reference models as `<provider>/<modelId>`.

import { DEFAULT_ALWAYS_VISIBLE } from '../tools/catalog.ts';
import { z } from 'zod';

// Model capabilities. `text` is universal. `image` enables Vision (image
// content blocks). `pdf` enables PDF document content blocks (Anthropic
// natively, OpenAI via file-API; most local OMX models lack it). The
// runtime gates `file_read` on these — agent gets a clear error when
// it tries to read media a model can't process. `reasoning` enables
// per-engine "thinking" effort levels.
export const ModelCapabilitySchema = z.enum(['text', 'image', 'pdf', 'reasoning']);
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

// Cross-engine "thinking" knob. Values map per-engine in each adapter:
//   claude-cli         → SDK `effort: 'low'|'medium'|'high'` (or thinking: disabled)
//   codex-cli          → -c model_reasoning_effort=<level>
//   openai-compatible  → reasoning_effort: <level>
// 'off' disables thinking entirely; the level otherwise guides depth.
// Only applied when the model has the 'reasoning' capability — otherwise
// the setting is dormant (header surfaces this honestly).
export const ThinkingLevelSchema = z.enum(['off', 'low', 'medium', 'high']);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

/**
 * Per-model reasoning vocabulary for the `openai-compatible` engine.
 * Real models disagree on the words (OpenAI none…xhigh, Qwen only
 * xhigh|medium|low, DeepSeek low|high|max) and some reject unknown
 * values with HTTP 400 instead of ignoring them. This block maps
 * somora's neutral levels onto what the model actually accepts, and
 * says where the value goes in the request body. Unset = legacy
 * behaviour (`off` omits the param, the other levels go verbatim as
 * `reasoning_effort`). See docs/thinking.md → Per-model vocabulary.
 */
export const ModelReasoningSchema = z.object({
  /** The thinking level this model runs with when neither the session
   *  (/thinking) nor the agent (`thinking:` in agent.yaml) sets one, in
   *  somora's words. Sent explicitly and shown as the model's default in
   *  every client. Unset = nothing is sent and the model decides — many
   *  reasoning models then think. Applies on every engine. */
  default: z.enum(['off', 'low', 'medium', 'high']).optional(),
  /** Body shape. `reasoning_effort` (top-level, default), `reasoning`
   *  (OpenRouter's nested `{ reasoning: { effort } }`), or
   *  `chat_template_kwargs` (vLLM templates that only read kwargs). */
  param: z.enum(['reasoning_effort', 'reasoning', 'chat_template_kwargs']).optional(),
  /** somora level → model value. A string is sent as-is; `null` omits
   *  the param for that level (model default). Missing levels keep the
   *  legacy mapping. */
  levels: z
    .object({
      off: z.string().min(1).nullable().optional(),
      low: z.string().min(1).nullable().optional(),
      medium: z.string().min(1).nullable().optional(),
      high: z.string().min(1).nullable().optional(),
    })
    .optional(),
});
export type ModelReasoningConfig = z.infer<typeof ModelReasoningSchema>;

/**
 * Sampling parameters for the `openai-compatible` engine. Set as a model
 * default here, as an agent default in agent.yaml (`sampling:`), or per
 * session via `/sampling` / `/temp`; later layers win per key. Every key
 * goes on the wire under its own name — a backend that rejects one
 * answers 400 and the engine retries once without sampling. See
 * docs/sampling.md.
 */
export const SamplingSchema = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    top_k: z.number().int().min(1).optional(),
    min_p: z.number().min(0).max(1).optional(),
    frequency_penalty: z.number().min(-2).max(2).optional(),
    presence_penalty: z.number().min(-2).max(2).optional(),
    repetition_penalty: z.number().positive().optional(),
    seed: z.number().int().optional(),
    stop: z.union([z.string().min(1), z.array(z.string().min(1)).max(4)]).optional(),
  })
  .strict();
export type SamplingConfig = z.infer<typeof SamplingSchema>;

export const ModelSchema = z.object({
  id: z.string().min(1),
  /**
   * Optional shorthand. Must be globally unique across the whole config.
   * Lets you write `model: opus` in a persona instead of
   * `model: anthropic/claude-opus-4-7`.
   */
  alias: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9_-]+$/, 'alias must match [A-Za-z0-9_-]+')
    .optional(),
  contextWindow: z.number().int().positive(),
  capabilities: z.array(ModelCapabilitySchema).default(['text']),
  /**
   * Output cap sent as `max_tokens` (openai-compatible only). Unset =
   * not sent, the backend decides (vLLM: the rest of the context). Worth
   * setting on reasoning models, where thinking and answer share one
   * budget and nothing else stops a runaway thinking phase. Not to be
   * confused with `memory.autoInject.maxTokens` (input-side cap on the
   * injected memory block).
   */
  maxTokens: z.number().int().positive().optional(),
  /** Reasoning default for every engine. `levels` (the vocabulary) is
   *  read by openai-compatible, codex-cli and grok-cli; `param` (the wire
   *  shape) by openai-compatible only (engine/thinking-params.ts). */
  reasoning: ModelReasoningSchema.optional(),
  /** Vendor-recommended sampling defaults for this model (openai-compatible
   *  only). agent.yaml `sampling:` and the session override win per key. */
  sampling: SamplingSchema.optional(),
  /**
   * Only read by the `openai-compatible` engine. When unset (the common
   * case), that engine sends `parallel_tool_calls: false` so the model
   * emits ONE tool call per round — smaller/local models (deepseek, kimi)
   * otherwise fan out into large parallel batches and lose track of what
   * they've already run, which fuels runaway loops. Set `true` on a model
   * you trust to parallelise (a strong local model doing independent
   * reads) to restore the provider's default parallel behaviour. No effect
   * on claude-cli / codex-cli. See docs/setup.md → Local OpenAI-compatible.
   */
  parallelToolCalls: z.boolean().optional(),
  /**
   * What a builder (agent.yaml `kind: builder`) gets on this model
   * instead; chat agents keep the values above. `maxTokens` replaces the
   * output cap, `thinking` the default thinking level (`reasoning.default`).
   * A build writes whole files and thinks before each, so it wants a
   * larger cap and more thinking than a chat answer (measured 2026-11-10,
   * private/builder-research/2026-11-09_dsh-vs-somora).
   */
  builder: z
    .object({
      maxTokens: z.number().int().positive().optional(),
      thinking: z.enum(['off', 'low', 'medium', 'high']).optional(),
    })
    .strict()
    .optional(),
});
export type Model = z.infer<typeof ModelSchema>;

export const ClaudeCliProviderSchema = z.object({
  engine: z.literal('claude-cli'),
  models: z.array(ModelSchema).min(1),
});

// codex-cli: auth handled by the binary itself via `codex login`
// (ChatGPT subscription preferred) or OPENAI_API_KEY env. No baseUrl /
// apiKey here — they would do nothing.
export const CodexCliProviderSchema = z.object({
  engine: z.literal('codex-cli'),
  models: z.array(ModelSchema).min(1),
});

// grok-cli: xAI's Grok Build CLI driven over ACP (Agent Client
// Protocol, JSON-RPC on stdio) via `grok agent stdio`. somora bundles the
// CLI (src/engine/grok-bin.ts) and runs it with its own home,
// ~/.somora/grok-home (src/engine/grok-home.ts); `somora grok login`
// signs in there, and a login in ~/.grok is kept in step. That login
// carries a SuperGrok/Premium subscription, so no baseUrl / apiKey belong
// here; an XAI_API_KEY env var instead switches the binary to
// pay-per-token API billing (see docs/setup.md).
//
// Binary path override: SOMORA_GROK_BIN, mirroring SOMORA_CODEX_BIN /
// SOMORA_CLAUDE_BIN.
export const GrokCliProviderSchema = z.object({
  engine: z.literal('grok-cli'),
  models: z.array(ModelSchema).min(1),
});

// agy-cli: Google's Antigravity CLI (`agy`) in print mode with NDJSON
// on stdio (src/engine/agy-cli.ts). The person installs agy with Google's
// installer; somora runs it with its own home, ~/.somora/agy-home
// (src/engine/agy-home.ts). `somora agy login` signs in there, and a login
// in ~/.gemini is kept in step. That login carries a Google AI Pro/Ultra
// subscription (or a Workspace account's quota), so no baseUrl / apiKey.
//
// Binary path override: SOMORA_AGY_BIN.
export const AgyCliProviderSchema = z.object({
  engine: z.literal('agy-cli'),
  models: z.array(ModelSchema).min(1),
});

export const OpenAiCompatibleProviderSchema = z.object({
  engine: z.literal('openai-compatible'),
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
  models: z.array(ModelSchema).min(1),
  /**
   * How PDFs ride along on user-attachments via this provider.
   *   - `rasterize` (default): render PDF pages to images (JPEG) via pdf-to-img
   *     and pass them as image_url blocks. Works against every backend
   *     that supports vision (omlx, ollama, gemma, anything OpenAI-
   *     style image-capable). Pages × image-tokens cost-wise, but
   *     universally compatible.
   *   - `native`: pass the PDF as a `{type:'file', file:{file_data:
   *     'data:application/pdf;base64,…'}}` content block. Anthropic
   *     via OpenRouter and OpenAI direct accept this; most local
   *     servers (omlx, ollama) do not. Only enable when you've
   *     verified the backend behind this provider supports it.
   * claude-cli always uses native DocumentBlock (Anthropic SDK
   * supports it), codex-cli always rasterizes (its `--image` flag
   * accepts only images). The knob is intentionally limited to this
   * provider type because only here does the answer vary by the
   * concrete backend.
   */
  pdfMode: z.enum(['rasterize', 'native']).default('rasterize').optional(),
  /**
   * Where the per-turn memory recall block lands in the prompt sent to
   * the backend. The choice matters because openai-compatible can sit
   * in front of any backend (mlx-omx, ollama, vLLM, OpenAI itself,
   * llama.cpp gateways, ...) and prefix-cache support varies.
   *
   * - `inline-user` (default): the memory block is persisted on each
   *   `user_message` JSONL event (`ephemeral` field), and rebuilt
   *   into the user-message content on every history reconstruction.
   *   The byte sequence at turn N+1 matches what was sent at turn N
   *   for the entire prior conversation, so prefix-cache holds across
   *   the whole history. Memory still updates per turn — only the
   *   LATEST user message has a freshly-computed block; older turns
   *   keep the block they had at their original send time.
   *
   * - `system`: legacy — concat the memory block onto the persistent
   *   system prompt. Cache-destructive (system block changes every
   *   turn) but maximally compatible with backends that mishandle
   *   embedded memory inside user-message content. Opt-in fallback.
   *
   * claude-cli + codex-cli intentionally don't carry this field —
   * claude-cli's backend is always Anthropic so we hardcode
   * inline-user there (claude-agent-sdk has no multi-system escape),
   * and codex-cli's stdin payload structure puts memory in the right
   * place by construction.
   */
  memoryInjectMode: z
    .enum(['inline-user', 'system'])
    .default('inline-user')
    .optional(),
  /**
   * Send `user: "<agent>/<session>"` (chat turns) or
   * `user: "<agent>/<worker>"` (REM, Deep, compaction, analyze_file)
   * on every chat-completions request. `user` is a standard field of
   * the OpenAI API ("unique identifier representing your end-user"),
   * accepted by OpenAI, LiteLLM, vLLM, SGLang, Ollama and ignored by
   * backends that don't use it. A gateway that logs it (LiteLLM spend
   * logs) can then attribute cost per agent and group a session's
   * requests. Default on; set false for a provider that must not see
   * agent or session names.
   */
  sendUserTag: z.boolean().default(true).optional(),
  /**
   * The memory block of every past turn is replayed with the history so
   * the provider's prompt cache keeps hitting. After a pause the cache
   * has expired anyway — then the old blocks are dropped from the
   * history, once, and the session continues without them. Minutes of
   * silence that count as such a pause; 0 keeps them for good. Set it
   * to the provider's cache lifetime: about 60 for a paid API, a few
   * minutes for your own server.
   */
  dropMemoryBlocksAfterIdleMinutes: z.number().int().min(0).max(10080).default(60).optional(),
});

/** The one provider variant that carries baseUrl + apiKey. Named so
 *  service surfaces (stt, tts, imagegen) can require it in a signature
 *  instead of re-narrowing the union at every call site. */
export type OpenAiCompatibleProvider = z.infer<typeof OpenAiCompatibleProviderSchema>;

export const ProviderSchema = z.discriminatedUnion('engine', [
  ClaudeCliProviderSchema,
  CodexCliProviderSchema,
  GrokCliProviderSchema,
  AgyCliProviderSchema,
  OpenAiCompatibleProviderSchema,
]);
export type Provider = z.infer<typeof ProviderSchema>;
export type EngineName = Provider['engine'];

export const CompactionConfigSchema = z
  .object({
    /** Fraction of contextWindow at which compaction triggers (0..1). Default 0.8. */
    triggerRatio: z.number().positive().max(1).optional(),
    /** Recent user/assistant pairs that stay uncompacted. Default 4. */
    safetyCushionPairs: z.number().int().nonnegative().optional(),
    /** Builder sessions: share of the input budget a turn may start with;
     *  compaction aims below it and keeps only what fits. Default 0.6. */
    builderTargetRatio: z.number().min(0.2).max(0.9).optional(),
    /** Optional override for the worker model (alias or `provider/modelId`). */
    modelOverride: z.string().min(1).optional(),
    /** Models allowed to summarize, in the order they should be tried. */
    workers: z.array(z.string().min(1)).optional(),
    /**
     * Try the session's own model first — the one that is loaded and
     * answering right now — before `workers` (nova, 2026-09-26: a
     * session on a model outside the list waited for workers that were
     * not loaded and ended on a weaker one). Only when its engine can
     * summarize and its window fits; `workers` stay the cascade behind
     * it. Default false: a session on a hosted subscription model would
     * otherwise start paying for summaries.
     */
    preferSessionModel: z.boolean().optional(),
  })
  .optional();
export type CompactionConfigSchema = z.infer<typeof CompactionConfigSchema>;

// Memory-Layer config (DECISIONS #25–#27). All optional with sensible defaults.
// Per-agent overrides may live in agent.yaml later. (Phase 2-Stufe-B)
export const MemoryEmbeddingConfigSchema = z.object({
  /** Embedding provider. 'local' uses @huggingface/transformers (ONNX); remote providers TBD. */
  provider: z.enum(['local', 'openai', 'gemini', 'mistral', 'ollama']).default('local'),
  /** Model identifier — semantics depend on provider. For 'local': HF Hub repo or alias. */
  model: z.string().min(1).default('all-MiniLM-L6-v2'),
}).default({ provider: 'local', model: 'all-MiniLM-L6-v2' });

export const MemoryChunkingConfigSchema = z.object({
  targetTokens: z.number().int().positive().default(400),
  overlapTokens: z.number().int().nonnegative().default(80),
}).default({ targetTokens: 400, overlapTokens: 80 });

export const MemoryAutoInjectConfigSchema = z.object({
  /** How many last conversation turns feed the embedding query. */
  queryTurns: z.number().int().positive().default(3),
  /** Top-N matches injected per turn. */
  maxResults: z.number().int().positive().default(5),
  /** Discard matches below this hybrid score (0..1). 0.35 lets short
   *  single-keyword queries surface wiki/vault hits where vector recall
   *  alone wouldn't put them in top-k (BM25-only floor ≈ bm25Weight * 1.0
   *  * sourceBoost). Raise to 0.5+ if auto-injection becomes too noisy. */
  minScore: z.number().min(0).max(1).default(0.35),
  /** Hard cap on tokens of the injected memory block (Heuristik 4 chars/token). */
  maxTokens: z.number().int().positive().default(1500),
  /**
   * How much the previous turns steer the vector query, 0..1. The
   * current message is embedded on its own and blended with the
   * embedding of the recent history at this weight — 0.3 = the
   * question decides, the conversation nudges. Before 2026-09-08 the
   * turns were concatenated as one text, and a 46-character question
   * after two long answers about something else recalled that
   * something else (Karl → Craftbox). 0 = current message only.
   */
  historyWeight: z.number().min(0).max(1).default(0.3),
  /** History weight when the message has only one or two content words
   *  ("und seine frau?") — the conversation must carry more. */
  historyWeightShort: z.number().min(0).max(1).default(0.55),
  /** History weight when the message has NO content word ("das solltest
   *  du aber wissen oder?") — the conversation is the whole query. */
  historyWeightEmpty: z.number().min(0).max(1).default(0.8),
  /** Characters kept per history turn for the blend (head of the turn,
   *  where the topic usually is). 800 measured best on the labelled
   *  cases (400 lost follow-ups whose topic sat past the opening). */
  historyTurnChars: z.number().int().positive().default(800),
  /**
   * BM25 share of the fusion for a message with only one or two content
   * words ("wer ist karl?"): the exact word match IS the question, and
   * the default 0.3 lets a topic-drifted vector outvote it. Vector share
   * is the remainder. `null` = use `memory.hybrid` as for every query.
   */
  shortQueryBm25Weight: z.number().min(0).max(1).nullable().default(0.5),
  /**
   * Leave out hits the model still has in front of it: a note section
   * already injected in an earlier turn of this session that is still
   * in the context (not compacted away, not dropped after a pause). Its
   * place goes to the next hit. Off = every turn gets the full block.
   */
  skipRepeats: z.boolean().default(true),
}).default({ queryTurns: 3, maxResults: 5, minScore: 0.35, maxTokens: 1500, historyWeight: 0.3, historyWeightShort: 0.55, historyWeightEmpty: 0.8, historyTurnChars: 800, shortQueryBm25Weight: 0.5, skipRepeats: true });

export const MemoryHybridConfigSchema = z.object({
  vectorWeight: z.number().min(0).max(1).default(0.7),
  bm25Weight: z.number().min(0).max(1).default(0.3),
  /**
   * Multiplier on the fused score of a chunk whose slug contains a
   * content word of the query — `personen/karl-muster` for "wer ist
   * karl?". The page ABOUT something rarely repeats its name in the
   * body, so BM25 ranks the pages that mention it above it; the slug
   * says which page is the canonical one. 1 = off.
   */
  slugMatchBoost: z.number().min(1).max(3).default(1.5),
  /**
   * Multiplier on hits in the wiki's monthly change logs (`logs/`).
   * Deep writes there which pages it created or changed — one dense
   * line per page, every keyword of the topic, but the line only says
   * WHEN. For "how did we set up X" the page about X is the answer and
   * the log entry a pointer; without the demotion the log won on
   * keyword density (2026-09-30 report). 1 = treat logs like any page.
   */
  logDemotion: z.number().min(0).max(1).default(0.5),
  /**
   * Share of a page's other candidate chunks that its best chunk gains.
   * A page that matches in several sections (a project page: DNS,
   * deployment, timeline) beats a single dense chunk elsewhere.
   * 0 = each chunk stands alone.
   */
  pageSupport: z.number().min(0).max(1).default(0.3),
  /**
   * Extra multiplier (on top of slugMatchBoost) when the query contains
   * EVERY word of the page's own name — "acme website …" names
   * `projekte/acme-website` in full, while the host page
   * `dmz-host-vm` only shares two of its three words. Names
   * with one word get no extra: the plain boost already covers them.
   * 1 = off.
   */
  slugFullNameBoost: z.number().min(1).max(3).default(1.5),
}).default({ vectorWeight: 0.7, bm25Weight: 0.3, slugMatchBoost: 1.5, logDemotion: 0.5, pageSupport: 0.3, slugFullNameBoost: 1.5 });

export const MemoryConfigSchema = z.object({
  embedding: MemoryEmbeddingConfigSchema,
  chunking: MemoryChunkingConfigSchema,
  autoInject: MemoryAutoInjectConfigSchema,
  hybrid: MemoryHybridConfigSchema,
  /**
   * Minutes between full sweeps of the vault/wiki index (0 = off). The
   * file-watcher sees what is written on THIS machine; a file that an
   * editor on another machine saves onto a network share arrives
   * without an event, and used to be indexed only at the next server
   * start (2026-09-25). The sweep skips unchanged files by hash, so it
   * is cheap. Default 10.
   */
  rescanMinutes: z.number().int().min(0).max(24 * 60).default(10),
}).default({
  embedding: { provider: 'local', model: 'all-MiniLM-L6-v2' },
  chunking: { targetTokens: 400, overlapTokens: 80 },
  autoInject: { queryTurns: 3, maxResults: 5, minScore: 0.35, maxTokens: 1500, historyWeight: 0.3, historyWeightShort: 0.55, historyWeightEmpty: 0.8, historyTurnChars: 800, shortQueryBm25Weight: 0.5, skipRepeats: true },
  hybrid: { vectorWeight: 0.7, bm25Weight: 0.3, slugMatchBoost: 1.5, logDemotion: 0.5, pageSupport: 0.3, slugFullNameBoost: 1.5 },
  rescanMinutes: 10,
});
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

// Global REM tunables (server-wide). Per-agent REM settings (worker
// model, idle trigger, chunking) stay in agent.yaml `rem:` — this block
// is for behavior that should not vary per agent.
//
// dedup (2026-07-21, finn's workspace-dedup report): mechanical
// post-extraction filter against already-persisted knowledge. The
// extractor prompt ALSO asks the worker model to dedupe, but small
// worker models (gemma-class) demonstrably ignore that — 26/27 findings
// in one review round were repeats. This filter is code, not a prompt:
//   - exact slug collision with an existing memory note / loaded wiki
//     page → finding is dropped before review (logged).
//   - hybrid-search similarity (memory+wiki sources) at or above
//     `similarityThreshold` → finding is KEPT but marked
//     `likely_duplicate` so the review can batch-dismiss. Similarity is
//     a judgment call, so no silent drop.
// Threshold semantics: COSINE similarity of the finding's embedding to
// the best existing chunk, in [0,1] (memory/retrieval.ts
// cosineFromVecScore). Not the fused hybrid `score` — that is a rank
// within one query's candidates (the top hit is always 1.0 before
// source boosts), which is why the old 0.8 flagged ~70 % of findings
// against unrelated pages (2026-08-26). Default 0.85, measured on real
// notes with the bundled embedding model (2026-08-31): verbatim 1.00,
// paraphrase of the same fact 0.85-0.90, same topic but a different or
// contradicting fact 0.73-0.84, unrelated 0.3-0.5. A long German note
// vs a one-line paraphrase can drop to ~0.6 — that finding then simply
// shows up unmarked, the conservative failure. Tune down if repeats
// still get through, up if contradicting facts get flagged.
// The coverage judge (2026-09-25, private/dream-judge/): after the
// cosine pass a model reads the WHOLE pages of the closest candidates
// and answers one question — is the finding's substance already stated
// there, or does it add something? Measured on 100 hand-labelled
// findings: cosine at 0.85 found 5 duplicates, the question found 93
// at 91 % precision. Off by default; `model` empty = the REM worker
// of the agent whose dream is running.
export const RemJudgeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  /** Alias or `provider/modelId`; absent = the agent's REM worker model. */
  model: z.string().min(1).optional(),
  /** Distinct candidate pages the judge reads per finding. */
  candidates: z.number().int().min(1).max(10).default(4),
  /** Each candidate page is cut to this many characters. */
  maxPageChars: z.number().int().min(500).max(60000).default(6000),
  /** A `covered` verdict below this confidence (0–100) marks nothing. */
  minConfidence: z.number().int().min(0).max(100).default(80),
  /** Findings judged per dream run; the rest stay unjudged (logged once). */
  maxPerRun: z.number().int().min(0).default(60),
  timeoutMs: z.number().int().positive().default(120_000),
  /** Optional thinking level, honoured when the judge model can reason. */
  thinking: ThinkingLevelSchema.optional(),
});
export type RemJudgeConfig = z.infer<typeof RemJudgeConfigSchema>;
const REM_JUDGE_DEFAULTS: RemJudgeConfig = { enabled: false, candidates: 4, maxPageChars: 6000, minConfidence: 80, maxPerRun: 60, timeoutMs: 120_000 };

export const RemDedupConfigSchema = z.object({
  enabled: z.boolean().default(true),
  similarityThreshold: z.number().min(0).max(1).default(0.85),
  judge: RemJudgeConfigSchema.default(REM_JUDGE_DEFAULTS),
}).default({ enabled: true, similarityThreshold: 0.85, judge: REM_JUDGE_DEFAULTS });

export type RemDedupConfig = z.infer<typeof RemDedupConfigSchema>;

export const RemGlobalConfigSchema = z.object({
  /** The REM worker for every agent that dreams and names none in its
   *  agent.yaml `rem.model` (alias or `provider/modelId`). Without
   *  either, an agent that dreams has no REM — an inbox note says so. */
  model: z.string().min(1).optional(),
  /** Backup(s) for `model`, one ref or an ordered chain. Used only with
   *  the central `model`: an agent that names its own model brings its
   *  own `rem.fallback`. */
  fallback: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]).optional(),
  dedup: RemDedupConfigSchema,
}).default({ dedup: { enabled: true, similarityThreshold: 0.85, judge: REM_JUDGE_DEFAULTS } });
export type RemGlobalConfig = z.infer<typeof RemGlobalConfigSchema>;

// Engine watchdog tunables (Phase A2 — 2026-05-14). Idle-event timeout
// per engine. If an engine produces no events for the configured
// duration mid-turn we assume the underlying subprocess died (or the
// remote HTTP call is wedged), abort, and surface a clean error so the
// per-session lock releases and the user can try again.
//
// Defaults are tuned to engine-realistic latency:
//   - claude-cli / codex-cli: 300s. Subscription-hosted, fast first
//     event; any 5min silence is a dead child, not slow thinking.
//   - openai-compatible: 1200s. Local LLMs (oMLX, ollama, vLLM) on
//     consumer hardware can legitimately take many minutes per turn,
//     especially Wan/Flux-class image pipelines or 30B+ models on
//     CPU/MPS. 20min is generous — raise per-provider if needed.
//
// Dream workers (Deep/Lucid) bypass this entirely — they run via
// src/dream/deep-llm.ts which spawns its own children with its own
// abort timing, never enters the per-session chat lock.
export const EngineWatchdogConfigSchema = z.object({
  claudeCliIdleMs: z.number().int().positive().default(300_000),
  codexCliIdleMs: z.number().int().positive().default(300_000),
  grokCliIdleMs: z.number().int().positive().default(300_000),
  agyCliIdleMs: z.number().int().positive().default(300_000),
  openaiCompatibleIdleMs: z.number().int().positive().default(1_200_000),
}).default({
  claudeCliIdleMs: 300_000,
  codexCliIdleMs: 300_000,
  grokCliIdleMs: 300_000,
  agyCliIdleMs: 300_000,
  openaiCompatibleIdleMs: 1_200_000,
});
export type EngineWatchdogConfig = z.infer<typeof EngineWatchdogConfigSchema>;

// SSE broadcast tunables. A healthy writeSSE finishes in microseconds
// (local TransformStream write). A wedged subscriber — mobile browser
// backgrounded, TCP receive window stuck at 0, half-dead TLS handshake
// — can backpressure forever without throwing. Without a budget, ONE
// stuck subscriber freezes every turn on that (agent, session). Per-
// sub timeout + parallel-write isolates clients from each other.
export const SseConfigSchema = z.object({
  /** Max wall-clock per single writeSSE before we evict the subscriber.
   *  A healthy write is µs; legitimate slow paths (network jitter, slow
   *  mobile link) finish well under 1s. Default 10 000 ms is two orders
   *  of magnitude more than a healthy write needs but still self-heals
   *  a wedged stream fast. Bug 2026-05-19 driver: iOS Safari background
   *  freeze. */
  publishTimeoutMs: z.number().int().positive().default(10_000),
  /** When true (default), broadcast events to all subscribers in
   *  parallel — one slow client never blocks the others. When false,
   *  subscribers run sequentially in insertion order (legacy behaviour;
   *  only flip this if you need strict per-subscriber send ordering for
   *  some odd integration). */
  publishParallel: z.boolean().default(true),
  /** Server → client heartbeat interval on /chat/stream and
   *  /activity/stream. Clients treat a gap of > ~2 intervals as a lost
   *  link (docs/mobile.md). */
  heartbeatMs: z.number().int().positive().default(20_000),
  /** A heartbeat write that has not completed after this long marks
   *  the stream dead: it is torn down and its socket destroyed. */
  deadAfterMs: z.number().int().positive().default(60_000),
  /** HTTP/2 PING per client session (TLS listener only). A session
   *  that does not ACK within h2PingTimeoutMs is destroyed — the way
   *  a silently vanished tab (WLAN drop, sleep) is detected in about
   *  a minute instead of never. */
  h2PingIntervalMs: z.number().int().positive().default(30_000),
  h2PingTimeoutMs: z.number().int().positive().default(30_000),
  /** TCP keepalive delay set on every accepted socket. Kernel probe
   *  interval/count still apply on top (Linux default 75 s × 9). */
  keepAliveDelayMs: z.number().int().positive().default(30_000),
}).default({
  publishTimeoutMs: 10_000,
  publishParallel: true,
  heartbeatMs: 20_000,
  deadAfterMs: 60_000,
  h2PingIntervalMs: 30_000,
  h2PingTimeoutMs: 30_000,
  keepAliveDelayMs: 30_000,
});
export type SseConfig = z.infer<typeof SseConfigSchema>;

// tmux attention watcher — server-side polling of somora-created tmux
// sessions with a known coding-CLI kind (claude-code / codex). Detects
// the running→ready transition ("finished or waiting for input") and,
// when the originating agent missed it, dispatches a wake turn so the
// agent reads the output and continues. Design:
// private/tmux-hooks-design.md (Phase 1, watcher-first — no CLI hooks).
export const TmuxAttentionConfigSchema = z
  .object({
    /** Master switch for the watcher + attention metadata in tmux
     *  tool responses / web badge. Off = zero polling, zero traces. */
    enabled: z.boolean().default(true),
    /** Agent-wakeup stage. Off = events only (needs_attention flag +
     *  badge), no dispatched turns. */
    wake: z.boolean().default(true),
    /** Watcher poll interval. Also bounds how quickly a missed
     *  completion turns into a wake (one extra tick worst-case). */
    pollMs: z.number().int().min(500).default(3_000),
    /** Minimum seconds between two wakes for the same tmux session —
     *  flap protection for fast running/ready cycles. */
    cooldownS: z.number().int().min(0).default(60),
    /** Hard daily ceiling per tmux session (UTC day). Past the cap
     *  only the needs_attention flag is set, no more turns. */
    dailyCapPerSession: z.number().int().min(1).default(40),
  })
  .default({
    enabled: true,
    wake: true,
    pollMs: 3_000,
    cooldownS: 60,
    dailyCapPerSession: 40,
  });
export type TmuxAttentionConfig = z.infer<typeof TmuxAttentionConfigSchema>;

export const TmuxConfigSchema = z
  .object({
    attention: TmuxAttentionConfigSchema,
  })
  .default({
    attention: {
      enabled: true,
      wake: true,
      pollMs: 3_000,
      cooldownS: 60,
      dailyCapPerSession: 40,
    },
  });
export type TmuxConfig = z.infer<typeof TmuxConfigSchema>;

// Agent-loop tunables for engines that run their own tool-call loop
// (currently only openai-compatible — Phase 2-Stufe-C). claude-cli and
// codex-cli have their own internal loops and ignore these values for
// the per-tool-call race; the long-task fields ALSO inform CLI-engine
// tools (subagent_result, agent_ask) which run inside MCP children.
export const AgentLoopConfigSchema = z.object({
  /**
   * Max tool-call rounds per turn. The vast majority of conversations
   * finish in 1-3 rounds; this is a defensive cap that prevents a confused
   * or adversarial model from looping forever. Most agent frameworks
   * default to 10-25; we pick 8 for somora since memory tools are
   * narrow and a higher cap rarely helps.
   */
  maxRounds: z.number().int().positive().max(100).default(8),
  /**
   * Hard ceiling on the TOTAL number of tool calls executed in one turn,
   * across all rounds. `maxRounds` counts rounds (model turns); it does
   * NOT bound how many tool calls a single round contains. Weak/local
   * models — deepseek via OpenRouter, which ignores `parallel_tool_calls`
   * — fan out dozens of tool calls in ONE round (77 and 116 identical
   * calls observed 2026-07-23), never touching the round cap. This budget
   * catches that: once a turn has executed this many tool calls, somora
   * stops and forces a final answer. Openai-compatible engine only.
   * Well-behaved turns finish in a handful; 30 leaves generous headroom.
   */
  maxToolCallsPerTurn: z.number().int().positive().max(500).default(30),
  /**
   * How many tool calls of one round run at the same time. Only tools
   * that change nothing (`concurrent` on their definition: reads,
   * searches, status lookups) run side by side; everything else runs
   * alone, in the model's order (private/parallel-tools/KONZEPT.md).
   * 1 runs every call one after another, as before 2026-11-09.
   * Openai-compatible engine only.
   */
  maxParallelTools: z.number().int().min(1).max(32).default(8),
  /**
   * Tell a model that may call several tools at once (a model with
   * `parallelToolCalls: true`) that independent calls can go in one
   * reply. Off until the measurement in private/parallel-tools shows
   * it helps without costing quality. Openai-compatible engine only.
   */
  parallelToolHint: z.boolean().default(false),
  /**
   * Wall-clock cap for one turn of the openai-compatible loop, in ms.
   * Unset = no time cap (only rounds and calls bound the turn). A
   * builder agent sets this per agent (agent.yaml `agentLoop.maxTurnMs`,
   * default 8 h) so a night build cannot run into the next day unseen.
   * When it fires the model is asked for a final summary, like at the
   * round cap.
   */
  maxTurnMs: z.number().int().positive().optional(),
  /**
   * Per-tool-call timeout in milliseconds for FAST tools that don't
   * declare their own (memory_search, web_fetch, time_now, file_read,
   * obsidian_*). 30s is plenty for everything that hits a local DB,
   * reads a file, or does a single HTTP round-trip. Tools that legitimately
   * take longer (subagent_result with wait_until_done, agent_ask, exec)
   * declare their own timeouts via ToolDefinition.timeoutFromInput +
   * maxTimeoutMs (DECISION #37) and use longTask*TimeoutMs below.
   */
  toolCallTimeoutMs: z.number().int().positive().default(30_000),
  /**
   * DEFAULT timeout for SLOW Agent-to-Agent tools when the caller doesn't
   * specify timeout_ms (subagent_result wait_until_done, agent_ask).
   * Local models (gemma4big via mlx-omx, ollama) routinely need several
   * minutes for a single turn — this default needs to be generous so
   * agents don't have to adapt with retries on every call. 5 min is the
   * "first checkpoint": when this elapses the tool returns
   * state: "pending" (NOT an error), the sub keeps running, and the
   * caller can retry with a higher timeout_ms or check status later
   * (DECISION #37 pending-pattern). Honest "I'm still working" beats
   * a fake error every time.
   */
  longTaskDefaultTimeoutMs: z.number().int().positive().default(300_000),
  /**
   * MAX timeout the caller can pass for slow Agent-to-Agent tools, even
   * with an explicit timeout_ms. Hard ceiling for a single tool-call
   * blocking — the underlying sub-task itself runs unbounded in the
   * background (capped only by its own agentLoop.maxRounds), so this
   * really just bounds how long a single subagent_result or agent_ask
   * call sits open. 30 min covers any realistic local-model workload;
   * raise if you have an exceptionally slow setup (CPU-only inference,
   * huge models). claudeCli.mcpToolTimeoutMs and codexCli.toolTimeoutSec
   * MUST be ≥ this value, otherwise the CLI's MCP layer will cut us off
   * before our own ceiling kicks in.
   */
  longTaskMaxTimeoutMs: z.number().int().positive().default(1_800_000),
  /**
   * Grace before a finished piece of work (an agent_ask answer nobody
   * waited for, a background sub-agent, a rendered video) wakes the
   * agent that asked for it. A requester that fetches the result right
   * away gets no wake. One value for every kind since 2026-09-13.
   */
  wakeGraceMs: z.number().int().min(0).max(60_000).default(3_000),
  /**
   * Max concurrent background exec jobs PER agent. Prevents runaway
   * loops where a confused model fires off dozens of `exec` calls
   * with background:true and floods the host. 8 is the rough sweet
   * spot — tight enough to catch obvious mistakes, loose enough that
   * legitimate parallel-build / parallel-test patterns aren't blocked.
   * Counts both local AND remote background jobs against the same
   * cap (the host's resources are what we're protecting; whether the
   * load lands on the somora server or on media-box doesn't change
   * the basic "don't go nuts" intent).
   */
  execMaxConcurrentPerAgent: z.number().int().positive().default(8),
  /**
   * Server-wide cap across ALL agents. Multiple agents collectively
   * still shouldn't be allowed to spawn 100 background processes.
   * 32 is generous (4 agents × 8 each), enough headroom for normal
   * multi-agent operation while still preventing a runaway scenario.
   */
  execMaxConcurrentGlobal: z.number().int().positive().default(32),
  /**
   * Inject a short "you have tools — call them, don't narrate" block
   * into the system prompt whenever the agent has at least one tool.
   *
   * Tools reach the model through a separate API field, never through
   * the prompt text. Strong models treat that formal declaration as
   * binding; weaker local models weigh the conversation more heavily
   * and can talk themselves out of tool use (bug 2026-07-22 — see
   * src/engine/tool-trace.ts for the measured case). This block is the
   * cheap belt to that fix's braces. Constant text, so it costs one
   * cache invalidation on rollout and nothing afterwards.
   */
  toolUsageReminder: z.boolean().default(true),
}).default({
  maxRounds: 8,
  maxToolCallsPerTurn: 30,
  maxParallelTools: 8,
  parallelToolHint: false,
  toolUsageReminder: true,
  toolCallTimeoutMs: 30_000,
  longTaskDefaultTimeoutMs: 300_000,
  longTaskMaxTimeoutMs: 1_800_000,
  wakeGraceMs: 3_000,
  execMaxConcurrentPerAgent: 8,
  execMaxConcurrentGlobal: 32,
});
export type AgentLoopConfig = z.infer<typeof AgentLoopConfigSchema>;

// claude-cli engine tunables. Mostly thin wrappers over claude-agent-sdk
// env vars — surfaced here so they're visible/editable in config.yaml
// instead of hidden as undocumented env overrides. Applied at server boot
// via applyClaudeCliSdkEnv() (config wins unless the env var was already
// set explicitly — explicit env always wins as the override layer).
export const ClaudeCliConfigSchema = z
  .object({
    /**
     * Per-MCP-tool-call timeout (ms). Maps to MCP_TOOL_TIMEOUT in the
     * claude-agent-sdk subprocess. The SDK's hidden default is 5 min
     * (300_000) — way too short for slow local models. We default to
     * 30 min to match agentLoop.longTaskMaxTimeoutMs so the CLI's MCP
     * layer never cuts off a long-blocking tool call before our own
     * ceiling does. Raise both together if you need more, lower
     * mcpToolTimeoutMs for fail-fast behavior on a fast setup.
     */
    mcpToolTimeoutMs: z.number().int().positive().default(1_800_000),
    /**
     * Initial MCP server connect timeout (ms). Maps to MCP_TIMEOUT.
     * Affects only server startup handshake, not running calls.
     */
    mcpConnectTimeoutMs: z.number().int().positive().default(60_000),
    /**
     * Shared-login self-healing. When true (default), somora treats
     * `~/.claude/.credentials.json` and the isolated claude-home copy
     * as ONE OAuth session and auto-repairs the symlink whenever the
     * claude CLI's atomic token-refresh write materializes it into a
     * drifting real file (boot-time + on auth-failure during a turn).
     * Set false ONLY if somora deliberately runs on a separate claude
     * account inside CLAUDE_CONFIG_DIR — then somora never touches
     * either credentials file.
     */
    sharedUserCredentials: z.boolean().default(true),
  })
  .default({
    mcpToolTimeoutMs: 1_800_000,
    mcpConnectTimeoutMs: 60_000,
    sharedUserCredentials: true,
  });
export type ClaudeCliConfig = z.infer<typeof ClaudeCliConfigSchema>;

// codex-cli engine tunables. Same posture as claudeCli — surface
// codex-internal limits in config.yaml so they're visible/editable.
// Applied via -c TOML overrides on each `codex exec` invocation by
// the codex-cli engine (src/engine/codex-cli.ts) via process.env.
export const CodexCliConfigSchema = z
  .object({
    /**
     * Per-MCP-tool-call timeout in seconds. Codex's hidden default is
     * 60s (`tool_timeout_sec`) — way too short for slow local models.
     * Maps to `mcp_servers.somora.tool_timeout_sec` in codex's
     * TOML. Default 1800s (30 min) matches claudeCli.mcpToolTimeoutMs
     * and agentLoop.longTaskMaxTimeoutMs so the CLI's MCP layer never
     * cuts off a long-blocking tool call before our own ceiling does.
     */
    toolTimeoutSec: z.number().int().positive().default(1800),
    /**
     * How codex's `--sandbox read-only` mode forwards env vars to the
     * shell processes spawned by its `exec` tool.
     *
     * `inherit-all` (default) — pass the full somora-server process
     *   env into codex's tool shells. Required for skills like `gog`
     *   that depend on credentials living in the server's env (loaded
     *   via systemd EnvironmentFile or ~/.somora/somora.env).
     * `core-only` — codex's own restrictive default, which keeps only
     *   PATH/HOME/USER/LANG/etc. Skills with declared env_vars then
     *   silently see them as missing inside the shell — exactly the
     *   2026-05-10 bea/GOG_KEYRING_PASSWORD bug. Use only if you have
     *   a hardening reason and have audited every skill.
     *
     * Maps to codex's `-c shell_environment_policy.inherit=all|core`
     * flag (codex 0.125+).
     */
    shellEnvironmentPolicy: z.enum(['inherit-all', 'core-only']).default('inherit-all'),
    /**
     * Legacy: the somora tools kept in Codex's direct list. Replaced by
     * `toolCatalog` (one list for claude-cli and codex-cli). When set it
     * still replaces the catalog's base list for codex-cli, and the
     * server logs that once at start.
     */
    directTools: z.array(z.string()).optional(),
  })
  .default({
    toolTimeoutSec: 1800,
    shellEnvironmentPolicy: 'inherit-all',
  });
export type CodexCliConfig = z.infer<typeof CodexCliConfigSchema>;

const ToolListPatchSchema = z
  .object({
    add: z.array(z.string().min(1)).optional(),
    remove: z.array(z.string().min(1)).optional(),
    /** openai-compatible only: `catalog` (the default) sends the list
     *  above plus tool_search and tool_call, the rest by name at the end
     *  of the system prompt; `all` sends every tool's schema. A model's
     *  value wins over its engine's. */
    mode: z.enum(['all', 'catalog']).optional(),
  })
  .strict();

/** Catalog mode (openai-compatible): the listing of the tools that are
 *  not sent in full, and tool_search's result counts. */
const ToolSearchSettingsSchema = z
  .object({
    /** Cap for the listing at the end of the system prompt. Over it,
     *  descriptions shrink, then only names stay. */
    listingMaxChars: z.number().int().min(500).max(100_000).default(8000),
    defaultResults: z.number().int().min(1).max(50).default(5),
    maxResults: z.number().int().min(1).max(50).default(20),
  })
  .strict()
  .default({ listingMaxChars: 8000, defaultResults: 5, maxResults: 20 });

/**
 * Which somora tools sit in the model's direct list instead of behind
 * the engine's tool search (src/tools/catalog.ts). claude-cli marks
 * them alwaysLoad, codex-cli leaves only them undeferred; grok-cli
 * cannot (it offers search_tool/use_tool). openai-compatible gets the
 * list too, and finds the rest with tool_search and runs it with
 * tool_call, unless `mode: all` is set for it or for a model. Always cut to
 * the tools a turn offers: a tool the agent may not use never shows up.
 * A builder's whole (small) set is direct.
 */
export const ToolCatalogConfigSchema = z
  .object({
    alwaysVisible: z.array(z.string().min(1)).default([...DEFAULT_ALWAYS_VISIBLE]),
    /** Per engine (claude-cli, codex-cli, grok-cli, openai-compatible). */
    engines: z.record(z.string(), ToolListPatchSchema).default({}),
    /** Per model alias or `<provider>/<modelId>` — e.g. more direct tools for a weak model. */
    models: z.record(z.string(), ToolListPatchSchema).default({}),
    search: ToolSearchSettingsSchema,
  })
  .strict()
  .default({
    alwaysVisible: [...DEFAULT_ALWAYS_VISIBLE],
    engines: {},
    models: {},
    search: { listingMaxChars: 8000, defaultResults: 5, maxResults: 20 },
  });
export type ToolCatalogSettings = z.infer<typeof ToolCatalogConfigSchema>;

// Workspace — default cwd for the file_* tools. NOT a sandbox: agents
// can also write outside the workspace (their own persona files, the
// global config) — protection comes from a path-blacklist in the file
// tools themselves, not from confinement here. Per-agent override lives
// in agent.yaml under `workspace.path`. The path is auto-created
// (mkdir -p) at server start; ~ expands to $HOME.
export const WorkspaceConfigSchema = z
  .object({
    default: z.string().min(1).default('~/somoraworkspace'),
  })
  .default({ default: '~/somoraworkspace' });
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

// Resources — named SSH targets that file_* and exec tools can act on
// via a `target` parameter. SSH-only for v1; the discriminated union
// is set up so we can add other transport types later (Docker host,
// k8s pod, ...) without breaking existing entries.
export const SshResourceSchema = z.object({
  type: z.literal('ssh'),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().min(1),
  /**
   * Path to the private key file ON THE SOMORA SERVER. ~ expands. The
   * key is loaded once at first connection and held in memory for the
   * pool's lifetime — tools never see it.
   */
  keyPath: z.string().min(1),
  /**
   * Free-form description shown to the agent via resource_list so it
   * knows what each target is for. Multi-line OK.
   */
  description: z.string().optional(),
  /**
   * Default working directory on the remote. Used when file_* tools
   * are called with a relative path against this resource. Falls back
   * to the user's home dir on the remote if unset.
   */
  workspace: z.string().optional(),
  /**
   * Optional SHA256 host-key fingerprint for strict verification.
   * Format: 'sha256:<base64>'. When set, mismatches refuse connection.
   * When unset → TOFU: first connection accepts any key and pins it
   * to ~/.somora/known_hosts; subsequent connections enforce the pin.
   */
  hostKey: z.string().optional(),
  /**
   * Privileged-command allowlist that overrides the global exec-tool
   * blacklist (`sudo`, `reboot`, `shutdown`, etc.) FOR THIS RESOURCE
   * ONLY. The global blacklist is the safe default; this is an opt-in
   * escape valve for dedicated agent-workstations where Somora-agents
   * legitimately maintain the host.
   *
   * Match semantics (intentionally simple): trim+collapse whitespace on
   * both the incoming command and each entry, then entry `E` matches
   * command `C` iff `C === E` OR `C.startsWith(E + ' ')`. No regex, no
   * shell parsing — what you type is what's allowed, plus arguments
   * after a space boundary. Example: `sudo` matches `sudo apt …` and
   * bare `sudo`, but not `pseudo`. `systemctl reboot` matches itself
   * and `systemctl reboot --now`, but not `systemctl rebootthing`.
   *
   * Each match → execute + write one line to
   * `~/.somora/audit/exec-privileged.jsonl`. `local` target ignores
   * this (host-policy is enforced on the resource side).
   */
  allowBlocked: z.array(z.string().min(1)).default([]),
  /**
   * Only for external systems (`external.systems.<name>.transport.resource`):
   * hidden from somora's own agents — not in resource_list, not a target
   * for exec or the file tools. Default false: the resource is for both.
   */
  externalOnly: z.boolean().default(false),
});
export type SshResource = z.infer<typeof SshResourceSchema>;

export const ResourceSchema = z.discriminatedUnion('type', [SshResourceSchema]);
export type Resource = z.infer<typeof ResourceSchema>;

export const ResourcesConfigSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9_-]+$/, 'resource name must match [A-Za-z0-9_-]+'),
    ResourceSchema,
  )
  .default({});
export type ResourcesConfig = z.infer<typeof ResourcesConfigSchema>;

// External agents (docs/external-agents.md): agents of other agent
// systems (OpenClaw, Hermes, …) that somora chats with over ACP — the
// Agent Client Protocol. somora starts each agent's ACP command locally
// or over an SSH resource and talks to it on stdin/stdout. They bring
// their own model, tools and memory; somora carries and shows the
// conversation.
const EXTERNAL_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

export const ExternalAgentSchema = z.object({
  /** The command that starts the agent's ACP side, e.g. `openclaw acp
   *  --session agent:main:somora` or `hermes acp`. On a resource it runs
   *  in a login shell (`bash -lc`), so the user's PATH applies. */
  command: z.string().min(1),
  /** Working folder on the agent's machine, sent with `session/new`.
   *  Absolute. Default: the user's home there. */
  cwd: z.string().min(1).optional(),
  description: z.string().max(300).optional(),
  /** Tile icon (an emoji). The badge in the tile corner names the system. */
  icon: z.string().min(1).max(16).optional(),
  /** A2A access (docs/a2a.md): lets somora agents hand this agent work
   *  with agent_ask and spawn_subagent. Chat keeps using ACP. Without it
   *  the agent is for chatting only. */
  a2a: z
    .object({
      /** Base URL of the agent's A2A side; its Agent Card is read from
       *  `<url>/.well-known/agent-card.json`, which names the endpoint. */
      url: z.string().url(),
      /** Bearer token the other side expects from somora. */
      token: z.string().min(1).optional(),
    })
    .strict()
    .optional(),
});
export type ExternalAgentConfig = z.infer<typeof ExternalAgentSchema>;

export const ExternalSystemSchema = z.object({
  protocol: z.literal('acp').default('acp'),
  /** Where the command runs: on this machine, or on an SSH resource. */
  transport: z.union([
    z.object({ local: z.literal(true) }).strict(),
    z.object({ resource: z.string().min(1) }).strict(),
  ]),
  /** Badge in the tile corner: an emoji or a short sign, or a path to a
   *  small image (png/svg/webp, ~ expands). Default: the sign of a known
   *  system (OpenClaw 🦞, Hermes ☤), else its initials. */
  badge: z.string().min(1).max(512).optional(),
  /** The system's quirks profile. Default: picked from its own
   *  introduction (`initialize` → agentInfo). */
  profile: z.enum(['openclaw', 'hermes', 'generic']).optional(),
  agents: z.record(z.string().regex(EXTERNAL_NAME, 'agent name: letters, digits, _ - .'), ExternalAgentSchema),
});
export type ExternalSystemConfig = z.infer<typeof ExternalSystemSchema>;

// Taking work from other agent systems over A2A (docs/a2a.md): agents with
// `a2a: true` in agent.yaml get an A2A address on somora's own server;
// only the peers listed here, each with its own token, may send them
// tasks. No peers → nothing is reachable.
export const DEFAULT_A2A_INBOUND_TOOL_DENY: readonly string[] = ['agent_ask', 'agent_ask_result', 'agent_ask_cancel', 'spawn_subagent', 'spawn_subagents', 'builder_dispatch', 'builder_review', 'session_model', 'sentinel', 'card_start'];

export const A2AInboundConfigSchema = z
  .object({
    /** The address other systems reach somora under, e.g.
     *  `https://<host>.<tailnet>.ts.net:18737`. Goes into the Agent Cards.
     *  Default: taken from each request. */
    publicUrl: z.string().url().optional(),
    /** The agent `/.well-known/agent-card.json` describes. Others are
     *  reached under `/a2a/agents/<name>`. */
    defaultAgent: z.string().min(1).optional(),
    /** Who may send tasks, by name. */
    peers: z
      .record(
        z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/, 'peer name: lower-case letters, digits, _ . -'),
        z
          .object({
            /** Bearer token this peer presents. At least 16 characters. */
            token: z.string().min(16, 'a peer token needs at least 16 characters (openssl rand -hex 32)'),
            /** Agents this peer may reach. Default: every agent with `a2a: true`. */
            agents: z.array(z.string().min(1)).optional(),
          })
          .strict(),
      )
      .default({}),
    /** Requests per minute per peer. */
    rateLimitPerMinute: z.number().int().positive().default(30),
    /** Tasks per peer per day (local midnight to midnight). */
    maxTasksPerDay: z.number().int().positive().default(200),
    /** How long a SendMessage waits for the answer before it returns the
     *  task as still working (the peer then asks with GetTask). */
    replyTimeoutSeconds: z.number().int().positive().default(300),
    /** Longest task text in characters; longer is refused. */
    maxMessageChars: z.number().int().positive().default(64_000),
    /** A conversation with a peer is archived after this many days without
     *  activity. 0 keeps them. */
    archiveAfterDays: z.number().min(0).default(7),
    /** Tools a task from outside may not use. Same patterns as
     *  subagents.tools.deny (name, `toolset:<x>`, `<prefix>*`). */
    tools: z
      .object({ deny: z.array(z.string().min(1)).default([...DEFAULT_A2A_INBOUND_TOOL_DENY]) })
      .strict()
      .default({ deny: [...DEFAULT_A2A_INBOUND_TOOL_DENY] }),
  })
  .strict()
  .default({ peers: {}, rateLimitPerMinute: 30, maxTasksPerDay: 200, replyTimeoutSeconds: 300, maxMessageChars: 64_000, archiveAfterDays: 7, tools: { deny: [...DEFAULT_A2A_INBOUND_TOOL_DENY] } });
export type A2AInboundConfig = z.infer<typeof A2AInboundConfigSchema>;

export const ExternalConfigSchema = z
  .object({
    /** Minutes without a prompt after which an agent's ACP connection is
     *  closed; the next prompt opens it again and resumes the session. */
    idleMinutes: z.number().positive().default(10),
    /** Minutes an external agent's question (e.g. "may I run this?") waits
     *  for an answer before it counts as rejected. */
    questionTimeoutMinutes: z.number().positive().default(10),
    /** Handing external agents work over A2A (docs/a2a.md). */
    a2a: z
      .object({
        /** Tasks one external agent works on at the same time; more wait. */
        maxConcurrentPerAgent: z.number().int().positive().default(2),
        /** Tasks to all external agents per day (local midnight to midnight). */
        maxCallsPerDay: z.number().int().positive().default(200),
        /** Minutes somora keeps following a task after it was sent; then
         *  it gives up and reports the task as failed. */
        maxTaskMinutes: z.number().positive().default(60),
        /** Seconds between status checks while a task runs, for agents that
         *  do not stream. Starts at 2 s, grows to this value. */
        pollMaxSeconds: z.number().positive().default(10),
        /** Minutes an Agent Card is kept before it is read again. */
        cardRefreshMinutes: z.number().positive().default(10),
        /** Start each task with one line naming the asking agent and the
         *  team it belongs to, so the other side knows who asks. */
        introduce: z.boolean().default(true),
      })
      .strict()
      .default({ maxConcurrentPerAgent: 2, maxCallsPerDay: 200, maxTaskMinutes: 60, pollMaxSeconds: 10, cardRefreshMinutes: 10, introduce: true }),
    systems:z.record(z.string().regex(/^[A-Za-z0-9_-]+$/, 'system name must match [A-Za-z0-9_-]+'), ExternalSystemSchema).default({}),
  })
  .superRefine((ext, ctx) => {
    const seen = new Map<string, string>();
    for (const [system, sys] of Object.entries(ext.systems)) {
      for (const agent of Object.keys(sys.agents)) {
        const prior = seen.get(agent);
        if (prior) {
          ctx.addIssue({ code: 'custom', path: ['systems', system, 'agents', agent], message: `external agent '${agent}' is also defined under system '${prior}' — names must be unique` });
        }
        seen.set(agent, system);
      }
    }
  })
  .default({
    idleMinutes: 10,
    questionTimeoutMinutes: 10,
    a2a: { maxConcurrentPerAgent: 2, maxCallsPerDay: 200, maxTaskMinutes: 60, pollMaxSeconds: 10, cardRefreshMinutes: 10, introduce: true },
    systems: {},
  });
export type ExternalConfig = z.infer<typeof ExternalConfigSchema>;

// Web tools — provider credentials. Each tool reads its own slice; if a
// provider block isn't configured the corresponding tool's `available()`
// probe returns false and the model never sees it.
//
// web_search has two providers behind one tool (docs/tools.md "Web
// search"): Brave by API key and a self-hosted SearXNG by its address.
// `search.order` says which is asked first; the next one answers only
// when the one before fails. Without it, Brave comes first, so a config
// that only had a Brave key behaves exactly as before.
export const WEB_SEARCH_PROVIDERS = ['brave', 'searxng'] as const;
export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDERS)[number];

export const WebConfigSchema = z
  .object({
    brave: z
      .object({
        apiKey: z.string().min(1),
      })
      .optional(),
    /**
     * A SearXNG instance you run. `baseUrl` is where it answers, for
     * example `http://192.0.2.20:8888`; somora asks `<baseUrl>/search`
     * with `format=json`, which the instance must allow (`search.formats`
     * in its settings.yml).
     */
    searxng: z
      .object({
        baseUrl: z
          .string()
          .url()
          .refine((u) => /^https?:\/\//i.test(u), { message: 'must start with http:// or https://' })
          .refine((u) => !/[?#]/.test(u), { message: 'the address of the instance only, without ?… or #…' }),
      })
      .optional(),
    /** Which search provider is asked first, and which steps in when it fails. */
    search: z
      .object({
        order: z
          .array(z.enum(WEB_SEARCH_PROVIDERS))
          .min(1)
          .refine((a) => new Set(a).size === a.length, { message: 'lists a provider twice' }),
      })
      .optional(),
    /**
     * Private addresses web_fetch may reach. Loopback, LAN, link-local
     * (cloud metadata) and the other internal ranges are refused, also
     * when a name resolves to them; list a host (exact or `*.suffix`),
     * an IP or an IPv4 CIDR here to let agents read it, for example
     * `wiki.home.lan` or `10.0.0.0/24`. Same form as
     * `browser.allowPrivate`.
     */
    fetchAllowPrivate: z.array(z.string().min(1)).default([]),
  })
  .superRefine((web, ctx) => {
    // A provider in the order without its key or address would never
    // answer; say so at load instead of at the first search.
    for (const [i, id] of (web.search?.order ?? []).entries()) {
      if (id === 'brave' && !web.brave?.apiKey) {
        ctx.addIssue({ code: 'custom', path: ['search', 'order', i], message: "'brave' is in the order but web.brave.apiKey is not set" });
      }
      if (id === 'searxng' && !web.searxng?.baseUrl) {
        ctx.addIssue({ code: 'custom', path: ['search', 'order', i], message: "'searxng' is in the order but web.searxng.baseUrl is not set" });
      }
    }
  })
  .default({ fetchAllowPrivate: [] });
export type WebConfig = z.infer<typeof WebConfigSchema>;

// TUI display preferences. Only affect what the Ink CLI renders into the
// scrollback — never affect actual memory injection or tool execution
// (those still happen on the server).
//
// `show.*`     — line visibility (off = the row doesn't appear at all)
// `verbose.*`  — detail level when the row IS shown (off = compact summary,
//                on = full payload / inject text / system prompt)
//
// Both are TUI-side display state; the server emits enough data for the
// "verbose" form on every event so toggling is instant. Live-changeable
// via `/show <topic> on|off` and `/verbose <topic> on|off`.
export const TuiConfigSchema = z.object({
  show: z.object({
    memory: z.boolean().default(true),
    tools: z.boolean().default(true),
  }).default({ memory: true, tools: true }),
  verbose: z.object({
    tools: z.boolean().default(false),
    memory: z.boolean().default(false),
    system: z.boolean().default(false),
    /** Model thinking text above each reply (engines that surface it). */
    thinking: z.boolean().default(false),
  }).default({ tools: false, memory: false, system: false, thinking: false }),
}).default({
  show: { memory: true, tools: true },
  verbose: { tools: false, memory: false, system: false, thinking: false },
});
export type TuiConfig = z.infer<typeof TuiConfigSchema>;

// Mobile PWA display knobs. Reduced-surface counterpart to TuiConfig:
// the mobile chat surface is minimal by design (chat-only), and the
// tool/memory rows that desktop +TUI default-on are default-off here
// to keep screen real-estate for the conversation. Operators can flip
// them on per-deployment in config.yaml if they prefer the verbose
// view on phone too.
export const MobileConfigSchema = z.object({
  show: z.object({
    /** Where the phone's tools switch starts for a chat agent's
     *  session (the activity card, docs/mobile.md "Tool activity").
     *  Builders always start on; the person's choice per session on
     *  the phone wins. */
    tools: z.boolean().default(false),
    /** Where the phone's memory switch starts: the line naming the
     *  notes recalled for a turn (docs/mobile.md "Recalled notes").
     *  The person's choice per session on the phone wins. */
    memory: z.boolean().default(false),
  }).default({ tools: false, memory: false }),
}).default({
  show: { tools: false, memory: false },
});

/**
 * Soft budgets for the static prompt text — warnings only, nothing is
 * ever truncated. Surfaced as counters in the web Team and Agent
 * windows and by `somora team check`, so an operator notices when a
 * persona or the team block grows into a biography. Hot: read per
 * request, no restart.
 */
export const PromptBudgetsSchema = z
  .object({
    /** The rendered "# Your team" block per agent. */
    teamBlockChars: z.number().int().min(500).default(3000),
    /** Each of AGENTS.md / SOUL.md / USER.md. */
    personaFileChars: z.number().int().min(500).default(8000),
    /** The three persona files together. */
    personaTotalChars: z.number().int().min(1000).default(14000),
  })
  .default({ teamBlockChars: 3000, personaFileChars: 8000, personaTotalChars: 14000 });
export type PromptBudgetsConfig = z.infer<typeof PromptBudgetsSchema>;
export type MobileConfig = z.infer<typeof MobileConfigSchema>;

// Vision/multimodal worker config. Two tools route through this:
//   - file_read polymorph (for the active main model, when it has the
//     right capability — content blocks land directly in main context)
//   - analyze_file (always dispatches to a separate worker model via
//     openai-compatible API, returns the worker's text description)
//
// `worker` is the default for both image and PDF dispatch. `pdfWorker`
// is an optional override for PDF specifically (use case: cheap haiku
// for image triage but a stronger model for PDF reasoning, à la
// OpenClaw's `pdfModel ≠ imageModel` distinction). When unset, PDF
// falls back to `worker`. When `worker` itself is unset, analyze_file
// returns a clear error at call time — no silent degradation.
//
// v1 constraint: workers must be openai-compatible (proxied via
// openrouter etc. for Claude). Direct Anthropic SDK as worker is
// future work — same constraint as Dream-Mode. See
// `private/skills-design.md` and the dream-mode docs for the rationale.
/**
 * One worker, or an ordered list of them. A list is tried front to
 * back and the first one that answers wins.
 *
 * Why a list at all: a locally hosted worker is the cheap and private
 * choice, but a GPU box runs one profile at a time — switch the profile
 * and that model is simply not loaded any more. With a single value,
 * `analyze_file` is then broken for every agent at once, and quietly:
 * the agent finds out by failing. The last entry is meant to be
 * something externally hosted that is always there.
 *
 * A plain string stays valid and means a one-element list.
 */
const WorkerRefSchema = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

export const VisionConfigSchema = z
  .object({
    /** Worker(s) for image + PDF analysis, `<provider>/<modelId>` each.
     *  A worker MUST have `image` capability. A PDF goes to a worker
     *  with `pdf` as the document, to one with only `image` as page
     *  images (first 20 pages). Entries that
     *  lack the needed capability are skipped, not fatal — the point of
     *  a chain is that it survives one entry being unusable. */
    worker: WorkerRefSchema.optional(),
    /** Override for PDF dispatch only. When unset, PDF uses `worker`.
     *  Use case: images to a cheap or local worker, PDFs to a model
     *  that reads the document itself (its text, not only page
     *  pictures) — better for long or text-heavy PDFs. */
    pdfWorker: WorkerRefSchema.optional(),
    /** Per-attempt budget. A worker that hasn't answered by then counts
     *  as down and the chain moves on. Generous by default because a
     *  local vision model describing a large image legitimately takes
     *  tens of seconds. */
    timeoutMs: z.number().int().positive().default(60_000),
    /** Budget for the WHOLE chain, not one attempt. Without it a chain
     *  of four workers can spend four times `timeoutMs` before the tool
     *  gives up — measured 176 s for one screenshot, with the caller
     *  and the user waiting (2026-09-08 report). Each attempt gets
     *  whatever is left, so the last worker is not started at all when
     *  it could not finish in time. */
    totalBudgetMs: z.number().int().positive().default(90_000),
    /** Output cap for a vision answer, overriding the worker model's
     *  own `maxTokens`. A chat model's cap (16k and up) lets a
     *  reasoning worker think its way past the timeout while writing a
     *  caption. Raise it when you ask workers for long transcriptions. */
    maxOutputTokens: z.number().int().positive().default(1_500),
    /** How long a failed worker is skipped before being tried again.
     *  Without this, every single call pays the full timeout of a
     *  worker that is down for the rest of the afternoon. 0 disables
     *  the memory. */
    healthCacheMs: z.number().int().min(0).default(60_000),
    /** Cooldown after a TIMEOUT specifically. A worker that answers too
     *  slowly is not the same as one that is gone: it may be loading a
     *  model, or the picture may have been unusually large. Shorter by
     *  default so a slow answer does not sideline a good worker for a
     *  full minute. 0 means no cooldown for timeouts. */
    timeoutCooldownMs: z.number().int().min(0).default(10_000),
  })
  .default({ timeoutMs: 60_000, healthCacheMs: 60_000, totalBudgetMs: 90_000, maxOutputTokens: 1_500, timeoutCooldownMs: 10_000 });

/** Normalise either accepted shape into the list the runtime walks. */
export function workerChain(ref: string | string[] | undefined): string[] {
  if (!ref) return [];
  return Array.isArray(ref) ? ref : [ref];
}
export type VisionConfig = z.infer<typeof VisionConfigSchema>;

// Speech-to-Text config. Standalone (not in providers.X.models) so the
// STT model never leaks into chat-model pickers, agent-config validation,
// or `/v1/models` — STT is a separate service surface, not "another
// model to pick". The web mic button POSTs audio to `/stt/transcribe`,
// somora forwards multipart to `providers[stt.provider].baseUrl +
// /audio/transcriptions` (OpenAI-compatible STT endpoint, supported by
// oMLX, faster-whisper-server, OpenAI itself, etc.).
export const SttConfigSchema = z
  .object({
    /** Master toggle. When false (or block omitted), the /stt/transcribe
     *  endpoint returns 503 and the web mic button auto-hides. */
    enabled: z.boolean().default(false),
    /** Name of an existing entry in `providers`. Reuses its baseUrl +
     *  apiKey so connection details aren't duplicated. Provider must be
     *  `openai-compatible` engine. */
    provider: z.string().min(1),
    /** Model id passed in the `model` field of the multipart request
     *  (e.g. `mlx-community/whisper-large-v3-turbo`). Whatever string
     *  the upstream STT server expects. */
    model: z.string().min(1),
    /** Optional default language hint (ISO 639-1: `de`, `en`, …). Whisper
     *  auto-detects without it, but a hint cuts latency and prevents
     *  language confusion on short utterances. */
    language: z.string().min(2).max(8).optional(),
  })
  .optional();
export type SttConfig = z.infer<typeof SttConfigSchema>;

// Text-to-Speech config. Mirror-image of STT: somora proxies a
// client-issued `text → audio` request to an OpenAI-compatible TTS
// endpoint (oMLX, fish-audio, etc), caches the result, and serves
// it back as audio bytes. Same as STT, the TTS model is NOT listed
// in providers.X.models — it's a separate service surface, not "a
// chat model to pick".
//
// Auto-TTS gating: the run-turn pipeline generates an
// `assistant_audio` artifact only when ALL of (1) tts.enabled,
// (2) the user message arrived via STT (input.modality === 'voice'),
// (3) the client requested autoPlayRequested=true with that turn,
// and (4) the assistant text passes the speech-sanitizer all hold.
// Otherwise the chat behaves text-only.
//
// `/voice/turn` is independent of the auto-TTS gate: it's a
// dedicated audio-in → audio-out endpoint that always generates TTS.
export const TtsClientPolicySchema = z.object({
  /** Default for the per-session "auto-play voice replies" toggle. */
  autoPlayVoiceReplies: z.boolean().default(false),
  /** If false, the per-session toggle is hidden in the UI and the
   *  default is forced. Use for kiosk-style installs. */
  allowUserOverride: z.boolean().default(true),
});
export type TtsClientPolicy = z.infer<typeof TtsClientPolicySchema>;

// ─────────────────────────────────────────────────────────────────────
// Realtime voice (docs: private/realtime-voice-design.md)
//
// A standing, interruptible audio connection to a realtime model that
// TALKS, while the real somora agent still does the work. Deliberately
// separate from `stt`/`tts`: those turn one recording into one answer,
// which is the thing this exists to replace.
//
// The provider decides the protocol — OpenAI's realtime API and
// Google's BidiGenerateContent share no wire format (verified
// 2026-09-11), and OpenRouter cannot carry either — so this block names
// a provider and an adapter handles the rest.
export const RealtimeVoiceConfigSchema = z
  .object({
    /** Master toggle. Off (or omitted) means: routes answer 503, the
     *  /web tile is not rendered, no agent is callable. */
    enabled: z.boolean().default(false),
    /**
     * Which adapter, and therefore which protocol.
     *
     * `openai` and `local` are the SAME adapter: one talks to OpenAI,
     * the other to a service of your own that speaks the same session
     * and event language, named by `url` (required for `local`). A
     * second implementation of a protocol we already speak would drift
     * from this one within a week. `google` has no adapter yet — its
     * realtime API speaks something else entirely.
     */
    provider: z.enum(['openai', 'google', 'local']).default('openai'),
    /** Provider model id — never guessed, always configured. */
    model: z.string().min(1),
    /** Where the adapter reads its credential. A FILE, not the key
     *  itself: a long-lived realtime key is the one secret that buys
     *  minutes of billed audio, and config.yaml is read by more eyes
     *  than a 600 file. */
    apiKeyFile: z.string().min(1).optional(),
    /**
     * Where the adapter connects. Optional: each adapter knows its own
     * service, and the OpenAI one defaults to
     * `wss://api.openai.com/v1/realtime`.
     *
     * Set it to point the SAME adapter at a different service that
     * speaks the same protocol — a local realtime server being the
     * reason this exists. The model id is appended as a query
     * parameter, as OpenAI expects it; a service that does not care can
     * ignore it. `ws://` is accepted so a service on localhost needs no
     * certificate; anything else must be `wss://`.
     */
    url: z
      .string()
      .min(1)
      .refine((u) => /^wss?:\/\//.test(u), {
        message: 'realtimeVoice.url must start with wss:// or ws://',
      })
      .optional(),
    /** Retired: accepted so an older file still loads, never read;
     *  somora warns at start (src/server/index.ts). The key comes from
     *  apiKeyFile; audio always goes browser → somora → provider. */
    provider_ref: z.string().min(1).optional(),
    transport: z.enum(['webrtc', 'websocket']).optional(),
    /** Voice used when an agent names none. Provider-specific id. */
    defaultVoice: z.string().min(1).default('alloy'),
    /** How hard the voice self is held to asking the real agent before
     *  answering anything of substance. `always` is the honest default
     *  for a system whose whole point is that the AGENT knows things. */
    consultPolicy: z.enum(['auto', 'substantive', 'always']).default('always'),
    /**
     * How long a spoken question waits on the agent. A conversation
     * cannot wait on a build (live 2026-09-11): the consult waits
     * `lockPatienceMs` for the session lock, then `answerPatienceMs`
     * for the answer. Past either the work keeps running and lands in
     * the session; the voice gets a status it can say out loud. The
     * two constants moved here 2026-09-13 unchanged.
     */
    consult: z
      .object({
        /** How long a spoken question waits for its answer before the
         *  call moves on (2026-09-13): the consult is queued like any
         *  turn and waits this long in total — for the session and for
         *  the answer. Past it the voice says it handed the request
         *  over and keeps talking; the answer is read out when it
         *  lands, or fetched when the user asks. */
        quickAnswerMs: z.number().int().min(1_000).max(120_000).default(8_000),
        /** Retired 2026-09-13 in favour of quickAnswerMs; read, warned
         *  about, ignored. */
        lockPatienceMs: z.number().int().optional(),
        answerPatienceMs: z.number().int().optional(),
      })
      .default({ quickAnswerMs: 8_000 }),
    /** Hard stop for one call. The meter runs while nobody speaks, so
     *  an open tab is a standing bill. */
    maxCallMinutes: z.number().int().min(1).max(180).default(20),
    /** Keep what was said in a call as one folded record in the session,
     *  for reading back and debugging. Shown in the chat, never part of
     *  the agent's context, memory or dreams. */
    keepTranscript: z.boolean().default(true),
    /** Switching agent mid-call (a second tool). Off until the basic
     *  call has proven itself. */
    allowAgentSwitch: z.boolean().default(false),
    /**
     * How easily the model lets itself be interrupted.
     *
     * Talking over it was hard in practice (the operator, 2026-09-12): the
     * provider decides an interruption has happened from its own voice
     * activity detection, and its defaults are tuned for a caller who
     * waits politely. Lower `threshold` reacts to quieter speech,
     * shorter `prefixPaddingMs` reacts sooner, shorter
     * `silenceDurationMs` ends YOUR turn sooner (that is the pause
     * before the model answers).
     */
    turnDetection: z
      .object({
        threshold: z.number().min(0).max(1).default(0.4),
        prefixPaddingMs: z.number().int().min(0).max(2_000).default(200),
        silenceDurationMs: z.number().int().min(100).max(5_000).default(420),
      })
      .default({ threshold: 0.4, prefixPaddingMs: 200, silenceDurationMs: 420 }),
  })
  .optional();
export type RealtimeVoiceConfig = z.infer<typeof RealtimeVoiceConfigSchema>;

export const TtsConfigSchema = z
  .object({
    /** Master toggle. When false (or block omitted), /tts/* returns
     *  503 and play-buttons stay hidden client-side. */
    enabled: z.boolean().default(false),
    /** Name of an existing entry in `providers`. Reuses its baseUrl +
     *  apiKey. Provider engine must be `openai-compatible`. */
    provider: z.string().min(1),
    /** Model id passed in the OpenAI-compatible /v1/audio/speech call.
     *  Whatever string the upstream expects (e.g. `fish-audio-s2-pro-8bit`). */
    model: z.string().min(1),
    /** Optional voice/speaker selector. Forwarded to the upstream as
     *  `voice`. Provider-specific; omit if your model uses one.
     *  Note: many open-source TTS engines (incl. mlx-audio's fish-s2-pro
     *  adapter) ignore this field — see `textPrefix` / `agentVoices`
     *  for an inline-prefix mechanism that works with such engines. */
    voice: z.string().min(1).optional(),
    /** Optional default language hint (ISO 639-1). Forwarded as `language`. */
    language: z.string().min(2).max(8).optional(),
    /** Optional text-prefix prepended to EVERY synthesize input. Used
     *  to inline speaker / emotion / style tags that the engine reads
     *  as part of the text. Example for Fish Audio S2 Pro on mlx-audio:
     *    textPrefix: "<|speaker:0|>"
     *  Acts as the fallback when an agent doesn't have its own override
     *  in `agentVoices`. */
    textPrefix: z.string().optional(),
    /** Optional per-agent text-prefix overrides. Key = agent name (e.g.
     *  "nova", "ada"); value = the prefix string to prepend to the
     *  synthesize input when somora is generating audio FOR that agent.
     *  Lookup order at synth time:
     *    1. agentVoices[<agent>]  →  use it
     *    2. else textPrefix       →  use it
     *    3. else no prefix
     *  The prefix flows into the cache-key, so different speakers get
     *  different cached audio files for the same reply text. */
    agentVoices: z
      .record(
        z.string().regex(/^[A-Za-z0-9_-]+$/, 'agent name must match [A-Za-z0-9_-]+'),
        z.string(),
      )
      .default({}),
    /** Cache settings for generated audio. */
    cache: z
      .object({
        /** Days a cached audio file lingers after creation. 0 disables
         *  GC entirely (manual cleanup only). */
        retentionDays: z.number().int().min(0).max(3650).default(7),
        /** Hard cap on the cache directory size. Older files evicted
         *  first when exceeded. */
        maxSizeMB: z.number().int().min(1).default(500),
      })
      .default({ retentionDays: 7, maxSizeMB: 500 }),
    /** Optional re-encode pipeline. When enabled, somora can serve
     *  opus/m4a on top of the upstream's native WAV via ffmpeg. */
    reencode: z
      .object({
        enabled: z.boolean().default(true),
        opusBitrateKbps: z.number().int().min(8).max(256).default(24),
      })
      .default({ enabled: true, opusBitrateKbps: 24 }),
    /** Per-client defaults for the auto-play feature. The web + mobile
     *  PWA clients read this on first session-open to seed their
     *  per-session localStorage toggle. */
    clients: z
      .object({
        web: TtsClientPolicySchema.default({
          autoPlayVoiceReplies: false,
          allowUserOverride: true,
        }),
        mobile: TtsClientPolicySchema.default({
          autoPlayVoiceReplies: false,
          allowUserOverride: true,
        }),
      })
      .default({
        web: { autoPlayVoiceReplies: false, allowUserOverride: true },
        mobile: { autoPlayVoiceReplies: false, allowUserOverride: true },
      }),
  })
  .optional();
export type TtsConfig = z.infer<typeof TtsConfigSchema>;

// Image generation. Same standalone shape as stt/tts and for the same
// reason: an image model is a separate service surface, not "another
// chat model to pick". Listing them in providers.X.models would leak
// them into model pickers, persona validation and /v1/models, where
// they'd be selectable as a conversation model and fail on the first
// turn.
//
// Wire target is the OpenAI-shaped image endpoint (`POST <baseUrl>/images`
// — OpenRouter's /api/v1/images, OpenAI's /v1/images/generations). The
// chat.completions + `modalities: ["image"]` route is deliberately NOT
// supported: it has no structured spec fields, so aspect ratio and
// resolution would degrade to prose inside the prompt.
//
// Spec validation is capability-driven, not hardcoded — see
// src/imagegen/capabilities.ts. Allowed values differ per model (grok
// renders 1K/2K only, others do 512/4K), so the truth comes from the
// provider's model catalog at runtime, with `allow` below as the
// offline override.
export const ImageSpecDefaultsSchema = z
  .object({
    resolution: z.string().min(1).optional(),
    aspect_ratio: z.string().min(1).optional(),
    /** Explicit pixels (`1024x1024`). Some endpoints size images this
     *  way and have no `resolution` tier at all, so it has to be
     *  settable as a default like any other spec. */
    size: z.string().min(1).optional(),
    /** Sampling knobs, for backends that expose them. Defaults belong
     *  to the model, so setting one here is for the rare case where an
     *  operator wants a different house style than the model ships. */
    steps: z.number().int().positive().optional(),
    cfg: z.number().optional(),
    guidance: z.number().optional(),
    quality: z.string().min(1).optional(),
    output_format: z.string().min(1).optional(),
    background: z.string().min(1).optional(),
  })
  .strict()
  .default({});
export type ImageSpecDefaults = z.infer<typeof ImageSpecDefaultsSchema>;

/**
 * A parameter described in config, in the same form a provider catalog
 * uses under `supported_parameters` — for a provider that publishes no
 * catalog. `enum` takes one of `values`, `range` a number from `min` to
 * `max`; `default` and `note` are shown to whoever picks a value.
 */
export const ParamInfoSchema = z
  .object({
    type: z.string().min(1).optional(),
    values: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    note: z.string().min(1).optional(),
  })
  .strict();

export const ImageModelSchema = z.object({
  /** Short handle used by the tool's `model` arg and the UI picker.
   *  Deliberately NOT the wire id — agents and humans shouldn't have to
   *  type `x-ai/grok-imagine-image-2.0` to pick a model. */
  name: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, 'image model name must match [A-Za-z0-9_-]+'),
  /** Name of an existing entry in `providers`. Reuses its baseUrl +
   *  apiKey. Provider engine must be `openai-compatible`. */
  provider: z.string().min(1),
  /** Model id sent in the request's `model` field. */
  model: z.string().min(1),
  /** Human-readable label for the UI picker. Falls back to `name`. */
  label: z.string().min(1).optional(),
  /** Path appended to the provider's baseUrl. Defaults to `/images`
   *  (OpenRouter). OpenAI direct wants `/images/generations`, and a
   *  local server may sit anywhere — hence configurable rather than
   *  guessed from the hostname. */
  endpoint: z.string().min(1).default('/images'),
  /**
   * Which request dialect this endpoint speaks. Only matters once
   * reference images are involved — plain generation is the same JSON
   * POST everywhere:
   *
   *   openrouter — references ride as base64 in an `input_references`
   *                array on the same JSON body.
   *   openai     — references make it a DIFFERENT request: multipart
   *                to the edit endpoint, one `image[]` part per file.
   *                This is what OpenAI itself accepts and what LiteLLM
   *                passes through to a local image backend.
   *
   * There is no autodetection. A wrong guess here fails at the worst
   * possible moment (after the user waited for a render), and the
   * operator configuring the model knows the answer.
   */
  wire: z.enum(['openrouter', 'openai']).default('openrouter'),
  /** Path for the reference-image (edit) request, appended to baseUrl.
   *  `wire: openai` only. Defaults to the OpenAI/LiteLLM path. */
  editEndpoint: z.string().min(1).default('/images/edits'),
  /**
   * Handle of another image model to try when this one is UNAVAILABLE.
   * Chains: the fallback may name a fallback of its own.
   *
   * Availability only — a rejected spec value or an empty prompt is the
   * caller's mistake and the next model would reject it too (or worse,
   * quietly accept and ignore it). Only an unreachable, timing-out or
   * server-erroring endpoint moves the request along.
   *
   * The case this exists for: image models live on a GPU box that runs
   * one profile at a time, so "the model is configured" and "the model
   * is loaded right now" are different questions, and the endpoint
   * answers the second one with a 503.
   */
  fallback: z.string().min(1).optional(),
  /**
   * How a request reaches the endpoint:
   *
   *   sync — one request that waits for the image (OpenAI's image API).
   *   jobs — create a job, ask for its status until it is done, then
   *          fetch the image. Survives a proxy that closes long
   *          requests (Cloudflare: 100 s) while the endpoint waits for
   *          a busy GPU.
   *
   * Unset → the provider's catalog decides (an `async` block on the
   * model's entry turns jobs on), otherwise sync. The create body is the
   * same one the sync request carries; only the URL changes.
   */
  lifecycle: z.enum(['sync', 'jobs']).optional(),
  /**
   * The three job paths, appended to baseUrl. `{id}` in status/content
   * is replaced by the job id; without it the id is appended, so
   * `/img/status?id=` and `/jobs/` both work. Overrides the catalog's
   * `async` block; required for `lifecycle: jobs` when the catalog has
   * none.
   */
  jobs: z
    .object({ create: z.string().min(1), status: z.string().min(1), content: z.string().min(1) })
    .strict()
    .optional(),
  /** How long a job may take before somora stops waiting. Defaults to
   *  imageGen.jobTimeoutMs. */
  jobTimeoutMs: z.number().int().min(5_000).max(3_600_000).optional(),
  /** Path for the model-capability catalog, appended to baseUrl.
   *  Defaults to `/images/models` (OpenRouter). Set to null when the
   *  provider has none — validation then falls back to `allow`, or to
   *  permissive if that's unset too. */
  capabilitiesEndpoint: z.string().min(1).nullable().default('/images/models'),
  /** Specs applied when the caller omits them. Validated against the
   *  model's real capabilities like any other spec — a stale default
   *  surfaces as a startup-time warning, not a runtime surprise. */
  defaults: ImageSpecDefaultsSchema,
  /** Offline capability override. Set this when the provider has no
   *  discoverable model catalog (a local image server) or when its
   *  catalog is wrong. Takes precedence over discovery. */
  allow: z
    .object({
      // One entry per ENUMERABLE_SPEC_FIELDS (src/imagegen/types.ts).
      // The two lists have to be kept in step by hand; `background`
      // was missing here and silently ignored, which is the whole
      // reason this block is `.strict()` below.
      resolution: z.array(z.string().min(1)).optional(),
      aspect_ratio: z.array(z.string().min(1)).optional(),
      size: z.array(z.string().min(1)).optional(),
      quality: z.array(z.string().min(1)).optional(),
      output_format: z.array(z.string().min(1)).optional(),
      background: z.array(z.string().min(1)).optional(),
      /**
       * The complete set of parameter names this model accepts. Same
       * meaning as a catalog's published list: present ⇒ authoritative,
       * and a field missing from it is rejected before a request goes
       * out. Absent ⇒ unknown, and everything is let through.
       *
       * This is the only way to get that guarantee out of a provider
       * with no model catalog. Without it, a field the endpoint doesn't
       * read is simply ignored on the far side and the caller gets an
       * image that quietly disregards what was asked for.
       */
      supported: z.array(z.string().min(1)).min(1).optional(),
      maxN: z.number().int().min(1).max(10).optional(),
      maxReferences: z.number().int().min(0).max(16).optional(),
      /** Per parameter: kind, values or range, default, help text —
       *  what a catalog's `supported_parameters` says. Drives the check,
       *  image_models and the web form. */
      parameters: z.record(z.string(), ParamInfoSchema).optional(),
    })
    // Strict on purpose: a stray or misspelled key here would be
    // dropped without a word, and the operator would be looking at a
    // restriction that does nothing.
    .strict()
    .optional(),
});
export type ImageModel = z.infer<typeof ImageModelSchema>;

export const ImageGenConfigSchema = z
  .object({
    /** Master toggle. When false (or block omitted), the image tools
     *  stay unavailable, /images/* returns 503 and the desktop tile
     *  auto-hides — same gate shape as wiki/tts. */
    enabled: z.boolean().default(false),
    /** Canonical destination for EVERY generated image, regardless of
     *  which agent triggered it. Deliberately absolute rather than
     *  workspace-relative: the gallery and the file-serving route index
     *  one directory, and a per-agent workspace would scatter images
     *  across several. A caller-supplied destination gets a hardlink on
     *  top (see src/imagegen/store.ts), not a second copy. */
    outputDir: z.string().min(1).default('~/somoraworkspace/images'),
    /** Bucket files into `<outputDir>/YYYY-MM/`. Off by default —
     *  nesting only starts paying off in the hundreds, and filenames
     *  already sort chronologically. */
    monthlyFolders: z.boolean().default(false),
    /** Cost brake. Counts images (not calls) generated within one turn;
     *  the tool refuses past this and tells the agent to ask its human.
     *  Without it, an agent with imageReview: always that keeps
     *  "improving" the result bills real money in a loop. */
    maxImagesPerTurn: z.number().int().min(1).max(100).default(5),
    /** Wall-clock cap for one upstream request. Image models are slow —
     *  a 4K render legitimately takes minutes, so this sits far above
     *  the usual HTTP timeouts. */
    timeoutMs: z.number().int().min(5_000).max(1_800_000).default(300_000),
    /** Wall-clock cap for one image JOB (`lifecycle: jobs`), from create
     *  to the finished file. Longer than timeoutMs because no proxy limit
     *  applies to the short status calls, and a job may wait for a GPU
     *  that is busy rendering a video. */
    jobTimeoutMs: z.number().int().min(5_000).max(3_600_000).default(900_000),
    /** Configured image models. First entry is the default when a
     *  caller omits `model`. */
    models: z.array(ImageModelSchema).min(1),
  })
  .optional();
export type ImageGenConfig = z.infer<typeof ImageGenConfigSchema>;

// Decision models (docs/decisions.md): models that answer typed questions
// about supplied state — yes/no probabilities, a choice, a position on a
// scale — instead of writing text. Spoken to over the System One API
// (`POST <baseUrl>/v1/systemone`, Jev-style); checked against Clef.
// Standalone block like imageGen: these are not chat models and must
// never be picked as one.
export const DecisionModelSchema = z.object({
  /** Short handle; `decisions.model` names the one in use. */
  name: z.string().regex(/^[A-Za-z0-9_-]+$/, 'decision model name must match [A-Za-z0-9_-]+'),
  /** Server root; the request goes to `<baseUrl>/v1/systemone`. */
  baseUrl: z.string().url(),
  /** Sent as `Authorization: Bearer <apiKey>`. Leave out for a local
   *  server without authentication. */
  apiKey: z.string().min(1).optional(),
  /** Sent as the request's `model` field. */
  model: z.string().min(1),
  /** OUR input limit in tokens. When the server reports a lower one
   *  (`GET <baseUrl>/v1/models` → max_input_tokens), that one applies.
   *  Without it, the server's value is used. */
  maxInputTokens: z.number().int().positive().optional(),
  /** `image`: the model reads images sent with the state. */
  capabilities: z.array(z.enum(['text', 'image'])).default(['text']),
  /** Wall-clock cap for one request. Long inputs and images take tens
   *  of seconds and queue behind each other (measured on Clef 2026-10-08:
   *  four images plus ~30k tokens 19 s, ~60k tokens 24 s). */
  timeoutMs: z.number().int().min(5_000).max(600_000).default(90_000),
});
export type DecisionModel = z.infer<typeof DecisionModelSchema>;

export const DecisionsConfigSchema = z
  .object({
    /** The model the decision_evaluate tool uses; empty or missing turns
     *  the tool off. */
    model: z.string().default(''),
    models: z.array(DecisionModelSchema).default([]),
  })
  .superRefine((d, ctx) => {
    const names = d.models.map((m) => m.name);
    const dupe = names.find((n, i) => names.indexOf(n) !== i);
    if (dupe) ctx.addIssue({ code: 'custom', path: ['models'], message: `decision model name '${dupe}' is used twice` });
    if (d.model && !names.includes(d.model)) {
      ctx.addIssue({ code: 'custom', path: ['model'], message: `decisions.model '${d.model}' is not one of decisions.models (${names.join(', ') || 'none configured'})` });
    }
  })
  .default({ model: '', models: [] });
export type DecisionsConfig = z.infer<typeof DecisionsConfigSchema>;

/** The decision model in use, or null when the tool is off. */
export function activeDecisionModel(config: { decisions?: DecisionsConfig }): DecisionModel | null {
  const d = config.decisions;
  if (!d?.model) return null;
  return d.models.find((m) => m.name === d.model) ?? null;
}

// Video generation. Same standalone shape as imageGen and for the same
// reason, plus one that is specific to video: a render takes minutes on
// a GPU, so these models must never be reachable as a conversation
// model by accident.
//
// The lifecycle is what separates video from images: create a job, poll
// it, then download the result. That is three requests instead of one,
// and every provider spells them differently — hence `wire`.
export const VideoWireSchema = z.enum(['openai', 'passthrough', 'veo']);
export type VideoWire = z.infer<typeof VideoWireSchema>;

/** What an input file IS for a video render, independent of how any
 *  provider names it (docs/videogen.md, "Media inputs"). The dialect, the
 *  provider's catalog or the model's `media` block turns a type into a
 *  field name. */
export const VideoMediaTypeSchema = z.enum([
  'first_frame',
  'last_frame',
  'reference_image',
  'reference_video',
  'input_video',
  'character_image',
  'keyframe_image',
  'keyframe_video',
  'reference_audio',
]);
export type VideoMediaType = z.infer<typeof VideoMediaTypeSchema>;

/** How one media type goes on the wire for one model. */
export const VideoMediaFieldSchema = z
  .object({
    /** Field name. With `transport: json` a dotted path nests it
     *  (`input.video_url`). */
    field: z.string().min(1),
    /** How many files of this type the model takes. */
    max: z.number().int().min(0).max(64).optional(),
    /** How many it needs; a render without them is refused. */
    min: z.number().int().min(0).max(64).optional(),
    /** Longest video or audio of this type, in seconds. */
    maxSeconds: z.number().positive().optional(),
    /** Shortest video or audio of this type, in seconds. */
    minSeconds: z.number().positive().optional(),
    /** JSON only: send a list even for a single file. */
    array: z.boolean().optional(),
    /** JSON only: each file becomes an object in a list at `field`,
     *  with the file under `url` (a dotted path nests it:
     *  `image_url.url`) and, for keyframes, its time under `seconds` or,
     *  converted with the model's `fps`, as a frame number under `frame`.
     *  `strength` names the key for an optional strength. `const` adds
     *  fixed fields to every object (`{type: image_url, frame_type:
     *  first_frame}`). Several types may share one `field`: their
     *  objects go into the same list, each in its own type's form. */
    item: z
      .object({
        url: z.string().min(1),
        seconds: z.string().min(1).optional(),
        frame: z.string().min(1).optional(),
        strength: z.string().min(1).optional(),
        const: z.record(z.string().min(1), z.union([z.string(), z.number(), z.boolean()])).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type VideoMediaField = z.infer<typeof VideoMediaFieldSchema>;

export const VideoModelSchema = z.object({
  /** Short handle used by the tool's `model` arg and the UI picker. */
  name: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, 'video model name must match [A-Za-z0-9_-]+'),
  /** Name of an existing entry in `providers`. Reuses its baseUrl +
   *  apiKey. Provider engine must be `openai-compatible`. */
  provider: z.string().min(1),
  /** Model id sent in the request's `model` field. */
  model: z.string().min(1),
  label: z.string().min(1).optional(),
  /**
   * Which lifecycle dialect this endpoint speaks. All three do the same
   * three things; they differ in where the job id lives and what the
   * status field is called.
   *
   *   openai      — POST /videos, GET /videos/{id},
   *                 GET /videos/{id}/content?variant=…   (id in the PATH)
   *   passthrough — POST /vid/create, GET /vid/status?id=,
   *                 GET /vid/content?id=&variant=…       (id in the QUERY)
   *                 The shape a proxy can forward without rewriting
   *                 paths, which is why a router in front of a local
   *                 backend ends up here.
   *   veo         — Google Vertex AI: predictLongRunning returns an
   *                 OPERATION NAME rather than a job id, polling asks
   *                 whether the operation is `done`, and the result
   *                 arrives as a GCS URI or inline bytes rather than
   *                 from a content endpoint.
   *
   * NOTE ON `veo`: implemented against Google's published shape but NOT
   * yet verified against a live endpoint — somora has had no Vertex
   * access to test with. Treat it as a prepared seam: the structure is
   * here so adding Veo is a config entry rather than a refactor, but do
   * not assume it works until someone has run it once. Every other
   * dialect in this file was measured against a real endpoint before
   * being called done.
   */
  wire: VideoWireSchema.default('openai'),
  /** Path that creates a job, appended to the provider's baseUrl. */
  createEndpoint: z.string().min(1).optional(),
  /** Path that reports job state. */
  statusEndpoint: z.string().min(1).optional(),
  /** Path that yields the finished bytes. */
  contentEndpoint: z.string().min(1).optional(),
  /** Model catalog, appended to baseUrl. Null when the provider has
   *  none — OpenAI publishes no video catalog, so `allow` is the truth
   *  there. */
  capabilitiesEndpoint: z.string().min(1).nullable().default(null),
  /** Specs applied when the caller omits them. */
  defaults: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  /**
   * Field names per input media type, for a model whose provider names
   * them differently from the dialect's published format, or publishes
   * no catalog. Wins over the catalog's `accepted_media` for the types it
   * names. Example for a provider that takes JSON with URLs or data URIs:
   *   media: { input_video: { field: video_url }, character_image: { field: image_url } }
   *   transport: json
   */
  media: z.partialRecord(VideoMediaTypeSchema, VideoMediaFieldSchema).optional(),
  /** How input files travel: as multipart file parts, or inside a JSON
   *  body as `data:` URIs. Default: what the dialect publishes (multipart
   *  for `openai` and `passthrough`; `veo` always uses its own JSON). */
  transport: z.enum(['multipart', 'json']).optional(),
  /** Frames per second, for keyframes whose field takes a frame number.
   *  Read from the catalog's `fps` when there is one. */
  fps: z.number().positive().optional(),
  /** This model's own limit for one render, instead of
   *  `videoGen.jobTimeoutMs` — for a model far slower than the rest, such
   *  as one that turns a minute of input video into an hour of work. */
  jobTimeoutMs: z.number().int().positive().optional(),
  /** Offline capability override — same meaning as imageGen's. */
  allow: z
    .object({
      supported: z.array(z.string().min(1)).min(1).optional(),
      /** Content variants this provider serves. `thumbnail` is what
       *  lets a gallery show a frame and an agent judge its own output
       *  through analyze_file. */
      variants: z.array(z.string().min(1)).min(1).optional(),
      aspect_ratio: z.array(z.string().min(1)).optional(),
      size: z.array(z.string().min(1)).optional(),
      maxSeconds: z.number().positive().optional(),
      maxReferences: z.number().int().min(0).max(4).optional(),
      /** Per parameter: kind, values or range, default, help text —
       *  what a catalog's `supported_parameters` says. Drives the check,
       *  video_models and the web form. */
      parameters: z.record(z.string(), ParamInfoSchema).optional(),
    })
    .strict()
    .optional(),
  /** Handle of another video model to try when this one is unavailable.
   *  Availability only, exactly as for images. */
  fallback: z.string().min(1).optional(),
});
export type VideoModel = z.infer<typeof VideoModelSchema>;

export const VideoGenConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    outputDir: z.string().min(1).default('~/somoraworkspace/videos'),
    monthlyFolders: z.boolean().default(false),
    /**
     * How many renders somora keeps in flight across ALL agents.
     * Global on purpose: a GPU is a shared resource and a per-agent
     * budget would let four agents occupy twelve slots. When the cap is
     * reached the next caller is turned away with a clear message
     * rather than queued — waiting silently for an unknown number of
     * minutes is worse than being told to come back.
     */
    maxConcurrent: z.number().int().min(1).max(32).default(4),
    /** How often a running job is polled. */
    pollIntervalMs: z.number().int().min(1000).default(8000),
    /** A job that hasn't finished by then is given up on. Renders run
     *  minutes, and a stuck job would otherwise hold a slot forever. */
    jobTimeoutMs: z.number().int().positive().default(45 * 60_000),
    /** Per-request budget for create/status/content calls themselves —
     *  not for the render, which is what the job timeout covers. */
    requestTimeoutMs: z.number().int().positive().default(120_000),
    models: z.array(VideoModelSchema).min(1),
  })
  .optional();
export type VideoGenConfig = z.infer<typeof VideoGenConfigSchema>;

/** Resolve a video-model handle to its config entry + provider. */
export function resolveVideoModel(
  config: Config,
  name?: string,
): { entry: VideoModel; provider: Provider; providerName: string } | null {
  const models = config.videoGen?.models;
  if (!models || models.length === 0) return null;
  const entry = name ? models.find((m) => m.name === name) : models[0];
  if (!entry) return null;
  const provider = config.providers[entry.provider];
  if (!provider) return null;
  return { entry, provider, providerName: entry.provider };
}

/** Resolve an image-model handle to its config entry + provider.
 *  Returns null for unknown handles so callers can produce an error
 *  that lists what IS configured. */
export function resolveImageModel(
  config: Config,
  name?: string,
): { entry: ImageModel; provider: Provider; providerName: string } | null {
  const models = config.imageGen?.models;
  if (!models || models.length === 0) return null;
  const entry = name ? models.find((m) => m.name === name) : models[0];
  if (!entry) return null;
  const provider = config.providers[entry.provider];
  if (!provider) return null;
  return { entry, provider, providerName: entry.provider };
}

// Projects — pointer-file index over existing storage locations
// (Obsidian, local paths, URLs, remote resources). Each project is a
// Markdown+frontmatter file under ~/.somora/projects/<slug>.md; a
// session can pin one as its current focus, and the pointer-list lands
// in the system prompt so the agent knows which paths matter.
//
// Entities are a CONTROLLED VOCABULARY — projects belong to one entity
// (e.g. "privat", "acme"), and at write time the agent's chosen
// entity is validated against this list. Prevents STT mishearings from
// inventing new phantom entities ("enofhom" silently becomes a new
// category). The list is intentionally USER-curated and edited in
// config.yaml — agents cannot extend it via tools.
export const ProjectEntitySchema = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9_-]+$/, 'entity slug must match [a-z0-9_-]+'),
  label: z.string().min(1),
});
export type ProjectEntity = z.infer<typeof ProjectEntitySchema>;

/** The time of day a card's due date without a time counts at (server
 *  local time), when `projects.cards.dueTime` is not set. */
export const DEFAULT_CARD_DUE_TIME = '09:00';
/** What `projects.cards.notify` tells its agent about. */
export const CARD_NOTIFY_EVENTS = ['due', 'new_person_card'] as const;
export type CardNotifyEvent = (typeof CARD_NOTIFY_EVENTS)[number];

/** Cards as todos: due dates and reminders. */
export const ProjectsCardsConfigSchema = z
  .object({
    /** A due date without a time counts at this time of day (server local time), HH:MM. */
    dueTime: z
      .string()
      .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'dueTime must be a time of day as HH:MM (00:00 to 23:59), e.g. "09:00"')
      .default(DEFAULT_CARD_DUE_TIME),
    /** Also tell an agent session (which can tell the person, e.g. by
     *  mail). Absent: reminders go to the inbox only. */
    notify: z
      .object({
        agent: z.string().min(1, 'notify.agent names the agent to tell'),
        session: z.string().min(1).default('main'),
        on: z
          .array(z.enum(CARD_NOTIFY_EVENTS, { error: `notify.on takes ${CARD_NOTIFY_EVENTS.join(', ')}` }))
          .default(['due']),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ProjectsCardsConfig = z.infer<typeof ProjectsCardsConfigSchema>;

export const ProjectsConfigSchema = z
  .object({
    /** Master toggle. When false (or block omitted) the project tools,
     *  slash-commands, HTTP routes and UI surfaces are all dormant.
     *  Existing setups don't change behavior until the operator opts in. */
    enabled: z.boolean().default(false),
    /** Curated entity list. Required when enabled. With enabled=true
     *  but entities=[], project_create errors with "no entities
     *  configured" — anti-foot-gun (better than silently letting the
     *  agent pick any string). */
    entities: z.array(ProjectEntitySchema).default([]),
    /** Cards as todos: the due time of day and who is told about reminders. */
    cards: ProjectsCardsConfigSchema.default({ dueTime: DEFAULT_CARD_DUE_TIME }),
  })
  .optional();
export type ProjectsConfig = z.infer<typeof ProjectsConfigSchema>;

// Sentinel — proactive trigger runtime config. Phase 1 has a single
// knob: how long to keep completed/error triggers around before the
// scheduler garbage-collects them. Set to 0 to disable GC entirely
// (triggers + history are never auto-removed; user/agent has to
// delete manually). Default 7 days = balance between clean list and
// usable history for debugging.
export const SentinelConfigSchema = z
  .object({
    /** Days to retain `completed` triggers (one-shot `at` fires that
     *  have already run, OR daily-cap auto-paused via `paused`/`error`
     *  paths that haven't been resumed). Counted from `lastFireAt`.
     *  Defaults to 7. Set to 0 to disable auto-GC. */
    completedRetentionDays: z.number().int().min(0).max(3650).default(7),
    /**
     * Check triggers (Sentinel phase 2, private/sentinel-phase2/KONZEPT.md):
     * a script checks before the agent is woken. Limits per check and for
     * all checks together. A change applies to the next check.
     */
    checks: z
      .object({
        /** Shortest interval for a "once" check, which must have a deadline. */
        minIntervalOnceMs: z.number().int().min(1000).default(15_000),
        /** Shortest interval for every other check. */
        minIntervalMs: z.number().int().min(1000).default(60_000),
        /** Longest deadline a "once" check may set. */
        maxDeadlineMs: z.number().int().min(60_000).default(24 * 60 * 60 * 1000),
        /** Time a check may run, unless the trigger asks for less or more. */
        timeoutMs: z.number().int().min(1000).default(30_000),
        /** The most a trigger may ask for. */
        maxTimeoutMs: z.number().int().min(1000).default(120_000),
        /** Script output kept; more is a check error. */
        maxOutputBytes: z.number().int().min(1024).default(65_536),
        /** Checks running at the same time, all triggers together. */
        maxConcurrent: z.number().int().min(1).max(64).default(4),
        /** Check errors in a row before the trigger pauses. */
        errorStreak: z.number().int().min(1).max(100).default(3),
        /** Wake-ups a check trigger may cause per day before it pauses. */
        maxWakesPerDay: z.number().int().min(1).max(1000).default(24),
        /** A judged check with perItem: items judged per check; more wait
         *  for the next check. */
        maxItemsPerCheck: z.number().int().min(1).max(500).default(20),
        /** A judged check with perItem: questions to the decision model at
         *  the same time. */
        parallelDecisions: z.number().int().min(1).max(32).default(4),
      })
      .default({
        minIntervalOnceMs: 15_000,
        minIntervalMs: 60_000,
        maxDeadlineMs: 24 * 60 * 60 * 1000,
        timeoutMs: 30_000,
        maxTimeoutMs: 120_000,
        maxOutputBytes: 65_536,
        maxConcurrent: 4,
        errorStreak: 3,
        maxWakesPerDay: 24,
        maxItemsPerCheck: 20,
        parallelDecisions: 4,
      }),
  })
  .default({
    completedRetentionDays: 7,
    checks: {
      minIntervalOnceMs: 15_000,
      minIntervalMs: 60_000,
      maxDeadlineMs: 24 * 60 * 60 * 1000,
      timeoutMs: 30_000,
      maxTimeoutMs: 120_000,
      maxOutputBytes: 65_536,
      maxConcurrent: 4,
      errorStreak: 3,
      maxWakesPerDay: 24,
      maxItemsPerCheck: 20,
      parallelDecisions: 4,
    },
  });
export type SentinelConfig = z.infer<typeof SentinelConfigSchema>;

// The daily update check (src/server/update-check.ts): the one request
// somora makes to somora.ai. No identifier, no body — version, OS, Node
// version and CPU in the User-Agent. somora.ai logs the request like
// any web server and counts installations from those logs
// (docs/setup.md → "The daily update check"). DO_NOT_TRACK=1 and CI
// override this section.
export const UpdateCheckConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Where to ask. A self-hosted mirror can point this elsewhere. */
    endpoint: z.string().url().default('https://somora.ai/api/latest-version'),
  })
  .default({ enabled: true, endpoint: 'https://somora.ai/api/latest-version' });
export type UpdateCheckConfig = z.infer<typeof UpdateCheckConfigSchema>;

// Skills budget. Mirrors OpenClaw's defaults — they've shipped 53 real
// skills against these limits for months, so we treat them as known-
// good rather than re-deriving. Configurable via config.yaml per
// `feedback_config_over_env.md`. See `private/skills-design.md`.
export const SkillsConfigSchema = z
  .object({
    /** Hard cap on number of skills surfaced in the system-prompt
     *  registry. Beyond this, the registry-renderer falls back to
     *  compact format (name+description only). */
    maxSkillsInPrompt: z.number().int().positive().default(150),
    /** Char budget for the rendered registry block. Compact-format
     *  fallback kicks in if XML rendering would exceed this. */
    maxPromptChars: z.number().int().positive().default(18_000),
    /** Per-file size limit for SKILL.md when activated via the Skill
     *  tool. Skills with larger bodies fail to load with an error. */
    maxSkillFileBytes: z.number().int().positive().default(256_000),
    /** Skill-scoped env injection for local exec. When true (default),
     *  env vars declared by ANY skill (`requires.env_vars`) are stripped
     *  from exec children and re-injected only into commands that invoke
     *  one of that skill's `requires.bins`. False restores the legacy
     *  behavior (full process-env inheritance incl. somora.env secrets
     *  in every exec child). See src/skills/env-scope.ts. */
    envScoping: z.boolean().default(true),
  })
  .default({
    maxSkillsInPrompt: 150,
    maxPromptChars: 18_000,
    maxSkillFileBytes: 256_000,
    // Keep in lockstep with the field defaults above — this literal is
    // what a config.yaml WITHOUT a `skills:` block gets.
    envScoping: true,
  });

// Obsidian Vault — server-global since 2026.05.08.8 (was per-agent
// before). Single shared vault for all agents. Markdown content gets
// indexed as a recall source; the wiki layer (Phase 4) lives in a
// designated subfolder.
export const ObsidianConfigSchema = z
  .object({
    /** Absolute path (or `~`-prefixed) to the Obsidian vault. When
     *  unset, no vault is wired up — agents work with own memory only. */
    vault: z.string().min(1).optional(),
  })
  .default({});
export type ObsidianConfig = z.infer<typeof ObsidianConfigSchema>;

// Wiki-System (Phase 4) — long-term shared knowledge in an Obsidian
// vault subfolder, written by Deep, audited by Lucid, read by all
// agents. See `private/dream-system-v2.md` for the full design.
//
// `enabled: false` is the default so existing setups don't change
// behavior until the operator opts in.
// Anti-clobber guard for Deep's MERGE path. The Deep prompt asks the
// worker model to return the FULL updated page body; on large pages a
// model may silently summarize instead of integrating, and the caller
// would write that shrunken body as the new page. Real incident
// 2026-07-13 on an external instance: a 22 KB page came back as 2.7 KB
// and the pre-existing content was lost (Deep auto-applies, so no human
// saw it). The guard compares body sizes before writing and refuses the
// merge when the result shrank past `minRatio`.
//
// `minExistingBytes` exempts small pages: on a 400-byte stub a rewrite
// to 150 bytes is normal editing, not a catastrophe, and blocking it
// would just stall consolidation.
export const WikiMergeShrinkGuardSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Refuse the merge when newBody < existingBody * minRatio. */
    minRatio: z.number().positive().max(1).default(0.5),
    /** Pages smaller than this (bytes of body) are never guarded. */
    minExistingBytes: z.number().int().nonnegative().default(2000),
  })
  .default({ enabled: true, minRatio: 0.5, minExistingBytes: 2000 });
export type WikiMergeShrinkGuard = z.infer<typeof WikiMergeShrinkGuardSchema>;

export const WikiDeepConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Real-clock cadence for Deep (Memory → Wiki consolidation). */
    intervalHours: z.number().positive().default(12),
    /** Worker model for Deep. Format `<provider>/<modelId>`. */
    model: z.string().min(1).optional(),
    /** Backup worker(s), tried in order when `model` is not reachable
     *  (connection, timeout, 5xx/429). One ref or a list. Put at least
     *  one on a different provider than `model`. */
    fallback: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
    /** Optional thinking-level for the Deep LLM one-shot. When set and
     *  the worker model declares the 'reasoning' capability, the call
     *  forwards effort/reasoning_effort per engine. Unset = engine
     *  default (no thinking). */
    thinking: ThinkingLevelSchema.optional(),
    /** Anti-clobber guard on the MERGE write path. */
    mergeShrinkGuard: WikiMergeShrinkGuardSchema,
    /** How long a cached "skip" stands for an UNCHANGED memory note.
     *  The skip was decided against the wiki as it was that day — "too
     *  thin for a page of its own" stops being true once the page
     *  exists. After this many days the note is looked at again (one
     *  LLM call; skipped again, it rests for another period). 0 = a
     *  skip stands until the note changes. */
    skipCacheDays: z.number().int().min(0).max(3650).default(30),
    /** A page this large is not merged into any more: Deep files the
     *  note as a sub-page under it instead (the operator, 2026-09-29: "so große
     *  Seiten sollten nie entstehen" — the migration had folded 97
     *  reports into one 100 KB page). */
    maxPageChars: z.number().int().min(5_000).default(50_000),
    /** Time limit of one model call (one note). A model that thinks
     *  about a long page can need several minutes; past the limit the
     *  call is dropped and the next model in `fallback` gets the same
     *  note. Until 2026.1013 this was a fixed 2 minutes, and the same
     *  notes timed out on every run. */
    callTimeoutMs: z.number().int().min(30_000).max(1_800_000).default(300_000),
  })
  .default({
    enabled: true,
    intervalHours: 12,
    mergeShrinkGuard: { enabled: true, minRatio: 0.5, minExistingBytes: 2000 },
    skipCacheDays: 30,
    maxPageChars: 50_000,
    callTimeoutMs: 300_000,
  });

export const WikiLucidConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    intervalDays: z.number().positive().default(7),
    /** Worker model for Lucid (wiki cleanup / contradiction detection). */
    model: z.string().min(1).optional(),
    /** Backup worker(s) — as `wiki.deep.fallback`. */
    fallback: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
    /** Optional thinking-level for the Lucid LLM one-shot. Semantics
     *  identical to wiki.deep.thinking. */
    thinking: ThinkingLevelSchema.optional(),
    /** Per-turn cap on `wiki_*` tool invocations from the Lucid loop
     *  holder. Prevents the model from batch-editing many pages in
     *  one turn without per-page user confirmation. The cap resets
     *  on every user turn. Raise if you regularly OK multi-page
     *  plans and find the default of 3 cuts off legitimate work;
     *  lower if you want stricter check-in-with-user enforcement. */
    maxCallsPerTurn: z.number().int().positive().default(3),
    /** How much page text one Lucid call carries at most (characters;
     *  a page larger than this travels alone). One call per folder used
     *  to be the rule; after a migration onto the template the big
     *  folders are cut into parts of this size. */
    batchChars: z.number().int().min(10_000).default(100_000),
    /** Pages over this many characters are reported as `oversized_page`
     *  (only in a wiki on the template). */
    oversizedChars: z.number().int().min(5_000).default(50_000),
    /** How many findings a run keeps for review at most. Every call may
     *  answer with up to 8; with the wiki cut into ninety calls that is
     *  more than a person walks through. Kept by weight: contradictions,
     *  dead refs, duplicates, misfiled and oversized pages, wanted pages
     *  first — link suggestions fill what is left. */
    maxFindings: z.number().int().min(1).default(12),
    /** Link suggestions are set by Lucid itself (first plain mention →
     *  [[link]]) instead of waiting for review; at most this many per run. */
    autoLinks: z.boolean().default(true),
    autoLinksPerRun: z.number().int().min(0).default(30),
    /** A finding a person dismissed is not filed again for this many days. */
    seenDays: z.number().int().min(0).default(90),
  })
  .default({
    enabled: true,
    intervalDays: 7,
    maxCallsPerTurn: 3,
    batchChars: 100_000,
    oversizedChars: 50_000,
    maxFindings: 12,
    autoLinks: true,
    autoLinksPerRun: 30,
    seenDays: 90,
  });

export const WikiSearchConfigSchema = z
  .object({
    /** Score multipliers applied to the fused hybrid score per source.
     *  Higher = ranked first. Wiki at 1.4 is intentional: BM25-only matches
     *  on short keyword queries (e.g. "garten") only reach ~0.3 hybrid
     *  before boost, so wiki-curated pages need a lift to surface above
     *  noisier memory chunks that vector-recall happens to pick up. */
    boostWiki: z.number().positive().default(1.4),
    boostMemory: z.number().positive().default(0.85),
    boostVault: z.number().positive().default(0.65),
    /** Char budget for the wiki-overview block. It is snapshotted once
     *  per session into the system prompt (not re-injected per turn), so
     *  this is paid once inside the cached prefix — 4000 keeps page names
     *  visible for wikis up to roughly 120 pages before the overview
     *  degrades to section names + counts. Raise it to keep page names on
     *  a larger wiki; the cost is a bigger constant prefix. */
    overviewMaxChars: z.number().int().positive().default(4000),
    /** Cap on how many `## sections` survive in the last-resort overview
     *  (section names + page counts) when even the bare page list exceeds
     *  overviewMaxChars. The largest sections win. */
    overviewTopNSlugs: z.number().int().positive().default(30),
  })
  .default({
    boostWiki: 1.4,
    boostMemory: 0.85,
    boostVault: 0.65,
    overviewMaxChars: 4000,
    overviewTopNSlugs: 30,
  });

export const WikiConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Path relative to each agent's vault root where the somora wiki
     *  lives. Dream-B writes here; everything else in the vault is
     *  read-only for somora. */
    vaultSubfolder: z.string().min(1).default('somora'),
    /** Language of the wiki scaffolding: section headings, page types,
     *  default subfolders, index/log wording and the language Deep
     *  writes page prose in. `de` is the historical default; existing
     *  installations keep it. See src/wiki/language.ts. */
    language: z.enum(['de', 'en']).default('de'),
    /** Subdirs Deep uses by default. Unset → the language's set
     *  (de: personen/projekte/wissen, en: people/projects/knowledge).
     *  New subdirs may be created on demand when topics don't fit. */
    defaultSubdirs: z.array(z.string().min(1)).optional(),
    deep: WikiDeepConfigSchema,
    lucid: WikiLucidConfigSchema,
    search: WikiSearchConfigSchema,
  })
  .default({
    enabled: false,
    vaultSubfolder: 'somora',
    language: 'de',
    deep: {
      enabled: true,
      intervalHours: 12,
      mergeShrinkGuard: { enabled: true, minRatio: 0.5, minExistingBytes: 2000 },
      skipCacheDays: 30,
      maxPageChars: 50_000,
      callTimeoutMs: 300_000,
    },
    lucid: {
      enabled: true,
      intervalDays: 7,
      maxCallsPerTurn: 3,
      batchChars: 100_000,
      oversizedChars: 50_000,
      maxFindings: 12,
      autoLinks: true,
      autoLinksPerRun: 30,
      seenDays: 90,
    },
    search: {
      // Keep in lockstep with WikiSearchConfigSchema's defaults above —
      // this literal is what a config.yaml WITHOUT a `wiki:` block gets.
      // (1.0 here was a typo that silently weakened wiki ranking for
      // exactly those installs; found in the 2026-07-22 investigation.)
      boostWiki: 1.4,
      boostMemory: 0.85,
      boostVault: 0.65,
      overviewMaxChars: 4000,
      overviewTopNSlugs: 30,
    },
  });
export type WikiConfig = z.infer<typeof WikiConfigSchema>;

// TLS — switches the server from plain HTTP/1.1 to HTTP/2-over-TLS.
// HTTP/2 multiplexes all streams (SSE, fetch, future WebSocket) over a
// single TCP connection, dodging the 6-per-origin browser limit that
// otherwise caps how many chat windows + tmux attaches a user can open.
//
// somora's only supported deployment for HTTPS is **Tailscale**: run
// `tailscale cert <your-tailnet-fqdn>` to get Let's-Encrypt-signed
// certs for free, then point cert/key at the resulting files. Tailscale
// certs are publicly trusted (Node + browsers accept them out of the
// box) and renew via the same one-shot command. Setups without
// Tailscale would need to plug in their own CA — secure-context-only
// browser APIs (mic, screenshare, clipboard, push) require HTTPS too,
// so this is a hard prerequisite for those features.
export const TlsConfigSchema = z
  .object({
    /** Path to TLS certificate file (PEM). When set together with `key`,
     *  the server listens on HTTP/2-over-TLS instead of plain HTTP. `~`
     *  expands to $HOME. */
    cert: z.string().min(1),
    /** Path to TLS private key file (PEM). `~` expands to $HOME. */
    key: z.string().min(1),
    /** External hostname clients should use to reach the server — must
     *  match the cert's CN/SAN, otherwise strict TLS verification will
     *  reject the connection. Used by the MCP-child fallback caller in
     *  src/tools/agents/spawn.ts (which switches from plain-HTTP
     *  loopback to HTTPS once TLS is on) and surfaced in client docs.
     *  Example: `<your-host>.<your-tailnet>.ts.net`. */
    publicHost: z.string().min(1),
    /** `tailscale`: the server asks Tailscale for a fresh certificate
     *  before the current one runs out (checked twice a day) and loads
     *  it without a restart. Needs `tailscale cert` to work for the
     *  user somora runs as (`sudo tailscale set --operator=$USER`).
     *  Absent: the files are only watched — whoever renews them, the
     *  server picks the new pair up on its next check. */
    renew: z.enum(['tailscale']).optional(),
  })
  .optional();
export type TlsConfig = z.infer<typeof TlsConfigSchema>;

// Attachments — caps + per-turn count for user-uploaded files (Y.B).
// Defaults pick the LOWEST-COMMON-DENOMINATOR across all engines:
//   image: 5 MB (Anthropic ceiling)
//   pdf:   32 MB (Anthropic ceiling)
//   text:  1 MB (file_read fallback ceiling)
// Operators with a fleet that can handle bigger files raise these
// in config; nobody who runs against Anthropic ever has to lower
// them. maxPerTurn is a UX-sanity cap well under any engine's
// hard limit (Anthropic 100, OpenAI ~50, codex/omlx undocumented).
/** Language servers for builder agents (docs/lsp.md): after file_write /
 *  file_patch the server's errors ride on the tool result. */
export const LspServerConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Executable to run instead of the one found under ~/.somora/lsp or PATH. */
    command: z.string().min(1).optional(),
  })
  .strict();
export const LspConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** How long a write waits for the server's verdict (ms). The first
     *  verdict of a project waits longer (the server loads the project). */
    waitMs: z.number().int().min(200).max(60_000).default(3000),
    servers: z.record(z.string(), LspServerConfigSchema).default({}),
  })
  .default({ enabled: true, waitMs: 3000, servers: {} });

export const AttachmentsConfigSchema = z
  .object({
    maxImageBytes: z.number().int().positive().default(5 * 1024 * 1024),
    maxPdfBytes: z.number().int().positive().default(32 * 1024 * 1024),
    maxTextBytes: z.number().int().positive().default(1 * 1024 * 1024),
    maxPerTurn: z.number().int().positive().default(10),
    /** Longest side, in pixels, of an image sent to a model; larger
     *  images are scaled down first (src/multimodal/model-image.ts).
     *  0 = send images as they are. With scaling on, a source image may
     *  be up to IMAGE_SOURCE_BYTES before scaling; maxImageBytes then
     *  applies to what is sent. */
    maxImageEdge: z.number().int().min(0).max(16384).default(2048),
  })
  .default({
    maxImageEdge: 2048,
    maxImageBytes: 5 * 1024 * 1024,
    maxPdfBytes: 32 * 1024 * 1024,
    maxTextBytes: 1 * 1024 * 1024,
    maxPerTurn: 10,
  });
export type AttachmentsConfig = z.infer<typeof AttachmentsConfigSchema>;

// External MCP servers (design: private/mcp-hub-design.md). The main
// server is the single MCP client ("hub"); discovered tools are bridged
// into the ToolRegistry and proxied to claude-cli/codex-cli via the MCP
// child. Phase 1: remote HTTP servers, tools-only.
//
// Server-name charset deliberately EXCLUDES underscore: the
// `mcp__<server>__<tool>` convention parses/strips on `__`, and both
// somora's shortToolName regex and the reverse-parse in other clients
// break when the server segment itself contains `_`. Hyphens only.
// Auth for MCP servers whose credential is an OAuth login that expires
// and must be refreshed (design: private/mcp-hub-design.md §4.8). The
// credential is NOT in config.yaml — it lives in a JSON file written by
// an interactive login (e.g. Claude Code's `/design-login`), keyed by a
// top-level property. The hub reads the access token from there and
// refreshes it against `tokenEndpoint` when it nears expiry, writing the
// rotated token back. This is the generic mechanism; `preset` below
// fills it in for known services.
export const McpOAuthRefreshSchema = z.object({
  type: z.literal('oauth-refresh'),
  /** JSON file holding the credential. Default: somora's claude-home
   *  `.credentials.json` (where `/design-login` writes). `~` expands. */
  credentialFile: z.string().optional(),
  /**
   * Top-level key in that file, e.g. `designOauth`. An ordered LIST is
   * also accepted, and the first key actually present in the file wins.
   *
   * That exists because a provider can move the goalposts: Claude
   * Design authenticated off the ordinary login until Anthropic split
   * out a `user:design:*` scope, after which only the separate
   * `/design-login` credential works. A list survives the change in
   * either direction without an operator editing config — and without
   * somora pinning a constant that upstream then invalidates.
   */
  credentialKey: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  /** OAuth token endpoint for the refresh_token grant. */
  tokenEndpoint: z.string().url(),
  /** Whether the hub may refresh the token ITSELF — `true` for every
   *  key, `false` for none, or a LIST of the keys it owns. Set false /
   *  leave a key out when the credential is owned by another process
   *  that rotates it (the Claude CLI's own `claudeAiOauth` login): two
   *  refreshers racing on one rotating refresh-token chain invalidate
   *  each other. Read-only mode just re-reads the file on every connect
   *  and relies on the owner (plus somora's credential sync) to keep it
   *  fresh.
   *
   *  The list form is what the claude-design preset uses: `designOauth`
   *  is somora's to refresh (nothing else keeps it alive — it expired
   *  daily and needed a manual `/design-login`, 2026-08-31 report),
   *  `claudeAiOauth` stays the CLI's. */
  refresh: z.union([z.boolean(), z.array(z.string().min(1))]).default(true),
  /** What to do to log in again, shown with `needs-auth` in
   *  /mcp/status and in the inbox notice. The claude-design preset
   *  fills it in. */
  loginHint: z.string().optional(),
});
export type McpOAuthRefresh = z.infer<typeof McpOAuthRefreshSchema>;

export const McpServerConfigSchema = z.object({
  /** Known-service preset — fills url/auth/headers so the operator only
   *  writes `preset: claude-design`. Explicit fields still override. */
  preset: z.enum(['claude-design']).optional(),
  /** Phase 1 supports remote HTTP only (streamable-http with automatic
   *  SSE-legacy fallback). `stdio` is Phase 2. */
  transport: z.literal('http').default('http'),
  // Optional when a preset supplies it; validated as URL post-expansion.
  url: z.string().url().optional(),
  /** Refreshable-OAuth auth (see McpOAuthRefreshSchema). Omit for
   *  static-header / no-auth servers. */
  auth: McpOAuthRefreshSchema.optional(),
  /** Static request headers. Values support `${VAR}` / `${VAR:-default}`
   *  env expansion at connect time — `Authorization: "Bearer ${TOKEN}"`
   *  is the idiom for API-key auth. Missing vars fail the connect (state
   *  `failed`), never the config load. */
  headers: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean().default(true),
  /** Which upstream tools to import. Empty include = all. Exclude wins. */
  tools: z
    .object({
      include: z.array(z.string()).default([]),
      exclude: z.array(z.string()).default([]),
    })
    .default({ include: [], exclude: [] }),
  /** Per tools/call timeout. */
  timeoutMs: z.number().int().positive().default(60_000),
  connectTimeoutMs: z.number().int().positive().default(15_000),
  /** Registry-side cap on the stringified result (DEFAULT_MAX_RESULT_SIZE_CHARS). */
  maxResultChars: z.number().int().positive().optional(),
  /** Servers are called serially by default — many MCP servers mishandle
   *  concurrent requests. Opt in per server only when it's known-safe. */
  supportsParallelToolCalls: z.boolean().default(false),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpConfigSchema = z
  .object({
    servers: z
      .record(
        z
          .string()
          // Proxy children register as `somora-<name>`; somora's own
          // server is `somora`, so no external name can collide with it.
          .regex(
            /^[a-z0-9][a-z0-9-]{0,29}$/,
            'MCP server name must match [a-z0-9][a-z0-9-]{0,29} (no underscores)',
          ),
        McpServerConfigSchema,
      )
      .default({}),
  })
  .default({ servers: {} });
export type McpConfig = z.infer<typeof McpConfigSchema>;

/**
 * Thinking content — the model's reasoning text shown in the clients
 * (web bubble block, TUI `/verbose thinking`). `capture: false` drops
 * it at the server: no SSE event, no JSONL row, nothing for any client
 * to show. `maxChars` caps what is persisted per turn (a Qwen turn at
 * xhigh can think for tens of thousands of tokens). See docs/thinking.md.
 */
export const ThinkingContentSchema = z
  .object({
    capture: z.boolean().default(true),
    maxChars: z.number().int().positive().default(65_536),
  })
  .default({ capture: true, maxChars: 65_536 });

// Shared browser — a managed Chromium per agent profile that agents drive
// through the `browser` tool and the user can watch and take over in the
// web client. Design: private/browser-design.md. Off by default: it
// needs a Chromium on the host.
export const BrowserConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Chromium/Chrome binary. Unset = auto-detect (chromium, chromium-browser,
     *  google-chrome, Chrome.app …); the error says what was tried. */
    executablePath: z.string().min(1).optional(),
    /**
     * Run Chromium with a window instead of headless. Headless Chromium
     * announces itself ("HeadlessChrome" user agent, navigator.webdriver);
     * headed does not. On a host without a display somora starts an Xvfb
     * per browser (system package, see docs/setup.md); without Xvfb the
     * browser refuses to start — no silent headless fallback.
     */
    headed: z.boolean().default(false),
    /** Extra Chromium launch flags, appended verbatim (e.g. a proxy or
     *  window size). Process-wide; take effect on the next browser start. */
    extraArgs: z.array(z.string().min(1)).default([]),
    /** Open tabs per browser (= per profile). The ninth `open` is refused. */
    maxTabsPerAgent: z.number().int().min(1).max(32).default(8),
    /** A browser with no tool call and no viewer for this long is stopped;
     *  its profile (cookies, logins) stays on disk. */
    idleStopMinutes: z.number().int().min(1).default(30),
    viewport: z
      .object({ width: z.number().int().min(320).default(1280), height: z.number().int().min(240).default(800) })
      .default({ width: 1280, height: 800 }),
    /** Screencast to the web client (stage 2). */
    stream: z
      .object({ quality: z.number().int().min(10).max(100).default(60), maxFps: z.number().int().min(1).max(30).default(15) })
      .default({ quality: 60, maxFps: 15 }),
    /**
     * Where agents may navigate. Public hosts are allowed unless denied.
     * Private networks (RFC1918, loopback, link-local, ULA) are BLOCKED
     * unless the host or CIDR is listed in `allowPrivate` — a page an
     * agent reads could otherwise steer it to an internal service.
     * Hostnames are resolved before the check; `file:`/`chrome:` never.
     */
    allowPrivate: z.array(z.string().min(1)).default([]),
    /** Hostnames (exact or `*.suffix`) never navigated to. */
    deny: z.array(z.string().min(1)).default([]),
    /**
     * Named profiles shared by several agents. Without an entry every
     * agent has its own profile (`~/.somora/browser/profiles/<agent>`);
     * a shared profile means shared cookies AND shared tabs.
     */
    profiles: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), z.object({ agents: z.array(z.string().min(1)).min(1) })).default({}),
  })
  .default({
    enabled: false,
    headed: false,
    extraArgs: [],
    maxTabsPerAgent: 8,
    idleStopMinutes: 30,
    viewport: { width: 1280, height: 800 },
    stream: { quality: 60, maxFps: 15 },
    allowPrivate: [],
    deny: [],
    profiles: {},
  });
export type BrowserConfig = z.infer<typeof BrowserConfigSchema>;

// Full copies of shortened tool outputs (exec beyond ~60k chars, any
// result over its size cap) under ~/.somora/agents/<agent>/tool-output/.
// The session keeps only the shortened result, so these files are the one
// full copy: kept for good unless a retention is set on purpose
// (src/tools/tool-output.ts). No value = never deleted.
export const ToolOutputConfigSchema = z
  .object({
    /** Delete full copies older than this many days. Unset: never. */
    retentionDays: z.number().int().positive().optional(),
  })
  .strict()
  .default({});
export type ToolOutputConfig = z.infer<typeof ToolOutputConfigSchema>;

export const ConfigSchema = z.object({
  thinkingContent: ThinkingContentSchema,
  server: z
    .object({
      // Bind address. Default loopback (private, anti-footgun). Set
      // `0.0.0.0` to accept LAN/Tailscale clients — an explicit,
      // auditable opt-in that lives in config.yaml so it survives
      // `somora update` (unlike a SOMORA_HOST env var in the systemd
      // unit, which the update rebake drops). Env `SOMORA_HOST` still
      // overrides this at runtime if set.
      host: z.string().min(1).default('127.0.0.1'),
      port: z.number().int().positive().default(18737),
      tls: TlsConfigSchema,
      /**
       * Which sessions are woken after a restart to check the outcome
       * and carry on (src/server/restart-intent.ts):
       *   requested — the session that asked for the restart
       *               (`somora server restart` / `somora update` from an
       *               agent's shell) or visibly caused it from its own
       *               turn. Default.
       *   all       — additionally every turn the restart cut, unless
       *               another agent waits for it (that one is told).
       *   off       — nobody; cut turns are only marked.
       */
      resumeAfterRestart: z.enum(['requested', 'all', 'off']).default('requested'),
      /**
       * Extra names a browser may use to reach this server
       * (src/server/browser-guard.ts). IP addresses, localhost, the
       * machine's host name, `<host>.local`, *.ts.net and
       * `tls.publicHost` are always accepted; add a DNS name of your own
       * here, for example `somora.example.lan`. Programs that are not
       * browsers are never checked.
       */
      allowedHosts: z.array(z.string().min(1)).default([]),
      /**
       * `on`: every request needs the login key in ~/.somora/server.key
       * (src/server/auth-key.ts) — programs send `Authorization: Bearer
       * <key>`, browsers sign in once. `off`: anyone who reaches the port
       * may use it, as before the key existed. The key file exists either way.
       */
      auth: z.enum(['on', 'off']).default('on'),
    })
    .default({ host: '127.0.0.1', port: 18737, resumeAfterRestart: 'requested', allowedHosts: [], auth: 'on' }),
  providers: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), ProviderSchema),
  compaction: CompactionConfigSchema,
  memory: MemoryConfigSchema,
  rem: RemGlobalConfigSchema,
  /**
   * Model outages are remembered for every cascade (chat fallback, REM
   * workers, compaction workers): a model that was unreachable is not
   * tried again for this many minutes; a success clears the note early
   * (nova/The operator, 2026-09-27 — a swapped GPU profile keeps models away
   * for hours, and every turn paid the dead hops again).
   */
  fallback: z
    .object({ retryUnavailableMinutes: z.number().int().min(1).max(24 * 60).default(60) })
    .default({ retryUnavailableMinutes: 60 }),
  agentLoop: AgentLoopConfigSchema,
  /**
   * Sessions started as sub-agents (spawn_subagent): tools they never
   * get, whatever the persona and model — same forms as agent.yaml
   * `tools.deny` (a name, `toolset:<family>`, `<prefix>*`), and they beat
   * every allow. Default: no agent_ask — the report reaches the parent on
   * its own, and an agent_ask to the parent came back as an echo of the
   * parent's own reply (2026-10-13). `deny: []` gives it back, echoes included.
   */
  subagents: z
    .object({
      tools: z
        .object({ deny: z.array(z.string().min(1)).default(['agent_ask', 'agent_ask_result', 'agent_ask_cancel', 'builder_review']) })
        .default({ deny: ['agent_ask', 'agent_ask_result', 'agent_ask_cancel', 'builder_review'] }),
    })
    .default({ tools: { deny: ['agent_ask', 'agent_ask_result', 'agent_ask_cancel', 'builder_review'] } }),
  promptBudgets: PromptBudgetsSchema,
  engineWatchdog: EngineWatchdogConfigSchema,
  toolOutput: ToolOutputConfigSchema,
  sse: SseConfigSchema,
  tmux: TmuxConfigSchema,
  claudeCli: ClaudeCliConfigSchema,
  codexCli: CodexCliConfigSchema,
  toolCatalog: ToolCatalogConfigSchema,
  tui: TuiConfigSchema,
  mobile: MobileConfigSchema,
  web: WebConfigSchema,
  workspace: WorkspaceConfigSchema,
  resources: ResourcesConfigSchema,
  external: ExternalConfigSchema,
  a2a: A2AInboundConfigSchema,
  skills: SkillsConfigSchema,
  vision: VisionConfigSchema,
  stt: SttConfigSchema,
  tts: TtsConfigSchema,
  realtimeVoice: RealtimeVoiceConfigSchema,
  imageGen: ImageGenConfigSchema,
  decisions: DecisionsConfigSchema,
  videoGen: VideoGenConfigSchema,
  browser: BrowserConfigSchema,
  projects: ProjectsConfigSchema,
  sentinel: SentinelConfigSchema,
  updateCheck: UpdateCheckConfigSchema,
  obsidian: ObsidianConfigSchema,
  wiki: WikiConfigSchema,
  attachments: AttachmentsConfigSchema,
  lsp: LspConfigSchema,
  mcp: McpConfigSchema,
});
export type Config = z.infer<typeof ConfigSchema>;

// A resolved (provider, model) pair — what the engine adapter receives at turn time.
export interface ResolvedModel {
  providerName: string;
  provider: Provider;
  modelId: string;
  model: Model;
}

/**
 * The model as an agent of this kind sees it: for a builder, the
 * model's `builder:` values over its own. A chat agent, or a model
 * without the block, gets it as is.
 */
export function modelForKind(resolved: ResolvedModel, kind: string | undefined): ResolvedModel {
  const b = resolved.model.builder;
  if (kind !== 'builder' || !b) return resolved;
  const m = resolved.model;
  const model: Model = {
    ...m,
    ...(b.maxTokens !== undefined ? { maxTokens: b.maxTokens } : {}),
    ...(b.thinking ? { reasoning: { ...m.reasoning, default: b.thinking } } : {}),
  };
  return { ...resolved, model };
}

export function resolveModelRef(config: Config, ref: string): ResolvedModel | null {
  const slash = ref.indexOf('/');
  if (slash < 0) return null;
  const providerName = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  const provider = config.providers[providerName];
  if (!provider) return null;
  const model = provider.models.find((m) => m.id === modelId);
  if (!model) return null;
  return { providerName, provider, modelId, model };
}

/**
 * Resolve a string ref to a model. Tries (in order): alias → provider/id → bare id.
 * Aliases are global and take precedence; bare ids are backwards-compat for older
 * AGENTS.md files written before the provider/id format existed.
 */
export function resolveAnyRef(config: Config, ref: string): ResolvedModel | null {
  // 1. alias lookup (global unique)
  for (const [providerName, provider] of Object.entries(config.providers)) {
    for (const model of provider.models) {
      if (model.alias === ref) {
        return { providerName, provider, modelId: model.id, model };
      }
    }
  }
  // 2. provider/modelId
  if (ref.includes('/')) return resolveModelRef(config, ref);
  // 3. bare modelId (backwards-compat)
  for (const [providerName, provider] of Object.entries(config.providers)) {
    const model = provider.models.find((m) => m.id === ref);
    if (model) return { providerName, provider, modelId: ref, model };
  }
  return null;
}

/**
 * Human-readable list of every model ref the config accepts — for error
 * messages when a ref doesn't resolve, so the caller (usually an agent
 * that guessed a name) can self-correct without reading config.yaml.
 * Format per model: `alias → provider/modelId` or bare `provider/modelId`.
 */
export function describeModelRefs(config: Config): string {
  const out: string[] = [];
  for (const [providerName, provider] of Object.entries(config.providers)) {
    for (const model of provider.models) {
      const ref = `${providerName}/${model.id}`;
      out.push(model.alias ? `${model.alias} → ${ref}` : ref);
    }
  }
  return out.join(', ');
}

/**
 * Enumerate every (provider, model) pair in the config as a ResolvedModel.
 * Used by compaction to pick a worker model with appropriate context
 * window (DECISION #21a) — independent of which model the current
 * turn is on.
 */
export function listAllModels(config: Config): ResolvedModel[] {
  const list: ResolvedModel[] = [];
  for (const [providerName, provider] of Object.entries(config.providers)) {
    for (const model of provider.models) {
      list.push({ providerName, provider, modelId: model.id, model });
    }
  }
  return list;
}

/**
 * Walks the config and asserts that no alias is shared by two models.
 * Throws with a descriptive error if duplicates are found.
 */
export function assertUniqueAliases(config: Config): void {
  const seen = new Map<string, string>();
  for (const [providerName, provider] of Object.entries(config.providers)) {
    for (const model of provider.models) {
      if (!model.alias) continue;
      const previous = seen.get(model.alias);
      const here = `${providerName}/${model.id}`;
      if (previous) {
        throw new Error(`alias '${model.alias}' is used by both '${previous}' and '${here}' — aliases must be globally unique`);
      }
      seen.set(model.alias, here);
    }
  }
}
