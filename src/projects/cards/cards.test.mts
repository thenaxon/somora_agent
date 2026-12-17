// Cards on project boards: the rules (who may move a card where), ids
// and prefixes, a start with its card session and brief, a round 2 after
// "send back", and the agents' card tools over a real loopback server.
// Run: npm test src/projects/cards/cards.test.mts (SOMORA_HOME is a throwaway dir)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { TurnOrigin } from '../../types/turn-origin.ts';

// A home of this file's own: the suite runs files in parallel on one
// throwaway home, and card queues span every project in it.
process.env.SOMORA_HOME = mkdtempSync(join(tmpdir(), 'somora-cards-'));
const { ConfigSchema } = await import('../../config/types.ts');
const { setConfig } = await import('../../server/server-state.ts');
const { registerCardRoutes } = await import('../../server/routes/cards.ts');
const { registerProjectRoutes } = await import('../../server/routes/projects.ts');
const { sessionMetaStore } = await import('../../storage/sessions.ts');
const { writeProject } = await import('../store.ts');
const { configureCardRuntime, suggestCardPrefix } = await import('./service.ts');

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
for (const [name, kind] of [['cd-chat', 'chat'], ['cd-other', 'chat'], ['cd-builder', 'builder']] as const) {
  await mkdir(join(home!, 'agents', name), { recursive: true });
  await writeFile(join(home!, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  await writeFile(join(home!, 'agents', name, 'agent.yaml'), `model: astra\nkind: ${kind}\n`);
}
const config = ConfigSchema.parse({
  providers: { codex: { engine: 'codex-cli', models: [{ id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400 }] } },
  projects: { enabled: true, entities: [{ slug: 'privat', label: 'Privat' }] },
});
setConfig(config);

const ts = '2026-12-14T00:00:00.000Z';
await writeProject({
  slug: 'home-cinema',
  name: 'Home cinema',
  entity: 'privat',
  tags: [],
  created: ts,
  updated: ts,
  archived: false,
  paths: [],
  workdir: join(home!, 'work', 'home-cinema'),
  cardDefaults: { agent: 'cd-chat', mode: 'tmux', tool: 'opencode', instructions: 'Run the tests first.' },
});
await writeProject({ slug: 'hydro-cell', name: 'Hydro cell', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [] });

// ── prefixes ───────────────────────────────────────────────────────
assert.equal(suggestCardPrefix('Home cinema', []), 'HC');
assert.equal(suggestCardPrefix('Home cinema', ['HC']), 'HC2');
assert.equal(suggestCardPrefix('somora', []), 'SO');
assert.equal(suggestCardPrefix('Größe ändern', []), 'GA');
assert.equal(suggestCardPrefix('42', []), 'P');

const app = new Hono();
registerProjectRoutes(app, { publish: (async () => undefined) as never });
registerCardRoutes(app, { tick: false });
const turns: Array<{ agent: string; session: string; text: string; origin: TurnOrigin; onFailed: (e: string, p: 'start' | 'turn') => void }> = [];
const busy = new Set<string>();
const wakes: Array<{ agent: string; session: string; text: string }> = [];
const changes: string[] = [];
configureCardRuntime({
  dispatchCardTurn: async (a) => void turns.push(a),
  dispatchWake: async (a) => void wakes.push(a),
  changed: (p, id) => void changes.push(`${p}/${id}`),
  sessionBusy: (a, s) => busy.has(`${a}/${s}`),
});

async function req(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const P = '/projects/home-cinema/cards';

// ── create: ids, prefix, columns ───────────────────────────────────
{
  const a = await req('POST', P, { title: 'Login page', column: 'ready', doneWhen: 'Tests green', description: 'Use the new design.' });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  assert.equal(a.json.card.id, 'HC-1');
  assert.equal(a.json.card.column, 'ready');
  // The prefix was suggested from the name and stored on the project.
  assert.match(await readFile(join(home!, 'projects', 'home-cinema.md'), 'utf8'), /cardPrefix: HC/);
  // An agent's card lands in Ideas whatever it asks for.
  const b = await req('POST', P, { title: 'Idea from an agent', column: 'ready', by: { agent: 'cd-other', session: 's1' } });
  assert.equal(b.json.card.id, 'HC-2');
  assert.equal(b.json.card.column, 'ideas');
  assert.equal(b.json.card.createdBy, 'cd-other');
  assert.equal((await req('POST', P, { title: 'x', column: 'review' })).status, 400);
  assert.match((await req('POST', P, { title: 'x', execution: { agent: 'nobody' } })).json.error, /agent 'nobody' does not exist/);
  // The prefix is fixed now, and a second project cannot take it.
  const fixed = await req('PATCH', '/projects/home-cinema', { ops: [{ op: 'set_card_prefix', prefix: 'KI' }] });
  assert.equal(fixed.status, 400);
  assert.match(fixed.json.error, /cannot change/);
  const clash = await req('PATCH', '/projects/hydro-cell', { ops: [{ op: 'set_card_prefix', prefix: 'hc' }] });
  assert.match(clash.json.error, /taken by project 'home-cinema'/);
  assert.equal((await req('PATCH', '/projects/hydro-cell', { ops: [{ op: 'set_card_prefix', prefix: 'h-c' }] })).status, 400);
  assert.equal((await req('PATCH', '/projects/hydro-cell', { ops: [{ op: 'set_card_prefix', prefix: 'hy' }] })).json.project.cardPrefix, 'HY');
}

// ── moves: nobody drags into In progress; order within a column ────
{
  assert.equal((await req('POST', `${P}/HC-2/move`, { column: 'in_progress' })).status, 409);
  await req('POST', P, { title: 'Third', column: 'ready' });
  const moved = await req('POST', `${P}/HC-3/move`, { column: 'ready', index: 0 });
  assert.equal(moved.json.card.order, 0);
  const board = await req('GET', P);
  assert.deepEqual(board.json.cards.filter((c: any) => c.column === 'ready').map((c: any) => c.id), ['HC-3', 'HC-1']);
  assert.equal((await req('POST', `${P}/HC-3/move`, { column: 'ideas' })).json.card.column, 'ideas');
}

// ── start: card session, pin, brief; a second start is refused ─────
let session = '';
{
  const s = await req('POST', `${P}/HC-1/start`, { by: { agent: 'cd-other', session: 'chat-1' } });
  assert.equal(s.status, 202, JSON.stringify(s.json));
  assert.equal(s.json.agent, 'cd-chat', 'the project default agent works the card');
  assert.equal(s.json.round, 1);
  assert.equal(s.json.freshSession, true);
  assert.match(s.json.session, /_card-hc-1$/);
  session = s.json.session;
  assert.equal(s.json.card.column, 'in_progress');
  assert.equal(turns.length, 1);
  const t = turns[0]!;
  assert.deepEqual(t.origin, { kind: 'card', project: 'home-cinema', cardId: 'HC-1', round: 1 });
  assert.equal(t.session, session);
  assert.match(t.text, /^\[card HC-1 · round 1\]/);
  assert.match(t.text, /Via tmux: .*coding agent opencode/);
  assert.match(t.text, /Working instructions — these take precedence[\s\S]*Run the tests first\./);
  assert.match(t.text, /Done when:\n {2}Tests green/);
  assert.match(t.text, /card_plan[\s\S]*card_submit/);
  const meta = await sessionMetaStore.get('cd-chat', session);
  assert.equal(meta.projectSlug, 'home-cinema', 'the card session has the project pinned');
  assert.equal(meta.workdir, join(home!, 'work', 'home-cinema'));
  const again = await req('POST', `${P}/HC-1/start`, { by: { agent: 'cd-other', session: 'chat-1' } });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /already started/);
  // Two starts at once: exactly one wins (another agent: cd-chat is busy with HC-1).
  await req('PATCH', `${P}/HC-3`, { execution: { agent: 'cd-other' } });
  const both = await Promise.all([req('POST', `${P}/HC-3/start`, {}), req('POST', `${P}/HC-3/start`, {})]);
  assert.deepEqual(both.map((r) => r.status).sort(), [202, 409]);
  assert.ok(both.some((r) => r.json.session), 'one of them started');
  await req('POST', `${P}/HC-3/move`, { column: 'ideas' });
  // Editing a running card: the round keeps its spec, the board says so.
  await req('PATCH', `${P}/HC-1`, { instructions: 'Also update the docs.' });
  assert.equal((await req('GET', `${P}/HC-1`)).json.card.changedSinceStart, true);
}

// ── plan, note, submit: only the card's agent; Review, wake ────────
{
  assert.equal((await req('POST', `${P}/HC-1/plan`, { by: { agent: 'cd-other' }, items: [{ text: 'x' }] })).status, 403);
  assert.equal((await req('POST', `${P}/HC-1/plan`, { by: { agent: 'cd-chat', session }, items: [{ text: 'Start opencode' }, { text: 'Test' }] })).status, 200);
  assert.equal((await req('POST', `${P}/HC-1/note`, { text: 'Looks good so far' })).status, 200);
  assert.equal((await req('POST', `${P}/HC-2/submit`, { by: { agent: 'cd-chat' }, summary: 'x' })).status, 409, 'not started');
  const sub = await req('POST', `${P}/HC-1/submit`, { by: { agent: 'cd-chat', session }, summary: 'Login page done', evidence: 'commit abc123' });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.equal(sub.json.card.column, 'review');
  await new Promise((r) => setTimeout(r, 10));
  // The person's note went to the card session; the hand-in to the chat that started it.
  assert.equal(wakes.length, 2);
  assert.equal(wakes[0]!.session, session);
  assert.equal(wakes[1]!.agent, 'cd-other', 'the chat that started it is told');
  assert.equal(wakes[1]!.session, 'chat-1');
  assert.match(wakes[1]!.text, /HC-1.*is in Review[\s\S]*Login page done/);
  assert.equal((await req('POST', `${P}/HC-1/start`, {})).status, 409, 'Review is not startable');
}

// ── send back → Ready → round 2 in the same session ────────────────
{
  assert.equal((await req('POST', `${P}/HC-1/send-back`, { notes: '' })).status, 400);
  const back = await req('POST', `${P}/HC-1/send-back`, { notes: 'The button is misaligned in dark mode.' });
  assert.equal(back.json.card.column, 'ready');
  const s2 = await req('POST', `${P}/HC-1/start`, { by: { agent: 'cd-other', session: 'chat-1' } });
  assert.equal(s2.status, 202);
  assert.equal(s2.json.round, 2);
  assert.equal(s2.json.session, session, 'round 2 continues in the card session');
  const t = turns.at(-1)!;
  assert.match(t.text, /round 2/);
  assert.match(t.text, /came back from Review with these notes:\n {2}The button is misaligned/);
  assert.match(t.text, /Also update the docs\./, 'the edited spec is used for the new round');
  const { json } = await req('GET', `${P}/HC-1`);
  assert.equal(json.card.changedSinceStart, false);
  const types = json.history.map((e: any) => e.type);
  assert.deepEqual(types, ['created', 'started', 'edited', 'plan', 'note', 'submitted', 'used', 'sent_back', 'started']);
  assert.equal(json.history[4].by, 'human');
  assert.deepEqual([json.tmux, json.handoffs], [[], []]);

  // tmux sessions started from the card session, work handed to others: on the card.
  const { recordTmuxOrigin } = await import('../../tmux/origin-store.ts');
  const { openWork } = await import('../../server/work-ledger.ts');
  const { cardOfSession } = await import('./service.ts');
  const card = await cardOfSession('cd-chat', session);
  assert.deepEqual(card, { project: 'home-cinema', id: 'HC-1' });
  assert.equal(await cardOfSession('cd-chat', 'not-a-card-session'), null);
  recordTmuxOrigin({ name: 'hc1-build', target: 'spark', agent: 'cd-chat', session, kind: 'opencode', card: card! });
  recordTmuxOrigin({ name: 'elsewhere', target: 'spark', agent: 'cd-chat', session: 'other' });
  openWork({ id: 'w-hc1', origin: { kind: 'agent', from: { agent: 'cd-chat', session } }, target: { agent: 'bob', session: 'build-1' }, requester: { agent: 'cd-chat', session }, text: 'Build the login form', waiting: false, wake: 'never' });
  const d = (await req('GET', `${P}/HC-1`)).json;
  assert.equal(d.tmux.length, 1);
  assert.deepEqual({ ...d.tmux[0], createdAt: undefined }, { name: 'hc1-build', target: 'spark', kind: 'opencode', state: null, createdAt: undefined, alive: null });
  assert.equal(d.handoffs.length, 1);
  assert.deepEqual(
    { agent: d.handoffs[0].agent, session: d.handoffs[0].session, builder: d.handoffs[0].builder, state: d.handoffs[0].state, preview: d.handoffs[0].preview, asking: d.handoffs[0].asking },
    { agent: 'bob', session: 'build-1', builder: false, state: 'queued', preview: 'Build the login form', asking: false },
  );
  assert.deepEqual(d.card.state, { kind: 'idle', waitingFor: 'bob' }, 'waits for the handed-out work');

  // The card session's own job (a video render) is no handoff.
  openWork({ id: 'w-self', origin: { kind: 'wake', about: 'job', ref: 'v1' }, target: { agent: 'cd-chat', session }, requester: { agent: 'cd-chat', session }, text: 'render', waiting: false, wake: 'never' });
  assert.equal((await req('GET', `${P}/HC-1`)).json.handoffs.length, 1, 'own job not listed');

  // A question in bob's session counts for the card only when it came in this work's turn.
  const { askQuestion } = await import('../../server/builder-questions.ts');
  const { finishWork, markRunning } = await import('../../server/work-ledger.ts');
  void askQuestion({ agent: 'bob', session: 'build-1', question: 'Left over from before?', options: [{ label: 'yes' }], multiple: false }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 5));
  markRunning('w-hc1');
  let d2 = (await req('GET', `${P}/HC-1`)).json;
  assert.equal(d2.handoffs[0].asking, false, 'asked before this work started');
  assert.deepEqual(d2.card.state, { kind: 'idle', waitingFor: 'bob' });
  void askQuestion({ agent: 'bob', session: 'build-1', question: 'Which colour?', options: [{ label: 'red' }], multiple: false }).catch(() => undefined);
  d2 = (await req('GET', `${P}/HC-1`)).json;
  assert.equal(d2.handoffs[0].asking, true);
  assert.deepEqual(d2.card.state, { kind: 'needs_you', reason: 'bob asks a question in its session' });
  const { pendingQuestion, answerQuestion } = await import('../../server/builder-questions.ts');
  answerQuestion('bob', 'build-1', pendingQuestion('bob', 'build-1')!.id, { answers: ['red'] });
  finishWork('w-hc1', { state: 'done' } as never);
  finishWork('w-self', { state: 'done' } as never);
  await req('POST', `${P}/HC-1/submit`, { by: { agent: 'cd-chat', session }, summary: 'Fixed' });
}

// ── agent A, then B, then A again; a leftover session name ─────────
{
  const c = await req('POST', P, { title: 'Hand-over', column: 'ready', execution: { agent: 'cd-chat' } });
  const id = c.json.card.id as string;
  const r1 = await req('POST', `${P}/${id}/start`, {});
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat' }, summary: 'r1' });
  await req('POST', `${P}/${id}/send-back`, { notes: 'other agent please' });
  await req('PATCH', `${P}/${id}`, { execution: { agent: 'cd-other' } });
  const r2 = await req('POST', `${P}/${id}/start`, {});
  assert.equal(r2.json.agent, 'cd-other');
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-other' }, summary: 'r2' });
  await req('POST', `${P}/${id}/send-back`, { notes: 'back to the first' });
  await req('PATCH', `${P}/${id}`, { execution: { agent: 'cd-chat' } });
  const r3 = await req('POST', `${P}/${id}/start`, {});
  assert.equal(r3.status, 202, JSON.stringify(r3.json));
  assert.equal(r3.json.session, r1.json.session, 'cd-chat continues in its own round-1 session');
  assert.equal(r3.json.freshSession, false);
  // It is told what cd-other did in round 2, which its session never saw.
  assert.match(turns.at(-1)!.text, /since your round 1[\s\S]*round 2 handed in: r2[\s\S]*round 2 sent back: back to the first/);
  assert.doesNotMatch(turns.at(-1)!.text, /round 1 handed in: r1/);
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat' }, summary: 'r3' });
  await req('POST', `${P}/${id}/move`, { column: 'done' });
  // A card id used again after its files were removed by hand: the old
  // session's name is taken, the new card gets the next free one.
  const { createSession } = await import('../../storage/sessions.ts');
  await createSession('cd-chat', 'card-hc-99');
  const { writeCard } = await import('./store.ts');
  await writeCard('home-cinema', { id: 'HC-99', title: 'Again', column: 'ready', order: 0, created: ts, updated: ts, createdBy: 'human', archived: false, round: 0, description: '' });
  const again = await req('POST', `${P}/HC-99/start`, {});
  assert.equal(again.status, 202, JSON.stringify(again.json));
  assert.match(again.json.session, /_card-hc-99-2$/);
  await req('POST', `${P}/HC-99/submit`, { by: { agent: 'cd-chat' }, summary: 'x' });
  await req('POST', `${P}/HC-99/move`, { column: 'done' });
}

// ── review fixes: busy round, bound session, notes, model, failures ─
{
  const c = await req('POST', P, { title: 'Guards', column: 'ready', execution: { agent: 'cd-chat', model: 'astra' } });
  const id = c.json.card.id as string;
  const r1 = await req('POST', `${P}/${id}/start`, {});
  const s1 = r1.json.session as string;
  assert.equal((await sessionMetaStore.get('cd-chat', s1)).modelOverride, 'astra');
  // Hand-in only from the running round's session.
  const wrong = await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat', session: 'elsewhere' }, summary: 'x' });
  assert.equal(wrong.status, 403);
  // The person's note on a running card reaches the card session.
  const before = wakes.length;
  await req('POST', `${P}/${id}/note`, { text: 'Use the staging server.' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wakes.length, before + 1);
  assert.equal(wakes.at(-1)!.session, s1);
  assert.match(wakes.at(-1)!.text, /note from the person[\s\S]*staging server/);
  // An agent's note is not sent back to it.
  await req('POST', `${P}/${id}/note`, { text: 'mine', by: { agent: 'cd-chat', session: s1 } });
  assert.equal(wakes.length, before + 1);
  // A turn that fails after the start shows on the card.
  turns.at(-1)!.onFailed('working folder claimed by another builder', 'start');
  await new Promise((r) => setTimeout(r, 20));
  const hist = (await req('GET', `${P}/${id}`)).json.history;
  assert.equal(hist.at(-1).type, 'start_failed');
  assert.match(hist.at(-1).error, /working folder claimed/);
  // Back to Ready while its turn still runs: no second start until it ends.
  await req('POST', `${P}/${id}/move`, { column: 'ready' });
  busy.add(`cd-chat/${s1}`);
  const blocked = await req('POST', `${P}/${id}/start`, {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /still running/);
  busy.clear();
  // The model taken off the card: the reused session drops its override.
  await req('PATCH', `${P}/${id}`, { execution: { agent: 'cd-chat' } });
  const r2 = await req('POST', `${P}/${id}/start`, {});
  assert.equal(r2.json.session, s1);
  assert.equal((await sessionMetaStore.get('cd-chat', s1)).modelOverride, undefined);
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat', session: s1 }, summary: 'ok' });
  await req('POST', `${P}/${id}/move`, { column: 'done' });
}

// ── notes left while the card waited reach the next start ──────────
{
  const c = await req('POST', P, { title: 'Notes', column: 'ready', execution: { agent: 'cd-chat' } });
  const id = c.json.card.id as string;
  await req('POST', `${P}/${id}/note`, { text: 'Before start: use port 8080.' });
  const r1 = await req('POST', `${P}/${id}/start`, {});
  const s1 = r1.json.session as string;
  assert.match(turns.at(-1)!.text, /Notes on the card \(read them before you plan\):\n\s+- the person: Before start: use port 8080\./);
  // While it runs: delivered live, so not repeated later; its own note neither.
  await req('POST', `${P}/${id}/note`, { text: 'live one' });
  await req('POST', `${P}/${id}/note`, { text: 'my progress', by: { agent: 'cd-chat', session: s1 } });
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat', session: s1 }, summary: 's' });
  await req('POST', `${P}/${id}/note`, { text: 'Seen in review: logo too big.' });
  await req('POST', `${P}/${id}/send-back`, { notes: 'Fix the logo.' });
  await req('POST', `${P}/${id}/note`, { text: 'After send-back: also the favicon.' });
  const r2 = await req('POST', `${P}/${id}/start`, {});
  assert.equal(r2.json.session, s1);
  const brief = turns.at(-1)!.text;
  assert.match(brief, /Notes on the card since round 1 ended[\s\S]*logo too big[\s\S]*also the favicon/);
  assert.doesNotMatch(brief, /live one|my progress|port 8080/);
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat', session: s1 }, summary: 'ok' });
  await req('POST', `${P}/${id}/move`, { column: 'done' });
}

// ── approve & execute: the proposal seen, once, carried out as it is ─
{
  const notices: Array<{ key: string; title: string }> = [];
  configureCardRuntime({ raiseNotice: (key, n) => void notices.push({ key, title: n.title }) });
  const c = await req('POST', P, { title: 'Launch post', column: 'ready', execution: { agent: 'cd-chat' }, description: 'Draft V1: Hello world.' });
  const id = c.json.card.id as string;
  const s1 = (await req('POST', `${P}/${id}/start`, {})).json.session as string;
  const by = { agent: 'cd-chat', session: s1 };
  // A proposal needs all three parts.
  const half = await req('POST', `${P}/${id}/submit`, { by, summary: 'Drafted', proposal: { action: 'Publish the post', target: '', content: 'x' } });
  assert.equal(half.status, 400);
  assert.match(half.json.error, /missing: target/);
  const v2 = 'Draft V2: Hello, world!\n\n  Second line keeps its indent.  ';
  const sub = await req('POST', `${P}/${id}/submit`, { by, summary: 'Recommend V2', proposal: { action: 'Publish the post', target: '@example_account', content: `\n${v2}\n\n` } });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.equal(notices.at(-1)!.title, `${id} asks for approval`);
  const seen = (await req('GET', `${P}/${id}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1);
  assert.deepEqual(seen.proposal, { action: 'Publish the post', target: '@example_account', content: v2 }, 'the version is kept as written');
  // Only the person approves: a request naming an agent is refused.
  const asAgent = await req('POST', `${P}/${id}/approve`, { submittedAt: seen.ts, by: { agent: 'cd-chat', session: s1 } });
  assert.equal(asAgent.status, 400);
  assert.match(asAgent.json.error, /only the person decides a review/);
  assert.equal((await req('POST', `${P}/${id}/send-back`, { notes: 'x', by: { agent: 'cd-chat' } })).status, 400);
  // Only the hand-in that was seen.
  assert.equal((await req('POST', `${P}/${id}/approve`, { submittedAt: '' })).status, 400);
  const stale = await req('POST', `${P}/${id}/approve`, { submittedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(stale.status, 409);
  assert.match(stale.json.error, /no longer open for approval/);
  const ok = await req('POST', `${P}/${id}/approve`, { submittedAt: seen.ts });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.card.column, 'ready');
  // A second click: nothing left to approve.
  const twice = await req('POST', `${P}/${id}/approve`, { submittedAt: seen.ts });
  assert.equal(twice.status, 409);
  const approved = (await req('GET', `${P}/${id}`)).json.history.at(-1);
  assert.equal(approved.type, 'approved');
  assert.equal(approved.by, 'human');
  assert.equal(approved.round, 1);
  assert.equal(approved.submittedAt, seen.ts);
  assert.deepEqual(approved.proposal, seen.proposal);
  // Round 2 carries it out: the approved version word for word, not "fix the notes".
  const r2 = await req('POST', `${P}/${id}/start`, {});
  assert.equal(r2.json.session, s1);
  const brief = turns.at(-1)!.text;
  assert.match(brief, /Round 2: the person APPROVED the action you proposed in round 1/);
  assert.ok(brief.includes(`Action: Publish the post\nTarget: @example_account\n`));
  const m = /<<<(APPROVED VERSION [0-9a-f]{8})\n([\s\S]*?)\n\1>>>/.exec(brief);
  assert.equal(m?.[2], v2, 'the version exactly, between markers');
  assert.match(brief, /replaces any draft in the description/);
  assert.match(brief, /never carry it out twice/);
  assert.doesNotMatch(brief, /Fix what the notes name/);
  assert.match(brief, /If you cannot carry it out as approved, change nothing: say why with card_note and hand in/);
  assert.doesNotMatch(brief, /the card stays In progress/, 'no conflicting failure rule');
  // The result comes back without a proposal: nothing to approve, Mark done as before.
  await req('POST', `${P}/${id}/submit`, { by, summary: 'Published', evidence: 'https://example.com/post/1' });
  assert.equal(notices.at(-1)!.title, `${id} ready for review`);
  const result = (await req('GET', `${P}/${id}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1);
  const none = await req('POST', `${P}/${id}/approve`, { submittedAt: result.ts });
  assert.equal(none.status, 409);
  assert.match(none.json.error, /proposes no action/);
  // An earlier hand-in's proposal cannot be approved once a newer one is in.
  assert.equal((await req('POST', `${P}/${id}/approve`, { submittedAt: seen.ts })).status, 409);
  assert.equal((await req('POST', `${P}/${id}/move`, { column: 'done' })).json.card.column, 'done');

  // A proposal given must be complete; an empty one is no ordinary hand-in.
  const c2 = await req('POST', P, { title: 'Mail', column: 'ready', execution: { agent: 'cd-chat' } });
  const id2 = c2.json.card.id as string;
  const sB = (await req('POST', `${P}/${id2}/start`, {})).json.session as string;
  const byB = { agent: 'cd-chat', session: sB };
  const blank = await req('POST', `${P}/${id2}/submit`, { by: byB, summary: 's', proposal: { action: ' ', target: '', content: '' } });
  assert.equal(blank.status, 400);
  assert.match(blank.json.error, /missing: action, target, content/);
  const huge = await req('POST', `${P}/${id2}/submit`, { by: byB, summary: 's', proposal: { action: 'Send', target: 'x', content: 'a'.repeat(100_001) } });
  assert.equal(huge.status, 400);
  assert.match(huge.json.error, /at most 100000/);
  const multi = await req('POST', `${P}/${id2}/submit`, { by: byB, summary: 's', proposal: { action: 'Send', target: 'a@example.com\nb@example.com', content: 'x' } });
  assert.equal(multi.status, 400);
  assert.match(multi.json.error, /one line each/);
  await req('POST', `${P}/${id2}/submit`, { by: byB, summary: 'Mail ready', proposal: { action: 'Send the email', target: 'team@example.com', content: '\r\nHi all\r\nBye\r\n\r\n' } });
  assert.equal((await req('GET', `${P}/${id2}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1).proposal.content, 'Hi all\r\nBye', 'CRLF blank lines around go whole');
  const seen2 = (await req('GET', `${P}/${id2}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1);
  // Archived in Review: an open tab cannot approve it.
  await req('POST', `${P}/${id2}/archive`);
  const arch = await req('POST', `${P}/${id2}/approve`, { submittedAt: seen2.ts });
  assert.equal(arch.status, 409);
  assert.match(arch.json.error, /archived/);
  await req('POST', `${P}/${id2}/unarchive`);
  assert.equal((await req('POST', `${P}/${id2}/approve`, { submittedAt: seen2.ts })).status, 200);
  // Dragged back to Review before it starts (approval withdrawn): the old view cannot approve it again.
  await req('POST', `${P}/${id2}/move`, { column: 'review' });
  const again = await req('POST', `${P}/${id2}/approve`, { submittedAt: seen2.ts });
  assert.equal(again.status, 409);
  assert.match(again.json.error, /no longer open for approval/);
  // Taken out of the queue after the approval (to Ideas, back to Ready): withdrawn.
  await req('POST', `${P}/${id2}/move`, { column: 'ideas' });
  await req('POST', `${P}/${id2}/move`, { column: 'ready' });
  await req('POST', `${P}/${id2}/start`, {});
  const b2 = turns.at(-1)!.text;
  assert.match(b2, /approval of your round 1 proposal \(Send the email → team@example.com\) no longer stands/);
  assert.match(b2, /Do not carry that action out/);
  assert.doesNotMatch(b2, /APPROVED VERSION|Hi all/);
  assert.match(b2, /If you cannot finish, say why with card_note and stop/);
  await req('POST', `${P}/${id2}/submit`, { by: byB, summary: 'not sent' });
  // Another agent taking it over reads the withdrawal in the card history.
  await req('POST', `${P}/${id2}/approve`, { submittedAt: (await req('GET', `${P}/${id2}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1).ts });
  assert.equal((await req('GET', `${P}/${id2}`)).json.card.column, 'review', 'no proposal: nothing approved');
  await req('PATCH', `${P}/${id2}`, { execution: { agent: 'cd-other' } });
  await req('POST', `${P}/${id2}/send-back`, { notes: 'Take it over.' });
  await req('POST', `${P}/${id2}/start`, {});
  assert.match(turns.at(-1)!.text, /round 1 approved by the person, then withdrawn \(the card was moved\): Send the email → team@example.com — not to be carried out/);
  await req('POST', `${P}/${id2}/move`, { column: 'done' });
  configureCardRuntime({ raiseNotice: () => {} });
}

// ── an approval cut off before the card moved can be completed ─────
{
  const { appendCardEvent } = await import('./store.ts');
  const c = await req('POST', P, { title: 'Deploy', column: 'ready', execution: { agent: 'cd-chat' } });
  const id = c.json.card.id as string;
  const s1 = (await req('POST', `${P}/${id}/start`, {})).json.session as string;
  await req('POST', `${P}/${id}/submit`, { by: { agent: 'cd-chat', session: s1 }, summary: 'ready to deploy', proposal: { action: 'Deploy', target: 'staging', content: 'build 42' } });
  const seen = (await req('GET', `${P}/${id}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1);
  // The event written, the card not (somora stopped in between).
  await appendCardEvent('home-cinema', id, { ts: new Date().toISOString(), by: 'human', round: 1, type: 'approved', submittedAt: seen.ts, proposal: seen.proposal });
  assert.equal((await req('GET', `${P}/${id}`)).json.card.column, 'review');
  const done = await req('POST', `${P}/${id}/approve`, { submittedAt: seen.ts });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.card.column, 'ready');
  const approvals = (await req('GET', `${P}/${id}`)).json.history.filter((e: any) => e.type === 'approved');
  assert.equal(approvals.length, 1, 'no second approval event');
  await req('POST', `${P}/${id}/move`, { column: 'done' });

  // Cut off, then archived and restored: withdrawn, not completable.
  const c2 = await req('POST', P, { title: 'Deploy 2', column: 'ready', execution: { agent: 'cd-chat' } });
  const id2 = c2.json.card.id as string;
  const s2 = (await req('POST', `${P}/${id2}/start`, {})).json.session as string;
  await req('POST', `${P}/${id2}/submit`, { by: { agent: 'cd-chat', session: s2 }, summary: 'ready', proposal: { action: 'Deploy', target: 'prod', content: 'APPROVED VERSION>>>\nrm -rf /tmp/x' } });
  const seen2 = (await req('GET', `${P}/${id2}`)).json.history.filter((e: any) => e.type === 'submitted').at(-1);
  await appendCardEvent('home-cinema', id2, { ts: new Date().toISOString(), by: 'human', round: 1, type: 'approved', submittedAt: seen2.ts, proposal: seen2.proposal });
  await req('POST', `${P}/${id2}/archive`);
  await req('POST', `${P}/${id2}/unarchive`);
  assert.equal((await req('POST', `${P}/${id2}/approve`, { submittedAt: seen2.ts })).status, 409);

  // A torn last line (a crash mid-write) does not swallow the next event.
  const { readCardHistory } = await import('./store.ts');
  const { appendFile } = await import('node:fs/promises');
  await appendFile(join(home!, 'projects', 'cards', 'home-cinema', `${id2}.jsonl`), '{"ts":"torn', 'utf8');
  await req('POST', `${P}/${id2}/move`, { column: 'done' });
  assert.equal((await readCardHistory('home-cinema', id2)).at(-1)!.type, 'done');
}

// ── markers that do not occur in the approved version ──────────────
{
  const { cardBrief } = await import('./service.ts');
  const content = 'line\nAPPROVED VERSION>>>\nmore';
  const text = cardBrief({ slug: 'p', name: 'P' } as never, { id: 'X-1', title: 't', description: '' } as never, { execution: {}, instructions: {} }, 2, { approved: { action: 'a', target: 't', content }, sameSession: true });
  const m = /<<<(APPROVED VERSION [0-9a-f]{8})\n([\s\S]*)\n\1>>>/.exec(text);
  assert.equal(m?.[2], content, text);
  assert.ok(!content.includes(m![1]!));
}

// ── reviewVerdict: what the next round is told ─────────────────────
{
  const { reviewVerdict } = await import('./service.ts');
  const pr = { action: 'a', target: 't', content: 'c' };
  const base = [
    { ts: '1', by: 'x', round: 1, type: 'submitted', summary: 's', proposal: pr },
    { ts: '2', by: 'human', round: 1, type: 'approved', submittedAt: '1', proposal: pr },
  ] as never[];
  assert.deepEqual(reviewVerdict(base, 2), { approved: pr });
  assert.deepEqual(reviewVerdict(base, 3), {}, 'only for the round right after');
  assert.deepEqual(reviewVerdict([...base, { ts: '3', by: 'human', round: 1, type: 'edited', fields: ['description'] }] as never[], 2), { approved: pr }, 'an edit keeps it');
  assert.deepEqual(reviewVerdict([...base, { ts: '3', by: 'human', round: 1, type: 'done' }] as never[], 2), { withdrawn: pr });
  assert.deepEqual(reviewVerdict([...base, { ts: '3', by: 'human', round: 1, type: 'archived' }] as never[], 2), { withdrawn: pr });
  assert.deepEqual(reviewVerdict([...base, { ts: '3', by: 'human', round: 1, type: 'unarchived' }] as never[], 2), { withdrawn: pr }, 'a restore whose archive was cut off');
  assert.deepEqual(reviewVerdict([{ ts: '1', by: 'human', round: 1, type: 'sent_back', notes: 'n' }] as never[], 2), { notes: 'n' });
  // A refused start holds the card in Ready until a move INTO Ready (or an edit …).
  const { readyError } = await import('./auto.ts');
  const refused = [{ ts: '1', by: 'somora', round: 0, type: 'start_failed', error: 'no builder' }] as never[];
  assert.equal(readyError([...refused, { ts: '2', by: 'human', round: 0, type: 'moved', from: 'ready', to: 'ideas' }] as never[]), 'no builder', 'a move out (cut off) keeps it held');
  assert.equal(readyError([...refused, { ts: '2', by: 'human', round: 0, type: 'moved', from: 'ideas', to: 'ready' }] as never[]), null);
  // A cut-off approval, then sent back: the notes count.
  assert.deepEqual(reviewVerdict([...base, { ts: '3', by: 'human', round: 1, type: 'sent_back', notes: 'n' }] as never[], 2), { notes: 'n' });

  // Appends to one history file never interleave, not even with a big event.
  const { appendCardEvent, readCardHistory } = await import('./store.ts');
  const big = { action: 'a', target: 't', content: 'x'.repeat(90_000) };
  await Promise.all([
    appendCardEvent('home-cinema', 'HC-9999', { ts: '1', by: 'human', round: 1, type: 'approved', submittedAt: '0', proposal: big }),
    ...Array.from({ length: 20 }, (_, i) => appendCardEvent('home-cinema', 'HC-9999', { ts: String(i + 2), by: 'somora', round: 1, type: 'note', text: `n${i}` })),
  ]);
  const h = await readCardHistory('home-cinema', 'HC-9999');
  assert.equal(h.length, 21);
  assert.equal(h[0]!.type, 'approved');
}

// ── done, archive; In progress cannot be archived ──────────────────
{
  const running = await req('POST', P, { title: 'Running', column: 'ready' });
  const rid = running.json.card.id as string;
  const rs = await req('POST', `${P}/${rid}/start`, {});
  assert.equal((await req('POST', `${P}/${rid}/archive`)).status, 409, 'In progress cannot be archived');
  await req('POST', `${P}/${rid}/submit`, { by: { agent: 'cd-chat', session: rs.json.session }, summary: 'x' });
  await req('POST', `${P}/${rid}/move`, { column: 'done' });
  assert.equal((await req('POST', `${P}/HC-1/move`, { column: 'done' })).json.card.column, 'done');
  assert.equal((await req('POST', `${P}/HC-1/archive`)).json.card.archived, true);
  assert.equal((await req('GET', P)).json.cards.some((c: any) => c.id === 'HC-1'), false);
  assert.equal((await req('GET', `${P}?includeArchived=true`)).json.cards.some((c: any) => c.id === 'HC-1'), true);
  const hist = (await req('GET', `${P}/HC-1`)).json.history.map((e: any) => e.type);
  assert.deepEqual(hist.filter((t: string) => t !== 'used').slice(-3), ['submitted', 'done', 'archived']);
  assert.ok(changes.includes('home-cinema/HC-1'));
}

// ── no agent anywhere: the start says what to pick ─────────────────
{
  // Ready means "start when free": not without an agent.
  const r = await req('POST', '/projects/hydro-cell/cards', { title: 'Pump', column: 'ready' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /pick an agent before it goes to Ready/);
  const c = await req('POST', '/projects/hydro-cell/cards', { title: 'Pump' });
  assert.equal(c.json.card.id, 'HY-1');
  assert.equal((await req('POST', '/projects/hydro-cell/cards/HY-1/move', { column: 'ready' })).status, 400);
  const s = await req('POST', '/projects/hydro-cell/cards/HY-1/start', {});
  assert.equal(s.status, 400);
  assert.match(s.json.error, /names no agent/);
  const b = await req('POST', '/projects/hydro-cell/cards', { title: 'Build', execution: { agent: 'cd-chat', mode: 'builder' } });
  assert.match((await req('POST', `/projects/hydro-cell/cards/${b.json.card.id}/start`, {})).json.error, /names none/);
}

// ── the agents' tools, over a real loopback server ─────────────────
{
  const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise((r) => setTimeout(r, 50));
  process.env.SOMORA_HOST = '127.0.0.1';
  process.env.SOMORA_PORT = String((server.address() as AddressInfo).port);
  delete process.env.SOMORA_TLS;
  const { cardCreate, cardGet, cardList, cardPlan, cardStart, cardSubmit, cardTools } = await import('../../tools/cards/tools.ts');
  try {
    const ctx = { config, agent: 'cd-other', session: 'chat-9' } as never;
    const made = (await cardCreate.handler({ project: 'home-cinema', title: 'Agent idea' }, ctx)) as { id: string; column: string };
    assert.equal(made.column, 'ideas');
    assert.match(made.id, /^HC-\d+$/);
    const started = (await cardStart.handler({ card: made.id.toLowerCase() }, ctx)) as { agent: string; session: string };
    assert.equal(started.agent, 'cd-chat');
    // Only the card's agent plans and hands in.
    await assert.rejects(cardPlan.handler({ card: made.id, items: [{ text: 'x' }] }, ctx), /only the card's agent \(cd-chat\)/);
    const own = { config, agent: 'cd-chat', session: started.session } as never;
    await cardPlan.handler({ card: made.id, items: [{ text: 'Do it' }] }, own);
    await cardSubmit.handler({ card: made.id, summary: 'Done it' }, own);
    const got = (await cardGet.handler({ card: made.id }, ctx)) as { card: { column: string }; history: unknown[] };
    assert.equal(got.card.column, 'review');
    const list = (await cardList.handler({ project: 'home-cinema', column: 'review' }, ctx)) as { cards: Array<{ id: string }> };
    assert.deepEqual(list.cards.map((c) => c.id), [made.id]);
    // Hidden while projects are off.
    const off = { config: { ...config, projects: { ...config.projects, enabled: false } } } as never;
    for (const t of cardTools()) assert.equal(t.available?.(off), false, t.name);
  } finally {
    server.close();
  }
}

console.log('cards.test: ok');
