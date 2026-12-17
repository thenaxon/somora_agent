// Projects window and board: the pure helpers (draft → server ops, slug,
// pointer kind, card defaults, card edits, columns, history by round)
// and render smokes.
// Run: npm test web/src/components/projects-render.test.mts
//
// renderToString runs no effects, so the window shows its loading state;
// that still catches broken imports, JSX and hook order.
import React from 'react';
import { renderToString } from 'react-dom/server';
import { draftFrom, normDefaults, pointerKind, projectDiffOps, ProjectsWindow, slugFromName, newRowKey } from './ProjectsWindow';
import type { CardEventInfo, CardInfo, ProjectInfo } from '../lib/api';
import { cardDraftFrom, cardPatch, columnCards, dropIndex, effectiveExecution, handoffStateText, historyByRound, needsMe, normExecution, pendingProposal, preferredTmux, ProjectBoard, stateBadge, tmuxStateText, usedLine } from './ProjectBoard';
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

t('pendingProposal: only the last hand-in of the round in Review, with a proposal', () => {
  const p = { action: 'Publish the post', target: '@acct', content: 'V2' };
  const h: CardEventInfo[] = [
    { ts: '1', by: 'ada', round: 1, type: 'submitted', summary: 's', proposal: p },
  ];
  const review = { ...card, column: 'review' as const, round: 1 };
  assert(j(pendingProposal(review, h)) === j({ submittedAt: '1', proposal: p }), 'pending');
  assert(pendingProposal({ ...review, column: 'ready' }, h) === null, 'not in review');
  assert(pendingProposal({ ...review, archived: true }, h) === null, 'archived');
  assert(pendingProposal({ ...review, round: 2 }, h) === null, 'an earlier round');
  const later: CardEventInfo[] = [...h, { ts: '2', by: 'ada', round: 1, type: 'submitted', summary: 'no proposal' }];
  assert(pendingProposal(review, later) === null, 'the newest hand-in counts');
  const left: CardEventInfo[] = [...h, { ts: '2', by: 'human', round: 1, type: 'moved', from: 'review', to: 'ready' }, { ts: '3', by: 'human', round: 1, type: 'moved', from: 'ready', to: 'review' }];
  assert(pendingProposal(review, left) === null, 'left Review and came back');
  const noted: CardEventInfo[] = [...h, { ts: '2', by: 'human', round: 1, type: 'note', text: 'hm' }];
  assert(pendingProposal(review, noted) !== null, 'a note keeps it open');
  const cut: CardEventInfo[] = [...h, { ts: '2', by: 'human', round: 1, type: 'approved', submittedAt: '1', proposal: p }];
  assert(pendingProposal(review, cut) !== null, 'an approval cut off before the card moved can be completed');
  assert(pendingProposal(review, [...cut, { ts: '3', by: 'human', round: 1, type: 'moved', from: 'ready', to: 'review' }]) === null, 'not once it left Review');
  assert(pendingProposal(review, [...cut, { ts: '3', by: 'human', round: 1, type: 'archived' }, { ts: '4', by: 'human', round: 1, type: 'unarchived' }]) === null, 'not after archive and restore');
  assert(pendingProposal(review, [...h, { ts: '3', by: 'human', round: 1, type: 'archived' }, { ts: '4', by: 'human', round: 1, type: 'unarchived' }]) !== null, 'an ordinary hand-in stays approvable after a restore');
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
  const remote = { name: 'r', target: 'spark', state: 'blocked' as const, createdAt: at, alive: true };
  const remoteGone = { ...remote, name: 'rg', alive: false };
  // The one waiting for an approval first, here or on an SSH resource; never an ended one.
  assert(preferredTmux([a, b, c])?.name === 'b');
  assert(preferredTmux([a, c, gone])?.name === 'c');
  assert(preferredTmux([a, remote, c])?.name === 'r');
  assert(preferredTmux([remoteGone, gone]) === null);
  assert(tmuxStateText(b).text === 'waits for an approval (permission_required)');
  assert(tmuxStateText(gone).text === 'ended');
  assert(tmuxStateText(c).text === 'working');
  const h = { id: 'w', agent: 'bob', session: 's', builder: true, state: 'running', preview: 'p', since: at, asking: false };
  assert(handoffStateText(h).text === 'working');
  assert(handoffStateText({ ...h, asking: true }).text === 'asks a question');
  assert(handoffStateText({ ...h, state: 'done' }).text === 'reported back');
});

console.log(`\n${ok} ok, ${bad} failed`);
if (bad > 0) process.exit(1);
