// A connection in use is not idle: against an SSH server in this process.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';

const home = mkdtempSync(join(tmpdir(), 'somora-ssh-'));
process.env.SOMORA_HOME = home;
const { poolSnapshot, setIdleTimeoutForTests, shutdownSshPool } = await import('./pool.ts');
const { sshMachine } = await import('../machines/ssh.ts');

const pem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
writeFileSync(join(home, 'key'), pem(), { mode: 0o600 });
const server = new ssh2.Server({ hostKeys: [pem()] }, (client) => {
  client.on('error', () => {});
  client.on('authentication', (ctx) => ctx.accept());
  client.on('session', (accept) =>
    accept().on('exec', (accept, _reject, info) => {
      const stream = accept();
      if (info.command === 'drop') return void setTimeout(() => client.end(), 50);
      setTimeout(() => {
        stream.write('done');
        stream.exit(0);
        stream.end();
      }, Number(info.command));
    }),
  );
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const resource = { type: 'ssh', host: '127.0.0.1', port: (server.address() as AddressInfo).port, user: 'ada', keyPath: join(home, 'key'), allowBlocked: [], externalOnly: false } as never;
after(async () => {
  await shutdownSshPool();
  server.close();
  rmSync(home, { recursive: true, force: true });
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a command may run longer than the idle time; after it the connection closes', async () => {
  setIdleTimeoutForTests(150);
  const box = sshMachine('box', resource);
  const r = await box.run('600');
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, 'done', '']);
  assert.equal(poolSnapshot().length, 1, 'kept for the next command');
  await wait(400);
  assert.equal(poolSnapshot().length, 0, 'closed once idle');
});

test('a short command beside a long one does not start the clock', async () => {
  setIdleTimeoutForTests(150);
  const box = sshMachine('box', resource);
  const long = box.run('700');
  await box.run('10');
  assert.equal((await long).stdout, 'done');
});

test('a connection lost under a command says so', async () => {
  const r = await sshMachine('box', resource).run('drop');
  assert.equal(r.code, null);
  assert.match(r.stderr, /channel closed after \d+ms without an exit code/);
});
