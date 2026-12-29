// What kind of machine a resource is, and what that means for the
// commands and paths somora sends it (docs/resources.md, "Windows").
//
// Windows is told by the home folder: its SSH server's SFTP answers
// `realpath('.')` with `/C:/Users/<name>`, whatever shell is set. The
// shell there is asked once (OpenSSH runs commands in cmd.exe unless the
// DefaultShell setting names PowerShell, or bash), because `cd … && …`
// and other sh habits do not work in cmd or PowerShell 5.1.

import { posix } from 'node:path';

export type Shell = 'sh' | 'powershell' | 'cmd';

export interface Platform {
  os: 'unix' | 'windows';
  shell: Shell;
  /** On Windows: the program of that shell, to start it with a folder. */
  exe?: 'powershell.exe' | 'pwsh.exe' | 'cmd.exe';
  /** Paired through the somora app, which runs the commands (and those
   *  in the background) itself. */
  app?: true;
}

/** A Windows PC paired through the somora app: its commands run in
 *  Windows PowerShell 5.1, which the app starts. */
export const WINDOWS_APP: Platform = { os: 'windows', shell: 'powershell', exe: 'powershell.exe', app: true };

/** `C:\Users\x` or `C:/Users/x`, as Windows' own programs give a home. */
export function isNativeWindowsPath(path: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(path);
}

export const UNIX: Platform = { os: 'unix', shell: 'sh' };

/** posix.normalize that keeps a Windows drive: `..` stops at its root
 *  (`/D:/../x` is `/D:/x`, not `/x`). */
export function normalizeRemote(path: string): string {
  const drive = /^\/([A-Za-z]:)(\/.*)?$/s.exec(path);
  return drive ? `/${drive[1]}${posix.normalize(drive[2] ?? '/')}` : posix.normalize(path);
}

/** `/C:/Users/ada` as Windows' SFTP server says a home. */
export function isWindowsHome(home: string): boolean {
  return /^\/[A-Za-z]:(\/|$)/.test(home);
}

/** Asks the shell which it is; each answers it differently. */
export const SHELL_PROBE = 'echo $PSVersionTable.PSVersion.Major';

/** The Windows machine whose shell answered `stdout` to SHELL_PROBE.
 *  PowerShell prints its major version (5: Windows PowerShell, 7: pwsh),
 *  cmd the line as it is; a shell of the sh family (Git Bash, Cygwin set
 *  as the default) expands `$PSVersionTable` to nothing. */
export function windowsFromProbe(stdout: string): Platform | null {
  const out = stdout.trim();
  const major = /^(\d+)$/.exec(out);
  if (major) return { os: 'windows', shell: 'powershell', exe: Number(major[1]) >= 6 ? 'pwsh.exe' : 'powershell.exe' };
  if (out === SHELL_PROBE.slice(5)) return { os: 'windows', shell: 'cmd', exe: 'cmd.exe' };
  if (out === '.PSVersion.Major') return { os: 'windows', shell: 'sh' };
  return null;
}

/**
 * A path as given for a Windows machine, in the form its SFTP server
 * takes: `C:\Users\ada\x`, `C:/Users/ada/x` and `/C:/Users/ada/x` all
 * become `/C:/Users/ada/x`; backslashes in a relative path become
 * slashes. `~` stays for the caller to expand.
 */
export function toSftpPath(raw: string): string {
  const p = raw.replace(/\\/g, '/');
  return /^[A-Za-z]:(\/|$)/.test(p) ? `/${p}` : p;
}

// Names every Windows keeps from Windows XP, each a link to another
// folder: `C:\Users\All Users\ssh` is `C:\ProgramData\ssh`. Its SFTP
// server does not resolve them in realpath, and a junction does not even
// show as a link there.
const ALIASES: Array<[RegExp, string]> = [
  [/^(\/[A-Za-z]:)\/Documents and Settings(?=\/|$)/i, '$1/Users'],
  [/^(\/[A-Za-z]:)\/Users\/All Users(?=\/|$)/i, '$1/ProgramData'],
  [/^(\/[A-Za-z]:)\/Users\/Default User(?=\/|$)/i, '$1/Users/Default'],
  [/^(\/[A-Za-z]:)\/ProgramData\/Application Data(?=\/|$)/i, '$1/ProgramData'],
];

/** An SFTP path with those names replaced by what they point to. */
export function withoutAliases(path: string): string {
  let p = path;
  for (let i = 0; i < 64; i++) {
    const next = ALIASES.reduce((acc, [re, to]) => acc.replace(re, to), p);
    if (next === p) return p;
    p = next;
  }
  return p;
}

/** `/C:/Users/ada/x` → `C:/Users/ada/x`, which Git Bash and Cygwin take. */
export function toMixedPath(sftpPath: string): string {
  return toNativePath(sftpPath).replace(/\\/g, '/');
}

/** `/C:/Users/ada/x` → `C:\Users\ada\x`, for a command line there.
 *  A bare drive is its root (`C:` alone is the folder last used there). */
export function toNativePath(sftpPath: string): string {
  const p = /^\/[A-Za-z]:(\/|$)/.test(sftpPath) ? sftpPath.slice(1) : sftpPath;
  return (/^[A-Za-z]:$/.test(p) ? `${p}/` : p).replace(/\//g, '\\');
}

/** One argument as a Windows program's C runtime splits its command line
 *  (Rust's too): quotes around it when needed, `\"` for a quote, and the
 *  backslashes before a quote doubled. */
export function windowsArg(arg: string): string {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++;
      continue;
    }
    out += ch === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${ch}`;
    slashes = 0;
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`;
}

/** What a program that is not there exits with (as sh does). */
export const NOT_THERE = 127;

/**
 * `program` with exactly these arguments on Windows, whatever shell the
 * SSH server runs: neither cmd (`%PATH%` in an argument) nor PowerShell
 * 5.1 (a `"` in one) passes them on unchanged, so a Windows PowerShell
 * started with its script encoded starts the program itself with the
 * command line built here (program and arguments go in as data, psText).
 * Its output is passed on as it is; a program not found exits with
 * NOT_THERE, in any language of Windows.
 */
export function windowsProgram(program: string, args: string[]): string {
  const script = [
    '$ErrorActionPreference = "Stop"',
    "$ProgressPreference = 'SilentlyContinue'",
    '$i = New-Object Diagnostics.ProcessStartInfo',
    `$i.FileName = ${psText(program)}`,
    `$i.Arguments = ${psText(args.map(windowsArg).join(' '))}`,
    '$i.UseShellExecute = $false',
    '$i.RedirectStandardOutput = $true',
    '$i.RedirectStandardError = $true',
    // Only "file not found" (2) is a program that is not there; any other
    // failure to start says what it is.
    `try { $p = [Diagnostics.Process]::Start($i) } catch { $e = $_.Exception.GetBaseException(); if ($e -is [ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 2) { [Console]::Error.WriteLine("${program.replace(/[^\w.-]/g, '')}: not found"); exit ${NOT_THERE} }; [Console]::Error.WriteLine("${program.replace(/[^\w.-]/g, '')}: " + $e.Message); exit 126 }`,
    // Bytes as they come, both at once: nothing piles up there, and what
    // came before a time limit still arrives.
    '$err = $p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())',
    '$p.StandardOutput.BaseStream.CopyTo([Console]::OpenStandardOutput())',
    '$err.Wait()',
    '$p.WaitForExit()',
    'exit $p.ExitCode',
  ].join('\n');
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

/** `s` as a PowerShell expression that is that text: decoded at run time,
 *  so no quote in it (PowerShell takes ’ and ‘ for ' too) ends a string. */
export function psText(s: string): string {
  return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(s, 'utf8').toString('base64')}')))`;
}

/** `command` for cmd, past one more cmd: a caret before every character
 *  cmd acts on (`"` included, so it never sees a quoted part, and `%`, so
 *  `%X%` is left for the inner one), which the outer one takes off. */
export function cmdThrough(command: string): string {
  return command.replace(/[&|<>^()"%]/g, '^$&');
}

/** A command as that shell has to get it. Windows PowerShell 5.1 and cmd
 *  write a pipe in the old OEM code page (850: `é` came as byte 0x82), so
 *  first UTF-8 is set, which programs started from there take too.
 *  PowerShell run with a command exits 0 or 1 only: a program's own exit
 *  code is passed on after it (the command on a line of its own, so a
 *  `# comment` at its end cannot swallow that), and progress bars stay
 *  off, which over SSH come as XML on stderr. */
export function asCommand(platform: Platform, command: string): string {
  if (platform.shell === 'powershell') {
    return [
      "$global:LASTEXITCODE = 0; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8",
      command,
      'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }',
    ].join('\n');
  }
  // cmd keeps the code page it started with for its own output (an
  // `echo é` after chcp in the same line still came as 0x82): the command
  // runs in a new one. /s takes the quotes around it off and nothing else.
  if (platform.shell === 'cmd') return `chcp 65001 >nul & cmd /d /s /c ${cmdThrough(`"${command}"`)}`;
  return command;
}

/** A folder for a Windows command line: refused when it has a character
 *  no Windows name can have, or `%X%`, which cmd would replace. In quotes
 *  nothing else in it acts. */
export function windowsFolder(dir: string): string {
  const native = toNativePath(dir);
  if (/["<>|*?\x00-\x1f]/.test(native) || /%[^%]+%/.test(native)) {
    throw new Error(`'${native}' cannot be a working folder on Windows (it has " < > | * ? or %...% in it)`);
  }
  return native;
}

/** A command that first goes to `dir` (an SFTP path), in that shell. */
export function inFolder(platform: Platform, dir: string, command: string): string {
  if (platform.shell === 'powershell') {
    return `Set-Location -LiteralPath ${psText(toNativePath(dir))} -ErrorAction Stop; ${command}`;
  }
  // `&&` would guard only the first of `a & b`: without the folder, cmd ends.
  // cmd replaces %X% in the whole line before it runs: %CD% in `command`
  // still names the folder it started in.
  if (platform.shell === 'cmd') return `cd /d "${windowsFolder(dir)}" || exit 1 & ${command}`;
  return '';
}

/** What `resource_test` runs there: who, which machine, which system. */
export function probeCommand(platform: Platform): string {
  if (platform.shell === 'powershell') return 'whoami; hostname; [Environment]::OSVersion.VersionString';
  if (platform.shell === 'cmd') return 'whoami & hostname & ver';
  // Git Bash: no uptime there.
  if (platform.os === 'windows') return 'whoami && hostname && uname -srm';
  return 'whoami && hostname && uname -srm && (uptime -p 2>/dev/null || uptime)';
}

/** For an agent: what to write there. */
export function platformNote(platform: Platform): string | null {
  if (platform.os !== 'windows') return null;
  const shell = platform.exe === 'pwsh.exe' ? 'PowerShell 7' : platform.shell === 'powershell' ? 'Windows PowerShell 5.1' : platform.shell === 'cmd' ? 'cmd.exe' : 'Git Bash (sh)';
  // 5.1 reads a file without a byte order mark as ANSI; file_write writes UTF-8 without one.
  const encoding = shell === 'Windows PowerShell 5.1' ? ' Read text files with Get-Content -Encoding UTF8.' : '';
  if (platform.app) return `Windows, paired through the somora app; exec runs in ${shell}. Paths: C:/Users/... or relative to the home folder. No tmux.${encoding}`;
  return `Windows; exec runs in ${shell}. Paths: C:/Users/... or relative to the home folder. No tmux, no exec in the background.${encoding}`;
}
