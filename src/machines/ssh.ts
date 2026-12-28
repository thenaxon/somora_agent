// A machine somora reaches over SSH (resources with `type: ssh`).

import type { ClientChannel } from 'ssh2';
import type { SshResource } from '../config/types.ts';
import { getResourceHome, getResourcePlatform, knownResourcePlatform, remoteExec } from '../ssh/index.ts';
import { isWindowsHome } from './platform.ts';
import { holdConnection, withConnection } from '../ssh/pool.ts';
import { withSshFiles } from './ssh-files.ts';
import { sshJobs } from './ssh-jobs.ts';
import { asCommand, inFolder, toMixedPath, toNativePath, windowsProgram } from './platform.ts';
import { searchArgs } from './search.ts';
import type { Machine, MachineTerminal, TerminalHandlers } from './types.ts';

export function sshMachine(name: string, resource: SshResource): Machine {
  const platform = () => getResourcePlatform(name, resource);
  // ssh2 has no working folder for a command: sh gets `cd … &&` in
  // front (ssh/exec.ts), cmd and PowerShell their own way of saying it.
  const run: Machine['run'] = async (command, opts) => {
    const there = await platform();
    if (there.os !== 'windows') return withConnection(name, resource, (client) => remoteExec(client, command, opts));
    // Git Bash or Cygwin: sh, with the folder as C:/x.
    if (there.shell === 'sh') return withConnection(name, resource, (client) => remoteExec(client, command, opts?.cwd ? { ...opts, cwd: toMixedPath(opts.cwd) } : opts));
    const { cwd, ...rest } = opts ?? {};
    const inPlace = cwd ? inFolder(there, cwd, command) : command;
    // With a PTY the SSH server of Windows passes the command on another
    // way: PowerShell got `"Grüße"` without its quotes, cmd carets shifted.
    // PowerShell then gets it encoded; cmd as it is (UTF-8 comes through
    // the terminal of Windows by itself).
    const line = !opts?.pty
      ? asCommand(there, inPlace)
      : there.shell === 'powershell'
        ? `${there.exe ?? 'powershell.exe'} -NoLogo -NoProfile -EncodedCommand ${Buffer.from(asCommand(there, inPlace), 'utf16le').toString('base64')}`
        : inPlace;
    return withConnection(name, resource, (client) => remoteExec(client, line, rest));
  };
  const jobs = sshJobs(name, run);
  return {
    name,
    home: () => getResourceHome(name, resource),
    platform,
    knownPlatform: () => knownResourcePlatform(name),
    run,
    // An installed rg; a login shell finds it.
    search: async (query, opts) => {
      if ((await platform()).os === 'windows') {
        const line = windowsProgram('rg', [...searchArgs(query), '--', toNativePath(query.path)]);
        // cmd takes no longer line (and the script goes in encoded twice).
        if (line.length > 7_800) throw new Error(`file_search on '${name}': the pattern is too long for a Windows command line; shorten it`);
        return run(line, opts);
      }
      return run(`rg ${searchArgs(query).map(quote).join(' ')} -- ${quote(query.path)}`, opts);
    },
    openTerminal: (command, what, handlers) => openTerminal(name, resource, command, what, handlers),
    // Windows' file server needs its own realpath (ssh-files.ts): told by
    // the home, not by how a path looks (a Unix one may have a /C: folder).
    files: async (fn) => {
      const windows = isWindowsHome(await getResourceHome(name, resource));
      return withConnection(name, resource, (client) => withSshFiles(client, fn, windows));
    },
    jobs: {
      ...jobs,
      start: async (jobId, command, cwd) => {
        if ((await platform()).os === 'windows') {
          throw new Error(
            `exec in the background is not available on '${name}' (Windows). Run it in the foreground, ` +
              'or start it there yourself, e.g. with Start-Process, and look at its output later.',
          );
        }
        return jobs.start(jobId, command, cwd);
      },
    },
  };
}

/** Single-quote a value for sh. */
function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command in an SSH PTY. The connection is held while it is open. */
async function openTerminal(name: string, resource: SshResource, command: string | null, what: string, handlers: TerminalHandlers): Promise<MachineTerminal> {
  const held = await holdConnection(name, resource);
  return new Promise<MachineTerminal>((resolve, reject) => {
    const opened = (err: Error | undefined, stream: ClientChannel) => {
      if (err) {
        held.release();
        reject(err);
        return;
      }
      let ended = false;
      let exited = false;
      // `lost`: the SSH channel went away without tmux exiting (network,
      // the pool reconnecting): the session is still there, the client
      // should attach again rather than show it as ended.
      const end = (reason: string, lost: boolean) => {
        if (ended) return;
        ended = true;
        held.release();
        handlers.onExit(reason, lost);
      };
      stream.on('data', (d: Buffer) => handlers.onData(d));
      stream.stderr.on('data', (d: Buffer) => handlers.onData(d));
      stream.on('exit', (code: number | null) => {
        exited = true;
        end(`${what} exited (${code ?? 'signal'})`, false);
      });
      stream.on('close', () => end(exited ? `${what} exited` : `connection to ${name} lost`, !exited));
      stream.on('error', (e: Error) => end(`ssh: ${e.message}`, true));
      resolve({
        write: (s) => {
          if (!ended) stream.write(s);
        },
        resize: (cols, rows) => {
          if (!ended) stream.setWindow(rows, cols, 0, 0);
        },
        kill: () => {
          try {
            stream.close();
          } catch {
            /* already closed */
          }
          end('closed', false);
        },
      });
    };
    try {
      const pty = { term: 'xterm-256color', cols: 80, rows: 24 };
      if (command === null) held.client.shell(pty, opened);
      else held.client.exec(command, { pty }, opened);
    } catch (err) {
      // ssh2 throws at once when the connection is already gone.
      held.release();
      reject(err as Error);
    }
  });
}
