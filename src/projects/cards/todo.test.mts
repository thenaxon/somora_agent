// Cards as todos: the owner, checklist, tags, due date and star on create
// and edit; who holds a card (holderOf, holderNow); the relay along the checklist
// (a hand-in with items for someone else open goes back to Ready for the
// next holder); a card the person holds never starts; ticking items and
// who may; the person's last tick sends a card to Review; the person
// takes a card they hold into In progress (no run) and an agent holder
// sends it back to Ready; the spec hash; the agents' tools for it; an old
// card unchanged.
// Run: npm test src/projects/cards/todo.test.mts (SOMORA_HOME is a throwaway dir)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { TurnOrigin } from '../../types/turn-origin.ts';

// A home of this file's own: card queues span every project in it.
process.env.SOMORA_HOME = mkdtempSync(join(tmpdir(), 'somora-cards-'));
const { ConfigSchema } = await import('../../config/types.ts');
const { setConfig } = await import('../../server/server-state.ts');
const { registerCardRoutes } = await import('../../server/routes/cards.ts');
const { sessionMetaStore } = await import('../../storage/sessions.ts');
const { writeProject, readProject } = await import('../store.ts');
const { cardTick, configureCardAuto, deriveState, reconcileCardsAfterRestart, runScheduler } = await import('./auto.ts');
const { configureCardRuntime, effectiveSpec, holderNow, holderOf, specHash } = await import('./service.ts');
const { readCard } = await import('./store.ts');
type Card = import('./types.ts').Card;
type ProjectFrontmatter = import('../types.ts').ProjectFrontmatter;

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
for (const [name, kind] of [['td-ada', 'chat'], ['td-bo', 'chat'], ['td-builder', 'builder']] as const) {
  await mkdir(join(home!, 'agents', name), { recursive: true });
  await writeFile(join(home!, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  await writeFile(join(home!, 'agents', name, 'agent.yaml'), `model: astra\nkind: ${kind}\n`);
}
const config = ConfigSchema.parse({
  providers: { codex: { engine: 'codex-cli', models: [{ id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400 }, { id: 'gpt-6.3-nova', alias: 'nova', contextWindow: 258400 }] } },
  projects: { enabled: true, entities: [{ slug: 'privat', label: 'Privat' }] },
});
setConfig(config);

const ts = '2026-12-14T00:00:00.000Z';
await mkdir(join(home!, 'work', 'todos'), { recursive: true });
await writeProject({ slug: 'todos', name: 'Todos', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], workdir: join(home!, 'work', 'todos'), cardDefaults: { agent: 'td-ada' } });
await writeProject({ slug: 'plain', name: 'Plain', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [] });

const app = new Hono();
registerCardRoutes(app, { tick: false });
const turns: Array<{ agent: string; session: string; text: string; origin: TurnOrigin }> = [];
const wakes: Array<{ agent: string; session: string; text: string }> = [];
const notices = new Map<string, { level: string; title: string; text: string; url: string }>();
const raise = (key: string, n: { level: string; title: string; text: string; url: string }) => void notices.set(key, n);
const resolve = (key: string) => void notices.delete(key);
configureCardRuntime({
  dispatchCardTurn: async (a) => void turns.push(a),
  dispatchWake: async (a) => void wakes.push(a),
  changed: () => {},
  sessionBusy: () => false,
  raiseNotice: raise,
  resolveNotice: resolve,
  collectUsed: async () => null,
});
configureCardAuto({ config: () => config, changed: () => {}, raiseNotice: raise, resolveNotice: resolve, settleDelayMs: 0 });

async function req(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const T = '/projects/todos/cards';
const get = async (id: string) => (await req('GET', `${T}/${id}`)).json;
const create = async (body: Record<string, unknown>) => {
  const r = await req('POST', T, body);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.card as Record<string, any>;
};
const finish = async (id: string) => {
  const c = (await get(id)).card;
  if (c.column === 'in_progress') await req('POST', `${T}/${id}/submit`, { by: { agent: c.run.agent, session: c.run.session }, summary: 'cleanup' });
  await req('POST', `${T}/${id}/move`, { column: 'done' });
};

// ── holderOf ───────────────────────────────────────────────────────
{
  const project = (await readProject('todos'))!;
  const bare: Card = { id: 'TD-90', title: 't', column: 'ideas', order: 0, created: ts, updated: ts, createdBy: 'human', archived: false, round: 0, description: '' };
  const done = { at: ts, by: 'human' };
  assert.deepEqual(holderOf(project, bare), { agent: 'td-ada' }, 'no checklist: the owner (project default agent)');
  assert.deepEqual(holderOf(project, { ...bare, execution: { agent: 'td-bo' } }), { agent: 'td-bo' }, "the card's own agent");
  assert.deepEqual(holderOf(project, { ...bare, owner: { person: true } }), { person: true });
  const mixed: Card = {
    ...bare,
    checklist: [
      { id: 'c1', text: 'a', assignee: { agent: 'td-bo' }, done },
      { id: 'c2', text: 'b', assignee: { person: true } },
      { id: 'c3', text: 'c', assignee: { agent: 'td-bo' } },
    ],
  };
  assert.deepEqual(holderOf(project, mixed), { person: true }, 'mixed assignees: the first open item');
  assert.deepEqual(holderOf(project, { ...bare, owner: { person: true }, checklist: [{ id: 'c1', text: 'a' }, { id: 'c2', text: 'b', assignee: { agent: 'td-bo' } }] }), { person: true }, 'an item without assignee is the owner\'s');
  assert.deepEqual(holderOf(project, { ...bare, checklist: [{ id: 'c1', text: 'a' }] }), { agent: 'td-ada' });
  assert.deepEqual(holderOf(project, { ...mixed, checklist: mixed.checklist!.map((i) => ({ ...i, done })) }), { agent: 'td-ada' }, 'all done: the owner');
  const noAgent = (await readProject('plain'))!;
  assert.equal(holderOf(noAgent, bare), null, 'no agent anywhere, not the person\'s');
  assert.deepEqual(holderOf(noAgent, { ...bare, checklist: [{ id: 'c1', text: 'a', assignee: { agent: 'td-bo' } }] }), { agent: 'td-bo' });
}

// ── create: validation of the todo fields ──────────────────────────
{
  const c = await create({
    title: 'Tax documents',
    owner: { person: true },
    checklist: [{ text: ' Collect receipts ' }, { text: 'Draft the letter', assignee: { agent: 'td-bo' } }, { id: 'send', text: 'Send it', assignee: null }],
    tags: [' tax ', 'tax', 'home', ''],
    due: { at: '2026-12-20', warn: { before: '1d' } },
    starred: true,
  });
  assert.deepEqual(c.owner, { person: true });
  assert.deepEqual(c.checklist, [
    { id: 'c1', text: 'Collect receipts' },
    { id: 'c2', text: 'Draft the letter', assignee: { agent: 'td-bo' } },
    { id: 'send', text: 'Send it' },
  ]);
  assert.deepEqual(c.tags, ['tax', 'home']);
  assert.deepEqual(c.due, { at: '2026-12-20', warn: { before: '1d' } });
  assert.equal(c.starred, true);
  assert.deepEqual(c.holder, { person: true });
  const onDisk = await readFile(join(home!, 'projects', 'cards', 'todos', `${c.id}.md`), 'utf8');
  assert.match(onDisk, /owner:\n\s+person: true/);
  // An agent owner is the card's agent: kept in execution.agent only.
  const a = await create({ title: 'Agent owned', owner: { agent: 'td-bo' }, starred: false });
  assert.deepEqual(a.execution, { agent: 'td-bo' });
  assert.equal(a.owner, undefined);
  assert.equal(a.starred, undefined, 'false is not stored');
  const bad: Array<[Record<string, unknown>, RegExp | null]> = [
    [{ owner: { agent: 'td-bo' }, execution: { agent: 'td-ada' } }, /disagree/],
    [{ owner: { person: true }, execution: { agent: 'td-ada' } }, /names no agent/],
    [{ owner: { agent: 'ghost' } }, /owner: agent 'ghost' does not exist/],
    [{ owner: { person: false } }, null],
    [{ owner: 'person' }, null],
    [{ checklist: [{ text: '  ' }] }, /checklist item 1: text is required/],
    [{ checklist: [{ text: 'x', assignee: { agent: 'ghost' } }] }, /checklist item 1: agent 'ghost' does not exist/],
    [{ checklist: [{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }] }, /used twice/],
    [{ checklist: [{ id: 'A 1', text: 'x' }] }, /not an item id/],
    [{ checklist: [{ text: 'x', done: true }] }, null],
    [{ tags: ['a,b'] }, /no commas/],
    [{ due: { at: '2026-02-30' } }, /not a date/],
    [{ due: { at: '2026-12-20T25:00' } }, /not a date/],
    [{ due: { at: 'tomorrow' } }, /not a date/],
    [{ due: { at: '2026-12-20', warn: { before: '1x' } } }, /not a lead time/],
    [{ due: { at: '2026-12-20', warn: { before: '0d' } } }, /not a lead time/],
    [{ starred: 'yes' }, null],
  ];
  for (const [extra, msg] of bad) {
    const r = await req('POST', T, { title: 'Bad', ...extra });
    assert.equal(r.status, 400, `${JSON.stringify(extra)} → ${r.status} ${JSON.stringify(r.json)}`);
    if (msg) assert.match(r.json.error, msg);
  }
  assert.deepEqual((await create({ title: 'Timed', due: { at: '2026-12-20T14:00' } })).due, { at: '2026-12-20T14:00' });
  // An agent's todo for the person still lands in Ideas.
  const fromAgent = await create({ title: 'For you', owner: { person: true }, column: 'ready', by: { agent: 'td-bo', session: 's1' } });
  assert.equal(fromAgent.column, 'ideas');
  for (const id of [c.id, a.id, fromAgent.id]) await req('POST', `${T}/${id}/archive`);
}

// ── edit: validation, ticks kept by item id, clearing ──────────────
{
  const c = await create({ title: 'Editable', checklist: [{ text: 'one' }, { text: 'two' }], tags: ['x'], due: { at: '2026-12-24' }, starred: true });
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true })).status, 200);
  const e = await req('PATCH', `${T}/${c.id}`, { checklist: [{ id: 'c2', text: 'two' }, { id: 'c1', text: 'one, reworded' }, { text: 'three', assignee: { person: true } }] });
  assert.equal(e.status, 200, JSON.stringify(e.json));
  assert.deepEqual(
    e.json.card.checklist.map((i: any) => [i.id, i.text, Boolean(i.done)]),
    [['c2', 'two', false], ['c1', 'one, reworded', true], ['c3', 'three', false]],
    'reordered; the tick stays with its item; a new item gets the next id',
  );
  assert.equal((await req('PATCH', `${T}/${c.id}`, { due: { at: '2026-13-01' } })).status, 400);
  assert.equal((await req('PATCH', `${T}/${c.id}`, { owner: { agent: 'ghost' } })).status, 400);
  assert.equal((await req('PATCH', `${T}/${c.id}`, { checklist: [{ id: 'c1', text: '' }] })).status, 400);
  assert.equal((await req('PATCH', `${T}/${c.id}`, { owner: { person: true }, execution: { agent: 'td-bo' } })).status, 400);
  const cleared = await req('PATCH', `${T}/${c.id}`, { tags: null, due: null, starred: false, checklist: [] });
  assert.equal(cleared.status, 200);
  for (const k of ['tags', 'due', 'starred', 'checklist']) assert.equal(cleared.json.card[k], undefined, k);
  const owned = await req('PATCH', `${T}/${c.id}`, { owner: { person: true } });
  assert.deepEqual(owned.json.card.owner, { person: true });
  const back = await req('PATCH', `${T}/${c.id}`, { owner: { agent: 'td-bo' } });
  assert.equal(back.json.card.owner, undefined);
  assert.deepEqual(back.json.card.execution, { agent: 'td-bo' });
  const fields = (await get(c.id)).history.filter((ev: any) => ev.type === 'edited').map((ev: any) => ev.fields);
  assert.deepEqual(fields, [['checklist'], ['checklist', 'tags', 'due', 'starred'], ['owner'], ['owner', 'execution']]);
  await req('POST', `${T}/${c.id}/archive`);
}

// ── a card the person holds: allowed in Ready, never started, yours ─
{
  const c = await create({ title: 'Call the plumber', owner: { person: true }, column: 'ready' });
  assert.deepEqual(c.state, { kind: 'yours' });
  // No agent anywhere, still fine in Ready: the person holds it.
  const p = await req('POST', '/projects/plain/cards', { title: 'Mine', owner: { person: true }, column: 'ready' });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  assert.deepEqual(p.json.card.state, { kind: 'yours' });
  assert.equal((await req('POST', '/projects/plain/cards', { title: 'Nobody', column: 'ready', owner: null })).status, 400, 'without the person, Ready still needs an agent');
  assert.deepEqual(await runScheduler(), []);
  assert.equal((await get(c.id)).card.column, 'ready');
  const s = await req('POST', `${T}/${c.id}/start`, { by: { agent: 'td-ada', session: 'chat-1' } });
  assert.equal(s.status, 409);
  assert.match(s.json.error, /held by the person/);
  assert.equal(turns.length, 0);
  // Moved to Ready from Ideas too.
  const i = await create({ title: 'Later', owner: { person: true } });
  assert.equal((await req('POST', `${T}/${i.id}/move`, { column: 'ready' })).status, 200);
  assert.deepEqual(deriveState({ card: { ...c, column: 'ready' } as Card, history: [], yours: true }), { kind: 'yours' });
  for (const id of [c.id, i.id]) await finish(id);
  await req('POST', `/projects/plain/cards/${p.json.card.id}/move`, { column: 'done' });
}

// ── relay: the agent's items, then the person's ────────────────────
{
  const c = await create({ title: 'Prepare and sign', column: 'ready', checklist: [{ text: 'Prepare the form' }, { text: 'Sign it', assignee: { person: true } }] });
  assert.deepEqual(await runScheduler(), [c.id]);
  const run = (await get(c.id)).card.run;
  assert.equal(run.agent, 'td-ada');
  assert.equal(run.relay, undefined, "the card's own agent: no relay round");
  const brief = turns.at(-1)!.text;
  assert.match(brief, /Checklist \(the card is passed along it/);
  assert.match(brief, /- \[ \] c1: Prepare the form — YOU/);
  assert.match(brief, /- \[ \] c2: Sign it — the person/);
  assert.match(brief, /card_check[\s\S]*card_submit[\s\S]*passed on/);
  const by = { agent: 'td-ada', session: run.session };
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by })).status, 200);
  const sub = await req('POST', `${T}/${c.id}/submit`, { by, summary: 'Form prepared' });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.equal(sub.json.card.column, 'ready', 'passed on, not to Review');
  assert.deepEqual(sub.json.card.holder, { person: true });
  assert.deepEqual(sub.json.card.state, { kind: 'yours' });
  const h = (await get(c.id)).history;
  assert.deepEqual(h.slice(-2).map((ev: any) => ev.type), ['submitted', 'handed_over']);
  assert.deepEqual({ from: h.at(-1).from, to: h.at(-1).to }, { from: 'td-ada', to: 'human' });
  const n = notices.get(`card:yours:todos/${c.id}`);
  assert.ok(n, 'a notice for the person');
  assert.equal(n.title, `${c.id} is yours now`);
  assert.match(n.text, /Open for you: Sign it/);
  assert.ok(!notices.has(`card:review:todos/${c.id}`), 'no review notice');
  assert.deepEqual(await runScheduler(), [], 'the person holds it: nothing starts');
  // The person ticks the last item: the card goes to Review, as their move, also with an agent owner.
  const last = await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true });
  assert.equal(last.status, 200);
  assert.equal(last.json.card.column, 'review');
  assert.ok(!notices.has(`card:yours:todos/${c.id}`), 'their part is done: the notice is gone');
  assert.ok(!notices.has(`card:review:todos/${c.id}`), 'their own move: no review notice');
  const moved = (await get(c.id)).history.slice(-2);
  assert.deepEqual(moved.map((ev: any) => [ev.type, ev.by]), [['checked', 'human'], ['moved', 'human']]);
  assert.deepEqual({ from: moved[1].from, to: moved[1].to }, { from: 'ready', to: 'review' });
  assert.deepEqual(await runScheduler(), []);
  // In Review the person's ticks move nothing; the last one ticked there makes it theirs until it moves on.
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: false })).json.card.column, 'review', 'unticking never moves a card');
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true })).json.card.column, 'review', 'not from Review');
  const ticked = await get(c.id);
  assert.deepEqual(ticked.card.holder, { person: true }, 'the view says the person');
  assert.deepEqual(holderNow((await readProject('todos'))!, (await readCard('todos', c.id))!, ticked.history), { person: true });
  assert.deepEqual(holderOf((await readProject('todos'))!, (await readCard('todos', c.id))!), { agent: 'td-ada' }, 'without the history: the owner');
  const board = (await req('GET', T)).json.cards.find((x: any) => x.id === c.id);
  assert.deepEqual(board.holder, { person: true }, 'the board says it too');
  await req('POST', `${T}/${c.id}/move`, { column: 'done' });
  assert.deepEqual((await get(c.id)).card.holder, { agent: 'td-ada' }, 'moved on: the owner again');
  // Not from Done either.
  await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: false });
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true })).json.card.column, 'done', 'not from Done');
}

// ── the person ticks the last item: Review — not while an agent round runs ─
{
  // From Ideas, the person's own card.
  const idea = await create({ title: 'Buy stamps', owner: { person: true }, checklist: [{ text: 'Go to the post office' }] });
  const r = await req('POST', `${T}/${idea.id}/check`, { item: 'c1', done: true });
  assert.equal(r.json.card.column, 'review');
  assert.deepEqual((await get(idea.id)).history.at(-1).from, 'ideas');
  await req('POST', `${T}/${idea.id}/move`, { column: 'done' });
  // A tick that leaves items open moves nothing.
  const two = await create({ title: 'Two steps', owner: { person: true }, column: 'ready', checklist: [{ text: 'one' }, { text: 'two' }] });
  assert.equal((await req('POST', `${T}/${two.id}/check`, { item: 'c1', done: true })).json.card.column, 'ready');
  assert.equal((await req('POST', `${T}/${two.id}/check`, { item: 'c1', done: false })).json.card.column, 'ready', 'untick: nothing');
  await finish(two.id);
  // An agent round runs: the person's last tick, or the agent's with a note, changes nothing; the hand-in decides.
  const live = await create({ title: 'Agent at work', column: 'ready', checklist: [{ text: 'Code' }, { text: 'Approve', assignee: { person: true } }] });
  assert.deepEqual(await runScheduler(), [live.id]);
  const run = (await get(live.id)).card.run;
  const ada = { agent: 'td-ada', session: run.session };
  await req('POST', `${T}/${live.id}/check`, { item: 'c1', done: true, by: ada });
  assert.equal((await req('POST', `${T}/${live.id}/check`, { item: 'c2', done: true })).json.card.column, 'in_progress', 'the person: not while the round runs');
  await req('POST', `${T}/${live.id}/check`, { item: 'c2', done: false });
  const noted = await req('POST', `${T}/${live.id}/check`, { item: 'c2', done: true, note: 'The person said yes.', by: ada });
  assert.equal(noted.json.card.column, 'in_progress', 'the agent ticking the person\'s item: nothing');
  const sub = await req('POST', `${T}/${live.id}/submit`, { by: ada, summary: 'done' });
  assert.equal(sub.json.card.column, 'review', 'the hand-in decides');
  await req('POST', `${T}/${live.id}/move`, { column: 'done' });
}

// ── relay: from one agent to another, which starts by itself ───────
{
  const c = await create({
    title: 'Code then docs',
    column: 'ready',
    execution: { agent: 'td-ada', model: 'nova' },
    checklist: [{ text: 'Write the code' }, { text: 'Write the docs', assignee: { agent: 'td-bo' } }],
  });
  assert.deepEqual(await runScheduler(), [c.id]);
  const r1 = (await get(c.id)).card.run;
  assert.equal((await sessionMetaStore.get('td-ada', r1.session)).modelOverride, 'nova', "the card's agent runs with the card's model");
  const ada = { agent: 'td-ada', session: r1.session };
  // Not its item: refused.
  const notMine = await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true, by: ada });
  assert.equal(notMine.status, 403);
  assert.match(notMine.json.error, /belongs to td-bo/);
  await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: ada });
  const sub = await req('POST', `${T}/${c.id}/submit`, { by: ada, summary: 'Code written' });
  assert.equal(sub.json.card.column, 'ready');
  assert.deepEqual(sub.json.card.holder, { agent: 'td-bo' });
  assert.ok(!notices.has(`card:yours:todos/${c.id}`), 'not the person\'s');
  assert.deepEqual(await runScheduler(), [c.id], 'the next holder starts from Ready');
  const card = (await get(c.id)).card;
  assert.equal(card.run.agent, 'td-bo');
  assert.equal(card.run.relay, true);
  assert.equal(card.round, 2);
  assert.equal((await sessionMetaStore.get('td-bo', card.run.session)).modelOverride, undefined, 'another holder runs with its own model');
  assert.match(turns.at(-1)!.text, /- \[x\] c1: Write the code — td-ada\n- \[ \] c2: Write the docs — YOU/);
  assert.equal(card.changedSinceStart, false);
  const bo = { agent: 'td-bo', session: card.run.session };
  // td-ada's round is over: it cannot tick any more.
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: false, by: ada })).status, 403);
  await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true, by: bo });
  // Nothing open any more: Review, as always.
  const done = await req('POST', `${T}/${c.id}/submit`, { by: bo, summary: 'Docs written' });
  assert.equal(done.json.card.column, 'review');
  assert.ok(notices.has(`card:review:todos/${c.id}`));
  await req('POST', `${T}/${c.id}/move`, { column: 'done' });
}

// ── start: the holder, not execution.agent, when they differ ───────
{
  const c = await create({ title: 'Docs first', execution: { agent: 'td-ada', model: 'nova' }, checklist: [{ text: 'Docs', assignee: { agent: 'td-bo' } }, { text: 'Code' }] });
  const s = await req('POST', `${T}/${c.id}/start`, { by: { agent: 'td-ada', session: 'chat-2' } });
  assert.equal(s.status, 202, JSON.stringify(s.json));
  assert.equal(s.json.agent, 'td-bo');
  const started = (await get(c.id)).history.find((ev: any) => ev.type === 'started');
  assert.equal(started.agent, 'td-bo');
  assert.deepEqual(started.execution, { agent: 'td-bo' }, "the card's model stays with the card's agent");
  // An agent's own items with an open item of nobody else: Review.
  await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: { agent: 'td-bo', session: s.json.session } });
  const sub = await req('POST', `${T}/${c.id}/submit`, { by: { agent: 'td-bo', session: s.json.session }, summary: 'docs' });
  assert.equal(sub.json.card.column, 'ready', 'c2 is the owner\'s (td-ada): passed on');
  assert.deepEqual(sub.json.card.holder, { agent: 'td-ada' });
  assert.ok(wakes.some((w) => w.agent === 'td-ada' && w.session === 'chat-2' && /passed on to td-ada/.test(w.text)), 'the chat that started it hears where it went');
  assert.deepEqual(await runScheduler(), [c.id]);
  const back = (await get(c.id)).card;
  assert.equal(back.run.agent, 'td-ada');
  assert.equal(back.run.relay, undefined);
  assert.equal((await sessionMetaStore.get('td-ada', back.run.session)).modelOverride, 'nova');
  await finish(c.id);
}

// ── relay rounds work self: the card's execution is its agent's ────
for (const execution of [
  { agent: 'td-ada', model: 'nova', mode: 'tmux', tool: 'opencode', toolModel: 'some-model' },
  { agent: 'td-ada', model: 'nova', mode: 'builder', builder: 'td-builder' },
] as const) {
  const c = await create({
    title: `Relay from ${execution.mode}`,
    column: 'ready',
    execution,
    instructions: 'Keep the changelog current.',
    doneWhen: 'All items ticked.',
    checklist: [{ text: 'Review it', assignee: { agent: 'td-bo' } }, { text: 'Build it' }],
  });
  assert.deepEqual(await runScheduler(), [c.id]);
  const card = (await get(c.id)).card;
  assert.equal(card.run.agent, 'td-bo');
  assert.equal(card.run.relay, true);
  const started = (await get(c.id)).history.find((ev: any) => ev.type === 'started');
  assert.deepEqual(started.execution, { agent: 'td-bo' }, `${execution.mode}: no model, mode, tool or builder of the card`);
  assert.equal((await sessionMetaStore.get('td-bo', card.run.session)).modelOverride, undefined, 'its own model');
  const brief = turns.at(-1)!.text;
  assert.match(brief, /Execution:\n- Self: you do the work yourself/);
  assert.doesNotMatch(brief, /Via tmux|Builder:|opencode|td-builder|runs on the model nova/);
  assert.match(brief, /For this card:\n {2}Keep the changelog current\./, 'the working instructions stay');
  assert.match(brief, /Done when:\n {2}All items ticked\./);
  assert.equal(card.changedSinceStart, false);
  const bo = { agent: 'td-bo', session: card.run.session };
  await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: bo });
  assert.equal((await req('POST', `${T}/${c.id}/submit`, { by: bo, summary: 'reviewed' })).json.card.column, 'ready');
  // The card's own agent holds it again: the full execution.
  assert.deepEqual(await runScheduler(), [c.id]);
  const back = (await get(c.id)).card;
  assert.equal(back.run.agent, 'td-ada');
  assert.equal(back.run.relay, undefined);
  const again = (await get(c.id)).history.filter((ev: any) => ev.type === 'started').at(-1);
  assert.deepEqual(again.execution, execution);
  assert.equal((await sessionMetaStore.get('td-ada', back.run.session)).modelOverride, 'nova');
  assert.match(turns.at(-1)!.text, execution.mode === 'tmux' ? /Via tmux: .*coding agent opencode with the model some-model/ : /Builder: hand the order to the builder agent td-builder/);
  assert.match(turns.at(-1)!.text, /runs on the model nova/);
  await finish(c.id);
}

// ── ticking: who may ───────────────────────────────────────────────
{
  const c = await create({ title: 'Ticks', checklist: [{ text: 'mine' }, { text: 'the person\'s', assignee: { person: true } }, { text: 'bo\'s', assignee: { agent: 'td-bo' } }] });
  // Not running: agents may not tick at all; the person may tick anything.
  const early = await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: { agent: 'td-ada' } });
  assert.equal(early.status, 409);
  assert.match(early.json.error, /not in progress/);
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c3', done: true })).status, 200);
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c3', done: false })).status, 200);
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'nope', done: true })).status, 404);
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c1' })).status, 400, 'done is required');
  const s = await req('POST', `${T}/${c.id}/start`, {});
  const ada = { agent: 'td-ada', session: s.json.session };
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: { agent: 'td-bo' } })).status, 403, 'another agent');
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: { agent: 'td-ada', session: 'elsewhere' } })).status, 403, 'another session');
  const own = await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: ada });
  assert.equal(own.status, 200);
  assert.equal(own.json.card.checklist[0].done.by, 'td-ada');
  const noNote = await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true, by: ada });
  assert.equal(noNote.status, 403);
  assert.match(noNote.json.error, /only with a note/);
  const withNote = await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true, note: 'The person told me it is done.', by: ada });
  assert.equal(withNote.status, 200);
  assert.deepEqual({ ...withNote.json.card.checklist[1].done, at: undefined }, { at: undefined, by: 'td-ada', note: 'The person told me it is done.' });
  const ev = (await get(c.id)).history.at(-1);
  assert.deepEqual({ type: ev.type, item: ev.item, done: ev.done, note: ev.note, by: ev.by }, { type: 'checked', item: 'c2', done: true, note: 'The person told me it is done.', by: 'td-ada' });
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c3', done: true, by: ada })).status, 403, "another agent's item");

  // ── ticking is no change to the spec; editing the checklist is ────
  assert.equal((await get(c.id)).card.changedSinceStart, false, 'ticked items: not changed since start');
  await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: false });
  assert.equal((await get(c.id)).card.changedSinceStart, false);
  await req('PATCH', `${T}/${c.id}`, { tags: ['x'], starred: true, due: { at: '2026-12-31' } });
  assert.equal((await get(c.id)).card.changedSinceStart, false, 'tags, star and due are not the specification');
  const items = (await get(c.id)).card.checklist.map((i: any) => ({ id: i.id, text: i.text, ...(i.assignee ? { assignee: i.assignee } : {}) }));
  await req('PATCH', `${T}/${c.id}`, { checklist: items.map((i: any) => (i.id === 'c1' ? { ...i, text: 'mine, reworded' } : i)) });
  assert.equal((await get(c.id)).card.changedSinceStart, true, 'a checklist text changed');
  await finish(c.id);
}

// ── the person takes a card they hold into In progress ─────────────
{
  // An agent's card: the rule and its error stay.
  const agents = await create({ title: 'Agent work', column: 'ready' });
  const refused = await req('POST', `${T}/${agents.id}/move`, { column: 'in_progress' });
  assert.equal(refused.status, 409);
  assert.match(refused.json.error, /^In progress means started: ask the card's agent to start/);
  await finish(agents.id);
  // A card handed over to the person after an agent's round (it has a run from then).
  const c = await create({ title: 'Sign and post', column: 'ready', checklist: [{ text: 'Print' }, { text: 'Sign', assignee: { person: true } }, { text: 'Post', assignee: { person: true } }] });
  assert.deepEqual(await runScheduler(), [c.id]);
  const r1 = (await get(c.id)).card.run;
  const ada = { agent: 'td-ada', session: r1.session };
  await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true, by: ada });
  assert.equal((await req('POST', `${T}/${c.id}/submit`, { by: ada, summary: 'printed' })).json.card.column, 'ready');
  const taken = await req('POST', `${T}/${c.id}/move`, { column: 'in_progress' });
  assert.equal(taken.status, 200, JSON.stringify(taken.json));
  assert.equal(taken.json.card.column, 'in_progress');
  assert.equal(taken.json.card.run, undefined, 'no run: no agent round');
  assert.deepEqual(taken.json.card.state, { kind: 'yours' });
  assert.deepEqual(taken.json.card.holder, { person: true });
  assert.equal(taken.json.card.running, false);
  assert.ok(!notices.has(`card:yours:todos/${c.id}`), 'a move: the notice is dealt with');
  const ev = (await get(c.id)).history.at(-1);
  assert.deepEqual({ type: ev.type, by: ev.by, from: ev.from, to: ev.to }, { type: 'moved', by: 'human', from: 'ready', to: 'in_progress' });
  // Nothing takes it for an agent round: the scheduler, a tick, a restart.
  const turnsBefore = turns.length;
  const wakesBefore = wakes.length;
  const eventsBefore = (await get(c.id)).history.length;
  assert.deepEqual(await runScheduler(), []);
  await cardTick();
  const handled = await reconcileCardsAfterRestart([{ agent: 'td-ada', session: r1.session }]);
  assert.equal(handled.size, 0, 'the restart resumes nothing');
  assert.equal(turns.length, turnsBefore, 'no order sent');
  assert.equal(wakes.length, wakesBefore, 'nobody woken');
  assert.equal((await get(c.id)).history.length, eventsBefore, 'no lost, resumed, reminded or stuck');
  assert.ok(![...notices.keys()].some((k) => k.endsWith(`/${c.id}`)), 'no notice');
  assert.deepEqual((await get(c.id)).card.state, { kind: 'yours' });
  assert.deepEqual(deriveState({ card: (await readCard('todos', c.id))!, history: [], yours: true }), { kind: 'yours' });
  // The agent has nothing to do on it: no tick, no hand-in.
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true, by: ada })).status, 409);
  assert.equal((await req('POST', `${T}/${c.id}/submit`, { by: ada, summary: 'mine?' })).status, 409);
  // The person ticks one of theirs: still theirs, still In progress.
  assert.equal((await req('POST', `${T}/${c.id}/check`, { item: 'c2', done: true })).json.card.column, 'in_progress');
  // Rule 3 applies too: the last one sends it to Review.
  const last = await req('POST', `${T}/${c.id}/check`, { item: 'c3', done: true });
  assert.equal(last.json.card.column, 'review');
  // Untick in Review moves nothing; back to Ready, the person takes it again.
  await req('POST', `${T}/${c.id}/check`, { item: 'c3', done: false });
  assert.equal((await get(c.id)).card.column, 'review');
  assert.equal((await req('POST', `${T}/${c.id}/move`, { column: 'ready' })).json.card.column, 'ready');
  assert.equal((await req('POST', `${T}/${c.id}/move`, { column: 'in_progress' })).status, 200);
  // The checklist is edited: an agent's item comes first — back to Ready, handed over, and it starts the normal way.
  const items = (await get(c.id)).card.checklist.map((i: any) => ({ id: i.id, text: i.text, ...(i.assignee ? { assignee: i.assignee } : {}) }));
  const edited = await req('PATCH', `${T}/${c.id}`, { checklist: [{ text: 'Check the address', assignee: { agent: 'td-bo' } }, ...items] });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.card.column, 'ready');
  assert.deepEqual(edited.json.card.holder, { agent: 'td-bo' });
  const h = (await get(c.id)).history;
  assert.deepEqual(h.slice(-2).map((e: any) => e.type), ['edited', 'handed_over']);
  assert.deepEqual({ from: h.at(-1).from, to: h.at(-1).to }, { from: 'human', to: 'td-bo' });
  assert.deepEqual(await runScheduler(), [c.id], 'the agent starts it from Ready');
  assert.equal((await get(c.id)).card.run.agent, 'td-bo');
  await finish(c.id);
}
{
  // The person ticks their item and an agent's item is next: back to Ready.
  const c = await create({ title: 'Measure then order', owner: { person: true }, column: 'ready', checklist: [{ text: 'Measure the window' }, { text: 'Order the blinds', assignee: { agent: 'td-bo' } }] });
  assert.equal((await req('POST', `${T}/${c.id}/move`, { column: 'in_progress' })).status, 200);
  const t = await req('POST', `${T}/${c.id}/check`, { item: 'c1', done: true });
  assert.equal(t.json.card.column, 'ready');
  assert.deepEqual(t.json.card.holder, { agent: 'td-bo' });
  const ev = (await get(c.id)).history.at(-1);
  assert.deepEqual({ type: ev.type, from: ev.from, to: ev.to }, { type: 'handed_over', from: 'human', to: 'td-bo' });
  assert.deepEqual(await runScheduler(), [c.id]);
  await finish(c.id);
  // The owner changes to an agent while the person is at work on it: back to Ready.
  const o = await create({ title: 'Mine for now', owner: { person: true }, column: 'ready' });
  assert.equal((await req('POST', `${T}/${o.id}/move`, { column: 'in_progress' })).status, 200);
  const back = await req('PATCH', `${T}/${o.id}`, { owner: { agent: 'td-ada' } });
  assert.equal(back.json.card.column, 'ready');
  assert.equal((await get(o.id)).history.at(-1).type, 'handed_over');
  await finish(o.id);
  // Other edits leave it where it is; the person moves it on as usual.
  const k = await create({ title: 'Keep going', owner: { person: true }, column: 'ideas' });
  assert.equal((await req('POST', `${T}/${k.id}/move`, { column: 'in_progress' })).status, 200, 'from Ideas too');
  assert.equal((await req('PATCH', `${T}/${k.id}`, { tags: ['home'] })).json.card.column, 'in_progress');
  assert.equal((await req('POST', `${T}/${k.id}/move`, { column: 'done' })).json.card.column, 'done');
}

// ── an old card (no new fields) behaves as before ──────────────────
{
  const c = await create({ title: 'Old style', description: 'Plain', column: 'ready' });
  for (const k of ['owner', 'checklist', 'tags', 'due', 'starred']) assert.equal(c[k], undefined, k);
  const raw = await readFile(join(home!, 'projects', 'cards', 'todos', `${c.id}.md`), 'utf8');
  assert.doesNotMatch(raw, /owner|checklist|tags|due|starred/);
  assert.deepEqual(c.holder, { agent: 'td-ada' });
  assert.equal(c.state, null);
  // The fingerprint is the one an older somora wrote.
  const project = (await readProject('todos'))!;
  const card = (await readCard('todos', c.id))!;
  const spec = effectiveSpec(project, card);
  const old = createHash('sha256').update(JSON.stringify({ t: card.title, d: card.description, s: spec })).digest('hex').slice(0, 16);
  assert.equal(specHash(card, spec), old);
  assert.deepEqual(await runScheduler(), [c.id]);
  const run = (await get(c.id)).card.run;
  assert.equal(run.specHash, old);
  assert.equal(run.relay, undefined);
  assert.doesNotMatch(turns.at(-1)!.text, /Checklist/);
  const sub = await req('POST', `${T}/${c.id}/submit`, { by: { agent: 'td-ada', session: run.session }, summary: 'ok' });
  assert.equal(sub.json.card.column, 'review');
  assert.ok(!(await get(c.id)).history.some((ev: any) => ev.type === 'handed_over'));
  await req('POST', `${T}/${c.id}/move`, { column: 'done' });
  // An agent change while it runs still counts as a change.
  const r = await create({ title: 'Agent edited', column: 'ready' });
  await runScheduler();
  await req('PATCH', `${T}/${r.id}`, { execution: { agent: 'td-bo' } });
  assert.equal((await get(r.id)).card.changedSinceStart, true);
  await finish(r.id);
}

// ── the agents' tools ──────────────────────────────────────────────
{
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => setTimeout(r, 50));
  process.env.SOMORA_HOST = '127.0.0.1';
  process.env.SOMORA_PORT = String((server.address() as AddressInfo).port);
  delete process.env.SOMORA_TLS;
  const { cardCheck, cardCreate, cardGet, cardList, cardStart, cardSubmit, cardTools } = await import('../../tools/cards/tools.ts');
  try {
    const ctx = { config, agent: 'td-bo', session: 'chat-9' } as never;
    const made = (await cardCreate.handler(
      {
        project: 'todos',
        title: 'Renew the passport',
        owner: 'person',
        checklist: [{ text: 'Book an appointment' }, { text: 'Fill in the form', assignee: 'td-ada' }],
        tags: ['admin'],
        due: { at: '2027-01-15', warn: { before: '3d' } },
      },
      ctx,
    )) as { id: string; column: string };
    assert.equal(made.column, 'ideas');
    const got = (await cardGet.handler({ card: made.id }, ctx)) as { card: Record<string, any> };
    assert.deepEqual(got.card.owner, { person: true });
    assert.deepEqual(got.card.checklist[1], { id: 'c2', text: 'Fill in the form', assignee: { agent: 'td-ada' } });
    assert.deepEqual(got.card.due, { at: '2027-01-15', warn: { before: '3d' } });
    const listed = (await cardList.handler({ project: 'todos', column: 'ideas' }, ctx)) as { cards: Array<Record<string, unknown>> };
    const row = listed.cards.find((x) => x.id === made.id)!;
    assert.deepEqual({ owner: row.owner, holder: row.holder, checklist: row.checklist, tags: row.tags, due: row.due }, { owner: 'person', holder: 'person', checklist: '0/2', tags: ['admin'], due: { at: '2027-01-15', warn: { before: '3d' } } });
    await assert.rejects(cardStart.handler({ card: made.id }, ctx), /held by the person/);
    // The person books the appointment; td-ada fills in the form via the tools.
    await req('POST', `${T}/${made.id}/check`, { item: 'c1', done: true });
    const started = (await cardStart.handler({ card: made.id }, ctx)) as { agent: string; session: string };
    assert.equal(started.agent, 'td-ada');
    const own = { config, agent: 'td-ada', session: started.session } as never;
    await assert.rejects(cardCheck.handler({ card: made.id, item: 'c1', done: false }, own), /only with a note/);
    const ticked = (await cardCheck.handler({ card: made.id.toLowerCase(), item: 'c2' }, own)) as { done: boolean; checklist: string; holder: string };
    assert.deepEqual({ done: ticked.done, checklist: ticked.checklist, holder: ticked.holder }, { done: true, checklist: '2/2', holder: 'person' });
    // Nothing open: Review.
    const sub = (await cardSubmit.handler({ card: made.id, summary: 'Form filled in' }, own)) as { column: string };
    assert.equal(sub.column, 'review');
    // With an item of the person open: passed on.
    const relay = (await cardCreate.handler({ project: 'todos', title: 'Relay', checklist: [{ text: 'mine' }, { text: 'yours', assignee: 'person' }] }, ctx)) as { id: string };
    const rs = (await cardStart.handler({ card: relay.id }, ctx)) as { session: string };
    const ada = { config, agent: 'td-ada', session: rs.session } as never;
    await cardCheck.handler({ card: relay.id, item: 'c1' }, ada);
    const passed = (await cardSubmit.handler({ card: relay.id, summary: 'my part' }, ada)) as { column: string; passedTo: string };
    assert.deepEqual({ column: passed.column, passedTo: passed.passedTo }, { column: 'ready', passedTo: 'person' });
    // The person ticks off the last item of an agent's card: Review. There
    // a last item ticked again is theirs; sent back, the wait is over.
    const off = await create({ title: 'Ticked off', column: 'ready', checklist: [{ text: 'Prepare' }, { text: 'Sign', assignee: { person: true } }] });
    for (const item of ['c1', 'c2']) assert.equal((await req('POST', `${T}/${off.id}/check`, { item, done: true })).status, 200);
    assert.equal((await get(off.id)).card.column, 'review');
    await req('POST', `${T}/${off.id}/check`, { item: 'c2', done: false });
    await req('POST', `${T}/${off.id}/check`, { item: 'c2', done: true });
    assert.deepEqual((await get(off.id)).card.holder, { person: true }, 'ticked off by the person in Review');
    assert.equal((await req('POST', `${T}/${off.id}/send-back`, { notes: 'One more pass' })).status, 200);
    assert.deepEqual((await get(off.id)).card.holder, { agent: 'td-ada' });
    const again = (await cardStart.handler({ card: off.id }, ctx)) as { agent: string; round: number; session: string };
    assert.deepEqual({ agent: again.agent, round: again.round }, { agent: 'td-ada', round: 1 });
    const owner = { config, agent: 'td-ada', session: again.session } as never;
    await cardSubmit.handler({ card: off.id, summary: 'done again' }, owner);
    await req('POST', `${T}/${off.id}/move`, { column: 'done' });
    // A card the person took into In progress: no start takes it (route, the person's Start, card_start).
    const busy = await create({ title: 'On it', owner: { person: true }, column: 'ready' });
    assert.equal((await req('POST', `${T}/${busy.id}/move`, { column: 'in_progress' })).status, 200);
    for (const body of [{ by: { agent: 'td-ada', session: 'chat-1' } }, {}]) {
      const r = await req('POST', `${T}/${busy.id}/start`, body);
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.match(r.json.error, /held by the person/);
    }
    await assert.rejects(cardStart.handler({ card: busy.id }, ctx), /held by the person/);
    await assert.rejects(cardSubmit.handler({ card: busy.id, summary: 'not mine' }, owner), /held by the person/);
    await req('POST', `${T}/${busy.id}/move`, { column: 'done' });

    assert.ok(cardTools().some((t) => t.name === 'card_check'));
    for (const id of [made.id, relay.id]) await req('POST', `${T}/${id}/move`, { column: 'done' });
  } finally {
    server.close();
  }
}

console.log('todo.test: ok');
process.exit(0);
