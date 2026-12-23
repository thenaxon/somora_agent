import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isClickAfterContextMenu, noteContextMenu } from './ctrl-click.ts';

test('the click right after a ctrl+click menu is swallowed', () => {
  noteContextMenu(10_000);
  assert.equal(isClickAfterContextMenu({ ctrlKey: true }, 10_050), true);
});

test('a plain click after a right-click menu still opens', () => {
  noteContextMenu(20_000);
  assert.equal(isClickAfterContextMenu({ ctrlKey: false }, 20_100), false);
});

test('a ctrl+click long after the last menu is a click (Linux, Windows)', () => {
  noteContextMenu(30_000);
  assert.equal(isClickAfterContextMenu({ ctrlKey: true }, 35_000), false);
});
