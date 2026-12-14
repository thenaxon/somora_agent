// file_write / file_patch keep what an editor keeps (review 2026-11-30):
// a script's +x and a 0600 file's mode survive a patch or an overwrite,
// a symlink's target is changed (the link stays a link), appends from
// two callers both land, and mode=create refuses a file that exists.
// Run: npm test src/tools/file/write-keeps-file.test.mts (SOMORA_HOME is a
// throwaway dir under scripts/run-tests.mjs)
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../config/types.ts';
import { localPatch, localWrite } from './local.ts';

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
const agent = 'keeps-file-agent';
await mkdir(join(home!, 'agents', agent), { recursive: true });
await writeFile(join(home!, 'agents', agent, 'AGENTS.md'), `---\nname: ${agent}\n---\nTest agent.\n`);
const ws = await mkdtemp(join(tmpdir(), 'somora-keep-'));
const config = { workspace: { default: ws } } as unknown as Config;
const mode = async (p: string) => (await stat(p)).mode & 0o777;

// A script keeps +x through a patch and an overwrite.
const script = join(ws, 'run.sh');
await writeFile(script, '#!/bin/sh\necho one\n');
await chmod(script, 0o755);
await localPatch({ path: script, agent, config, oldString: 'echo one', newString: 'echo two', replaceAll: false });
assert.equal(await mode(script), 0o755, 'patch keeps +x');
assert.match(await readFile(script, 'utf8'), /echo two/);
await localWrite({ path: script, agent, config, mode: 'overwrite', content: '#!/bin/sh\necho three\n' });
assert.equal(await mode(script), 0o755, 'overwrite keeps +x');

// A private file stays private.
const secret = join(ws, 'token.env');
await writeFile(secret, 'A=1\n');
await chmod(secret, 0o600);
await localPatch({ path: secret, agent, config, oldString: 'A=1', newString: 'A=2', replaceAll: false });
assert.equal(await mode(secret), 0o600, 'patch keeps 0600');

// Through a symlink: the target changes, the link stays a link.
const target = join(ws, 'shared', 'settings.yaml');
await mkdir(join(ws, 'shared'), { recursive: true });
await writeFile(target, 'level: 1\n');
const link = join(ws, 'settings.yaml');
await symlink(target, link);
await localPatch({ path: link, agent, config, oldString: 'level: 1', newString: 'level: 2', replaceAll: false });
assert.ok((await lstat(link)).isSymbolicLink(), 'the link is still a link');
assert.equal(await readlink(link), target);
assert.equal(await readFile(target, 'utf8'), 'level: 2\n', 'the target got the edit');
await localWrite({ path: link, agent, config, mode: 'overwrite', content: 'level: 3\n' });
assert.ok((await lstat(link)).isSymbolicLink());
assert.equal(await readFile(target, 'utf8'), 'level: 3\n');

// Appends from two callers at once both land.
const log = join(ws, 'log.txt');
await writeFile(log, 'start');
await Promise.all([
  localWrite({ path: log, agent, config, mode: 'append', content: 'a\n' }),
  localWrite({ path: log, agent, config, mode: 'append', content: 'b\n' }),
]);
const lines = (await readFile(log, 'utf8')).split('\n').filter(Boolean);
assert.ok(lines.includes('a') && lines.includes('b') && lines[0] === 'start', JSON.stringify(lines));

// mode=create never overwrites, also when two race for the same name.
const fresh = join(ws, 'fresh.txt');
const results = await Promise.allSettled([
  localWrite({ path: fresh, agent, config, mode: 'create', content: 'first\n' }),
  localWrite({ path: fresh, agent, config, mode: 'create', content: 'second\n' }),
]);
assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one create wins');
const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
assert.match(String(rejected.reason), /already exists/);
assert.match(await readFile(fresh, 'utf8'), /^(first|second)\n$/);
console.log('write-keeps-file.test: ok');
process.exit(0);
