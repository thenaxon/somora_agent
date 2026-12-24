// Tests for the tmux attention state machine (attention.ts).
//
// Run: npx tsx src/tmux/attention.test.mts
//
// Focus: the anti-double-trigger contract (design doc §3.2) — a
// completion the origin agent observed itself must NEVER wake it, a
// missed completion must wake it exactly once.

import assert from 'node:assert/strict';
import {
  initialAttentionState,
  resumeAttentionState,
  toDisplay,
  stepAttention,
  type AttentionSessionState,
  type AttentionStepInput,
} from './attention.ts';

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) pass++;
  else {
    fail++;
    console.error(`FAIL: ${name} ${detail}`);
  }
}

const ORIGIN = { agent: 'ada', session: 'main' };
const CFG = { wake: true, cooldownS: 60, dailyCapPerSession: 3 };
const T0 = Date.parse('2026-07-27T12:00:00Z');

function step(
  state: AttentionSessionState,
  over: Partial<AttentionStepInput> & { tuiState: AttentionStepInput['tuiState']; now: number },
) {
  return stepAttention({
    state,
    observation: null,
    origin: ORIGIN,
    originBusy: false,
    config: CFG,
    ...over,
  });
}

// ── baseline: no wake salvo over already-idle sessions ────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  check('baseline ready fires nothing', r.action.kind === 'none');
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000 });
  check('ready without prior running never fires', r.action.kind === 'none');
  check('no pending accumulated', r.state.pending === null);
}

// ── happy path: running → ready, missed → wake in the SAME tick ──────
// (idle origin, nothing observed, no cooldown: the transition tick
// wakes directly — no artificial extra-tick latency)
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'running', now: T0 + 3000 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 6000 });
  check('missed completion wakes on the transition tick', r.action.kind === 'wake');
  check('wake disarms', r.state.disarmed === true);
  check('wake counts', r.state.wakesToday === 1);
  check('needsAttention persists until observed', r.state.needsAttention === true);
  // Ignored wake never repeats.
  r = step(r.state, { tuiState: 'ready', now: T0 + 9000 });
  check('ignored wake is not repeated', r.action.kind === 'none' && r.state.pending === null);
}

// ── anti-double-trigger A: origin observed while its turn ran ─────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  // Origin's wait_idle is blocking inside its turn → busy while the
  // event fires.
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000, originBusy: true });
  check('event fires while origin busy', r.action.kind === 'event');
  // Still busy next tick → defer, no wake.
  r = step(r.state, { tuiState: 'ready', now: T0 + 6000, originBusy: true });
  check('busy origin defers wake', r.action.kind === 'none' && r.state.pending !== null);
  // Turn ended; the agent's wait_idle recorded a ready-observation
  // AFTER the run was last seen running → suppressed, no wake ever.
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 9000,
    observation: {
      lastObservedAt: T0 + 4000,
      agent: 'ada',
      session: 'main',
      sawState: 'ready',
    },
  });
  check('observed completion suppresses wake', r.action.kind === 'observed');
  check('observed clears needsAttention', r.state.needsAttention === false);
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 12_000,
    observation: {
      lastObservedAt: T0 + 4000,
      agent: 'ada',
      session: 'main',
      sawState: 'ready',
    },
  });
  check('nothing fires after observed', r.action.kind === 'none');
}

// ── anti-double-trigger B: same-tick observation beats wake ───────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 3000,
    observation: {
      lastObservedAt: T0 + 3000,
      agent: 'ada',
      session: 'main',
      sawState: 'ready',
    },
  });
  check('same-tick observation suppresses immediately', r.action.kind === 'observed');
}

// ── anti-double-trigger C: watcher detection LAGS the agent's look ────
// The agent's wait_idle saw ready at T+1s; the watcher's transition
// tick is at T+3s. The observation timestamp is BEFORE the watcher's
// eventAt — it must still suppress (sawState-based rule, not eventAt).
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 3000,
    observation: {
      lastObservedAt: T0 + 1000,
      agent: 'ada',
      session: 'main',
      sawState: 'ready',
    },
  });
  check('lagged watcher detection still suppressed', r.action.kind === 'observed', r.action.kind);
}

// ── a mid-run capture (saw running) does NOT suppress ─────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'running', now: T0 + 3000 });
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 6000,
    observation: {
      lastObservedAt: T0 + 4000,
      agent: 'ada',
      session: 'main',
      sawState: 'running',
    },
  });
  check('saw-running observation does not suppress the wake', r.action.kind === 'wake', r.action.kind);
}

// ── observation by a DIFFERENT agent does not count ───────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 3000,
    observation: { lastObservedAt: T0 + 3000, agent: 'bea', session: 'main' },
  });
  check('foreign observation does not stop the wake', r.action.kind === 'wake');
}

// ── disarm/re-arm cycle ───────────────────────────────────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000 }); // wake #1
  check('setup: first wake fired', r.action.kind === 'wake');
  const wakeAt = T0 + 3000;
  // User drives the session manually: running → ready with NO origin
  // interaction → disarmed, no new event.
  r = step(r.state, { tuiState: 'running', now: T0 + 9000 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 12_000 });
  check('disarmed session fires no event on user-driven cycle', r.action.kind === 'none');
  // Origin comes back (observation after the wake) → re-armed; the
  // next completion (cooldown long passed) wakes again.
  r = step(r.state, {
    tuiState: 'running',
    now: T0 + 100_000,
    observation: { lastObservedAt: wakeAt + 1000, agent: 'ada', session: 'main' },
  });
  check('origin interaction re-arms', r.state.disarmed === false);
  r = step(r.state, {
    tuiState: 'ready',
    now: T0 + 103_000,
    observation: { lastObservedAt: wakeAt + 1000, agent: 'ada', session: 'main' },
  });
  check('re-armed session wakes again', r.action.kind === 'wake', r.action.kind);
}

// ── cooldown ──────────────────────────────────────────────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 6000 }); // wake #1
  // Re-arm + new cycle within the 60s cooldown.
  const obs = { lastObservedAt: T0 + 7000, agent: 'ada', session: 'main' };
  r = step(r.state, { tuiState: 'running', now: T0 + 10_000, observation: obs });
  r = step(r.state, { tuiState: 'ready', now: T0 + 13_000, observation: obs });
  check('event inside cooldown', r.action.kind === 'event');
  r = step(r.state, { tuiState: 'ready', now: T0 + 16_000, observation: obs });
  check('wake deferred during cooldown', r.action.kind === 'none' && r.state.pending !== null);
  r = step(r.state, { tuiState: 'ready', now: T0 + 70_000, observation: obs });
  check('wake fires after cooldown', r.action.kind === 'wake');
}

// ── daily cap ─────────────────────────────────────────────────────────
{
  let s = initialAttentionState();
  let now = T0;
  const obsBase = { agent: 'ada', session: 'main' };
  const transitionActions: string[] = [];
  for (let i = 0; i < 4; i++) {
    let r = step(s, {
      tuiState: 'running',
      now: (now += 61_000),
      observation: { lastObservedAt: now - 500, ...obsBase },
    });
    s = r.state;
    r = step(s, { tuiState: 'ready', now: (now += 61_000) });
    s = r.state;
    transitionActions.push(r.action.kind);
  }
  check(
    'cap: 3 wakes then cap_reached (cap=3)',
    transitionActions.join(',') === 'wake,wake,wake,cap_reached',
    transitionActions.join(','),
  );
  check('cap keeps the flag', s.needsAttention === true);
  check('cap consumed no 4th wake', s.wakesToday === 3);
  // Next UTC day resets the counter.
  const nextDay = now + 24 * 3600 * 1000;
  let r = step(s, {
    tuiState: 'running',
    now: nextDay,
    observation: { lastObservedAt: now - 500, ...obsBase },
  });
  r = step(r.state, { tuiState: 'ready', now: nextDay + 3000 });
  check('day rollover resets the cap', r.action.kind === 'wake', r.action.kind);
}

// ── daily cap is said, not silent (2026-12-04: a session stopped getting
//    wakes at 04:11 and stood at a dialog for 46 min) ─────────────────
{
  let s = initialAttentionState();
  let now = T0;
  const obsBase = { agent: 'ada', session: 'main' };
  const wakes: Array<{ kind: string; lastToday?: boolean }> = [];
  for (let i = 0; i < 4; i++) {
    let r = step(s, { tuiState: 'running', now: (now += 61_000), observation: { lastObservedAt: now - 500, ...obsBase } });
    s = r.state;
    r = step(s, { tuiState: 'ready', now: (now += 61_000) });
    s = r.state;
    wakes.push(r.action as { kind: string; lastToday?: boolean });
  }
  check(
    'only the wake that uses up the day says it is the last',
    wakes.map((w) => (w.kind === 'wake' ? String(w.lastToday) : w.kind)).join(',') === 'false,false,true,cap_reached',
    JSON.stringify(wakes),
  );
  check('a suppressed event shows wake_suppressed: daily_cap', toDisplay(s).wake_suppressed === 'daily_cap');
  const r = step(s, { tuiState: 'ready', now: now + 24 * 3600 * 1000 });
  check('a new day clears wake_suppressed', toDisplay(r.state).wake_suppressed === null);
}

// ── the next dialog comes up before the watcher looks again ──────────
// 2026-12-04 04:00: the origin answered a dialog, the CLI asked the next
// question within one poll, the watcher saw blocked → blocked and never
// woke; the dialog stood until 04:56.
{
  const obsBase = { agent: 'ada', session: 'main' };
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'blocked', now: T0 + 3000 });
  check('first dialog wakes', r.action.kind === 'wake');
  // The origin reads it and answers (send) at +20 s; its look 600 ms
  // later already shows the CLI working.
  const answered = { ...obsBase, lastObservedAt: T0 + 20_600, sawState: 'running' as const, answeredAt: T0 + 20_000 };
  r = step(r.state, { tuiState: 'blocked', now: T0 + 21_000, observation: answered });
  check('right after the answer: no event yet (the pane may not have redrawn)', r.action.kind === 'none');
  r = step(r.state, { tuiState: 'blocked', now: T0 + 27_000, observation: answered });
  check('still at a dialog 5 s after the answer: a new event', r.action.kind === 'event' || r.action.kind === 'wake', r.action.kind);
  r = step(r.state, { tuiState: 'blocked', now: T0 + 90_000, observation: answered });
  const woke = r.action.kind === 'wake';
  check('…which wakes once the cooldown is over', woke, r.action.kind);
  r = step(r.state, { tuiState: 'blocked', now: T0 + 200_000, observation: answered });
  check('one answer, one new event: no repeat', r.action.kind === 'none');

  // The send's own look already showed the next dialog: the origin saw it.
  let q = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  q = step(q.state, { tuiState: 'blocked', now: T0 + 3000, config: { ...CFG, wake: true } });
  const sawNext = { ...obsBase, lastObservedAt: T0 + 20_600, sawState: 'blocked' as const, answeredAt: T0 + 20_000 };
  q = step(q.state, { tuiState: 'blocked', now: T0 + 27_000, observation: { ...sawNext, answeredSaw: 'blocked' as const } });
  check('the answer showed the next dialog: the origin knows, no event', q.action.kind === 'none', q.action.kind);
  // …and a later look without a state does not undo that.
  q = step(q.state, { tuiState: 'blocked', now: T0 + 30_000, observation: { ...obsBase, lastObservedAt: T0 + 29_000, answeredAt: T0 + 20_000, answeredSaw: 'blocked' as const } });
  check('a later state-less look keeps it seen', q.action.kind === 'none', q.action.kind);

  // An answer from an earlier session of the same name: the new one
  // starts at a dialog, the old answer must not count.
  let o2 = step(initialAttentionState(), { tuiState: 'blocked', now: T0 + 100_000 });
  const stale = { ...obsBase, lastObservedAt: T0 + 50_600, sawState: 'running' as const, answeredAt: T0 + 50_000 };
  o2 = step(o2.state, { tuiState: 'blocked', now: T0 + 110_000, observation: stale });
  check('an answer from before the session was watched is ignored', o2.action.kind === 'none', o2.action.kind);
  // …but an answer to THIS session before the watcher's first look counts.
  let early = step(initialAttentionState(), { tuiState: 'blocked', now: T0 + 100_000, createdAt: T0 + 40_000 });
  early = step(early.state, { tuiState: 'blocked', now: T0 + 110_000, observation: stale, createdAt: T0 + 40_000 });
  check('an answer after creation but before the first look counts', early.action.kind === 'wake' || early.action.kind === 'event', early.action.kind);

  // No answer at all: the same dialog, no second event.
  let n = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  n = step(n.state, { tuiState: 'blocked', now: T0 + 3000 });
  n = step(n.state, { tuiState: 'blocked', now: T0 + 120_000, observation: { ...obsBase, lastObservedAt: T0 + 60_000, sawState: 'blocked' as const } });
  check('looked but did not answer: no new event', n.action.kind === 'none');
}

// ── wake:false = events only ──────────────────────────────────────────
{
  const cfg = { ...CFG, wake: false };
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0, config: cfg });
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000, config: cfg });
  check('wake:false still fires event', r.action.kind === 'event');
  r = step(r.state, { tuiState: 'ready', now: T0 + 6000, config: cfg });
  check('wake:false never wakes', r.action.kind === 'none');
  check('wake:false keeps the flag', r.state.needsAttention === true && r.state.pending === null);
}

// ── a new run clears a stale pending (moment passed) ──────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000, originBusy: true }); // event, deferred
  r = step(r.state, { tuiState: 'running', now: T0 + 6000, originBusy: true });
  check('new running clears pending', r.state.pending === null);
  r = step(r.state, { tuiState: 'ready', now: T0 + 9000 });
  check('next completion re-fires (wakes)', r.action.kind === 'wake', r.action.kind);
}

// ── blocked: a dialog waits for an answer ─────────────────────────────
{
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'blocked', now: T0 + 3000, originBusy: true });
  check('running→blocked fires an event', r.action.kind === 'event');
  check('the event is a blocked one', r.state.pending?.reason === 'blocked');
  r = step(r.state, { tuiState: 'blocked', now: T0 + 6000 });
  check('blocked wakes once the origin is free', r.action.kind === 'wake' && r.action.reason === 'blocked', JSON.stringify(r.action));
  r = step(r.state, { tuiState: 'blocked', now: T0 + 9000 });
  check('no second wake while still blocked', r.action.kind === 'none');
}
{
  let r = step(initialAttentionState(), { tuiState: 'blocked', now: T0 });
  r = step(r.state, { tuiState: 'blocked', now: T0 + 3000 });
  check('blocked from the first look: no event (baseline)', r.action.kind === 'none' && r.state.pending === null);
}
{
  // The origin saw the dialog itself (its prompt or wait_idle returned blocked).
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'blocked', now: T0 + 3000, originBusy: true });
  r = step(r.state, {
    tuiState: 'blocked',
    now: T0 + 6000,
    observation: { lastObservedAt: T0 + 2500, agent: 'ada', session: 'main', sawState: 'blocked' },
  });
  check('a blocked dialog the origin saw is not woken for', r.action.kind === 'observed', r.action.kind);
  // A look that saw ready does not count as having seen the dialog.
  let q = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  q = step(q.state, { tuiState: 'blocked', now: T0 + 3000, originBusy: true });
  q = step(q.state, {
    tuiState: 'blocked',
    now: T0 + 6000,
    observation: { lastObservedAt: T0 + 2500, agent: 'ada', session: 'main', sawState: 'ready' },
  });
  check('a look that saw ready does not suppress a blocked wake', q.action.kind === 'wake');
}
{
  // The dialog was answered elsewhere and the agent finished: the blocked
  // event goes, the completion comes.
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'blocked', now: T0 + 3000, originBusy: true });
  r = step(r.state, { tuiState: 'ready', now: T0 + 6000, originBusy: true });
  check('blocked→ready turns into a completion event', r.state.pending?.reason === 'ready', JSON.stringify(r.state.pending));
}
{
  // unknown (e.g. a transcript viewer) keeps the previous state.
  let r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  r = step(r.state, { tuiState: 'unknown', now: T0 + 3000 });
  check('unknown keeps running', r.state.lastState === 'running' && r.action.kind === 'none');
  r = step(r.state, { tuiState: 'ready', now: T0 + 6000, originBusy: true });
  check('then ready completes as usual', r.action.kind === 'event');
}

// ── task timing: from ready→running until ready again, dialogs included ──
{
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  r = step(r.state, { tuiState: 'running', now: T0 + 3000 });
  check('a task starts when the agent leaves ready', r.state.taskStartedAt === T0 + 3000);
  r = step(r.state, { tuiState: 'blocked', now: T0 + 6000, originBusy: true });
  r = step(r.state, { tuiState: 'running', now: T0 + 9000, originBusy: true });
  check('a dialog in between does not restart the task', r.state.taskStartedAt === T0 + 3000);
  r = step(r.state, { tuiState: 'ready', now: T0 + 63_000, originBusy: true });
  check('ready again: the task took start → ready', r.state.lastTaskMs === 60_000 && r.state.taskStartedAt === null, JSON.stringify([r.state.lastTaskMs, r.state.taskStartedAt]));
  const d = toDisplay(r.state);
  check('the mirror carries the timing', d.last_task_ms === 60_000 && d.task_started_at === null);
}
{
  // A task that begins at a dialog (ready → blocked → running) is timed from the dialog.
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  r = step(r.state, { tuiState: 'blocked', now: T0 + 3000, originBusy: true });
  r = step(r.state, { tuiState: 'running', now: T0 + 6000, originBusy: true });
  r = step(r.state, { tuiState: 'ready', now: T0 + 33_000, originBusy: true });
  check('a task that starts at a dialog is timed from it', r.state.lastTaskMs === 30_000, String(r.state.lastTaskMs));
  // At a startup dialog from the first look.
  const b = step(initialAttentionState(), { tuiState: 'blocked', now: T0 });
  check('first look blocked: timed from then', b.state.taskStartedAt === T0);
}
{
  // Working at the first look: the task runs at least since then.
  const r = step(initialAttentionState(), { tuiState: 'running', now: T0 });
  check('first look working: task started then', r.state.taskStartedAt === T0);
}

// ── task timing: from the prompt, and the agent's /new is no task ──
{
  const obs = (o: Record<string, number>) => ({ lastObservedAt: T0, agent: 'ada', ...o });
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  // prompted at +1 s, the watcher sees it working at +4 s: the task runs since +1 s
  r = step(r.state, { tuiState: 'running', now: T0 + 4000, observation: obs({ promptedAt: T0 + 1000 }) });
  check('a task runs since its prompt', r.state.taskStartedAt === T0 + 1000, String(r.state.taskStartedAt));
  r = step(r.state, { tuiState: 'ready', now: T0 + 31_000, observation: obs({ promptedAt: T0 + 1000 }), originBusy: true });
  check('its length counts from the prompt', r.state.lastTaskMs === 30_000, String(r.state.lastTaskMs));
  // the old prompt does not start the next task
  r = step(r.state, { tuiState: 'running', now: T0 + 40_000, observation: obs({ promptedAt: T0 + 1000 }), originBusy: true });
  check('a prompt from before the last task ended is not this task\'s start', r.state.taskStartedAt === T0 + 40_000);
  r = step(r.state, { tuiState: 'ready', now: T0 + 50_000, originBusy: true });
  // new_conversation from +60 s to +62 s; the watcher sees the /new at +61 s
  const reset = obs({ resetFrom: T0 + 60_000, resetTo: T0 + 62_000 });
  r = step(r.state, { tuiState: 'running', now: T0 + 61_000, observation: reset, originBusy: true });
  r = step(r.state, { tuiState: 'ready', now: T0 + 63_000, observation: reset, originBusy: true });
  check('the agent\'s /new is no task: the last length stays', r.state.lastTaskMs === 10_000, String(r.state.lastTaskMs));
  // /new and a prompt right after, the watcher never saw idle in between
  const both = obs({ resetFrom: T0 + 70_000, resetTo: T0 + 72_000, promptedAt: T0 + 72_500 });
  r = step(r.state, { tuiState: 'running', now: T0 + 71_000, observation: both, originBusy: true });
  r = step(r.state, { tuiState: 'ready', now: T0 + 92_500, observation: both, originBusy: true });
  check('/new then a prompt in one run: the task counts from the prompt', r.state.lastTaskMs === 20_000, String(r.state.lastTaskMs));
}
{
  // A prompt whose task ran between two looks does not start a later one.
  const o = { lastObservedAt: T0, agent: 'ada', promptedAt: T0 + 1000 };
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 3000, observation: o });
  check('a fresh prompt the agent has not started on stays usable', r.state.taskEndedAt === null);
  r = step(r.state, { tuiState: 'ready', now: T0 + 20_000, observation: o });
  r = step(r.state, { tuiState: 'running', now: T0 + 600_000, observation: o, originBusy: true });
  check('a spent prompt is not the start of a task begun by hand later', r.state.taskStartedAt === T0 + 600_000, String(r.state.taskStartedAt));
}
{
  // A short task ran between two looks, then /new within seconds: the
  // /new is still no task, the earlier prompt is not its start.
  const o = { lastObservedAt: T0, agent: 'ada', promptedAt: T0 + 1000, resetFrom: T0 + 5000 };
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  r = step(r.state, { tuiState: 'ready', now: T0 + 4000, observation: o });
  r = step(r.state, { tuiState: 'running', now: T0 + 6000, observation: o, originBusy: true });
  check('a prompt before the /new is not the /new\'s start', r.state.taskStartedAt === T0 + 6000, String(r.state.taskStartedAt));
  r = step(r.state, { tuiState: 'ready', now: T0 + 8000, observation: { ...o, resetTo: T0 + 7500 }, originBusy: true });
  check('so the /new stays no task', r.state.lastTaskMs === null, String(r.state.lastTaskMs));
}
{
  // First look already working, just after a prompt: timed from the prompt.
  const r = step(initialAttentionState(), { tuiState: 'running', now: T0 + 3000, observation: { lastObservedAt: T0, agent: 'ada', promptedAt: T0 + 1000 } });
  check('first look working after a prompt: since the prompt', r.state.taskStartedAt === T0 + 1000);
}
{
  // The rule of a dialog is shown while blocked, and gone after.
  let r = step(initialAttentionState(), { tuiState: 'ready', now: T0 });
  r = step(r.state, { tuiState: 'blocked', rule: 'permission_required', now: T0 + 1000, originBusy: true });
  check('blocked: the rule is shown', toDisplay(r.state).rule === 'permission_required');
  r = step(r.state, { tuiState: 'running', now: T0 + 2000, originBusy: true });
  check('not blocked: no rule', toDisplay(r.state).rule === null);
}

// ── the server restarts: it goes on from the mirror it left ──────────
{
  const UP = T0 + 60_000; // the server is back
  const back = (s: AttentionSessionState, obs: Parameters<typeof resumeAttentionState>[3] = null, createdAt = T0 - 1000) => resumeAttentionState(toDisplay(s), createdAt, UP, obs);
  const look = (sawState: 'ready' | 'running', lastObservedAt: number) => ({ ...ORIGIN, sawState, lastObservedAt });
  const working = step(initialAttentionState(), { tuiState: 'running', now: T0 }).state;

  let r = step(back(working)!, { tuiState: 'ready', now: UP + 3000 });
  check('finished while the server was away: wakes', r.action.kind === 'wake');
  r = step(back(working)!, { tuiState: 'ready', now: UP + 3000, observation: look('ready', T0 + 500) });
  check('a look from before it worked does not count as seen', r.action.kind === 'wake');
  r = step(back(working)!, { tuiState: 'ready', now: UP + 3000, observation: look('ready', UP + 1000) });
  check('seen after the restart: no wake', r.action.kind === 'observed');
  r = step(back(working)!, { tuiState: 'running', now: UP + 3000 });
  check('still at work: the task keeps its start', r.action.kind === 'none' && r.state.taskStartedAt === T0);
  r = step(back(working)!, { tuiState: 'blocked', now: UP + 3000 });
  check('a dialog that came meanwhile wakes', r.action.kind === 'wake');

  // Finished before, the wake held back by a turn of the origin.
  const held = step(working, { tuiState: 'ready', now: T0 + 6000, originBusy: true }).state;
  r = step(back(held)!, { tuiState: 'ready', now: UP + 3000 });
  check('a wake that was waiting is not lost', r.action.kind === 'wake');
  r = step(back(held)!, { tuiState: 'ready', now: UP + 3000, observation: look('ready', T0 + 7000) });
  check('unless the origin has looked', r.action.kind === 'observed');

  // Woken before: not again, and the count of the day goes on.
  const woken = step(working, { tuiState: 'ready', now: T0 + 6000 }).state;
  check('(woken)', woken.disarmed && woken.wakesToday === 1);
  r = step(back(woken)!, { tuiState: 'ready', now: UP + 3000 });
  check('woken already: not a second time', r.action.kind === 'none' && r.state.wakesToday === 1);
  check('ignored wake stays disarmed', back(woken)!.disarmed && !back(woken, look('ready', T0 + 9000))!.disarmed);

  // Idle all along, or another session under the same name.
  const idle = step(initialAttentionState(), { tuiState: 'ready', now: T0 }).state;
  r = step(back(idle, null, 0)!, { tuiState: 'ready', now: UP + 3000 });
  check('idle before and after fires nothing', r.action.kind === 'none');
  check('an older session of this name is not resumed', back(working, null, T0 + 30_000) === null);
  check('never looked at: nothing to resume', back(initialAttentionState()) === null);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
assert.ok(true);
