// Which machine a resource is. Tools and terminals ask here and then only
// talk to the Machine.

import { posix } from 'node:path';
import { getFreshConfig } from '../config/loader.ts';
import type { Resource } from '../config/types.ts';
import { resolveVisibleResourceFresh } from '../tools/resources/visibility.ts';
import { clientMachine, type Caller } from './client.ts';
import { isWindowsHome, normalizeRemote, type Platform, toSftpPath, UNIX } from './platform.ts';
import { sshMachine } from './ssh.ts';
import type { Machine } from './types.ts';

export type { Machine, MachineTerminal } from './types.ts';

/** `caller`: who asks. A paired machine shows it to its person. */
export function machineOf(name: string, resource: Resource, caller: Caller): Machine {
  return resource.type === 'client' ? clientMachine(name, resource, caller) : sshMachine(name, resource);
}

/** The resource as this agent may see it, or null. Read fresh each time:
 *  one added to config.yaml works without a restart. */
export async function agentMachine(agent: string, name: string, session?: string): Promise<{ machine: Machine; resource: Resource } | null> {
  const resource = await resolveVisibleResourceFresh(agent, name);
  return resource && { machine: machineOf(name, resource, { agent, ...(session ? { session } : {}) }), resource };
}

/** The resource for the person, who owns the configuration. */
export async function personMachine(name: string): Promise<Machine | null> {
  const resource = (await getFreshConfig()).resources[name];
  return !resource || (resource.type === 'ssh' && resource.externalOnly) ? null : machineOf(name, resource, { agent: 'you' });
}

/** Which system and shell are on the machine. */
export async function platformOf(machine: Machine): Promise<Platform> {
  return machine.platform ? machine.platform() : UNIX;
}

/** Whether the machine is Windows, told by its home (files need no shell
 *  there). `strict`: a home that cannot be had is an error; otherwise it
 *  counts as Unix, as a server without SFTP runs commands. */
async function onWindows(machine: Machine, strict: boolean): Promise<boolean> {
  if (!machine.platform) return false;
  const home = await machine.home().catch((err: unknown) => {
    if (strict) throw err;
    return null;
  });
  return home !== null && isWindowsHome(home);
}

/** A path as an agent or the config wrote it, in the form the machine's
 *  files take: on Windows `C:\x` and `C:/x` become `/C:/x`, and `/x` (or
 *  `\x`, the current drive there) gets the drive of the home. A Windows
 *  path waits for the home; with `strict` (file tools) every path does. */
export async function machinePath(machine: Machine, rawPath: string, strict = false): Promise<string> {
  if (!(await onWindows(machine, strict || /^[A-Za-z]:|\\/.test(rawPath)))) return rawPath;
  const home = await machine.home();
  // A share (\\server\share, //server/share) is not a path its SFTP
  // server takes; with the home's drive in front it would be a folder.
  if (/^[\\/]{2}/.test(rawPath)) throw new Error(`'${rawPath}' is a network path; somora reaches only the drives of the machine itself`);
  const p = toSftpPath(rawPath);
  return p.startsWith('/') && !/^\/[A-Za-z]:(\/|$)/.test(p) ? `${home.slice(0, 3)}${p}` : p;
}

/** posix.normalize, or on Windows one that keeps the drive. */
export async function normalizeOn(machine: Machine, path: string, strict = false): Promise<string> {
  return (await onWindows(machine, strict)) ? normalizeRemote(path) : posix.normalize(path);
}

/** An absolute path there: `~` and relative paths start at the home. A
 *  literal `~/x` would land in a folder named `~`. */
export async function expandPath(machine: Machine, given: string, strict = false): Promise<string> {
  const rawPath = await machinePath(machine, given, strict);
  if (posix.isAbsolute(rawPath)) return normalizeOn(machine, rawPath, strict);
  const home = await machine.home();
  if (rawPath === '~') return home;
  return normalizeOn(machine, `${home}/${rawPath.startsWith('~/') ? rawPath.slice(2) : rawPath}`, true);
}
