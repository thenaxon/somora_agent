// The hint after a background job on another machine names a delete in
// that machine's shell: Windows has no `rm --` (2026-12-29, a paired PC).
// Run: npm test src/tools/exec/cleanup-command.test.mts
import assert from 'node:assert/strict';
import { cleanupCommand } from './remote.ts';

assert.equal(cleanupCommand('/home/ada/.somora-jobs/j1.out', null), "rm -- '/home/ada/.somora-jobs/j1'.*");
assert.equal(cleanupCommand('/home/ada/.somora-jobs/j1.out', { os: 'unix', shell: 'sh' } as never), "rm -- '/home/ada/.somora-jobs/j1'.*");
assert.equal(cleanupCommand("C:\\Users\\ada\\AppData\\Local\\somora\\Logs\\j1.out", { os: 'windows', shell: 'powershell' } as never), "Remove-Item -Path 'C:\\Users\\ada\\AppData\\Local\\somora\\Logs\\j1.*'");
assert.equal(cleanupCommand("C:\\Users\\o'neil\\j1.out", { os: 'windows', shell: 'powershell' } as never), "Remove-Item -Path 'C:\\Users\\o''neil\\j1.*'");
assert.equal(cleanupCommand('C:\\Users\\ada\\j1.out', { os: 'windows', shell: 'cmd' } as never), 'del /q "C:\\Users\\ada\\j1.*"');
console.log('cleanup-command.test: ok');
