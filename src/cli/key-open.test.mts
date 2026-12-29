import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { onPath } from './key.ts';

test('a program is on PATH only when one of its folders holds it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'somora-onpath-'));
  try {
    writeFileSync(join(dir, 'xdg-open'), '#!/bin/sh\n');
    chmodSync(join(dir, 'xdg-open'), 0o755);
    assert.equal(onPath('xdg-open', ['/nonexistent', dir].join(delimiter)), true);
    // WSL with WSLg: a screen, but no xdg-open: setup must not say it opened the browser.
    assert.equal(onPath('xdg-open', ['/nonexistent', join(dir, 'other')].join(delimiter)), false);
    assert.equal(onPath('xdg-open', ''), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
