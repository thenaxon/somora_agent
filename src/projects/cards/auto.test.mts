// Board cards without anyone asking (stage C): starting from Ready one
// card per agent and folder, waiting for a model, a chat's start that
// queues, a refused start, the reminder and "stuck", the card's state,
// the inbox notices, the restart and what ran in a round.
// Run: npm test src/projects/cards/auto.test.mts (SOMORA_HOME is a throwaway dir)
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { NormalizedEvent } from '../../types/events.ts';
import type { TurnOrigin } from '../../types/turn-origin.ts';
import type { CardProbe } from './auto.ts';

// A home of this file's own: the suite runs files in parallel on one
// throwaway home, and card queues span every project in it.
process.env.SOMORA_HOME = mkdtempSync(join(tmpdir(), 'somora-cards-'));
const { ConfigSchema } = await import('../../config/types.ts');
const { setConfig } = await import('../../server/server-state.ts');
const { registerCardRoutes } = await import('../../server/routes/cards.ts');
const { archiveSession } = await import('../../storage/sessions.ts');
const { writeProject } = await import('../store.ts');
const { cardTick, configureCardAuto, deriveState, NEEDS_YOU_NOTICE_MS, onCardTurnSettled, reconcileCardsAfterRestart, runScheduler, usedFromRows, bareToolName } = await import('./auto.ts');
const { configureCardRuntime, flushUsed, startCard } = await import('./service.ts');
const { appendCardEvent } = await import('./store.ts');

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
for (const name of ['ada', 'bo']) {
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
const project = (slug: string, name: string, workdir: string, agent = 'ada') =>
  writeProject({ slug, name, entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], workdir, cardDefaults: { agent } });
await mkdir(join(home!, 'work', 'shared'), { recursive: true });
await mkdir(join(home!, 'work', 'other'), { recursive: true });
await project('alpha', 'Alpha', join(home!, 'work', 'shared'));
await project('beta', 'Beta', join(home!, 'work', 'shared')); // same folder as alpha
await project('gamma', 'Gamma', join(home!, 'work', 'other'));

const app = new Hono();
registerCardRoutes(app, { tick: false });

// ── fakes for the running server ───────────────────────────────────
const turns: Array<{ agent: string; session: string; text: string; origin: TurnOrigin }> = [];
const wakes: Array<{ agent: string; session: string; text: string }> = [];
const notices = new Map<string, { title: string; text: string; url: string }>();
const probes = new Map<string, Partial<CardProbe>>();
const modelMarks = new Map<string, number>();
const rows = new Map<string, NormalizedEvent[]>();
const alive = new Set<string>();
const raise = (key: string, n: { title: string; text: string; url: string }) => void notices.set(key, n);
const resolve = (key: string) => void notices.delete(key);
configureCardRuntime({
  dispatchCardTurn: async (a) => {
    turns.push(a);
    alive.add(`${a.agent}/${a.session}`);
    // The order arrives in the session.
    const list = rows.get(`${a.agent}/${a.session}`) ?? [];
    list.push({ kind: 'user_message', ts: Date.now(), engine: 'somora', text: a.text, origin: a.origin } as unknown as NormalizedEvent);
    rows.set(`${a.agent}/${a.session}`, list);
  },
  dispatchWake: async (a) => void wakes.push(a),
  changed: () => {},
  sessionBusy: (a, s) => Boolean(probes.get(`${a}/${s}`)?.busy),
  raiseNotice: raise,
  resolveNotice: resolve,
  collectUsed: async () => ({ turns: 1, models: { 'codex/gpt-6.3-astra': 1 }, engines: ['codex-cli'], durationMs: 1000, tokensIn: 10, tokensOut: 5, tmux: [], delegated: [] }),
});
configureCardAuto({
  config: () => config,
  probe: async (a, s) => ({ busy: false, question: false, tmuxBlocked: [], tmuxRunning: [], delegated: [], delegatedAsking: [], ...(probes.get(`${a}/${s}`) ?? {}) }),
  modelWait: async (agent, model) => {
    const until = modelMarks.get(model ?? 'astra');
    return until ? { model: model ?? 'astra', until } : null;
  },
  sessionAlive: async (a, s) => alive.has(`${a}/${s}`),
  sessionRows: async (a, s) => rows.get(`${a}/${s}`) ?? [],
  dispatchWake: async (a) => void wakes.push(a),
  changed: () => {},
  raiseNotice: raise,
  resolveNotice: resolve,
  settleDelayMs: 0,
});

async function req(method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, any> }> {
  const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}
const card = async (slug: string, id: string) => (await req('GET', `/projects/${slug}/cards/${id}`)).json;
const A = '/projects/alpha/cards';
const B = '/projects/beta/cards';
const G = '/projects/gamma/cards';

// ── Ready starts by itself, one card per agent and folder ──────────
{
  const a1 = (await req('POST', A, { title: 'First', column: 'ready' })).json.card.id as string;
  const a2 = (await req('POST', A, { title: 'Second', column: 'ready' })).json.card.id as string;
  const b1 = (await req('POST', B, { title: 'Same folder', column: 'ready' })).json.card.id as string;
  const g1 = (await req('POST', G, { title: 'Other folder', column: 'ready' })).json.card.id as string;
  const started = await runScheduler();
  assert.deepEqual(started.sort(), [a1, g1].sort(), 'one per agent and folder; another folder runs in parallel');
  assert.equal((await card('alpha', a1)).card.column, 'in_progress');
  assert.equal((await card('alpha', a1)).history.find((e: any) => e.type === 'started').by, 'somora');
  // The others wait, and the board says behind whom — across projects on one folder.
  assert.deepEqual((await card('alpha', a2)).card.state, { kind: 'queued', behind: a1 });
  assert.deepEqual((await card('beta', b1)).card.state, { kind: 'queued', behind: a1 });
  const board = (await req('GET', A)).json.cards;
  assert.equal(board.find((c: any) => c.id === a1).state.kind, 'idle');
  // Handed in: the next in the column order goes.
  const s1 = (await card('alpha', a1)).card.run.session;
  await req('POST', `${A}/${a1}/submit`, { by: { agent: 'ada', session: s1 }, summary: 'done' });
  assert.ok(notices.has(`card:review:alpha/${a1}`), 'Review is an inbox notice');
  assert.match(notices.get(`card:review:alpha/${a1}`)!.title, /ready for review/);
  assert.equal(notices.get(`card:review:alpha/${a1}`)!.url, `somora:card/alpha/${a1}`);
  assert.deepEqual(await runScheduler(), [a2]);
  assert.deepEqual((await card('beta', b1)).card.state, { kind: 'queued', behind: a2 });
  await req('POST', `${A}/${a1}/move`, { column: 'done' });
  assert.ok(!notices.has(`card:review:alpha/${a1}`), 'done: the notice is gone');
  // Clean up: finish what runs.
  for (const [base, id] of [[A, a2], [G, g1]] as const) {
    const sess = (await req('GET', `${base}/${id}`)).json.card.run.session;
    await req('POST', `${base}/${id}/submit`, { by: { agent: 'ada', session: sess }, summary: 'ok' });
    await req('POST', `${base}/${id}/move`, { column: 'done' });
  }
  assert.deepEqual(await runScheduler(), [b1]);
  const sb = (await card('beta', b1)).card.run.session;
  await req('POST', `${B}/${b1}/submit`, { by: { agent: 'ada', session: sb }, summary: 'ok' });
  await req('POST', `${B}/${b1}/move`, { column: 'done' });
}

// ── a model marked unavailable: the card waits in Ready ────────────
{
  const id = (await req('POST', G, { title: 'Needs astra', column: 'ready' })).json.card.id as string;
  const until = Date.now() + 30 * 60_000;
  modelMarks.set('astra', until);
  assert.deepEqual(await runScheduler(), []);
  assert.deepEqual((await card('gamma', id)).card.state, { kind: 'waiting_quota', model: 'astra', until: new Date(until).toISOString() });
  modelMarks.clear();
  assert.deepEqual(await runScheduler(), [id]);
  const s = (await card('gamma', id)).card.run.session;
  await req('POST', `${G}/${id}/submit`, { by: { agent: 'ada', session: s }, summary: 'ok' });
  await req('POST', `${G}/${id}/move`, { column: 'done' });
}

// ── "do X" from a chat while the agent is busy: queued, then started ─
{
  const busyId = (await req('POST', G, { title: 'Busy', column: 'ready' })).json.card.id as string;
  await runScheduler();
  const want = (await req('POST', G, { title: 'Wanted next' })).json.card.id as string;
  const other = (await req('POST', G, { title: 'Earlier in Ready', column: 'ready' })).json.card.id as string;
  const r = await req('POST', `${G}/${want}/start`, { by: { agent: 'bo', session: 'chat-7' } });
  assert.equal(r.status, 202);
  assert.equal(r.json.queued, true);
  assert.equal(r.json.behind, busyId);
  assert.equal(r.json.card.column, 'ready');
  assert.equal(r.json.card.order, 0, 'at the top of Ready');
  assert.deepEqual(r.json.card.requestedFrom, { agent: 'bo', session: 'chat-7' });
  // A refusal recorded earlier (its cause fixed outside the card): asked
  // for again while the agent is busy, it no longer holds the card back.
  await appendCardEvent('gamma', want, { ts: new Date().toISOString(), by: 'somora', round: 0, type: 'start_failed', error: 'agent was missing' });
  notices.set(`card:error:gamma/${want}`, { title: '', text: '', url: '' });
  const again = await req('POST', `${G}/${want}/start`, { by: { agent: 'bo', session: 'chat-7' } });
  assert.equal(again.json.queued, true);
  assert.equal((await card('gamma', want)).history.at(-1).type, 'queued');
  assert.ok(!notices.has(`card:error:gamma/${want}`));
  const s = (await card('gamma', busyId)).card.run.session;
  await req('POST', `${G}/${busyId}/submit`, { by: { agent: 'ada', session: s }, summary: 'ok' });
  assert.deepEqual(await runScheduler(), [want], 'the wanted card goes before the one that waited longer');
  const w = (await card('gamma', want)).card;
  assert.deepEqual(w.run.startedFrom, { agent: 'bo', session: 'chat-7' });
  assert.equal(w.requestedFrom, undefined);
  await req('POST', `${G}/${want}/submit`, { by: { agent: 'ada', session: w.run.session }, summary: 'wanted done' });
  assert.ok(wakes.some((x) => x.agent === 'bo' && x.session === 'chat-7' && /wanted done/.test(x.text)), 'the chat that asked is told');
  for (const id of [busyId, want]) await req('POST', `${G}/${id}/move`, { column: 'done' });
  await req('POST', `${G}/${other}/move`, { column: 'ideas' });
}

// ── a start from Ready that is refused stays with its reason ───────
{
  const id = (await req('POST', G, { title: 'Builder without builder', column: 'ready', execution: { agent: 'ada', mode: 'builder' } })).json.card.id as string;
  assert.deepEqual(await runScheduler(), []);
  const c = await card('gamma', id);
  assert.equal(c.card.column, 'ready');
  assert.equal(c.card.state.kind, 'error');
  assert.match(c.card.state.reason, /names none/);
  assert.ok(notices.has(`card:error:gamma/${id}`));
  assert.deepEqual(await runScheduler(), [], 'not tried again and again');
  // Fixed by the person: it goes.
  await req('PATCH', `${G}/${id}`, { execution: { agent: 'ada' } });
  assert.deepEqual(await runScheduler(), [id]);
  assert.ok(!notices.has(`card:error:gamma/${id}`), 'started: the error notice is gone');
}

// ── reminder, stuck, a person's note; waiting is not stuck ─────────
{
  const board = (await req('GET', G)).json.cards as any[];
  const run = board.find((c) => c.column === 'in_progress');
  const cid = run.id as string;
  const sess = run.run.session as string;
  const settle = (outcome: 'ok' | 'failed' | 'stopped', error?: string) => onCardTurnSettled({ agent: 'ada', session: sess, order: false, outcome, ...(error ? { error } : {}) });
  // Waiting for its tmux session: no reminder.
  probes.set(`ada/${sess}`, { tmuxRunning: ['build-1'] });
  await settle('ok');
  assert.deepEqual((await card('gamma', cid)).card.state, { kind: 'idle', waitingFor: 'tmux build-1' });
  assert.ok(!(await card('gamma', cid)).history.some((e: any) => e.type === 'reminded'));
  probes.delete(`ada/${sess}`);
  // Stopped by the person: nothing.
  await settle('stopped');
  assert.ok(!(await card('gamma', cid)).history.some((e: any) => e.type === 'reminded'));
  // Ended without a hand-in: one reminder.
  const before = wakes.length;
  await settle('ok');
  assert.equal(wakes.length, before + 1);
  assert.match(wakes.at(-1)!.text, /not handed in[\s\S]*card_submit[\s\S]*card_note/);
  assert.equal((await card('gamma', cid)).history.at(-1).type, 'reminded');
  // Again: stuck, with a notice.
  await req('POST', `${G}/${cid}/note`, { text: 'Cannot reach the database.', by: { agent: 'ada', session: sess } });
  await settle('ok');
  let c = await card('gamma', cid);
  assert.equal(c.card.state.kind, 'stuck');
  assert.match(c.card.state.reason, /Cannot reach the database/);
  assert.ok(notices.has(`card:stuck:gamma/${cid}`));
  await settle('ok');
  assert.equal((await card('gamma', cid)).history.filter((e: any) => e.type === 'stuck').length, 1, 'stuck once');
  // The person writes to it: no longer stuck, and a new reminder cycle.
  await req('POST', `${G}/${cid}/note`, { text: 'Use the staging database.' });
  assert.equal((await card('gamma', cid)).card.state.kind, 'idle');
  // A failed turn shows as an error; the next good one clears it.
  await settle('failed', 'rate limit');
  c = await card('gamma', cid);
  assert.deepEqual(c.card.state, { kind: 'error', reason: 'rate limit' });
  await settle('ok');
  c = await card('gamma', cid);
  assert.ok(c.history.some((e: any) => e.type === 'recovered'));
  assert.notEqual(c.card.state.kind, 'error');
  // A question waits: needs you, and after a while a notice.
  probes.set(`ada/${sess}`, { question: true });
  assert.equal((await card('gamma', cid)).card.state.kind, 'needs_you');
  const t0 = Date.now();
  await cardTick(t0);
  assert.ok(!notices.has(`card:needs:gamma/${cid}`), 'not at once');
  await cardTick(t0 + NEEDS_YOU_NOTICE_MS + 1);
  assert.ok(notices.has(`card:needs:gamma/${cid}`));
  probes.delete(`ada/${sess}`);
  await cardTick(t0 + NEEDS_YOU_NOTICE_MS + 2);
  assert.ok(!notices.has(`card:needs:gamma/${cid}`), 'answered: the notice is gone');
  // Running.
  probes.set(`ada/${sess}`, { busy: true, activeSince: t0 });
  assert.deepEqual((await card('gamma', cid)).card.state, { kind: 'running', since: new Date(t0).toISOString() });
  probes.delete(`ada/${sess}`);
  // Hand-in clears stuck and error notices.
  await req('POST', `${G}/${cid}/submit`, { by: { agent: 'ada', session: sess }, summary: 'ok' });
  assert.ok(!notices.has(`card:stuck:gamma/${cid}`));
  await req('POST', `${G}/${cid}/move`, { column: 'done' });
}

// ── after a restart ────────────────────────────────────────────────
{
  const cut = (await req('POST', A, { title: 'Cut by restart', column: 'ready' })).json.card.id as string;
  const gone = (await req('POST', G, { title: 'Session gone', column: 'ready' })).json.card.id as string;
  await runScheduler();
  const cutRun = (await card('alpha', cut)).card.run;
  const goneRun = (await card('gamma', gone)).card.run;
  // One whose order never reached its session (it was queued when somora went down).
  const lostOrder = (await req('POST', '/projects/gamma/cards', { title: 'Order lost', column: 'ready', execution: { agent: 'bo' }, instructions: 'claimed rule', description: 'claimed text' })).json.card.id as string;
  await runScheduler();
  const loRun = (await card('gamma', lostOrder)).card.run;
  // Edited after the claim: the resend is the card as it is now, in one version.
  await req('PATCH', `${G}/${lostOrder}`, { instructions: 'edited rule', description: 'edited text' });
  rows.set(`bo/${loRun.session}`, []);
  alive.delete(`ada/${goneRun.session}`);
  await archiveSession('ada', goneRun.session).catch(() => undefined);
  const before = turns.length;
  const handled = await reconcileCardsAfterRestart([{ agent: 'ada', session: cutRun.session }]);
  assert.ok(handled.has(`ada\0${cutRun.session}`));
  assert.ok(handled.has(`bo\0${loRun.session}`));
  assert.match(wakes.at(-1)!.text, /somora restarted while you were working on card/);
  assert.equal((await card('alpha', cut)).history.at(-1).type, 'resumed');
  const g = await card('gamma', gone);
  assert.equal(g.history.at(-1).type, 'lost');
  assert.equal(g.card.state.kind, 'error');
  assert.ok(notices.has(`card:error:gamma/${gone}`));
  assert.equal(turns.length, before + 1, 'the lost order is sent again');
  assert.equal(turns.at(-1)!.session, loRun.session);
  assert.match(turns.at(-1)!.text, /^\[card .* · round 1\]/);
  assert.match(turns.at(-1)!.text, /edited rule/);
  assert.match(turns.at(-1)!.text, /edited text/);
  assert.doesNotMatch(turns.at(-1)!.text, /claimed (rule|text)/);
  // Clean up: these hold their agent's folder.
  await req('POST', `${A}/${cut}/submit`, { by: { agent: 'ada', session: cutRun.session }, summary: 'x' });
  await req('POST', `${A}/${cut}/move`, { column: 'done' });
  await req('POST', `${G}/${lostOrder}/submit`, { by: { agent: 'bo', session: loRun.session }, summary: 'x' });
  await req('POST', `${G}/${lostOrder}/move`, { column: 'done' });
  await req('POST', `${G}/${gone}/move`, { column: 'ideas' });
}

// ── review fixes ───────────────────────────────────────────────────
{
  // Two starts at once in two projects on one folder: one runs, one queues.
  const a = (await req('POST', A, { title: 'Race A' })).json.card.id as string;
  const b = (await req('POST', B, { title: 'Race B' })).json.card.id as string;
  const [ra, rb] = await Promise.all([req('POST', `${A}/${a}/start`, {}), req('POST', `${B}/${b}/start`, {})]);
  assert.deepEqual([ra.json.queued === true, rb.json.queued === true].sort(), [false, true], JSON.stringify([ra.json, rb.json]));
  const [runner, base, waiter, wbase] = ra.json.queued ? [b, B, a, A] : [a, A, b, B];
  // somora starts only what is in Ready.
  await req('POST', `${wbase}/${waiter}/move`, { column: 'ideas' });
  await assert.rejects(startCard(wbase === A ? 'alpha' : 'beta', waiter, { system: true }, config), /no longer in Ready/);
  // "Used" waits for the turn that handed in.
  const rs = (await req('GET', `${base}/${runner}`)).json.card.run.session as string;
  probes.set(`ada/${rs}`, { busy: true });
  await req('POST', `${base}/${runner}/submit`, { by: { agent: 'ada', session: rs }, summary: 'ok' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!(await req('GET', `${base}/${runner}`)).json.history.some((e: any) => e.type === 'used'), 'not while the turn runs');
  probes.delete(`ada/${rs}`);
  await flushUsed('ada', rs);
  assert.ok((await req('GET', `${base}/${runner}`)).json.history.some((e: any) => e.type === 'used'), 'after it');
  // Sent back without an agent anywhere: refused, it could never start.
  await writeProject({ slug: 'delta', name: 'Delta', entity: 'privat', tags: [], created: ts, updated: ts, archived: false, paths: [], workdir: join(home!, 'work', 'delta') });
  const d = (await req('POST', '/projects/delta/cards', { title: 'Lonely', execution: { agent: 'bo' } })).json.card.id as string;
  const ds = (await req('POST', `/projects/delta/cards/${d}/start`, {})).json.session as string;
  await req('POST', `/projects/delta/cards/${d}/submit`, { by: { agent: 'bo', session: ds }, summary: 'x' });
  await req('PATCH', `/projects/delta/cards/${d}`, { execution: null });
  const sb = await req('POST', `/projects/delta/cards/${d}/send-back`, { notes: 'again' });
  assert.equal(sb.status, 400);
  assert.match(sb.json.error, /pick an agent/);
  for (const [bs, id] of [[base, runner], ['/projects/delta/cards', d]] as const) await req('POST', `${bs}/${id}/move`, { column: 'done' });
}

// ── a restart with resuming off: the card says so ──────────────────
{
  const id = (await req('POST', G, { title: 'Not resumed', column: 'ready' })).json.card.id as string;
  await runScheduler();
  const run = (await card('gamma', id)).card.run;
  const before = wakes.length;
  await reconcileCardsAfterRestart([{ agent: 'ada', session: run.session }], { resume: false, allowResume: () => true });
  assert.equal(wakes.length, before, 'not woken');
  const c = await card('gamma', id);
  assert.equal(c.card.state.kind, 'error');
  assert.match(c.card.state.reason, /resumeAfterRestart is off/);
  assert.ok(notices.has(`card:error:gamma/${id}`));
  await req('POST', `${G}/${id}/submit`, { by: { agent: 'ada', session: run.session }, summary: 'x' });
  await req('POST', `${G}/${id}/move`, { column: 'done' });
}

// ── what ran in a round ────────────────────────────────────────────
{
  const t = 1_000_000;
  const used = usedFromRows(
    [
      { kind: 'turn_start', ts: t - 10, engine: 'codex-cli', turnId: 'old' },
      { kind: 'turn_end', ts: t - 5, engine: 'codex-cli', turnId: 'old', model: 'codex/x' },
      { kind: 'turn_start', ts: t, engine: 'codex-cli', turnId: 'a' },
      { kind: 'tool_call', ts: t + 1, engine: 'codex-cli', callId: 'c1', tool: 'tmux', input: { action: 'create', name: 'build-1', command: 'opencode --model deepseek-v4-flash' } },
      { kind: 'tool_call', ts: t + 2, engine: 'codex-cli', callId: 'c2', tool: 'builder_dispatch', input: { builder: 'bob', task: 'x' } },
      { kind: 'turn_end', ts: t + 100, engine: 'codex-cli', turnId: 'a', model: 'codex/gpt-6.3-astra', usage: { tokens_in: 1000, tokens_out: 50 } },
      { kind: 'turn_start', ts: t + 200, engine: 'codex-cli', turnId: 'b' },
      { kind: 'turn_end', ts: t + 260, engine: 'codex-cli', turnId: 'b', model: 'codex/gpt-6.3-astra', usage: { tokens_in: 400, tokens_out: 20 } },
    ] as unknown as NormalizedEvent[],
    t,
  );
  assert.equal(used.turns, 2);
  assert.deepEqual(used.models, { 'codex/gpt-6.3-astra': 2 });
  assert.deepEqual(used.engines, ['codex-cli']);
  assert.equal(used.durationMs, 160);
  assert.equal(used.tokensIn, 1400);
  assert.equal(used.tokensOut, 70);
  assert.deepEqual(used.tmux, [{ name: 'build-1', tool: 'opencode', model: 'deepseek-v4-flash' }]);
  assert.deepEqual(used.delegated, [{ tool: 'builder_dispatch', to: 'bob' }]);

  // As claude-cli and codex-cli record them (mcp__somora__…), and the
  // coding agent started with `start` (seen live 2026-12-14: Used was empty).
  const live = usedFromRows(
    [
      { kind: 'tool_call', ts: t + 1, engine: 'codex-cli', callId: 'd1', tool: 'mcp__somora__tmux', input: { action: 'start', name: 'cd-1', command: 'opencode --model lab/deepseek-v4-flash' } },
      { kind: 'tool_call', ts: t + 2, engine: 'codex-cli', callId: 'd2', tool: 'mcp__somora__tmux', input: { action: 'prompt', name: 'cd-1', text: 'x' } },
      { kind: 'tool_call', ts: t + 3, engine: 'codex-cli', callId: 'd3', tool: 'mcp__somora__tmux', input: { action: 'create', name: 'two', kind: 'codex' } },
      { kind: 'tool_call', ts: t + 4, engine: 'codex-cli', callId: 'd4', tool: 'mcp__somora__tmux', input: { action: 'start', name: 'two', command: 'codex -m gpt-6.3-astra' } },
      { kind: 'tool_call', ts: t + 5, engine: 'codex-cli', callId: 'd5', tool: 'mcp__somora__builder_dispatch', input: { builder: 'bob', task: 'x' } },
    ] as unknown as NormalizedEvent[],
    t,
  );
  assert.deepEqual(live.tmux, [
    { name: 'cd-1', tool: 'opencode', model: 'lab/deepseek-v4-flash' },
    { name: 'two', tool: 'codex', model: 'gpt-6.3-astra' },
  ]);
  assert.deepEqual(live.delegated, [{ tool: 'builder_dispatch', to: 'bob' }]);
  assert.equal(bareToolName('mcp__somora__agent_ask'), 'agent_ask');
  assert.equal(bareToolName('tmux'), 'tmux');
}

// ── states in Ideas, Review, Done: nothing to say ──────────────────
{
  const base = { id: 'X-1', title: 't', order: 0, created: ts, updated: ts, createdBy: 'human', archived: false, round: 0, description: '' };
  for (const column of ['ideas', 'review', 'done'] as const) assert.equal(deriveState({ card: { ...base, column }, history: [] }), null);
  assert.deepEqual(deriveState({ card: { ...base, column: 'ready' }, history: [] }), { kind: 'error', reason: 'no agent: pick one on the card or set a project default' });
  // A builder the card handed work to asks a question: needs you, before "waiting for".
  const running = { ...base, column: 'in_progress' as const, round: 1, run: { agent: 'ada', session: 's_card-x-1', startedAt: ts, specHash: 'h' } };
  const p = { busy: false, question: false, tmuxBlocked: [], tmuxRunning: [], delegated: ['bob'], delegatedAsking: ['bob'] };
  assert.deepEqual(deriveState({ card: running, history: [], probe: p }), { kind: 'needs_you', reason: 'bob asks a question in its session' });
  assert.deepEqual(deriveState({ card: running, history: [], probe: { ...p, delegatedAsking: [] } }), { kind: 'idle', waitingFor: 'bob' });
}

console.log('auto.test: ok');
process.exit(0);
