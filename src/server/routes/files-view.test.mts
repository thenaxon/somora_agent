// /files/view shows the head of a big text file without reading it whole
// (review 2026-11-30, P2), and a small one in full.
// Run: npm test src/server/routes/files-view.test.mts
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { registerFilesRoutes } from './files.ts';

const app = new Hono();
registerFilesRoutes(app);
const dir = await mkdtemp(join(tmpdir(), 'somora-files-view-'));
const view = async (p: string) => (await app.request(`/files/view?path=${encodeURIComponent(p)}`)).json() as Promise<{ kind: string; bytes: number; content: string; truncated: boolean }>;

await writeFile(join(dir, 'small.log'), 'eins\nzwei\n');
const small = await view(join(dir, 'small.log'));
assert.equal(small.content, 'eins\nzwei\n');
assert.equal(small.truncated, false);

// 3 MB of multi-byte text, larger than the 800 KB that are read.
const line = 'Grüße aus dem Log — ünd wéiter ✓\n';
await writeFile(join(dir, 'big.log'), line.repeat(Math.ceil(3_000_000 / Buffer.byteLength(line))));
const big = await view(join(dir, 'big.log'));
assert.ok(big.bytes > 3_000_000);
assert.equal(big.truncated, true);
assert.ok(big.content.startsWith(line + line));
assert.ok(big.content.length <= 200_000 + 60, `content ${big.content.length} chars`);
assert.ok(!big.content.slice(0, 200_000).includes('�'), 'no broken character in what is shown');
console.log('files-view.test: ok');
process.exit(0);
