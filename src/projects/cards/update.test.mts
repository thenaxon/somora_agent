// The person's new card without an owner in a project without a default
// agent is theirs; with a default agent nothing changes. Agents change
// cards (card_update, PATCH with `by`): title, description, due, tags and
// the checklist's items — never what is ticked, never the person's
// fields (named in the refusal); not in Done or archived, not while
// another agent's round runs (the running agent and a person at work
// are fine); the history says who; the person hears of it on their card
// (one notice, resolved by their move, edit or tick); a new due date
// re-arms the reminders; a person item added later raises "New todo for
// you" once per card; an agent coming to hold a card the person is at
// work on sends it back to Ready.
// Run: npm test src/projects/cards/update.test.mts (SOMORA_HOME is a throwaway dir)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

process.env.SOMORA_HOME = mkdtempSync(join(tmpdir(), 'somora-cards-'));
const { ConfigSchema } = await import('../../config/types.ts');
const { setConfig } = await import('../../server/server-state.ts');
const { registerCardRoutes } = await import('../../server/routes/cards.ts');
const { writeProject } = await import('../store.ts');
const { cardTick, configureCardAuto, runScheduler } = await import('./auto.ts');
const { agentChangesSince, alreadyNotifiedNew, configureCardRuntime, defaultOwner } = await import('./service.ts');
const { readCardHistory } = await import('./store.ts');
type CardEvent = import('./types.ts').CardEvent;

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
for (const name of ['up-ada', 'up-bo', 'up-cy']) {
  await mkdir(join(home!, 'agents', name), { recursive: true });
  await writeFile(join(home!, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  await writeFile(join(home!, 'agents', name, 'agent.yaml'), 'model: astra\nkind: chat\n');
}
const config = ConfigSchema.parse({
  providers: { codex: { engine: 'codex-cli', models: [{ id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400 }] } },
  projects: { enabled: true, entities: [{ slug: 'privat', label: 'Privat' }] },
});
setConfig(config);

const ts = '2027-01-01T00:00:00.000Z';
await mkdir(join(home!, 'work', 'home'), { recursive: true });
await writeProject({ slug: 'home', name: 'Home', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], workdir: join(home!, 'work', 'home'), cardDefaults: { agent: 'up-ada' } });
await writeProject({ slug: 'loose', name: 'Loose', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [] });

const app = new Hono();
registerCardRoutes(app, { tick: false });
const notices = new Map<string, { level: string; title: string; text: string; url: string }>();
const raise = (key: string, n: { level: string; title: string; text: string; url: string }) => void notices.set(key, n);
const resolve = (key: string) => void notices.delete(key);
configureCardRuntime({
  dispatchCardTurn: async () => {},
  dispatchWake: async () => {},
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
const H = '/projects/home/cards';
const get = async (id: string) => (await req('GET', `${H}/${id}`)).json;
const create = async (body: Record<string, unknown>, path = H) => {
  const r = await req('POST', path, body);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.card as Record<string, any>;
};
const bo = { agent: 'up-bo', session: 'chat-1' };
/** An agent's edit (what card_update sends). */
const update = (id: string, body: Record<string, unknown>, by: { agent: string; session?: string } = bo) => req('PATCH', `${H}/${id}`, { ...body, by });
const changedKey = (id: string) => `card:changed:home/${id}`;
const newKey = (id: string) => `card:new:home/${id}`;
const lastEvent = async (id: string) => (await readCardHistory('home', id)).at(-1)!;
const lastEdit = async (id: string) => (await readCardHistory('home', id)).filter((e) => e.type === 'edited').at(-1)!;
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();

// ── A: the owner of the person's new card ──────────────────────────
{
  const none = { cardDefaults: undefined };
  const human = { human: true } as const;
  assert.deepEqual(defaultOwner(none, {}, undefined, human), { person: true }, 'no default agent: the person');
  assert.equal(defaultOwner({ cardDefaults: { agent: 'up-ada' } }, {}, undefined, human), undefined, 'a default agent: as before');
  assert.equal(defaultOwner(none, {}, { agent: 'up-bo' }, human), undefined, 'an agent named on the card');
  assert.equal(defaultOwner(none, { owner: null }, undefined, human), undefined, 'owner null: none');
  assert.equal(defaultOwner(none, {}, undefined, { agent: 'up-bo' }), undefined, "an agent's card");
  assert.equal(defaultOwner(none, {}, undefined, { system: true }), undefined);

  // From All cards: Ready of a project without a default agent.
  const ready = await create({ title: 'Water the plants', column: 'ready' }, '/projects/loose/cards');
  assert.deepEqual(ready.owner, { person: true });
  assert.deepEqual(ready.holder, { person: true });
  assert.deepEqual(ready.state, { kind: 'yours' });
  const idea = await create({ title: 'Someday' }, '/projects/loose/cards');
  assert.deepEqual(idea.owner, { person: true }, "the board's + in Ideas too");
  const agentNamed = await create({ title: 'For bo', execution: { agent: 'up-bo' } }, '/projects/loose/cards');
  assert.equal(agentNamed.owner, undefined);
  assert.deepEqual(agentNamed.holder, { agent: 'up-bo' });
  const byAgent = await create({ title: 'An idea of bo', by: bo }, '/projects/loose/cards');
  assert.equal(byAgent.owner, undefined, "an agent's card gets no owner");
  // A project with a default agent: unchanged.
  const homeCard = await create({ title: 'Fix the shelf', column: 'ready' });
  assert.equal(homeCard.owner, undefined);
  assert.deepEqual(homeCard.holder, { agent: 'up-ada' });
  for (const c of [ready, idea, agentNamed, byAgent]) await req('POST', `/projects/loose/cards/${c.id}/archive`);
  await req('POST', `${H}/${homeCard.id}/move`, { column: 'ideas' });
  await req('POST', `${H}/${homeCard.id}/archive`);
}

// ── a new due date re-arms the reminders (through card_update) ─────
{
  const c = await create({ title: 'Renew the parking permit', owner: { person: true }, due: { at: '2027-01-10' } });
  await cardTick(at(2027, 1, 10, 10));
  assert.ok(notices.has(`card:due:home/${c.id}`), 'the due reminder fired');
  const r = await update(c.id, { due: { at: '2027-01-20', warn: { before: '1d' } } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(!notices.has(`card:due:home/${c.id}`), "an agent's new due date ends the reminder that stood");
  await cardTick(at(2027, 1, 19, 10));
  await cardTick(at(2027, 1, 20, 10));
  const fired = (await readCardHistory('home', c.id)).filter((e) => e.type === 'due_notified').map((e) => (e.type === 'due_notified' ? `${e.kind}@${e.for.slice(0, 10)}` : ''));
  assert.deepEqual(fired.map((f) => f.split('@')[0]), ['due', 'warning', 'due'], fired.join(' '));
  assert.ok(notices.has(`card:due:home/${c.id}`));
  await req('POST', `${H}/${c.id}/move`, { column: 'done' });
  assert.ok(!notices.has(`card:due:home/${c.id}`));
}

// ── allowed fields, the history, the person's notice ───────────────
{
  const c = await create({ title: 'Send the letter', owner: { person: true }, checklist: [{ text: 'Buy stamps' }, { text: 'Post it', assignee: { agent: 'up-bo' } }] });
  // The person ticks the first item; an update does not untick it.
  assert.equal((await req('POST', `${H}/${c.id}/check`, { item: 'c1', done: true })).status, 200);
  const r = await update(c.id, {
    title: 'Send the letters',
    description: 'Two letters now.',
    due: { at: '2027-02-01T14:00' },
    tags: ['post'],
    checklist: [{ id: 'c2', text: 'Post both', assignee: { agent: 'up-bo' } }, { id: 'c1', text: 'Buy stamps (4)' }, { text: 'Keep the receipts', assignee: { person: true } }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const card = r.json.card;
  assert.equal(card.title, 'Send the letters');
  assert.equal(card.description, 'Two letters now.');
  assert.deepEqual(card.due, { at: '2027-02-01T14:00' });
  assert.deepEqual(card.tags, ['post']);
  assert.deepEqual(card.checklist.map((i: any) => [i.id, i.text, Boolean(i.done)]), [['c2', 'Post both', false], ['c1', 'Buy stamps (4)', true], ['c3', 'Keep the receipts', false]]);
  assert.equal(card.checklist[1].done.by, 'human', "the person's tick stays");
  assert.deepEqual(card.holder, { agent: 'up-bo' }, 'reordered: the first open item holds it');
  const ev = await lastEdit(c.id);
  assert.equal(ev.by, 'up-bo');
  // An item for the person on a card that is theirs already: the
  // "changed" notice says it, no "New todo for you" beside it.
  assert.equal((await lastEvent(c.id)).type, 'edited');
  assert.ok(!notices.has(newKey(c.id)));
  assert.deepEqual(ev.type === 'edited' && ev.fields, ['checklist', 'tags', 'due', 'title', 'description']);
  // The person's card: one notice, naming the fields.
  const n = notices.get(changedKey(c.id))!;
  assert.equal(n.title, `${c.id} changed by up-bo: checklist, tags, due, title, description`);
  assert.match(n.text, /"Send the letters"/);
  assert.equal(n.url, `somora:card/home/${c.id}`);
  // The person looks at it (an edit of theirs). Then nothing changed: nothing recorded, no notice.
  assert.equal((await req('PATCH', `${H}/${c.id}`, { starred: true })).status, 200);
  assert.ok(!notices.has(changedKey(c.id)), 'resolved by the person edit');
  assert.ok(!notices.has(newKey(c.id)), 'the new-todo notice as well');
  const events = (await readCardHistory('home', c.id)).length;
  const same = await update(c.id, { title: 'Send the letters' });
  assert.equal(same.status, 200);
  assert.equal((await readCardHistory('home', c.id)).length, events, 'nothing recorded');
  assert.ok(!notices.has(changedKey(c.id)), 'no change, no notice');
  // A later change by another agent updates the one notice; it lists all since the person looked.
  await update(c.id, { tags: ['post', 'paper'] });
  await update(c.id, { title: 'Send three letters' }, { agent: 'up-cy' });
  assert.equal(notices.get(changedKey(c.id))!.title, `${c.id} changed by up-bo, up-cy: tags, title`);
  // The person edits again: seen. Ticking and moving resolve it too.
  assert.equal((await req('PATCH', `${H}/${c.id}`, { starred: false })).status, 200);
  assert.ok(!notices.has(changedKey(c.id)), 'resolved by the person edit');
  await update(c.id, { description: 'Three letters.' });
  assert.equal(notices.get(changedKey(c.id))!.title, `${c.id} changed by up-bo: description`, 'counted afresh after the person looked');
  await req('POST', `${H}/${c.id}/check`, { item: 'c3', done: true });
  assert.ok(!notices.has(changedKey(c.id)), 'resolved by the person tick');
  await update(c.id, { due: null });
  assert.ok(notices.has(changedKey(c.id)));
  assert.equal((await get(c.id)).card.due, undefined, 'due null removes it');
  await req('POST', `${H}/${c.id}/move`, { column: 'ready' });
  assert.ok(!notices.has(changedKey(c.id)), 'resolved by the person move');
  // A card that is neither the person's nor held by them: no notice.
  const own = await create({ title: 'Oil the hinges', checklist: [{ text: 'Buy oil' }] });
  assert.equal((await update(own.id, { title: 'Oil all hinges' })).status, 200);
  assert.ok(!notices.has(changedKey(own.id)));
  // Not the person's, but they hold it now: a notice.
  const held = await create({ title: 'Paint the door', checklist: [{ text: 'Pick a colour', assignee: { person: true } }, { text: 'Paint' }] });
  await update(held.id, { tags: ['paint'] });
  assert.equal(notices.get(changedKey(held.id))?.title, `${held.id} changed by up-bo: tags`);
  for (const id of [c.id, own.id, held.id]) {
    await req('POST', `${H}/${id}/move`, { column: 'ideas' });
    await req('POST', `${H}/${id}/archive`);
  }
}

// ── what an agent may not change, by name ──────────────────────────
{
  const c = await create({ title: 'Clean the gutter', owner: { person: true }, checklist: [{ text: 'Get a ladder' }] });
  for (const [field, value] of [
    ['owner', { agent: 'up-bo' }],
    ['execution', { agent: 'up-bo' }],
    ['starred', true],
    ['instructions', 'Do it now'],
    ['doneWhen', 'Clean'],
    ['column', 'ready'],
    ['archived', true],
    ['showInOverview', true],
  ] as const) {
    const r = await update(c.id, { [field]: value });
    assert.equal(r.status, 403, `${field}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.error, new RegExp(`'${field}'`));
  }
  const unknown = await update(c.id, { colour: 'red' });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error, /unknown field 'colour'/);
  const tick = await update(c.id, { checklist: [{ id: 'c1', text: 'Get a ladder', done: { at: ts, by: 'up-bo' } }] });
  assert.equal(tick.status, 403);
  assert.match(tick.json.error, /'done'.*card_check/);
  const untick = await update(c.id, { checklist: [{ id: 'c1', text: 'Get a ladder', done: false }] });
  assert.equal(untick.status, 403);
  assert.ok(!(await readCardHistory('home', c.id)).some((e) => e.type === 'edited'), 'nothing was changed');
  assert.ok(!notices.has(changedKey(c.id)));
  // The person may still change all of it.
  assert.equal((await req('PATCH', `${H}/${c.id}`, { starred: true, instructions: 'Before the rain' })).status, 200);
  await req('POST', `${H}/${c.id}/archive`);
}

// ── when an agent may not change a card ────────────────────────────
{
  // Done and archived.
  const done = await create({ title: 'Done already', owner: { person: true } });
  await req('POST', `${H}/${done.id}/move`, { column: 'done' });
  const r1 = await update(done.id, { title: 'Again' });
  assert.equal(r1.status, 409);
  assert.match(r1.json.error, /done/);
  const arch = await create({ title: 'Put away', owner: { person: true } });
  await req('POST', `${H}/${arch.id}/archive`);
  const r2 = await update(arch.id, { title: 'Again' });
  assert.equal(r2.status, 409);
  assert.match(r2.json.error, /archived/);
  // Another agent's round runs on it: refused; the running agent may.
  const run = await create({ title: 'Hang the picture', column: 'ready' });
  assert.deepEqual(await runScheduler(), [run.id]);
  const running = (await get(run.id)).card;
  assert.equal(running.run.agent, 'up-ada');
  const r3 = await update(run.id, { title: 'Hang two pictures' });
  assert.equal(r3.status, 409);
  assert.match(r3.json.error, /up-ada's round 1 runs on it/);
  const r4 = await update(run.id, { title: 'Hang two pictures' }, { agent: 'up-ada', session: running.run.session });
  assert.equal(r4.status, 200, JSON.stringify(r4.json));
  assert.equal(r4.json.card.changedSinceStart, true, "an agent's edit changes the spec hash like the person's");
  assert.equal(r4.json.card.column, 'in_progress', 'nothing moves');
  await req('POST', `${H}/${run.id}/submit`, { by: { agent: 'up-ada', session: running.run.session }, summary: 'hung' });
  await req('POST', `${H}/${run.id}/move`, { column: 'done' });
  // A card the person took into In progress (no run): an agent may.
  const mine = await create({ title: 'Read the manual', owner: { person: true }, column: 'ready' });
  assert.equal((await req('POST', `${H}/${mine.id}/move`, { column: 'in_progress' })).status, 200);
  const r5 = await update(mine.id, { due: { at: '2027-03-01' } });
  assert.equal(r5.status, 200, JSON.stringify(r5.json));
  assert.equal(r5.json.card.column, 'in_progress', 'still the person at work');
  assert.ok(notices.has(changedKey(mine.id)));
  await req('POST', `${H}/${mine.id}/move`, { column: 'done' });
}

// ── relay: an agent comes to hold a card the person is at work on ──
{
  const c = await create({ title: 'Plan the trip', owner: { person: true }, column: 'ready', checklist: [{ text: 'Pick dates' }] });
  await req('POST', `${H}/${c.id}/move`, { column: 'in_progress' });
  const r = await update(c.id, { checklist: [{ text: 'Check the train times', assignee: { agent: 'up-bo' } }, { id: 'c1', text: 'Pick dates' }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.card.column, 'ready', 'back to Ready for the agent');
  assert.deepEqual(r.json.card.holder, { agent: 'up-bo' });
  const hist = await readCardHistory('home', c.id);
  const handed = hist.at(-1)!;
  assert.deepEqual(handed.type === 'handed_over' && { by: handed.by, from: handed.from, to: handed.to }, { by: 'up-bo', from: 'human', to: 'up-bo' });
  assert.equal(hist.at(-2)!.type, 'edited');
  // Nothing started from inside the update; the scheduler starts it as usual.
  assert.equal((await get(c.id)).card.run, undefined);
  assert.deepEqual(await runScheduler(), [c.id]);
  assert.equal((await get(c.id)).card.run.agent, 'up-bo');
  const s = (await get(c.id)).card.run.session;
  await req('POST', `${H}/${c.id}/check`, { item: 'c2', done: true, by: { agent: 'up-bo', session: s } });
  await req('POST', `${H}/${c.id}/submit`, { by: { agent: 'up-bo', session: s }, summary: 'times found' });
  await req('POST', `${H}/${c.id}/move`, { column: 'done' });
}

// ── a person item added later: "New todo for you", once per card ───
{
  // An agent's card that does not concern the person yet.
  const c = await create({ title: 'Order firewood', checklist: [{ text: 'Get offers' }], by: bo });
  assert.equal(c.column, 'ideas');
  assert.ok(!notices.has(newKey(c.id)));
  assert.equal(alreadyNotifiedNew(await readCardHistory('home', c.id)), false);
  await update(c.id, { checklist: [{ id: 'c1', text: 'Get offers' }, { text: 'Pay the invoice', assignee: { person: true } }] });
  const n = notices.get(newKey(c.id));
  assert.equal(n?.title, 'New todo for you: Order firewood');
  assert.equal(n?.text, `${c.id} in Home, given to you by up-bo.`);
  const marks = async () => (await readCardHistory('home', c.id)).filter((e) => e.type === 'notified_new');
  assert.equal((await marks()).length, 1);
  assert.equal((await marks())[0]!.by, 'up-bo');
  // The person has seen it; another item for them: no second one.
  await req('POST', `${H}/${c.id}/move`, { column: 'ready' });
  assert.ok(!notices.has(newKey(c.id)));
  await update(c.id, { checklist: [{ id: 'c1', text: 'Get offers' }, { id: 'c2', text: 'Pay the invoice', assignee: { person: true } }, { text: 'Stack the wood', assignee: { person: true } }] });
  assert.ok(!notices.has(newKey(c.id)), 'once per card');
  assert.equal((await marks()).length, 1);
  await req('POST', `${H}/${c.id}/move`, { column: 'ideas' });
  await req('POST', `${H}/${c.id}/archive`);
  // Created for the person: the create records the marker, an update adds none.
  const made = await create({ title: 'Call the landlord', owner: { person: true }, by: bo });
  assert.ok(notices.has(newKey(made.id)));
  assert.equal(alreadyNotifiedNew(await readCardHistory('home', made.id)), true, 'the create records it');
  notices.delete(newKey(made.id));
  await update(made.id, { checklist: [{ text: 'Find the number' }, { text: 'Call', assignee: { person: true } }] });
  assert.ok(!notices.has(newKey(made.id)));
  assert.equal((await readCardHistory('home', made.id)).filter((e) => e.type === 'notified_new').length, 1);
  await req('POST', `${H}/${made.id}/archive`);
  // The person's own edit never raises it.
  const p = await create({ title: 'Mine to share', checklist: [{ text: 'Write' }] });
  await req('PATCH', `${H}/${p.id}`, { checklist: [{ id: 'c1', text: 'Write' }, { text: 'Read', assignee: { person: true } }] });
  assert.ok(!notices.has(newKey(p.id)));
  await req('POST', `${H}/${p.id}/archive`);
}

// ── agentChangesSince: back to the person's last action ────────────
{
  const e = (by: string, type: CardEvent['type'], extra: Record<string, unknown> = {}) => ({ ts, by, round: 0, type, ...extra }) as CardEvent;
  const h = [e('human', 'edited', { fields: ['title'] }), e('up-bo', 'edited', { fields: ['due'] }), e('human', 'note', { text: 'hi' }), e('up-cy', 'edited', { fields: ['tags', 'due'] }), e('somora', 'due_notified', { kind: 'due', for: ts })];
  assert.deepEqual(agentChangesSince(h), { agents: ['up-bo', 'up-cy'], fields: ['due', 'tags'] });
  assert.deepEqual(agentChangesSince([...h, e('human', 'checked', { item: 'c1', done: true })]), { agents: [], fields: [] });
}

// ── the tool ───────────────────────────────────────────────────────
{
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => setTimeout(r, 50));
  process.env.SOMORA_HOST = '127.0.0.1';
  process.env.SOMORA_PORT = String((server.address() as AddressInfo).port);
  delete process.env.SOMORA_TLS;
  const { cardTools, cardUpdate } = await import('../../tools/cards/tools.ts');
  const { BUILDER_SHORT_DESCRIPTIONS } = await import('../../tools/builder/short-descriptions.ts');
  try {
    const ctx = { config, agent: 'up-bo', session: 'chat-1' } as never;
    const c = await create({ title: 'Book the dentist', owner: { person: true }, checklist: [{ text: 'Call' }] });
    const r = (await cardUpdate.handler(
      { card: c.id.toLowerCase(), due: { at: '2027-04-02', warn: { before: '1d' } }, tags: ['health'], checklist: [{ id: 'c1', text: 'Call the practice' }, { text: 'Bring the card', assignee: 'person' }, { text: 'Find a slot', assignee: 'up-bo' }] },
      ctx,
    )) as Record<string, unknown>;
    assert.deepEqual(r, { card: c.id, project: 'home', updated: true, column: 'ideas', checklist: '0/3', holder: 'person', due: { at: '2027-04-02', warn: { before: '1d' } }, tags: ['health'] });
    const got = (await get(c.id)).card;
    assert.deepEqual(got.checklist[1].assignee, { person: true });
    assert.deepEqual(got.checklist[2].assignee, { agent: 'up-bo' });
    assert.equal(got.checklist[0].assignee, undefined);
    assert.equal((await lastEdit(c.id)).by, 'up-bo');
    await assert.rejects(cardUpdate.handler({ card: c.id, owner: 'up-bo' } as never, ctx), /card_update: an agent cannot change 'owner'/);
    await assert.rejects(cardUpdate.handler({ card: c.id, column: 'ready' } as never, ctx), /cannot change 'column'/);
    await assert.rejects(cardUpdate.handler({ card: c.id, checklist: [{ id: 'c1', text: 'Call', done: true }] } as never, ctx), /'done'.*card_check/);
    const cleared = (await cardUpdate.handler({ card: c.id, due: null, tags: null }, ctx)) as Record<string, unknown>;
    assert.equal(cleared.due, undefined);
    assert.equal(cleared.tags, undefined);
    assert.ok(cardTools().some((t) => t.name === 'card_update'));
    assert.ok(BUILDER_SHORT_DESCRIPTIONS.card_update);
    assert.match(cardUpdate.description, /card_check/);
    await req('POST', `${H}/${c.id}/archive`);
  } finally {
    server.close();
  }
}

console.log('update.test: ok');
process.exit(0);
