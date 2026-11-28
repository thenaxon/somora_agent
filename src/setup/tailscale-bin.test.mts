// Which tailscale the setup assistant and the certificate renewal run:
// PATH first, the macOS app's own binary when PATH has none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAC_APP_TAILSCALE, tailscaleBin } from './tailscale-bin.ts';

const has = (...paths: string[]) => (p: string) => paths.includes(p);

test('tailscale on PATH wins, on every platform', () => {
  assert.deepEqual(tailscaleBin({ platform: 'linux', path: '/usr/bin:/bin', exists: has('/usr/bin/tailscale') }), { bin: 'tailscale', macApp: false });
  assert.deepEqual(tailscaleBin({ platform: 'darwin', path: '/opt/homebrew/bin', exists: has('/opt/homebrew/bin/tailscale', MAC_APP_TAILSCALE) }), { bin: 'tailscale', macApp: false });
});

test('a Mac with only the Tailscale app uses the binary inside the app', () => {
  assert.deepEqual(tailscaleBin({ platform: 'darwin', path: '/usr/bin:/bin', exists: has(MAC_APP_TAILSCALE) }), { bin: MAC_APP_TAILSCALE, macApp: true });
});

test('nothing found: plain `tailscale`, so the call fails as "not installed"', () => {
  assert.deepEqual(tailscaleBin({ platform: 'darwin', path: '/usr/bin', exists: has() }), { bin: 'tailscale', macApp: false });
  assert.deepEqual(tailscaleBin({ platform: 'linux', path: '/usr/bin', exists: has(MAC_APP_TAILSCALE) }), { bin: 'tailscale', macApp: false });
});
