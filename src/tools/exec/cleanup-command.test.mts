// The hint after a background job on another machine names a delete in
// that machine's shell: Windows has no `rm --` (2026-12-29, a paired PC).
// Run: npm test src/tools/exec/cleanup-command.test.mts
import assert from 'node:assert/strict';
import { cleanupCommand, platformOf } from './remote.ts';

assert.equal(cleanupCommand('/home/ada/.somora-jobs/j1.out', null), "rm -- '/home/ada/.somora-jobs/j1'.*");
assert.equal(cleanupCommand('/home/ada/.somora-jobs/j1.out', { os: 'unix', shell: 'sh' } as never), "rm -- '/home/ada/.somora-jobs/j1'.*");
assert.equal(cleanupCommand("C:\\Users\\ada\\AppData\\Local\\somora\\Logs\\j1.out", { os: 'windows', shell: 'powershell' } as never), "Remove-Item -Path 'C:\\Users\\ada\\AppData\\Local\\somora\\Logs\\j1.*'");
assert.equal(cleanupCommand("C:\\Users\\o'neil\\j1.out", { os: 'windows', shell: 'powershell' } as never), "Remove-Item -Path 'C:\\Users\\o''neil\\j1.*'");
assert.equal(cleanupCommand('C:\\Users\\ada\\j1.out', { os: 'windows', shell: 'cmd' } as never), 'del /q "C:\\Users\\ada\\j1.*"');
// An app's machine knows its system only after it was asked: a background job can be
// the first thing, and its hint said rm -- on Windows (2026-12-29, live test).
const windows = { os: 'windows', shell: 'powershell' } as never;
let asked = 0;
assert.deepEqual(await platformOf({ knownPlatform: () => null, platform: async () => (asked++, windows) }), windows);
assert.equal(asked, 1);
assert.deepEqual(await platformOf({ knownPlatform: () => windows, platform: async () => { throw new Error('not asked'); } }), windows);
assert.equal(await platformOf({ knownPlatform: () => null, platform: async () => { throw new Error('gone'); } }), null);
assert.equal(await platformOf({}), null);
// A machine that does not answer gives no hint, quickly.
const t0 = Date.now();
assert.equal(await platformOf({ knownPlatform: () => null, platform: () => new Promise(() => {}) }, 50), null);
assert.ok(Date.now() - t0 < 1000);
console.log('cleanup-command.test: ok');
