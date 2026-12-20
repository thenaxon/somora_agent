// Which sessions a person did not start themselves, and which of those can
// be put away (Sessions window).

import type { GlobalSessionRow, SessionKind } from './api';

/** In the order of the filter. */
export const SESSION_KINDS: ReadonlyArray<{ kind: SessionKind; filter: string; badge: string | null }> = [
  { kind: 'own', filter: 'yours', badge: null },
  { kind: 'subagent', filter: 'sub-agents', badge: 'sub-agent' },
  { kind: 'card', filter: 'cards', badge: 'card' },
  { kind: 'a2a', filter: 'between agents', badge: 'agents' },
  { kind: 'reset', filter: 'reset copies', badge: 'reset copy' },
];

const IN_USE = {
  turn: 'working',
  question: 'open question',
  work: 'work still running',
  card: 'card not done',
} as const;

export function badgeOf(r: GlobalSessionRow): { text: string; title: string; inUse: string | null } | null {
  const text = SESSION_KINDS.find((k) => k.kind === r.kind)?.badge;
  if (!text) return null;
  const title =
    r.kind === 'subagent'
      ? `Started by ${r.startedBy ?? 'an agent'}`
      : r.kind === 'card'
        ? `The session of card ${r.card ?? ''}`.trim()
        : r.kind === 'a2a'
          ? 'A conversation agents have with each other'
          : 'The conversation a reset put away';
  return { text, title, inUse: r.inUse ? IN_USE[r.inUse] : null };
}

/** Made for one piece of work, which is over. A conversation between
 *  agents goes on with their next message, so it is not among them. */
export function canBePutAway(r: GlobalSessionRow): boolean {
  return (r.kind === 'subagent' || r.kind === 'card') && !r.isArchived && !r.isMain && !r.inUse;
}

export const isAutomated = (r: GlobalSessionRow) => r.kind === 'subagent' || r.kind === 'card';
