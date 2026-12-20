import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GlobalSessionRow } from './api.ts';
import { badgeOf, canBePutAway } from './session-kinds.ts';

const row = (r: Partial<GlobalSessionRow>) => ({ isMain: false, isArchived: false, kind: 'own', ...r }) as GlobalSessionRow;

test('only finished sub-agents and cards are offered to be put away', () => {
  assert.equal(canBePutAway(row({ kind: 'subagent' })), true);
  assert.equal(canBePutAway(row({ kind: 'card' })), true);
  for (const inUse of ['turn', 'question', 'work', 'card'] as const) assert.equal(canBePutAway(row({ kind: 'card', inUse })), false);
  for (const kind of ['own', 'a2a', 'reset', undefined] as const) assert.equal(canBePutAway(row({ kind: kind as never })), false);
  assert.equal(canBePutAway(row({ kind: 'subagent', isArchived: true })), false);
});

test('the badge says what a session is and why it stays', () => {
  assert.equal(badgeOf(row({})), null);
  assert.equal(badgeOf(row({ kind: undefined as never })), null);
  assert.deepEqual(badgeOf(row({ kind: 'subagent', startedBy: 'ada' })), { text: 'sub-agent', title: 'Started by ada', inUse: null });
  assert.deepEqual(badgeOf(row({ kind: 'card', card: 'HC-12', inUse: 'card' })), { text: 'card', title: 'The session of card HC-12', inUse: 'card not done' });
});
