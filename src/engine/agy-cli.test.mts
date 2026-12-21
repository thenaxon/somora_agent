// The agy-cli adapter: what reaches agy (agent file, settings, folder,
// login), how its NDJSON stream becomes somora's events, and what a turn
// records for the next one. A fake `agy` plays streams recorded from
// agy 1.5.19 (private/agy-engine/design.md).
import '../testing/isolated-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Never the person's ~/.gemini: the login sync reads and writes it.
const fakeUserHome = mkdtempSync(join(tmpdir(), 'somora-agy-user-'));
process.env.HOME = fakeUserHome;

const {
  agyCliEngine,
  agyQuotaFromLog,
  agyOneShot,
  compactAgySession,
  sweepAgyHome,
  AGY_SWEEP_MAX_AGE_MS,
  agyContextHash,
  agySessionKey,
  agyToolGuidance,
  AGY_MCP_LAUNCHER,
  AGY_SESSION_SETTINGS,
  buildAgyAgentFile,
  describeAgySpawnFailure,
  renderAgyAttachments,
  resolveAgyTool,
  unwrapAgyToolOutput,
} = await import('./agy-cli.ts');
const { agyChildEnv, agyTokenExpiry, agyWorkspaceDir, somoraAgyHome, somoraAgyTokenPath, syncAgyHome, userAgyTokenPath } = await import('./agy-home.ts');
const { agyCliReasoningArgs } = await import('./thinking-params.ts');
type NormalizedEvent = import('../types/events.ts').NormalizedEvent;
type TurnInput = import('./types.ts').TurnInput;

const token = (iso: string, tag = 'a') => JSON.stringify({ token: { access_token: tag, token_type: 'Bearer', refresh_token: 'r', expiry: iso, expires_in: 3599 }, auth_method: 'x' });

test('a missing binary says what to do, without words that read as an outage', () => {
  const missing = describeAgySpawnFailure('/opt/agy', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
  assert.match(missing, /^agy binary not found \(\/opt\/agy\)\. Install the Antigravity CLI/);
  assert.doesNotMatch(missing, /timed out|timeout|connection/i);
  assert.match(describeAgySpawnFailure('/opt/agy', Object.assign(new Error('x'), { code: 'EACCES' })), /not executable/);
});

test('session settings allow somora\'s MCP tools in headless mode and keep slash commands as text', () => {
  const s = JSON.parse(AGY_SESSION_SETTINGS);
  // `mcp` and `mcp(<tool>)` were refused in the probe; `mcp(*)` works.
  assert.deepEqual(s.permissions.allow, ['mcp(*)']);
  assert.equal(s.toolPermission, 'always-proceed');
  assert.equal(s.disableSlashCommands, true);
});

test('the agent file switches agy\'s own tools off and starts every server through the starter', () => {
  const file = buildAgyAgentFile({
    name: 'somora-abc',
    body: 'You are ada.\n\n## Where you work',
    servers: [{ name: 'somora' }, { name: 'somora-web' }],
    specPath: '/h/sessions/abc.json',
    nodePath: '/usr/bin/node',
  });
  const [, front, body] = file.split('---\n');
  assert.match(front!, /^name: "somora-abc"$/m);
  assert.match(front!, /^tools: \[\]$/m, 'no shell, files, browser or web search of agy');
  const servers = JSON.parse(/^mcpServers: (.*)$/m.exec(front!)![1]!);
  assert.deepEqual(servers[0], { name: 'somora', command: '/usr/bin/node', args: [AGY_MCP_LAUNCHER, '/h/sessions/abc.json', 'somora'] }, 'no eager tools: 4x the tokens, same results (Etappe 2)');
  assert.deepEqual(servers[1].args, [AGY_MCP_LAUNCHER, '/h/sessions/abc.json', 'somora-web']);
  assert.ok(body!.startsWith('You are ada.'));
  assert.ok(existsSync(AGY_MCP_LAUNCHER), 'the starter ships next to the adapter');
});

test('the guidance names the real working folder and calls agy\'s folders placeholders', () => {
  const g = agyToolGuidance('/home/demo/project');
  assert.match(g, /Your working folder is \/home\/demo\/project\./);
  assert.match(g, /Active Workspaces/);
  // agy cuts a tool output over ~10 KB to a preview and saves the full
  // text under its app data folder: that file may be read.
  assert.match(g, /full output — read that file with\nfile_read/);
  assert.match(g, /call_mcp_tool/);
  assert.match(g, /file_read/);
});

test('the context hash changes with what a conversation freezes, not with the session', () => {
  const base = { body: 'p', serverNames: ['somora'], nodePath: '/n' };
  assert.equal(agyContextHash(base), agyContextHash({ ...base }));
  assert.equal(agyContextHash(base), agyContextHash({ ...base, serverNames: ['somora'] }));
  assert.notEqual(agyContextHash(base), agyContextHash({ ...base, body: 'p2' }), 'an edited persona needs a new conversation');
  assert.notEqual(agyContextHash(base), agyContextHash({ ...base, serverNames: ['somora', 'somora-web'] }), 'a new hub server too');
  assert.notEqual(agyContextHash(base), agyContextHash({ ...base, nodePath: '/n2' }));
  assert.equal(agySessionKey('ada', 's1'), agySessionKey('ada', 's1'));
  assert.notEqual(agySessionKey('ada', 's1'), agySessionKey('ada', 's2'));
  assert.match(agySessionKey('ada', 's1'), /^[0-9a-f]{16}$/);
});

test('tool names: call_mcp_tool and eager tools become mcp__<server>__<tool>', () => {
  const servers = ['somora', 'somora-my_srv'];
  assert.deepEqual(resolveAgyTool('call_mcp_tool', { ServerName: 'somora', ToolName: 'time_now', Arguments: { tz: 'UTC' } }, servers), { tool: 'mcp__somora__time_now', input: { tz: 'UTC' } });
  assert.deepEqual(resolveAgyTool('call_mcp_tool', { ServerName: 'somora', ToolName: 'time_now' }, servers), { tool: 'mcp__somora__time_now', input: {} });
  assert.deepEqual(resolveAgyTool('mcp_somora_memory_search', { q: 'x' }, servers), { tool: 'mcp__somora__memory_search', input: { q: 'x' } });
  assert.equal(resolveAgyTool('mcp_somora-my_srv_fetch', {}, servers).tool, 'mcp__somora-my_srv__fetch', 'the longest server name wins');
  assert.equal(resolveAgyTool('list_resources', { ServerName: 'somora' }, servers).tool, 'list_resources');
});

test('tool output loses agy\'s timestamp lines and is parsed when it is JSON', () => {
  assert.deepEqual(unwrapAgyToolOutput('Created At: 2026-11-28T14:52:41+01:00\nCompleted At: 2026-11-28T14:52:54+01:00\n{"ok":true}'), { ok: true });
  assert.equal(unwrapAgyToolOutput('The secret word is PAMPELMUSE.'), 'The secret word is PAMPELMUSE.');
  assert.equal(unwrapAgyToolOutput(undefined), null);
});

test('attachments: images and PDFs by path for analyze_file, text inline, the rest as a note', () => {
  const dir = mkdtempSync(join(tmpdir(), 'somora-agy-att-'));
  writeFileSync(join(dir, 'a.txt'), 'hello');
  const att = (name: string, kind: string, extra: Record<string, unknown> = {}) => ({ hash: name, path: join(dir, name), name, size: 5, mime: { kind, mimeType: 'x' }, ...extra });
  const out = renderAgyAttachments([
    att('scaled.png', 'image', { originalPath: join(dir, 'orig.png') }),
    att('a.txt', 'text'),
    att('song.mp3', 'audio'),
  ] as never);
  assert.match(out, /let analyze_file describe each/);
  assert.doesNotMatch(out, /file_read/);
  assert.match(out, /orig\.png \(scaled\.png, image\)/, 'the full-resolution original');
  assert.match(out, /\[Attached a\.txt\]\n\nhello/);
  assert.match(out, /could not be delivered[\s\S]*song\.mp3/);
  assert.equal(renderAgyAttachments([]), '');
});

test('effort: somora\'s levels map to --effort, off to low, a null mapping leaves it out', () => {
  const model = { capabilities: ['reasoning'] } as never;
  assert.deepEqual(agyCliReasoningArgs('high', model), ['--effort', 'high']);
  assert.deepEqual(agyCliReasoningArgs('off', model), ['--effort', 'low']);
  assert.deepEqual(agyCliReasoningArgs('high', { capabilities: ['reasoning'], reasoning: { levels: { high: 'xhigh' } } } as never), ['--effort', 'xhigh']);
  assert.deepEqual(agyCliReasoningArgs('low', { capabilities: ['reasoning'], reasoning: { levels: { low: null } } } as never), []);
  assert.deepEqual(agyCliReasoningArgs('high', { capabilities: [] } as never), []);
  assert.deepEqual(agyCliReasoningArgs(undefined, model), []);
});

test("somora's agy home: own HOME for the child, the later login wins both ways, never creates ~/.gemini", () => {
  const userToken = userAgyTokenPath();
  assert.ok(userToken.startsWith(fakeUserHome), 'test runs against a fake person home');
  assert.equal(syncAgyHome().action, 'missing');
  assert.ok(existsSync(agyWorkspaceDir()), 'the empty start folder exists');
  assert.equal(readdirSync(agyWorkspaceDir()).length, 0);
  const env = agyChildEnv();
  assert.equal(env.HOME, somoraAgyHome());
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1', 'the login is a file in somora\'s home on macOS too, not the Keychain');

  // A login made through somora alone stays there.
  writeFileSync(somoraAgyTokenPath(), token('2026-11-28T16:00:00Z'));
  assert.equal(syncAgyHome().action, 'noop');
  assert.equal(existsSync(join(fakeUserHome, '.gemini')), false);

  // The person signs in with agy: newer token is pulled.
  mkdirSync(join(fakeUserHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(userToken, token('2026-11-28T18:00:00Z', 'u'));
  assert.equal(syncAgyHome().action, 'pulled');
  assert.equal(statSync(somoraAgyTokenPath()).mode & 0o777, 0o600);
  assert.equal(agyTokenExpiry(somoraAgyTokenPath()), Date.parse('2026-11-28T18:00:00Z'));

  // agy refreshed somora's copy: pushed back to the person.
  writeFileSync(somoraAgyTokenPath(), token('2026-11-28T20:00:00Z', 's'));
  assert.equal(syncAgyHome().action, 'pushed');
  assert.match(readFileSync(userToken, 'utf8'), /"s"/);

  // Same expiry, newer file on the person's side: a fresh login wins.
  writeFileSync(userToken, token('2026-11-28T20:00:00Z', 'u2'));
  const later = new Date(Date.now() + 5000);
  utimesSync(userToken, later, later);
  assert.equal(syncAgyHome().action, 'pulled');
  assert.match(readFileSync(somoraAgyTokenPath(), 'utf8'), /"u2"/);
  assert.equal(agyTokenExpiry('/nonexistent'), -1);
});

// ---------------------------------------------------------------------
// runTurn against a fake agy
// ---------------------------------------------------------------------

const FAKE_AGY = `#!/usr/bin/env node
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
const log = process.env.FAKE_AGY_LOG;
if (process.argv.includes('--version')) { process.stdout.write('1.5.19-fake\\n'); process.exit(0); }
let stdin = '';
process.stdin.on('data', (c) => (stdin += c));
process.stdin.on('end', () => {
  const agentIdx = process.argv.indexOf('--agent');
  const agentFile = process.env.HOME + '/.gemini/config/agents/' + process.argv[agentIdx + 1] + '.md';
  appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), home: process.env.HOME, stdin, agentFile: existsSync(agentFile) ? readFileSync(agentFile, 'utf8') : null }) + '\\n');
  const lines = readFileSync(process.env.FAKE_AGY_SCRIPT, 'utf8').split('\\n').filter(Boolean);
  if (lines[0] === 'QUOTA_HANG') {
    // As agy 1.5.19 did on 2026-11-30: the reason only in the log, an
    // empty error step in the stream, then no result and no exit.
    const logFile = process.argv[process.argv.indexOf('--log-file') + 1];
    appendFileSync(logFile, 'E1130 13:25:21.237411 2229 errorreport.go:282] agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h43m53s.: RESOURCE_EXHAUSTED (code 429): Individual quota reached.\\n');
    for (const l of lines.slice(1)) process.stdout.write(l + '\\n');
    process.on('SIGINT', () => process.exit(1));
    setInterval(() => {}, 1000);
    return;
  }
  if (lines[0] === 'WAIT_FOR_SIGINT') {
    process.stdout.write(lines[1] + '\\n');
    process.on('SIGINT', () => { process.stdout.write(lines[2] + '\\n'); process.exit(1); });
    setInterval(() => {}, 1000);
    return;
  }
  for (const l of lines) process.stdout.write(l + '\\n');
});
`;

const CID = '70fd1447-829c-4530-b473-d24dcd3bb705';
const ev = (o: unknown) => JSON.stringify(o);
const step = (i: number, extra: Record<string, unknown>) => ev({ event: 'step_update', step_update: { conversation_id: CID, step_index: i, ...extra } });
const RECORDED_TOOL_TURN = [
  ev({ event: 'init', conversation_id: CID, init: { model: 'gemini-4-neon', tools: ['call_mcp_tool'], permission_mode: 'always-proceed' } }),
  step(0, { state: 'DONE', step_type: 'user_input' }),
  step(1, { state: 'DONE', step_type: 'agent_response', usage: { input_tokens: 2588, output_tokens: 33, thinking_tokens: 20, cache_read_tokens: 0 } }),
  step(2, { state: 'ACTIVE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { Arguments: {}, ServerName: 'somora', ToolName: 'time_now' } } }),
  step(2, { state: 'DONE', step_type: 'tool', tool_name: 'call_mcp_tool', tool_info: { name: 'call_mcp_tool', parameters: { Arguments: {}, ServerName: 'somora', ToolName: 'time_now' }, output: '{"now":"12:00"}' } }),
  step(3, { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'It is ' }),
  step(3, { state: 'DONE', step_type: 'agent_response', text_delta: '12:00.', usage: { input_tokens: 2136, output_tokens: 81, thinking_tokens: 0, cache_read_tokens: 587 } }),
  ev({ event: 'result', result: { conversation_id: CID, status: 'SUCCESS', response: 'It is 12:00.', num_turns: 1, usage: { input_tokens: 99999, output_tokens: 99999 } } }),
].join('\n');

function memoryMetaStore() {
  const metas = new Map<string, Record<string, unknown>>();
  const k = (a: string, s: string) => `${a}/${s}`;
  return {
    metas,
    async get(a: string, s: string) {
      return { ...(metas.get(k(a, s)) ?? {}) };
    },
    async set(a: string, s: string, m: Record<string, unknown>) {
      metas.set(k(a, s), m);
    },
    async update(a: string, s: string, merge: (m: Record<string, unknown>) => Record<string, unknown>) {
      const next = merge({ ...(metas.get(k(a, s)) ?? {}) });
      metas.set(k(a, s), next);
      return next;
    },
  };
}

function setupFake(script: string) {
  const dir = mkdtempSync(join(tmpdir(), 'somora-fake-agy-'));
  const bin = join(dir, 'agy.mjs');
  writeFileSync(bin, FAKE_AGY);
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, 'script.ndjson'), script);
  process.env.SOMORA_AGY_BIN = bin;
  process.env.FAKE_AGY_SCRIPT = join(dir, 'script.ndjson');
  process.env.FAKE_AGY_LOG = join(dir, 'calls.ndjson');
  // A login, so the turn starts.
  syncAgyHome();
  writeFileSync(somoraAgyTokenPath(), token('2099-01-01T00:00:00Z'));
  return { calls: () => readFileSync(join(dir, 'calls.ndjson'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

function turnInput(metaStore: ReturnType<typeof memoryMetaStore>, extra: Partial<TurnInput> = {}): TurnInput {
  return {
    agent: 'ada',
    session: 's1',
    systemPrompt: 'You are ada.',
    userMessage: 'What time is it?',
    history: [],
    metaStore,
    resolvedModel: { providerName: 'google', modelId: 'gemini-4-neon', model: { id: 'gemini-4-neon', contextWindow: 1_000_000, capabilities: ['text', 'image', 'reasoning'] } },
    availableModels: [],
    thinking: 'high',
    workdir: '/home/demo/project',
    ...extra,
  } as unknown as TurnInput;
}

async function collect(it: AsyncIterable<NormalizedEvent>): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

test('a turn: one message on stdin, the empty start folder, tools mapped, usage summed per step', async () => {
  const fake = setupFake(RECORDED_TOOL_TURN);
  const store = memoryMetaStore();
  const events = await collect(agyCliEngine.runTurn(turnInput(store)));
  const [call] = fake.calls();

  assert.ok(call.argv.includes('--input-format') && call.argv.includes('stream-json'));
  assert.deepEqual(call.argv.slice(call.argv.indexOf('--model'), call.argv.indexOf('--model') + 2), ['--model', 'gemini-4-neon']);
  assert.deepEqual(call.argv.slice(call.argv.indexOf('--effort'), call.argv.indexOf('--effort') + 2), ['--effort', 'high']);
  assert.ok(!call.argv.includes('--conversation'), 'a first turn starts a conversation');
  assert.equal(call.argv[call.argv.indexOf('--settings') + 1], AGY_SESSION_SETTINGS);
  assert.equal(call.cwd, agyWorkspaceDir(), 'never the agent\'s folder: agy would read its AGENTS.md');
  assert.equal(call.home, somoraAgyHome());
  const msg = JSON.parse(call.stdin);
  assert.equal(msg.event, 'user');
  assert.match(msg.message.content, /What time is it\?$/);
  assert.match(call.agentFile, /^tools: \[\]$/m);
  assert.match(call.agentFile, /You are ada\.[\s\S]*Your working folder is \/home\/demo\/project\./);

  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, ['turn_start', 'tool_call', 'tool_result', 'assistant_delta', 'assistant_delta', 'assistant_message', 'turn_end']);
  const tc = events.find((e) => e.kind === 'tool_call') as Extract<NormalizedEvent, { kind: 'tool_call' }>;
  assert.equal(tc.tool, 'mcp__somora__time_now');
  const tr = events.find((e) => e.kind === 'tool_result') as Extract<NormalizedEvent, { kind: 'tool_result' }>;
  assert.equal(tr.callId, tc.callId);
  assert.deepEqual(tr.output, { now: '12:00' });
  const final = events.find((e) => e.kind === 'assistant_message') as Extract<NormalizedEvent, { kind: 'assistant_message' }>;
  assert.equal(final.text, 'It is 12:00.');
  const end = events.at(-1) as Extract<NormalizedEvent, { kind: 'turn_end' }>;
  // Per-step sums, not result.usage (which agy sums over the conversation).
  assert.deepEqual(end.usage, { tokens_in: 2588 + 2136 + 587, tokens_out: 33 + 81, tokens_in_cached: 587, tokens_out_reasoning: 20, context_tokens: 2136 + 587 + 81, context_window: 1_000_000 });

  const meta = store.metas.get('ada/s1')!;
  assert.equal(meta.agyConversationId, CID);
  assert.equal(meta.engine, 'agy-cli');
  assert.equal(typeof meta.agyContextHash, 'string');
  // The agent file is gone after the turn; the spec file stays for the starter.
  assert.equal(readdirSync(join(somoraAgyHome(), '.gemini', 'config', 'agents')).filter((f) => f.startsWith('somora-')).length, 0);
  const spec = JSON.parse(readFileSync(join(somoraAgyHome(), 'sessions', `${agySessionKey('ada', 's1')}.json`), 'utf8'));
  assert.equal(spec.servers.somora.env.SOMORA_AGENT, 'ada');
  assert.equal(spec.servers.somora.env.SOMORA_ACTIVE_MODEL, 'google/gemini-4-neon');
});

test('the next turn resumes; an edited persona or a missing conversation starts a new one with the history', async () => {
  const fake = setupFake(RECORDED_TOOL_TURN);
  const store = memoryMetaStore();
  // Conversation file present: resumed.
  mkdirSync(join(somoraAgyHome(), '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(join(somoraAgyHome(), '.gemini', 'antigravity-cli', 'conversations', `${CID}.db`), '');
  await collect(agyCliEngine.runTurn(turnInput(store)));
  await collect(agyCliEngine.runTurn(turnInput(store)));
  let calls = fake.calls();
  assert.equal(calls[1].argv[calls[1].argv.indexOf('--conversation') + 1], CID);

  // Persona edited: agy would keep the old prompt, so a new conversation.
  const history = [
    { kind: 'user_message', ts: 1, text: 'Remember 5150.' },
    { kind: 'assistant_message', ts: 2, engine: 'agy-cli', text: 'OK.' },
  ] as unknown as NormalizedEvent[];
  await collect(agyCliEngine.runTurn(turnInput(store, { systemPrompt: 'You are ada, now terse.', history })));
  calls = fake.calls();
  assert.ok(!calls[2].argv.includes('--conversation'));
  assert.match(JSON.parse(calls[2].stdin).message.content, /Remember 5150/, 'the history travels into the new conversation');

  // Conversation file gone (cleaned up by hand): new one, not a silent fresh start.
  store.metas.set('ada/s1', { ...store.metas.get('ada/s1'), agyConversationId: '11111111-2222-3333-4444-555555555555' });
  await collect(agyCliEngine.runTurn(turnInput(store, { systemPrompt: 'You are ada, now terse.', history })));
  calls = fake.calls();
  assert.ok(!calls[3].argv.includes('--conversation'));
});

test('an agy error with no answer becomes an error event, so the fallback model can answer', async () => {
  setupFake([
    ev({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (--model "gemini-9"): model gemini-9 is not recognized' } }),
  ].join('\n'));
  const events = await collect(agyCliEngine.runTurn(turnInput(memoryMetaStore())));
  const err = events.find((e) => e.kind === 'error') as Extract<NormalizedEvent, { kind: 'error' }>;
  assert.match(err.message, /^agy: invalid model selection/);
  assert.ok(!events.some((e) => e.kind === 'assistant_message'));
});

test('without a login the turn fails at once instead of waiting for a sign-in code', async () => {
  setupFake(RECORDED_TOOL_TURN);
  const { rmSync } = await import('node:fs');
  rmSync(somoraAgyTokenPath());
  rmSync(userAgyTokenPath(), { force: true });
  const t0 = Date.now();
  const events = await collect(agyCliEngine.runTurn(turnInput(memoryMetaStore())));
  assert.ok(Date.now() - t0 < 5_000);
  const err = events.find((e) => e.kind === 'error') as Extract<NormalizedEvent, { kind: 'error' }>;
  assert.match(err.message, /not logged in/, 'the inbox picks login problems up by these words');
});

test('Stop: SIGINT ends agy, the turn ends as stopped, not as an engine failure', async () => {
  setupFake([
    'WAIT_FOR_SIGINT',
    step(1, { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Once upon' }),
    ev({ event: 'result', result: { conversation_id: CID, status: 'ERROR', error: 'interrupted' } }),
  ].join('\n'));
  const ac = new AbortController();
  const it = agyCliEngine.runTurn(turnInput(memoryMetaStore(), { signal: ac.signal }));
  const events: NormalizedEvent[] = [];
  for await (const e of it) {
    events.push(e);
    if (e.kind === 'assistant_delta') ac.abort();
  }
  assert.ok(!events.some((e) => e.kind === 'error'), 'a stop is not an engine failure');
  const final = events.find((e) => e.kind === 'assistant_message') as Extract<NormalizedEvent, { kind: 'assistant_message' }>;
  assert.equal(final.text, 'Once upon');
  assert.equal(events.at(-1)!.kind, 'turn_end');
});

test('agy compacting by itself shows as a context_compacted row with the size it summarised', async () => {
  setupFake([
    ev({ event: 'init', conversation_id: CID, init: {} }),
    step(0, { state: 'DONE', step_type: 'user_input' }),
    step(1, { state: 'DONE', step_type: 'checkpoint', usage: { input_tokens: 3167, output_tokens: 400, cache_read_tokens: 15432 } }),
    step(2, { state: 'DONE', step_type: 'agent_response', text_delta: 'Done.', usage: { input_tokens: 6056, output_tokens: 5 } }),
    ev({ event: 'result', result: { conversation_id: CID, status: 'SUCCESS', response: 'Done.' } }),
  ].join('\n'));
  const events = await collect(agyCliEngine.runTurn(turnInput(memoryMetaStore())));
  const meta = events.find((e) => e.kind === 'engine_meta') as Extract<NormalizedEvent, { kind: 'engine_meta' }>;
  assert.equal(meta.itemType, 'context_compacted');
  assert.equal((meta.payload as { tokensBefore?: number }).tokensBefore, 3167 + 15432);
  assert.equal((events.find((e) => e.kind === 'assistant_message') as { text: string }).text, 'Done.');
});

test('/compact by hand: the focus goes along, sizes come from the checkpoint and the next step', async () => {
  const fake = setupFake([
    ev({ event: 'init', conversation_id: CID, init: {} }),
    step(0, { state: 'DONE', step_type: 'user_input' }),
    step(1, { state: 'DONE', step_type: 'checkpoint', usage: { input_tokens: 3167, cache_read_tokens: 15432 } }),
    step(2, { state: 'DONE', step_type: 'agent_response', text_delta: 'Context compacted.', usage: { input_tokens: 6056, cache_read_tokens: 0 } }),
    ev({ event: 'result', result: { conversation_id: CID, status: 'SUCCESS', response: 'Context compacted.' } }),
  ].join('\n'));
  const store = memoryMetaStore();
  const model = turnInput(store).resolvedModel;
  assert.equal((await compactAgySession({ agent: 'ada', session: 's1', resolvedModel: model, metaStore: store })).status, 'nothing_to_compact', 'no conversation yet');
  store.metas.set('ada/s1', { agyConversationId: CID });
  mkdirSync(join(somoraAgyHome(), '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(join(somoraAgyHome(), '.gemini', 'antigravity-cli', 'conversations', `${CID}.db`), '');
  const r = await compactAgySession({ agent: 'ada', session: 's1', resolvedModel: model, metaStore: store, focus: 'keep the open questions' });
  assert.deepEqual(r, { status: 'compacted', tokensBefore: 3167 + 15432, tokensAfter: 6056 });
  const call = fake.calls().at(-1);
  assert.equal(JSON.parse(call.stdin).message.content, '/compact keep the open questions');
  assert.equal(call.argv[call.argv.indexOf('--conversation') + 1], CID);
  assert.ok(!call.argv.includes('--agent'), 'the conversation keeps the prompt it started with');
  assert.ok(!String(call.argv[call.argv.indexOf('--settings') + 1]).includes('disableSlashCommands'), 'or /compact would reach the model as text');
});

test('a one-shot worker call: no tools, no servers, the conversation is deleted after', async () => {
  const fake = setupFake([
    ev({ event: 'init', conversation_id: CID, init: {} }),
    step(1, { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'SUM' }),
    step(1, { state: 'DONE', step_type: 'agent_response', text_delta: 'MARY', usage: { input_tokens: 100, output_tokens: 3, cache_read_tokens: 20 } }),
    ev({ event: 'result', result: { conversation_id: CID, status: 'SUCCESS', response: 'SUMMARY' } }),
  ].join('\n'));
  const conv = join(somoraAgyHome(), '.gemini', 'antigravity-cli', 'conversations', `${CID}.db`);
  mkdirSync(join(somoraAgyHome(), '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(conv, '');
  const model = turnInput(memoryMetaStore()).resolvedModel;
  const r = await agyOneShot({ model, systemPrompt: 'Summarise.', userMessage: 'long text', timeoutMs: 20_000 });
  assert.deepEqual(r, { text: 'SUMMARY', tokensIn: 120, tokensOut: 3 });
  const call = fake.calls().at(-1);
  assert.match(call.agentFile, /^tools: \[\]$/m);
  assert.doesNotMatch(call.agentFile, /mcpServers/);
  assert.match(call.agentFile, /Summarise\./);
  assert.equal(existsSync(conv), false, 'a REM run of hundreds of pieces leaves nothing behind');
});

test('the daily sweep removes what was unused for 30 days, at most once a day', () => {
  const home = mkdtempSync(join(tmpdir(), 'somora-agy-sweep-'));
  const conv = join(home, '.gemini', 'antigravity-cli', 'conversations');
  const brain = join(home, '.gemini', 'antigravity-cli', 'brain');
  const agents = join(home, '.gemini', 'config', 'agents');
  const specs = join(home, 'sessions');
  for (const d of [conv, brain, agents, specs]) mkdirSync(d, { recursive: true });
  const oldId = '11111111-1111-1111-1111-111111111111';
  const newId = '22222222-2222-2222-2222-222222222222';
  writeFileSync(join(conv, `${oldId}.db`), '');
  mkdirSync(join(brain, oldId));
  writeFileSync(join(conv, `${newId}.db`), '');
  writeFileSync(join(specs, 'old.json'), '{}');
  writeFileSync(join(agents, 'somora-crashed.md'), '');
  writeFileSync(join(agents, 'mine.md'), '');
  const longAgo = new Date(Date.now() - AGY_SWEEP_MAX_AGE_MS - 60_000);
  for (const f of [join(conv, `${oldId}.db`), join(specs, 'old.json'), join(agents, 'somora-crashed.md'), join(agents, 'mine.md')]) utimesSync(f, longAgo, longAgo);
  assert.deepEqual(sweepAgyHome(Date.now(), home), { conversations: 1, specs: 1, agentFiles: 1 });
  assert.equal(existsSync(join(conv, `${oldId}.db`)), false);
  assert.equal(existsSync(join(brain, oldId)), false);
  assert.equal(existsSync(join(conv, `${newId}.db`)), true);
  assert.equal(existsSync(join(agents, 'mine.md')), true, 'only somora\'s own agent files');
  assert.equal(sweepAgyHome(Date.now(), home), null, 'once a day');
});

test('a quota running out mid-turn ends the turn at once with Google\'s message, not after the idle window', async () => {
  setupFake([
    'QUOTA_HANG',
    ev({ event: 'init', conversation_id: CID, init: {} }),
    step(0, { state: 'DONE', step_type: 'user_input' }),
    step(1, { state: 'DONE', step_type: 'error_message' }),
  ].join('\n'));
  const t0 = Date.now();
  const events = await collect(agyCliEngine.runTurn(turnInput(memoryMetaStore(), { idleTimeoutMs: 60_000 } as never)));
  assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
  const err = events.find((e) => e.kind === 'error') as Extract<NormalizedEvent, { kind: 'error' }>;
  assert.match(err.message, /^agy: Individual quota reached\. .*Resets in 4h43m53s$/);
  assert.equal((err as { providerError?: boolean }).providerError, true, 'the fallback model may answer');
});

test('agyQuotaFromLog reads the reason, and nothing from an ordinary log', () => {
  assert.equal(agyQuotaFromLog('I1130 ok\n'), null);
  assert.equal(agyQuotaFromLog('E… transport error (ResourceExhausted, HTTP 429): Individual quota reached. Resets in 2h.: RESOURCE_EXHAUSTED (code 429): …'), 'Individual quota reached. Resets in 2h');
  assert.match(agyQuotaFromLog('RESOURCE_EXHAUSTED somewhere')!, /quota exhausted/);
});

