// The cross-project overview (design §5.1): what concerns the person on
// every board, for `GET /cards`, the card_list tool without a project and
// the Overview pane of the Projects window.
//
// The default scope is the cards the person holds (not Done), the cards
// in Review, the ones that need the person (needs you, stuck, error),
// starred cards, and every live card of a project with showInOverview.
// `all` is every live card. The filters (holder, project, tag, column,
// due) narrow either scope. Due dates are server local time.

import { DEFAULT_CARD_DUE_TIME, type Config } from '../../config/types.ts';
import type { ProjectFrontmatter } from '../types.ts';
import type { Assignee, Card, CardColumn, CardDue, CardState } from './types.ts';

/** The time of day a due date without one counts at (server local time),
 *  when the setting `projects.cards.dueTime` is not given. */
export const DEFAULT_DUE_TIME = DEFAULT_CARD_DUE_TIME;

/** The due time of day in force: `projects.cards.dueTime`, else the default. */
export function dueTimeOf(config: Pick<Config, 'projects'> | undefined): string {
  return config?.projects?.cards?.dueTime ?? DEFAULT_DUE_TIME;
}

/** When a card is due, as an ISO timestamp (what the clients get as
 *  `dueAt`); undefined without a due date. */
export function dueAtIso(due: CardDue | undefined, dueTime: string = DEFAULT_DUE_TIME): string | undefined {
  return due ? dueDate(due.at, dueTime)?.toISOString() : undefined;
}

export const OVERVIEW_SCOPES = ['default', 'all'] as const;
export type OverviewScope = (typeof OVERVIEW_SCOPES)[number];
export const DUE_FILTERS = ['overdue', 'today', 'week'] as const;
export type DueFilter = (typeof DUE_FILTERS)[number];

export interface OverviewQuery {
  scope?: OverviewScope;
  /** `person`, or an agent's name. */
  holder?: string;
  project?: string;
  tag?: string;
  column?: CardColumn;
  due?: DueFilter;
}

/** One card as the overview sees it. */
export interface OverviewEntry {
  project: ProjectFrontmatter;
  card: Card;
  state: CardState | null;
  holder: Assignee | null;
}

/** When a card is due, as a local Date: `2026-12-20` at the due time,
 *  `2026-12-20T14:00` as it says. Null when it does not parse. */
export function dueDate(at: string, dueTime: string = DEFAULT_DUE_TIME): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(at);
  if (!m) return null;
  const [hh = 0, mm = 0] = (m[4] !== undefined ? `${m[4]}:${m[5]}` : dueTime).split(':').map(Number);
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh, mm, m[6] !== undefined ? Number(m[6]) : 0);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Midnight (local) of the day `days` after `now`'s. */
function dayStart(now: Date, days = 0): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
}

/**
 * Does a due date match the filter, at `now`? `overdue`: its time has
 * passed. `today`: it falls on today's date (passed or not). `week`: it
 * falls on today or one of the six days after it.
 */
export function dueMatches(due: CardDue | undefined, filter: DueFilter, now: Date = new Date(), dueTime: string = DEFAULT_DUE_TIME): boolean {
  if (!due) return false;
  const at = dueDate(due.at, dueTime);
  if (!at) return false;
  if (filter === 'overdue') return at.getTime() <= now.getTime();
  const from = dayStart(now);
  const to = dayStart(now, filter === 'today' ? 1 : 7);
  return at >= from && at < to;
}

const isPerson = (a: Assignee | null | undefined): boolean => Boolean(a && 'person' in a);

/** In the default scope: it concerns the person (design §5.1). */
export function inDefaultScope(e: OverviewEntry): boolean {
  const { card, state, project } = e;
  if (project.showInOverview) return true;
  if (card.starred) return true;
  if (card.column === 'review') return true;
  if (isPerson(e.holder) && card.column !== 'done') return true;
  return state?.kind === 'needs_you' || state?.kind === 'stuck' || state?.kind === 'error';
}

/** `person` / `you` for the person, else the agent's name. */
function holderMatches(holder: Assignee | null, wanted: string): boolean {
  const w = wanted.trim();
  if (w.toLowerCase() === 'person' || w.toLowerCase() === 'you') return isPerson(holder);
  return Boolean(holder && 'agent' in holder && holder.agent === w);
}

/** Does the entry pass the query (scope and filters)? */
export function overviewMatches(e: OverviewEntry, q: OverviewQuery, now: Date = new Date(), dueTime: string = DEFAULT_DUE_TIME): boolean {
  if (e.card.archived) return false;
  if ((q.scope ?? 'default') === 'default' && !inDefaultScope(e)) return false;
  if (q.holder && !holderMatches(e.holder, q.holder)) return false;
  if (q.project && e.project.slug !== q.project) return false;
  if (q.tag && !(e.card.tags ?? []).some((t) => t.toLowerCase() === q.tag!.toLowerCase())) return false;
  if (q.column && e.card.column !== q.column) return false;
  if (q.due && !dueMatches(e.card.due, q.due, now, dueTime)) return false;
  return true;
}

/** The project as an overview card names it. */
export function projectBadge(p: ProjectFrontmatter): { slug: string; name: string; color?: string } {
  return { slug: p.slug, name: p.name, ...(p.color ? { color: p.color } : {}) };
}
