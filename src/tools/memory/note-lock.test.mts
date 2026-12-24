// The memory note lock holds across processes: several processes doing a
// slow read-change-write on one file lose nothing; a lock left behind by a
// dead process is taken over.

import '../../testing/isolated-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { noteLockPath, withNoteLock } from './note-lock.ts';

const lockModule = join(dirname(fileURLToPath(import.meta.url)), 'note-lock.ts');

function child(home: string, file: string, tag: string, rounds: number): Promise<number> {
  const script = `
    const { withNoteLock } = await import(${JSON.stringify(lockModule)});
    const { readFileSync, writeFileSync } = await import('node:fs');
    for (let i = 0; i < ${rounds}; i++) {
      await withNoteLock('agent', 'shared note', async () => {
        const before = readFileSync(${JSON.stringify(file)}, 'utf8');
        await new Promise((r) => setTimeout(r, 5));
        writeFileSync(${JSON.stringify(file)}, before + ${JSON.stringify(tag)} + i + '\\n');
      }, { home: ${JSON.stringify(home)} });
    }`;
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [...process.execArgv, '--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'inherit'] });
    p.on('error', reject);
    p.on('exit', (code) => resolve(code ?? -1));
  });
}

test('four processes appending under the lock lose no line', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const file = join(home, 'note.md');
  writeFileSync(file, '');
  const codes = await Promise.all(['a', 'b', 'c', 'd'].map((t) => child(home, file, t, 15)));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 60);
  for (const t of ['a', 'b', 'c', 'd']) {
    for (let i = 0; i < 15; i++) assert.ok(lines.includes(`${t}${i}`), `${t}${i} missing`);
  }
});

test('a lock left by a dead process is taken over at once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  // A pid that does not exist (beyond the usual pid_max).
  writeFileSync(path, '999999999');
  const start = Date.now();
  const got = await withNoteLock('agent', 'n', async () => 'ran', { home });
  assert.equal(got, 'ran');
  assert.ok(Date.now() - start < 1000);
});

test('the lock is released when the edit throws', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  await assert.rejects(withNoteLock('agent', 'n', async () => { throw new Error('boom'); }, { home }), /boom/);
  assert.equal(await withNoteLock('agent', 'n', async () => 'again', { home }), 'again');
  // No lock and no draft left behind.
  assert.deepEqual(readdirSync(dirname(noteLockPath('agent', 'n', home))), []);
});

test('lock names are flat and of fixed length, also for long slugs', () => {
  const p = noteLockPath('my agent', 'wiki/some page', '/h');
  assert.equal(dirname(p), '/h/locks/memory');
  assert.equal(noteLockPath('a', 'x'.repeat(250), '/h').length, p.length);
  assert.notEqual(noteLockPath('a', 'b', '/h'), noteLockPath('a', 'c', '/h'));
});

test('a live holder keeps its lock however long it takes; the waiter gives up', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  // Our own pid: alive. Five minutes old must not make it stale.
  writeFileSync(path, `${process.pid} sometoken`);
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000);
  utimesSync(path, fiveMinAgo, fiveMinAgo);
  await assert.rejects(withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 300 }), /being edited by another session/);
  assert.equal(readFileSync(path, 'utf8'), `${process.pid} sometoken`);
});

test('an unreadable lock path fails at the deadline instead of spinning', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(path, { recursive: true });
  const start = Date.now();
  await assert.rejects(withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 300 }), /being edited/);
  assert.ok(Date.now() - start < 2000);
});

test('release leaves a lock that is not ours alone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  // Our lock was taken over and replaced by another file meanwhile.
  await withNoteLock('agent', 'n', async () => { rmSync(path); writeFileSync(path, '1 someone-else'); }, { home });
  assert.equal(readFileSync(path, 'utf8'), '1 someone-else');
});

test('several waiters on one dead lock: still one holder at a time', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const file = join(home, 'note.md');
  writeFileSync(file, '');
  const path = noteLockPath('agent', 'shared note', home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '999999999 dead');
  const codes = await Promise.all(['a', 'b', 'c', 'd', 'e', 'f'].map((t) => child(home, file, t, 5)));
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 30);
});

test('a dangling link at the lock path fails at the deadline instead of spinning', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(join(home, 'nowhere'), path);
  const start = Date.now();
  await assert.rejects(withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 300 }), /being edited/);
  assert.ok(Date.now() - start < 2000);
});

test('a reclaim guard left by a dead process is cleared and the stale lock taken over', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '999999999 dead');
  writeFileSync(`${path}.reclaim`, '999999999 dead-reclaimer');
  assert.equal(await withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 2000 }), 'ran');
});

test('a reclaim guard of a live process is respected', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '999999999 dead');
  writeFileSync(`${path}.reclaim`, `${process.pid} live-reclaimer`);
  await assert.rejects(withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 300 }), /being edited/);
  assert.equal(readFileSync(path, 'utf8'), '999999999 dead');
});

test('a FIFO at the lock path fails at the deadline instead of hanging', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  try {
    execFileSync('mkfifo', [path], { stdio: 'ignore' });
  } catch {
    t.skip('mkfifo not allowed here');
    return;
  }
  await assert.rejects(withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 300 }), /being edited/);
});

test('a lock of a live pid older than ten minutes is left over (pid reused) and taken over', async () => {
  const home = mkdtempSync(join(tmpdir(), 'note-lock-'));
  const path = noteLockPath('agent', 'n', home);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${process.pid} from-before-a-restart`);
  utimesSync(path, new Date(0), new Date(0));
  assert.equal(await withNoteLock('agent', 'n', async () => 'ran', { home, waitMs: 2000 }), 'ran');
});
