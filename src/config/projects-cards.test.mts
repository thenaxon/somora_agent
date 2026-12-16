// projects.cards: the due time of day and who is told about reminders
// (cards as todos, design §6.1). Defaults, a valid block, and the
// messages for values that do not fit.
// Run: npm test src/config/projects-cards.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateConfigText } from './loader.ts';
import { DEFAULT_CARD_DUE_TIME } from './types.ts';
import { DEFAULT_DUE_TIME, dueTimeOf } from '../projects/cards/overview.ts';

const PROVIDERS = 'providers:\n  codex:\n    engine: codex-cli\n    models:\n      - id: gpt-6.3-astra\n        alias: astra\n        contextWindow: 258400\n';
const check = (projects: string) => validateConfigText(`${PROVIDERS}projects:\n${projects}`);

test('defaults: 09:00, no notify; without a projects block the same time', () => {
  assert.equal(DEFAULT_CARD_DUE_TIME, '09:00');
  assert.equal(DEFAULT_DUE_TIME, DEFAULT_CARD_DUE_TIME, 'the overview counts with the same default');
  const r = check('  enabled: true\n');
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.config.projects?.cards, { dueTime: '09:00' });
  assert.equal(dueTimeOf(r.config), '09:00');
  const none = validateConfigText(PROVIDERS);
  assert.ok(none.ok);
  assert.equal(none.config.projects, undefined);
  assert.equal(dueTimeOf(none.config), '09:00');
});

test('a valid block: the time of day, notify with its defaults', () => {
  const r = check('  enabled: true\n  cards:\n    dueTime: "07:30"\n    notify:\n      agent: coord\n');
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.config.projects?.cards, { dueTime: '07:30', notify: { agent: 'coord', session: 'main', on: ['due'] } });
  assert.equal(dueTimeOf(r.config), '07:30');
  const both = check('  cards:\n    notify:\n      agent: coord\n      session: mail\n      on: [due, new_person_card]\n');
  assert.ok(both.ok, JSON.stringify(both));
  assert.deepEqual(both.config.projects?.cards?.notify, { agent: 'coord', session: 'mail', on: ['due', 'new_person_card'] });
});

test('an invalid dueTime fails with a clear message', () => {
  for (const bad of ['"9:00"', '"24:00"', '"09:60"', 'morning', '"09:00:00"']) {
    const r = check(`  cards:\n    dueTime: ${bad}\n`);
    assert.ok(!r.ok, bad);
    const issue = r.issues.find((i) => i.path === 'projects.cards.dueTime');
    assert.ok(issue, `${bad}: ${JSON.stringify(r.issues)}`);
    assert.match(issue.message, /HH:MM/);
  }
});

test('an invalid notify.on value fails and names the ones it takes', () => {
  const r = check('  cards:\n    notify:\n      agent: coord\n      on: [due, overdue]\n');
  assert.ok(!r.ok);
  const issue = r.issues.find((i) => i.path === 'projects.cards.notify.on.1');
  assert.ok(issue, JSON.stringify(r.issues));
  assert.match(issue.message, /due, new_person_card/);
});

test('notify needs its agent; unknown keys are refused', () => {
  const noAgent = check('  cards:\n    notify:\n      on: [due]\n');
  assert.ok(!noAgent.ok);
  assert.ok(noAgent.issues.some((i) => i.path.startsWith('projects.cards.notify')), JSON.stringify(noAgent.issues));
  const typo = check('  cards:\n    duetime: "08:00"\n');
  assert.ok(!typo.ok, 'a misspelt key is an error, not a silent default');
});
