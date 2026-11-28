// Engine-fallback runner. Tries the primary engine first; if it fails
// before producing any assistant content (delta or final message) AND
// before invoking any tool AND the persona has `fallback:` configured,
// transparently re-tries with the next candidate in the chain. On
// partial-success-then-fail, on no-fallback, or on success — behaves
// like a plain engine.runTurn() pass-through.
//
// `fallback:` is one ref or an ordered list (since 2026-09-08). The
// candidates are tried in order, each under the same rule: only a
// candidate that died before producing anything hands over to the
// next. Every hop is announced with a `model_fallback` event that
// carries the whole chain so far in `hops`.
//
// Tool activity counts as content on purpose: a turn that ran a
// side-effectful tool (file write, exec, spawn) and THEN died is not
// safely re-runnable — the next candidate would execute the tools a
// second time. Better a visible error than a silent double-execution.

import { resolveAnyRef, modelForKind, type Config, type EngineName, type ResolvedModel } from '../config/types.ts';
import { isAvailabilityMessage } from '../engine/availability.ts';
import { markModelAvailable, markModelUnavailable, modelRef, modelUnavailable, unavailableReason } from '../engine/model-availability.ts';
import { engineRegistry } from '../engine/registry.ts';
import type { TurnInput } from '../engine/types.ts';
import type { NormalizedEvent } from '../types/events.ts';
import { logger } from './logger.ts';

interface Args {
  primary: ResolvedModel | null;
  /** Ordered fallback refs (alias or provider/modelId). Empty = none. */
  fallbackRefs: readonly string[];
  baseInput: Omit<TurnInput, 'resolvedModel'>;
  config?: Config;
  /** The turn's thinking level came from the primary model's default
   *  (neither the session nor the agent set one): a backup then runs
   *  with its own default, not the primary's. */
  thinkingFromModel?: boolean;
}

const REASON_MAX = 300;

function label(m: ResolvedModel): string {
  return `${m.providerName}/${m.modelId}`;
}

/** One attempt: stream the engine, swallow a pre-content failure. Returns
 *  the failure message when the attempt produced nothing and died, or
 *  null when the attempt produced content (its events were yielded,
 *  including any later error — that is not retried). */
async function* attempt(
  model: ResolvedModel,
  input: TurnInput,
  onFail: (message: string, contextOverflow?: boolean) => void,
): AsyncGenerator<NormalizedEvent> {
  const engine = engineRegistry[model.provider.engine];
  if (!engine) {
    onFail(`engine '${model.provider.engine}' not registered`);
    return;
  }
  // Two different reasons not to switch models, and they are not the
  // same reason.
  //
  // A tool ran: the turn had side effects. Re-running it on another
  // model would do them again, so the failure stands whatever caused it.
  //
  // Text arrived: normally that means the model was answering, and a
  // late failure should not buy a second full answer. But a provider
  // that streams "you are out of quota" as ordinary assistant text and
  // only then reports the error produced no answer at all — that text
  // used to set this guard and silently disable a correctly configured
  // fallback chain (2026-09-09 report). So text yields to an error the
  // ENGINE marked as a provider failure. Never to a text match: the
  // engine adapter is the only place that knows how its provider dresses
  // a refusal.
  let sawToolCall = false;
  let sawText = false;
  let failure: string | null = null;
  let overflow = false;
  const mayRetry = (providerError: boolean): boolean => {
    if (sawToolCall || input.signal?.aborted) return false;
    return !sawText || providerError;
  };
  try {
    for await (const ev of engine.runTurn(input)) {
      if (ev.kind === 'tool_call') sawToolCall = true;
      if (ev.kind === 'assistant_delta' || ev.kind === 'assistant_message') sawText = true;
      if (ev.kind === 'error' && mayRetry(ev.providerError === true)) {
        failure = ev.message;
        overflow = ev.contextOverflow === true;
        continue;
      }
      if (ev.kind === 'turn_end' && failure) continue;
      yield ev;
    }
  } catch (err) {
    // A throw never reaches the client as text, so it is a transport or
    // provider failure by definition — the engines catch their own
    // recoverable cases and yield an error event instead.
    if (!mayRetry(true)) throw err;
    failure = (err as Error).message;
  }
  if (failure) onFail(failure, overflow);
}

export async function* runTurnWithFallback(args: Args): AsyncGenerator<NormalizedEvent> {
  const { primary, fallbackRefs, baseInput, config } = args;
  if (!primary) return;

  /** Every model tried so far that died before producing anything. */
  const hops: Array<{ model: string; reason: string }> = [];
  let current: ResolvedModel = primary;
  // Holder rather than a plain `let`: the failure is written from the
  // attempt() callback, which TypeScript's narrowing cannot see.
  const failed: { message: string | null } = { message: null };
  /** The largest window a conversation has been found too big for, on
   *  this turn. A context overflow is not a provider failure: a model
   *  whose window is no larger cannot hold it either, so the chain only
   *  moves on to a larger one (report 2026-10-28: a whole build moved
   *  to a smaller model, and only got going because that attempt
   *  compacted again). */
  let overflowWindow = 0;
  const onFail = (m: string, contextOverflow?: boolean): void => {
    failed.message = m;
    if (contextOverflow) overflowWindow = Math.max(overflowWindow, current.model.contextWindow);
  };
  // A failure that says "the host was not there" is written down for
  // every other cascade (model-availability.ts); a model that answers
  // has its mark dropped.
  const noteOutcome = (m: ResolvedModel, failure: string | null): void => {
    if (failure === null) markModelAvailable(modelRef(m));
    else if (isAvailabilityMessage(failure)) markModelUnavailable(modelRef(m), failure);
  };

  // The primary is not knocked on while it is marked unavailable and a
  // fallback exists that is not: the turn starts on that fallback, with
  // the same model_fallback event the person already knows — the reason
  // says "not tried". When EVERY model in the chain is marked, the marks
  // are ignored and the chain runs as before (something has to answer).
  const primaryMark = config && fallbackRefs.length > 0 ? modelUnavailable(modelRef(primary)) : null;
  const anyOtherAvailable =
    primaryMark !== null &&
    fallbackRefs.some((ref) => {
      const c = resolveAnyRef(config!, ref);
      return c !== null && modelRef(c) !== modelRef(primary) && modelUnavailable(modelRef(c)) === null;
    });
  if (primaryMark && anyOtherAvailable) {
    failed.message = unavailableReason(primaryMark);
    logger.info({ msg: 'engine.fallback_skip_unavailable', model: label(primary), since: primaryMark.since, reason: primaryMark.reason });
  } else {
    for await (const ev of attempt(current, { ...baseInput, resolvedModel: current }, onFail)) {
      yield ev;
    }
    noteOutcome(primary, failed.message);
  }
  if (failed.message === null) return;
  hops.push({ model: label(primary), reason: failed.message.slice(0, REASON_MAX) });

  const fail = (message: string, engine: string, withTurnEnd: boolean): NormalizedEvent[] => {
    const out: NormalizedEvent[] = [{ kind: 'error', ts: Date.now(), engine, message }];
    if (withTurnEnd) out.push({ kind: 'turn_end', ts: Date.now(), engine, turnId: `t-${Date.now()}` });
    return out;
  };

  if (fallbackRefs.length === 0) {
    yield* fail(failed.message, primary.provider.engine, true);
    return;
  }
  if (!config) {
    yield* fail(failed.message, primary.provider.engine, false);
    return;
  }

  // Refs that don't resolve (typo, model removed from config.yaml) or
  // that point at the model that just failed are skipped with a log
  // line — a chain with one bad entry must not lose the good ones.
  const tried = new Set<string>([label(primary)]);
  for (let hop = 0; hop < fallbackRefs.length; hop++) {
    const ref = fallbackRefs[hop]!;
    const found = resolveAnyRef(config, ref);
    // A builder's backup runs with the backup's builder values too.
    const candidate = found ? modelForKind(found, baseInput.agentKind) : null;
    if (!candidate) {
      logger.warn({ msg: 'engine.fallback_unresolved', hop: hop + 1, ref, after: label(current) });
      hops.push({ model: ref, reason: `fallback '${ref}' could not be resolved` });
      continue;
    }
    if (tried.has(label(candidate))) {
      logger.warn({ msg: 'engine.fallback_duplicate', hop: hop + 1, ref, model: label(candidate) });
      continue;
    }
    tried.add(label(candidate));
    // Skip a backup that is marked unavailable while a later one is not.
    const mark = modelUnavailable(modelRef(candidate));
    if (mark) {
      const laterAvailable = fallbackRefs.slice(hop + 1).some((r) => {
        const c = resolveAnyRef(config, r);
        return c !== null && !tried.has(label(c)) && modelUnavailable(modelRef(c)) === null;
      });
      if (laterAvailable) {
        logger.info({ msg: 'engine.fallback_skip_unavailable', hop: hop + 1, model: label(candidate), since: mark.since });
        hops.push({ model: label(candidate), reason: unavailableReason(mark) });
        continue;
      }
    }
    if (overflowWindow > 0 && candidate.model.contextWindow <= overflowWindow) {
      logger.info({ msg: 'engine.fallback_skip_context', hop: hop + 1, model: label(candidate), window: candidate.model.contextWindow, tooBigFor: overflowWindow });
      hops.push({
        model: label(candidate),
        reason: `not tried: its context window (${candidate.model.contextWindow.toLocaleString('en-US')}) is no larger than the one the conversation did not fit`,
      });
      continue;
    }
    if (!engineRegistry[candidate.provider.engine]) {
      logger.warn({ msg: 'engine.fallback_engine_missing', hop: hop + 1, ref, engine: candidate.provider.engine });
      hops.push({ model: label(candidate), reason: `engine '${candidate.provider.engine}' not registered` });
      continue;
    }

    const previousError = failed.message ?? '';
    logger.info({
      msg: 'engine.fallback_to',
      hop: hop + 1,
      previous: label(current),
      previous_error: previousError.slice(0, REASON_MAX),
      fallback_provider: candidate.providerName,
      fallback_model: candidate.modelId,
    });
    // Make the switch visible: persisted (history marks the turn) and
    // broadcast (live clients show a chip + notice). `requested` stays
    // the persona's primary across every hop so the chip always reads
    // "primary → who actually answered"; `hops` carries the full chain.
    yield {
      kind: 'model_fallback',
      ts: Date.now(),
      engine: 'somora',
      requested: label(primary),
      actual: label(candidate),
      reason: previousError.slice(0, REASON_MAX),
      hops: [...hops],
    };

    // Recompute the watchdog timeout for the candidate's engine — the
    // previous value would otherwise stick (e.g. claude-cli 300s used
    // against a 20-min openai-compatible fallback would false-positive
    // long local-model runs).
    const input: TurnInput = {
      ...baseInput,
      resolvedModel: candidate,
      idleTimeoutMs: pickIdleTimeoutForEngine(config.engineWatchdog, candidate.provider.engine),
    };
    // The relaxed limit while a tool runs belongs to the engine too: an
    // openai-compatible primary has none, and a CLI backup then cut a
    // 5-minute agent_ask off at its normal idle limit (Fable review
    // 2026-11-10 Nr. 16, the fallback twin of a Juni-Audit fix).
    const toolIdle = pickToolIdleTimeoutForEngine(config, candidate.provider.engine);
    if (toolIdle !== undefined) input.toolIdleTimeoutMs = toolIdle;
    else delete input.toolIdleTimeoutMs;
    if (args.thinkingFromModel) {
      const own = candidate.model.reasoning?.default;
      if (own) input.thinking = own;
      else delete input.thinking;
    }
    current = candidate;
    failed.message = null;
    for await (const ev of attempt(current, input, onFail)) {
      yield ev;
    }
    // Read through a call: after the `= null` above TypeScript keeps
    // the property narrowed to null and cannot see the callback write.
    const hopFailure = readFailure(failed);
    noteOutcome(candidate, hopFailure);
    if (hopFailure === null) return;
    hops.push({ model: label(candidate), reason: hopFailure.slice(0, REASON_MAX) });
    logger.error({
      msg: 'engine.fallback_failed_too',
      hop: hop + 1,
      model: label(candidate),
      error: hopFailure.slice(0, REASON_MAX),
      chain: hops,
    });
  }

  // Every candidate died before producing anything. The one `error`
  // row the user sees must name ALL failures — a raw last-hop error
  // with no hint why that model was asked at all looks like "the agent
  // does not answer" (2026-09-06 Astra report).
  const summary =
    hops.length === 1
      ? hops[0]!.reason
      : `All ${hops.length} models failed. ` + hops.map((h) => `${h.model}: ${h.reason}`).join(' — ');
  yield* fail(summary, current.provider.engine, true);
}

function readFailure(holder: { message: string | null }): string | null {
  return holder.message;
}

function pickIdleTimeoutForEngine(
  cfg: import('../config/types.ts').EngineWatchdogConfig,
  engine: import('../config/types.ts').EngineName,
): number {
  switch (engine) {
    case 'claude-cli':
      return cfg.claudeCliIdleMs;
    case 'codex-cli':
      return cfg.codexCliIdleMs;
    case 'grok-cli':
      return cfg.grokCliIdleMs;
    case 'agy-cli':
      return cfg.agyCliIdleMs;
    case 'openai-compatible':
      return cfg.openaiCompatibleIdleMs;
  }
}

/**
 * Relaxed idle threshold to use while a tool call is outstanding on a CLI
 * engine — the MCP tool timeout, so a legit long tool isn't cut off by
 * the much shorter normal idle watchdog (Juni-Audit 2026-06). Returns
 * undefined for openai-compatible (it disarms the watchdog during its own
 * in-process tool loop instead).
 */
export function pickToolIdleTimeoutForEngine(
  config: Config,
  engine: EngineName,
): number | undefined {
  switch (engine) {
    case 'claude-cli':
      return config.claudeCli.mcpToolTimeoutMs;
    case 'codex-cli':
      return config.codexCli.toolTimeoutSec * 1000;
    case 'grok-cli':
    case 'agy-cli':
      // No grok-/agy-specific knob (the MCP-side timeout is grok's own); the
      // question here is only "how long may a tool run before the
      // engine counts as wedged", so borrow the larger sibling budget.
      return Math.max(config.claudeCli.mcpToolTimeoutMs, config.codexCli.toolTimeoutSec * 1000);
    case 'openai-compatible':
      return undefined;
  }
}
