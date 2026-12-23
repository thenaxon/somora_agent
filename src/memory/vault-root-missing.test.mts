// A sweep over a vault whose root is gone (network share down) must
// fail, not treat the vault as empty and drop every vault row as stale.
// Run: npx tsx --test src/memory/vault-root-missing.test.mts
import '../testing/isolated-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MemoryConfig } from '../config/types.ts';
import { MemoryManager } from './manager.ts';

test('a missing vault root makes the sweep throw and keeps the indexed vault rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'somora-vault-root-'));
  const vault = join(dir, 'vault');
  mkdirSync(join(vault, 'notes'), { recursive: true });
  writeFileSync(join(vault, 'notes', 'garden.md'), '# Garden\n\nThe pool sits next to the terrace.\n');
  mkdirSync(join(dir, 'empty'));
  // An unknown provider makes the embedder fail → FTS-only, no model download.
  const config = { embedding: { provider: 'test-none', model: 'x' }, chunking: { targetTokens: 400, overlapTokens: 80 } } as unknown as MemoryConfig;
  const mgr = new MemoryManager({
    agent: '_vault_root_test',
    config,
    obsidian: { vaultPath: vault },
    indexVault: true,
    openOnly: true,
    dbPath: join(dir, 'index.db'),
    memoryRoot: join(dir, 'empty'),
  });
  try {
    await mgr.init();
    const files = () => (mgr.rawDb()!.db.prepare(`SELECT COUNT(*) AS n FROM files`).get() as { n: number }).n;
    const first = await mgr.reindexAll();
    assert.equal(first.indexed, 1);
    assert.equal(files(), 1);

    rmSync(vault, { recursive: true, force: true });
    await assert.rejects(mgr.reindexAll(), (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
    assert.equal(files(), 1, 'the vault row survives the outage');

    // A file deleted inside a reachable vault is still dropped.
    mkdirSync(vault);
    await mgr.reindexAll();
    assert.equal(files(), 0);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
