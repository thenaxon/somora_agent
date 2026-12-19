// Which machine a resource is. Tools and terminals ask here and then only
// talk to the Machine.

import { posix } from 'node:path';
import { getFreshConfig } from '../config/loader.ts';
import type { Resource } from '../config/types.ts';
import { resolveVisibleResourceFresh } from '../tools/resources/visibility.ts';
import { clientMachine, type Caller } from './client.ts';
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

/** An absolute path there: `~` and relative paths start at the home. A
 *  literal `~/x` would land in a folder named `~`. */
export async function expandPath(machine: Machine, rawPath: string): Promise<string> {
  if (posix.isAbsolute(rawPath)) return posix.normalize(rawPath);
  const home = await machine.home();
  if (rawPath === '~') return home;
  return posix.normalize(posix.join(home, rawPath.startsWith('~/') ? rawPath.slice(2) : rawPath));
}
