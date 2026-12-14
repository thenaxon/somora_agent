// The agent's own state report (OSC 7501) and how it meets the screen's reading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { combineStates } from './observe.ts';
import { armTapCommand, programOfCommand, programStatusOf, readTapCommand, removeTapCommand, resetTapCommand, safeName } from './program-status.ts';

test('records: the last root state counts; done and error are ready', () => {
  assert.equal(programStatusOf([]), null);
  assert.deepEqual(programStatusOf(['state=idle:app=codex', 'state=working:app=codex']), { state: 'working', app: 'codex' });
  assert.deepEqual(programStatusOf(['state=working:app=codex', 'state=done:app=codex']), { state: 'idle', app: 'codex' });
  assert.deepEqual(programStatusOf(['state=error:app=pi']), { state: 'idle', app: 'pi' });
  assert.deepEqual(programStatusOf(['state=blocked:app=codex:kind=permission']), { state: 'blocked', app: 'codex', kind: 'permission' });
  assert.equal(programStatusOf(['state=idle:app=codex', 'state=clear']), null);
  assert.equal(programStatusOf(['garbage', 'state=sleeping:app=x']), null);
});

test('records: a dialog with an id blocks until it is cleared', () => {
  const asked = ['state=idle:app=codex', 'state=blocked:app=codex:kind=question:id=startup/update'];
  assert.deepEqual(programStatusOf(asked), { state: 'blocked', app: 'codex', kind: 'question', id: 'startup/update' });
  assert.deepEqual(programStatusOf([...asked, 'state=clear:id=startup/update']), { state: 'idle', app: 'codex' });
});

test('combined with the screen: the report decides, a dialog on either side wins, another app does not count', () => {
  const working = { state: 'working' as const, app: 'codex' };
  assert.deepEqual(combineStates('codex', 'idle', 'prompt', working), { state: 'working', rule: 'program_status' });
  assert.deepEqual(combineStates('codex', 'blocked', 'somora_daemon_settings_dialog', { state: 'idle', app: 'codex' }), {
    state: 'blocked',
    rule: 'somora_daemon_settings_dialog',
  });
  assert.deepEqual(combineStates('codex', 'idle', undefined, { state: 'blocked', app: 'codex', kind: 'permission' }), {
    state: 'blocked',
    rule: 'program_status:permission',
  });
  // An earlier program's report (pi) while codex runs, or one without a name: the screen.
  assert.deepEqual(combineStates('codex', 'idle', 'x', { state: 'working', app: 'pi' }), { state: 'idle', rule: 'x' });
  assert.deepEqual(combineStates('codex', 'idle', 'x', { state: 'working' }), { state: 'idle', rule: 'x' });
  assert.deepEqual(combineStates('codex', 'unknown', undefined, null), { state: 'unknown' });
});

// The tap itself, in a tmux server of its own: what a program prints
// ends up as records, with BEL and with ST, split across writes.
test('the tap writes the records of a pane', { skip: !hasTools() }, () => {
  const sock = `somora-status-test-${process.pid}`;
  const name = `st-${process.pid}`;
  // A home of its own (the status file lives under $HOME/.cache), for the
  // tmux server too: the tap runs in its environment.
  const home = mkdtempSync(join(tmpdir(), 'somora-status-'));
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', sock, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  const sh = (cmd: string) => execFileSync('sh', ['-c', cmd.replaceAll('tmux ', `tmux -L ${sock} `)], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  try {
    tmux('new-session', '-d', '-s', name, '-x', '80', '-y', '20', 'sh');
    sh(resetTapCommand(name));
    sh(armTapCommand(name));
    sh(armTapCommand(name)); // a second arm keeps the tap (no toggle)
    assert.equal(tmux('display-message', '-p', '-t', `=${name}:`, '#{pane_pipe}').trim(), '1');
    tmux('send-keys', '-t', `=${name}:`, '-l', `printf '\\033]7501;state=working:app=pi\\033\\\\'; printf 'x\\033]7501;sta'; sleep 0.3; printf 'te=idle:app=pi\\007\\n'`);
    tmux('send-keys', '-t', `=${name}:`, 'Enter');
    let out = '';
    for (let i = 0; i < 30 && !out.includes('state=idle'); i++) {
      execFileSync('sleep', ['0.1']);
      out = sh(readTapCommand(name));
    }
    assert.deepEqual(out.trim().split('\n'), ['state=working:app=pi', 'state=idle:app=pi']);
    // One file per pane; kill's cleanup takes them.
    assert.match(sh('ls "$HOME/.cache/somora-tmux"'), new RegExp(`^${name}\\.%\\d+\\.status$`, 'm'));
    sh(removeTapCommand(name));
    assert.equal(sh('ls "$HOME/.cache/somora-tmux"').trim(), '');
    // Reading with no file (no tap, no perl) is no error: no records.
    assert.equal(sh(readTapCommand(name)), '');
    assert.equal(sh(`${readTapCommand('no-such-session')}; echo rc=$?`).trim(), 'rc=0');
  } finally {
    try {
      tmux('kill-server');
    } catch {
      /* gone */
    }
    rmSync(home, { recursive: true, force: true });
  }
});

function hasTools(): boolean {
  try {
    execFileSync('sh', ['-c', 'command -v tmux && command -v perl'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('the program a command line starts', () => {
  assert.equal(programOfCommand('pi --model x'), 'pi');
  assert.equal(programOfCommand('/usr/local/bin/codex -m gpt'), 'codex');
  assert.equal(programOfCommand('env PI_CODING_AGENT_DIR=/x pi'), 'pi');
  assert.equal(programOfCommand('env -u FOO CODEX_HOME=/y codex'), 'codex');
  assert.equal(programOfCommand('CODEX_HOME=/y codex'), 'codex');
  assert.equal(programOfCommand('  '), undefined);
});

test('a session name becomes one safe file name part', () => {
  assert.equal(safeName('build-1_a'), 'build-1_a');
  assert.equal(safeName('../etc/x'), '%2e%2e%2fetc%2fx');
  assert.equal(safeName('a b.c'), 'a%20b%2ec');
});

test('records: another program in the pane starts over', () => {
  // Codex left with its update question open; then pi runs there.
  const lines = ['state=blocked:app=codex:kind=question:id=startup/update', 'state=idle:app=pi'];
  assert.deepEqual(programStatusOf(lines), { state: 'idle', app: 'pi' });
});
