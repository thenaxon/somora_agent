// Cards as todos in the web client: the pure helpers behind the card
// front (holder chip, due badge, checklist progress), the card panel's
// todo fields (owner, checklist, tags, due date, early warning) and the
// cross-project overview (filters, columns, what it remembers in the
// browser). The person is always "You". Tested in projects-render.test.mts.

import type { CardAssignee, CardColumn, CardDueInfo, CardInfo, ChecklistItemInfo, OverviewCardInfo, ProjectInfo } from '../lib/api';

/** The time of day a due date without one counts at when the server
 *  sends no `dueAt` (an older server). The server's own time is the
 *  setting `projects.cards.dueTime`; its `dueAt` is what counts. */
export const DEFAULT_DUE_TIME = '09:00';

/** "You" for the person, else the agent's name; null when nobody is named. */
export function holderLabel(holder: CardAssignee | null | undefined): string | null {
  if (!holder) return null;
  return 'person' in holder ? 'You' : holder.agent;
}

export const heldByYou = (card: Pick<CardInfo, 'holder'>): boolean => Boolean(card.holder && 'person' in card.holder);

/** In progress without a run: the person took the card ("I am working
 *  on it"); no agent round, no session. */
export const personAtWork = (card: Pick<CardInfo, 'column' | 'run'>): boolean => card.column === 'in_progress' && !card.run;

/** The person may take a card into In progress only while they hold it;
 *  every other card gets there by being started. */
export const mayTakeIntoProgress = (card: Pick<CardInfo, 'column' | 'holder' | 'archived'>): boolean =>
  heldByYou(card) && card.column !== 'in_progress' && !card.archived;

/** Why the person may not drop this card into this column, or null when
 *  they may: into In progress only a card they hold goes by hand (the
 *  server says the same with a 409). The board and All cards both ask. */
export function dropRefusal(card: Pick<CardInfo, 'id' | 'column' | 'holder' | 'archived'>, column: CardColumn): string | null {
  if (column === 'in_progress' && card.column !== 'in_progress' && !mayTakeIntoProgress(card)) {
    return `In progress means started: put ${card.id} into Ready (it starts when its agent is free) or press Start on the card.`;
  }
  return null;
}

/** All cards: the column a dropped card moves to, or null when nothing
 *  happens — dropped in its own column (the order there is per project,
 *  so All cards does not reorder). */
export function overviewDropTarget(card: Pick<CardInfo, 'column'>, column: CardColumn): CardColumn | null {
  return card.column === column ? null : column;
}

/** The board's "Mine": cards the person holds, Done left out. */
export function isMine(card: CardInfo): boolean {
  return heldByYou(card) && card.column !== 'done';
}

/** `2/3`: ticked of all checklist items; null without a checklist. */
export function checklistProgress(list: ChecklistItemInfo[] | undefined): string | null {
  if (!list?.length) return null;
  return `${list.filter((i) => i.done).length}/${list.length}`;
}

/** When a card is due, as a local Date; null when it does not parse. */
export function dueDate(at: string, dueTime: string = DEFAULT_DUE_TIME): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(at);
  if (!m) return null;
  const [hh = 0, mm = 0] = (m[4] !== undefined ? `${m[4]}:${m[5]}` : dueTime).split(':').map(Number);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm, m[6] !== undefined ? Number(m[6]) : 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** When a card is due: the server's `dueAt` when it sent one, else the
 *  date read here at the default time of day. */
export function dueInstant(due: CardDueInfo | undefined, dueAt?: string): Date | null {
  if (!due) return null;
  if (dueAt) {
    const d = new Date(dueAt);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return dueDate(due.at);
}

const dayStart = (d: Date, days = 0): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);

export type DueFilter = 'overdue' | 'today' | 'week';

/** As the server's `due` filter: overdue (its time passed), today (today's
 *  date, passed or not), week (today and the six days after). */
export function dueMatches(due: CardDueInfo | undefined, filter: DueFilter, now: Date = new Date(), dueAt?: string): boolean {
  const at = dueInstant(due, dueAt);
  if (!at) return false;
  if (filter === 'overdue') return at.getTime() <= now.getTime();
  return at >= dayStart(now) && at < dayStart(now, filter === 'today' ? 1 : 7);
}

/** The badge for a due date: overdue red, today amber, else neutral. */
export function dueBadge(due: CardDueInfo | undefined, now: Date = new Date(), dueAt?: string): { kind: 'overdue' | 'today' | 'later'; text: string; color: string; title: string } | null {
  const at = dueInstant(due, dueAt);
  if (!due || !at) return null;
  const hasTime = due.at.includes('T');
  const time = hasTime ? due.at.slice(11, 16) : '';
  const date = at.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(at.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
  const title = `Due ${date}${time ? ` ${time}` : ''}${due.warn ? ` · warned ${leadTimeLabel(due.warn.before)} earlier` : ''}`;
  const today = at >= dayStart(now) && at < dayStart(now, 1);
  if (at.getTime() <= now.getTime()) return { kind: 'overdue', text: `overdue${today ? (time ? ` ${time}` : '') : ` · ${date}`}`, color: 'var(--danger)', title };
  if (today) return { kind: 'today', text: `today${time ? ` ${time}` : ''}`, color: 'var(--warn)', title };
  return { kind: 'later', text: `${date}${time ? ` ${time}` : ''}`, color: 'var(--text-2)', title };
}

/** The lead times the panel offers for "warn earlier"; 1 day by default. */
export const LEAD_TIMES: ReadonlyArray<{ value: string; label: string }> = [
  { value: '1h', label: '1 hour' },
  { value: '3h', label: '3 hours' },
  { value: '1d', label: '1 day' },
  { value: '2d', label: '2 days' },
  { value: '1w', label: '1 week' },
];
export const DEFAULT_LEAD_TIME = '1d';

/** `3h` → "3 hours"; what it says when it is no lead time the panel offers. */
export function leadTimeLabel(before: string): string {
  const known = LEAD_TIMES.find((l) => l.value === before);
  if (known) return known.label;
  const m = /^(\d+)(m|h|d|w)$/.exec(before);
  if (!m) return before;
  const n = Number(m[1]);
  const unit = { m: 'minute', h: 'hour', d: 'day', w: 'week' }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

// ── the card panel's todo draft ───────────────────────────────────────

/** A checklist row in the editor: `assignee` is '' (the card's owner), 'person' or an agent. */
export interface ChecklistRow {
  key: string;
  id?: string;
  text: string;
  assignee: string;
}

export interface TodoDraft {
  /** The person owns the card ("You"), or its agent does. */
  ownerIsYou: boolean;
  checklist: ChecklistRow[];
  /** Comma-separated, as typed. */
  tags: string;
  /** `2026-12-20` or ''. */
  dueDate: string;
  /** `14:00` or '' (then the due time of day). */
  dueTime: string;
  warn: boolean;
  warnBefore: string;
}

let rowSeq = 0;
export const newChecklistKey = (): string => `ci-${++rowSeq}`;

const assigneeKey = (a: CardAssignee | undefined): string => (!a ? '' : 'person' in a ? 'person' : a.agent);
const assigneeOf = (key: string): CardAssignee | null => (key === '' ? null : key === 'person' ? { person: true } : { agent: key });

export function todoDraftFrom(card: CardInfo): TodoDraft {
  const at = card.due?.at ?? '';
  return {
    ownerIsYou: Boolean(card.owner && 'person' in card.owner),
    checklist: (card.checklist ?? []).map((i) => ({ key: newChecklistKey(), id: i.id, text: i.text, assignee: assigneeKey(i.assignee) })),
    tags: (card.tags ?? []).join(', '),
    dueDate: at.slice(0, 10),
    dueTime: at.length > 10 ? at.slice(11, 16) : '',
    warn: Boolean(card.due?.warn),
    warnBefore: card.due?.warn?.before ?? DEFAULT_LEAD_TIME,
  };
}

/** Tags from what was typed: trimmed, empty ones out, each once. */
export function parseTags(text: string): string[] {
  return [...new Set(text.split(',').map((t) => t.trim()).filter(Boolean))];
}

/** The due date the draft says, as the server takes it; null for none. */
export function dueFromDraft(d: Pick<TodoDraft, 'dueDate' | 'dueTime' | 'warn' | 'warnBefore'>): { at: string; warn?: { before: string } } | null {
  if (!d.dueDate) return null;
  const at = d.dueTime ? `${d.dueDate}T${d.dueTime}` : d.dueDate;
  return d.warn ? { at, warn: { before: d.warnBefore || DEFAULT_LEAD_TIME } } : { at };
}

/** The checklist as the server takes it: empty rows out, ids kept. */
export function checklistBody(rows: ChecklistRow[]): Array<{ id?: string; text: string; assignee?: CardAssignee }> {
  return rows
    .map((r) => ({ ...r, text: r.text.trim() }))
    .filter((r) => r.text !== '')
    .map((r) => {
      const a = assigneeOf(r.assignee);
      return { ...(r.id ? { id: r.id } : {}), text: r.text, ...(a ? { assignee: a } : {}) };
    });
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The PATCH fields that turn the card's todo fields into the draft's;
 *  empty when nothing changed. `owner` goes with the execution the
 *  caller sends (a card the person owns names no agent). */
export function todoPatch(card: CardInfo, d: TodoDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const wasYou = Boolean(card.owner && 'person' in card.owner);
  if (d.ownerIsYou !== wasYou) out.owner = d.ownerIsYou ? { person: true } : null;
  const list = checklistBody(d.checklist);
  const was = (card.checklist ?? []).map((i) => ({ id: i.id, text: i.text, ...(i.assignee ? { assignee: i.assignee } : {}) }));
  if (!sameJson(list, was)) out.checklist = list.length ? list : null;
  const tags = parseTags(d.tags);
  if (!sameJson(tags, card.tags ?? [])) out.tags = tags.length ? tags : null;
  const due = dueFromDraft(d);
  const wasDue = card.due ? { at: card.due.at, ...(card.due.warn ? { warn: { before: card.due.warn.before } } : {}) } : null;
  if (!sameJson(due, wasDue)) out.due = due;
  return out;
}

/** Move a row from one place to another (reorder). */
export function moveRow<T>(rows: T[], from: number, to: number): T[] {
  if (from < 0 || from >= rows.length || to < 0 || to >= rows.length || from === to) return rows;
  const next = [...rows];
  const [r] = next.splice(from, 1);
  next.splice(to, 0, r!);
  return next;
}

// ── the overview ──────────────────────────────────────────────────────

export interface OverviewFilters {
  /** '' = everyone; 'person' = You; else an agent. */
  holder: string;
  project: string;
  tag: string;
  due: '' | DueFilter;
}
export const NO_OVERVIEW_FILTERS: OverviewFilters = { holder: '', project: '', tag: '', due: '' };

/** The overview's cards after its filters (the scope is the server's). */
export function filterOverview(cards: OverviewCardInfo[], f: OverviewFilters, now: Date = new Date()): OverviewCardInfo[] {
  return cards.filter((c) => {
    if (f.holder === 'person' ? !heldByYou(c) : f.holder && !(c.holder && 'agent' in c.holder && c.holder.agent === f.holder)) return false;
    if (f.project && c.project.slug !== f.project) return false;
    if (f.tag && !(c.tags ?? []).some((t) => t.toLowerCase() === f.tag.toLowerCase())) return false;
    if (f.due && !dueMatches(c.due, f.due, now, c.dueAt)) return false;
    return true;
  });
}

/** What the overview's filters offer, from the cards it has: agents that
 *  hold a card, projects, tags; each sorted. */
export function overviewOptions(cards: OverviewCardInfo[]): { agents: string[]; projects: Array<{ slug: string; name: string }>; tags: string[] } {
  const agents = new Set<string>();
  const projects = new Map<string, string>();
  const tags = new Set<string>();
  for (const c of cards) {
    if (c.holder && 'agent' in c.holder) agents.add(c.holder.agent);
    projects.set(c.project.slug, c.project.name);
    for (const t of c.tags ?? []) tags.add(t);
  }
  return {
    agents: [...agents].sort(),
    projects: [...projects.entries()].map(([slug, name]) => ({ slug, name })).sort((a, b) => a.name.localeCompare(b.name)),
    tags: [...tags].sort((a, b) => a.localeCompare(b)),
  };
}

/** The overview's columns: Ideas and Done only when asked for. */
export function overviewColumns<T extends { key: CardColumn }>(all: ReadonlyArray<T>, show: { ideas: boolean; done: boolean }): T[] {
  return all.filter((c) => (c.key === 'ideas' ? show.ideas : c.key === 'done' ? show.done : true));
}

/** A column of the overview: due first (soonest on top), then the
 *  starred, then by project and board order. */
export function overviewColumnCards(cards: OverviewCardInfo[], column: CardColumn): OverviewCardInfo[] {
  const dueMs = (c: OverviewCardInfo) => dueInstant(c.due, c.dueAt)?.getTime() ?? Infinity;
  return cards
    .filter((c) => c.column === column)
    .sort((a, b) => dueMs(a) - dueMs(b) || Number(Boolean(b.starred)) - Number(Boolean(a.starred)) || a.project.name.localeCompare(b.project.name) || a.order - b.order);
}

/** What the overview remembers in this browser: the scope, the filters,
 *  which of Ideas and Done it shows, and the project its last new card
 *  went to ('' before the first). */
export interface OverviewPrefs {
  scope: 'default' | 'all';
  filters: OverviewFilters;
  show: { ideas: boolean; done: boolean };
  newCardProject: string;
  /** The column a new card from All cards goes to. */
  newCardColumn: 'ideas' | 'ready';
}
/** A first visit: what concerns the person, no filters, Ideas and Done hidden. */
export const DEFAULT_OVERVIEW_PREFS: OverviewPrefs = { scope: 'default', filters: NO_OVERVIEW_FILTERS, show: { ideas: false, done: false }, newCardProject: '', newCardColumn: 'ideas' };
const OVERVIEW_PREFS_KEY = 'somora.web.cards.overview';

/** The stored choice, field by field: anything missing or malformed
 *  falls back to the first-visit default. */
export function parseOverviewPrefs(raw: string | null): OverviewPrefs {
  let v: Record<string, unknown> = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) v = parsed as Record<string, unknown>;
  } catch {
    /* corrupt: the default */
  }
  const obj = (x: unknown): Record<string, unknown> => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
  const str = (x: unknown): string => (typeof x === 'string' ? x : '');
  const f = obj(v.filters);
  const show = obj(v.show);
  const due = str(f.due);
  return {
    scope: v.scope === 'all' ? 'all' : 'default',
    filters: { holder: str(f.holder), project: str(f.project), tag: str(f.tag), due: due === 'overdue' || due === 'today' || due === 'week' ? due : '' },
    show: { ideas: show.ideas === true, done: show.done === true },
    newCardProject: str(v.newCardProject),
    newCardColumn: v.newCardColumn === 'ready' ? 'ready' : 'ideas',
  };
}

/** The projects a new card from All cards can go to: those not archived,
 *  by name (as the project list shows them). */
export function newCardProjects<P extends Pick<ProjectInfo, 'slug' | 'name' | 'archived'>>(projects: ReadonlyArray<P>): P[] {
  return projects.filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name));
}

/** The project the New card form starts with: the one used last here
 *  while it is still there, else the first shown in All cards, else the
 *  first in the list; '' without any. */
export function defaultNewCardProject(projects: ReadonlyArray<Pick<ProjectInfo, 'slug' | 'name' | 'archived' | 'showInOverview'>>, remembered: string): string {
  const list = newCardProjects(projects);
  if (remembered && list.some((p) => p.slug === remembered)) return remembered;
  return (list.find((p) => p.showInOverview) ?? list[0])?.slug ?? '';
}

export function readOverviewPrefs(): OverviewPrefs {
  try {
    return parseOverviewPrefs(localStorage.getItem(OVERVIEW_PREFS_KEY));
  } catch {
    // Blocked storage (private mode): the default.
    return DEFAULT_OVERVIEW_PREFS;
  }
}

export function writeOverviewPrefs(prefs: OverviewPrefs): void {
  try {
    localStorage.setItem(OVERVIEW_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Blocked storage: the choice holds while the pane is open.
  }
}
