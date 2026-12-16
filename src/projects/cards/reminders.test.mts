// Reminders for cards as todos (design §6.2): the early warning and the
// due reminder fire once per due time (a restart does not repeat them,
// a new due date arms them again, one missed while the server was down
// fires late, and only the due one when both are past); Done and
// archived cards are left alone; the notice goes on Done and on a new
// due date; the notify agent hears of it only when asked, and the text
// says "the person", never a name. An agent's new todo for the person:
// a notice, a message only with new_person_card, nothing when the
// person makes it. The clock is passed to cardTick; nothing waits.
// Run: npm test src/projects/cards/reminders.test.mts (SOMORA_HOME is a throwaway dir)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';

process.env.SOMORA_HOME = mkdtempSync(join(tmpdir(), 'somora-cards-'));
const { ConfigSchema } = await import('../../config/types.ts');
const { setConfig } = await import('../../server/server-state.ts');
const { registerCardRoutes } = await import('../../server/routes/cards.ts');
const { writeProject } = await import('../store.ts');
const { cardTick, configureCardAuto, resetReminderMemory } = await import('./auto.ts');
const { configureCardRuntime } = await import('./service.ts');
const { readCardHistory } = await import('./store.ts');
const { dueMessage, firstFireMs, forThePerson, owedReminder, whenText } = await import('./reminders.ts');
type Config = import('../../config/types.ts').Config;
type CardEvent = import('./types.ts').CardEvent;

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
for (const name of ['rm-ada', 'rm-coord']) {
  await mkdir(join(home!, 'agents', name), { recursive: true });
  await writeFile(join(home!, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  await writeFile(join(home!, 'agents', name, 'agent.yaml'), 'model: astra\nkind: chat\n');
}
const base = {
  providers: { codex: { engine: 'codex-cli', models: [{ id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400 }] } },
  projects: { enabled: true, entities: [{ slug: 'privat', label: 'Privat' }] },
};
let config: Config = ConfigSchema.parse(base);
/** The config with this `projects.cards` block (and no notify when absent). */
function useCards(cards: Record<string, unknown>): void {
  config = ConfigSchema.parse({ ...base, projects: { ...base.projects, cards } });
  setConfig(config);
}
setConfig(config);

const ts = '2027-01-01T00:00:00.000Z';
await writeProject({ slug: 'home', name: 'Home', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], cardDefaults: { agent: 'rm-ada' } });

const app = new Hono();
registerCardRoutes(app, { tick: false });
const wakes: Array<{ agent: string; session: string; text: string; ref: string }> = [];
const notices = new Map<string, { level: string; title: string; text: string; url: string }>();
const raise = (key: string, n: { level: string; title: string; text: string; url: string }) => void notices.set(key, n);
const resolve = (key: string) => void notices.delete(key);
configureCardRuntime({
  dispatchCardTurn: async () => {},
  dispatchWake: async (a) => void wakes.push(a),
  changed: () => {},
  sessionBusy: () => false,
  raiseNotice: raise,
  resolveNotice: resolve,
  collectUsed: async () => null,
});
configureCardAuto({ config: () => config, dispatchWake: async (a) => void wakes.push(a), changed: () => {}, raiseNotice: raise, resolveNotice: resolve, settleDelayMs: 0 });

async function req(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const P = '/projects/home/cards';
const create = async (body: Record<string, unknown>) => {
  const r = await req('POST', P, body);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.card as Record<string, any>;
};
const reminders = async (id: string) =>
  (await readCardHistory('home', id)).filter((e): e is Extract<CardEvent, { type: 'due_notified' }> => e.type === 'due_notified').map((e) => `${e.kind}@${e.for}`);
/** Local time, as due dates count. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const iso = (y: number, mo: number, d: number, h = 9) => new Date(y, mo - 1, d, h, 0).toISOString();
const settle = () => new Promise((r) => setTimeout(r, 30));
/** Park a card: Done, so later ticks leave it alone. */
const park = async (id: string) => void (await req('POST', `${P}/${id}/move`, { column: 'done' }));

// ── the pure parts ─────────────────────────────────────────────────
{
  const due = { at: '2027-01-10', warn: { before: '1d' } };
  assert.equal(firstFireMs(due, '09:00'), at(2027, 1, 9, 9), 'the warning one day before 09:00');
  assert.equal(firstFireMs({ at: '2027-01-10T14:00' }, '09:00'), at(2027, 1, 10, 14), 'without a warning: the due time; its own time wins');
  assert.equal(firstFireMs({ at: '2027-01-10' }, '07:30'), at(2027, 1, 10, 7, 30), 'the configured time of day');
  assert.equal(owedReminder(due, '09:00', [], at(2027, 1, 9, 8)), null, 'before the warning: nothing');
  assert.equal(owedReminder(due, '09:00', [], at(2027, 1, 9, 10))?.kind, 'warning');
  assert.equal(owedReminder(due, '09:00', [], at(2027, 1, 12))?.kind, 'due', 'both past: only due');
  const sent = (kind: 'warning' | 'due', f = iso(2027, 1, 10)): CardEvent => ({ ts, by: 'somora', round: 0, type: 'due_notified', kind, for: f });
  assert.equal(owedReminder(due, '09:00', [sent('warning')], at(2027, 1, 9, 10)), null, 'the warning once');
  assert.equal(owedReminder(due, '09:00', [sent('warning')], at(2027, 1, 10, 9))?.kind, 'due', 'then the due one');
  assert.equal(owedReminder(due, '09:00', [sent('warning'), sent('due')], at(2027, 1, 10, 9)), null, 'the due one once');
  assert.equal(owedReminder(due, '09:00', [sent('due', iso(2027, 1, 8))], at(2027, 1, 10, 9))?.kind, 'due', 'sent for another due time: armed again');
  assert.equal(owedReminder({ at: '2027-01-10' }, '09:00', [], at(2027, 1, 9, 10)), null, 'no warning set: nothing before the due time');
  const r = owedReminder(due, '09:00', [], at(2027, 1, 10, 9, 1))!;
  assert.equal(whenText(r, due, new Date(at(2027, 1, 10, 9, 1))), 'due today 09:00');
  assert.equal(whenText(r, due, new Date(at(2027, 1, 12))), 'was due Jan 10 09:00', 'late on another day');
  const card = { id: 'HM-9', title: 'Send documents to the tax advisor', due } as never;
  const text = dueMessage(r, { card, holder: { person: true }, open: [{ item: { id: 'c1', text: 'Send them to the tax advisor' }, holder: { person: true } }] }, new Date(at(2027, 1, 10, 9, 1)));
  assert.equal(text, '[card HM-9] Due today 09:00: "Send documents to the tax advisor". Held by: the person. Open items: Send them to the tax advisor (the person).');
  const w = owedReminder(due, '09:00', [], at(2027, 1, 9, 9))!;
  assert.equal(dueMessage(w, { card, holder: { agent: 'rm-ada' }, open: [] }, new Date(at(2027, 1, 9, 9))), '[card HM-9] Due in 1 day (Jan 10 09:00): "Send documents to the tax advisor". Held by: rm-ada.');
  assert.ok(forThePerson({ owner: { person: true } }) && forThePerson({ checklist: [{ id: 'c1', text: 'x', assignee: { person: true } }] }), 'owner or an item');
  assert.ok(!forThePerson({ checklist: [{ id: 'c1', text: 'x', assignee: { agent: 'rm-ada' } }] }) && !forThePerson({}), "an agent's card");
  assert.ok(!forThePerson({ checklist: [{ id: 'c1', text: 'x', assignee: { person: true }, done: { at: ts, by: 'human' } }] }), 'a ticked item does not count');
  console.log('ok - reminders: pure parts');
}

// ── warning, then due, each once; a restart repeats nothing ────────
{
  const c = await create({ title: 'Send documents to the tax advisor', owner: { person: true }, checklist: [{ text: 'Send them to the tax advisor' }], due: { at: '2027-01-10', warn: { before: '1d' } } });
  assert.equal(c.dueAt, iso(2027, 1, 10), 'the card view says when it is due');
  const key = `card:due:home/${c.id}`;
  await cardTick(at(2027, 1, 9, 8));
  assert.deepEqual(await reminders(c.id), [], 'before the warning');
  await cardTick(at(2027, 1, 9, 9, 0));
  assert.deepEqual(await reminders(c.id), [`warning@${iso(2027, 1, 10)}`]);
  assert.equal(notices.get(key)?.title, `${c.id} is due in 1 day`);
  assert.equal(notices.get(key)?.level, 'info');
  await cardTick(at(2027, 1, 9, 12));
  resetReminderMemory(); // a restart: only the history knows
  await cardTick(at(2027, 1, 9, 13));
  assert.deepEqual(await reminders(c.id), [`warning@${iso(2027, 1, 10)}`], 'the warning once, also after a restart');
  await cardTick(at(2027, 1, 10, 9, 0));
  assert.deepEqual(await reminders(c.id), [`warning@${iso(2027, 1, 10)}`, `due@${iso(2027, 1, 10)}`]);
  assert.equal(notices.get(key)?.title, `${c.id} is due today 09:00`, 'the due notice replaces the warning');
  assert.equal(notices.get(key)?.level, 'important');
  assert.match(notices.get(key)!.text, /held by the person\. Open: Send them to the tax advisor \(the person\)\./);
  await cardTick(at(2027, 1, 10, 10));
  resetReminderMemory();
  await cardTick(at(2027, 1, 11, 10));
  assert.equal((await reminders(c.id)).length, 2, 'the due one once, also after a restart');
  assert.equal(wakes.length, 0, 'no notify configured: the inbox only');

  // A new due date arms them again; the standing notice goes.
  const r = await req('PATCH', `${P}/${c.id}`, { due: { at: '2027-01-12T15:00' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.card.dueAt, new Date(2027, 0, 12, 15).toISOString());
  assert.ok(!notices.has(key), 'a new due date resolves the notice');
  await cardTick(at(2027, 1, 12, 15, 0));
  assert.deepEqual((await reminders(c.id)).slice(2), [`due@${new Date(2027, 0, 12, 15).toISOString()}`], 'armed again for the new time');
  // Done: the notice goes, and no more reminders.
  await req('POST', `${P}/${c.id}/move`, { column: 'done' });
  assert.ok(!notices.has(key), 'Done resolves the notice');
  await req('PATCH', `${P}/${c.id}`, { due: { at: '2027-01-13' } });
  await cardTick(at(2027, 1, 14));
  assert.equal((await reminders(c.id)).length, 3, 'a Done card gets no reminder');
  console.log('ok - reminders: warning and due once, restart, re-armed, Done');
}

// ── missed while down: only due, late; a removed due date ──────────
{
  const c = await create({ title: 'Renew the parking permit', owner: { person: true }, due: { at: '2027-02-01', warn: { before: '3d' } } });
  await cardTick(at(2027, 2, 5, 11)); // the first tick after a long downtime
  assert.deepEqual(await reminders(c.id), [`due@${iso(2027, 2, 1)}`], 'both past: only the due one');
  assert.equal(notices.get(`card:due:home/${c.id}`)?.title, `${c.id} was due Feb 1 09:00`, 'late, and says so');
  await req('PATCH', `${P}/${c.id}`, { due: null });
  assert.ok(!notices.has(`card:due:home/${c.id}`), 'a removed due date resolves the notice');
  await cardTick(at(2027, 2, 6));
  assert.equal((await reminders(c.id)).length, 1);
  await park(c.id);
  console.log('ok - reminders: missed while down, removed due date');
}

// ── archived cards are left alone; archiving resolves the notice ───
{
  const c = await create({ title: 'Book the chimney sweep', owner: { person: true }, due: { at: '2027-03-01' } });
  await cardTick(at(2027, 3, 1, 10));
  assert.ok(notices.has(`card:due:home/${c.id}`));
  await req('POST', `${P}/${c.id}/archive`);
  assert.ok(!notices.has(`card:due:home/${c.id}`), 'archiving resolves the notice');
  const d = await create({ title: 'Water the plants', owner: { person: true }, due: { at: '2027-03-02' } });
  await req('POST', `${P}/${d.id}/archive`);
  await cardTick(at(2027, 3, 3));
  assert.deepEqual(await reminders(d.id), [], 'an archived card gets no reminder');
  console.log('ok - reminders: archived');
}

// ── the notify agent: only when configured with `due` ──────────────
{
  const c = await create({ title: 'Pay the invoice', owner: { person: true }, checklist: [{ text: 'Transfer the money' }, { text: 'File the receipt', assignee: { agent: 'rm-ada' } }], due: { at: '2027-04-01', warn: { before: '1d' } } });
  useCards({ notify: { agent: 'rm-coord', on: ['new_person_card'] } });
  await cardTick(at(2027, 3, 31, 9, 30));
  assert.equal((await reminders(c.id)).length, 1, 'the warning went to the inbox');
  assert.equal(wakes.length, 0, 'on without due: no message');
  useCards({ notify: { agent: 'rm-coord', on: ['due'] } });
  await cardTick(at(2027, 4, 1, 9, 5));
  await settle();
  assert.equal(wakes.length, 1, JSON.stringify(wakes));
  const w = wakes[0]!;
  assert.equal(w.agent, 'rm-coord');
  assert.equal(w.session, 'main', 'the default session');
  assert.equal(w.text, `[card ${c.id}] Due today 09:00: "Pay the invoice". Held by: the person. Open items: Transfer the money (the person); File the receipt (rm-ada).`);
  assert.doesNotMatch(w.text, /\bYou\b|human/, 'the person, never a name');
  await cardTick(at(2027, 4, 1, 10));
  await settle();
  assert.equal(wakes.length, 1, 'once');
  // A notify agent that does not exist: the inbox only, no crash.
  const d = await create({ title: 'Call the landlord', owner: { person: true }, due: { at: '2027-04-02' } });
  useCards({ notify: { agent: 'nobody-here', on: ['due'] } });
  await cardTick(at(2027, 4, 2, 9, 1));
  await settle();
  assert.equal(wakes.length, 1, 'no message to a missing agent');
  assert.ok(notices.has(`card:due:home/${d.id}`), 'the notice still goes up');
  // The configured time of day: a date alone counts at 07:30.
  useCards({ dueTime: '07:30' });
  const e = await create({ title: 'Take out the bins', owner: { person: true }, due: { at: '2027-04-03' } });
  assert.equal(e.dueAt, new Date(2027, 3, 3, 7, 30).toISOString(), 'dueAt at the configured time');
  await cardTick(at(2027, 4, 3, 7, 29));
  assert.deepEqual(await reminders(e.id), []);
  await cardTick(at(2027, 4, 3, 7, 30));
  assert.equal((await reminders(e.id)).length, 1);
  for (const id of [c.id, d.id, e.id]) await park(id);
  useCards({});
  console.log('ok - reminders: notify agent');
}

// ── a new todo for the person ──────────────────────────────────────
{
  wakes.length = 0;
  const by = { agent: 'rm-ada', session: 'main' };
  // The person's own card: nothing.
  const own = await create({ title: 'Buy stamps', owner: { person: true } });
  await settle();
  assert.ok(!notices.has(`card:new:home/${own.id}`) && wakes.length === 0, 'the person creating it triggers nothing');
  // An agent's card for itself: nothing.
  const agents = await create({ title: 'Tidy the notes', by });
  assert.ok(!notices.has(`card:new:home/${agents.id}`), "an agent's own card");
  // An agent's card the person owns: a notice; no message without new_person_card.
  useCards({ notify: { agent: 'rm-coord', on: ['due'] } });
  const a = await create({ title: 'Sign the tax return', owner: { person: true }, by });
  await settle();
  const n = notices.get(`card:new:home/${a.id}`);
  assert.equal(n?.title, 'New todo for you: Sign the tax return');
  assert.equal(n?.text, `${a.id} in Home, created by rm-ada.`);
  assert.equal(wakes.length, 0, 'on without new_person_card: no message');
  // A person item on an agent's card: a notice and, with new_person_card, a message.
  useCards({ notify: { agent: 'rm-coord', session: 'inbox', on: ['due', 'new_person_card'] } });
  const b = await create({ title: 'Fix the bike', checklist: [{ text: 'Order the part', assignee: { agent: 'rm-ada' } }, { text: 'Bring the bike in', assignee: { person: true } }], by });
  await settle();
  assert.ok(notices.has(`card:new:home/${b.id}`), 'a person item counts');
  assert.equal(wakes.length, 1);
  assert.deepEqual({ agent: wakes[0]!.agent, session: wakes[0]!.session }, { agent: 'rm-coord', session: 'inbox' });
  assert.equal(wakes[0]!.text, `[card ${b.id}] New todo for the person in Home: "Fix the bike". Created by rm-ada.`);
  // Once per card: nothing raises it again (the tick, the person's edit).
  await cardTick(at(2027, 5, 1));
  await settle();
  assert.equal(wakes.length, 1, 'once per card');
  // The person dealing with it resolves the notice: an edit, a tick, a move.
  await req('PATCH', `${P}/${a.id}`, { tags: ['tax'] });
  assert.ok(!notices.has(`card:new:home/${a.id}`), 'an edit by the person');
  await req('POST', `${P}/${b.id}/check`, { item: 'c2', done: true });
  assert.ok(!notices.has(`card:new:home/${b.id}`), 'a tick by the person');
  const c = await create({ title: 'Read the contract', owner: { person: true }, by });
  await req('POST', `${P}/${c.id}/move`, { column: 'ready' });
  assert.ok(!notices.has(`card:new:home/${c.id}`), 'a move by the person');
  useCards({});
  console.log('ok - new todo for the person');
}
