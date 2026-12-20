// GET /sessions: what a session is, and what still needs it.
import { OWN_HOME } from '../testing/own-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';

for (const name of ['ada', 'gus']) {
  mkdirSync(join(OWN_HOME, 'agents', name), { recursive: true });
  writeFileSync(join(OWN_HOME, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  writeFileSync(join(OWN_HOME, 'agents', name, 'agent.yaml'), 'model: m\n');
}
const { ConfigSchema } = await import('../config/types.ts');
const { setConfig } = await import('./server-state.ts');
const { registerSessionRoutes } = await import('./routes/sessions.ts');
const { archiveSession, createSession, sessionMetaStore, unarchiveSession, resetSession, appendEvent } = await import('../storage/sessions.ts');
const { writeProject } = await import('../projects/store.ts');
const { appendCardEvent, writeCard } = await import('../projects/cards/store.ts');
const { acquireSessionLock } = await import('./session-queue.ts');
const { finishWork, markFetched, openWork } = await import('./work-ledger.ts');
const { OPEN_QUESTION_KEY } = await import('./async-questions.ts');
const { recordTmuxOrigin } = await import('../tmux/origin-store.ts');
const { writeAttentionMirror } = await import('../tmux/attention.ts');

setConfig(ConfigSchema.parse({ providers: {}, projects: { enabled: true, entities: [{ slug: 'home', label: 'Home' }] } }));
const app = new Hono();
registerSessionRoutes(app, { streams: new Map(), streamKey: (a: string, s: string) => `${a}::${s}` } as never);
const all = async (archived = false) => ((await (await app.request(`/sessions${archived ? '?include_archived=true' : ''}`)).json()) as { sessions: Array<Record<string, any>> }).sessions;
const rows = async (archived = false) => {
  return Object.fromEntries((await all(archived)).filter((s) => s.agent === 'ada' && !s.isMain).map((s) => [s.slug, [s.kind, s.inUse ?? null]]));
};
const sub = async (slug: string) => {
  const id = await createSession('ada', slug);
  await sessionMetaStore.set('ada', id, { spawn: { kind: 'sub', parent_agent: 'gus' } } as never);
  return id;
};

const ts = '2026-12-20T00:00:00.000Z';
const project = { slug: 'cinema', name: 'Cinema', entity: 'home', tags: [], created: ts, updated: ts, archived: false, paths: [], cardPrefix: 'HC' };
await writeProject(project as never);
const card = (n: number, column: string, extra = {}) => writeCard('cinema', { id: `HC-${n}`, title: 't', column, order: n, created: ts, updated: ts, createdBy: 'human', archived: false, round: 1, description: '', ...extra } as never);
const started = (n: number, session: string) => appendCardEvent('cinema', `HC-${n}`, { ts, by: 'human', round: 1, type: 'started', agent: 'ada', session, execution: {}, instructions: {}, freshSession: true } as never);

test('where a session comes from', async () => {
  await card(1, 'done');
  await createSession('ada', 'trip');
  const made = await createSession('ada', 'card-hc-1');
  await started(1, made);
  // The same name with another agent, who never worked the card.
  await createSession('gus', 'card-hc-1');
  await createSession('ada', 'card-hc-99');
  await createSession('ada', 'card-game');
  const peer = await createSession('ada', 'a2a-x');
  await sessionMetaStore.set('ada', peer, { a2aPeer: { peer: 'x' } } as never);
  await sub('sub-1');
  assert.equal((await all()).find((r) => r.agent === 'gus' && !r.isMain)!.kind, 'own');
  assert.deepEqual(await rows(), {
    trip: ['own', null],
    'card-hc-1': ['card', null],
    // No such card: somebody's own name.
    'card-hc-99': ['own', null],
    'card-game': ['own', null],
    'a2a-x': ['a2a', null],
    'sub-1': ['subagent', null],
  });
  assert.equal((await all()).find((s) => s.slug === 'sub-1')!.startedBy, 'gus');
  assert.equal((await all()).find((s) => s.agent === 'ada' && s.slug === 'card-hc-1')!.card, 'HC-1');
});

test('a card session is needed until its card is done or put away', async () => {
  for (const column of ['ready', 'in_progress', 'review']) {
    await card(1, column);
    assert.deepEqual((await rows())['card-hc-1'], ['card', 'card'], column);
  }
  await card(1, 'review', { archived: true });
  assert.deepEqual((await rows())['card-hc-1'], ['card', null]);
  await card(1, 'review');
  await writeProject({ ...project, archived: true } as never);
  assert.deepEqual((await rows())['card-hc-1'], ['card', null]);
  await writeProject(project as never);
});

test('a sub-agent that works, asks or waits for work is in use', async () => {
  const id = await sub('busy');
  const use = async () => (await rows()).busy![1];
  const release = await acquireSessionLock('ada', id, { priority: 'user' });
  assert.equal(await use(), 'turn');
  release();
  assert.equal(await use(), null);

  const meta = await sessionMetaStore.get('ada', id);
  await sessionMetaStore.set('ada', id, { ...meta, [OPEN_QUESTION_KEY]: { id: 'q', question: 'Which?', options: [] } } as never);
  assert.equal(await use(), 'question');
  await sessionMetaStore.set('ada', id, meta);

  const work = openWork({ target: { agent: 'gus', session: 'main' }, origin: { kind: 'agent' }, requester: { agent: 'ada', session: id }, text: 'x' } as never);
  assert.equal(await use(), 'work');
  finishWork(work.id, { ok: true, text: 'done' } as never);
  markFetched(work.id);
  assert.equal(await use(), null);

  recordTmuxOrigin({ name: 'w', agent: 'ada', session: id });
  for (const [state, expected] of [['running', 'work'], ['blocked', 'work'], ['ready', null]] as const) {
    writeAttentionMirror({ w: { needs_attention: false, last_event_at: null, last_wake_at: null, wakes_today: 0, state } });
    assert.equal(await use(), expected, state);
  }
  await archiveSession('ada', id);
  assert.deepEqual((await rows(true)).busy, ['subagent', null]);
  await unarchiveSession('ada', id);
});

test('the copy a reset puts away lies with the archived ones', async () => {
  await appendEvent('ada', 'main', { kind: 'user_message', ts: 1, text: 'hello' } as never);
  await resetSession('ada', 'main');
  assert.equal((await rows())['main-archive'], undefined);
  assert.deepEqual((await rows(true))['main-archive'], ['reset', null]);
  const id = await sub('sub-again');
  await appendEvent('ada', id, { kind: 'user_message', ts: 1, text: 'hello' } as never);
  await resetSession('ada', id);
  assert.deepEqual((await rows(true))['sub-again-archive'], ['reset', null]);
});
