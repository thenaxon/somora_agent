// A link whose target nobody could resolve is not read: when the
// connection breaks during the check, the next call gets a new one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Machine, MachineFiles } from '../../machines/types.ts';
import { remoteFetch, remoteSearch } from './remote.ts';

function machine(realpath: () => Promise<string>) {
  const used: string[] = [];
  const files = {
    realpath,
    stat: async () => ({ size: 1, mtime: 0, mode: 0o100644 }),
    read: async () => (used.push('read'), Buffer.from('x')),
  } as unknown as MachineFiles;
  const m = { name: 'box', home: async () => '/home/ada', files: (fn: (f: MachineFiles) => unknown) => fn(files), run: async () => (used.push('run'), { code: 1, stdout: '', stderr: '' }) } as unknown as Machine;
  return { m, used };
}
const resource = { type: 'ssh' } as never;

test('broken connection during the check: nothing is read or searched', async () => {
  const { m, used } = machine(async () => {
    throw new Error('Not connected');
  });
  await assert.rejects(remoteFetch({ machine: m, resource, path: '/home/ada/link' }), /Not connected/);
  await assert.rejects(remoteSearch({ machine: m, resource, path: '/home/ada/link', pattern: 'x' }), /Not connected/);
  assert.deepEqual(used, []);
});

test('a link into a protected folder is refused', async () => {
  const { m, used } = machine(async () => '/home/ada/.ssh/id');
  await assert.rejects(remoteFetch({ machine: m, resource, path: '/home/ada/link' }), /read blocked/);
  assert.deepEqual(used, []);
});

test('a missing path goes on to its own error', async () => {
  const { m, used } = machine(async () => {
    throw Object.assign(new Error('No such file'), { code: 2 });
  });
  await remoteFetch({ machine: m, resource, path: '/home/ada/new' });
  assert.deepEqual(used, ['read']);
});
