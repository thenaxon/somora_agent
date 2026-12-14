// file_search tells "nothing found" from "the search failed": an invalid
// pattern used to come back as count 0, and an agent concluded the text
// was not there (review 2026-11-30, C11).
// Run: npm test src/tools/file/search-errors.test.mts (SOMORA_HOME is a
// throwaway dir under scripts/run-tests.mjs)
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../config/types.ts';
import { localSearch } from './local.ts';

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
const agent = 'search-errors-agent';
await mkdir(join(home!, 'agents', agent), { recursive: true });
await writeFile(join(home!, 'agents', agent, 'AGENTS.md'), `---\nname: ${agent}\n---\nTest agent.\n`);
const ws = await mkdtemp(join(tmpdir(), 'somora-search-'));
await writeFile(join(ws, 'a.txt'), 'hello pampelmuse\n');
const config = { workspace: { default: ws } } as unknown as Config;
const search = (pattern: string, extra: Record<string, unknown> = {}) => localSearch({ path: '.', pattern, agent, config, ...extra } as never);

assert.equal(((await search('pampelmuse')) as { count: number }).count, 1);
assert.equal(((await search('banana')) as { count: number }).count, 0, 'nothing found is still a result');
await assert.rejects(search('('), /ripgrep failed.*regex parse error/s, 'an invalid pattern is an error');
await assert.rejects(search('(', { filesOnly: true }), /ripgrep failed/, 'also when only file names are asked for');
console.log('search-errors.test: ok');
process.exit(0);
