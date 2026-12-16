// What happens to cards without anyone asking (private design: projects
// board, stage C):
//
//   - a card in Ready starts by itself when its agent is free in its
//     folder, in the order of the column (one card per agent and folder);
//     the agent is the card's holder (the relay, service.ts), and a card
//     the person holds never starts by itself;
//   - a card whose model is marked unavailable waits in Ready until the
//     mark runs out;
//   - a card turn that ends without a hand-in gets one reminder; ending
//     again without one makes the card stuck, with a notice;
//   - after a restart a round goes on where it was cut, and a card whose
//     session is gone says so instead of sitting In progress;
//   - the card's state (queued, running, needs you, …) is derived here,
//     never stored;
//   - a card with a due date gets its early warning and its due reminder
//     (reminders.ts), each once per due time.
//
// A card the person took into In progress ("I am working on it") has no
// run: nothing here starts, resumes, reminds or watches it — every
// probe, the queue and the restart look at cards with a run only. Its
// state is `yours`, as in Ready.
//
// The probes into the running server (session locks, open questions,
// tmux, the work ledger, model marks) come in through configureCardAuto;
// the tests wire fakes.

import { programOfCommand } from '../../tmux/program-status.ts';
import type { Config } from '../../config/types.ts';
import { logger } from '../../server/logger.ts';
import type { NormalizedEvent } from '../../types/events.ts';
import type { ProjectFrontmatter } from '../types.ts';
import {
  allLiveCards,
  CardBusyError,
  CardError,
  cardUrl,
  claimedOf,
  dispatchRound,
  effectiveSpec,
  holderNow,
  noticeKey,
  openItems,
  ownerOf,
  specFor,
  startCard,
} from './service.ts';
import { dueDate, dueTimeOf } from './overview.ts';
import { dueMessage, dueNotice, firstFireMs, notifyTarget, owedReminder } from './reminders.ts';
import { appendCardEvent, readCard, readCardHistory, withCardsLock } from './store.ts';
import type { Card, CardEvent, CardState, CardUsed } from './types.ts';

/** What the server knows about a card session right now. */
export interface CardProbe {
  /** A turn runs (or waits for the lock) in the session. */
  busy: boolean;
  /** When the running turn started. */
  activeSince?: number;
  /** A question to the person waits there (ask_user, a builder's question). */
  question: boolean;
  /** tmux sessions created from the card session: waiting for an approval, at work. */
  tmuxBlocked: string[];
  tmuxRunning: string[];
  /** Work handed out from the session and not back yet (builders, helpers, asks): to whom. */
  delegated: string[];
  /** Of those, the ones with a question to the person open in their own session. */
  delegatedAsking: string[];
}

export interface CardAutoRuntime {
  config(): Config;
  probe(agent: string, session: string): Promise<CardProbe>;
  /** The card's model (or the agent's own) is marked unavailable: until when. */
  modelWait(agent: string, model: string | undefined): Promise<{ model: string; until: number } | null>;
  /** The session exists and is not archived. */
  sessionAlive(agent: string, session: string): Promise<boolean>;
  sessionRows(agent: string, session: string): Promise<NormalizedEvent[]>;
  dispatchWake(args: { agent: string; session: string; text: string; ref: string }): Promise<void>;
  changed(project: string, id: string): void;
  raiseNotice(key: string, notice: { level: 'info' | 'warning' | 'important'; title: string; text: string; url: string }): void;
  resolveNotice(key: string): void;
  /** Wait before looking at a session after a turn (queued turns register). */
  settleDelayMs: number;
}

const IDLE_PROBE: CardProbe = { busy: false, question: false, tmuxBlocked: [], tmuxRunning: [], delegated: [], delegatedAsking: [] };

let rt: CardAutoRuntime = {
  config: () => ({}) as Config,
  probe: async () => IDLE_PROBE,
  modelWait: async () => null,
  sessionAlive: async () => true,
  sessionRows: async () => [],
  dispatchWake: async () => {},
  changed: () => {},
  raiseNotice: () => {},
  resolveNotice: () => {},
  settleDelayMs: 300,
};

export function configureCardAuto(r: Partial<CardAutoRuntime>): void {
  rt = { ...rt, ...r };
}

const now = (): string => new Date().toISOString();
const enabled = (): boolean => Boolean(rt.config().projects?.enabled);

// ── reading the history ────────────────────────────────────────────

/** A card in Ready whose last start was refused, and nothing changed
 *  since (an edit, a move or a restore clears it): the reason. */
export function readyError(history: CardEvent[]): string | null {
  let err: string | null = null;
  for (const ev of history) {
    if (ev.type === 'start_failed') err = ev.error;
    else if (
      ev.type === 'moved' ||
      ev.type === 'edited' ||
      ev.type === 'created' ||
      ev.type === 'unarchived' ||
      ev.type === 'sent_back' ||
      ev.type === 'started' ||
      ev.type === 'queued' ||
      ev.type === 'handed_over' ||
      ev.type === 'checked'
    )
      err = null;
  }
  return err;
}

/** The running round's events: after its start (or the last resume). */
function roundWindow(history: CardEvent[]): CardEvent[] {
  let from = 0;
  history.forEach((ev, i) => {
    if (ev.type === 'started' || ev.type === 'resumed') from = i;
  });
  return history.slice(from);
}

/** In the running round: the error or the stuck note that stands now. */
export function roundTrouble(history: CardEvent[], agent: string): { error?: string; stuck?: string } {
  let error: string | undefined;
  let stuck: string | undefined;
  for (const ev of roundWindow(history)) {
    if (ev.type === 'turn_error' || ev.type === 'start_failed' || ev.type === 'lost') error = ev.error;
    else if (ev.type === 'stuck') stuck = ev.reason;
    else if (ev.type === 'recovered' || ev.type === 'reminded') error = undefined;
    else if ((ev.type === 'plan' || ev.type === 'note') && ev.by === agent) error = undefined;
    else if (ev.type === 'note' && ev.by === 'human') stuck = undefined;
  }
  return { ...(error ? { error } : {}), ...(stuck ? { stuck } : {}) };
}

// ── the state ──────────────────────────────────────────────────────

export interface StateInput {
  card: Card;
  history: CardEvent[];
  /** The agent who works it, or would. */
  agent?: string;
  /** Ready, or In progress without a run: the person holds the card (the
   *  relay); it waits for them, or they are at work on it. */
  yours?: boolean;
  probe?: CardProbe;
  /** Ready: the card the agent has to finish first. */
  behind?: string;
  modelWait?: { model: string; until: number } | null;
}

export function deriveState(i: StateInput): CardState | null {
  const { card } = i;
  if (card.archived) return null;
  if (card.column === 'ready') {
    if (i.yours) return { kind: 'yours' };
    if (!i.agent) return { kind: 'error', reason: 'no agent: pick one on the card or set a project default' };
    const err = readyError(i.history);
    if (err) return { kind: 'error', reason: err };
    if (i.behind) return { kind: 'queued', behind: i.behind };
    if (i.modelWait) return { kind: 'waiting_quota', model: i.modelWait.model, until: new Date(i.modelWait.until).toISOString() };
    return null;
  }
  if (card.column !== 'in_progress') return null;
  // The person took it ("I am working on it"): no round to watch.
  if (!card.run) return i.yours ? { kind: 'yours' } : null;
  const p = i.probe ?? IDLE_PROBE;
  const trouble = roundTrouble(i.history, card.run.agent);
  if (p.question) return { kind: 'needs_you', reason: 'a question waits for your answer in the card session' };
  if (p.tmuxBlocked.length) return { kind: 'needs_you', reason: `tmux ${p.tmuxBlocked.join(', ')} waits for an approval` };
  if (p.delegatedAsking.length) return { kind: 'needs_you', reason: `${p.delegatedAsking.join(', ')} asks a question in its session` };
  if (p.busy) return { kind: 'running', ...(p.activeSince ? { since: new Date(p.activeSince).toISOString() } : {}) };
  if (trouble.error) return { kind: 'error', reason: trouble.error };
  if (trouble.stuck) return { kind: 'stuck', reason: trouble.stuck };
  if (p.tmuxRunning.length) return { kind: 'idle', waitingFor: `tmux ${p.tmuxRunning.join(', ')}` };
  if (p.delegated.length) return { kind: 'idle', waitingFor: p.delegated.join(', ') };
  return { kind: 'idle' };
}

type Entry = { project: ProjectFrontmatter; folder: string; card: Card };
const keyOf = (agent: string, folder: string): string => `${agent}\0${folder}`;

/** Who would start a card in Ready, with which model: its holder (the
 *  relay), with the card's execution only when that is the card's own agent.
 *  `person` when the person holds it; null when no agent is named. */
function starterOf(project: ProjectFrontmatter, card: Card, history: CardEvent[]): { agent: string; model?: string } | 'person' | null {
  const holder = holderNow(project, card, history);
  if (!holder) return null;
  if ('person' in holder) return 'person';
  const owner = ownerOf(project, card);
  const spec = owner && 'agent' in owner && owner.agent === holder.agent ? effectiveSpec(project, card) : specFor(project, card, holder.agent);
  return { agent: holder.agent, ...(spec.execution.model ? { model: spec.execution.model } : {}) };
}

/** The states of a project's cards (the board), worked out together so
 *  "queued behind" sees the whole queue of every project. */
export async function statesFor(slug: string, cards: Card[]): Promise<Map<string, CardState | null>> {
  const out = new Map<string, CardState | null>();
  const wanted = cards.filter((c) => !c.archived && (c.column === 'ready' || c.column === 'in_progress'));
  if (wanted.length === 0) return out;
  const all = await allLiveCards();
  const queue = await queueOrder(all);
  for (const card of wanted) {
    const entry = all.find((e) => e.project.slug === slug && e.card.id === card.id);
    if (!entry) continue;
    out.set(card.id, await stateOfEntry(entry, queue));
  }
  return out;
}

/** Every live card of every project with its state, the queue worked
 *  out once (the cross-project overview). */
export async function liveCardStates(): Promise<Array<Entry & { state: CardState | null }>> {
  const all = await allLiveCards();
  const queue = await queueOrder(all);
  const out: Array<Entry & { state: CardState | null }> = [];
  for (const e of all) {
    const state = e.card.column === 'ready' || e.card.column === 'in_progress' ? await stateOfEntry(e, queue) : null;
    out.push({ ...e, state });
  }
  return out;
}

/** One card's state. */
export async function stateOf(slug: string, card: Card): Promise<CardState | null> {
  return (await statesFor(slug, [card])).get(card.id) ?? null;
}

interface Queue {
  /** agent+folder → the card at work there. */
  working: Map<string, string>;
  /** card id → the card it waits behind. */
  behind: Map<string, string>;
}

/** Who waits behind whom: per agent and folder, the card at work, then
 *  the cards of Ready in their order (refused ones do not hold a place). */
async function queueOrder(all: Entry[]): Promise<Queue> {
  const working = new Map<string, string>();
  for (const e of all) if (e.card.column === 'in_progress' && e.card.run) working.set(keyOf(e.card.run.agent, e.folder), e.card.id);
  const behind = new Map<string, string>();
  const head = new Map(working);
  for (const e of readyInOrder(all)) {
    const history = await readCardHistory(e.project.slug, e.card.id);
    const starter = starterOf(e.project, e.card, history);
    if (!starter || starter === 'person') continue;
    const agent = starter.agent;
    if (readyError(history)) continue;
    const k = keyOf(agent, e.folder);
    const first = head.get(k);
    if (first) behind.set(e.card.id, first);
    else head.set(k, e.card.id);
  }
  return { working, behind };
}

/** Ready in the order cards start: within a project the column's order;
 *  between projects (two on one folder) the head that waits longest. */
function readyInOrder(all: Entry[]): Entry[] {
  const lists = new Map<string, Entry[]>();
  for (const e of all) {
    if (e.card.column !== 'ready') continue;
    const l = lists.get(e.project.slug) ?? [];
    l.push(e);
    lists.set(e.project.slug, l);
  }
  for (const l of lists.values()) l.sort((a, b) => a.card.order - b.card.order || a.card.updated.localeCompare(b.card.updated));
  const out: Entry[] = [];
  const heads = [...lists.values()];
  while (heads.some((l) => l.length > 0)) {
    let best: Entry[] | null = null;
    for (const l of heads) if (l.length > 0 && (!best || l[0]!.card.updated < best[0]!.card.updated)) best = l;
    out.push(best!.shift()!);
  }
  return out;
}

async function stateOfEntry(e: Entry, queue: Queue): Promise<CardState | null> {
  const history = await readCardHistory(e.project.slug, e.card.id);
  if (e.card.column === 'ready') {
    const starter = starterOf(e.project, e.card, history);
    if (starter === 'person') return deriveState({ card: e.card, history, yours: true });
    const agent = starter?.agent;
    const modelWait = starter ? await rt.modelWait(starter.agent, starter.model) : null;
    const behind = queue.behind.get(e.card.id);
    return deriveState({ card: e.card, history, ...(agent ? { agent } : {}), ...(behind ? { behind } : {}), modelWait });
  }
  // Read again since the caller's snapshot: it may have moved on.
  if (e.card.column !== 'in_progress') return deriveState({ card: e.card, history });
  if (!e.card.run) return deriveState({ card: e.card, history, yours: starterOf(e.project, e.card, history) === 'person' });
  const run = e.card.run;
  return deriveState({ card: e.card, history, agent: run.agent, probe: await rt.probe(run.agent, run.session) });
}

// ── starting from Ready ────────────────────────────────────────────

let schedRunning: Promise<string[]> | null = null;
let schedAgain = false;
let kickTimer: NodeJS.Timeout | null = null;

/** Something changed that may let a card start: look soon (coalesced). */
export function kickScheduler(): void {
  if (kickTimer || !enabled()) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    void runScheduler().catch((err: unknown) => logger.warn({ msg: 'cards.scheduler_failed', err: (err as Error).message }));
  }, 150);
  kickTimer.unref?.();
}

/** Start every card in Ready whose agent is free in its folder. One run
 *  at a time; a call during a run makes it look once more. Returns the
 *  ids it started (tests). */
export async function runScheduler(): Promise<string[]> {
  if (schedRunning) {
    schedAgain = true;
    return schedRunning;
  }
  schedRunning = (async () => {
    const started: string[] = [];
    do {
      schedAgain = false;
      started.push(...(await schedulePass()));
    } while (schedAgain);
    return started;
  })();
  try {
    return await schedRunning;
  } finally {
    schedRunning = null;
  }
}

async function schedulePass(): Promise<string[]> {
  if (!enabled()) return [];
  const started: string[] = [];
  const all = await allLiveCards();
  const taken = new Set<string>();
  for (const e of all) if (e.card.column === 'in_progress' && e.card.run) taken.add(keyOf(e.card.run.agent, e.folder));
  for (const e of readyInOrder(all)) {
    const { project, card } = e;
    // The holder starts; a card the person holds waits for them.
    const history = await readCardHistory(project.slug, card.id);
    const starter = starterOf(project, card, history);
    if (!starter || starter === 'person') continue;
    const agent = starter.agent;
    if (readyError(history)) continue;
    const k = keyOf(agent, e.folder);
    if (taken.has(k)) continue;
    // The head of the queue holds the place while it waits, so the order stays.
    taken.add(k);
    if (await rt.modelWait(agent, starter.model)) continue;
    try {
      await startCard(project.slug, card.id, { system: true }, rt.config());
      started.push(card.id);
    } catch (err) {
      if (err instanceof CardBusyError) continue;
      if (err instanceof CardError && err.status === 400) {
        await refuse(project.slug, card, err.message);
        continue;
      }
      // 409: started meanwhile, or its last round still runs — next time.
      if (err instanceof CardError) continue;
      logger.warn({ msg: 'cards.auto_start_failed', project: project.slug, id: card.id, err: (err as Error).message });
    }
  }
  if (started.length) logger.info({ msg: 'cards.auto_started', cards: started });
  return started;
}

/** A start from Ready was refused (no agent, an unknown model …): the
 *  card stays in Ready with the reason, until it is edited or moved. */
async function refuse(slug: string, card: Card, reason: string): Promise<void> {
  await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: card.round, type: 'start_failed', error: reason });
  rt.raiseNotice(noticeKey('error', slug, card.id), { level: 'warning', title: `${card.id} cannot start`, text: `"${card.title}": ${reason}`, url: cardUrl(slug, card.id) });
  rt.changed(slug, card.id);
  logger.warn({ msg: 'cards.auto_start_refused', project: slug, id: card.id, reason });
}

// ── after a turn in a card session ─────────────────────────────────

export interface SettledTurn {
  agent: string;
  session: string;
  /** The turn was the round's order (origin card): its failures to start are the start's. */
  order: boolean;
  outcome: 'ok' | 'failed' | 'stopped' | 'skipped' | 'threw';
  error?: string;
}

/** The running card of a card session, if any. */
async function cardOfSession(agent: string, session: string): Promise<Entry | null> {
  for (const e of await allLiveCards()) {
    if (e.card.column === 'in_progress' && e.card.run?.agent === agent && e.card.run.session === session) return e;
  }
  return null;
}

export const REMINDER = (id: string): string =>
  `[card ${id}] Your turn ended, but card ${id} is not handed in. If the work is done, call card_submit with the summary and the evidence. ` +
  'If something is missing or blocks you, say what with card_note and end your turn — the person will see it on the card. ' +
  'If you are waiting for tmux sessions or a builder you started, say so with card_note; you are woken when they finish.';

/**
 * A turn in a card session ended. Records a failure, then — when the
 * card is still In progress, nothing else runs or waits there, and the
 * agent waits for nothing it started — reminds it once to hand in;
 * ending again without a hand-in makes the card stuck.
 */
export async function onCardTurnSettled(t: SettledTurn): Promise<void> {
  if (!/_card-/.test(t.session) || !enabled()) return;
  if (t.outcome === 'skipped' || t.outcome === 'stopped') return;
  // A failure to even start the order is recorded by the start itself.
  if (t.outcome === 'threw' && t.order) return;
  if (rt.settleDelayMs > 0) await new Promise((r) => setTimeout(r, rt.settleDelayMs));
  const e = await cardOfSession(t.agent, t.session);
  if (!e) {
    kickScheduler();
    return;
  }
  const { project, card } = e;
  const slug = project.slug;
  if (t.outcome === 'failed' || t.outcome === 'threw') {
    await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: card.round, type: 'turn_error', error: t.error ?? 'the turn failed' });
    rt.raiseNotice(noticeKey('error', slug, card.id), { level: 'warning', title: `${card.id}: a turn failed`, text: `"${card.title}": ${t.error ?? 'the turn failed'}`, url: cardUrl(slug, card.id) });
    rt.changed(slug, card.id);
    return;
  }
  const probe = await rt.probe(t.agent, t.session);
  if (probe.busy) return;
  await withCardsLock(slug, async () => {
    const fresh = await readCard(slug, card.id);
    if (!fresh || fresh.column !== 'in_progress' || fresh.run?.session !== t.session) return;
    const history = await readCardHistory(slug, card.id);
    const trouble = roundTrouble(history, t.agent);
    if (trouble.error) {
      await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: fresh.round, type: 'recovered' });
      rt.resolveNotice(noticeKey('error', slug, card.id));
    }
    if (probe.question || probe.tmuxBlocked.length || probe.tmuxRunning.length || probe.delegated.length) {
      rt.changed(slug, card.id);
      return;
    }
    // Since the round started, or since the person last wrote to it.
    let from = 0;
    history.forEach((ev, i) => {
      if (ev.type === 'started' || ev.type === 'resumed' || (ev.type === 'note' && ev.by === 'human')) from = i;
    });
    const recent = history.slice(from);
    const remindedAt = recent.findIndex((ev) => ev.type === 'reminded');
    if (remindedAt < 0) {
      await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: fresh.round, type: 'reminded' });
      logger.info({ msg: 'cards.reminded', project: slug, id: card.id, agent: t.agent, session: t.session });
      void rt.dispatchWake({ agent: t.agent, session: t.session, text: REMINDER(card.id), ref: `card-${card.id}-remind-${fresh.round}` }).catch(() => undefined);
    } else if (!recent.slice(remindedAt).some((ev) => ev.type === 'stuck')) {
      const lastWord = [...recent].reverse().find((ev) => ev.type === 'note' && ev.by === t.agent);
      const reason = lastWord && lastWord.type === 'note' ? `ended without handing in; last note: ${lastWord.text}` : 'ended twice without handing in, the second time after a reminder';
      await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: fresh.round, type: 'stuck', reason });
      rt.raiseNotice(noticeKey('stuck', slug, card.id), { level: 'warning', title: `${card.id} is stuck`, text: `"${fresh.title}" (${t.agent}): ${reason}`, url: cardUrl(slug, card.id) });
      logger.warn({ msg: 'cards.stuck', project: slug, id: card.id, agent: t.agent, session: t.session });
    }
    rt.changed(slug, card.id);
  });
}

// ── every half minute ──────────────────────────────────────────────

/** How long "needs you" must stand before it is a notice: the agent
 *  that drives tmux gets the first chance to answer an approval. */
export const NEEDS_YOU_NOTICE_MS = 60_000;
const needsSince = new Map<string, number>();
const lastKind = new Map<string, string>();

/** Start what can start, raise "needs you" notices that persist, tell
 *  the clients about states that changed without a card event, and send
 *  the due reminders that are owed. */
export async function cardTick(nowMs = Date.now()): Promise<void> {
  if (!enabled()) return;
  await runScheduler();
  const all = await allLiveCards();
  const queue = await queueOrder(all);
  const seen = new Set<string>();
  for (const e of all) {
    if (e.card.column !== 'in_progress' && e.card.column !== 'ready') continue;
    const k = `${e.project.slug}/${e.card.id}`;
    seen.add(k);
    const state = await stateOfEntry(e, queue);
    const kind = state ? (state.kind === 'queued' ? `queued:${state.behind}` : state.kind) : '';
    if (lastKind.has(k) && lastKind.get(k) !== kind) rt.changed(e.project.slug, e.card.id);
    lastKind.set(k, kind);
    const key = noticeKey('needs', e.project.slug, e.card.id);
    if (state?.kind === 'needs_you') {
      const since = needsSince.get(k) ?? nowMs;
      needsSince.set(k, since);
      if (nowMs - since >= NEEDS_YOU_NOTICE_MS) {
        rt.raiseNotice(key, { level: 'important', title: `${e.card.id} needs you`, text: `"${e.card.title}": ${state.reason}`, url: cardUrl(e.project.slug, e.card.id) });
      }
    } else if (needsSince.delete(k)) {
      rt.resolveNotice(key);
    }
  }
  for (const k of [...lastKind.keys()]) if (!seen.has(k)) lastKind.delete(k);
  await dueReminders(all, nowMs);
}

// ── due reminders ──────────────────────────────────────────────────

/** Reminders known to be sent (`<slug>/<id>|<for>|<kind>`), so a card
 *  past its due time is not read again on every tick. Only a shortcut:
 *  the history is the record, and after a restart it is read again. */
const remindedSeen = new Set<string>();

/** Forget the shortcut (tests: a restart). */
export function resetReminderMemory(): void {
  remindedSeen.clear();
}

/**
 * Every live card with a due date, not Done: the reminder owed now
 * (reminders.ts), each once per due time. Cheap: a card whose first
 * reminder time has not come is passed by without reading its history,
 * and one whose reminders are known to be sent too.
 */
async function dueReminders(all: Entry[], nowMs: number): Promise<void> {
  const dueTime = dueTimeOf(rt.config());
  for (const { project, card } of all) {
    if (!card.due || card.column === 'done' || card.archived) continue;
    const first = firstFireMs(card.due, dueTime);
    const at = dueDate(card.due.at, dueTime);
    if (first === null || !at || nowMs < first) continue;
    const base = `${project.slug}/${card.id}|${at.toISOString()}`;
    if (remindedSeen.has(`${base}|due`) || (nowMs < at.getTime() && remindedSeen.has(`${base}|warning`))) continue;
    try {
      await sendDueReminder(project, card.id, nowMs, dueTime);
    } catch (err) {
      logger.warn({ msg: 'cards.due_reminder_failed', project: project.slug, id: card.id, err: (err as Error).message });
    }
  }
}

/** Under the cards lock, from the card as it is now: record the owed
 *  reminder (`due_notified`), raise its notice (one per card: the due one
 *  replaces the warning) and tell the notify agent when it asks for `due`. */
async function sendDueReminder(project: ProjectFrontmatter, id: string, nowMs: number, dueTime: string): Promise<void> {
  const slug = project.slug;
  const sent = await withCardsLock(slug, async () => {
    const card = await readCard(slug, id);
    if (!card?.due || card.archived || card.column === 'done') return null;
    const history = await readCardHistory(slug, id);
    const owed = owedReminder(card.due, dueTime, history, nowMs);
    const base = `${slug}/${id}|${dueDate(card.due.at, dueTime)?.toISOString()}`;
    if (!owed) {
      // Sent before (this run or an earlier one): skip it from now on.
      for (const ev of history) if (ev.type === 'due_notified' && base.endsWith(`|${ev.for}`)) remindedSeen.add(`${base}|${ev.kind}`);
      return null;
    }
    await appendCardEvent(slug, id, { ts: new Date(nowMs).toISOString(), by: 'somora', round: card.round, type: 'due_notified', kind: owed.kind, for: owed.for });
    remindedSeen.add(`${base}|${owed.kind}`);
    return { card, owed, ctx: { card, holder: holderNow(project, card, history), open: openItems(project, card) } };
  });
  if (!sent) return;
  const { card, owed, ctx } = sent;
  const now = new Date(nowMs);
  rt.raiseNotice(noticeKey('due', slug, id), { ...dueNotice(owed, ctx, now), url: cardUrl(slug, id) });
  rt.changed(slug, id);
  logger.info({ msg: 'cards.due_reminder', project: slug, id, kind: owed.kind, for: owed.for });
  const to = await notifyTarget(rt.config(), 'due');
  if (to) {
    void rt
      .dispatchWake({ ...to, text: dueMessage(owed, ctx, now), ref: `card-${card.id}-${owed.kind}-${owed.for}` })
      .catch((err: unknown) => logger.warn({ msg: 'cards.notify_failed', project: slug, id, err: (err as Error).message }));
  }
}

// ── after a restart ────────────────────────────────────────────────

export const RESUME_TEXT = (id: string, round: number): string =>
  `[card ${id} · round ${round}] somora restarted while you were working on card ${id}. ` +
  'Look at where you stopped (your last steps are above) and carry on; the card is still In progress. Finish with card_submit.';

/**
 * Every card In progress after a restart: a cut turn goes on with a
 * resume message, an order that never reached the session is sent
 * again, and a card whose session is gone gets `lost` with a notice.
 * Returns the sessions it woke, so the general resume leaves them.
 */
export async function reconcileCardsAfterRestart(
  interrupted: ReadonlyArray<{ agent: string; session: string }>,
  policy: {
    /** `server.resumeAfterRestart` is not `off`. */
    resume: boolean;
    /** The restart-loop guard (restart-intent.ts): false when this session was woken too often. */
    allowResume: (agent: string, session: string) => boolean;
  } = { resume: true, allowResume: () => true },
): Promise<Set<string>> {
  const handled = new Set<string>();
  if (!enabled()) return handled;
  /** Not woken by the policy: the card says so instead of sitting In progress. */
  const held = async (slug: string, card: Card, what: string): Promise<void> => {
    const error = policy.resume
      ? `somora restarted; the ${what} was not resumed because this session was woken after restarts too often — move the card back to Ready or write to its session`
      : `somora restarted; the ${what} was not resumed (server.resumeAfterRestart is off) — move the card back to Ready or write to its session`;
    await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: card.round, type: 'turn_error', error });
    rt.raiseNotice(noticeKey('error', slug, card.id), { level: 'warning', title: `${card.id} was not resumed`, text: `"${card.title}": ${error}`, url: cardUrl(slug, card.id) });
    rt.changed(slug, card.id);
  };
  const mayWake = (agent: string, session: string): boolean => policy.resume && policy.allowResume(agent, session);
  const cut = new Set(interrupted.map((t) => `${t.agent}\0${t.session}`));
  for (const { project, card } of await allLiveCards()) {
    if (card.column !== 'in_progress' || !card.run) continue;
    const slug = project.slug;
    const { agent, session } = card.run;
    try {
      if (!(await rt.sessionAlive(agent, session))) {
        const error = `the card session ${session} of ${agent} is gone (deleted or archived) — move the card back to Ready to start it again`;
        await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: card.round, type: 'lost', error });
        rt.raiseNotice(noticeKey('error', slug, card.id), { level: 'warning', title: `${card.id} lost its session`, text: `"${card.title}": ${error}`, url: cardUrl(slug, card.id) });
        rt.changed(slug, card.id);
        logger.warn({ msg: 'cards.session_lost', project: slug, id: card.id, agent, session });
        continue;
      }
      const rows = await rt.sessionRows(agent, session);
      const delivered = rows.some((r) => {
        const o = (r as { origin?: { kind?: string; cardId?: string; round?: number } }).origin;
        return r.kind === 'user_message' && o?.kind === 'card' && o.cardId === card.id && o.round === card.round;
      });
      if (!delivered) {
        const claimed = await claimedOf(slug, card);
        if (claimed && !mayWake(agent, session)) {
          await held(slug, card, 'order that never reached the session');
          continue;
        }
        if (claimed) {
          await dispatchRound(slug, claimed);
          handled.add(`${agent}\0${session}`);
          logger.info({ msg: 'cards.order_resent', project: slug, id: card.id, agent, session, round: card.round });
        }
        continue;
      }
      if (cut.has(`${agent}\0${session}`)) {
        if (!mayWake(agent, session)) {
          await held(slug, card, 'cut turn');
          handled.add(`${agent}\0${session}`);
          continue;
        }
        await appendCardEvent(slug, card.id, { ts: now(), by: 'somora', round: card.round, type: 'resumed' });
        await rt.dispatchWake({ agent, session, text: RESUME_TEXT(card.id, card.round), ref: `card-${card.id}-resume-${Date.now()}` });
        handled.add(`${agent}\0${session}`);
        rt.changed(slug, card.id);
        logger.info({ msg: 'cards.resumed', project: slug, id: card.id, agent, session, round: card.round });
      }
    } catch (err) {
      logger.warn({ msg: 'cards.reconcile_failed', project: slug, id: card.id, err: (err as Error).message });
    }
  }
  return handled;
}

// ── what ran ───────────────────────────────────────────────────────

/** A tool's own name: claude-cli and codex-cli record somora's tools as
 *  `mcp__somora__tmux`. */
export function bareToolName(tool: string): string {
  if (!tool.startsWith('mcp__')) return tool;
  const at = tool.lastIndexOf('__');
  return at > 3 ? tool.slice(at + 2) : tool;
}

const DELEGATING = new Set(['builder_dispatch', 'spawn_subagent', 'spawn_subagents', 'agent_ask']);

/** The model a tmux command line names (`--model x`, `-m x`, `--model=x`). */
function modelInCommand(cmd: string): string | undefined {
  return /(?:--model[= ]|\s-m\s+)(\S+)/.exec(cmd)?.[1]?.replace(/^['"]|['"]$/g, '');
}

/** What ran in a card session since `sinceMs` (design §5.4). */
export function usedFromRows(rows: NormalizedEvent[], sinceMs: number): CardUsed {
  const used: CardUsed = { turns: 0, models: {}, engines: [], durationMs: 0, tokensIn: 0, tokensOut: 0, tmux: [], delegated: [] };
  const starts = new Map<string, number>();
  const engines = new Set<string>();
  for (const r of rows) {
    const ev = r as NormalizedEvent & Record<string, unknown>;
    if (typeof ev.ts !== 'number' || ev.ts < sinceMs) continue;
    if (ev.kind === 'turn_start') starts.set(ev.turnId, ev.ts);
    else if (ev.kind === 'turn_end') {
      used.turns += 1;
      const m = (ev.model as string | undefined) ?? ev.engine;
      used.models[m] = (used.models[m] ?? 0) + 1;
      if (ev.engine && ev.engine !== 'somora') engines.add(ev.engine);
      const st = starts.get(ev.turnId as string);
      if (st !== undefined) used.durationMs += ev.ts - st;
      const u = ev.usage as { tokens_in?: number; tokens_out?: number } | undefined;
      used.tokensIn += u?.tokens_in ?? 0;
      used.tokensOut += u?.tokens_out ?? 0;
    } else if (ev.kind === 'tool_call') {
      const input = (ev.input ?? {}) as Record<string, unknown>;
      const name = bareToolName(ev.tool);
      if (name === 'tmux' && (input.action === 'create' || input.action === 'start')) {
        // `start` launches the coding agent (and creates the session if
        // needed); a create followed by a start is one session.
        const cmd = typeof input.command === 'string' ? input.command : '';
        const tool = (typeof input.kind === 'string' && input.kind !== 'shell' ? input.kind : undefined) ?? programOfCommand(cmd);
        const model = modelInCommand(cmd);
        const sessionName = typeof input.name === 'string' ? input.name : '(unnamed)';
        const entry = { name: sessionName, ...(tool ? { tool } : {}), ...(model ? { model } : {}) };
        const at = used.tmux.findIndex((t) => t.name === sessionName);
        if (at < 0) used.tmux.push(entry);
        else if (cmd) used.tmux[at] = entry;
      } else if (DELEGATING.has(name)) {
        const to = [input.builder, input.agent, input.to].find((v): v is string => typeof v === 'string') ?? (name === 'builder_dispatch' ? 'builder' : 'helper');
        used.delegated.push({ tool: name, to });
      }
    }
  }
  used.engines = [...engines];
  return used;
}
