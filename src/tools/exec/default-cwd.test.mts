// exec without `cwd` runs where the file tools put relative paths: the
// pinned project's folder, else the agent's workspace (docs/builder.md).
// Before 2026-12-28 it ran in the server's own folder when no project was
// pinned, so a builder's `git status` saw whatever repository the server
// was started in.
// Run: npm test src/tools/exec/default-cwd.test.mts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../config/types.ts';
import { sessionMetaStore } from '../../storage/sessions.ts';
import { defaultLocalCwd } from './tools.ts';

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
const agent = 'default-cwd-test-agent';
await mkdir(join(home!, 'agents', agent), { recursive: true });
await writeFile(join(home!, 'agents', agent, 'AGENTS.md'), `---\nname: ${agent}\n---\nTest agent.\n`);
const workspace = await mkdtemp(join(tmpdir(), 'somora-ws-'));
const repo = await mkdtemp(join(tmpdir(), 'somora-repo-'));
const config = { workspace: { default: workspace } } as unknown as Config;
const session = '20261228-000000_pinned';
await sessionMetaStore.set(agent, session, { workdir: repo } as never);

assert.equal(await defaultLocalCwd({ agent, session, config }), repo, 'a pinned project wins');
assert.equal(await defaultLocalCwd({ agent, session: '20261228-000001_free', config }), workspace, 'else the workspace');
assert.equal(await defaultLocalCwd({ agent, config }), workspace, 'also without a session');
await rm(workspace, { recursive: true });
assert.equal(await defaultLocalCwd({ agent, config }), undefined, 'a workspace that is not there is not used');
assert.equal(await defaultLocalCwd({ agent: 'no-such-agent', config }), undefined);
console.log('default-cwd.test: ok');
