// resource_list / resource_test — surface configured remote resources
// to the agent and let it probe whether one is reachable. The actual
// file_* / exec target dispatch lives elsewhere; these tools just
// answer "what targets are available?" and "is this one alive?".

import { z } from 'zod';
import { logger } from '../../server/logger.ts';
import type { ClientInfo } from '../../clients/hub.ts';
import { clientInfos } from '../../clients/relay.ts';
import type { ClientResource } from '../../config/types.ts';
import { clientMachine, type Caller } from '../../machines/client.ts';
import { machineOf, platformOf } from '../../machines/index.ts';
import { platformNote, probeCommand, WINDOWS_APP } from '../../machines/platform.ts';
import type { ToolDefinition } from '../types.ts';
import { resolveVisibleResourceFresh, visibleResourcesForAgentFresh } from './visibility.ts';

// ─────────────────────────────────────────────────────────────────────
// resource_list
// ─────────────────────────────────────────────────────────────────────

const ListInput = z.object({}).strict();

interface ListedResource {
  name: string;
  type: string;
  /** Only for ssh. */
  host?: string;
  user?: string;
  /** Only for client: whether its app is connected right now (null: not
   *  known), when it last was, and what agents may do there. */
  connected?: boolean | null;
  last_seen?: string | null;
  paused?: boolean;
  allows?: string | null;
  /** Only for client: agents may also see and use its windows (tool `computer`). */
  screen?: boolean;
  /** Only for client: its system, as the app said ("macOS 27.2", "Windows 10.0.26300"). */
  system?: string;
  /** Only for a Windows PC: what is different there. */
  note?: string;
  /** Other names in this list for the same machine. */
  same_machine_as?: string[];
  description: string | null;
  workspace: string | null;
  /**
   * Only for ssh. Number of privileged-command override entries configured on this
   * resource (resources.<name>.allowBlocked in config.yaml). 0 means
   * the global exec blacklist applies normally; >0 means there are
   * specific commands allowed despite the blacklist — typically used
   * on dedicated agent-workstations for system maintenance.
   */
  allowBlockedCount?: number;
}

export const resourceList: ToolDefinition<z.infer<typeof ListInput>> = {
  name: 'resource_list',
  // Changes nothing: may run beside other such calls of a round.
  concurrent: true,
  toolset: 'memory', // grouped with discovery-style tools
  description:
    'List the remote machines (resources) available to this agent. Each entry has a ' +
    '`name` to use as the `target` parameter in file_* / exec tools. Type "ssh": reached over SSH. ' +
    'Type "client": a person\'s own machine, paired through the somora app; it can be away ' +
    '(`connected`, `last_seen`), and its person sets what agents may do there (`allows`: nothing, ' +
    'files, or files and commands; `screen: true` when the computer tool may also use its windows; `system` is macOS or Windows, and `note` says what differs on Windows). `same_machine_as` names other entries for the same machine. ' +
    'Resources are configured in the global config.yaml under `resources:`; per-agent visibility ' +
    'filters in agent.yaml `resources.deny` hide individual entries. Use `resource_test` to verify ' +
    'reachability before running commands.',
  inputSchema: ListInput,
  jsonSchema: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  async handler(_input, ctx): Promise<{ count: number; resources: ListedResource[] }> {
    // Fresh config — picks up new entries the user (or agent) added to
    // ~/.somora/config.yaml since server boot, without a restart.
    const visible = await visibleResourcesForAgentFresh(ctx.agent);
    const paired = visible.some((v) => v.resource.type === 'client')
      ? await clientInfos().catch((err: Error) => {
          logger.warn({ msg: 'tool.resource_list.clients_unknown', agent: ctx.agent, err: err.message });
          return null;
        })
      : [];
    const names = new Set(visible.map((v) => v.name));
    const resources: ListedResource[] = visible.map(({ name, resource }) => {
      const same = sameMachine(name, paired ?? []).filter((n) => names.has(n));
      return {
        name,
        type: resource.type,
        ...(resource.type === 'ssh' ? { host: resource.host, user: resource.user } : clientState(resource.id, paired)),
        description: resource.description ?? null,
        workspace: resource.workspace ?? null,
        ...(resource.type === 'ssh' ? { allowBlockedCount: resource.allowBlocked.length } : {}),
        ...(same.length > 0 ? { same_machine_as: same } : {}),
      };
    });
    return { count: resources.length, resources };
  },
};

/** The other names of the machine called `name`. */
function sameMachine(name: string, paired: ClientInfo[]): string[] {
  const groups = paired.filter((c) => c.name !== null && (c.name === name || c.sameMachineAs.includes(name)));
  return [...new Set(groups.flatMap((c) => [c.name!, ...c.sameMachineAs]))].filter((n) => n !== name);
}

function clientState(id: string, paired: ClientInfo[] | null): Pick<ListedResource, 'connected' | 'last_seen' | 'paused' | 'allows' | 'screen' | 'system' | 'note'> {
  if (!paired) return { connected: null };
  const c = paired.find((x) => x.id === id);
  const windows = c?.os?.startsWith('Windows') ?? false;
  return {
    connected: c?.connected ?? false,
    last_seen: c?.lastSeen ?? null,
    allows: c?.allows ?? null,
    ...(c?.screen ? { screen: true } : {}),
    ...(c?.paused ? { paused: true } : {}),
    ...(c?.os ? { system: c.os } : {}),
    ...(windows ? { note: platformNote(WINDOWS_APP)! } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────
// resource_test
// ─────────────────────────────────────────────────────────────────────

const TestInput = z
  .object({
    name: z.string().min(1).describe('Resource name from `resource_list`.'),
  })
  .strict();

interface TestOutput {
  ok: boolean;
  resource: string;
  /** Only for ssh. */
  host?: string;
  /** Only for client: what agents may do there. */
  allows?: string | null;
  paused?: boolean;
  uptime?: string;
  whoami?: string;
  hostnameRemote?: string;
  uname?: string;
  /** Only when it is not Unix: what to write there. */
  system?: string;
  ms: number;
  error?: string;
}

export const resourceTest: ToolDefinition<z.infer<typeof TestInput>> = {
  name: 'resource_test',
  toolset: 'memory',
  description:
    'Probe a remote resource for reachability. Over SSH it connects (cached if previously open) and ' +
    'runs a tiny diagnostic command (`whoami; hostname; uname -srm; uptime -p`; on Windows `system` says which shell exec runs in there); a paired machine ' +
    'tells the same about itself, and what agents may do there. Use before running file_* / exec tools against an unfamiliar target — surfaces ' +
    'auth/network errors with a clear message instead of letting the actual workload tool fail.',
  inputSchema: TestInput,
  jsonSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Resource name from resource_list.' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  async handler(input, ctx): Promise<TestOutput> {
    const start = Date.now();
    // Fresh config — pairs with resource_list so the agent can edit
    // config.yaml, list to confirm, and immediately test in one flow.
    const resource = await resolveVisibleResourceFresh(ctx.agent, input.name);
    if (!resource) {
      return {
        ok: false,
        resource: input.name,
        ms: Date.now() - start,
        error: `resource '${input.name}' not configured or denied for this agent`,
      };
    }
    const caller = { agent: ctx.agent, ...(ctx.session ? { session: ctx.session } : {}) };
    if (resource.type === 'client') return testClient(input.name, resource, caller, start);
    try {
      const machine = machineOf(input.name, resource, caller);
      const platform = await platformOf(machine);
      // On Unix POSIX-portable: uptime -p is GNU-specific, without it the
      // plain one. Windows has neither uname nor uptime.
      const result = await machine.run(probeCommand(platform), { timeoutMs: 10_000 });
      const system = platformNote(platform);
      const lines = result.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      logger.info({
        msg: 'tool.resource_test',
        agent: ctx.agent,
        resource: input.name,
        host: resource.host,
        code: result.code,
        ms: Date.now() - start,
      });
      return {
        ok: result.code === 0,
        resource: input.name,
        host: resource.host,
        whoami: lines[0],
        hostnameRemote: lines[1],
        uname: lines[2],
        ...(lines.length > 3 ? { uptime: lines.slice(3).join(' ') } : {}),
        ...(system ? { system } : {}),
        ms: Date.now() - start,
        ...(result.code === 0
          ? {}
          : {
              error: `probe exited ${result.code}: ${result.stderr.slice(0, 300).trim() || '(no stderr)'}`,
            }),
      };
    } catch (err) {
      return {
        ok: false,
        resource: input.name,
        host: resource.host,
        ms: Date.now() - start,
        error: (err as Error).message,
      };
    }
  },
};

async function testClient(name: string, resource: ClientResource, caller: Caller, start: number): Promise<TestOutput> {
  try {
    const there = await clientMachine(name, resource, caller).info();
    const { allows, paused, note } = clientState(resource.id, await clientInfos());
    return { ok: true, resource: name, allows: allows ?? null, ...(paused ? { paused } : {}), ...(note ? { system: note } : {}), whoami: there.user, hostnameRemote: there.host, uname: there.os, uptime: there.uptime, ms: Date.now() - start };
  } catch (err) {
    return { ok: false, resource: name, ms: Date.now() - start, error: (err as Error).message };
  }
}

export function resourceTools(): ToolDefinition[] {
  return [resourceList, resourceTest] as ToolDefinition[];
}
