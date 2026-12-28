// "On my Mac": a message sent from the somora app says which paired
// machine it came from, so that "here" and "on my Mac" have a meaning.
// It travels beside the message (turnPrefix), not in the system prompt:
// a person changes between devices, the prompt cache stays.

import { resolveVisibleResourceFresh } from '../tools/resources/visibility.ts';
import { clientHub, type ClientHub } from './hub.ts';

/** One line for the agent, or nothing when `id` is no paired machine or
 *  this agent may not use it. */
export async function sentFrom(id: unknown, agent: string, hub: ClientHub | null = clientHub()): Promise<string | undefined> {
  if (typeof id !== 'string' || !hub?.store.get(id)) return undefined;
  const it = (await hub.list()).find((c) => c.id === id);
  if (!it?.name || !(await resolveVisibleResourceFresh(agent, it.name))) return undefined;
  const state = !it.connected ? 'not connected right now' : it.paused ? 'connected, but the person paused access' : `connected, allows ${it.allows}`;
  return `Sent from the person's ${it.os?.startsWith('Windows') ? 'PC' : 'Mac'}, resource "${it.name}" (${state}).`;
}
