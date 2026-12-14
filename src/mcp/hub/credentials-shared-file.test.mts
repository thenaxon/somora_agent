// Two MCP servers keep their OAuth credentials in ONE file under different
// keys and refresh at the same moment: both rotated tokens must end up in
// the file. The refresh lock used to carry the key in its name, so the
// two read-modify-writes ran side by side and one wrote back the other's
// old, already rotated-away token (review 2026-11-30, C8).
// Run: npm test src/mcp/hub/credentials-shared-file.test.mts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpOAuthRefreshSchema } from '../../config/types.ts';
import { OAuthRefreshProvider } from './credentials.ts';

let seq = 0;
const srv = createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => (body += c.toString()));
  req.on('end', () => {
    const j = JSON.parse(body || '{}') as { refresh_token: string };
    const n = ++seq;
    // Slow enough that two refreshes overlap when nothing serialises them.
    setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ access_token: `access-${j.refresh_token}-${n}`, refresh_token: `${j.refresh_token}-next`, expires_in: 3600 }));
    }, 150);
  });
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const port = (srv.address() as { port: number }).port;

const dir = mkdtempSync(join(tmpdir(), 'somora-cred-shared-'));
const file = join(dir, 'credentials.json');
const soon = Date.now() + 1000; // inside the refresh skew: both refresh now
writeFileSync(
  file,
  JSON.stringify({
    aOauth: { accessToken: 'a-old', refreshToken: 'ra', expiresAt: soon },
    bOauth: { accessToken: 'b-old', refreshToken: 'rb', expiresAt: soon },
    other: { keep: true },
  }),
);
const provider = (key: string) =>
  new OAuthRefreshProvider(
    McpOAuthRefreshSchema.parse({ type: 'oauth-refresh', credentialFile: file, credentialKey: key, tokenEndpoint: `http://127.0.0.1:${port}/token` }),
    {},
  );
const [ha, hb] = await Promise.all([provider('aOauth').resolveHeaders(), provider('bOauth').resolveHeaders()]);
assert.match(String(Object.values(ha).join(' ')), /access-ra-/);
assert.match(String(Object.values(hb).join(' ')), /access-rb-/);

const doc = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { refreshToken?: string; keep?: boolean }>;
assert.equal(doc.aOauth?.refreshToken, 'ra-next', 'a kept its rotated token');
assert.equal(doc.bOauth?.refreshToken, 'rb-next', 'b kept its rotated token');
assert.equal(doc.other?.keep, true, 'other keys untouched');
srv.close();
console.log('credentials-shared-file.test: ok');
process.exit(0);
