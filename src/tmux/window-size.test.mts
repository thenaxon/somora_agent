import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GrowingWindow, parseViewSize, releaseWindow, resizeCommand } from './window-size.ts';

const settle = () => new Promise((r) => setTimeout(r, 200));
function window(key: string, statusRows = 1) {
  const sizes: string[] = [];
  return { sizes, w: new GrowingWindow(key, statusRows, async (c, r) => (sizes.push(`${c}x${r}`), true)) };
}

test('the window plus its status lines', () => {
  assert.deepEqual(parseViewSize('160 45 on\n'), { cols: 160, rows: 46, statusRows: 1 });
  assert.deepEqual(parseViewSize('160 45 off'), { cols: 160, rows: 45, statusRows: 0 });
  assert.deepEqual(parseViewSize('160 45 3'), { cols: 160, rows: 48, statusRows: 3 });
  assert.equal(parseViewSize(''), null);
});

test('grows with the viewer, once per drag, and goes back when it leaves', async () => {
  const { w, sizes } = window('a');
  for (let i = 0; i < 20; i++) w.viewer(170 + i, 50 + i);
  await settle();
  assert.deepEqual(sizes, ['189x68'], 'the status line is the viewer\'s, not the window\'s');
  await w.release();
  await w.release();
  assert.deepEqual(sizes, ['189x68', '160x45']);
  w.viewer(300, 90);
  await settle();
  assert.equal(sizes.length, 2, 'a viewer that left sets nothing');
});

test('never smaller than an agent needs, and each side for itself', async () => {
  const { w, sizes } = window('b');
  w.viewer(80, 24);
  await settle();
  assert.deepEqual(sizes, []);
  w.viewer(220, 24);
  await settle();
  w.viewer(90, 61);
  await settle();
  assert.deepEqual(sizes, ['220x45', '160x60']);
  await w.release();
});

test('the next viewer starts from the agent\'s size, the old one cannot change it any more', async () => {
  const old = window('c');
  old.w.viewer(200, 61);
  await settle();
  await releaseWindow('c');
  assert.deepEqual(old.sizes, ['200x60', '160x45']);
  const next = window('c');
  next.w.viewer(210, 61);
  await settle();
  await old.w.release(); // its socket closes late
  assert.deepEqual(next.sizes, ['210x60']);
  assert.equal(old.sizes.length, 2);
  await next.w.release();
});

test('a viewer that comes while the old size is still being restored waits for it', async () => {
  const done: string[] = [];
  const slow = new GrowingWindow('d', 1, async (c) => (await settle(), done.push(String(c)), true));
  slow.viewer(200, 61);
  await settle();
  await settle();
  void slow.release(); // its socket closed
  await releaseWindow('d');
  assert.deepEqual(done, ['200', '160']);
});

test('a resize that failed counts as not done, and the way back is tried again', async () => {
  const asked: string[] = [];
  let works = false;
  const w = new GrowingWindow('e', 1, async (c) => {
    asked.push(String(c));
    if (!works) throw new Error('connection lost');
    return true;
  }, 50);
  w.viewer(200, 61);
  await settle();
  w.viewer(200, 61);
  await settle();
  assert.deepEqual(asked, ['200', '200']);
  await w.release();
  works = true;
  await settle();
  assert.deepEqual(asked, ['200', '200', '160', '160']);
  await releaseWindow('e');
  assert.equal(asked.length, 4);
});

test('every window of that session, never of another one with its name', { skip: !hasTmux() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'somora-size-'));
  const env = { ...process.env, TMUX_TMPDIR: dir, TMUX: '' };
  const sh = (c: string) => execFileSync('sh', ['-c', c], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const sizes = () => sh("tmux list-windows -t '=s' -F '#{window_width}x#{window_height}'").split('\n');
  try {
    sh('tmux -f /dev/null new-session -d -s s -x 160 -y 45 cat; tmux new-window -d -t "=s:" cat; tmux new-session -d -s s2 -x 100 -y 30 cat');
    const [sessionId, created] = sh("tmux display-message -p -t '=s:' '#{session_id} #{session_created}'").split(' ');
    const is = { sessionId, createdEpoch: Number(created) };
    sh(resizeCommand('tmux', 's', is, 210, 60));
    assert.deepEqual(sizes(), ['210x60', '210x60']);
    assert.equal(sh("tmux display-message -p -t '=s2:' '#{window_width}'"), '100');
    assert.throws(() => sh(resizeCommand('tmux', 's', { ...is, createdEpoch: is.createdEpoch - 5 }, 160, 45)));
    assert.throws(() => sh(resizeCommand('tmux', 's', { ...is, sessionId: '$99' }, 160, 45)));
    assert.deepEqual(sizes(), ['210x60', '210x60']);
    sh(resizeCommand('tmux', 's', { sessionId: null, createdEpoch: is.createdEpoch }, 160, 45));
    assert.deepEqual(sizes(), ['160x45', '160x45']);
  } finally {
    try { sh('tmux kill-server'); } catch { /* gone */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function hasTmux(): boolean {
  try { execFileSync('tmux', ['-V']); return true; } catch { return false; }
}
