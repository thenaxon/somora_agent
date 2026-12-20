// What an automated session is still needed for, for the Sessions window:
// it offers to select the sub-agents' and cards' sessions at once and
// leaves out those something still happens in.

import { pendingQuestion } from './builder-questions.ts';
import { openAsyncQuestion } from './async-questions.ts';
import { getSessionLockStatus } from './session-queue.ts';
import { listWork, pendingWakesFor } from './work-ledger.ts';
import { listCards, readCardHistory } from '../projects/cards/store.ts';
import { listProjects } from '../projects/store.ts';
import { readAttentionMirror } from '../tmux/attention.ts';
import { listTmuxOrigins, originKey } from '../tmux/origin-store.ts';

/** `turn` runs or waits, `question` open for the person, `work` it
 *  started is still going, `card` not done yet. */
export type InUse = 'turn' | 'question' | 'work' | 'card';

/** The name service.ts gives a card's session: `card-hc-12`, `card-hc-12-2`. */
const CARD_SLUG = /^card-([a-z][a-z0-9]{0,5}-[1-9][0-9]{0,5})(?:-[0-9]{1,2})?$/;

export interface CardState {
  project: string;
  id: string;
  finished: boolean;
}

/** Every card by its id. Done, put away, or of a project put away: finished. */
export async function cardStates(): Promise<Map<string, CardState[]>> {
  const out = new Map<string, CardState[]>();
  for (const project of await listProjects()) {
    for (const card of await listCards(project.slug)) {
      const finished = project.archived === true || card.archived || card.column === 'done';
      out.set(card.id, [...(out.get(card.id) ?? []), { project: project.slug, id: card.id, finished }]);
    }
  }
  return out;
}

/** The card this session was made for: one whose history says it was
 *  started there. The name alone may be somebody's own choice. */
export async function cardOfSession(agent: string, session: { id: string; slug: string }, cards: Map<string, CardState[]>): Promise<CardState | null> {
  const id = CARD_SLUG.exec(session.slug)?.[1];
  for (const card of (id && cards.get(id.toUpperCase())) || []) {
    const history = await readCardHistory(card.project, card.id);
    if (history.some((e) => e.type === 'started' && e.agent === agent && (e.session === session.id || e.session === session.slug))) return card;
  }
  return null;
}

export async function inUse(agent: string, session: string, card: CardState | null, tmuxOf: ReadonlySet<string>): Promise<InUse | null> {
  const lock = getSessionLockStatus(agent, session);
  if (lock.busy || lock.queueLength > 0) return 'turn';
  if (pendingQuestion(agent, session) ?? (await openAsyncQuestion(agent, session))) return 'question';
  const here = { agent, session };
  if (pendingWakesFor(here).length > 0 || listWork({ requester: here, states: ['queued', 'running'] }).length > 0 || tmuxOf.has(`${agent}/${session}`)) return 'work';
  return card && !card.finished ? 'card' : null;
}

/** Sessions whose coding agent in tmux works or waits at a dialog right
 *  now, as `agent/session`. */
export function sessionsWithBusyTmux(): Set<string> {
  const seen = readAttentionMirror();
  return new Set(
    listTmuxOrigins()
      .filter((o) => o.session && ['running', 'blocked'].includes(seen[originKey(o.target, o.name)]?.state ?? ''))
      .map((o) => `${o.agent}/${o.session}`),
  );
}
