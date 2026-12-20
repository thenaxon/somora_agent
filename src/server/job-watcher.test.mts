// Background jobs wake the session that started them when they end:
// real commands through the real tools, the wakes recorded.

import '../testing/own-home.mts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';

const HOME = process.env.SOMORA_HOME!;
for (const [name, kind] of [['ada', ''], ['bea', ''], ['kit', 'kind: builder\n']] as const) {
  mkdirSync(join(HOME, 'agents', name, 'sessions'), { recursive: true });
  writeFileSync(join(HOME, 'agents', name, 'agent.yaml'), `name: ${name}\n${kind}engine: openai-compatible\nmodel: fake/fake\n`);
  writeFileSync(join(HOME, 'agents', name, 'AGENTS.md'), `You are ${name}.`);
}

const { execTools } = await import('../tools/exec/index.ts');
const { appendEvent, archiveSession, createSession, resetSession } = await import('../storage/sessions.ts');
const { isJobSeen, markJobSeen, readMeta, writeMeta } = await import('../tools/exec/job-store.ts');
const { JobWatcher, claimJobWake, jobWakeText } = await import('./job-watcher.ts');
const { cancelWork, configureWorkWake, finishWork, getWork, markRunning, openChainMembers, openWork } = await import('./work-ledger.ts');

const tools = Object.fromEntries(execTools().map((t) => [t.name, t])) as Record<string, any>;
const wakes: Array<{ agent: string; session: string; text: string; prefix: string; ref: string; depth: number }> = [];
const messages: Array<{ to: { agent: string }; text: string }> = [];
configureWorkWake({
  graceMs: 80,
  dispatchWakeTurn: async (w) => void wakes.push(w),
  dispatchFollowUpMessage: async (m) => void messages.push(m),
});
const { loadConfig } = await import('../config/loader.ts');
const config = await loadConfig();
const watcher = new JobWatcher();
after(() => watcher.stop());

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = async (agent: string, session: string, command: string, more: object = {}): Promise<{ job_id: string; hint: string }> =>
  tools.exec.handler({ command, background: true, target: 'local', ...more }, { agent, session, config, ...(more as { ctx?: object }).ctx });
const proc = (agent: string, session: string, action: string, job_id?: string) => tools.process.handler({ action, ...(job_id ? { job_id } : {}) }, { agent, session, config });
const ticks = async (ms = 600) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) await watcher.tick();
};
const of = (id: string) => wakes.filter((w) => w.ref === id);

test('a job that ends wakes its session, with how it ended and the end of its output', async () => {
  const session = await createSession('ada', 'work');
  const { job_id, hint } = await run('ada', session, `printf 'one\\n\\033[31mtwo\\033[0m\\n'; echo bad >&2; sleep 0.3; exit 3`, { description: 'the tests' });
  assert.match(hint, /somora wakes you here when it ends/);
  await watcher.tick();
  assert.equal(getWork(job_id)?.state, 'running');
  await ticks();
  assert.equal(of(job_id).length, 1);
  const w = of(job_id)[0]!;
  assert.equal(`${w.agent}/${w.session}`, `ada/${session}`);
  assert.match(w.text, /^\[background job\] "the tests" failed after \d+ s \(exit code 3\)\. Job job_/);
  assert.match(w.prefix, /<output>\nstdout:\none\ntwo\nstderr:\nbad\n<\/output>/);
  // Owed until its turn begins, also by a server that starts anew.
  assert.equal(await isJobSeen('ada', job_id), false);
  assert.equal(await claimJobWake('ada', job_id), true);
  assert.equal(await claimJobWake('ada', job_id), false);
  assert.equal(await claimJobWake('ada', 'a-video'), true);
  await ticks(200);
  assert.equal(of(job_id).length, 1);
});

test('no wake for an end the session has seen, or brought about itself', async () => {
  const session = await createSession('ada', 'seen');
  const other = await createSession('ada', 'other');
  const polled = await run('ada', session, 'true');
  const logged = await run('ada', session, 'echo hi');
  const peeked = await run('ada', session, 'true');
  await wait(200);
  assert.equal((await proc('ada', session, 'poll', polled.job_id)).state, 'done');
  assert.deepEqual([(await proc('ada', session, 'log', logged.job_id)).state, (await proc('ada', session, 'log', logged.job_id)).exit_code], ['done', 0]);
  await proc('ada', other, 'poll', peeked.job_id);
  const killed = await run('ada', session, 'sleep 30');
  await watcher.tick();
  await proc('ada', session, 'kill', killed.job_id);
  // From its own shell, in a running turn.
  const shell = await run('ada', session, 'sleep 30');
  await watcher.tick();
  openWork({ id: 'turn-7', origin: { kind: 'human', via: 'chat' }, target: { agent: 'ada', session }, text: 'clean up', waiting: false });
  markRunning('turn-7', 'turn-7');
  process.kill(-(await readMeta('ada', shell.job_id))!.pid!, 'SIGTERM');
  await ticks(300);
  finishWork('turn-7', { finalText: '', outcome: 'completed' } as never);
  await ticks(400);
  assert.deepEqual([polled, logged, killed, shell].map((j) => of(j.job_id).length), [0, 0, 0, 0]);
  assert.equal(of(peeked.job_id).length, 1, 'another session looked, not this one');
  assert.equal(getWork(killed.job_id)?.state, 'failed');
});

test('a wake still waiting is taken back when the session reads the end', async () => {
  const session = await createSession('ada', 'late');
  const job = await run('ada', session, 'true');
  await wait(200);
  await watcher.tick(); // the grace runs
  assert.equal(getWork(job.job_id)?.state, 'done');
  await proc('ada', session, 'list');
  await watcher.tick();
  await wait(150);
  assert.equal(of(job.job_id).length, 0);
});

test('a server that starts anew: what is owed is told, what is old is not', async () => {
  const session = await createSession('ada', 'restart');
  const job = await run('ada', session, 'sleep 0.2');
  await wait(400);
  const old = (await readMeta('ada', job.job_id))!;
  await writeMeta('ada', { ...old, job_id: 'job_1700000000000_olda', wake: undefined });
  const gone = { ...old, job_id: 'job_1700000000000_gone', state: 'running' as const, exit_code: undefined, ended_at: undefined, pid: 2 ** 22 - 3 };
  await writeMeta('ada', gone);
  const anew = new JobWatcher();
  await anew.tick();
  await wait(200);
  assert.equal(of(job.job_id).length, 1);
  assert.equal(of('job_1700000000000_olda').length, 0);
  assert.match(of(gone.job_id)[0]!.text, /is gone without an exit code: process gone without exit record/);
});

test('builders, archived sessions and stopped work are left alone', async () => {
  const kit = await createSession('kit', 'order');
  const b = await run('kit', kit, 'true');
  assert.doesNotMatch(b.hint, /wakes you/);
  const session = await createSession('ada', 'put-away');
  const a = await run('ada', session, 'sleep 0.2');
  await archiveSession('ada', session);
  const sub = await createSession('ada', 'sub');
  openWork({ id: 'task-1', origin: { kind: 'subagent', depth: 1, taskId: 'task-1' } as never, target: { agent: 'ada', session: sub }, requester: { agent: 'ada', session: 'main' }, text: 'x', waiting: false, running: true });
  const c = await run('ada', sub, 'sleep 0.3');
  await watcher.tick();
  cancelWork('task-1', 'enough');
  await ticks(700);
  assert.deepEqual([b, a, c].map((j) => of(j.job_id).length), [0, 0, 0]);
  assert.equal(await isJobSeen('ada', c.job_id), true);
});

test('work stopped before the job was noticed, and a conversation begun anew', async () => {
  const sub = await createSession('ada', 'sub-quick');
  openWork({ id: 'task-2', origin: { kind: 'subagent', depth: 1, taskId: 'task-2' } as never, target: { agent: 'ada', session: sub }, requester: { agent: 'ada', session: 'main' }, text: 'x', waiting: false });
  markRunning('task-2', 'turn-8');
  const quick = await run('ada', sub, 'sleep 0.2');
  cancelWork('task-2', 'enough');
  const session = await createSession('ada', 'begun-anew');
  await appendEvent('ada', session, { kind: 'user_message', ts: new Date().toISOString(), text: 'hi' } as never);
  const before = await run('ada', session, 'sleep 0.2');
  await wait(20);
  await resetSession('ada', session);
  const since = await run('ada', session, 'sleep 0.2');
  await ticks(700);
  assert.deepEqual([quick, before, since].map((j) => of(j.job_id).length), [0, 0, 1]);
  // Put away while the wake waited for its turn.
  await archiveSession('ada', session);
  assert.equal(await claimJobWake('ada', since.job_id), false);
  assert.equal(await isJobSeen('ada', since.job_id), true);
});

test('40 wakes in a day, counted as they are told', async () => {
  const session = await createSession('ada', 'many');
  const job = await run('ada', session, 'true');
  const meta = (await readMeta('ada', job.job_id))!;
  const more = async (n: number, how: 'woken' | 'known') => {
    const job_id = `job_17000000001${String(n).padStart(2, '0')}_many`;
    await writeMeta('ada', { ...meta, job_id, state: 'done' });
    await markJobSeen('ada', job_id, how);
  };
  for (let i = 0; i < 39; i++) await more(i, 'woken');
  await more(50, 'known');
  assert.equal(await claimJobWake('ada', job.job_id), true);
  const next = await run('ada', session, 'true');
  assert.equal(await claimJobWake('ada', next.job_id), false);
});

test('who asked for the work hears of it: a running job holds no answer back, its end follows', async () => {
  const session = await createSession('bea', 'asked');
  openWork({ id: 'call-1', origin: { kind: 'agent', from: { agent: 'ada', session: 'main' }, callId: 'call-1' }, target: { agent: 'bea', session }, requester: { agent: 'ada', session: 'main' }, text: 'build it', waiting: false });
  markRunning('call-1', 'turn-1');
  const server = await run('bea', session, 'sleep 30');
  const build = await run('bea', session, 'sleep 0.3', { ctx: { subagentDepth: 1 } });
  const done = { finalText: 'it runs', outcome: 'completed', tool_calls: 0, contextWindow: 0, provider: 'p', model: 'm', thinkingActive: false, ms: 1 } as never;
  finishWork('call-1', done);
  await ticks(800);
  assert.equal(getWork(build.job_id)?.startedDuring, 'call-1');
  assert.deepEqual(openChainMembers('call-1'), []);
  const w = of(build.job_id)[0]!;
  assert.equal(w.depth, 1);
  assert.match(w.prefix, /forwarded to agent ada/);
  openWork({ id: `wake-${build.job_id}`, origin: { kind: 'wake', about: 'job', ref: build.job_id }, target: { agent: 'bea', session }, text: w.text, waiting: false, wake: 'never' });
  markRunning(`wake-${build.job_id}`, 'turn-2');
  finishWork(`wake-${build.job_id}`, { ...(done as object), finalText: 'the build is good' } as never);
  await wait(200);
  assert.deepEqual(messages.map((m) => [m.to.agent, m.text]), [['ada', 'the build is good']]);
  await proc('bea', session, 'kill', server.job_id);
});

test('a machine that does not answer holds up nothing', async () => {
  const session = await createSession('ada', 'away');
  // Nor does what one agent cannot reach hold up another.
  await writeMeta('ada', { job_id: 'job_1700000000001_away', agent: 'ada', session, wake: true, target: 'nowhere', command: 'make', started_at: Date.now(), state: 'running', pid: 5 });
  const job = await run('ada', session, 'true');
  await ticks(500);
  assert.equal(of(job.job_id).length, 1);
  assert.equal(getWork('job_1700000000001_away')?.state, 'running');
  assert.match(jobWakeText({ ...(await readMeta('ada', 'job_1700000000001_away'))!, state: 'done', exit_code: 0 }, null).text, /"make" on nowhere finished after/);
});
