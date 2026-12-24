// Slash-command dispatcher. Returns a list of "actions" the App applies:
//   - notice:      append a system Turn (info/warn/error)
//   - switchTo:    change agent/session, restart stream
//   - exit:        leave the program
//   - clearStats:  drop session-scoped stats (e.g. after /reset)
//   - setShow:     flip a TUI display toggle (memory / tools)
// The dispatcher is intentionally pure-ish: it makes HTTP calls but doesn't
// touch React state. The App turns the actions into setState calls.

import type { Api } from './api.ts';
import {
  SAMPLING_USAGE,
  TEMP_USAGE,
  formatSamplingParams,
  parseSamplingArgs,
  parseSamplingValue,
} from './sampling.ts';
import type { SamplingPatch, SessionSamplingInfo } from './types.ts';
import { formatWorkList, queueEntryAt, workLabel } from './work-queue.ts';

export type ShowTarget = 'memory' | 'tools';
export type VerboseTarget = 'tools' | 'memory' | 'system' | 'thinking';

export type CommandAction =
  | { kind: 'notice'; text: string; tone: 'info' | 'warn' | 'error' }
  | { kind: 'switchTo'; agent: string; session: string }
  | { kind: 'exit' }
  | { kind: 'clearStats' }
  // A reset archived the conversation, and its open question with it.
  | { kind: 'clearQuestion' }
  | { kind: 'setShow'; target: ShowTarget; value: boolean }
  | { kind: 'setVerbose'; target: VerboseTarget; value: boolean }
  // Project focus changed locally — App can refresh its project state
  // immediately without waiting for the SSE round-trip (which also
  // arrives, but feels snappier this way).
  | { kind: 'projectFocusRefresh' }
  // A human entry was taken back out of the queue — put its text into
  // the input so the user can rewrite and resend it.
  | { kind: 'restoreInput'; text: string; turnId: string }
  // The work queue changed locally (/queue rm) — refetch the counters.
  | { kind: 'workRefresh' };

export interface CommandMeta {
  name: string;   // the bare slash command (used for prefix-match)
  usage: string;  // user-facing display in the autocomplete popup
}

// Surfaced via the slash-autocomplete popup. Order = display order.
export const COMMANDS: readonly CommandMeta[] = [
  { name: '/help', usage: '/help' },
  { name: '/agents', usage: '/agents' },
  { name: '/agent', usage: '/agent <name> [session]' },
  { name: '/sessions', usage: '/sessions [archived]' },
  { name: '/session', usage: '/session <slug-or-id>' },
  { name: '/unarchive', usage: '/unarchive <slug-or-id>' },
  { name: '/new', usage: '/new <slug>' },
  { name: '/main', usage: '/main' },
  { name: '/reset', usage: '/reset [YES]' },
  { name: '/compact', usage: '/compact [what to keep]' },
  { name: '/models', usage: '/models' },
  { name: '/model', usage: '/model [<alias>|default]' },
  { name: '/show', usage: '/show [memory|tools] [on|off]' },
  { name: '/verbose', usage: '/verbose [tools|memory|system|thinking] [on|off]' },
  { name: '/thinking', usage: '/thinking [off|low|medium|high|default]' },
  { name: '/reload', usage: '/reload' },
  { name: '/restart', usage: '/restart [YES]' },
  { name: '/sampling', usage: '/sampling [key=value …|default]' },
  { name: '/temp', usage: '/temp <0–2>|default' },
  { name: '/export', usage: '/export [json|markdown] [path]' },
  { name: '/queue', usage: '/queue [rm <n>]' },
  { name: '/projekt', usage: '/projekt [<slug>|unlink]' },
  { name: '/project', usage: '/project [<slug>|unlink]' },
  { name: '/projects', usage: '/projects' },
  { name: '/quit', usage: '/quit' },
  { name: '/exit', usage: '/exit' },
];

// Returns commands whose name starts with the given prefix (typically the
// raw input value while the user is still typing the command name —
// caller should bail out if there's already a space in the input,
// meaning the user is typing args, not the command name).
//
// `featureFlags` filters commands tied to optional features so users
// without the feature don't see commands they can't actually run.
export interface FeatureFlags {
  projects: boolean;
}

const PROJECT_COMMANDS = new Set(['/projekt', '/project', '/projects']);

export function matchCommands(prefix: string, flags?: FeatureFlags): CommandMeta[] {
  return COMMANDS.filter((c) => {
    if (!c.name.startsWith(prefix)) return false;
    if (!flags?.projects && PROJECT_COMMANDS.has(c.name)) return false;
    return true;
  });
}

const HELP_TEXT_PROJECTS = `  /projekt                    — show currently-pinned project (alias: /project)
  /projekt <slug>             — pin a project to this session
  /projekt unlink             — clear the pinned project for this session
  /projects                   — list available projects (with entity, archived hidden)
`;

const HELP_TEXT_BASE = `Available commands:
  /help                       — show this help
  /agents                     — list agents
  /agent <name> [session]     — switch agent (defaults to main session)
  /sessions [archived]        — list sessions of current agent (archived: the archived ones)
  /session <slug-or-id>       — switch to another session of current agent
  /unarchive <slug-or-id>     — bring an archived session back and switch to it
  /new <slug>                 — create new session and switch to it
  /main                       — back to main session of current agent
  /reset                      — preview reset of current session
  /reset YES                  — archive current session, start fresh
  /compact [what to keep]     — compact this session now and keep talking (optional focus for the summary)
  /models                     — list all configured models with aliases
  /model                      — show current effective model for this session
  /model <alias-or-ref>       — override model for this session
  /model default              — clear override, fall back to persona model
  /show                       — show current display toggles
  /show memory on|off         — show/hide [memory · …] inject lines (display only)
  /show tools on|off          — show/hide [tool call · …] / [tool result · …] lines
  /verbose                    — show current verbose toggles
  /verbose tools on|off       — full tool input/output payloads under each call/result
  /verbose memory on|off      — full memory inject text under each [memory · …] line
  /verbose system on          — print persona system prompt as a one-shot block
  /verbose system off         — clear the verbose-system flag (no effect on past blocks)
  /verbose thinking on|off    — show the model's thinking text above each reply (gray, capped at 40 lines)
  /thinking                   — show effective thinking depth + source
  /thinking <level>           — set thinking depth for this session: off|low|medium|high
  /thinking default           — clear session override, fall back to persona/engine default
  /reload                     — re-read ~/.somora/config.yaml without a restart (reports what changed)
  /restart YES                — restart the somora service (drops every open session stream)
  /sampling                   — show effective sampling params + source
  /sampling key=value …       — set sampling params for this session (temperature, top_p, top_k,
                                min_p, frequency_penalty, presence_penalty, repetition_penalty,
                                seed, stop); value "-" removes a key; openai-compatible engine only
  /sampling default           — clear the session sampling override
  /temp <0–2>                 — shorthand for /sampling temperature=<n>
  /temp default               — remove only the temperature override
  /export                     — export current session as markdown to ./<agent>-<session>.md
  /export json [path]         — export as raw JSONL (default path ./<agent>-<session>.jsonl)
  /export markdown [path]     — export as Markdown transcript
  /queue                      — what this session runs, what waits behind it, what is arriving
  /queue rm <n>               — remove the n-th entry: a waiting one before it starts (a human entry's
                                text returns to the input); a running one under "From here" is stopped
  /quit, /exit                — leave somora`;

function helpText(featureFlags: FeatureFlags | undefined): string {
  if (!featureFlags?.projects) return HELP_TEXT_BASE;
  // Splice the project block ABOVE the /quit footer so it stays
  // visually grouped with the other session-scoped commands.
  return HELP_TEXT_BASE.replace(
    '  /quit, /exit                — leave somora',
    `${HELP_TEXT_PROJECTS}  /quit, /exit                — leave somora`,
  );
}

export interface CommandContext {
  api: Api;
  agent: string;
  session: string;
  showMemory: boolean;
  showTools: boolean;
  verboseTools: boolean;
  verboseMemory: boolean;
  verboseSystem: boolean;
  verboseThinking: boolean;
  /** Live feature flags fetched once at App mount. Optional features
   *  filter their commands out of /help and matchCommands when off; the
   *  handlers below still reject defensively if reached anyway. */
  featureFlags?: FeatureFlags;
}

// PUT a sampling merge-patch, then re-read so the notice shows the
// MERGED effective params (the server merges into the existing
// override) and can flag a dormant engine. Shared by /sampling and /temp.
async function applySamplingPatch(
  ctx: CommandContext,
  patch: SamplingPatch,
): Promise<CommandAction[]> {
  try {
    await ctx.api.setSessionSampling(ctx.agent, ctx.session, patch);
    const info: SessionSamplingInfo | null = await ctx.api.fetchSessionSampling(ctx.agent, ctx.session);
    const dormant = !!info && !info.engineSupportsSampling;
    const dormantPart = dormant
      ? ' (dormant — only the openai-compatible engine applies sampling params)'
      : '';
    return [
      {
        kind: 'notice',
        text: `sampling → ${formatSamplingParams(info ? info.effective : patch)}${dormantPart}`,
        tone: dormant ? 'warn' : 'info',
      },
    ];
  } catch (err) {
    return [{ kind: 'notice', text: (err as Error).message, tone: 'error' }];
  }
}

/** `2026-10-06 23:00` in the terminal's own time zone (the server
 *  sends UTC). Empty for a missing or unreadable timestamp. */
function localStamp(iso: string | null | undefined): string {
  const t = iso ? new Date(iso) : null;
  if (!t || Number.isNaN(t.getTime())) return '';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`;
}

export async function runCommand(
  line: string,
  ctx: CommandContext,
): Promise<CommandAction[]> {
  const [cmd, ...args] = line.split(/\s+/);
  const out: CommandAction[] = [];

  switch (cmd) {
    case '/help':
      out.push({ kind: 'notice', text: helpText(ctx.featureFlags), tone: 'info' });
      return out;

    case '/quit':
    case '/exit':
      out.push({ kind: 'exit' });
      return out;

    case '/agents': {
      const agents = await ctx.api.fetchAgents();
      const lines = ['Agents:'];
      for (const a of agents) {
        const marker = a.name === ctx.agent ? '*' : ' ';
        const icon = a.icon ? `${a.icon} ` : '';
        const desc = a.description ? ` — ${a.description}` : '';
        lines.push(`  ${marker} ${icon}${a.name}${desc}`);
      }
      out.push({ kind: 'notice', text: lines.join('\n'), tone: 'info' });
      return out;
    }

    case '/agent': {
      const name = args[0];
      if (!name) {
        out.push({ kind: 'notice', text: 'usage: /agent <name> [session]', tone: 'warn' });
        return out;
      }
      const agents = await ctx.api.fetchAgents();
      if (!agents.find((a) => a.name === name)) {
        out.push({
          kind: 'notice',
          text: `agent '${name}' not found. /agents to list.`,
          tone: 'warn',
        });
        return out;
      }
      const sessionRef = args[1] ?? 'main';
      if (sessionRef !== 'main') {
        const sessions = await ctx.api.fetchSessions(name);
        if (!sessions.find((s) => s.id === sessionRef || s.slug === sessionRef)) {
          out.push({
            kind: 'notice',
            text: `session '${sessionRef}' not found for agent '${name}'. /sessions to list, or /new <slug>.`,
            tone: 'warn',
          });
          return out;
        }
      }
      out.push({ kind: 'switchTo', agent: name, session: sessionRef });
      return out;
    }

    case '/sessions': {
      if (args[0] === 'archived') {
        const archived = (await ctx.api.fetchSessions(ctx.agent, { includeArchived: true }))
          .filter((s) => s.isArchived)
          .sort((a, b) => (b.archivedAt ?? b.lastActivity ?? '').localeCompare(a.archivedAt ?? a.lastActivity ?? ''));
        if (archived.length === 0) {
          out.push({ kind: 'notice', text: `No archived sessions for ${ctx.agent}.`, tone: 'info' });
          return out;
        }
        const lines = [`Archived sessions for ${ctx.agent} (newest first):`];
        for (const s of archived) {
          const stamp = localStamp(s.archivedAt ?? s.lastActivity) || '—';
          lines.push(`    ${s.slug.padEnd(24)}  ${String(s.messageCount).padStart(3)} msgs  archived ${stamp}  ${s.id}`);
        }
        lines.push('  /unarchive <slug-or-id> brings one back.');
        out.push({ kind: 'notice', text: lines.join('\n'), tone: 'info' });
        return out;
      }
      if (args[0]) {
        out.push({ kind: 'notice', text: 'usage: /sessions [archived]', tone: 'warn' });
        return out;
      }
      const sessions = await ctx.api.fetchSessions(ctx.agent);
      const lines = [`Sessions for ${ctx.agent}:`];
      for (const s of sessions) {
        const marker = s.id === ctx.session || s.slug === ctx.session ? '*' : ' ';
        // Unread = unreadAt strictly greater than seenAt (or seenAt
        // missing). Server-broadcast via /activity/stream keeps both
        // in sync across clients.
        const isUnread =
          typeof s.unreadAt === 'string' &&
          (typeof s.seenAt !== 'string' || s.unreadAt > s.seenAt);
        const unreadGlyph = isUnread ? '📬' : '  ';
        const stamp = localStamp(s.lastActivity) || 'empty';
        const project = s.projectSlug ? `  📁 ${s.projectSlug}` : '';
        lines.push(
          `  ${marker} ${unreadGlyph} ${s.slug.padEnd(24)}  ${String(s.messageCount).padStart(3)} msgs  ${stamp}${project}`,
        );
      }
      out.push({ kind: 'notice', text: lines.join('\n'), tone: 'info' });
      return out;
    }

    case '/session': {
      const ref = args[0];
      if (!ref) {
        out.push({ kind: 'notice', text: 'usage: /session <slug-or-id>', tone: 'warn' });
        return out;
      }
      if (ref !== 'main') {
        const sessions = await ctx.api.fetchSessions(ctx.agent, { includeArchived: true });
        const hit = sessions.find((s) => s.id === ref) ?? sessions.find((s) => s.slug === ref && !s.isArchived) ?? sessions.find((s) => s.slug === ref);
        if (!hit) {
          out.push({
            kind: 'notice',
            text: `session '${ref}' not found. /sessions to list, or /new <slug>.`,
            tone: 'warn',
          });
          return out;
        }
        if (hit.isArchived) {
          out.push({
            kind: 'notice',
            text: `session '${ref}' is archived. /unarchive ${hit.id} brings it back.`,
            tone: 'warn',
          });
          return out;
        }
      }
      out.push({ kind: 'switchTo', agent: ctx.agent, session: ref });
      return out;
    }

    case '/unarchive': {
      const ref = args[0];
      if (!ref) {
        out.push({ kind: 'notice', text: 'usage: /unarchive <slug-or-id>   (/sessions archived lists them)', tone: 'warn' });
        return out;
      }
      const archived = (await ctx.api.fetchSessions(ctx.agent, { includeArchived: true })).filter((s) => s.isArchived);
      const byId = archived.find((s) => s.id === ref);
      const matches = byId ? [byId] : archived.filter((s) => s.slug === ref);
      if (matches.length === 0) {
        out.push({ kind: 'notice', text: `no archived session '${ref}'. /sessions archived lists them.`, tone: 'warn' });
        return out;
      }
      if (matches.length > 1) {
        // Every /reset of main leaves a `main-archive`: the name alone
        // does not say which one.
        const lines = [`'${ref}' matches ${matches.length} archived sessions. Use the id:`];
        for (const s of matches) {
          const stamp = localStamp(s.archivedAt ?? s.lastActivity) || '—';
          lines.push(`    /unarchive ${s.id}   ${String(s.messageCount).padStart(3)} msgs  archived ${stamp}`);
        }
        out.push({ kind: 'notice', text: lines.join('\n'), tone: 'warn' });
        return out;
      }
      try {
        const restored = await ctx.api.unarchiveSession(ctx.agent, matches[0]!.id);
        out.push({ kind: 'notice', text: `[unarchived] back as '${restored.slug}'. Switching to it.`, tone: 'info' });
        out.push({ kind: 'switchTo', agent: ctx.agent, session: restored.session });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/compact': {
      const focus = args.join(' ').trim();
      try {
        const r = await ctx.api.compactSession(ctx.agent, ctx.session, focus || undefined);
        if (r.status === 'error') {
          out.push({ kind: 'notice', text: r.error ?? 'compaction failed', tone: r.busy ? 'warn' : 'error' });
        } else if (r.status === 'compacted') {
          // The chat row (context compacted) arrives over the stream.
          if (r.note) out.push({ kind: 'notice', text: r.note, tone: 'info' });
        } else {
          out.push({ kind: 'notice', text: r.note ?? `nothing compacted (${r.status})`, tone: 'warn' });
        }
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/new': {
      const slug = args[0];
      if (!slug) {
        out.push({ kind: 'notice', text: 'usage: /new <slug>', tone: 'warn' });
        return out;
      }
      try {
        const id = await ctx.api.createSession(ctx.agent, slug);
        out.push({ kind: 'switchTo', agent: ctx.agent, session: id });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/main':
      out.push({ kind: 'switchTo', agent: ctx.agent, session: 'main' });
      return out;

    case '/reset': {
      if (args[0] !== 'YES') {
        const altHint =
          ctx.session !== 'main'
            ? `\n        Alternative for non-main sessions: /new <new-slug>` +
              `\n        leaves this session intact and starts a fresh one.`
            : '';
        const text =
          `[/reset] would archive the CURRENT session (${ctx.agent}:${ctx.session}) and start fresh.` +
          `\n        The conversation is kept as an archive: /sessions archived` +
          `\n        lists it, /unarchive brings it back as <name>-archive.` +
          altHint +
          `\n        To commit: /reset YES`;
        out.push({ kind: 'notice', text, tone: 'info' });
        return out;
      }
      try {
        const result = await ctx.api.resetSession(ctx.agent, ctx.session);
        if (result.archivedId) {
          const dreamLine = result.dreamSpawned
            ? `\n             dream-extraction running in background — ask later via dream_list.`
            : '';
          out.push({
            kind: 'notice',
            text:
              `[reset done] archived as: ${result.archivedId}  (/unarchive ${result.archivedId} brings it back)` +
              `\n             current session is now empty + clean.${dreamLine}`,
            tone: 'info',
          });
          out.push({ kind: 'clearQuestion' });
        } else {
          out.push({
            kind: 'notice',
            text: `[reset noop] ${result.reason ?? 'nothing to archive'}`,
            tone: 'warn',
          });
        }
        out.push({ kind: 'clearStats' });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/models': {
      const models = await ctx.api.fetchModels();
      const aliasW = Math.max(5, ...models.map((m) => (m.alias ?? '-').length));
      const refW = Math.max(20, ...models.map((m) => `${m.provider}/${m.id}`.length));
      const lines = [
        'Models:',
        `  ${'alias'.padEnd(aliasW)}  ${'provider/id'.padEnd(refW)}  engine                 ctx     caps`,
      ];
      for (const m of models) {
        const alias = (m.alias ?? '-').padEnd(aliasW);
        const ref = `${m.provider}/${m.id}`.padEnd(refW);
        const engine = m.engine.padEnd(22);
        const ctx2 = `${(m.contextWindow / 1000).toFixed(0)}k`.padStart(6);
        const caps = m.capabilities.join(',');
        lines.push(`  ${alias}  ${ref}  ${engine}  ${ctx2}  ${caps}`);
      }
      out.push({ kind: 'notice', text: lines.join('\n'), tone: 'info' });
      return out;
    }

    case '/model': {
      const ref = args[0];
      if (!ref) {
        const info = await ctx.api.fetchSessionModel(ctx.agent, ctx.session);
        if (!info) {
          out.push({ kind: 'notice', text: 'could not fetch session model', tone: 'error' });
        } else if ((info.source as string) === 'external') {
          out.push({ kind: 'notice', text: `${ctx.agent} is an external agent — its model is set on its own system`, tone: 'info' });
        } else if (info.overrideMissing) {
          out.push({
            kind: 'notice',
            text: `This session is set to model '${info.override ?? '?'}', which is no longer in config.yaml — messages are not sent.\n  /model default uses the agent's default (${info.personaDefault ?? info.alias ?? info.modelId}); /model <alias> picks another.`,
            tone: 'error',
          });
        } else {
          const aliasPart = info.alias ? ` (alias: ${info.alias})` : '';
          const sourcePart =
            info.source === 'session-override'
              ? ` — session-override (persona default: ${info.personaDefault ?? '(none)'})`
              : ' — persona default';
          out.push({
            kind: 'notice',
            text: `Effective: ${info.provider}/${info.modelId}${aliasPart}\n  engine: ${info.engine}, context: ${info.contextWindow}${sourcePart}`,
            tone: 'info',
          });
        }
        return out;
      }
      if (ref === 'default' || ref === '-') {
        try {
          await ctx.api.clearSessionModel(ctx.agent, ctx.session);
          out.push({ kind: 'notice', text: 'model override cleared, back to persona default', tone: 'info' });
        } catch (err) {
          out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
        }
        return out;
      }
      try {
        await ctx.api.setSessionModel(ctx.agent, ctx.session, ref);
        out.push({
          kind: 'notice',
          text: `model set to: ${ref} (for session ${ctx.session})`,
          tone: 'info',
        });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/thinking': {
      const arg = args[0];
      if (!arg) {
        const info = await ctx.api.fetchSessionThinking(ctx.agent, ctx.session);
        if (!info) {
          out.push({ kind: 'notice', text: 'could not fetch thinking state', tone: 'error' });
          return out;
        }
        if ((info.source as string) === 'external') {
          out.push({ kind: 'notice', text: `${ctx.agent} is an external agent — its thinking is set on its own system`, tone: 'info' });
          return out;
        }
        const eff = info.effective ?? 'model decides';
        const sourcePart =
          info.source === 'session-override'
            ? ` — set for this session (agent default: ${info.personaDefault ?? 'none'}, model default: ${info.modelDefault ?? 'none'})`
            : info.source === 'persona-default'
              ? " — the agent's default (agent.yaml)"
              : info.source === 'model-default'
                ? " — the model's default (config.yaml)"
                : ' — nothing set: nothing is sent and the model decides (reasoning models usually think)';
        const dormantPart = info.effective && !info.modelSupportsReasoning
          ? `\n  warning: active model has no 'reasoning' capability — setting is dormant`
          : '';
        out.push({
          kind: 'notice',
          text: `Thinking: ${eff}${sourcePart}${dormantPart}`,
          tone: info.effective && !info.modelSupportsReasoning ? 'warn' : 'info',
        });
        return out;
      }
      if (arg === 'default' || arg === '-') {
        try {
          await ctx.api.clearSessionThinking(ctx.agent, ctx.session);
          out.push({
            kind: 'notice',
            text: 'thinking override cleared, back to persona/engine default',
            tone: 'info',
          });
        } catch (err) {
          out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
        }
        return out;
      }
      if (arg !== 'off' && arg !== 'low' && arg !== 'medium' && arg !== 'high') {
        out.push({
          kind: 'notice',
          text: `usage: /thinking off|low|medium|high|default`,
          tone: 'warn',
        });
        return out;
      }
      try {
        await ctx.api.setSessionThinking(ctx.agent, ctx.session, arg);
        // Probe support so we can be honest in the response notice.
        const info = await ctx.api.fetchSessionThinking(ctx.agent, ctx.session);
        const dormantPart =
          info && !info.modelSupportsReasoning
            ? ` (active model has no 'reasoning' capability — dormant until you switch model)`
            : '';
        out.push({
          kind: 'notice',
          text: `thinking set to: ${arg}${dormantPart}`,
          tone: info && !info.modelSupportsReasoning ? 'warn' : 'info',
        });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/reload': {
      const r = await ctx.api.reloadConfig();
      if (!r.ok) {
        out.push({ kind: 'notice', text: `config not reloaded — ${r.error}`, tone: 'error' });
        return out;
      }
      const changed = r.changed ?? [];
      const restart = r.restartRequired ?? [];
      const what = changed.length === 0 ? 'no changes' : `changed: ${changed.join(', ')}`;
      const tail = restart.length > 0 ? `\n  restart needed for: ${restart.join(', ')} (/restart YES)` : '';
      out.push({ kind: 'notice', text: `config reloaded — ${what}${tail}`, tone: restart.length > 0 ? 'warn' : 'info' });
      return out;
    }

    case '/restart': {
      if (args[0] !== 'YES') {
        out.push({ kind: 'notice', text: 'restarts the somora service and drops every open stream — type /restart YES to confirm', tone: 'warn' });
        return out;
      }
      const r = await ctx.api.restartServer();
      if (!r.ok) {
        out.push({ kind: 'notice', text: `restart refused — ${r.error}`, tone: 'error' });
        return out;
      }
      out.push({ kind: 'notice', text: `restarting somora — back in ~${r.expectedDowntimeSeconds ?? 8}s, this client will reconnect`, tone: 'warn' });
      return out;
    }

    case '/sampling': {
      const arg = args[0];
      if (!arg) {
        const info = await ctx.api.fetchSessionSampling(ctx.agent, ctx.session);
        if (!info) {
          out.push({ kind: 'notice', text: 'could not fetch sampling state', tone: 'error' });
          return out;
        }
        if ((info.source as string) === 'external') {
          out.push({ kind: 'notice', text: `${ctx.agent} is an external agent — its sampling is set on its own system`, tone: 'info' });
          return out;
        }
        const eff = formatSamplingParams(info.effective);
        const sourcePart =
          info.source === 'session-override'
            ? ` — session-override (persona default: ${formatSamplingParams(info.personaDefault)})`
            : info.source === 'persona-default'
              ? ' — persona default'
              : info.source === 'model-default'
                ? ' — model default'
                : ' — no setting, engine default';
        const dormant = info.effective !== null && !info.engineSupportsSampling;
        const dormantPart = dormant
          ? `\n  warning: only the openai-compatible engine applies sampling params — setting is dormant`
          : '';
        out.push({
          kind: 'notice',
          text: `Sampling: ${eff}${sourcePart}${dormantPart}`,
          tone: dormant ? 'warn' : 'info',
        });
        return out;
      }
      if (arg === 'default' || arg === '-') {
        try {
          await ctx.api.clearSessionSampling(ctx.agent, ctx.session);
          out.push({ kind: 'notice', text: 'sampling override cleared', tone: 'info' });
        } catch (err) {
          out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
        }
        return out;
      }
      const parsed = parseSamplingArgs(args);
      if (!parsed.ok) {
        out.push({ kind: 'notice', text: `${parsed.error}\n${SAMPLING_USAGE}`, tone: 'warn' });
        return out;
      }
      out.push(...(await applySamplingPatch(ctx, parsed.params)));
      return out;
    }

    case '/temp': {
      const arg = args[0];
      if (!arg) {
        out.push({ kind: 'notice', text: TEMP_USAGE, tone: 'warn' });
        return out;
      }
      if (arg === 'default' || arg === '-') {
        out.push(...(await applySamplingPatch(ctx, { temperature: null })));
        return out;
      }
      const v = parseSamplingValue('temperature', arg);
      if (!v.ok) {
        out.push({ kind: 'notice', text: `${v.error}\n${TEMP_USAGE}`, tone: 'warn' });
        return out;
      }
      out.push(...(await applySamplingPatch(ctx, { temperature: v.value as number })));
      return out;
    }

    case '/verbose': {
      const target = args[0];
      const value = args[1];
      if (!target) {
        out.push({
          kind: 'notice',
          text:
            `Verbose toggles (TUI render only — server already streams full payloads):\n` +
            `  tools:    ${ctx.verboseTools ? 'on' : 'off'}  — full input/output under each call\n` +
            `  memory:   ${ctx.verboseMemory ? 'on' : 'off'}  — full inject text under [memory · …]\n` +
            `  system:   ${ctx.verboseSystem ? 'on' : 'off'}  — last /verbose system on flag\n` +
            `  thinking: ${ctx.verboseThinking ? 'on' : 'off'}  — model thinking text above each reply (engines that surface it)\n` +
            `Toggle: /verbose <tools|memory|system|thinking> on|off`,
          tone: 'info',
        });
        return out;
      }
      if (
        target !== 'tools' &&
        target !== 'memory' &&
        target !== 'system' &&
        target !== 'thinking'
      ) {
        out.push({
          kind: 'notice',
          text: 'usage: /verbose [tools|memory|system|thinking] [on|off]',
          tone: 'warn',
        });
        return out;
      }
      if (value !== 'on' && value !== 'off') {
        out.push({
          kind: 'notice',
          text: `usage: /verbose ${target} on|off`,
          tone: 'warn',
        });
        return out;
      }
      const flag = value === 'on';
      out.push({ kind: 'setVerbose', target, value: flag });
      // For `system`, switching on triggers a one-shot fetch + display
      // of the persona system prompt. Future system blocks are not
      // streamed automatically (system prompt is static per agent).
      if (target === 'system' && flag) {
        try {
          const sp = await ctx.api.fetchSystemPrompt(ctx.agent);
          if (sp) {
            out.push({
              kind: 'notice',
              text: `[system prompt for ${ctx.agent}]\n${sp}`,
              tone: 'info',
            });
          } else {
            out.push({
              kind: 'notice',
              text: `could not fetch system prompt for ${ctx.agent}`,
              tone: 'warn',
            });
          }
        } catch (err) {
          out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
        }
      } else {
        out.push({
          kind: 'notice',
          text: `verbose ${target} ${flag ? 'on' : 'off'}`,
          tone: 'info',
        });
      }
      return out;
    }

    case '/projekt':
    case '/project': {
      if (!ctx.featureFlags?.projects) {
        out.push({
          kind: 'notice',
          text: 'projects feature is disabled in config.yaml (set projects.enabled: true to use)',
          tone: 'warn',
        });
        return out;
      }
      const arg = args[0];
      // No arg → show status.
      if (!arg) {
        const info = await ctx.api.fetchSessionProject(ctx.agent, ctx.session);
        if (!info.slug) {
          out.push({
            kind: 'notice',
            text: 'no project linked to this session. /projects to list, /projekt <slug> to pin.',
            tone: 'info',
          });
          return out;
        }
        if (!info.project) {
          out.push({
            kind: 'notice',
            text: `pinned slug '${info.slug}' but project file is missing on disk`,
            tone: 'warn',
          });
          return out;
        }
        const p = info.project;
        const tagLine = p.tags.length > 0 ? `\n  tags:    ${p.tags.join(', ')}` : '';
        const descLine = p.description ? `\n  desc:    ${p.description}` : '';
        const pathsLine =
          p.paths.length > 0
            ? `\n  paths:\n${p.paths
                .map((path) => `    - ${path.ref}${path.label ? ` (${path.label})` : ''}`)
                .join('\n')}`
            : '\n  paths:   (none)';
        out.push({
          kind: 'notice',
          text: `Project: ${p.name} (${p.slug})\n  entity:  ${p.entity}${descLine}${tagLine}${pathsLine}`,
          tone: 'info',
        });
        return out;
      }
      // unlink / off / clear / "-" → drop the pin
      if (arg === 'unlink' || arg === 'off' || arg === 'clear' || arg === '-') {
        try {
          await ctx.api.clearSessionProject(ctx.agent, ctx.session);
          out.push({ kind: 'notice', text: 'project unlinked for this session', tone: 'info' });
          out.push({ kind: 'projectFocusRefresh' });
        } catch (err) {
          out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
        }
        return out;
      }
      // arg = slug → pin
      try {
        await ctx.api.setSessionProject(ctx.agent, ctx.session, arg);
        out.push({
          kind: 'notice',
          text: `project pinned: ${arg} (active from the next turn onward)`,
          tone: 'info',
        });
        out.push({ kind: 'projectFocusRefresh' });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/projects': {
      if (!ctx.featureFlags?.projects) {
        out.push({
          kind: 'notice',
          text: 'projects feature is disabled in config.yaml (set projects.enabled: true to use)',
          tone: 'warn',
        });
        return out;
      }
      const projects = await ctx.api.fetchProjects();
      if (projects.length === 0) {
        out.push({
          kind: 'notice',
          text: 'no projects configured (or projects.enabled is false in config.yaml)',
          tone: 'info',
        });
        return out;
      }
      const slugW = Math.max(4, ...projects.map((p) => p.slug.length));
      const nameW = Math.max(4, ...projects.map((p) => p.name.length));
      const entityW = Math.max(6, ...projects.map((p) => p.entity.length));
      const lines = [
        `Projects (${projects.length}):`,
        `  ${'slug'.padEnd(slugW)}  ${'name'.padEnd(nameW)}  ${'entity'.padEnd(entityW)}  paths  tags`,
      ];
      for (const p of projects) {
        const slug = p.slug.padEnd(slugW);
        const name = p.name.padEnd(nameW);
        const entity = p.entity.padEnd(entityW);
        const paths = String(p.paths.length).padStart(5);
        const tags = p.tags.join(', ');
        lines.push(`  ${slug}  ${name}  ${entity}  ${paths}  ${tags}`);
      }
      out.push({ kind: 'notice', text: lines.join('\n'), tone: 'info' });
      return out;
    }

    case '/export': {
      // /export [json|markdown] [path]  — write the current session
      // to a local file. Defaults: markdown, ./<agent>-<session>.<ext>.
      // Server does the rendering — we just save bytes. Useful for
      // backups, sharing transcripts, post-processing in Obsidian.
      const format = (args[0] ?? 'markdown').toLowerCase();
      if (format !== 'json' && format !== 'markdown') {
        out.push({
          kind: 'notice',
          text: 'usage: /export [json|markdown] [path]',
          tone: 'warn',
        });
        return out;
      }
      const ext = format === 'json' ? 'jsonl' : 'md';
      const defaultPath = `./${ctx.agent}-${ctx.session}.${ext}`;
      const targetPath = args[1] ?? defaultPath;
      try {
        const body = await ctx.api.exportSession(ctx.agent, ctx.session, format);
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        const abs = path.resolve(targetPath);
        await fs.writeFile(abs, body, 'utf8');
        out.push({
          kind: 'notice',
          text: `exported ${ctx.agent}/${ctx.session} → ${abs} (${body.length} bytes, ${format})`,
          tone: 'info',
        });
      } catch (err) {
        out.push({ kind: 'notice', text: (err as Error).message, tone: 'error' });
      }
      return out;
    }

    case '/queue': {
      const sub = args[0];
      if (!sub) {
        const work = await ctx.api.fetchWork(ctx.agent, ctx.session);
        out.push({ kind: 'notice', text: formatWorkList(work), tone: 'info' });
        return out;
      }
      if (sub !== 'rm') {
        out.push({ kind: 'notice', text: 'usage: /queue [rm <n>]', tone: 'warn' });
        return out;
      }
      const n = Number(args[1]);
      if (!Number.isInteger(n) || n < 1) {
        out.push({ kind: 'notice', text: 'usage: /queue rm <n> — n is the number from /queue', tone: 'warn' });
        return out;
      }
      const work = await ctx.api.fetchWork(ctx.agent, ctx.session);
      if (!work) {
        out.push({ kind: 'notice', text: 'queue: the server did not answer (older server without /work?)', tone: 'error' });
        return out;
      }
      const found = queueEntryAt(work, n);
      if (!found) {
        const total = work.queued.length + work.children.length;
        out.push({
          kind: 'notice',
          text: total === 0 ? 'queue: nothing is waiting or running from here' : `queue: no entry #${n} (${work.queued.length} waiting, ${work.children.length} from here)`,
          tone: 'warn',
        });
        return out;
      }
      const entry = found.item;
      if (!entry.id) {
        out.push({ kind: 'notice', text: `queue: entry #${n} has no id the server can remove`, tone: 'error' });
        return out;
      }
      const what = `#${n} ${workLabel(entry)}`;
      // A running entry under "From here": stop it — the sub-agent's task
      // with everything it started, or the turn an agent_ask runs as.
      if (found.where === 'children' && entry.state === 'running') {
        if (entry.kind === 'subagent') {
          const c = await ctx.api.cancelSpawn(entry.id);
          out.push(c.ok ? { kind: 'notice', text: `queue: stopped ${what} and what it started`, tone: 'info' } : { kind: 'notice', text: `queue: could not stop ${what} — ${c.error}`, tone: 'error' });
        } else if (entry.target) {
          await ctx.api.abortTurn(entry.target.agent, entry.target.session);
          out.push({ kind: 'notice', text: `queue: stopped ${what} on ${entry.target.agent}:${entry.target.session}`, tone: 'info' });
        } else {
          out.push({ kind: 'notice', text: `queue: ${what} has no target session to stop`, tone: 'error' });
        }
        out.push({ kind: 'workRefresh' });
        return out;
      }
      const r = await ctx.api.dequeue(entry.id);
      switch (r.status) {
        case 'removed':
          out.push({ kind: 'notice', text: `queue: removed ${what}${r.text !== undefined ? ' — text is back in the input' : ''}`, tone: 'info' });
          if (r.text !== undefined) out.push({ kind: 'restoreInput', text: r.text, turnId: entry.id });
          break;
        case 'already_started':
          out.push({ kind: 'notice', text: `queue: ${what} already started — Esc aborts a running turn`, tone: 'warn' });
          break;
        case 'unknown':
          out.push({ kind: 'notice', text: `queue: ${what} is no longer waiting (started or finished meanwhile)`, tone: 'warn' });
          break;
        default:
          out.push({ kind: 'notice', text: `queue: could not remove ${what} — ${r.error}`, tone: 'error' });
      }
      out.push({ kind: 'workRefresh' });
      return out;
    }

    case '/show': {
      const target = args[0];
      const value = args[1];
      if (!target) {
        out.push({
          kind: 'notice',
          text:
            `Display toggles (TUI render only — server still injects/runs everything):\n` +
            `  memory: ${ctx.showMemory ? 'on' : 'off'}\n` +
            `  tools:  ${ctx.showTools ? 'on' : 'off'}\n` +
            `Toggle: /show memory on|off  /show tools on|off`,
          tone: 'info',
        });
        return out;
      }
      if (target !== 'memory' && target !== 'tools') {
        out.push({
          kind: 'notice',
          text: `usage: /show [memory|tools] [on|off]`,
          tone: 'warn',
        });
        return out;
      }
      if (value !== 'on' && value !== 'off') {
        out.push({
          kind: 'notice',
          text: `usage: /show ${target} on|off`,
          tone: 'warn',
        });
        return out;
      }
      const flag = value === 'on';
      out.push({ kind: 'setShow', target, value: flag });
      out.push({
        kind: 'notice',
        text: `${target} display ${flag ? 'on' : 'off'}`,
        tone: 'info',
      });
      return out;
    }

    default:
      out.push({ kind: 'notice', text: `unknown command: ${cmd}. Try /help`, tone: 'warn' });
      return out;
  }
}
