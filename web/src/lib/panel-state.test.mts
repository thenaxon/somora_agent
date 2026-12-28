import { test } from 'node:test';
import assert from 'node:assert/strict';
import { takeHandedCard, bringPanelState, cardHandedOver, CARD_HANDOFF_KEY, notePanelState, packPanelState, panelOfKind, panelReport, pick, pickList, takePanelState } from './panel-state';

test('what a window showed goes along once, and only as an object', () => {
  notePanelState('projects', { state: { selected: 'home', tab: 'board' } });
  const report = panelReport('projects')!;
  bringPanelState('projects', packPanelState(report.state));
  assert.deepEqual(takePanelState('projects'), { selected: 'home', tab: 'board' });
  assert.deepEqual(takePanelState('projects'), {}, 'a later start is a fresh one');
  for (const junk of ['[1,2]', 'null', '"x"', '{broken', 42, undefined]) {
    bringPanelState('media', junk);
    assert.deepEqual(takePanelState('media'), {});
  }
});

test('a field of a brought state counts only with the type and value wanted', () => {
  const st = { tab: 'board', count: '3', archived: true, list: ['a', 1, 'b'] };
  assert.equal(pick(st, 'tab', 'overview', ['overview', 'board']), 'board');
  assert.equal(pick({ tab: 'evil' }, 'tab', 'overview', ['overview', 'board']), 'overview');
  assert.equal(pick(st, 'count', 1), 1, 'a string is no number');
  assert.equal(pick(st, 'archived', false), true);
  assert.equal(pick(st, 'missing', 'x'), 'x');
  assert.deepEqual(pickList(st, 'list'), ['a', 'b']);
  assert.deepEqual(pickList(st, 'tab'), []);
});

test('window kinds and panels', () => {
  assert.equal(panelOfKind('sessions-list'), 'sessions');
  assert.equal(panelOfKind('images'), 'media');
  assert.equal(panelOfKind('projects'), 'projects');
  assert.equal(panelOfKind('chat'), null);
});

test('a card handed over through the storage is heard, nothing else is', () => {
  assert.deepEqual(cardHandedOver({ key: CARD_HANDOFF_KEY, newValue: JSON.stringify({ project: 'home', id: 'HC-1', at: 1 }) }), { project: 'home', id: 'HC-1' });
  assert.equal(cardHandedOver({ key: 'somora.web.theme', newValue: '{"project":"a","id":"b"}' }), null);
  assert.equal(cardHandedOver({ key: CARD_HANDOFF_KEY, newValue: null }), null, 'removed');
  assert.equal(cardHandedOver({ key: CARD_HANDOFF_KEY, newValue: '{"project":1}' }), null);
  assert.equal(cardHandedOver({ key: CARD_HANDOFF_KEY, newValue: 'nope' }), null);
});

test('a card handed over before the window listened is taken once, and only while fresh', () => {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, removeItem: (k: string) => void m.delete(k) };
  m.set(CARD_HANDOFF_KEY, JSON.stringify({ project: 'home', id: 'HC-2', at: 1_000 }));
  assert.deepEqual(takeHandedCard(30_000, store), { project: 'home', id: 'HC-2' });
  assert.equal(takeHandedCard(30_000, store), null, 'not again');
  m.set(CARD_HANDOFF_KEY, JSON.stringify({ project: 'home', id: 'HC-3', at: 1_000 }));
  assert.equal(takeHandedCard(1_000 + 61_000, store), null, 'too old');
  assert.equal(m.size, 0, 'an old one is cleared too');
});
