// The tmux sessions somora started on SSH resources, as the web client's
// tmux app lists them (src/tmux/remote-sessions.ts). SSH is replaced by a
// runner that answers like `tmux list-sessions` on the resource.
import '../testing/own-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordTmuxOrigin, removeTmuxOrigin } from './origin-store.ts';
import { attachCommand, clearRemoteListCache, listRemoteTmuxSessions, REMOTE_PATH_PREFIX, remoteFullViewSize, setRemoteListTimeoutForTests, type RemoteRun } from './remote-sessions.ts';

const row = (name: string, created = 1797000000, id = '$1') => [name, '1', 'opencode', 'opencode', String(created), '0', id].join('\t');

test('only sessions somora started on a resource are listed, with their target', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'build-1', target: 'gpu', agent: 'ada', session: 'main', kind: 'opencode' });
  recordTmuxOrigin({ name: 'gone', target: 'gpu', agent: 'ada' });
  recordTmuxOrigin({ name: 'here', agent: 'ada' }); // local: not this listing's
  const asked: string[] = [];
  const run: RemoteRun = async (target, command) => {
    asked.push(`${target}: ${command}`);
    return { ok: true, stdout: [row('build-1'), row('by-hand', 1797000001, '$2')].join('\n') + '\n', stderr: '' };
  };
  const r = await listRemoteTmuxSessions({ run });
  assert.deepEqual(r.unreachable, []);
  assert.deepEqual(r.sessions.map((s) => [s.target, s.name, s.origin?.agent, s.sessionId]), [['gpu', 'build-1', 'ada', '$1']]);
  assert.equal(asked.length, 1, 'one call per resource');
  assert.match(asked[0]!, /^gpu: tmux -u list-sessions -F /, 'UTF-8 forced: without a locale tmux prints the tabs as _');
  for (const n of ['build-1', 'gone']) removeTmuxOrigin(n, 'gpu');
  removeTmuxOrigin('here');
});

test('a resource that does not answer is named, the others still listed', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'a', target: 'up', agent: 'ada' });
  recordTmuxOrigin({ name: 'b', target: 'down', agent: 'ada' });
  const run: RemoteRun = async (target) => {
    if (target === 'down') throw new Error('connect ETIMEDOUT');
    return { ok: true, stdout: row('a') + '\n', stderr: '' };
  };
  const r = await listRemoteTmuxSessions({ run });
  assert.deepEqual(r.sessions.map((s) => s.name), ['a']);
  assert.deepEqual(r.unreachable, [{ target: 'down', error: 'connect ETIMEDOUT' }]);
  removeTmuxOrigin('a', 'up');
  removeTmuxOrigin('b', 'down');
});

test('no tmux server there is an empty list, not an error; tmux missing is', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'x', target: 'idle', agent: 'ada' });
  recordTmuxOrigin({ name: 'y', target: 'bare', agent: 'ada' });
  const run: RemoteRun = async (target) =>
    target === 'idle'
      ? { ok: false, stdout: '', stderr: 'no server running on /tmp/tmux-501/default\n' }
      : { ok: false, stdout: '', stderr: 'zsh:1: command not found: tmux\n' };
  const r = await listRemoteTmuxSessions({ run });
  assert.deepEqual(r.sessions, []);
  assert.deepEqual(r.unreachable, [{ target: 'bare', error: 'zsh:1: command not found: tmux' }]);
  removeTmuxOrigin('x', 'idle');
  removeTmuxOrigin('y', 'bare');
});

test('after a restart (socket file gone) a resource has no sessions, no warning, and its sessions count as gone', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'r', target: 'rebooted', agent: 'ada' });
  let calls = 0;
  const run: RemoteRun = async (_target, command) => {
    // No tmux runs there: the check says so.
    if (command.includes('tmux-servers')) return { ok: true, stdout: 'tmux-servers:\n', stderr: '' };
    calls += 1;
    return { ok: false, stdout: '', stderr: 'error connecting to /private/tmp/tmux-501/default (No such file or directory)\n' };
  };
  assert.deepEqual(await listRemoteTmuxSessions({ run }), { sessions: [], unreachable: [] });
  assert.equal(calls, 1);
  // Its only somora session is gone, so the resource is not asked again.
  await listRemoteTmuxSessions({ run, fresh: true });
  assert.equal(calls, 1);
  removeTmuxOrigin('r', 'rebooted');
});

test('a socket file a cleaner removed while tmux runs on: a warning with the way out, the sessions are not gone', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'q', target: 'cleaned', agent: 'ada' });
  let calls = 0;
  const run: RemoteRun = async (_target, command) => {
    if (command.includes('tmux-servers')) return { ok: true, stdout: 'tmux-servers:4242\n', stderr: '' };
    calls += 1;
    return { ok: false, stdout: '', stderr: 'error connecting to /private/tmp/tmux-501/default (No such file or directory)\n' };
  };
  const r = await listRemoteTmuxSessions({ run });
  assert.equal(r.unreachable.length, 1);
  assert.match(r.unreachable[0]!.error, /a tmux server runs \(pid 4242\).*kill -USR1 4242/);
  await listRemoteTmuxSessions({ run, fresh: true });
  assert.equal(calls, 2, 'asked again: its session is not counted as gone');
  removeTmuxOrigin('q', 'cleaned');
});

test('a socket file missing and the server check not answering: its sessions are not counted gone', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'u', target: 'flaky', agent: 'ada' });
  let calls = 0;
  const run: RemoteRun = async (_target, command) => {
    if (command.includes('tmux-servers')) throw new Error('connect ETIMEDOUT');
    calls += 1;
    return { ok: false, stdout: '', stderr: 'error connecting to /tmp/tmux-501/default (No such file or directory)\n' };
  };
  const r = await listRemoteTmuxSessions({ run });
  assert.match(r.unreachable[0]?.error ?? '', /could not be checked/);
  await listRemoteTmuxSessions({ run, fresh: true });
  assert.equal(calls, 2, 'asked again');
  removeTmuxOrigin('u', 'flaky');
});

test('a socket that cannot be opened for another reason stays a warning', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'p', target: 'locked', agent: 'ada' });
  const run: RemoteRun = async () => ({ ok: false, stdout: '', stderr: 'error connecting to /tmp/tmux-501/default (Permission denied)\n' });
  const r = await listRemoteTmuxSessions({ run });
  assert.deepEqual(r.unreachable, [{ target: 'locked', error: 'error connecting to /tmp/tmux-501/default (Permission denied)' }]);
  removeTmuxOrigin('p', 'locked');
});

test('a resource is asked at most every few seconds, unless a fresh look is wanted', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'c', target: 'box', agent: 'ada' });
  let calls = 0;
  const run: RemoteRun = async () => {
    calls += 1;
    return { ok: true, stdout: row('c') + '\n', stderr: '' };
  };
  await listRemoteTmuxSessions({ run });
  await listRemoteTmuxSessions({ run });
  assert.equal(calls, 1, 'the second poll reuses the first');
  await listRemoteTmuxSessions({ run, fresh: true, target: 'box' });
  assert.equal(calls, 2, 'attach asks again');
  removeTmuxOrigin('c', 'box');
});

test('a resource that hangs is given up after the time limit; polls meanwhile share the question', async () => {
  clearRemoteListCache();
  setRemoteListTimeoutForTests(150);
  recordTmuxOrigin({ name: 'z', target: 'asleep', agent: 'ada' });
  let calls = 0;
  const run: RemoteRun = () => {
    calls += 1;
    return new Promise(() => {}); // never answers, as a laptop that is off
  };
  const started = Date.now();
  const [r1, r2] = await Promise.all([listRemoteTmuxSessions({ run }), listRemoteTmuxSessions({ run })]);
  assert.ok(Date.now() - started < 1000, 'did not wait for the SSH connect time');
  assert.equal(calls, 1);
  assert.deepEqual(r1.unreachable, [{ target: 'asleep', error: 'no answer within 0.15\u00a0s' }]);
  assert.deepEqual(r2, r1);
  setRemoteListTimeoutForTests(5_000);
  removeTmuxOrigin('z', 'asleep');
});

test('a session started later under the name of an ended one is not somora\'s; a resource with only ended ones is not asked again', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'old', target: 'ws', agent: 'ada' });
  const later = Math.floor(Date.now() / 1000) + 120; // by hand, two minutes after the origin
  let calls = 0;
  const run: RemoteRun = async () => {
    calls += 1;
    return { ok: true, stdout: row('old', later) + '\n', stderr: '' };
  };
  assert.deepEqual((await listRemoteTmuxSessions({ run })).sessions, [], 'the hand-made one is not listed');
  assert.equal(calls, 1);
  assert.deepEqual(await listRemoteTmuxSessions({ run, fresh: true }), { sessions: [], unreachable: [] });
  assert.equal(calls, 1, 'not asked again: all its somora sessions are gone');
  // somora starts one there again: a new origin, asked again.
  await new Promise((r) => setTimeout(r, 5));
  recordTmuxOrigin({ name: 'old', target: 'ws', agent: 'ada' });
  const r = await listRemoteTmuxSessions({ run: async () => ({ ok: true, stdout: row('old', Math.floor(Date.now() / 1000)) + '\n', stderr: '' }), fresh: true });
  assert.deepEqual(r.sessions.map((x) => x.name), ['old']);
  removeTmuxOrigin('old', 'ws');
});

test('a caller that must not wait gets "no answer yet"; the answer fills the cache', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'q', target: 'slow', agent: 'ada' });
  const run: RemoteRun = () => new Promise((res) => setTimeout(() => res({ ok: true, stdout: row('q') + '\n', stderr: '' }), 120));
  const quick = await listRemoteTmuxSessions({ run, maxWaitMs: 20 });
  assert.deepEqual(quick.sessions, []);
  assert.equal(quick.unreachable[0]?.target, 'slow');
  await new Promise((r) => setTimeout(r, 200));
  const later = await listRemoteTmuxSessions({ run: async () => assert.fail('cached') });
  assert.deepEqual(later.sessions.map((x) => x.name), ['q']);
  removeTmuxOrigin('q', 'slow');
});

test('a session somora starts on a resource just asked is not hidden by the cached listing', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'first', target: 'busy', agent: 'ada' });
  let names = ['first'];
  const run: RemoteRun = async () => ({ ok: true, stdout: names.map((n) => row(n, Math.floor(Date.now() / 1000))).join('\n') + '\n', stderr: '' });
  assert.deepEqual((await listRemoteTmuxSessions({ run })).sessions.map((x) => x.name), ['first']);
  // Right away, in the same millisecond if need be.
  names = ['first', 'second'];
  recordTmuxOrigin({ name: 'second', target: 'busy', agent: 'ada' });
  assert.deepEqual((await listRemoteTmuxSessions({ run })).sessions.map((x) => x.name).sort(), ['first', 'second']);
  // An origin removed (kill) is not listed from the cache either.
  removeTmuxOrigin('second', 'busy');
  assert.deepEqual((await listRemoteTmuxSessions({ run: async () => assert.fail('cache is still good') })).sessions.map((x) => x.name), ['first']);
  removeTmuxOrigin('first', 'busy');
});

test('attach goes to the session the listing saw, not to a new one under the name', () => {
  const cmd = attachCommand('build-1', { sessionId: '$4', createdEpoch: 1797000000 });
  assert.match(cmd, /display-message -p -t '=build-1:' '#\{session_id\} #\{session_created\}'/);
  assert.match(cmd, /= '\$4 1797000000' \] \|\| \{/);
  assert.match(cmd, /exit 3; \}; exec tmux -u attach-session -d -f ignore-size -t '=build-1'$/, 'by name: ids start over with a new tmux server');
  // Without an id (older tmux): by exact name.
  assert.equal(attachCommand('x', null), "exec tmux -u attach-session -d -f ignore-size -t '=x'");
  assert.equal(attachCommand('x', { sessionId: '$1; rm -rf /', createdEpoch: 1 }), "exec tmux -u attach-session -d -f ignore-size -t '=x'");
});

test('a session whose origin is removed while the resource is asked is not listed; a late older answer does not replace a newer one', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'k', target: 'lag', agent: 'ada' });
  let release!: () => void;
  const slow: RemoteRun = () => new Promise((res) => { release = () => res({ ok: true, stdout: row('k') + '\n', stderr: '' }); });
  const pending = listRemoteTmuxSessions({ run: slow });
  await new Promise((r) => setTimeout(r, 5));
  removeTmuxOrigin('k', 'lag'); // killed meanwhile
  release();
  assert.deepEqual((await pending).sessions, []);
  // Older question answers after a newer one: the newer stays cached.
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'k', target: 'lag', agent: 'ada' });
  // The older question's answer lacks k (as if listed a moment too early).
  let releaseOld!: () => void;
  const old = listRemoteTmuxSessions({ run: () => new Promise((res) => { releaseOld = () => res({ ok: true, stdout: '', stderr: '' }); }) });
  await new Promise((r) => setImmediate(r));
  recordTmuxOrigin({ name: 'k2', target: 'lag', agent: 'ada' }); // newer origin: a new question
  const fresh = await listRemoteTmuxSessions({ run: async () => ({ ok: true, stdout: [row('k'), row('k2')].join('\n') + '\n', stderr: '' }) });
  assert.deepEqual(fresh.sessions.map((x) => x.name).sort(), ['k', 'k2']);
  releaseOld();
  await old;
  const after = await listRemoteTmuxSessions({ run: async () => assert.fail('the newer answer is still cached') });
  assert.deepEqual(after.sessions.map((x) => x.name).sort(), ['k', 'k2']);
  const asked = await listRemoteTmuxSessions({ fresh: true, run: async () => ({ ok: true, stdout: [row('k'), row('k2')].join('\n') + '\n', stderr: '' }) });
  assert.deepEqual(asked.sessions.map((x) => x.name).sort(), ['k', 'k2'], 'the late answer did not mark k gone');
  removeTmuxOrigin('k', 'lag');
  removeTmuxOrigin('k2', 'lag');
});

test('an earlier answer that arrives first and lacks a session does not mark it gone', async () => {
  clearRemoteListCache();
  recordTmuxOrigin({ name: 'p', target: 'race', agent: 'ada' });
  let releaseOld!: () => void;
  const old = listRemoteTmuxSessions({ run: () => new Promise((res) => { releaseOld = () => res({ ok: true, stdout: '', stderr: '' }); }) });
  await new Promise((r) => setImmediate(r));
  recordTmuxOrigin({ name: 'p2', target: 'race', agent: 'ada' });
  let releaseNew!: () => void;
  const newer = listRemoteTmuxSessions({ run: () => new Promise((res) => { releaseNew = () => res({ ok: true, stdout: [row('p'), row('p2')].join('\n') + '\n', stderr: '' }); }) });
  await new Promise((r) => setImmediate(r));
  releaseOld();
  await old;
  releaseNew();
  assert.deepEqual((await newer).sessions.map((x) => x.name).sort(), ['p', 'p2']);
  const again = await listRemoteTmuxSessions({ fresh: true, run: async () => ({ ok: true, stdout: [row('p'), row('p2')].join('\n') + '\n', stderr: '' }) });
  assert.deepEqual(again.sessions.map((x) => x.name).sort(), ['p', 'p2']);
  removeTmuxOrigin('p', 'race');
  removeTmuxOrigin('p2', 'race');
});

test('the window size of a remote session, its status line included', async () => {
  const run: RemoteRun = async (_t, command) => {
    assert.match(command, /display-message -p -t '=s1:'/);
    return { ok: true, stdout: '200 50 on\n', stderr: '' };
  };
  assert.deepEqual(await remoteFullViewSize('box', 's1', run), { cols: 200, rows: 51, statusRows: 1 });
  assert.equal(await remoteFullViewSize('box', 's1', async () => ({ ok: false, stdout: '', stderr: 'x' })), null);
});

test('commands on a resource find a Homebrew tmux', () => {
  assert.match(REMOTE_PATH_PREFIX, /\/opt\/homebrew\/bin/);
  assert.match(REMOTE_PATH_PREFIX, /^PATH="\$PATH:/, 'appended: a tmux the shell finds itself still wins');
});
