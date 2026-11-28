// Where the Antigravity CLI (`agy`) lives. Unlike grok, somora does not
// bundle it: Google ships it with its own installer
// (https://antigravity.google), which puts it in ~/.local/bin.
//
// Looked up on every turn, so a late install or SOMORA_AGY_BIN is picked
// up without a restart. The version is read once per binary path and
// logged with each turn — agy may update itself when the person runs it
// directly, and a changed version is the first thing to check when its
// stream changes.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { agyChildEnv } from './agy-home.ts';

export interface AgyLaunch {
  bin: string;
  source: 'override' | 'local' | 'path';
  version: string | null;
}

const versions = new Map<string, Promise<string | null>>();

function readVersion(bin: string): Promise<string | null> {
  let p = versions.get(bin);
  if (!p) {
    p = new Promise((resolve) => {
      // somora's home, so not even a version check touches the person's ~/.gemini.
      execFile(bin, ['--version'], { timeout: 10_000, env: agyChildEnv() }, (err, stdout) => {
        const v = String(stdout ?? '').trim().split('\n')[0] ?? '';
        resolve(err || !v ? null : v);
      });
    });
    versions.set(bin, p);
    // A failed read (binary missing right now) is tried again next turn.
    void p.then((v) => {
      if (v === null) versions.delete(bin);
    });
  }
  return p;
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** SOMORA_AGY_BIN, else ~/.local/bin/agy, else `agy` on PATH. When none
 *  exists the override or the local path is returned anyway, so the
 *  spawn fails with a message that names it (describeAgySpawnFailure). */
export async function resolveAgyLaunch(): Promise<AgyLaunch> {
  const override = process.env.SOMORA_AGY_BIN;
  if (override && override.length > 0) return { bin: override, source: 'override', version: await readVersion(override) };
  const local = join(homedir(), '.local', 'bin', 'agy');
  if (existsSync(local)) return { bin: local, source: 'local', version: await readVersion(local) };
  const found = onPath('agy');
  if (found) return { bin: found, source: 'path', version: await readVersion(found) };
  return { bin: local, source: 'local', version: null };
}
