// A Windows PC paired through the somora app, seen from the server: the
// app takes and gives C:\x, somora's rules work on /C:/x (as for an SSH
// resource on Windows). Against a stand-in for the line to the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Opener, OperationHandlers } from '../clients/link.ts';
import type { Request } from '../clients/protocol.ts';
import type { ClientResource } from '../config/types.ts';
import { clientMachine } from './client.ts';
import { expandPath } from './index.ts';
import { remoteFetch, remoteWrite } from '../tools/file/remote.ts';
import { terminalCommand } from './person-shell.ts';

/** The app on a PC: files under C:\Users\ada, kept in a map. */
function pc(): { to: Opener; asked: Request[]; files: Map<string, Buffer> } {
  const asked: Request[] = [];
  const files = new Map<string, Buffer>([['c:\\users\\ada\\notes\\a.txt', Buffer.from('grüße\n')]]);
  // Windows does not mind the case of a name.
  const key = (p: unknown) => String(p).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const to: Opener = {
    open(request: Request, h: OperationHandlers) {
      asked.push(request);
      const input: Buffer[] = [];
      const answer = () => {
        const p = key(request.path);
        switch (request.op) {
          case 'info':
            return h.onDone({ home: 'C:\\Users\\ada', user: 'ada', host: 'PC', os: 'Windows 10.0.26300', uptime: 'up 1:00' });
          case 'realpath':
            // Windows gives the real name: case and short names resolved.
            return h.onDone(String(request.path).replace(/\\SSH~1\b/i, '\\.ssh').replace(/\\NOTES\b/, '\\notes'));
          case 'stat':
            return files.has(p) ? h.onDone({ size: files.get(p)!.length, mtime: 0, mode: 0o100666 }) : p === 'c:\\users\\ada\\notes' ? h.onDone({ size: 0, mtime: 0, mode: 0o40777 }) : h.onFail(Object.assign(new Error('No such file or directory'), { code: 'ENOENT' }) as never);
          case 'read':
            h.onData(1, files.get(p)!);
            return h.onDone(null);
          case 'mkdir':
            return h.onDone(null);
          case 'run':
          case 'search':
            return h.onDone({ code: 0, truncated: false });
          default:
            return h.onDone(null);
        }
      };
      if (request.op !== 'write') queueMicrotask(answer);
      return {
        input: (d: Buffer) => void input.push(d),
        end: () => {
          files.set(key(request.path), Buffer.concat(input));
          h.onDone(null);
        },
        resize: () => undefined,
        cancel: () => undefined,
      };
    },
  };
  return { to, asked, files };
}

const resource: ClientResource = { type: 'client', id: 'c_pc' } as ClientResource;

test('paths: somora writes /C:/x, the app is asked for C:\\x, and its answers come back as /C:/x', async () => {
  const { to, asked } = pc();
  const machine = clientMachine('pc', resource, { agent: 'ada' }, to);
  assert.equal(await machine.home(), '/C:/Users/ada');
  assert.deepEqual(await machine.platform!(), { os: 'windows', shell: 'powershell', exe: 'powershell.exe', app: true });
  for (const given of ['C:\\Users\\ada\\notes\\a.txt', 'C:/Users/ada/notes/a.txt', 'notes/a.txt', '~/notes/a.txt', '/Users/ada/notes/a.txt']) {
    assert.equal(await expandPath(machine, given), '/C:/Users/ada/notes/a.txt', given);
  }
  const { remotePath, buf } = await remoteFetch({ machine, resource, path: 'C:\\Users\\ada\\NOTES\\a.txt' });
  assert.equal(buf.toString(), 'grüße\n');
  assert.equal(remotePath, '/C:/Users/ada/NOTES/a.txt');
  assert.ok(asked.some((r) => r.op === 'read' && r.path === 'C:\\Users\\ada\\NOTES\\a.txt'));
  assert.ok(!asked.some((r) => typeof r.path === 'string' && r.path.startsWith('/')), 'no /C: reaches the app');
  assert.equal(await machine.files((f) => f.realpath('/C:/Users/ada/NOTES')), '/C:/Users/ada/notes');
});

test('the keys stay closed in every spelling, and through what Windows resolves', async () => {
  const { to, files } = pc();
  files.set('c:\\users\\ada\\.ssh\\id_ed25519', Buffer.from('key'));
  const machine = clientMachine('pc', resource, { agent: 'ada' }, to);
  for (const path of ['C:\\Users\\ada\\.ssh\\id_ed25519', 'C:/Users/ada/.SSH/id_ed25519', '~/.ssh./id_ed25519', 'C:\\Users\\ada\\SSH~1\\id_ed25519', 'C:\\ProgramData\\ssh\\administrators_authorized_keys']) {
    await assert.rejects(remoteFetch({ machine, resource, path }), /blocked|short|ssh/i, path);
  }
  await assert.rejects(remoteWrite({ machine, resource, path: 'C:\\ProgramData\\ssh\\administrators_authorized_keys', content: 'x', mode: 'overwrite' }), /blocked|ssh/i);
});

test('commands go as they are, in Windows PowerShell, in the folder as Windows writes it', async () => {
  const { to, asked } = pc();
  const machine = clientMachine('pc', resource, { agent: 'ada' }, to);
  await machine.home();
  await machine.run('Get-ChildItem', { cwd: '/C:/Users/ada/notes' });
  const run = asked.find((r) => r.op === 'run')!;
  assert.deepEqual([run.command, run.cwd], ['Get-ChildItem', 'C:\\Users\\ada\\notes']);
  await machine.search({ path: '/C:/Users/ada', pattern: 'x' });
  assert.equal(asked.find((r) => r.op === 'search')!.path, 'C:\\Users\\ada');
  assert.equal(machine.knownPlatform!()?.os, 'windows');
  const shell = await terminalCommand(machine, '~/notes');
  assert.match(shell!, /^powershell\.exe -NoLogo -NoExit -EncodedCommand /);
  assert.match(Buffer.from(shell!.split(' ').at(-1)!, 'base64').toString('utf16le'), /Set-Location -LiteralPath/);
  assert.equal(await terminalCommand(machine), null);
});
