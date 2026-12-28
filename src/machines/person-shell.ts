// A shell of the person's own on a resource, for the web client's
// terminal window (docs/web.md, "Terminals").

import { getFreshConfig } from '../config/loader.ts';
import type { ClientInfo } from '../clients/hub.ts';
import type { Resource } from '../config/types.ts';
import { expandPath, platformOf } from './index.ts';
import { psText, toNativePath, windowsFolder } from './platform.ts';
import type { Machine } from './types.ts';

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The login shell there, in the resource's workspace. `sh` reads the
 *  line, so it does not matter which shell the account has. A Mac gives
 *  a command no locale, and without one its shells garble UTF-8. */
export function shellCommand(workspace?: string): string {
  const inHome = /^~(?:\/(.*))?$/s.exec(workspace ?? '~');
  const folder = inHome ? `"$HOME"${inHome[1] ? `/${quote(inHome[1])}` : ''}` : workspace!.startsWith('/') ? quote(workspace!) : `"$HOME"/${quote(workspace!)}`;
  const script = [
    `cd ${folder} 2>/dev/null || cd`,
    '[ "$(uname)" = Darwin ] && [ -z "$LC_ALL$LC_CTYPE$LANG" ] && export LC_CTYPE=UTF-8',
    'TERM=xterm-256color; export TERM',
    'exec "${SHELL:-/bin/sh}" -l',
  ].join('\n');
  return `exec sh -c ${quote(script)}`;
}

/** What opens the person's shell on `machine`. Windows has no sh: its
 *  own shell starts in the workspace, or with `null` the shell its SSH
 *  server is set to, at home (always so for Git Bash there). */
export async function terminalCommand(machine: Machine, workspace?: string): Promise<string | null> {
  const platform = await platformOf(machine);
  if (platform.os !== 'windows') return shellCommand(workspace);
  // Git Bash or Cygwin: with a PTY the SSH server of Windows ran nothing
  // but one plain command there (`cd x; bash -l` ended at once): its login
  // shell, at home.
  if (platform.shell === 'sh') return null;
  if (!workspace || workspace === '~') return null;
  return windowsShellIn(platform.exe ?? 'powershell.exe', toNativePath(await expandPath(machine, workspace)));
}

/** That shell, left open in `folder` (stays at home when it is not there).
 *  PowerShell gets its line encoded, so no quoting of the shell the SSH
 *  server runs it in can touch the path. */
export function windowsShellIn(exe: 'powershell.exe' | 'pwsh.exe' | 'cmd.exe', folder: string): string {
  // In quotes, not with carets: a command with a PTY reaches cmd another
  // way, and carets came out shifted (`^"x` as `"^x`).
  if (exe === 'cmd.exe') return `cmd.exe /k cd /d "${windowsFolder(folder)}"`;
  const line = `Set-Location -LiteralPath ${psText(folder)} -ErrorAction SilentlyContinue`;
  return `${exe} -NoLogo -NoExit -EncodedCommand ${Buffer.from(line, 'utf16le').toString('base64')}`;
}

/** A resource the person can open a terminal on. */
export interface TerminalTarget {
  name: string;
  kind: Resource['type'];
  description?: string;
  /** Why it cannot be opened now; absent when nothing speaks against it.
   *  An SSH machine is not asked first: opening it shows. */
  unavailable?: string;
}

function clientUnavailable(info: ClientInfo | undefined): string | undefined {
  if (!info?.connected) return 'not connected';
  if (info.paused) return 'paused there';
  if (info.allows !== 'files and commands') return 'commands not allowed there';
  return undefined;
}

/** In the order of config.yaml. One named `local` is left out: that
 *  name stands for the server itself. */
export async function terminalTargets(clients: () => Promise<ClientInfo[]>): Promise<TerminalTarget[]> {
  const { resources } = await getFreshConfig();
  const entries = Object.entries(resources).filter(([name, r]) => name !== 'local' && !(r.type === 'ssh' && r.externalOnly));
  const infos = entries.some(([, r]) => r.type === 'client') ? await clients() : [];
  return entries.map(([name, r]) => {
    const unavailable = r.type === 'client' ? clientUnavailable(infos.find((i) => i.id === r.id)) : undefined;
    return { name, kind: r.type, ...(r.description ? { description: r.description } : {}), ...(unavailable ? { unavailable } : {}) };
  });
}
