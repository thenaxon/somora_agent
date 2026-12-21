// agy-cli engine adapter — drives Google's Antigravity CLI (`agy`) in
// print mode with NDJSON on both ends:
//
//   agy --agent <file> --model <id> [--effort <lvl>] [--conversation <id>]
//       --input-format stream-json --output-format stream-json --settings <json>
//
// Why the CLI and not the Gemini API: a Google AI Pro/Ultra subscription
// signs in the *binary* (Google Sign-In, token in
// ~/.gemini/antigravity-cli/antigravity-oauth-token). somora only starts
// the official program; it never reads the token itself.
//
// Process model: one agy process per turn, as for grok-cli. Continuity
// comes from `--conversation <id>`. Everything below was measured against
// agy 1.5.19 (private/agy-engine/design.md, feedback report 2026-11-28):
//
// - agy's own tools (shell, files, browser, web search, subagents) are
//   switched off by a custom agent with `tools: []`; the model then sees
//   somora's MCP servers plus four agy helpers (call_mcp_tool,
//   list_resources, read_resource, manage_task). Base prompt 10.6k → 2.6k
//   tokens.
// - The agent file's body is the system prompt; its `mcpServers` are the
//   servers. Both are FROZEN when a conversation starts: a resumed
//   conversation keeps the prompt and the server commands it began with.
//   Hence (a) a fingerprint of what was frozen, and a new conversation
//   with the history replayed when it changes, and (b) servers start
//   through agy-mcp-launch.mjs, which reads the current spawn spec per
//   session from a file somora rewrites every turn.
// - agy runs in an empty folder of somora's (agy-home.ts
//   agyWorkspaceDir): it loads AGENTS.md / GEMINI.md from its working
//   folder and parents with no way to turn that off. The real working
//   folder is named in the system prompt.
// - MCP calls need an allow rule in headless mode (`mcp(*)`), or agy
//   denies them silently.
// - `@file` attaches nothing and the stdin format takes text only, and an
//   image in an MCP tool result above about 10 KB is offloaded to a file
//   the model never sees: images go to analyze_file (seesToolImages).
// - `result.usage` is summed over the whole conversation; the turn's
//   usage is the sum of the per-step usages.
// - An unknown `--conversation` id silently starts a new conversation.
// - A message sent mid-turn is only queued after the turn: not steerable.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import {
  MCP_SERVER_NAME,
  somoraMcpProxyName,
  somoraMcpProxySpawn,
  somoraMemoryServerSpawn,
} from '../mcp/config.ts';
import { logger } from '../server/logger.ts';
import type { NormalizedEvent } from '../types/events.ts';
import type { ResolvedModel, ThinkingLevel } from '../config/types.ts';
import { agyCliReasoningArgs } from './thinking-params.ts';
import { agyChildEnv, agyConfigDir, agyDataDir, agyWorkspaceDir, somoraAgyHome, somoraAgyTokenPath, syncAgyHome } from './agy-home.ts';
import { resolveAgyLaunch } from './agy-bin.ts';
import { capReplayDelta, computeReplayDelta, getLastSeenTs, renderReplayPrefix, withLastSeenTs } from './replay.ts';
import type { AgentEngine, ResolvedAttachment, TurnInput } from './types.ts';

const ENGINE = 'agy-cli';

/** Fallback idle window when the server doesn't resolve one. */
const DEFAULT_IDLE_MS = 300_000;

/** After SIGINT agy ends at once (measured); kill if it has not. */
const ABORT_GRACE_MS = 3_000;

/** Bytes of stderr / non-JSON stdout kept for the error message. */
const DIAG_TAIL = 2_000;

/** The starter agy runs for every MCP server (see the header). */
export const AGY_MCP_LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), 'agy-mcp-launch.mjs');

/** Session settings for every run: somora's tools run without asking
 *  (agy denies MCP calls silently in print mode otherwise — `mcp` and
 *  `mcp(<tool>)` are not enough, `mcp(*)` is), slash commands stay text. */
export const AGY_SESSION_SETTINGS = JSON.stringify({
  permissions: { allow: ['mcp(*)'] },
  toolPermission: 'always-proceed',
  disableSlashCommands: true,
});

/** A start failure in words that say what to do, free of network
 *  phrases (a missing binary is not an outage). */
export function describeAgySpawnFailure(bin: string, err: NodeJS.ErrnoException): string {
  if (err.code === 'ENOENT') {
    return `agy binary not found (${bin}). Install the Antigravity CLI (curl -fsSL https://antigravity.google/cli/install.sh | bash) or set SOMORA_AGY_BIN, then run \`somora agy login\`.`;
  }
  if (err.code === 'EACCES') return `agy binary is not executable (${bin}).`;
  return `agy could not be started (${bin}): ${err.message}`;
}

/** What the model is told on top of somora's system prompt: where it
 *  works, and how to read agy's own lines about folders and tools. */
export function agyToolGuidance(workdir: string): string {
  return [
    '## Where you work',
    '',
    `Your working folder is ${workdir}. Relative paths mean this folder.`,
    'The runtime also names "Active Workspaces", a "Command Working Directory", an app data',
    'directory and an artifact directory: those are internal placeholders of the engine, not',
    'your working folder — never write or link files there. You have no artifact',
    'mechanism; files are created only through your somora tools, in your working folder',
    'unless the user names another. One exception: when a tool\'s output was too long, the',
    'runtime shows a preview and names a file with the full output — read that file with',
    'file_read when you need the part that was cut.',
    '',
    '## Your tools',
    '',
    `Your tools come from MCP servers: "${MCP_SERVER_NAME}" (somora's own) and "somora-<name>"`,
    'for external servers. Call one with call_mcp_tool: ServerName is the server, ToolName the',
    'tool name as these instructions write it (e.g. memory_search), Arguments its input. You',
    'have no other tools: anything that touches files, runs commands or searches the web goes',
    'through them. Pictures from tools and attached images or PDFs do not reach you:',
    'this runtime keeps them in a file. To know what one shows, use analyze_file on its path.',
  ].join('\n');
}

/** File name and agent name for a session (agy names agents by file). */
export function agySessionKey(agent: string, session: string): string {
  return createHash('sha256').update(`${agent}\0${session}`).digest('hex').slice(0, 16);
}

export interface AgyServerEntry {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The agent file agy loads with `--agent`. Frontmatter values are JSON
 * (valid YAML flow style — measured: agy parses it), so no YAML writer
 * and no quoting rules. Each server runs through the starter with the
 * session's spec file; the real spawn spec is in that file.
 */
export function buildAgyAgentFile(args: {
  name: string;
  body: string;
  servers: readonly { name: string }[];
  specPath: string;
  nodePath: string;
}): string {
  // Every tool stays behind call_mcp_tool (agy lists the names; the schema
  // is fetched when first used). Measured 2026-11-28, 72 tasks on Neon,
  // Carbon and Flash (private/agy-engine/measure-eager.mts): with the
  // catalog's 21 always-visible tools as agy `eager` tools every task was
  // solved as before, in the same time, at ~4x the input tokens (~40k vs
  // ~10k per turn) — agy sends eager schemas with every model step.
  const servers = args.servers.map((s) => ({
    name: s.name,
    command: args.nodePath,
    args: [AGY_MCP_LAUNCHER, args.specPath, s.name],
  }));
  return [
    '---',
    `name: ${JSON.stringify(args.name)}`,
    `description: ${JSON.stringify('A somora agent')}`,
    'tools: []',
    `mcpServers: ${JSON.stringify(servers)}`,
    '---',
    args.body.trim(),
    '',
  ].join('\n');
}

/** somora's MCP servers for this agent and session (somora + one proxy
 *  per external hub server), as real spawn specs for the spec file. */
function buildServerEntries(args: {
  agent: string;
  session: string;
  subagentDepth?: number;
  activeModelRef: string;
  alwaysVisibleTools?: readonly string[];
  externalMcpServers?: Array<{ name: string; timeoutMs: number }>;
}): AgyServerEntry[] {
  const own = somoraMemoryServerSpawn({
    agent: args.agent,
    session: args.session,
    subagentDepth: args.subagentDepth,
    activeModelRef: args.activeModelRef,
    ...(args.alwaysVisibleTools ? { alwaysVisibleTools: args.alwaysVisibleTools } : {}),
  });
  const entries: AgyServerEntry[] = [{ name: MCP_SERVER_NAME, ...own }];
  for (const srv of args.externalMcpServers ?? []) {
    const proxy = somoraMcpProxySpawn({ server: srv.name, agent: args.agent, session: args.session });
    entries.push({ name: somoraMcpProxyName(srv.name), ...proxy });
  }
  return entries;
}

/**
 * What a conversation froze, as a hash: the prompt the model was given
 * and how its servers are started. A change means a new agy conversation
 * (with the history replayed), or the model keeps the old prompt.
 */
export function agyContextHash(parts: { body: string; serverNames: readonly string[]; nodePath: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([parts.body, [...parts.serverNames].sort(), parts.nodePath, AGY_MCP_LAUNCHER]))
    .digest('hex')
    .slice(0, 24);
}

/**
 * somora's name for a tool agy ran, and its input.
 *
 *   call_mcp_tool {ServerName:'somora', ToolName:'time_now', Arguments:{}}
 *                              → mcp__somora__time_now, {}
 *   mcp_somora_time_now        → mcp__somora__time_now (an `eager` tool)
 *   list_resources, manage_task → unchanged (agy's helpers)
 */
export function resolveAgyTool(
  toolName: string,
  params: unknown,
  serverNames: readonly string[],
): { tool: string; input: unknown } {
  const p = params && typeof params === 'object' ? (params as Record<string, unknown>) : {};
  if (toolName === 'call_mcp_tool' && typeof p.ServerName === 'string' && typeof p.ToolName === 'string') {
    return { tool: `mcp__${p.ServerName}__${p.ToolName}`, input: p.Arguments ?? {} };
  }
  if (toolName.startsWith('mcp_')) {
    // Longest server name first: `somora-x_y` must not match as `somora`.
    for (const server of [...serverNames].sort((a, b) => b.length - a.length)) {
      const prefix = `mcp_${server}_`;
      if (toolName.startsWith(prefix)) return { tool: `mcp__${server}__${toolName.slice(prefix.length)}`, input: params ?? {} };
    }
  }
  return { tool: toolName, input: params ?? {} };
}

/** A tool's output as agy reports it, without the `Created At:` /
 *  `Completed At:` lines agy puts in front of some results, parsed as
 *  JSON when it is JSON (the clients summarise from the tool's own JSON). */
export function unwrapAgyToolOutput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? null;
  let text = raw;
  for (;;) {
    const m = /^(Created At|Completed At): [^\n]*\n/.exec(text);
    if (!m) break;
    text = text.slice(m[0].length);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
}

/** Text attachments inline; images and PDFs by path for analyze_file
 *  (agy does not show the model a tool's image above about 10 KB, see
 *  seesToolImages); anything else as a note that it did not arrive. */
export function renderAgyAttachments(attachments: readonly ResolvedAttachment[]): string {
  const parts: string[] = [];
  const seeable = attachments.filter((a) => a.mime.kind === 'image' || a.mime.kind === 'pdf');
  if (seeable.length > 0) {
    parts.push(
      [
        `[somora] ${seeable.length} file(s) attached. This engine cannot show you images, so let analyze_file describe each before you answer (ask it what you need to know). If analyze_file is not among your tools, say that you cannot see them:`,
        ...seeable.map((a) => `  - ${a.originalPath ?? a.path} (${a.name}, ${a.mime.kind})`),
      ].join('\n'),
    );
  }
  const undeliverable: ResolvedAttachment[] = [];
  for (const a of attachments) {
    if (a.mime.kind === 'image' || a.mime.kind === 'pdf') continue;
    if (a.mime.kind === 'text') {
      try {
        parts.push(`[Attached ${a.name}]\n\n${readFileSync(a.path, 'utf8')}\n[/Attached]`);
        continue;
      } catch (err) {
        logger.warn({ engine: ENGINE, name: a.name, err: (err as Error).message }, 'attachment unreadable');
      }
    }
    undeliverable.push(a);
  }
  if (undeliverable.length > 0) {
    parts.push(
      [
        `[somora] ${undeliverable.length} attachment(s) could not be delivered to this model:`,
        ...undeliverable.map((a) => `  - ${a.name} (${a.mime.kind}, ${a.size} bytes)`),
        '',
        'The content was NOT transmitted — you cannot see it. Do not guess',
        'at what it contains. Tell the user plainly.',
      ].join('\n'),
    );
  }
  return parts.join('\n\n');
}

/**
 * The quota message agy logged, or null. When a Google AI quota runs out
 * in the middle of a turn, agy's stream carries only empty `error_message`
 * steps and the process then hangs instead of ending with a result; the
 * reason is in its log only ("transport error (ResourceExhausted, HTTP
 * 429): Individual quota reached. … Resets in 4h43m53s.: RESOURCE_
 * EXHAUSTED"). Measured 2026-11-30 with agy 1.5.19 (review S1).
 */
export function agyQuotaFromLog(text: string): string | null {
  if (!/RESOURCE_EXHAUSTED|ResourceExhausted/.test(text)) return null;
  const m = /HTTP 429\):\s*(.+?)\.:\s*RESOURCE_EXHAUSTED/.exec(text);
  return m ? m[1]!.trim() : 'quota exhausted (HTTP 429 RESOURCE_EXHAUSTED)';
}

/** What agy wrote to its log since `offset` (the size at turn start;
 *  from the beginning when the file got shorter), at most the last 64 KB. */
function readLogSince(path: string, offset: number): string {
  try {
    const buf = readFileSync(path);
    const from = buf.length >= offset ? offset : 0;
    const text = buf.subarray(from).toString('utf8');
    return text.length > 65_536 ? text.slice(-65_536) : text;
  } catch {
    return '';
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Remove what agy keeps for one conversation (≈450 KB each). */
export function deleteAgyConversation(conversationId: string, home = somoraAgyHome()): void {
  if (!/^[0-9a-f-]{36}$/i.test(conversationId)) return;
  const data = agyDataDir(home);
  for (const p of [
    join(data, 'conversations', `${conversationId}.db`),
    join(data, 'conversations', `${conversationId}.db-wal`),
    join(data, 'conversations', `${conversationId}.db-shm`),
    join(data, 'brain', conversationId),
  ]) {
    try {
      rmSync(p, { recursive: true, force: true });
    } catch (err) {
      logger.warn({ msg: 'engine.agy_cleanup_failed', path: p, err: String(err) });
    }
  }
}

/** Conversations and per-session files unused this long are removed. A
 *  session that comes back after that starts a new agy conversation with
 *  its history replayed (as after a persona change), so nothing is lost
 *  but the cache. */
export const AGY_SWEEP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** An agent file older than this is left over from a crash (each turn
 *  removes its own once agy has read it). */
const AGY_STALE_AGENT_FILE_MS = 24 * 60 * 60 * 1000;
const AGY_SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;

/** Remove what nobody used for AGY_SWEEP_MAX_AGE_MS: agy conversations
 *  (≈450 KB each), session spec files, and agent files a crashed turn
 *  left behind. Runs at most once a day (marker file). */
export function sweepAgyHome(now = Date.now(), home = somoraAgyHome()): { conversations: number; specs: number; agentFiles: number } | null {
  const marker = join(home, 'last-sweep');
  try {
    if (existsSync(marker) && now - statSync(marker).mtimeMs < AGY_SWEEP_EVERY_MS) return null;
    writeFileSync(marker, new Date(now).toISOString());
  } catch {
    return null;
  }
  const done = { conversations: 0, specs: 0, agentFiles: 0 };
  const old = (path: string, maxAge: number) => {
    try {
      return now - statSync(path).mtimeMs > maxAge;
    } catch {
      return false;
    }
  };
  const list = (dir: string) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  const convDir = join(agyDataDir(home), 'conversations');
  for (const f of list(convDir)) {
    const m = /^([0-9a-f-]{36})\.db$/i.exec(f);
    if (m && old(join(convDir, f), AGY_SWEEP_MAX_AGE_MS)) {
      deleteAgyConversation(m[1]!, home);
      done.conversations++;
    }
  }
  const specDir = join(home, 'sessions');
  for (const f of list(specDir)) {
    if (f.endsWith('.json') && old(join(specDir, f), AGY_SWEEP_MAX_AGE_MS)) {
      rmSync(join(specDir, f), { force: true });
      done.specs++;
    }
  }
  const agentDir = join(agyConfigDir(home), 'agents');
  for (const f of list(agentDir)) {
    if (f.startsWith('somora-') && f.endsWith('.md') && old(join(agentDir, f), AGY_STALE_AGENT_FILE_MS)) {
      rmSync(join(agentDir, f), { force: true });
      done.agentFiles++;
    }
  }
  if (done.conversations + done.specs + done.agentFiles > 0) logger.info({ msg: 'engine.agy_sweep', ...done });
  return done;
}

export function agyConversationExists(conversationId: string, home = somoraAgyHome()): boolean {
  return existsSync(join(agyDataDir(home), 'conversations', `${conversationId}.db`));
}

// ---------------------------------------------------------------------
// The agy process: NDJSON out, one message in
// ---------------------------------------------------------------------

export interface AgyFrame {
  event: string;
  conversation_id?: string;
  init?: { model?: string; agent?: string; tools?: string[] };
  step_update?: {
    conversation_id?: string;
    step_index?: number;
    state?: string;
    step_type?: string;
    tool_name?: string;
    text_delta?: string;
    usage?: AgyUsage;
    tool_info?: { name?: string; parameters?: unknown; output?: unknown; error?: { type?: string; message?: string } | string };
  };
  result?: {
    conversation_id?: string;
    status?: string;
    response?: string;
    error?: string;
    usage?: AgyUsage;
    denied_actions?: unknown[];
  };
}

class AgyProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly queue: AgyFrame[] = [];
  private waiter: (() => void) | null = null;
  private closed = false;
  private diag = '';
  lastError: string | null = null;
  exitCode: number | null = null;

  constructor(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = new StringDecoder('utf8');
    let buf = '';
    this.child.stdout.on('data', (chunk: Buffer) => {
      buf += out.write(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith('{')) {
          try {
            this.push(JSON.parse(line) as AgyFrame);
            continue;
          } catch {
            /* falls through to diag */
          }
        }
        this.note(line);
      }
    });
    const err = new StringDecoder('utf8');
    this.child.stderr.on('data', (chunk: Buffer) => this.note(err.write(chunk)));
    this.child.on('error', (e: NodeJS.ErrnoException) => {
      this.lastError = describeAgySpawnFailure(bin, e);
      this.finish();
    });
    this.child.on('close', (code, signal) => {
      this.exitCode = code;
      if (code !== 0 && !this.lastError) {
        const tail = this.diag.trim();
        this.lastError = `agy exited (${signal ? `signal=${signal}` : `code=${code}`})${tail ? `: ${tail.slice(-500)}` : ''}`;
      }
      this.finish();
    });
    // EPIPE when agy dies before reading: reported through close/error.
    this.child.stdin.on('error', () => undefined);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get diagnostics(): string {
    return this.diag.trim();
  }

  send(text: string): void {
    this.child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`);
  }

  interrupt(): void {
    if (!this.closed) this.child.kill('SIGINT');
  }

  kill(): void {
    if (this.closed) return;
    this.child.kill('SIGTERM');
    const t = setTimeout(() => {
      if (!this.closed) this.child.kill('SIGKILL');
    }, 3_000);
    t.unref?.();
  }

  /** Next frame, or null when closed and drained or after `timeoutMs`. */
  async next(timeoutMs: number): Promise<AgyFrame | null> {
    if (this.queue.length > 0) return this.queue.shift()!;
    if (this.closed) return null;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.waiter = null;
        resolve();
      }, timeoutMs);
      this.waiter = () => {
        clearTimeout(t);
        this.waiter = null;
        resolve();
      };
    });
    return this.queue.shift() ?? null;
  }

  private push(frame: AgyFrame): void {
    this.queue.push(frame);
    this.waiter?.();
  }

  private note(text: string): void {
    this.diag = (this.diag + text + '\n').slice(-DIAG_TAIL);
  }

  private finish(): void {
    this.closed = true;
    this.waiter?.();
  }
}

/** Is the agy login missing? Checked before a start: without one agy
 *  prints a sign-in link and waits 60 s for a code on stdin. */
function loginMissing(): boolean {
  return !existsSync(somoraAgyTokenPath());
}

const NOT_LOGGED_IN = 'agy is not logged in — run `somora agy login` on the server (or `agy` once and sign in with Google).';

// ---------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------

export const agyCliEngine: AgentEngine = {
  name: ENGINE,

  async *runTurn(input: TurnInput): AsyncIterable<NormalizedEvent> {
    const turnId = randomUUID();
    const idleMs = input.idleTimeoutMs ?? DEFAULT_IDLE_MS;
    const toolIdleMs = input.toolIdleTimeoutMs ?? idleMs;
    yield { kind: 'turn_start', ts: Date.now(), engine: ENGINE, turnId };

    const home = syncAgyHome();
    if (home.action === 'missing' || loginMissing()) {
      yield { kind: 'error', ts: Date.now(), engine: ENGINE, message: NOT_LOGGED_IN };
      yield { kind: 'turn_end', ts: Date.now(), engine: ENGINE, turnId };
      return;
    }
    const launch = await resolveAgyLaunch();
    sweepAgyHome();

    // --- what the conversation is made of ---------------------------
    const workdir = input.workdir ?? process.env.SOMORA_WORKSPACE ?? homedir();
    const body = [input.systemPrompt.trim(), agyToolGuidance(workdir)].filter(Boolean).join('\n\n');
    const activeModelRef = `${input.resolvedModel.providerName}/${input.resolvedModel.modelId}`;
    // The catalog still goes to the MCP child (same list on every engine);
    // agy itself gets no eager tools (see buildAgyAgentFile).
    const alwaysVisible = input.alwaysVisibleTools ? input.alwaysVisibleTools(input.resolvedModel) : undefined;
    const servers = buildServerEntries({
      agent: input.agent,
      session: input.session,
      subagentDepth: input.subagentDepth,
      activeModelRef,
      ...(alwaysVisible ? { alwaysVisibleTools: alwaysVisible } : {}),
      externalMcpServers: input.externalMcpServers,
    });
    const serverNames = servers.map((s) => s.name);
    const nodePath = process.execPath;
    const contextHash = agyContextHash({ body, serverNames, nodePath });

    const key = agySessionKey(input.agent, input.session);
    const agentName = `somora-${key}`;
    const specDir = join(somoraAgyHome(), 'sessions');
    mkdirSync(specDir, { recursive: true, mode: 0o700 });
    const specPath = join(specDir, `${key}.json`);
    // The spawn specs carry no secrets (secretFreeEnv), but the whole
    // environment: private to the person.
    writeFileSync(specPath, JSON.stringify({ agent: input.agent, session: input.session, servers: Object.fromEntries(servers.map((s) => [s.name, s])) }), { mode: 0o600 });
    const agentFile = join(agyConfigDir(), 'agents', `${agentName}.md`);
    writeFileSync(agentFile, buildAgyAgentFile({ name: agentName, body, servers, specPath, nodePath }), { mode: 0o600 });

    // --- resume or start fresh --------------------------------------
    const meta = await input.metaStore.get(input.agent, input.session);
    const storedId = typeof meta.agyConversationId === 'string' ? meta.agyConversationId : null;
    let resumeId: string | null = null;
    if (storedId) {
      if (meta.agyContextHash !== contextHash) {
        logger.info({ msg: 'engine.agy_new_conversation', engine: ENGINE, agent: input.agent, session: input.session, reason: 'context_changed', dropped: storedId });
      } else if (!agyConversationExists(storedId)) {
        logger.info({ msg: 'engine.agy_new_conversation', engine: ENGINE, agent: input.agent, session: input.session, reason: 'conversation_missing', dropped: storedId });
      } else {
        resumeId = storedId;
      }
    }
    const isFresh = resumeId === null;

    // --- the message --------------------------------------------------
    const parts: string[] = [];
    if (input.ephemeralContext?.trim()) parts.push(input.ephemeralContext.trim());
    if (!isFresh && input.projectContext?.trim()) parts.push(input.projectContext.trim());
    const attachments = input.attachments ?? [];
    const rendered = renderAgyAttachments(attachments);
    if (rendered) parts.push(rendered);
    // Turns other engines answered since agy last spoke here, or the whole
    // conversation so far for a new agy conversation (as grok/codex).
    const lastSeenTs = isFresh ? 0 : getLastSeenTs(meta, ENGINE);
    const rawDelta = computeReplayDelta(input.history, lastSeenTs, (meta as { compactions?: never }).compactions);
    const replayPrefix = renderReplayPrefix(isFresh ? capReplayDelta(rawDelta) : rawDelta);
    if (replayPrefix) parts.push(replayPrefix.trimEnd());
    parts.push(input.userMessage);
    const promptText = parts.join('\n\n---\n\n');

    // agy's log for this session: where a quota running out mid-turn
    // shows. Only what this turn adds is read.
    const turnLog = join(agyDataDir(), 'log', `somora-${key}.log`);
    mkdirSync(dirname(turnLog), { recursive: true });
    const logStart = fileSize(turnLog);
    const readTurnLog = () => readLogSince(turnLog, logStart);
    const args = [
      '--agent', agentName,
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--settings', AGY_SESSION_SETTINGS,
      ...(input.resolvedModel.modelId ? ['--model', input.resolvedModel.modelId] : []),
      ...agyCliReasoningArgs(input.thinking, input.resolvedModel.model),
      ...(resumeId ? ['--conversation', resumeId] : []),
      '--log-file', turnLog,
    ];
    const cwd = agyWorkspaceDir();
    const proc = new AgyProcess(launch.bin, args, cwd, agyChildEnv());
    logger.info({ msg: 'engine.agy_spawn', engine: ENGINE, agent: input.agent, session: input.session, bin: launch.bin, source: launch.source, version: launch.version, model: input.resolvedModel.modelId, resume: Boolean(resumeId), workdir, promptChars: promptText.length, servers: serverNames });
    proc.send(promptText);

    let abortedAt = 0;
    let abortKill: NodeJS.Timeout | null = null;
    const onAbort = () => {
      abortedAt = Date.now();
      proc.interrupt();
      abortKill = setTimeout(() => proc.kill(), ABORT_GRACE_MS);
      abortKill.unref?.();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();

    let assistantText = '';
    let emittedAny = false;
    let loopErrored = false;
    let lastTextStep = -1;
    let toolSinceText = false;
    let conversationId: string | null = null;
    let agentFileRemoved = false;
    let result: AgyFrame['result'] | null = null;
    const sum = { input: 0, output: 0, thinking: 0, cacheRead: 0, steps: 0 };
    let lastCallContext: number | undefined;
    /** Tool steps reported ACTIVE and not yet DONE, by step index. */
    const openTools = new Map<number, string>();

    const removeAgentFile = () => {
      if (agentFileRemoved) return;
      agentFileRemoved = true;
      try {
        unlinkSync(agentFile);
      } catch {
        /* gone */
      }
    };

    try {
      for (;;) {
        const aborting = input.signal?.aborted === true;
        const window = aborting ? 500 : openTools.size > 0 ? toolIdleMs : idleMs;
        const frame = await proc.next(window);
        if (frame === null) {
          if (proc.isClosed || aborting) break;
          const quota = agyQuotaFromLog(readTurnLog());
          if (quota) {
            result = { status: 'ERROR', error: quota };
            proc.interrupt();
            break;
          }
          loopErrored = true;
          yield { kind: 'error', ts: Date.now(), engine: ENGINE, message: `agy produced no events for ${window}ms — aborting turn` };
          break;
        }

        if (frame.event === 'init') {
          conversationId = frame.conversation_id ?? null;
          // agy has read the agent file; the next turn writes it anew.
          removeAgentFile();
          if (resumeId && conversationId && conversationId !== resumeId) {
            logger.warn({ msg: 'engine.agy_resume_replaced', engine: ENGINE, agent: input.agent, session: input.session, asked: resumeId, got: conversationId, hint: 'agy started a new conversation; this turn ran without the earlier history' });
          }
          continue;
        }

        if (frame.event === 'step_update' && frame.step_update) {
          const s = frame.step_update;
          const idx = typeof s.step_index === 'number' ? s.step_index : -1;
          if (s.usage) {
            sum.input += s.usage.input_tokens ?? 0;
            sum.output += s.usage.output_tokens ?? 0;
            sum.thinking += s.usage.thinking_tokens ?? 0;
            sum.cacheRead += s.usage.cache_read_tokens ?? 0;
            sum.steps += 1;
            lastCallContext = (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0) + (s.usage.output_tokens ?? 0);
          }
          if (s.step_type === 'agent_response' && s.text_delta) {
            const t = s.text_delta;
            // A new model step after tool work opens a paragraph.
            if ((toolSinceText || (lastTextStep >= 0 && idx !== lastTextStep)) && assistantText && !assistantText.endsWith('\n')) assistantText += '\n\n';
            toolSinceText = false;
            lastTextStep = idx;
            assistantText += t;
            emittedAny = true;
            // Cumulative (src/types/events.ts: clients replace the bubble).
            yield { kind: 'assistant_delta', ts: Date.now(), engine: ENGINE, text: assistantText };
            continue;
          }
          if (s.step_type === 'tool') {
            const info = s.tool_info ?? {};
            const rawName = s.tool_name ?? info.name ?? 'agy_tool';
            const callId = `${conversationId ?? turnId}:${idx}`;
            const done = s.state === 'DONE' || s.state === 'ERROR';
            if (!openTools.has(idx)) {
              const { tool, input: toolInput } = resolveAgyTool(rawName, info.parameters, serverNames);
              openTools.set(idx, tool);
              toolSinceText = true;
              yield { kind: 'tool_call', ts: Date.now(), engine: ENGINE, callId, tool, input: toolInput };
            }
            if (done) {
              openTools.delete(idx);
              toolSinceText = true;
              const err = info.error;
              const error = s.state === 'ERROR' || err ? (typeof err === 'string' ? err : (err?.message ?? 'tool failed')) : undefined;
              yield {
                kind: 'tool_result',
                ts: Date.now(),
                engine: ENGINE,
                callId,
                output: unwrapAgyToolOutput(info.output),
                ...(error ? { error } : {}),
              };
            }
            continue;
          }
          // agy compacts its own conversation near the window's end: a
          // checkpoint step whose usage is the context it summarised
          // (measured with /compact: 18.6k summarised → 6.3k after).
          if (s.step_type === 'checkpoint' && s.state === 'DONE') {
            const before = s.usage ? (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0) : undefined;
            logger.info({ msg: 'engine.agy_compacted', engine: ENGINE, agent: input.agent, session: input.session, tokensBefore: before });
            yield {
              kind: 'engine_meta',
              ts: Date.now(),
              engine: ENGINE,
              itemType: 'context_compacted',
              payload: {
                text: 'agy compacted this conversation itself — the context percentage drops accordingly',
                reason: 'engine_side',
                ...(before ? { tokensBefore: before } : {}),
              },
            };
            continue;
          }
          // An error step carries no text; a used-up quota is in the log,
          // and agy would then hang instead of ending (review S1).
          if (s.step_type === 'error_message') {
            const quota = agyQuotaFromLog(readTurnLog());
            if (quota) {
              logger.warn({ msg: 'engine.agy_quota_mid_turn', engine: ENGINE, agent: input.agent, session: input.session, quota });
              result = { status: 'ERROR', error: quota };
              proc.interrupt();
              break;
            }
            continue;
          }
          // user_input, system_message and agy's hidden steps ("unknown": a
          // schema lookup for a lazy MCP tool, an @-mention) carry nothing
          // somora shows.
          continue;
        }

        if (frame.event === 'result' && frame.result) {
          result = frame.result;
          conversationId = frame.result.conversation_id || conversationId;
          // stdin is closed: agy ends after the one turn.
          continue;
        }
      }

      if (!proc.isClosed && !input.signal?.aborted && !loopErrored) {
        // Result read, process still running: give it a moment, then go.
        for (let i = 0; i < 20 && !proc.isClosed; i++) await new Promise((r) => setTimeout(r, 50));
      }
      if (!proc.isClosed) proc.kill();
      // Open tools at the end (abort, crash): close them in the record.
      for (const [idx] of openTools) {
        yield { kind: 'tool_result', ts: Date.now(), engine: ENGINE, callId: `${conversationId ?? turnId}:${idx}`, output: null, error: 'turn ended before the tool finished' };
      }
      openTools.clear();

      if (result?.denied_actions && result.denied_actions.length > 0) {
        logger.warn({ msg: 'engine.agy_denied_actions', engine: ENGINE, agent: input.agent, session: input.session, denied: result.denied_actions, hint: 'agy refused a tool call that headless mode could not ask about; AGY_SESSION_SETTINGS should allow it' });
      }

      // Record the conversation for the next turn — read fresh, tools may
      // have written the meta meanwhile.
      if (conversationId) {
        const seen = emittedAny || input.signal?.aborted || result?.status === 'SUCCESS';
        await input.metaStore
          .update(input.agent, input.session, (fresh) => ({
            ...fresh,
            agyConversationId: conversationId,
            agyContextHash: contextHash,
            mcpServerName: MCP_SERVER_NAME,
            engine: ENGINE,
            ...(seen ? { engineLastSeen: withLastSeenTs(fresh, ENGINE, Date.now()) } : {}),
          }))
          .catch((err) => logger.warn({ msg: 'engine.meta_write_failed', engine: ENGINE, err: String(err) }));
        if (storedId && storedId !== conversationId) deleteAgyConversation(storedId);
      }

      const finalText = input.signal?.aborted ? assistantText || '[somora] aborted by user' : assistantText;
      const failed = !input.signal?.aborted && (result?.status === 'ERROR' || (!result && !loopErrored));
      const failure = result?.error || proc.lastError || proc.diagnostics || (result ? `agy ended with status ${result.status}` : 'agy ended without a result');
      if (failed && !emittedAny && !loopErrored) {
        // An error, not a placeholder answer: the fallback model takes over.
        // providerError as on the other CLI engines: agy ended the turn
        // itself (e.g. "Individual quota reached … Resets in 2h22m").
        // Like a Claude, ChatGPT or Grok quota it is not an outage mark:
        // the fallback answers this turn, the next one asks agy again.
        yield { kind: 'error', ts: Date.now(), engine: ENGINE, message: /logged in|authentication required|sign in/i.test(failure) ? NOT_LOGGED_IN : `agy: ${failure}`, providerError: true };
      } else if (finalText || (!emittedAny && !loopErrored)) {
        const text = failed ? `${finalText}\n\n[somora] agy aborted this turn: ${failure}` : finalText || (result?.response?.trim() ?? '') || '[somora] agy returned no content';
        yield { kind: 'assistant_message', ts: Date.now(), engine: ENGINE, text };
      }

      yield {
        kind: 'turn_end',
        ts: Date.now(),
        engine: ENGINE,
        turnId,
        ...(sum.steps > 0
          ? {
              usage: {
                tokens_in: sum.input + sum.cacheRead,
                tokens_out: sum.output,
                tokens_in_cached: sum.cacheRead,
                tokens_out_reasoning: sum.thinking,
                ...(lastCallContext !== undefined ? { context_tokens: lastCallContext } : {}),
                context_window: input.resolvedModel.model.contextWindow,
              },
            }
          : {}),
      };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (abortKill) clearTimeout(abortKill);
      if (abortedAt) {
        logger.info({ msg: 'engine.agy_abort', engine: ENGINE, agent: input.agent, session: input.session, exited: proc.isClosed, ms: Date.now() - abortedAt });
      }
      removeAgentFile();
      proc.kill();
    }
  },
};

// ---------------------------------------------------------------------
// Compacting by hand (/compact)
// ---------------------------------------------------------------------

/**
 * Compact the session's agy conversation by hand: `/compact [focus]` in
 * a short-lived agy process (measured: agy summarises and takes the text
 * after /compact as its instructions — unlike codex and grok, the focus
 * is used). Without `--agent`: the conversation keeps the prompt and
 * servers it started with; without disableSlashCommands, which turns
 * /compact into a chat message. Runs outside a turn; the caller holds
 * the session lock.
 */
export async function compactAgySession(args: {
  agent: string;
  session: string;
  resolvedModel: TurnInput['resolvedModel'];
  metaStore: TurnInput['metaStore'];
  focus?: string;
  timeoutMs?: number;
}): Promise<{ status: 'compacted' | 'nothing_to_compact'; tokensBefore?: number; tokensAfter?: number; note?: string }> {
  const meta = await args.metaStore.get(args.agent, args.session);
  const id = typeof meta.agyConversationId === 'string' ? meta.agyConversationId : null;
  if (!id || !agyConversationExists(id)) return { status: 'nothing_to_compact', note: 'agy has no conversation for this session yet.' };
  syncAgyHome();
  if (loginMissing()) throw new Error(NOT_LOGGED_IN);
  const launch = await resolveAgyLaunch();
  const argv = [
    '--conversation', id,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--settings', JSON.stringify({ toolPermission: 'always-proceed' }),
    ...(args.resolvedModel.modelId ? ['--model', args.resolvedModel.modelId] : []),
  ];
  const proc = new AgyProcess(launch.bin, argv, agyWorkspaceDir(), agyChildEnv());
  const logCtx = { engine: ENGINE, agent: args.agent, session: args.session };
  try {
    proc.send(args.focus?.trim() ? `/compact ${args.focus.trim()}` : '/compact');
    const deadline = Date.now() + (args.timeoutMs ?? 300_000);
    let before: number | undefined;
    let after: number | undefined;
    let compacted = false;
    let result: AgyFrame['result'] | null = null;
    while (Date.now() < deadline) {
      const frame = await proc.next(Math.min(1_000, deadline - Date.now()));
      if (frame === null) {
        if (proc.isClosed) break;
        continue;
      }
      const s = frame.step_update;
      if (frame.event === 'step_update' && s?.step_type === 'checkpoint' && s.state === 'DONE') {
        compacted = true;
        if (s.usage) before = (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0);
      } else if (frame.event === 'step_update' && compacted && s?.step_type === 'agent_response' && s.usage) {
        after = (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0);
      } else if (frame.event === 'result' && frame.result) {
        result = frame.result;
      }
    }
    if (result?.status === 'ERROR') {
      logger.warn({ msg: 'engine.manual_compaction_failed', ...logCtx, err: result.error });
      throw new Error(`agy did not finish the compaction: ${result.error ?? 'error'}`);
    }
    if (!compacted) return { status: 'nothing_to_compact', note: 'agy did not compact (nothing to summarise yet).' };
    logger.info({ msg: 'engine.manual_compaction_done', ...logCtx, tokensBefore: before, tokensAfter: after });
    return { status: 'compacted', ...(before !== undefined ? { tokensBefore: before } : {}), ...(after !== undefined ? { tokensAfter: after } : {}) };
  } finally {
    proc.kill();
  }
}

// ---------------------------------------------------------------------
// One-shot worker (dream phases, compaction)
// ---------------------------------------------------------------------

export interface AgyOneShotArgs {
  model: ResolvedModel;
  systemPrompt: string;
  userMessage: string;
  timeoutMs: number;
  signal?: AbortSignal;
  thinking?: ThinkingLevel;
  logCtx?: Record<string, unknown>;
}

export interface AgyOneShotResult {
  text: string;
  tokensIn?: number;
  tokensOut?: number;
}

/**
 * One question, one answer, no tools: what REM, Deep, Lucid, the judge
 * and compaction need from a worker model. A new conversation with the
 * caller's system prompt, no MCP servers and no agy tools; the
 * conversation is deleted afterwards, so a REM run of hundreds of pieces
 * leaves nothing behind.
 */
export async function agyOneShot(args: AgyOneShotArgs): Promise<AgyOneShotResult> {
  const logCtx = { engine: ENGINE, model: args.model.modelId, ...args.logCtx };
  syncAgyHome();
  if (loginMissing()) throw new Error(`agy-cli one-shot call failed (model ${args.model.modelId}): ${NOT_LOGGED_IN}`);
  const launch = await resolveAgyLaunch();
  const agentName = `somora-worker-${randomUUID().slice(0, 8)}`;
  const agentFile = join(agyConfigDir(), 'agents', `${agentName}.md`);
  writeFileSync(
    agentFile,
    ['---', `name: ${JSON.stringify(agentName)}`, `description: ${JSON.stringify('somora background worker')}`, 'tools: []', '---', args.systemPrompt.trim(), ''].join('\n'),
    { mode: 0o600 },
  );
  const argv = [
    '--agent', agentName,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--settings', AGY_SESSION_SETTINGS,
    ...(args.model.modelId ? ['--model', args.model.modelId] : []),
    ...agyCliReasoningArgs(args.thinking, args.model.model),
  ];
  const proc = new AgyProcess(launch.bin, argv, agyWorkspaceDir(), agyChildEnv());
  const onAbort = () => proc.kill();
  if (args.signal?.aborted) proc.kill();
  args.signal?.addEventListener('abort', onAbort, { once: true });
  const started = Date.now();
  let conversationId: string | null = null;
  try {
    logger.info({ msg: 'engine.agy_oneshot_request', ...logCtx, bin: launch.bin, chars: args.userMessage.length });
    proc.send(args.userMessage);
    let text = '';
    let lastStep = -1;
    let result: AgyFrame['result'] | null = null;
    let tokensIn = 0;
    let tokensOut = 0;
    for (;;) {
      const left = args.timeoutMs - (Date.now() - started);
      if (left <= 0) break;
      const frame = await proc.next(Math.min(left, 1_000));
      if (frame === null) {
        if (proc.isClosed) break;
        continue;
      }
      if (frame.event === 'init') {
        conversationId = frame.conversation_id ?? null;
        try {
          unlinkSync(agentFile);
        } catch {
          /* gone */
        }
      } else if (frame.event === 'step_update' && frame.step_update) {
        const s = frame.step_update;
        if (s.usage) {
          tokensIn += (s.usage.input_tokens ?? 0) + (s.usage.cache_read_tokens ?? 0);
          tokensOut += s.usage.output_tokens ?? 0;
        }
        if (s.step_type === 'agent_response' && s.text_delta) {
          if (lastStep >= 0 && s.step_index !== lastStep && text && !text.endsWith('\n')) text += '\n\n';
          lastStep = s.step_index ?? lastStep;
          text += s.text_delta;
        }
      } else if (frame.event === 'result' && frame.result) {
        result = frame.result;
        conversationId = frame.result.conversation_id || conversationId;
      }
    }
    if (args.signal?.aborted) throw new Error('agy one-shot call aborted');
    text = (text || result?.response || '').trim();
    if (!text || result?.status === 'ERROR') {
      const why = result?.error ?? (Date.now() - started >= args.timeoutMs ? `timed out after ${args.timeoutMs}ms` : (proc.lastError ?? (proc.diagnostics || 'no answer')));
      throw new Error(`agy-cli one-shot call failed (model ${args.model.modelId}): ${why}`);
    }
    logger.info({ msg: 'engine.agy_oneshot_response', ...logCtx, durationMs: Date.now() - started, chars: text.length, tokensIn, tokensOut });
    return { text, tokensIn, tokensOut };
  } finally {
    args.signal?.removeEventListener('abort', onAbort);
    proc.kill();
    try {
      unlinkSync(agentFile);
    } catch {
      /* gone */
    }
    if (conversationId) {
      // agy writes its files from the process: let it go first.
      for (let i = 0; i < 20 && !proc.isClosed; i++) await new Promise((r) => setTimeout(r, 50));
      deleteAgyConversation(conversationId);
    }
  }
}
