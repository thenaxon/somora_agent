// The cross-project overview: GET /cards with its scopes and filters, the
// due-date math (local time, a date without time at the due time), and
// the card_list tool without a project.
// Run: npm test src/projects/cards/overview.test.mts (SOMORA_HOME is a throwaway dir)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

process.env.SOMORA_HOME = mkdtempSync(join(tmpdir(), 'somora-overview-'));
const { ConfigSchema } = await import('../../config/types.ts');
const { setConfig } = await import('../../server/server-state.ts');
const { registerCardRoutes } = await import('../../server/routes/cards.ts');
const { writeProject } = await import('../store.ts');
const { configureCardAuto } = await import('./auto.ts');
const { configureCardRuntime } = await import('./service.ts');
const { DEFAULT_DUE_TIME, dueDate, dueMatches, inDefaultScope, overviewMatches } = await import('./overview.ts');
type Card = import('./types.ts').Card;
type ProjectFrontmatter = import('../types.ts').ProjectFrontmatter;

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');

// ── due math (pure) ────────────────────────────────────────────────
{
  assert.equal(DEFAULT_DUE_TIME, '09:00');
  const d = dueDate('2026-12-20')!;
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [2026, 11, 20, 9, 0], 'a date alone: at the due time, local');
  const t = dueDate('2026-12-20T14:30')!;
  assert.deepEqual([t.getHours(), t.getMinutes()], [14, 30]);
  assert.equal(dueDate('2026-12-20', '18:15')!.getHours(), 18, 'the due time is a parameter');
  assert.equal(dueDate('20.12.2026'), null);

  const now = new Date(2026, 11, 16, 10, 0); // a Wednesday, 10:00 local
  const due = (at: string) => ({ at });
  assert.equal(dueMatches(due('2026-12-16'), 'overdue', now), true, 'today 09:00 has passed at 10:00');
  assert.equal(dueMatches(due('2026-12-16'), 'today', now), true, 'and it is still today');
  assert.equal(dueMatches(due('2026-12-16T18:00'), 'overdue', now), false);
  assert.equal(dueMatches(due('2026-12-16T18:00'), 'today', now), true);
  assert.equal(dueMatches(due('2026-12-15'), 'overdue', now), true);
  assert.equal(dueMatches(due('2026-12-15'), 'today', now), false);
  assert.equal(dueMatches(due('2026-12-15'), 'week', now), false, 'this week: from today on');
  assert.equal(dueMatches(due('2026-12-22'), 'week', now), true, 'today and the six days after');
  assert.equal(dueMatches(due('2026-12-23'), 'week', now), false);
  assert.equal(dueMatches(undefined, 'overdue', now), false, 'no due date matches no due filter');
}

// ── the default scope (pure) ───────────────────────────────────────
{
  const ts = '2026-12-14T00:00:00.000Z';
  const project: ProjectFrontmatter = { slug: 'p', name: 'P', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [] };
  const card = { id: 'P-1', title: 'x', column: 'ready', order: 0, round: 0, created: ts, updated: ts, archived: false } as unknown as Card;
  const agent = { agent: 'a' };
  const e = (over: Partial<Card> = {}, extra: Record<string, unknown> = {}) => ({ project, card: { ...card, ...over } as Card, state: null, holder: agent, ...extra }) as never;
  assert.equal(inDefaultScope(e()), false, "an agent's card in Ready concerns nobody");
  assert.equal(inDefaultScope(e({}, { holder: { person: true } })), true, 'the person holds it');
  assert.equal(inDefaultScope(e({ column: 'done' }, { holder: { person: true } })), false, 'held by the person but Done');
  assert.equal(inDefaultScope(e({ column: 'review' })), true);
  assert.equal(inDefaultScope(e({ starred: true })), true);
  for (const kind of ['needs_you', 'stuck', 'error']) assert.equal(inDefaultScope(e({ column: 'in_progress' }, { state: { kind, reason: 'r' } })), true, kind);
  assert.equal(inDefaultScope(e({ column: 'in_progress' }, { state: { kind: 'running' } })), false);
  assert.equal(inDefaultScope(e({}, { project: { ...project, showInOverview: true } })), true, 'a project shown in the overview');
  assert.equal(overviewMatches(e(), { scope: 'all' }), true);
  assert.equal(overviewMatches(e({ archived: true }), { scope: 'all' }), false, 'archived cards never');
  assert.equal(overviewMatches(e({}, { holder: { person: true } }), { holder: 'person' }), true);
  assert.equal(overviewMatches(e(), { scope: 'all', holder: 'a' }), true);
  assert.equal(overviewMatches(e(), { scope: 'all', holder: 'b' }), false);
  assert.equal(overviewMatches(e({ tags: ['Admin'] }), { scope: 'all', tag: 'admin' }), true, 'tags match without case');
}

// ── the route and the tool ─────────────────────────────────────────
for (const name of ['ov-ada', 'ov-bo']) {
  await mkdir(join(home!, 'agents', name), { recursive: true });
  await writeFile(join(home!, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  await writeFile(join(home!, 'agents', name, 'agent.yaml'), 'model: astra\nkind: chat\n');
}
const config = ConfigSchema.parse({
  providers: { codex: { engine: 'codex-cli', models: [{ id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400 }] } },
  projects: { enabled: true, entities: [{ slug: 'privat', label: 'Privat' }] },
});
setConfig(config);
const ts = '2026-12-14T00:00:00.000Z';
await writeProject({ slug: 'alpha', name: 'Alpha', entity: 'privat', color: '#2a9d8f', tags: [], created: ts, updated: ts, archived: false, paths: [], cardDefaults: { agent: 'ov-ada' } });
await writeProject({ slug: 'beta', name: 'Beta', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], cardDefaults: { agent: 'ov-bo' } });
await writeProject({ slug: 'gamma', name: 'Gamma', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], cardDefaults: { agent: 'ov-bo' }, showInOverview: true });

const app = new Hono();
registerCardRoutes(app, { tick: false });
configureCardRuntime({
  dispatchCardTurn: async () => {},
  dispatchWake: async () => {},
  changed: () => {},
  sessionBusy: () => false,
  raiseNotice: () => {},
  resolveNotice: () => {},
  collectUsed: async () => null,
});
configureCardAuto({ config: () => config, changed: () => {}, raiseNotice: () => {}, resolveNotice: () => {}, settleDelayMs: 0 });

async function req(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
async function create(slug: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await req('POST', `/projects/${slug}/cards`, body);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.card;
}
const ids = async (query = ''): Promise<string[]> => {
  const r = await req('GET', `/cards${query}`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return (r.json.cards as Array<{ id: string }>).map((c) => c.id).sort();
};

const pad = (n: number) => String(n).padStart(2, '0');
const day = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const mine = await create('alpha', { title: 'Call the bank', owner: { person: true }, tags: ['admin'], due: { at: `${day(-1)}T08:00` } });
const agents = await create('alpha', { title: 'Write the tests', column: 'ready', tags: ['code'], due: { at: `${day(3)}T12:00` } });
const starred = await create('beta', { title: 'Someday', starred: true });
const plain = await create('beta', { title: 'Plain idea', due: { at: `${day(0)}T23:59` } });
const shown = await create('gamma', { title: 'In a shown project' });
const handed = await create('beta', { title: 'Sign the form', column: 'ready', checklist: [{ text: 'Sign', assignee: { person: true } }, { text: 'File it' }] });
const done = await create('alpha', { title: 'Old todo', owner: { person: true } });
await req('POST', `/projects/alpha/cards/${done.id}/move`, { column: 'done' });
const archived = await create('alpha', { title: 'Gone', owner: { person: true } });
await req('POST', `/projects/alpha/cards/${archived.id}/archive`);

// Review: started and handed in.
const rev = await create('beta', { title: 'Review me', column: 'ready' });
const st = await req('POST', `/projects/beta/cards/${rev.id}/start`, { by: { agent: 'ov-bo', session: 'chat-1' } });
assert.equal(st.status, 202, JSON.stringify(st.json));
const sub = await req('POST', `/projects/beta/cards/${rev.id}/submit`, { by: { agent: 'ov-bo', session: st.json.session }, summary: 'ok' });
assert.equal(sub.json.card.column, 'review');

// Default scope: the person's (not Done), Review, starred, the shown project's.
assert.deepEqual(await ids(), [mine.id, starred.id, shown.id, handed.id, rev.id].sort());
assert.deepEqual(await ids('?scope=default'), await ids());
// Everything: every live card (Done too, archived never).
assert.deepEqual(await ids('?scope=all'), [mine.id, agents.id, starred.id, plain.id, shown.id, handed.id, done.id, rev.id].sort());

// Each card as on the board, plus its project.
{
  const r = await req('GET', '/cards');
  assert.equal(r.json.scope, 'default');
  assert.equal(r.json.total, r.json.cards.length);
  const c = r.json.cards.find((x: any) => x.id === mine.id);
  assert.deepEqual(c.project, { slug: 'alpha', name: 'Alpha', color: '#2a9d8f' });
  assert.deepEqual(c.holder, { person: true });
  assert.equal(c.title, 'Call the bank');
  assert.ok('state' in c && 'running' in c && 'changedSinceStart' in c);
  const h = r.json.cards.find((x: any) => x.id === handed.id);
  assert.deepEqual(h.project, { slug: 'beta', name: 'Beta' }, 'no colour set: none given');
  assert.deepEqual(h.state, { kind: 'yours' });
  assert.deepEqual(r.json.cards.map((x: any) => x.project.name), [...r.json.cards.map((x: any) => x.project.name)].sort(), 'projects by name');
}

// Filters.
assert.deepEqual(await ids('?holder=person'), [mine.id, handed.id].sort());
assert.deepEqual(await ids('?scope=all&holder=person'), [mine.id, handed.id, done.id].sort());
assert.deepEqual(await ids('?scope=all&holder=ov-ada'), [agents.id]);
assert.deepEqual(await ids('?scope=all&project=beta'), [starred.id, plain.id, handed.id, rev.id].sort());
assert.deepEqual(await ids('?scope=all&tag=admin'), [mine.id]);
assert.deepEqual(await ids('?scope=all&column=ready'), [agents.id, handed.id].sort());
assert.deepEqual(await ids('?scope=all&due=overdue'), [mine.id]);
assert.deepEqual(await ids('?scope=all&due=today'), [plain.id]);
assert.deepEqual(await ids('?scope=all&due=week'), [agents.id, plain.id].sort());
assert.deepEqual(await ids('?due=week'), [], 'filters narrow the default scope');
assert.equal((await req('GET', '/cards?due=tomorrow')).status, 400);
assert.equal((await req('GET', '/cards?scope=mine')).status, 400);
// GET /cards/:id still works.
assert.equal((await req('GET', `/cards/${mine.id}`)).json.project, 'alpha');

// ── card_list without a project ────────────────────────────────────
{
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => setTimeout(r, 50));
  process.env.SOMORA_HOST = '127.0.0.1';
  process.env.SOMORA_PORT = String((server.address() as AddressInfo).port);
  delete process.env.SOMORA_TLS;
  const { cardList } = await import('../../tools/cards/tools.ts');
  try {
    const ctx = { config, agent: 'ov-bo', session: 'chat-9' } as never;
    type Listed = { scope: string; total: number; project?: string; cards: Array<Record<string, unknown>> };
    const all = (await cardList.handler({}, ctx)) as Listed;
    assert.equal(all.scope, 'default');
    assert.deepEqual(all.cards.map((c) => c.id).sort(), [mine.id, starred.id, shown.id, handed.id, rev.id].sort());
    const row = all.cards.find((c) => c.id === handed.id)!;
    assert.deepEqual({ project: row.project, holder: row.holder, state: row.state, checklist: row.checklist }, { project: 'beta', holder: 'person', state: 'yours', checklist: '0/2' });
    const person = (await cardList.handler({ holder: 'person', due: 'overdue' }, ctx)) as Listed;
    assert.deepEqual(person.cards.map((c) => c.id), [mine.id]);
    const tagged = (await cardList.handler({ scope: 'all', tag: 'code', column: 'ready' }, ctx)) as Listed;
    assert.deepEqual(tagged.cards.map((c) => c.id), [agents.id]);
    // With a project: the board as before; with a due date, through the overview.
    const board = (await cardList.handler({ project: 'beta' }, ctx)) as Listed & { prefix: string };
    assert.equal(board.cards.length, 4);
    assert.equal(board.cards[0]!.project, undefined, 'the board does not repeat its project');
    const dueToday = (await cardList.handler({ project: 'beta', due: 'today' }, ctx)) as Listed;
    assert.deepEqual({ project: dueToday.project, scope: dueToday.scope, ids: dueToday.cards.map((c) => c.id) }, { project: 'beta', scope: 'all', ids: [plain.id] });
    const holdBoard = (await cardList.handler({ project: 'beta', holder: 'person' }, ctx)) as Listed;
    assert.deepEqual(holdBoard.cards.map((c) => c.id), [handed.id]);
  } finally {
    server.close();
  }
}

console.log('overview.test: ok');
process.exit(0);
