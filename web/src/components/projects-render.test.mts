// Projects window and board: the pure helpers (draft → server ops, slug,
// pointer kind, card defaults, card edits, columns, history by round;
// cards as todos: holder label, due badge, checklist progress, the todo
// draft, overview filtering and what it remembers, taking a card into
// In progress) and render smokes.
// Run: npm test web/src/components/projects-render.test.mts
//
// renderToString runs no effects, so the window shows its loading state;
// that still catches broken imports, JSX and hook order.
import React from 'react';
import { renderToString } from 'react-dom/server';
import { ALL_CARDS_ENTRY, draftFrom, normDefaults, pointerKind, projectDiffOps, ProjectsWindow, slugFromName, newRowKey } from './ProjectsWindow';
import type { CardEventInfo, CardInfo, OverviewCardInfo, ProjectInfo } from '../lib/api';
import {
  checklistBody, checklistProgress, DEFAULT_DUE_TIME, DEFAULT_OVERVIEW_PREFS, defaultNewCardProject, dropRefusal, dueBadge, dueDate, dueFromDraft, dueInstant, dueMatches, filterOverview, holderLabel, isMine, leadTimeLabel,
  mayTakeIntoProgress, moveRow, newCardProjects, NO_OVERVIEW_FILTERS, overviewColumnCards, overviewColumns, overviewDropTarget, overviewOptions, parseOverviewPrefs, parseTags, personAtWork,
  readOverviewPrefs, todoDraftFrom, todoPatch,
} from './card-todo';
import { ProjectsOverview } from './ProjectsOverview';
import { COLUMNS } from './ProjectBoard';
import { cardDraftFrom, cardPatch, columnCards, dropIndex, effectiveExecution, handoffStateText, historyByRound, needsMe, normExecution, preferredTmux, ProjectBoard, stateBadge, tmuxStateText, usedLine } from './ProjectBoard';
import { parseCardUrl } from '../lib/open-card';

let ok = 0;
let bad = 0;
const t = (name: string, fn: () => void) => {
  try { fn(); ok++; console.log('  ok  ', name); }
  catch (e) { bad++; console.error('  FAIL', name, '->', (e as Error).message); }
};
function assert(cond: boolean, msg: string): void { if (!cond) throw new Error(msg); }
const j = (x: unknown) => JSON.stringify(x);

const server: ProjectInfo = {
  slug: 'kino', name: 'Kino', entity: 'privat', description: 'Beamer', tags: ['hw'],
  paths: [{ ref: '~/a', label: 'A' }, { ref: '~/b' }, { ref: 'https://x.org' }],
  archived: false, created: 'c', updated: 'u', workdir: '~/code/kino',
  cardDefaults: { agent: 'ada', mode: 'self' },
};

t('an untouched draft gives no ops', () => assert(projectDiffOps(server, draftFrom(server)).length === 0, j(projectDiffOps(server, draftFrom(server)))));

t('fields, entity, tags', () => {
  const d = { ...draftFrom(server), name: ' Heimkino ', entity: 'acme', description: '', workdir: '', tags: ['hw', ' wip', ''] };
  const ops = projectDiffOps(server, d);
  assert(j(ops) === j([
    { op: 'set_field', field: 'name', value: 'Heimkino' },
    { op: 'set_entity', entity: 'acme' },
    { op: 'set_field', field: 'description', value: null },
    { op: 'set_field', field: 'workdir', value: null },
    { op: 'set_tags', tags: ['hw', 'wip'] },
  ]), j(ops));
});

t('pointer label, removal, addition, changed ref and order', () => {
  const d = draftFrom(server);
  d.paths[0]!.label = '';                 // ~/a loses its label
  d.paths[1]!.ref = '~/b2';               // ~/b becomes ~/b2 (remove + add)
  d.paths.splice(2, 1);                   // url removed
  d.paths.unshift({ key: newRowKey(), ref: '~/new', label: 'New' });
  d.paths.push({ key: newRowKey(), ref: '  ', label: 'ignored' });
  const ops = projectDiffOps(server, d);
  assert(j(ops) === j([
    { op: 'remove_path', ref: '~/b' },
    { op: 'remove_path', ref: 'https://x.org' },
    { op: 'add_path', ref: '~/new', label: 'New' },
    { op: 'set_path_label', ref: '~/a', label: null },
    { op: 'add_path', ref: '~/b2' },
    { op: 'move_path', ref: '~/new', index: 0 },
    { op: 'move_path', ref: '~/a', index: 1 },
    { op: 'move_path', ref: '~/b2', index: 2 },
  ]), j(ops));
});

t('only a reorder → only moves', () => {
  const d = draftFrom(server);
  d.paths.reverse();
  const ops = projectDiffOps(server, d);
  assert(ops.every((o) => o.op === 'move_path') && ops.length === 3, j(ops));
});

t('card defaults: tool fields only for tmux, empty → null', () => {
  assert(j(normDefaults({ agent: ' ada ', mode: 'self', tool: 'opencode', builder: 'bob' })) === j({ agent: 'ada', mode: 'self' }), 'self drops tool and builder');
  assert(j(normDefaults({ mode: 'tmux', tool: 'opencode', toolModel: 'deepseek/x', builder: 'bob' })) === j({ mode: 'tmux', tool: 'opencode', toolModel: 'deepseek/x' }), 'tmux keeps tool');
  assert(normDefaults({ agent: '', instructions: '  ' }) === null, 'nothing → null');
  const d = { ...draftFrom(server), cardDefaults: { agent: 'ada', mode: 'tmux' as const, tool: 'codex', instructions: 'All on xhigh.' } };
  assert(j(projectDiffOps(server, d)) === j([{ op: 'set_card_defaults', defaults: { agent: 'ada', mode: 'tmux', tool: 'codex', instructions: 'All on xhigh.' } }]), j(projectDiffOps(server, d)));
  const cleared = { ...draftFrom(server), cardDefaults: {} };
  assert(j(projectDiffOps(server, cleared)) === j([{ op: 'set_card_defaults', defaults: null }]), 'cleared');
});

t('slugFromName', () => {
  assert(slugFromName('Heimkino Wohnzimmer') === 'heimkino-wohnzimmer', slugFromName('Heimkino Wohnzimmer'));
  assert(slugFromName('Über Größe & Café!') === 'ueber-groesse-cafe', slugFromName('Über Größe & Café!'));
});

t('pointerKind', () => {
  assert(pointerKind('~/x') === 'local' && pointerKind('/etc') === 'local', 'local');
  assert(pointerKind('https://a.b') === 'url' && pointerKind('gdrive://f') === 'url', 'url');
  assert(pointerKind('gpu-box:/home/x') === 'resource', 'resource');
  assert(pointerKind('notes.md') === '?', 'unknown');
});

t('card prefix: set when typed, nothing when left empty', () => {
  assert(j(projectDiffOps(server, { ...draftFrom(server), cardPrefix: 'ki' })) === j([{ op: 'set_card_prefix', prefix: 'KI' }]), 'set');
  assert(projectDiffOps(server, { ...draftFrom(server), cardPrefix: '' }).length === 0, 'empty');
});

const card: CardInfo = {
  id: 'KI-3', title: 'Login', column: 'ready', order: 1, created: 'c', updated: 'u', createdBy: 'human', archived: false, round: 0,
  description: 'Text', running: false, changedSinceStart: false, execution: { model: 'astra' }, state: null,
};

t('effectiveExecution: card over project, run agent over both', () => {
  const e = effectiveExecution(card, server);
  assert(e.agent === 'ada' && e.model === 'astra' && e.mode === 'self', j(e));
  assert(j(e.fromProject) === j(['agent', 'mode']), j(e.fromProject));
  const run = { agent: 'bob', session: 's', startedAt: 't' };
  assert(effectiveExecution({ ...card, column: 'in_progress', run }, server).agent === 'bob', 'run agent while it runs');
  assert(effectiveExecution({ ...card, column: 'review', run }, server).agent === 'bob', 'run agent in review');
  // Sent back and reassigned: Ready shows who works the next round.
  assert(effectiveExecution({ ...card, column: 'ready', run, execution: { agent: 'cleo' } }, server).agent === 'cleo', 'next agent');
});

t('cardPatch: only what changed; tool fields only for tmux', () => {
  assert(Object.keys(cardPatch(card, cardDraftFrom(card))).length === 0, 'untouched');
  const d = { ...cardDraftFrom(card), title: ' Login v2 ', instructions: 'All on xhigh. ', doneWhen: '', execution: { model: 'astra', mode: 'self' as const, tool: 'codex' } };
  assert(j(cardPatch(card, d)) === j({ title: 'Login v2', execution: { model: 'astra', mode: 'self' }, instructions: 'All on xhigh.' }), j(cardPatch(card, d)));
  // A tool counts under the project's tmux mode even when the card sets no mode.
  assert(j(normExecution({ tool: 'opencode' }, 'tmux')) === j({ tool: 'opencode' }), 'fallback mode');
  assert(normExecution({ tool: 'opencode' }, 'self') === null, 'dropped');
  assert(j(cardPatch({ ...card, instructions: 'x' }, { ...cardDraftFrom(card), instructions: '' })) === j({ instructions: null }), 'cleared');
});

t('columnCards sorts by order; historyByRound newest round first', () => {
  const cs = [{ ...card, id: 'KI-1', order: 2 }, { ...card, id: 'KI-2', order: 0 }, { ...card, id: 'KI-4', column: 'done' as const }];
  assert(j(columnCards(cs, 'ready').map((c) => c.id)) === j(['KI-2', 'KI-1']), 'order');
  const h: CardEventInfo[] = [
    { ts: '1', by: 'human', round: 0, type: 'created', column: 'ready' },
    { ts: '2', by: 'ada', round: 1, type: 'note', text: 'n' },
    { ts: '3', by: 'human', round: 1, type: 'sent_back', notes: 'x' },
    { ts: '4', by: 'ada', round: 2, type: 'note', text: 'm' },
  ];
  assert(j(historyByRound(h).map((g) => [g.round, g.events.length])) === j([[2, 1], [1, 2], [0, 1]]), j(historyByRound(h)));
});

t('dropIndex counts like the server: moved card and archived ones out', () => {
  const col = (id: string, order: number, archived = false) => ({ ...card, id, order, archived });
  const cs = [col('A', 0), col('B', 1), col('X', 2, true), col('C', 3)];
  // A dropped just before C in [A, B, C] → [B, A, C]: index 1, not 2.
  assert(dropIndex(cs, 'ready', 'A', 'C') === 1, String(dropIndex(cs, 'ready', 'A', 'C')));
  assert(dropIndex(cs, 'ready', 'A', null) === 2, 'end');
  assert(dropIndex(cs, 'ready', 'Z', 'C') === 2, 'from another column, before C');
});

t('stateBadge: what a card front says', () => {
  assert(stateBadge(null, false) === null, 'nothing');
  assert(stateBadge(null, true)!.text === 'running', 'live running wins');
  assert(stateBadge({ kind: 'queued', behind: 'KI-1' }, false)!.text === 'queued behind KI-1', 'queued');
  const until = new Date(2026, 11, 14, 16, 40).toISOString();
  assert(stateBadge({ kind: 'waiting_quota', model: 'astra', until }, false)!.text === 'waiting for astra until 16:40', 'quota');
  assert(stateBadge({ kind: 'needs_you', reason: 'tmux b waits' }, false)!.title === 'tmux b waits', 'reason as tooltip');
  assert(stateBadge({ kind: 'needs_you', reason: 'asks' }, true)!.text === 'needs you', 'needs you wins over the live running flag');
  assert(stateBadge({ kind: 'idle', waitingFor: 'tmux build-1' }, false)!.text === 'waiting for tmux build-1', 'waiting');
  assert(stateBadge({ kind: 'running' }, false) === null, 'a stale running state without the live stream says nothing');
  assert(stateBadge({ kind: 'stuck', reason: 'x' }, false)!.text === 'stuck', 'stuck');
});

t('needsMe: Review, needs you, stuck, error', () => {
  assert(needsMe({ ...card, column: 'review' }), 'review');
  assert(needsMe({ ...card, column: 'in_progress', state: { kind: 'stuck', reason: 'x' } }), 'stuck');
  assert(needsMe({ ...card, state: { kind: 'error', reason: 'x' } }), 'error');
  assert(needsMe({ ...card, column: 'in_progress', state: { kind: 'needs_you', reason: 'x' } }), 'needs you');
  assert(!needsMe({ ...card, state: { kind: 'queued', behind: 'KI-1' } }), 'queued is not');
});

t('usedLine and parseCardUrl', () => {
  const line = usedLine({ turns: 3, models: { 'codex/astra': 2, 'x/y': 1 }, engines: ['codex-cli'], durationMs: 600000, tokensIn: 12000, tokensOut: 3000, tmux: [{ name: 'b1', tool: 'opencode', model: 'ds' }], delegated: [{ tool: 'builder_dispatch', to: 'bob' }] });
  assert(line === '3 turns, 10 min · codex/astra ×2, x/y · 12k in / 3k out · tmux: b1 (opencode ds) · handed to: bob', line);
  assert(j(parseCardUrl('somora:card/home-cinema/HC-12')) === j({ project: 'home-cinema', id: 'HC-12' }), 'parsed');
  assert(parseCardUrl('https://example.com') === null, 'other links stay links');
  assert(j(parseCardUrl('somora:card/home_cinema/HC-12')) === j({ project: 'home_cinema', id: 'HC-12' }), 'underscore');
  assert(j(parseCardUrl('somora:card/-x/HC-1')) === j({ project: '-x', id: 'HC-1' }), 'leading hyphen');
  assert(parseCardUrl('somora:card/a/b/HC-1') === null, 'no slash in a slug');
});

t('ProjectBoard renders its loading state', () => {
  const html = renderToString(React.createElement(ProjectBoard, { project: server, agents: [], models: [], tools: [] }));
  assert(html.includes('Loading the board'), html.slice(0, 200));
});

t('ProjectsWindow renders its loading state', () => {
  const html = renderToString(React.createElement(ProjectsWindow, {}));
  assert(html.includes('Loading'), html.slice(0, 200));
});

t('tmux and handoff rows on a card', () => {
  const at = '2026-12-14T10:00:00.000Z';
  const a = { name: 'a', state: 'ready' as const, createdAt: at, alive: true };
  const b = { name: 'b', state: 'blocked' as const, rule: 'permission_required', createdAt: at, alive: true };
  const c = { name: 'c', state: 'running' as const, createdAt: at, alive: true };
  const gone = { name: 'g', state: 'running' as const, createdAt: at, alive: false };
  const remote = { name: 'r', target: 'spark', state: 'blocked' as const, createdAt: at, alive: null };
  // The one waiting for an approval first; never a remote or ended one.
  assert(preferredTmux([a, b, c])?.name === 'b');
  assert(preferredTmux([a, c, gone])?.name === 'c');
  assert(preferredTmux([remote, gone]) === null);
  assert(tmuxStateText(b).text === 'waits for an approval (permission_required)');
  assert(tmuxStateText(gone).text === 'ended');
  assert(tmuxStateText(c).text === 'working');
  const h = { id: 'w', agent: 'bob', session: 's', builder: true, state: 'running', preview: 'p', since: at, asking: false };
  assert(handoffStateText(h).text === 'working');
  assert(handoffStateText({ ...h, asking: true }).text === 'asks a question');
  assert(handoffStateText({ ...h, state: 'done' }).text === 'reported back');
});

// ── cards as todos ────────────────────────────────────────────────────

t('showInOverview: a set_field op with a boolean', () => {
  assert(draftFrom(server).showInOverview === false, 'off by default');
  assert(j(projectDiffOps(server, { ...draftFrom(server), showInOverview: true })) === j([{ op: 'set_field', field: 'showInOverview', value: true }]), 'on');
  const shown = { ...server, showInOverview: true };
  assert(projectDiffOps(shown, draftFrom(shown)).length === 0, 'untouched');
  assert(j(projectDiffOps(shown, { ...draftFrom(shown), showInOverview: false })) === j([{ op: 'set_field', field: 'showInOverview', value: false }]), 'off');
});

t('holder label: You or the agent; Mine is what you hold, Done left out', () => {
  assert(holderLabel({ person: true }) === 'You', 'you');
  assert(holderLabel({ agent: 'ada' }) === 'ada', 'agent');
  assert(holderLabel(null) === null && holderLabel(undefined) === null, 'nobody');
  assert(isMine({ ...card, holder: { person: true } }), 'held by you');
  assert(!isMine({ ...card, holder: { person: true }, column: 'done' }), 'done is not');
  assert(!isMine({ ...card, holder: { agent: 'ada' } }), "an agent's");
  assert(stateBadge({ kind: 'yours' }, false)!.text === 'waiting for you', 'state yours');
});

t('checklist progress', () => {
  assert(checklistProgress(undefined) === null && checklistProgress([]) === null, 'none');
  const list = [{ id: 'c1', text: 'a', done: { at: 't', by: 'human' } }, { id: 'c2', text: 'b', done: { at: 't', by: 'ada' } }, { id: 'c3', text: 'c' }];
  assert(checklistProgress(list) === '2/3', String(checklistProgress(list)));
});

t('due date: local, a date alone at the due time; the badge', () => {
  assert(DEFAULT_DUE_TIME === '09:00', 'one constant');
  const d = dueDate('2026-12-20')!;
  assert(d.getHours() === 9 && d.getMinutes() === 0 && d.getDate() === 20, String(d));
  assert(dueDate('2026-12-20T14:30')!.getHours() === 14, 'with a time');
  assert(dueDate('soon') === null, 'not a date');
  const now = new Date(2026, 11, 16, 10, 0);
  assert(dueBadge(undefined, now) === null, 'no due date');
  const past = dueBadge({ at: '2026-12-15' }, now)!;
  assert(past.kind === 'overdue' && past.color === 'var(--danger)' && past.text.startsWith('overdue'), j(past));
  const earlier = dueBadge({ at: '2026-12-16' }, now)!;
  assert(earlier.kind === 'overdue', 'today 09:00 has passed at 10:00');
  const today = dueBadge({ at: '2026-12-16T18:00' }, now)!;
  assert(today.kind === 'today' && today.color === 'var(--warn)' && today.text === 'today 18:00', j(today));
  const later = dueBadge({ at: '2026-12-24', warn: { before: '1d' } }, now)!;
  assert(later.kind === 'later' && later.color === 'var(--text-2)', j(later));
  assert(later.title.includes('warned 1 day earlier'), later.title);
  assert(dueMatches({ at: '2026-12-22' }, 'week', now) && !dueMatches({ at: '2026-12-23' }, 'week', now), 'week: today and six days');
  assert(dueMatches({ at: '2026-12-16T18:00' }, 'today', now) && !dueMatches({ at: '2026-12-16T18:00' }, 'overdue', now), 'today, not overdue');
  assert(leadTimeLabel('3h') === '3 hours' && leadTimeLabel('1w') === '1 week' && leadTimeLabel('30m') === '30 minutes', 'lead times');
});

t("due date: the server's dueAt counts (its configured time of day)", () => {
  const dueAt = new Date(2026, 11, 16, 7, 30).toISOString();
  assert(dueInstant({ at: '2026-12-16' }, dueAt)!.getTime() === new Date(2026, 11, 16, 7, 30).getTime(), 'dueAt wins');
  assert(dueInstant({ at: '2026-12-16' })!.getHours() === 9, 'without it: the default time of day');
  assert(dueInstant({ at: '2026-12-16' }, 'garbage')!.getHours() === 9, 'an unreadable dueAt: the default');
  assert(dueInstant(undefined, dueAt) === null, 'no due date');
  const at8 = new Date(2026, 11, 16, 8, 0);
  assert(dueBadge({ at: '2026-12-16' }, at8, dueAt)!.kind === 'overdue', '07:30 has passed at 08:00');
  assert(dueBadge({ at: '2026-12-16' }, at8)!.kind === 'today', 'at 09:00 it has not');
  assert(dueMatches({ at: '2026-12-16' }, 'overdue', at8, dueAt) && !dueMatches({ at: '2026-12-16' }, 'overdue', at8), 'the filter too');
  const oc = (id: string, over: Partial<OverviewCardInfo>): OverviewCardInfo => ({ ...card, id, project: { slug: 'kino', name: 'Kino' }, column: 'ready', ...over });
  const list = [oc('A', { due: { at: '2026-12-16T08:30' } }), oc('B', { due: { at: '2026-12-16' }, dueAt })];
  assert(j(overviewColumnCards(list, 'ready').map((c) => c.id)) === j(['B', 'A']), 'sorted by dueAt');
  assert(j(filterOverview(list, { ...NO_OVERVIEW_FILTERS, due: 'overdue' }, at8).map((c) => c.id)) === j(['B']), 'filtered by dueAt');
});

t('the todo draft: untouched gives nothing; owner, checklist, tags, due', () => {
  const todo: CardInfo = {
    ...card, owner: { person: true }, tags: ['admin'], due: { at: '2026-12-20T14:00', warn: { before: '3h' } },
    checklist: [{ id: 'c1', text: 'Book', assignee: { agent: 'ada' } }, { id: 'c2', text: 'Sign', done: { at: 't', by: 'human' } }],
  };
  const d = todoDraftFrom(todo);
  assert(j(todoPatch(todo, d)) === '{}', j(todoPatch(todo, d)));
  assert(d.ownerIsYou && d.dueDate === '2026-12-20' && d.dueTime === '14:00' && d.warn && d.warnBefore === '3h', j(d));
  assert(d.checklist[0]!.assignee === 'ada' && d.checklist[1]!.assignee === '', 'assignees');
  // Reorder, a new item for you, an item text changed; owner to the agent.
  const rows = moveRow(d.checklist, 1, 0).map((r) => (r.id === 'c1' ? { ...r, text: 'Book it ' } : r));
  rows.push({ key: 'k', text: 'Pay', assignee: 'person' }, { key: 'e', text: '  ', assignee: '' });
  const p = todoPatch(todo, { ...d, ownerIsYou: false, checklist: rows, tags: 'admin, home, admin, ', dueTime: '', warn: false });
  assert(j(p) === j({
    owner: null,
    checklist: [{ id: 'c2', text: 'Sign' }, { id: 'c1', text: 'Book it', assignee: { agent: 'ada' } }, { text: 'Pay', assignee: { person: true } }],
    tags: ['admin', 'home'],
    due: { at: '2026-12-20' },
  }), j(p));
  // Everything cleared.
  const cleared = todoPatch(todo, { ...d, checklist: [], tags: ' ', dueDate: '' });
  assert(j(cleared) === j({ checklist: null, tags: null, due: null }), j(cleared));
  // An old card: the person takes it, with a due date and the default warning.
  const taken = todoPatch(card, { ...todoDraftFrom(card), ownerIsYou: true, dueDate: '2027-01-05', warn: true });
  assert(j(taken) === j({ owner: { person: true }, due: { at: '2027-01-05', warn: { before: '1d' } } }), j(taken));
  assert(j(dueFromDraft({ dueDate: '2027-01-05', dueTime: '08:30', warn: false, warnBefore: '1d' })) === j({ at: '2027-01-05T08:30' }), 'with a time');
  assert(j(parseTags(' a, b ,,a')) === j(['a', 'b']), 'tags');
  assert(j(checklistBody([{ key: 'x', text: ' t ', assignee: 'bo' }])) === j([{ text: 't', assignee: { agent: 'bo' } }]), 'body');
  assert(j(moveRow([1, 2, 3], 0, 5)) === j([1, 2, 3]), 'out of range: unchanged');
});

t('overview: filters, options, columns', () => {
  const now = new Date(2026, 11, 16, 10, 0);
  const oc = (id: string, over: Partial<OverviewCardInfo>): OverviewCardInfo => ({ ...card, id, project: { slug: 'kino', name: 'Kino', color: '#2a9d8f' }, ...over });
  const cards = [
    oc('KI-1', { holder: { person: true }, tags: ['Admin'], due: { at: '2026-12-15' } }),
    oc('KI-2', { holder: { agent: 'ada' }, column: 'review', due: { at: '2026-12-16T18:00' } }),
    oc('HC-1', { holder: { agent: 'bob' }, project: { slug: 'home', name: 'Home' }, starred: true, column: 'ideas' }),
    oc('HC-2', { holder: { agent: 'bob' }, project: { slug: 'home', name: 'Home' }, column: 'ready', due: { at: '2026-12-20' } }),
  ];
  const ids = (f: Partial<typeof NO_OVERVIEW_FILTERS>) => filterOverview(cards, { ...NO_OVERVIEW_FILTERS, ...f }, now).map((c) => c.id);
  assert(ids({}).length === 4, 'no filters');
  assert(j(ids({ holder: 'person' })) === j(['KI-1']), 'you');
  assert(j(ids({ holder: 'bob' })) === j(['HC-1', 'HC-2']), 'an agent');
  assert(j(ids({ project: 'home' })) === j(['HC-1', 'HC-2']), 'project');
  assert(j(ids({ tag: 'admin' })) === j(['KI-1']), 'tag, any case');
  assert(j(ids({ due: 'overdue' })) === j(['KI-1']), 'overdue');
  assert(j(ids({ due: 'today' })) === j(['KI-2']), 'today');
  assert(j(ids({ due: 'week' })) === j(['KI-2', 'HC-2']), 'week');
  assert(j(ids({ holder: 'bob', due: 'week' })) === j(['HC-2']), 'combined');
  const o = overviewOptions(cards);
  assert(j(o.agents) === j(['ada', 'bob']) && j(o.projects.map((p) => p.name)) === j(['Home', 'Kino']) && j(o.tags) === j(['Admin']), j(o));
  assert(j(overviewColumns(COLUMNS, { ideas: false, done: false }).map((c) => c.key)) === j(['ready', 'in_progress', 'review']), 'Ideas and Done hidden');
  assert(j(overviewColumns(COLUMNS, { ideas: true, done: true }).map((c) => c.key)) === j(COLUMNS.map((c) => c.key)), 'shown');
  const ready = [oc('A', { column: 'ready' }), oc('B', { column: 'ready', starred: true }), oc('C', { column: 'ready', due: { at: '2026-12-30' } }), oc('D', { column: 'ready', due: { at: '2026-12-18' } })];
  assert(j(overviewColumnCards(ready, 'ready').map((c) => c.id)) === j(['D', 'C', 'B', 'A']), 'soonest due first, then starred');
});

t('All cards: the overview remembers scope, filters and the Ideas/Done toggles', () => {
  assert(j(parseOverviewPrefs(null)) === j(DEFAULT_OVERVIEW_PREFS), 'a first visit: the default');
  assert(!DEFAULT_OVERVIEW_PREFS.show.ideas && !DEFAULT_OVERVIEW_PREFS.show.done && DEFAULT_OVERVIEW_PREFS.scope === 'default', 'Ideas and Done hidden');
  const kept = { scope: 'all' as const, filters: { holder: 'person', project: 'kino', tag: 'tax', due: 'week' as const }, show: { ideas: true, done: false }, newCardProject: 'kino', newCardColumn: 'ready' as const };
  assert(j(parseOverviewPrefs(JSON.stringify(kept))) === j(kept), 'round trip');
  assert(j(parseOverviewPrefs('{oops')) === j(DEFAULT_OVERVIEW_PREFS), 'corrupt: the default');
  const odd = parseOverviewPrefs(JSON.stringify({ scope: 'x', filters: { holder: 3, due: 'soon' }, show: { ideas: 'yes', done: true } }));
  assert(j(odd) === j({ scope: 'default', filters: NO_OVERVIEW_FILTERS, show: { ideas: false, done: true }, newCardProject: '', newCardColumn: 'ideas' }), j(odd));
  assert(parseOverviewPrefs(JSON.stringify({ newCardProject: 7 })).newCardProject === '', 'a project that is no text: none');
  assert(parseOverviewPrefs(JSON.stringify({ scope: 'all' })).newCardProject === '', 'stored before New card existed: none');
  assert(parseOverviewPrefs(JSON.stringify({ scope: 'all' })).newCardColumn === 'ideas', 'a new card goes to Ideas by default');
  assert(parseOverviewPrefs(JSON.stringify({ newCardColumn: 'done' })).newCardColumn === 'ideas', 'only Ideas or Ready');
  // Without a usable localStorage (here, or blocked): no throw.
  assert(['default', 'all'].includes(readOverviewPrefs().scope), 'reads without storage');
  assert(ALL_CARDS_ENTRY === ':all-cards', 'the list entry');
});

t('All cards: the project a new card goes to', () => {
  const p = (slug: string, name: string, extra: Partial<ProjectInfo> = {}) => ({ slug, name, archived: false, ...extra });
  const list = [p('zeta', 'Zeta'), p('alpha', 'Alpha'), p('old', 'Old', { archived: true }), p('mid', 'Mid', { showInOverview: true })];
  assert(j(newCardProjects(list).map((x) => x.slug)) === j(['alpha', 'mid', 'zeta']), 'archived out, by name');
  assert(defaultNewCardProject(list, '') === 'mid', 'a first visit: the first project shown in All cards');
  assert(defaultNewCardProject(list.filter((x) => !x.showInOverview), '') === 'alpha', 'none shown in All cards: the first in the list');
  assert(defaultNewCardProject(list, 'zeta') === 'zeta', 'the one used last');
  assert(defaultNewCardProject(list, 'old') === 'mid', 'the one used last is archived: the default');
  assert(defaultNewCardProject(list, 'gone') === 'mid', 'the one used last is gone: the default');
  assert(defaultNewCardProject([], 'zeta') === '', 'no projects: none');
});

t('the person takes a card they hold into In progress', () => {
  assert(mayTakeIntoProgress({ ...card, holder: { person: true } }), 'held by you, in Ready');
  assert(!mayTakeIntoProgress({ ...card, holder: { agent: 'ada' } }), "an agent's: started only");
  assert(!mayTakeIntoProgress({ ...card, holder: { person: true }, archived: true }), 'archived');
  assert(!mayTakeIntoProgress({ ...card, holder: { person: true }, column: 'in_progress' }), 'already there');
  assert(personAtWork({ ...card, column: 'in_progress' }), 'In progress without a run');
  assert(!personAtWork({ ...card, column: 'in_progress', run: { agent: 'ada', session: 's', startedAt: 't' } }), "an agent's round");
  assert(stateBadge({ kind: 'yours' }, false, 'in_progress')!.text === "you're on it", 'yours, In progress');
  assert(stateBadge({ kind: 'yours' }, false, 'ready')!.text === 'waiting for you', 'yours, Ready');
});

t('dropping a card: the board and All cards ask the same', () => {
  assert(dropRefusal({ ...card, holder: { agent: 'ada' } }, 'in_progress')!.startsWith('In progress means started'), "an agent's card: started only");
  assert(dropRefusal({ ...card, holder: { person: true } }, 'in_progress') === null, 'one you hold: by hand');
  assert(dropRefusal({ ...card, holder: { agent: 'ada' } }, 'review') === null && dropRefusal({ ...card, holder: { agent: 'ada' } }, 'done') === null, 'other columns');
  assert(dropRefusal({ ...card, column: 'in_progress', holder: { agent: 'ada' } }, 'in_progress') === null, 'already there');
  assert(overviewDropTarget({ column: 'ready' }, 'ready') === null, 'All cards: its own column does nothing');
  assert(overviewDropTarget({ column: 'ready' }, 'review') === 'review', 'another column: there');
});

t('ProjectsOverview renders its loading state', () => {
  const html = renderToString(React.createElement(ProjectsOverview, { projects: [server], agents: [], models: [], tools: [] }));
  assert(html.includes('Loading all cards'), html.slice(0, 200));
});

console.log(`\n${ok} ok, ${bad} failed`);
if (bad > 0) process.exit(1);
