// `somora agy [args...]` — run Google's Antigravity CLI with somora's home.
//
// agy is installed by Google's installer, not bundled (engine/agy-bin.ts).
// It runs here with somora's own home (engine/agy-home.ts): `somora agy
// login` signs in there, and the login is kept in step with ~/.gemini when
// you use agy yourself too.

import { spawnSync } from 'node:child_process';
import { resolveAgyLaunch } from '../engine/agy-bin.ts';
import { agyChildEnv, agyTokenExpiry, somoraAgyHome, somoraAgyTokenPath, syncAgyHome, userAgyTokenPath } from '../engine/agy-home.ts';

export async function runAgyCli(args: string[]): Promise<number> {
  syncAgyHome();
  const launch = await resolveAgyLaunch();
  const label = launch.version ? `${launch.bin}, ${launch.version}` : `${launch.bin} — not found; install it with: curl -fsSL https://antigravity.google/cli/install.sh | bash`;
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    const expiry = agyTokenExpiry(somoraAgyTokenPath());
    process.stdout.write(
      [
        `somora agy — Antigravity CLI (${label})`,
        '',
        'Usage: somora agy <agy args...>',
        '  somora agy login      sign in with your Google account (prints a link, then asks for the code)',
        '  somora agy models     models your account offers',
        '  somora agy --version',
        '',
        `agy home (somora): ${somoraAgyHome()}`,
        `agy login (yours): ${userAgyTokenPath()}  (kept in step when you use agy yourself)`,
        `Login:             ${expiry > 0 ? `token valid until ${new Date(expiry).toISOString().replace('T', ' ').slice(0, 16)} UTC (renewed by agy)` : 'none — run `somora agy login`'}`,
        '',
      ].join('\n'),
    );
    return 0;
  }
  // agy has no `login` command of its own; its ACP server signs in and exits.
  const argv = args[0] === 'login' ? ['acp', '--login', ...args.slice(1)] : args;
  const result = spawnSync(launch.bin, argv, { stdio: 'inherit', env: agyChildEnv() });
  if (result.error) {
    process.stderr.write(`somora agy: ${result.error.message}\n`);
    return 1;
  }
  const sync = syncAgyHome();
  if (args[0] === 'login' && sync.action === 'pushed') {
    process.stdout.write(`somora: the new agy login was also copied to ${sync.userTokenPath}\n`);
  }
  return result.status ?? 1;
}
