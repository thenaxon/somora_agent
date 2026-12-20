// codex-cli engine — Codex app-server + dynamic tools.
//
// Design: private/codex-app-server-design.md (2026-09-05). Replaces the
// `codex exec --json` + MCP adapter in one step: Codex 0.153 runs the
// GPT-5.6 family and GPT-6 as code-mode-only and always defers MCP tools,
// which left the model guessing somora's tool names. Dynamic tools are
// first-class for Codex (per-tool deferral, namespaces, direct-only
// namespaces) — the path OpenClaw takes.
//
// Per turn:
//   1. sync auth into somora's CODEX_HOME, spawn `codex app-server`
//   2. thread/start (fresh) or thread/resume (stored thread id) with the
//      thread config overlay, developer instructions and the dynamic tool
//      catalog built from this turn's ToolInvoker
//   3. turn/start with the user text (+ localImage attachments), effort
//   4. notifications → somora events; item/tool/call → registry invoke
//   5. turn/completed → assistant_message + turn_end, meta write, SIGTERM
//
// Engine name stays 'codex-cli' so provider configs keep working.

import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { logger } from '../server/logger.ts';
import type { NormalizedEvent } from '../types/events.ts';
import type { ToolDefinition } from '../tools/types.ts';
import {
  computeReplayDelta,
  getLastSeenTs,
  renderReplayPrefix,
  withLastSeenTs,
  type EngineLastSeen,
  capReplayDelta,
} from './replay.ts';
import { ASYNC_QUESTIONS_ITEM, type AgentEngine, type TurnInput } from './types.ts';
import { buildCodexAttachments } from '../multimodal/user-content.ts';
import {
  codexReasoningEffort,
  isReasoningEffortError,
  parseSupportedEfforts,
  pickFallbackEffort,
} from './thinking-params.ts';
import { CodexAppServerClient, CodexRpcError } from './codex-app-server-client.ts';
import { codexAppServerArgv, resolveCodexLaunch } from './codex-bin.ts';
import { codexChildEnv, somoraCodexHome, syncCodexAuth } from './codex-home.ts';
import {
  buildCodexToolCatalog,
  codexToolGuidance,
  toolResultToCodexResponse,
  type CodexToolCatalog,
} from './codex-dynamic-tools.ts';
import { buildCodexThreadConfig } from './codex-thread-config.ts';
import { DEFAULT_ALWAYS_VISIBLE } from '../tools/catalog.ts';
import type { Compaction } from '../compaction/index.ts';
import { multimodalRecord } from '../multimodal/blocks.ts';

const ENGINE = 'codex-cli';

/** Tool name shape on somora events — matches the claude-cli MCP shape so
 *  the TUI/web formatters (which strip `mcp__somora__`) render both
 *  engines identically. */
const EVENT_TOOL_PREFIX = 'mcp__somora__';

interface CodexCliMeta {
  engine?: string;
  /** Codex thread id of this session. */
  codexSessionId?: string;
  /** Model the thread last ran under. A switch is passed to
   *  thread/resume as `model` (no rethread needed with the app-server)
   *  and surfaced as an engine_meta marker. */
  codexRecordedModel?: string;
  /** The working folder the thread last ran in (thread/resume for a
   *  compaction by hand passes it again). */
  codexCwd?: string;
  /** Fingerprint of the dynamic tool catalog the thread was started
   *  with. Codex keeps a thread's tools for its lifetime — `thread/resume`
   *  and `thread/fork` both ignore a new `dynamicTools` list (verified
   *  2026-09-05) — so a changed catalog (Abilities toggle in /web, a new
   *  hub server, a dream_review loop, a somora update that changed a
   *  schema) means a fresh thread with the session history replayed.
   *  Same trigger OpenClaw uses ("dynamic-tools-mismatch"). */
  codexToolsFingerprint?: string;
  /** Obsolete (MCP-era rename tracking); tolerated on old sessions. */
  mcpServerName?: string;
  engineLastSeen?: EngineLastSeen;
  compactions?: Compaction[];
}

/** thread/resume errors that mean "this thread is gone" → fresh thread. */
const CODEX_STALE_THREAD_RE = /no rollout found|not found|does not exist|failed to load|no such thread/i;

interface UsageAcc {
  tokens_in: number;
  tokens_in_cached: number;
  context_tokens: number;
  /** The window codex reports for this thread (`modelContextWindow`). */
  context_window: number;
  tokens_out: number;
  tokens_out_reasoning: number;
  seen: boolean;
}

/** Names, deferral and input schemas — what decides whether a call can
 *  be made. Descriptions are left out so wording edits do not rethread. */
function catalogFingerprint(catalog: CodexToolCatalog): string {
  const h = createHash('sha1');
  for (const spec of catalog.specs) {
    const tools = spec.type === 'namespace' ? spec.tools : [spec];
    for (const t of tools) {
      h.update(`${spec.name}.${t.name}|${t.deferLoading ? 'd' : 'i'}|${JSON.stringify(t.inputSchema)}\n`);
    }
  }
  return h.digest('hex').slice(0, 16);
}


function codexToolTimeoutMs(): number {
  const raw = Number(process.env.SOMORA_CODEX_TOOL_TIMEOUT_SEC);
  return Number.isFinite(raw) && raw > 0 ? raw * 1000 : 1800_000;
}

/** Ordered text segments keyed by Codex item id (agentMessage /
 *  reasoning items stream deltas, then complete with the full text). */
class SegmentBuffer {
  private readonly order: string[] = [];
  private readonly text = new Map<string, string>();

  append(itemId: string, delta: string): void {
    if (!this.text.has(itemId)) {
      this.order.push(itemId);
      this.text.set(itemId, '');
    }
    this.text.set(itemId, `${this.text.get(itemId) ?? ''}${delta}`);
  }

  set(itemId: string, full: string): void {
    if (!this.text.has(itemId)) this.order.push(itemId);
    this.text.set(itemId, full);
  }

  has(itemId: string): boolean {
    return this.text.has(itemId);
  }

  get cumulative(): string {
    return this.order
      .map((id) => (this.text.get(id) ?? '').trim())
      .filter((t) => t.length > 0)
      .join('\n\n');
  }
}

/** Push-based event queue consumed by the async generator. */
class EventQueue {
  private readonly items: NormalizedEvent[] = [];
  private wake: (() => void) | null = null;
  private done = false;

  push(ev: NormalizedEvent): void {
    this.items.push(ev);
    this.wake?.();
  }

  finish(): void {
    this.done = true;
    this.wake?.();
  }

  async *drain(): AsyncGenerator<NormalizedEvent> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((resolve) => {
        this.wake = () => {
          this.wake = null;
          resolve();
        };
      });
    }
  }
}

/**
 * A codex `error` notification. The text sits in `error.message`, not
 * in a top-level `message` — reading the latter stringified the whole
 * object into the chat row and into the reasoning-effort check.
 * Shape seen live (2026-09): `{ error: { message, codexErrorInfo,
 * additionalDetails }, willRetry, threadId, turnId }`.
 * Exported for tests.
 */
export function readCodexError(p: Record<string, unknown>): { message: string; willRetry: boolean } {
  const err = p.error as { message?: unknown; additionalDetails?: unknown } | undefined;
  const base =
    typeof err?.message === 'string'
      ? err.message
      : typeof p.message === 'string'
        ? p.message
        : JSON.stringify(p).slice(0, 500);
  const details = typeof err?.additionalDetails === 'string' && err.additionalDetails ? ` — ${err.additionalDetails}` : '';
  return { message: `${base}${details}`.slice(0, 500), willRetry: p.willRetry === true };
}

export const codexCliEngine: AgentEngine = {
  name: ENGINE,

  async *runTurn(input: TurnInput): AsyncIterable<NormalizedEvent> {
    const {
      agent,
      session,
      systemPrompt,
      ephemeralContext,
      projectContext,
      userMessage,
      history,
      metaStore,
      resolvedModel,
      thinking,
      fromAgent,
      fromSession,
      signal,
    } = input;
    if (resolvedModel.provider.engine !== ENGINE) {
      throw new Error(
        `codex-cli engine called with non-matching provider engine: ${resolvedModel.provider.engine}`,
      );
    }
    const logCtx = { engine: ENGINE, agent, session };
    const ts = () => Date.now();
    const turnId = `t-${Date.now()}`;
    const meta = (await metaStore.get(agent, session)) as CodexCliMeta;

    let resumeId = meta.codexSessionId;
    const modelSwitched =
      resumeId && meta.codexRecordedModel && meta.codexRecordedModel !== resolvedModel.modelId
        ? { from: meta.codexRecordedModel, to: resolvedModel.modelId }
        : undefined;

    yield { kind: 'turn_start', ts: ts(), engine: ENGINE, turnId };
    if (modelSwitched) {
      logger.info({ msg: 'engine.model_switch', ...logCtx, ...modelSwitched, threadId: resumeId });
      yield {
        kind: 'engine_meta',
        ts: ts(),
        engine: ENGINE,
        itemType: 'model_switch',
        payload: {
          from: modelSwitched.from,
          to: modelSwitched.to,
          text: `Codex thread continues under ${modelSwitched.to} (was ${modelSwitched.from}).`,
        },
      };
    }

    // ---- tool catalog + developer instructions -------------------------
    const toolDefs: readonly ToolDefinition[] = input.tools?.list() ?? [];
    const catalog: CodexToolCatalog = buildCodexToolCatalog(toolDefs, input.alwaysVisibleTools?.(resolvedModel) ?? DEFAULT_ALWAYS_VISIBLE);
    if (catalog.skipped.length > 0) {
      logger.warn({ msg: 'engine.codex_tools_skipped', ...logCtx, skipped: catalog.skipped });
    }
    const developerInstructions = `${systemPrompt}\n\n---\n\n${codexToolGuidance(catalog)}`;
    const toolsFingerprint = catalogFingerprint(catalog);
    if (resumeId && meta.codexToolsFingerprint !== toolsFingerprint) {
      logger.info({
        msg: 'engine.tools_changed_rethread',
        ...logCtx,
        droppedThreadId: resumeId,
        previous: meta.codexToolsFingerprint ?? null,
        next: toolsFingerprint,
        directTools: catalog.directNames.length,
        deferredTools: catalog.deferredNames.length,
      });
      yield {
        kind: 'engine_meta',
        ts: ts(),
        engine: ENGINE,
        itemType: 'tools_changed',
        payload: {
          from: resumeId,
          text: 'The tool set available to this agent changed — Codex thread restarted with the session history carried over.',
        },
      };
      resumeId = undefined;
    }
    const threadConfig = buildCodexThreadConfig({
      shellEnvironmentPolicy: process.env.SOMORA_CODEX_SHELL_ENV_POLICY,
      directOnlyNamespaces: catalog.directOnlyNamespaces,
    });

    // ---- turn input -----------------------------------------------------
    const { imagePaths, promptPrefix: attachmentPrefix } = await buildCodexAttachments(
      input.attachments ?? [],
    );
    // The A2A header travels in ephemeralContext (src/server/turn-framing.ts).
    const taggedUserMessage = userMessage;
    const ephemeralBlock = ephemeralContext ? `${ephemeralContext}\n\n---\n\n` : '';
    const buildText = (resumed: boolean, replayPrefix: string): string => {
      const projectBlock = resumed && projectContext ? `${projectContext}\n\n---\n\n` : '';
      return `${attachmentPrefix}${ephemeralBlock}${projectBlock}${replayPrefix}${taggedUserMessage}`;
    };
    let effort = codexReasoningEffort(thinking, resolvedModel.model);
    const summary = input.captureThinking === false ? 'none' : 'auto';
    // One retry when the backend rejects the effort word (GPT-6 Astra
    // has no `minimal`, which is what somora's `off` maps to — 2026-09-06
    // report). The rejection arrives as an `error` notification followed
    // by `turn/completed` with status failed; the retry re-issues
    // turn/start on the same thread with the nearest value the backend
    // itself listed. Mirrors withReasoningRetry() on the openai path.
    let effortRetryPending: string | null = null;
    let effortRetried = false;
    let startTurn: ((eff: string | null) => Promise<void>) | undefined;

    // ---- process ----------------------------------------------------------
    const auth = syncCodexAuth();
    if (!auth.somoraExists) {
      logger.warn({
        msg: 'engine.codex_auth_missing',
        ...logCtx,
        userAuthPath: auth.userAuthPath,
        hint: 'run `somora codex login` (or `codex login`) — the turn will fail on authentication',
      });
    }
    // The app-server process runs in somora's own folder; the THREAD gets
    // the session's working folder (the agent's workspace, or the pinned
    // project's folder), as grok-cli and agy-cli do. Codex names the
    // thread's cwd to the model as its current directory: with the private
    // folder there, gpt-6.1-sol and -terra wrote "your working folder"
    // files into ~/.somora/codex-home/workspace (2026-12-14). Codex's own
    // tools are off and project docs are not read, so the cwd changes
    // nothing else.
    const workspace = join(somoraCodexHome(), 'workspace');
    mkdirSync(workspace, { recursive: true });
    const threadCwd = input.workdir ?? process.env.SOMORA_WORKSPACE ?? homedir();
    const launch = resolveCodexLaunch();

    const queue = new EventQueue();
    const assistant = new SegmentBuffer();
    const reasoning = new SegmentBuffer();
    const usage: UsageAcc = {
      tokens_in: 0,
      tokens_in_cached: 0,
      context_tokens: 0,
      context_window: 0,
      tokens_out: 0,
      tokens_out_reasoning: 0,
      seen: false,
    };
    const streamErrors: string[] = [];
    let reconnectNoted = false;
    let threadId: string | undefined = resumeId;
    let activeTurnId: string | undefined;
    let turnOutcome: { status: string; error?: string } | undefined;
    let pendingToolCalls = 0;
    let abortFired = false;
    let watchdogFired = false;
    /** A tool ran: the turn had effects, Codex's thread holds it. */
    let sawToolCall = false;
    let finished = false;
    let client: CodexAppServerClient | undefined;

    const IDLE_TIMEOUT_MS = input.idleTimeoutMs ?? 300_000;
    const TOOL_IDLE_TIMEOUT_MS = Math.max(input.toolIdleTimeoutMs ?? 0, IDLE_TIMEOUT_MS);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let steerPoll: ReturnType<typeof setInterval> | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (steerPoll) clearInterval(steerPoll);
      queue.finish();
    };
    // Steering: the app-server takes input for a running turn through
    // `turn/steer` (expectedTurnId guards against a turn that already
    // ended). What arrives in the session's letterbox is forwarded as
    // text input; the record for the session file is queued once the
    // request was accepted, and put back into the letterbox when it was
    // refused so nothing is lost.
    if (input.steer) {
      const steer = input.steer;
      steerPoll = setInterval(() => {
        if (finished || !client || !threadId || !activeTurnId) return;
        const msgs = steer.drain();
        if (msgs.length === 0) return;
        const c = client;
        const params = {
          threadId,
          expectedTurnId: activeTurnId,
          input: msgs.map((m) => ({ type: 'text' as const, text: steer.frame(m) })),
        };
        c.request('turn/steer', params, { timeoutMs: 5_000 })
          .then(() => {
            queue.push({ kind: 'steer_applied', ts: ts(), engine: ENGINE, messages: msgs });
          })
          .catch((err: unknown) => {
            logger.warn({ msg: 'engine.steer_refused', ...logCtx, err: String((err as Error)?.message ?? err) });
            steer.requeue(msgs);
          });
      }, 300);
      steerPoll.unref?.();
    }
    const armIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      const threshold = pendingToolCalls > 0 ? TOOL_IDLE_TIMEOUT_MS : IDLE_TIMEOUT_MS;
      idleTimer = setTimeout(() => {
        if (finished) return;
        watchdogFired = true;
        logger.error({
          msg: 'engine.watchdog_idle_timeout',
          ...logCtx,
          idleMs: threshold,
          pendingToolCalls,
          hint: 'no app-server notification received — process wedged; SIGTERM',
        });
        client?.close();
        finish();
      }, threshold);
    };

    const onAbort = (): void => {
      if (abortFired) return;
      abortFired = true;
      logger.info({ msg: 'engine.abort_requested', ...logCtx, threadId, turnId: activeTurnId });
      if (client && threadId && activeTurnId) {
        client
          .request('turn/interrupt', { threadId, turnId: activeTurnId }, { timeoutMs: 2_000 })
          .catch(() => {});
        setTimeout(() => {
          if (!finished) {
            client?.close();
            finish();
          }
        }, 2_500).unref();
      } else {
        client?.close();
        finish();
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    // ---- notifications ----------------------------------------------------
    const onNotification = (method: string, rawParams: unknown): void => {
      if (finished) return;
      armIdleTimer();
      const p = (rawParams ?? {}) as Record<string, unknown>;
      switch (method) {
        case 'thread/started': {
          const t = p.thread as { id?: unknown } | undefined;
          if (typeof t?.id === 'string') threadId = t.id;
          break;
        }
        case 'turn/started': {
          const t = p.turn as { id?: unknown } | undefined;
          if (typeof t?.id === 'string') activeTurnId = t.id;
          break;
        }
        case 'item/agentMessage/delta': {
          if (typeof p.itemId === 'string' && typeof p.delta === 'string') {
            assistant.append(p.itemId, p.delta);
            queue.push({ kind: 'assistant_delta', ts: ts(), engine: ENGINE, text: assistant.cumulative });
          }
          break;
        }
        case 'item/reasoning/summaryPartAdded': {
          if (typeof p.itemId === 'string' && reasoning.has(p.itemId)) reasoning.append(p.itemId, '\n\n');
          break;
        }
        case 'item/reasoning/summaryTextDelta': {
          if (typeof p.itemId === 'string' && typeof p.delta === 'string') {
            reasoning.append(p.itemId, p.delta);
            queue.push({ kind: 'thinking_delta', ts: ts(), engine: ENGINE, text: reasoning.cumulative });
          }
          break;
        }
        case 'item/started':
        case 'item/completed': {
          const item = p.item as Record<string, unknown> | undefined;
          if (!item || typeof item !== 'object') break;
          const type = typeof item.type === 'string' ? item.type : 'unknown';
          const itemId = typeof item.id === 'string' ? item.id : `item-${Date.now()}`;
          if (method === 'item/started') {
            if (type === 'agentMessage') assistant.set(itemId, '');
            break;
          }
          if (type === 'agentMessage') {
            if (typeof item.text === 'string') assistant.set(itemId, item.text);
            // Codex's own question tool (request_user_input_async) answers
            // itself `{accepted: true}` and hands the questions over on
            // the message. somora shows them as a card; the text stays.
            const questions = asyncQuestionsOf(item);
            if (questions) {
              logger.info({ msg: 'engine.codex_async_questions', ...logCtx, count: questions.length });
              queue.push({ kind: 'engine_meta', ts: ts(), engine: ENGINE, itemType: ASYNC_QUESTIONS_ITEM, payload: { questions } });
            }
          } else if (type === 'reasoning') {
            const parts = Array.isArray(item.summary)
              ? item.summary.filter((s): s is string => typeof s === 'string')
              : [];
            if (parts.length > 0) reasoning.set(itemId, parts.join('\n\n'));
          } else if (type === 'userMessage' || type === 'dynamicToolCall') {
            // dynamicToolCall is surfaced from the item/tool/call request.
          } else {
            // mcpToolCall / commandExecution / fileChange / collab… should not
            // happen with the lock-down; persist as breadcrumb.
            logger.info({ msg: 'engine.meta_item', ...logCtx, itemType: type });
            queue.push({ kind: 'engine_meta', ts: ts(), engine: ENGINE, itemType: type, payload: item });
          }
          break;
        }
        case 'thread/tokenUsage/updated': {
          const tu = p.tokenUsage as
            | { last?: Record<string, unknown>; modelContextWindow?: unknown }
            | undefined;
          const last = tu?.last;
          if (last) {
            const n = (k: string) => (typeof last[k] === 'number' ? (last[k] as number) : 0);
            usage.tokens_in += n('inputTokens');
            usage.tokens_in_cached += n('cachedInputTokens');
            // Occupancy: this request's prompt, replaced not summed.
            // `tokens_in` above is what the turn cost across all of its
            // requests and is a multiple of the window on a long turn.
            //
            // `cachedInputTokens` is a SUBSET of `inputTokens`, not a
            // second helping — measured against the app-server on
            // 2026-09-11: inputTokens 16,235, cachedInputTokens 12,160,
            // totalTokens 16,240 with 5 output tokens. Adding them
            // counted the cached part twice, which is why a long codex
            // chat climbed past 100 % and stayed red however often the
            // CLI compacted: 425,581 shown against a 272,000 window on a
            // conversation that never exceeded its real 258,400.
            // (Anthropic counts the other way round — there input_tokens
            // EXCLUDES the cached part, which is why claude-cli sums.)
            usage.context_tokens = n('inputTokens');
            usage.tokens_out += n('outputTokens');
            usage.tokens_out_reasoning += n('reasoningOutputTokens');
            usage.seen = true;
          }
          // The window codex itself enforces for this thread. It is
          // server-delivered per model and account, so it beats the
          // hand-configured session cap in config.yaml.
          if (typeof tu?.modelContextWindow === 'number' && tu.modelContextWindow > 0) {
            usage.context_window = tu.modelContextWindow;
          }
          break;
        }
        case 'error': {
          const { message, willRetry } = readCodexError(p);
          // `willRetry: true` is codex telling us it is handling it —
          // a dropped stream it reconnects (up to 5 tries, then its own
          // fallback to HTTPS). The turn goes on. Each of these used to
          // land in the chat as a red "codex error" row and in
          // streamErrors: four rows per turn on image-heavy threads,
          // for turns that then completed (report 2026-09-14). One
          // neutral row per turn instead; the tries stay in the log.
          if (willRetry) {
            logger.info({ msg: 'engine.codex_retrying', ...logCtx, message: message.slice(0, 300) });
            if (!reconnectNoted) {
              reconnectNoted = true;
              queue.push({
                kind: 'engine_meta',
                ts: ts(),
                engine: ENGINE,
                itemType: 'reconnecting',
                payload: {
                  text: 'connection to the model dropped — codex is reconnecting by itself; the turn continues',
                  detail: message,
                },
              });
            }
            break;
          }
          if (!effortRetried && effort && isReasoningEffortError(message)) {
            const supported = parseSupportedEfforts(message);
            const fallback = supported ? pickFallbackEffort(effort, supported) : null;
            if (fallback && fallback !== effort) {
              effortRetried = true;
              effortRetryPending = fallback;
              logger.warn({
                msg: 'engine.reasoning_effort_rejected',
                ...logCtx,
                model: resolvedModel.modelId,
                requested: effort,
                supported,
                fallback,
                backend: message.slice(0, 300),
              });
              queue.push({
                kind: 'engine_meta',
                ts: ts(),
                engine: ENGINE,
                itemType: 'reasoning_effort_adjusted',
                payload: {
                  text:
                    `${resolvedModel.modelId} rejected reasoning effort '${effort}' — ` +
                    `retrying with '${fallback}'. Map the level in the model's ` +
                    '`reasoning.levels` config to make this permanent.',
                  requested: effort,
                  sent: fallback,
                  backend: message.slice(0, 300),
                },
              });
              break;
            }
          }
          streamErrors.push(message);
          logger.warn({ msg: 'engine.codex_error_item', ...logCtx, message: message.slice(0, 500) });
          queue.push({
            kind: 'engine_meta',
            ts: ts(),
            engine: ENGINE,
            itemType: 'error',
            payload: { message },
          });
          break;
        }
        case 'warning':
        case 'configWarning':
        case 'deprecationNotice': {
          const text = String(p.message ?? p.summary ?? '');
          // The end of the reconnect story above: codex gave up on the
          // WebSocket and carries on over HTTPS. Until now only the log
          // knew — the chat showed errors and then, unexplained, an
          // answer.
          if (/falling back from websockets? to https/i.test(text)) {
            logger.warn({ msg: 'engine.codex_transport_fallback', ...logCtx, message: text.slice(0, 400) });
            queue.push({
              kind: 'engine_meta',
              ts: ts(),
              engine: ENGINE,
              itemType: 'transport_fallback',
              payload: {
                text: 'codex switched from WebSocket to HTTPS for this turn — slower, nothing lost',
                detail: text.slice(0, 400),
              },
            });
            break;
          }
          // Sandbox prerequisites are irrelevant: threads run with
          // danger-full-access (somora is the sandbox). Keep the log clean.
          if (/bubblewrap|sandbox prerequisites/i.test(text)) {
            logger.debug({ msg: 'engine.codex_warning', ...logCtx, method, message: text.slice(0, 200) });
            break;
          }
          logger.warn({
            msg: 'engine.codex_warning',
            ...logCtx,
            method,
            message: String(p.message ?? p.summary ?? '').slice(0, 400),
          });
          break;
        }
        case 'thread/compacted': {
          // codex compacts its own thread and says so. Until now the
          // only sign was the occupancy number dropping on the next
          // turn, which is exactly the "what just happened?" the
          // 2026-09-11 report was about. Same row the openai-compatible
          // engine writes when somora compacts, so both read alike.
          queue.push({
            kind: 'engine_meta',
            ts: ts(),
            engine: ENGINE,
            itemType: 'context_compacted',
            payload: {
              text: 'codex compacted this thread itself — the context percentage drops accordingly',
              reason: 'engine_side',
            },
          });
          logger.info({ msg: 'engine.codex_compacted', ...logCtx });
          break;
        }
        case 'turn/completed': {
          if (effortRetryPending && startTurn) {
            // The failed turn produced nothing; start over on the same
            // thread with the adjusted effort. A failure of the retry
            // itself ends the stream through the normal error path.
            const next = effortRetryPending;
            effortRetryPending = null;
            effort = next;
            logger.info({ msg: 'engine.reasoning_effort_retry', ...logCtx, effort: next });
            void startTurn(next).catch((err: unknown) => {
              if (finished) return;
              streamErrors.push((err as Error).message);
              logger.error({ msg: 'engine.fail', ...logCtx, err: (err as Error).message });
              finish();
            });
            break;
          }
          const turn = p.turn as { status?: unknown; error?: { message?: unknown } | null } | undefined;
          turnOutcome = {
            status: typeof turn?.status === 'string' ? turn.status : 'unknown',
            ...(turn?.error && typeof turn.error.message === 'string' ? { error: turn.error.message } : {}),
          };
          finish();
          break;
        }
        default:
          logger.debug({ msg: 'engine.codex_notification', ...logCtx, method });
      }
    };

    // ---- server → client requests (tools, approvals) ----------------------
    const toolTimeoutMs = codexToolTimeoutMs();
    const onServerRequest = async (req: { method: string; params: unknown }): Promise<unknown> => {
      if (req.method === 'item/tool/call') {
        const params = (req.params ?? {}) as {
          callId?: unknown;
          namespace?: unknown;
          tool?: unknown;
          arguments?: unknown;
        };
        const callId = typeof params.callId === 'string' ? params.callId : `call-${Date.now()}`;
        const nsRaw = typeof params.namespace === 'string' ? params.namespace : null;
        const toolRaw = typeof params.tool === 'string' ? params.tool : '';
        const registryName = catalog.resolve(nsRaw, toolRaw);
        const args = params.arguments ?? {};
        sawToolCall = true;
        queue.push({
          kind: 'tool_call',
          ts: ts(),
          engine: ENGINE,
          callId,
          tool: `${EVENT_TOOL_PREFIX}${registryName ?? toolRaw}`,
          input: args,
        });
        if (!registryName || !input.tools) {
          const error = `unknown tool '${nsRaw ? `${nsRaw}.` : ''}${toolRaw}'`;
          queue.push({ kind: 'tool_result', ts: ts(), engine: ENGINE, callId, output: null, error });
          return toolResultToCodexResponse({ ok: false, error });
        }
        pendingToolCalls++;
        armIdleTimer();
        const started = Date.now();
        let result;
        // Cleared when the tool returns: left standing, each call's timer
        // held its closure for the full timeout (Fable review Nr. 26).
        let toolTimer: NodeJS.Timeout | undefined;
        try {
          result = await Promise.race([
            input.tools.invoke(registryName, args),
            new Promise<never>((_, reject) => {
              toolTimer = setTimeout(
                () => reject(new Error(`tool '${registryName}' timed out after ${toolTimeoutMs / 1000}s`)),
                toolTimeoutMs,
              );
              toolTimer.unref();
            }),
          ]);
        } catch (err) {
          result = { ok: false, error: (err as Error).message };
        } finally {
          if (toolTimer) clearTimeout(toolTimer);
          if (pendingToolCalls > 0) pendingToolCalls--;
          armIdleTimer();
        }
        logger.info({
          msg: 'engine.tool_call',
          ...logCtx,
          tool: registryName,
          ok: result.ok,
          ms: Date.now() - started,
        });
        queue.push({
          kind: 'tool_result',
          ts: ts(),
          engine: ENGINE,
          callId,
          output: result.ok ? (result.contentBlocks ? multimodalRecord(result.contentBlocks) : (result.data ?? null)) : null,
          ...(result.ok ? {} : { error: result.error ?? 'tool failed' }),
        });
        return toolResultToCodexResponse(result);
      }
      if (req.method === 'item/tool/requestUserInput') return { answers: {} };
      if (req.method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
      if (req.method.endsWith('/requestApproval') || req.method === 'execCommandApproval' || req.method === 'applyPatchApproval') {
        logger.warn({ msg: 'engine.codex_unexpected_approval', ...logCtx, method: req.method });
        return { decision: 'decline' };
      }
      logger.warn({ msg: 'engine.codex_unhandled_request', ...logCtx, method: req.method });
      return {};
    };

    // ---- drive the turn (runs concurrently with draining the queue) ------
    const drive = async (): Promise<void> => {
      try {
        client = await CodexAppServerClient.start({
          command: launch.command,
          args: codexAppServerArgv(launch),
          env: codexChildEnv(),
          cwd: workspace,
          onNotification,
          onServerRequest,
          logCtx,
        });
        // Stopped (or timed out) while the process was starting: onAbort
        // saw no client and the turn is over, so nobody else will close
        // this one (Fable review 2026-11-10 Nr. 6).
        if (abortFired || finished) {
          client.close();
          return;
        }
        void client.exited().then(({ code, signal: sig }) => {
          if (!finished) {
            logger.error({
              msg: 'engine.codex_app_server_exited_early',
              ...logCtx,
              code,
              signal: sig,
              stderr: client?.stderrTail.slice(-600),
            });
            streamErrors.push(
              `codex app-server exited (code ${code}, signal ${sig ?? 'none'})${client?.stderrTail.trim() ? `: ${client.stderrTail.trim().slice(-400)}` : ''}`,
            );
            finish();
          }
        });
        armIdleTimer();
        if (abortFired) return;

        const baseThreadParams = {
          model: resolvedModel.modelId,
          cwd: threadCwd,
          approvalPolicy: 'never',
          sandbox: 'danger-full-access',
          config: threadConfig,
          developerInstructions,
          personality: 'none',
          dynamicTools: catalog.specs,
        };
        let resumed = false;
        if (resumeId) {
          try {
            const r = (await client.request(
              'thread/resume',
              { threadId: resumeId, excludeTurns: true, ...baseThreadParams },
              { timeoutMs: 60_000 },
            )) as { thread?: { id?: string } };
            threadId = r.thread?.id ?? resumeId;
            resumed = true;
          } catch (err) {
            const message = (err as Error).message;
            if (err instanceof CodexRpcError && CODEX_STALE_THREAD_RE.test(message)) {
              logger.warn({
                msg: 'engine.session_resume_cleared',
                ...logCtx,
                stale_id: resumeId,
                err: message.slice(0, 300),
                hint: 'thread gone — starting a fresh thread with the session history replayed',
              });
              queue.push({
                kind: 'engine_meta',
                ts: ts(),
                engine: ENGINE,
                itemType: 'thread_recreated',
                payload: {
                  from: resumeId,
                  text: 'The Codex thread for this session no longer existed — a fresh thread was started with the session history carried over.',
                },
              });
              resumeId = undefined;
              threadId = undefined;
            } else {
              throw err;
            }
          }
        }
        if (!resumed) {
          const r = (await client.request(
            'thread/start',
            { ...baseThreadParams, serviceName: 'somora' },
            { timeoutMs: 60_000 },
          )) as { thread?: { id?: string } };
          threadId = r.thread?.id;
        }
        if (abortFired) return;

        const lastSeenTs = resumed ? getLastSeenTs(meta, ENGINE) : 0;
        const rawDelta = computeReplayDelta(history, lastSeenTs, meta.compactions);
        const replayDelta = resumed ? rawDelta : capReplayDelta(rawDelta);
        const replayPrefix = renderReplayPrefix(replayDelta);
        logger.info({
          msg: 'engine.init',
          ...logCtx,
          provider: resolvedModel.providerName,
          model: resolvedModel.modelId,
          bin: launch.source === 'bundled' ? `bundled ${launch.version ?? '?'}` : launch.command,
          resumed,
          threadId,
          lastSeenTs,
          replayPairs: replayDelta.pairs.length,
          replaySummary: Boolean(replayDelta.summary),
          directTools: catalog.directNames.length,
          deferredTools: catalog.deferredNames.length,
          images: imagePaths.length,
          effort: effort ?? null,
        });

        const inputItems: Array<Record<string, unknown>> = [
          { type: 'text', text: buildText(resumed, replayPrefix), text_elements: [] },
          ...imagePaths.map((path) => ({ type: 'localImage', path })),
        ];
        const rpc = client;
        startTurn = async (eff: string | null): Promise<void> => {
          const t = (await rpc.request(
            'turn/start',
            {
              threadId,
              input: inputItems,
              ...(eff ? { effort: eff } : {}),
              summary,
            },
            { timeoutMs: 60_000 },
          )) as { turn?: { id?: string } };
          if (typeof t.turn?.id === 'string') activeTurnId = t.turn.id;
        };
        await startTurn(effort);
      } catch (err) {
        if (!finished) {
          streamErrors.push((err as Error).message);
          logger.error({ msg: 'engine.fail', ...logCtx, err: (err as Error).message });
          finish();
        }
      }
    };
    void drive();

    // ---- emit -------------------------------------------------------------
    try {
      for await (const ev of queue.drain()) yield ev;
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (idleTimer) clearTimeout(idleTimer);
      // In the finally: a consumer that stops reading (an appendEvent
      // that throws, a closed stream) must not leave the app-server
      // running tools whose results nobody writes.
      client?.close();
      finish();
    }

    const finalText = assistant.cumulative;
    const thinkingText = reasoning.cumulative;
    const usageOut = usage.seen
      ? {
          usage: {
            tokens_in: usage.tokens_in,
            tokens_out: usage.tokens_out,
            tokens_in_cached: usage.tokens_in_cached,
            tokens_out_reasoning: usage.tokens_out_reasoning,
            ...(usage.context_tokens > 0 ? { context_tokens: usage.context_tokens } : {}),
            ...(usage.context_window > 0 ? { context_window: usage.context_window } : {}),
          },
        }
      : {};

    const emitFinal = function* (): Generator<NormalizedEvent> {
      if (thinkingText) yield { kind: 'thinking_message', ts: ts(), engine: ENGINE, text: thinkingText };
    };

    if (watchdogFired) {
      const message = `codex app-server timed out (${IDLE_TIMEOUT_MS / 1000}s idle)${streamErrors.length ? `: ${streamErrors.join('; ').slice(0, 400)}` : ''}`;
      yield { kind: 'error', ts: ts(), engine: ENGINE, message, providerError: true };
      yield { kind: 'turn_end', ts: ts(), engine: ENGINE, turnId, ...usageOut };
      await persistMeta(Boolean(finalText) || sawToolCall);
      return;
    }
    if (abortFired) {
      logger.info({ msg: 'engine.aborted', ...logCtx });
      const partial = finalText ? `${finalText}\n\n[somora] aborted by user` : '[somora] aborted by user';
      yield* emitFinal();
      yield { kind: 'assistant_message', ts: ts(), engine: ENGINE, text: partial };
      yield { kind: 'turn_end', ts: ts(), engine: ENGINE, turnId, ...usageOut };
      await persistMeta();
      return;
    }
    if (!turnOutcome || turnOutcome.status !== 'completed') {
      const reason =
        turnOutcome?.error ??
        (streamErrors.length > 0 ? streamErrors.join('; ') : `turn ended with status ${turnOutcome?.status ?? 'unknown'}`);
      logger.error({
        msg: 'engine.fail',
        ...logCtx,
        model: resolvedModel.modelId,
        status: turnOutcome?.status,
        err: reason.slice(0, 1000),
        streamErrors,
      });
      if (finalText) {
        yield* emitFinal();
        yield { kind: 'assistant_message', ts: ts(), engine: ENGINE, text: finalText };
      }
      yield { kind: 'error', ts: ts(), engine: ENGINE, message: `codex turn failed: ${reason}`, providerError: true };
      yield { kind: 'turn_end', ts: ts(), engine: ENGINE, turnId, ...usageOut };
      await persistMeta(Boolean(finalText) || sawToolCall);
      return;
    }

    if (finalText) {
      yield* emitFinal();
      yield { kind: 'assistant_message', ts: ts(), engine: ENGINE, text: finalText };
    }
    logger.info({
      msg: 'engine.turn',
      ...logCtx,
      provider: resolvedModel.providerName,
      model: resolvedModel.modelId,
      tokens_in: usage.tokens_in,
      tokens_in_cached: usage.tokens_in_cached,
      context_tokens: usage.context_tokens,
      context_window: usage.context_window || null,
      tokens_out: usage.tokens_out,
      tokens_out_reasoning: usage.tokens_out_reasoning,
      threadId,
      finalTextLen: finalText.length,
    });
    yield { kind: 'turn_end', ts: ts(), engine: ENGINE, turnId, ...usageOut };
    await persistMeta();

    /** `advance`: this engine has now heard the conversation up to here.
     *  A turn that failed before any answer or tool (quota, watchdog)
     *  keeps the old mark: the fallback model answers it, and the next
     *  turn here must catch up on that message and that answer — moving
     *  the mark dropped both (Fable review 2026-11-10 Nr. 5; grok-cli
     *  already did this). */
    async function persistMeta(advance = true): Promise<void> {
      if (!threadId) return;
      const id = threadId;
      try {
        await metaStore.update(agent, session, (freshMeta) => {
          const { mcpServerName: _drop, ...rest } = freshMeta as CodexCliMeta;
          return {
            ...rest,
            engine: ENGINE,
            codexSessionId: id,
            codexRecordedModel: resolvedModel.modelId,
            codexCwd: threadCwd,
            codexToolsFingerprint: toolsFingerprint,
            ...(advance ? { engineLastSeen: withLastSeenTs(freshMeta, ENGINE, ts()) } : {}),
          };
        });
      } catch (err) {
        logger.warn({ msg: 'engine.meta_write_failed', ...logCtx, err: String(err) });
      }
    }
  },
};

/**
 * `/compact` on a codex-cli session: Codex compacts its own thread
 * (`thread/compact/start`), which runs as a short turn of its own.
 * Codex takes no instructions for it, so a focus is not passed on —
 * the caller says so. Runs outside a turn; the caller holds the
 * session lock.
 */
export async function compactCodexThread(args: {
  agent: string;
  session: string;
  resolvedModel: TurnInput['resolvedModel'];
  metaStore: TurnInput['metaStore'];
  timeoutMs?: number;
}): Promise<{ status: 'compacted' | 'nothing_to_compact'; tokensBefore?: number; note?: string }> {
  const { agent, session, metaStore } = args;
  const meta = (await metaStore.get(agent, session)) as CodexCliMeta;
  if (!meta.codexSessionId) {
    return { status: 'nothing_to_compact', note: 'Codex has no thread for this session yet.' };
  }
  const logCtx = { engine: ENGINE, agent, session };
  syncCodexAuth();
  const launch = resolveCodexLaunch();
  const workspace = join(somoraCodexHome(), 'workspace');
  mkdirSync(workspace, { recursive: true });
  let settle: ((how: 'done' | 'failed') => void) | null = null;
  const finished = new Promise<'done' | 'failed'>((resolve) => (settle = resolve));
  let compactedItem = false;
  // The compaction request's own input: the thread's size before.
  let tokensBefore: number | undefined;
  const client = await CodexAppServerClient.start({
    command: launch.command,
    args: codexAppServerArgv(launch),
    env: codexChildEnv(),
    cwd: workspace,
    logCtx,
    onServerRequest: async () => ({}),
    onNotification: (method, params) => {
      const p = params as { item?: { type?: string }; turn?: { status?: string }; tokenUsage?: { last?: { inputTokens?: number } } };
      if (method === 'item/completed' && p.item?.type === 'contextCompaction') compactedItem = true;
      if (method === 'thread/compacted') compactedItem = true;
      // Codex may report 0 here; a size of zero says nothing, so it is left out.
      if (method === 'thread/tokenUsage/updated' && (p.tokenUsage?.last?.inputTokens ?? 0) > 0) tokensBefore = p.tokenUsage!.last!.inputTokens;
      if (method === 'turn/completed') settle?.(p.turn?.status === 'completed' ? 'done' : 'failed');
    },
  });
  const timer = setTimeout(() => settle?.('failed'), args.timeoutMs ?? 300_000);
  try {
    await client.request(
      'thread/resume',
      {
        threadId: meta.codexSessionId,
        excludeTurns: true,
        model: meta.codexRecordedModel ?? args.resolvedModel.modelId,
        cwd: typeof meta.codexCwd === 'string' ? meta.codexCwd : workspace,
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        personality: 'none',
      },
      { timeoutMs: 60_000 },
    );
    await client.request('thread/compact/start', { threadId: meta.codexSessionId }, { timeoutMs: 60_000 });
    const how = await finished;
    if (how !== 'done' || !compactedItem) {
      logger.warn({ msg: 'engine.manual_compaction_failed', ...logCtx, how, compactedItem });
      throw new Error('Codex did not finish the compaction.');
    }
    logger.info({ msg: 'engine.manual_compaction_done', ...logCtx, tokensBefore });
    return { status: 'compacted', ...(tokensBefore !== undefined ? { tokensBefore } : {}) };
  } finally {
    clearTimeout(timer);
    client.close();
  }
}

/** The questions of an agentMessage item that Codex delivers async
 *  (`delivery: "async"`, `questions: [{title, options?}]`, app-server
 *  v2 AgentMessageThreadItem since 0.161), or null. */
export function asyncQuestionsOf(item: Record<string, unknown>): Array<{ question: string; options: string[] }> | null {
  if (item.delivery !== 'async' || !Array.isArray(item.questions)) return null;
  const out: Array<{ question: string; options: string[] }> = [];
  for (const q of item.questions as unknown[]) {
    if (!q || typeof q !== 'object') continue;
    const x = q as { title?: unknown; options?: unknown };
    if (typeof x.title !== 'string' || !x.title.trim()) continue;
    const options = Array.isArray(x.options) ? (x.options as unknown[]).filter((o): o is string => typeof o === 'string' && o.trim().length > 0) : [];
    out.push({ question: x.title, options });
  }
  return out.length > 0 ? out : null;
}
