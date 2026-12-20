import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellCommand } from './person-shell.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'person-shell-')));
test.after(() => rmSync(home, { recursive: true, force: true }));
mkdirSync(join(home, "my work/it's"), { recursive: true });

/** Where the shell starts, told by the shell itself. */
const startsIn = (workspace?: string, shell: string | undefined = '/bin/sh') =>
  spawnSync('sh', ['-c', shellCommand(workspace)], { input: 'echo "at:$PWD:$TERM"\n', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, ...(shell ? { SHELL: shell } : {}) } }).stdout.match(/at:(.*):xterm-256color/)?.[1];

test('the shell starts in the workspace of the resource, else at home', () => {
  assert.equal(startsIn(), home);
  assert.equal(startsIn('~'), home);
  assert.equal(startsIn("~/my work/it's"), join(home, "my work/it's"));
  assert.equal(startsIn('my work'), join(home, 'my work'));
  assert.equal(startsIn(join(home, 'my work')), join(home, 'my work'));
  assert.equal(startsIn('~/not there'), home);
  assert.equal(startsIn('/nowhere; echo broken'), home);
});
