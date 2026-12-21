// Per-session AbortController registry for in-flight chat turns.
// /chat/send creates a controller, stores it under <agent>/<session>,
// passes the signal through runChatTurn → engine adapters. /chat/abort
// looks the controller up + aborts. Cleanup on turn-end via the
// release() callback (analog to session-queue's release pattern).
//
// In-memory only — server restart drops controllers. Any in-flight
// turn at restart-time is already gone (the engine subprocess died
// with somora). Fresh state on boot is correct.

import { logger } from './logger.ts';

interface ActiveTurn {
  controller: AbortController;
  startedAt: number;
  turnId?: string;
  /** Its end was told already (on abort, before the turn unwinds). */
  told?: boolean;
}

const active = new Map<string, ActiveTurn>();

/** Told when a turn is over, however it ended. */
export type TurnEnded = (agent: string, session: string, turnId: string) => void;
const enders = new Set<TurnEnded>();

/** Hears of every turn that ends; gives the way to stop hearing. */
export function onTurnEnd(listener: TurnEnded): () => void {
  enders.add(listener);
  return () => enders.delete(listener);
}

/** The turn that runs in this session now, if one does. One that was
 *  stopped no longer counts, though it may not have unwound yet. */
export function runningTurn(agent: string, session: string): string | undefined {
  const entry = active.get(key(agent, session));
  return entry && !entry.controller.signal.aborted ? entry.turnId : undefined;
}

/** Tells of the end once, whichever comes first: the stop or the unwinding. */
function endOf(agent: string, session: string, entry: ActiveTurn): void {
  if (!entry.turnId || entry.told) return;
  entry.told = true;
  tellEnded(agent, session, entry.turnId);
}

function tellEnded(agent: string, session: string, turnId: string): void {
  for (const ended of enders) {
    try {
      ended(agent, session, turnId);
    } catch (err) {
      logger.warn({ msg: 'chat.turn_end_listener_failed', agent, session, err: (err as Error).message });
    }
  }
}

function key(agent: string, session: string): string {
  return `${agent}/${session}`;
}

/**
 * Register a fresh controller for this turn and return its signal +
 * a release() callback. Call release() in a finally to clean up.
 * If a previous turn for the same session is still registered (which
 * shouldn't happen given the session-lock, but defense in depth),
 * abort it first to prevent leaks.
 */
export function registerChatAbort(
  agent: string,
  session: string,
  turnId?: string,
): { signal: AbortSignal; release: () => void } {
  const k = key(agent, session);
  const existing = active.get(k);
  if (existing) {
    existing.controller.abort();
    // Its own release finds the new one and stays quiet: it ends here.
    endOf(agent, session, existing);
    logger.warn({
      msg: 'chat.abort.replaced_prior',
      agent,
      session,
      hint: 'second turn registered while a previous controller still active — aborting old',
    });
  }
  const controller = new AbortController();
  const entry: ActiveTurn = { controller, startedAt: Date.now(), ...(turnId ? { turnId } : {}) };
  active.set(k, entry);
  return {
    signal: controller.signal,
    release: () => {
      const cur = active.get(k);
      if (cur && cur.controller === controller) {
        active.delete(k);
        endOf(agent, session, entry);
      }
    },
  };
}

/**
 * Trigger the abort signal for an in-flight turn. Returns whether
 * there was something to abort. Idempotent — second call when
 * nothing's running returns false. With `turnId`, only that turn is
 * stopped: a client stopping its own turn (somora acp) must not stop
 * another client's turn that runs in the session meanwhile.
 */
export function triggerChatAbort(agent: string, session: string, turnId?: string): {
  aborted: boolean;
  ms_running?: number;
} {
  const k = key(agent, session);
  const entry = active.get(k);
  if (!entry) return { aborted: false };
  if (turnId && entry.turnId !== turnId) {
    logger.info({ msg: 'chat.abort.other_turn', agent, session, wanted: turnId, running: entry.turnId ?? null });
    return { aborted: false };
  }
  entry.controller.abort();
  // What the turn used is let go now, not only once it has unwound.
  endOf(agent, session, entry);
  const ms_running = Date.now() - entry.startedAt;
  // Leave the entry in place — the runChatTurn finally-block calls
  // release() to remove it. Removing here would race with the
  // release-after-abort detection.
  logger.info({
    msg: 'chat.abort.triggered',
    agent,
    session,
    ms_running,
  });
  return { aborted: true, ms_running };
}
