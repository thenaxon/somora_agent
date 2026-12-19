// A machine somora reaches over SSH (resources with `type: ssh`).

import type { ClientChannel } from 'ssh2';
import type { SshResource } from '../config/types.ts';
import { getResourceHome, remoteExec } from '../ssh/index.ts';
import { holdConnection, withConnection } from '../ssh/pool.ts';
import { withSshFiles } from './ssh-files.ts';
import { sshJobs } from './ssh-jobs.ts';
import { searchArgs } from './search.ts';
import type { Machine, MachineTerminal, TerminalHandlers } from './types.ts';

export function sshMachine(name: string, resource: SshResource): Machine {
  const run: Machine['run'] = (command, opts) => withConnection(name, resource, (client) => remoteExec(client, command, opts));
  return {
    name,
    home: () => getResourceHome(name, resource),
    run,
    // An installed rg; a login shell finds it.
    search: (query, opts) => run(`rg ${searchArgs(query).map(quote).join(' ')} -- ${quote(query.path)}`, opts),
    openTerminal: (command, what, handlers) => openTerminal(name, resource, command, what, handlers),
    files: (fn) => withConnection(name, resource, (client) => withSshFiles(client, fn)),
    jobs: sshJobs(name, run),
  };
}

/** Single-quote a value for sh. */
function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The command in an SSH PTY. The connection is held while it is open. */
async function openTerminal(name: string, resource: SshResource, command: string, what: string, handlers: TerminalHandlers): Promise<MachineTerminal> {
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
      held.client.exec(command, { pty: { term: 'xterm-256color', cols: 80, rows: 24 } }, opened);
    } catch (err) {
      // ssh2 throws at once when the connection is already gone.
      held.release();
      reject(err as Error);
    }
  });
}
