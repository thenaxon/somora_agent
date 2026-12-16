// Reminders for cards as todos (design §6): a card with a due date gets
// an early warning (`due.warn.before` ahead, when set) and a reminder
// when it is due; an agent that makes a todo for the person tells them.
// Each goes to the inbox and, when `projects.cards.notify` asks for it,
// as a message into the notify agent's session.
//
// Here: the pure parts — when a reminder is owed, given the card's
// history (`due_notified` records each one, so it fires once per due
// time, a restart does not repeat it and a new due date arms it again),
// and the texts. The tick that sends them is in auto.ts, the notice for
// a new card in service.ts. The person is "the person" in every text,
// never a name.

import type { Config, CardNotifyEvent } from '../../config/types.ts';
import { loadPersona } from '../../persona/loader.ts';
import { logger } from '../../server/logger.ts';
import type { ProjectFrontmatter } from '../types.ts';
import { dueDate } from './overview.ts';
import type { Assignee, Card, CardDue, CardEvent, ChecklistItem } from './types.ts';
import { durationMs } from './types.ts';

export type DueKind = 'warning' | 'due';

/** A reminder owed now: which, for which due time (ISO), the due time. */
export interface OwedReminder {
  kind: DueKind;
  /** The due time it is for, as `due_notified.for` records it. */
  for: string;
  dueAt: Date;
}

/** The first moment a reminder for this due date is owed: the warning's
 *  time when one is set, else the due time. Null when `at` does not parse.
 *  Before it nothing is owed, and the history need not be read. */
export function firstFireMs(due: CardDue, dueTime: string): number | null {
  const at = dueDate(due.at, dueTime);
  if (!at) return null;
  const lead = due.warn ? durationMs(due.warn.before) : null;
  return at.getTime() - (lead ?? 0);
}

/**
 * The reminder owed at `nowMs`, or null. Past the due time only `due`
 * (a warning missed while the server was down is not sent late beside
 * it); between the warning's time and the due time `warning`. Each kind
 * once per due time: a `due_notified` of that kind for the same `for`
 * means it went out (a `due` one also covers the warning).
 */
export function owedReminder(due: CardDue, dueTime: string, history: CardEvent[], nowMs: number): OwedReminder | null {
  const at = dueDate(due.at, dueTime);
  if (!at) return null;
  const forIso = at.toISOString();
  const sent = new Set(history.filter((ev) => ev.type === 'due_notified' && ev.for === forIso).map((ev) => (ev as { kind: DueKind }).kind));
  if (nowMs >= at.getTime()) return sent.has('due') ? null : { kind: 'due', for: forIso, dueAt: at };
  const lead = due.warn ? durationMs(due.warn.before) : null;
  if (lead === null || nowMs < at.getTime() - lead) return null;
  return sent.has('warning') || sent.has('due') ? null : { kind: 'warning', for: forIso, dueAt: at };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number): string => String(n).padStart(2, '0');
const sameDay = (a: Date, b: Date): boolean => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** `09:00` (server local time). */
export function clockText(d: Date): string {
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** `Dec 19 09:00`, with the year when it is not this year's. */
export function dateText(d: Date, now: Date): string {
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : ''} ${clockText(d)}`;
}

/** `1d` → "1 day", `3h` → "3 hours". */
export function leadText(before: string): string {
  const m = /^(\d+)(m|h|d|w)$/.exec(before);
  if (!m) return before;
  const n = Number(m[1]);
  const unit = { m: 'minute', h: 'hour', d: 'day', w: 'week' }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** "the person", or the agent's name. */
export function whoText(a: Assignee | null | undefined): string {
  if (!a) return 'nobody (no agent named)';
  return 'person' in a ? 'the person' : a.agent;
}

/** What the reminder says about when: `due today 09:00`, `was due Dec 19
 *  09:00` (sent late), `due in 1 day`. Lower case, for the title and the message. */
export function whenText(r: OwedReminder, due: CardDue, now: Date): string {
  if (r.kind === 'warning') return `due in ${leadText(due.warn?.before ?? '')}`;
  return sameDay(r.dueAt, now) ? `due today ${clockText(r.dueAt)}` : `was due ${dateText(r.dueAt, now)}`;
}

/** The open checklist items, each with whom it is for: `Send them (the person); Check (ada)`. */
export function openItemsText(items: Array<{ item: ChecklistItem; holder: Assignee | null }>): string {
  return items.map((o) => `${o.item.text} (${whoText(o.holder)})`).join('; ');
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export interface ReminderContext {
  card: Card;
  holder: Assignee | null;
  open: Array<{ item: ChecklistItem; holder: Assignee | null }>;
}

/** The inbox notice of a due reminder. */
export function dueNotice(r: OwedReminder, c: ReminderContext, now: Date): { level: 'info' | 'important'; title: string; text: string } {
  const due = c.card.due!;
  const when = whenText(r, due, now);
  const items = c.open.length ? ` Open: ${openItemsText(c.open)}.` : '';
  const at = r.kind === 'warning' ? ` (${dateText(r.dueAt, now)})` : '';
  return {
    level: r.kind === 'due' ? 'important' : 'info',
    title: `${c.card.id} ${when.startsWith('was ') ? '' : 'is '}${when}`,
    text: `"${c.card.title}"${at} — held by ${whoText(c.holder)}.${items}`,
  };
}

/** The message to the notify agent (design §6.2):
 *  `[card TD-3] Due today 09:00: "…". Held by: the person. Open items: … (the person).` */
export function dueMessage(r: OwedReminder, c: ReminderContext, now: Date): string {
  const due = c.card.due!;
  const when = cap(whenText(r, due, now)) + (r.kind === 'warning' ? ` (${dateText(r.dueAt, now)})` : '');
  const items = c.open.length ? ` Open items: ${openItemsText(c.open)}.` : '';
  return `[card ${c.card.id}] ${when}: "${c.card.title}". Held by: ${whoText(c.holder)}.${items}`;
}

/** Does the card concern the person: they own it, or an open checklist item is theirs? */
export function forThePerson(card: Pick<Card, 'owner' | 'checklist'>): boolean {
  if (card.owner && 'person' in card.owner) return true;
  return (card.checklist ?? []).some((i) => !i.done && i.assignee !== undefined && 'person' in i.assignee);
}

/** The message to the notify agent about an agent's new todo for the
 *  person: a card it created, or one its update gave the person an item on. */
export function newPersonCardMessage(project: Pick<ProjectFrontmatter, 'name'>, card: Pick<Card, 'id' | 'title'>, by: string, how: 'created' | 'updated' = 'created'): string {
  return `[card ${card.id}] New todo for the person in ${project.name}: "${card.title}". ${how === 'created' ? 'Created' : 'Given to the person'} by ${by}.`;
}

/**
 * Where `projects.cards.notify` sends messages about `event`: its agent
 * and session, or null when it is not set, does not name the event, or
 * names an agent that does not exist (logged, nothing sent).
 */
export async function notifyTarget(config: Pick<Config, 'projects'> | undefined, event: CardNotifyEvent): Promise<{ agent: string; session: string } | null> {
  const n = config?.projects?.cards?.notify;
  if (!n || !(n.on ?? ['due']).includes(event)) return null;
  const persona = await loadPersona(n.agent).catch(() => null);
  if (!persona) {
    logger.warn({ msg: 'cards.notify_agent_missing', agent: n.agent, event, hint: 'projects.cards.notify.agent names no agent; the reminder went to the inbox only' });
    return null;
  }
  return { agent: n.agent, session: n.session ?? 'main' };
}
