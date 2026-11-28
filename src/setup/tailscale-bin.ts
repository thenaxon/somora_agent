// Which `tailscale` to run. On Linux and with the standalone macOS build
// it is on PATH. The macOS app (App Store or Tailscale's own download)
// brings its command line inside the app and puts nothing on PATH unless
// the person turns on "Install CLI" in its settings — so a Mac with a
// running Tailscale looked like one without (release rehearsal
// 2026-11-22: setup offered to install it and opened the App Store).
// The binary in the app takes the same arguments (checked on macOS 27.2,
// Tailscale 1.94.1 from the App Store: `status --json` answers as usual).

import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const MAC_APP_TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export interface TailscaleBin {
  /** What to spawn: `tailscale`, or the app's binary on macOS. */
  bin: string;
  /** The macOS app's binary: it connects from the app, not with `tailscale up`. */
  macApp: boolean;
}

/** `tailscale` on PATH first; on macOS the app's binary when PATH has none. */
export function tailscaleBin(opts: { platform?: NodeJS.Platform; path?: string; exists?: (p: string) => boolean } = {}): TailscaleBin {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? existsSync;
  const path = opts.path ?? process.env.PATH ?? '';
  if (path.split(delimiter).some((dir) => dir.length > 0 && exists(join(dir, 'tailscale')))) return { bin: 'tailscale', macApp: false };
  if (platform === 'darwin' && exists(MAC_APP_TAILSCALE)) return { bin: MAC_APP_TAILSCALE, macApp: true };
  return { bin: 'tailscale', macApp: false };
}

/**
 * The `tailscale cert` call for this binary. The macOS app from the App
 * Store runs sandboxed and may not write outside its own folder (checked:
 * "open …/c.crt.tmp…: operation not permitted"), so it prints both files
 * (`-` = stdout) and somora writes them (writePemPair). Everywhere else
 * tailscale writes the files itself, as before.
 */
export function tailscaleCertCommand(
  t: TailscaleBin,
  certPath: string,
  keyPath: string,
  host: string,
  minValidity: string | null,
): { args: string[]; toStdout: boolean } {
  const toStdout = t.macApp;
  return {
    args: ['cert', ...(minValidity ? ['--min-validity', minValidity] : []), '--cert-file', toStdout ? '-' : certPath, '--key-file', toStdout ? '-' : keyPath, host],
    toStdout,
  };
}

/** Split what `tailscale cert --cert-file - --key-file -` printed into the
 *  certificate chain and the key, and write both (key 0600), each by a
 *  rename so a reader never sees half a file. False when either is missing. */
export function writePemPair(stdout: string, certPath: string, keyPath: string): boolean {
  const blocks = stdout.match(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g) ?? [];
  const certs = blocks.filter((b) => b.startsWith('-----BEGIN CERTIFICATE-----'));
  const key = blocks.find((b) => /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(b));
  if (certs.length === 0 || !key) return false;
  const put = (path: string, text: string, mode: number): void => {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${text}\n`, { mode });
    renameSync(tmp, path);
  };
  put(keyPath, key, 0o600);
  put(certPath, certs.join('\n'), 0o644);
  return true;
}
