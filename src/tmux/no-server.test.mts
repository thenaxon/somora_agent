import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNoTmuxServer } from './no-server.ts';

test('both ways tmux says that no server runs count as no sessions', () => {
  assert.equal(isNoTmuxServer('no server running on /tmp/tmux-1000/default'), true);
  // After a restart the socket file is gone (macOS: /private/tmp/…).
  assert.equal(isNoTmuxServer('error connecting to /private/tmp/tmux-501/default (No such file or directory)'), true);
  assert.equal(isNoTmuxServer('Command failed: tmux list-sessions\nerror connecting to /tmp/tmux-1000/default (No such file or directory)\n'), true);
});

test('other failures stay errors', () => {
  assert.equal(isNoTmuxServer('error connecting to /tmp/tmux-1000/default (Permission denied)'), false);
  assert.equal(isNoTmuxServer('sh: 1: tmux: not found'), false);
  assert.equal(isNoTmuxServer("can't find session: x"), false);
  assert.equal(isNoTmuxServer(''), false);
});
