// `somora setup` — the guided first-run assistant.
//
// Walks a person from "somora is installed" to "my agent answers, on my
// phone too": model providers and logins, the first agent, memory and
// the dream phases, the team file, HTTPS through Tailscale, and a real
// test message at the end. Every step looks at what is already there
// first, so it is safe to run again at any time — alone
// (`somora setup access`) or as a whole.
//
// It only ever edits config.yaml / agent.yaml through
// src/setup/config-edit.ts: comments survive, the old file is kept as a
// backup, and a result the server would refuse is never written.

import { ensureKeyFile } from '../server/auth-key.ts';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';

import { deriveDreams, listAgents } from '../persona/loader.ts';
import { teamFilePath } from '../team/store.ts';
import { initialTeamFile, writeTeamFile } from '../team/write.ts';
import {
  BASE_CONFIG, commit, configuredAliases, deleteIn, getIn, openYaml, setIn, upsertProvider, type YamlFile,
} from '../setup/config-edit.ts';
import { AGY_PRESET, aliasFor, CLAUDE_PRESET, CODEX_PRESET, GROK_PRESET, pickPreferred, type ModelPreset } from '../setup/presets.ts';
import { somoraAgyTokenPath, userAgyTokenPath } from '../engine/agy-home.ts';
import { resolveAgyLaunch } from '../engine/agy-bin.ts';
import { grokAuthExpiry, somoraGrokHome, userGrokHome } from '../engine/grok-home.ts';
import {
  bold, capture, cyan, dim, explain, fail, heading, ok, onPath, Prompter, say, warn, type Choice,
} from '../setup/prompt.ts';
import { isOperatorError, tailscaleState } from '../setup/tailscale.ts';
import { tailscaleCertCommand, writePemPair } from '../setup/tailscale-bin.ts';
import { SOMORA_VERSION } from '../version.ts';
import { searxngSearch } from '../tools/web/search-providers.ts';
import { EXECUTABLE_CANDIDATES } from '../browser/executable.ts';
import { spawnSync } from 'node:child_process';
import { launchdPlistPath } from './launchd.ts';
import { bundledClaudeBinary, claudeBinaryForLogin } from './claude-bin.ts';
import { isUtf8Locale, renderBanner } from './banner.ts';

const HOME = homedir();
const SOMORA_HOME = process.env.SOMORA_HOME ?? join(HOME, '.somora');
const CONFIG_PATH = join(SOMORA_HOME, 'config.yaml');
const AGENTS_DIR = join(SOMORA_HOME, 'agents');
const UNIT_PATH = join(HOME, '.config', 'systemd', 'user', 'somora.service');
const BIN_PATH = process.env.SOMORA_BIN_PATH ?? '';

const STEPS = ['models', 'search', 'browser', 'agent', 'memory', 'team', 'access', 'start'] as const;
type Step = (typeof STEPS)[number];

const STEP_TITLES: Record<Step, string> = {
  models: 'Models — which AI your agents use',
  search: 'Web search',
  browser: 'Browser',
  agent: 'Your first agent',
  memory: 'Memory and dreaming',
  team: 'Team',
  access: 'Access from your other devices',
  start: 'Start and test',
};

interface Ctx {
  p: Prompter;
  /** Something changed that a running server only sees after a restart. */
  needsRestart: boolean;
  /** Name the person gave for themselves, reused across steps. */
  principal?: string;
}

function usage(): string {
  return `somora setup — the guided assistant (safe to run again at any time)

Usage:
  somora setup            all steps, in order
  somora setup <step>     one step only

Steps:
${STEPS.map((s) => `  ${s.padEnd(8)} ${STEP_TITLES[s]}`).join('\n')}
`;
}

// ─── shared helpers ───────────────────────────────────────────────────

function openConfig(): YamlFile {
  return openYaml(CONFIG_PATH, BASE_CONFIG);
}

/** Files this run already wrote — their state before the run is in the
 *  first backup; a second one per step would only be clutter. */
const written = new Set<string>();

/** Commit and report in one line. Returns true when the file changed. */
function save(file: YamlFile, kind: 'config' | 'plain', what: string): boolean {
  const r = commit(file, kind, new Date(), !written.has(file.path));
  if (!r.changed) return false;
  written.add(file.path);
  ok(`${what} ${dim(`→ ${tildify(file.path)}${r.backup ? ` (previous version kept as ${r.backup.split('/').pop()})` : ''}`)}`);
  return true;
}

function tildify(p: string): string {
  return p.startsWith(`${HOME}/`) ? `~/${p.slice(HOME.length + 1)}` : p;
}

function expandHome(p: string): string {
  return p === '~' ? HOME : p.startsWith('~/') ? join(HOME, p.slice(2)) : p;
}

function somoraSelf(args: string[]): { cmd: string; args: string[] } {
  return BIN_PATH ? { cmd: process.execPath, args: [BIN_PATH, ...args] } : { cmd: 'somora', args };
}

function agentYaml(name: string): YamlFile {
  return openYaml(join(AGENTS_DIR, name, 'agent.yaml'));
}

function serverPort(config: YamlFile): number {
  const port = getIn(config, ['server', 'port']);
  return typeof port === 'number' ? port : 18737;
}

function baseUrl(config: YamlFile): string {
  const tls = getIn(config, ['server', 'tls']) as { publicHost?: string } | undefined;
  const port = serverPort(config);
  return tls?.publicHost ? `https://${tls.publicHost}:${port}` : `http://127.0.0.1:${port}`;
}

/** Talk to the server on this machine. With HTTPS the connection goes
 *  to loopback but is verified against the public name — that works
 *  even where the Tailscale name does not resolve locally. */
function localRequest(config: YamlFile, path: string, opts: { body?: unknown; timeoutMs: number }): Promise<{ status: number; json: Record<string, unknown> }> {
  const tls = getIn(config, ['server', 'tls']) as { publicHost?: string } | undefined;
  const payload = opts.body === undefined ? null : JSON.stringify(opts.body);
  const options = {
    host: '127.0.0.1',
    port: serverPort(config),
    path,
    method: payload ? 'POST' : 'GET',
    headers: {
      ...(tls?.publicHost ? { Host: `${tls.publicHost}:${serverPort(config)}` } : {}),
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      // The server's login key; made here if the server never ran yet.
      Authorization: `Bearer ${ensureKeyFile().key}`,
    },
    ...(tls?.publicHost ? { servername: tls.publicHost } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = (tls?.publicHost ? httpsRequest : httpRequest)(options, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => { text += d; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
        } catch {
          reject(new Error(`unexpected answer (HTTP ${res.statusCode})`));
        }
      });
    });
    req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(payload ?? undefined);
  });
}

async function health(config: YamlFile): Promise<Record<string, unknown> | null> {
  try {
    const r = await localRequest(config, '/health', { timeoutMs: 4000 });
    return r.status === 200 ? r.json : null;
  } catch {
    return null;
  }
}

/** Whether somora runs as a background service here. Not when the
 *  installer was told --no-service (SOMORA_NO_SERVICE=1): the start step
 *  then says how to start it in a terminal instead of loading the
 *  LaunchAgent or unit that `somora init` wrote. */
export function serviceAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SOMORA_NO_SERVICE) return false;
  if (process.platform === 'darwin') return existsSync(launchdPlistPath());
  return existsSync(UNIT_PATH) && capture('systemctl', ['--user', 'show-environment']).code === 0;
}

const LOG_HINT = process.platform === 'darwin'
  ? `tail -n 50 ${join(SOMORA_HOME, 'logs', 'launchd.log')}`
  : 'journalctl --user -u somora -n 50';

// ─── step: models ─────────────────────────────────────────────────────

/** Put `dir` on the PATH of future shells: one marked line in the
 *  profile files that exist (plus ~/.profile, which login shells read).
 *  Returns the files it changed — none when the directory is already on
 *  PATH or already mentioned in every file. */
export function addToShellPath(dir: string, home: string = HOME, envPath: string = process.env.PATH ?? '', shell: string = process.env.SHELL ?? ''): string[] {
  if (envPath.split(':').includes(dir)) return [];
  const shown = dir.startsWith(`${home}/`) ? `$HOME/${dir.slice(home.length + 1)}` : dir;
  const line = `export PATH="${shown}:$PATH"  # added by somora setup`;
  const files = [join(home, '.profile')];
  for (const f of ['.bashrc', '.bash_profile', '.zprofile']) if (existsSync(join(home, f))) files.push(join(home, f));
  if (existsSync(join(home, '.zshrc')) || shell.endsWith('zsh')) files.push(join(home, '.zshrc'));
  const changed: string[] = [];
  for (const f of files) {
    const text = existsSync(f) ? readFileSync(f, 'utf8') : '';
    if (text.includes(shown) || text.includes(dir)) continue;
    appendFileSync(f, `${text === '' || text.endsWith('\n') ? '' : '\n'}\n${line}\n`);
    changed.push(f);
  }
  return changed;
}

// The person's own Claude Code when installed, else the one bundled
// with somora (see claude-bin.ts). Either can run the login.
function claudeBinary(): string | null {
  return claudeBinaryForLogin()?.path ?? null;
}

function claudeLoggedIn(): boolean {
  return existsSync(join(HOME, '.claude', '.credentials.json'))
    || existsSync(join(SOMORA_HOME, 'claude-home', '.credentials.json'));
}

// A Grok login that has not run out — Grok renews it while it is valid.
function grokLoggedIn(): boolean {
  const now = Date.now();
  return grokAuthExpiry(join(somoraGrokHome(), 'auth.json')) > now || grokAuthExpiry(join(userGrokHome(), 'auth.json')) > now;
}

// An agy login: the token file, here or in ~/.gemini. agy renews the
// short-lived access token from it, so its expiry says nothing.
function agyLoggedIn(): boolean {
  return existsSync(somoraAgyTokenPath()) || existsSync(userAgyTokenPath());
}

const AGY_INSTALL = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

function codexLoggedIn(): boolean {
  return existsSync(join(SOMORA_HOME, 'codex-home', 'auth.json'))
    || existsSync(join(process.env.CODEX_HOME ?? join(HOME, '.codex'), 'auth.json'));
}

async function pickModels(p: Prompter, title: string, models: ModelPreset[], have: string[]): Promise<ModelPreset[]> {
  const choices: Array<Choice<ModelPreset>> = models.map((m) => ({
    label: `${m.alias.padEnd(8)} ${dim(m.id)}`,
    value: m,
    hint: have.includes(m.id) ? 'already configured' : m.note,
  }));
  const all = models.map((_, i) => i);
  return await p.chooseMany(title, choices, all);
}

async function setupClaude(ctx: Ctx, config: YamlFile): Promise<void> {
  const { p } = ctx;
  let bin = claudeBinary();
  if (bin && bin === bundledClaudeBinary()) {
    ok('Claude Code comes bundled with somora — nothing to install');
  }
  if (!bin) {
    // Only when the bundled binary is missing (an incomplete install).
    explain('Claude runs through Anthropic\'s own program, Claude Code. The copy bundled with somora is missing.');
    if (await p.confirm('Install Claude Code now? (official installer from claude.ai, into ~/.local/bin)')) {
      p.handOver('sh', ['-c', 'curl -fsSL https://claude.ai/install.sh | bash']);
      bin = claudeBinary();
    }
    if (!bin) {
      warn('Claude Code is not installed — skipping Claude. Later: curl -fsSL https://claude.ai/install.sh | bash, then `somora setup models`.');
      return;
    }
    ok(`Claude Code installed at ${tildify(bin)}`);
    // Its installer only prints a hint when ~/.local/bin is not on PATH.
    // somora calls the binary by its full path, but the person will want
    // to type `claude` too.
    const added = addToShellPath(join(HOME, '.local', 'bin'));
    if (added.length) ok(`added ~/.local/bin to your PATH ${dim(`(${added.map(tildify).join(', ')} — active in a new terminal)`)}`);
  }
  if (claudeLoggedIn()) {
    ok('Claude login found');
  } else {
    explain(`Next, Claude Code asks you to log in with your Claude subscription:
      it shows a link — open it in any browser (your laptop or phone is fine),
      approve, and paste the code it gives you back here.`);
    if (await p.confirm('Log in now?')) {
      p.handOver(bin, ['auth', 'login']);
    }
    if (!claudeLoggedIn()) {
      warn('no login yet — the models are added anyway; log in later with:  somora claude login');
    } else {
      ok('logged in');
    }
  }
  // Hand the login to somora's own Claude folder right away, so the
  // first turn does not depend on the server's watcher having run.
  const self = somoraSelf(['auth', 'sync']);
  capture(self.cmd, self.args);

  const have = configuredAliases(config).filter((a) => a.engine === 'claude-cli').map((a) => a.id);
  const models = await pickModels(p, 'Which Claude models?', CLAUDE_PRESET.models, have);
  if (models.length) upsertProvider(config, { ...CLAUDE_PRESET, key: providerKeyFor(config, 'claude-cli', 'anthropic'), models: dedupeAliases(config, models) });
}

async function setupCodex(ctx: Ctx, config: YamlFile): Promise<void> {
  const { p } = ctx;
  if (codexLoggedIn()) {
    ok('ChatGPT login found');
  } else {
    explain(`ChatGPT models run through Codex, which comes bundled with somora.
      The login opens a browser on this machine. On a server without a screen,
      choose the device login: it shows a code you enter on another device.`);
    const how = await p.choose('Log in with your ChatGPT subscription:', [
      { label: 'Browser on this machine', value: 'browser' },
      { label: 'Device login (no browser here)', value: 'device' },
      { label: 'Not now', value: 'skip' },
    ], onPath('xdg-open') || process.platform === 'darwin' ? 0 : 1);
    if (how !== 'skip') {
      const self = somoraSelf(['codex', 'login', ...(how === 'device' ? ['--device-auth'] : [])]);
      p.handOver(self.cmd, self.args);
    }
    if (codexLoggedIn()) ok('logged in');
    else warn('no login yet — the models are added anyway; log in later with:  somora codex login');
  }
  const have = configuredAliases(config).filter((a) => a.engine === 'codex-cli').map((a) => a.id);
  const models = await pickModels(p, 'Which ChatGPT models?', CODEX_PRESET.models, have);
  if (models.length) upsertProvider(config, { ...CODEX_PRESET, key: providerKeyFor(config, 'codex-cli', 'openai'), models: dedupeAliases(config, models) });
}

async function setupGrok(ctx: Ctx, config: YamlFile): Promise<void> {
  const { p } = ctx;
  if (grokLoggedIn()) {
    ok('Grok login found');
  } else {
    explain(`Grok models run through the Grok CLI, which comes bundled with somora.
      The login opens a browser on this machine. On a server without a screen,
      choose the device login: it shows a code you enter on another device.`);
    const how = await p.choose('Log in with your Grok subscription:', [
      { label: 'Browser on this machine', value: 'browser' },
      { label: 'Device login (no browser here)', value: 'device' },
      { label: 'Not now', value: 'skip' },
    ], onPath('xdg-open') || process.platform === 'darwin' ? 0 : 1);
    if (how !== 'skip') {
      const self = somoraSelf(['grok', 'login', ...(how === 'device' ? ['--device-auth'] : [])]);
      p.handOver(self.cmd, self.args);
    }
    if (grokLoggedIn()) ok('logged in');
    else warn('no login yet — the models are added anyway; log in later with:  somora grok login');
  }
  const have = configuredAliases(config).filter((a) => a.engine === 'grok-cli').map((a) => a.id);
  const models = await pickModels(p, 'Which Grok models?', GROK_PRESET.models, have);
  if (models.length) upsertProvider(config, { ...GROK_PRESET, key: providerKeyFor(config, 'grok-cli', 'xai'), models: dedupeAliases(config, models) });
}

async function setupAntigravity(ctx: Ctx, config: YamlFile): Promise<void> {
  const { p } = ctx;
  let launch = await resolveAgyLaunch();
  if (launch.version) {
    ok(`Antigravity CLI found: ${tildify(launch.bin)} (${launch.version})`);
  } else {
    explain(`Gemini models run through Google's Antigravity CLI (agy). somora does not bundle it;
      Google's installer puts it in ~/.local/bin.`);
    if (process.platform !== 'win32' && (await p.confirm('Install the Antigravity CLI now? (official installer from antigravity.google)'))) {
      p.handOver('sh', ['-c', AGY_INSTALL]);
      launch = await resolveAgyLaunch();
    }
    if (!launch.version) {
      warn(`the Antigravity CLI is not installed — skipping Gemini. Later: ${AGY_INSTALL}, then \`somora setup models\`.`);
      return;
    }
    ok(`Antigravity CLI installed at ${tildify(launch.bin)}`);
  }
  if (agyLoggedIn()) {
    ok('Antigravity login found');
  } else {
    explain(`The login prints a link: open it in any browser, sign in with the Google account
      that has your Google AI subscription, and paste the code it shows back here.
      A Workspace account gets only a small starter quota unless it runs on a Google Cloud project.`);
    if (await p.confirm('Log in now?')) {
      const self = somoraSelf(['agy', 'login']);
      p.handOver(self.cmd, self.args);
    }
    if (agyLoggedIn()) ok('logged in');
    else warn('no login yet — the models are added anyway; log in later with:  somora agy login');
  }
  const have = configuredAliases(config).filter((a) => a.engine === 'agy-cli').map((a) => a.id);
  const models = await pickModels(p, 'Which Gemini models?', AGY_PRESET.models, have);
  if (models.length) upsertProvider(config, { ...AGY_PRESET, key: providerKeyFor(config, 'agy-cli', 'google'), models: dedupeAliases(config, models) });
}

/** Reuse the provider that already runs this engine, else `preferred`
 *  (or `preferred-2` when that key is taken by something else). */
function providerKeyFor(config: YamlFile, engine: string, preferred: string): string {
  const providers = (getIn(config, ['providers']) ?? {}) as Record<string, { engine?: string }>;
  const same = Object.entries(providers).find(([, v]) => v?.engine === engine);
  if (same) return same[0];
  if (!(preferred in providers)) return preferred;
  for (let i = 2; ; i++) if (!(`${preferred}-${i}` in providers)) return `${preferred}-${i}`;
}

/** A preset alias may already be used by one of the person's own
 *  models — aliases must be unique, so the newcomer gets a suffix. */
function dedupeAliases(config: YamlFile, models: ModelPreset[]): ModelPreset[] {
  const existing = configuredAliases(config);
  const taken = existing.map((a) => a.alias);
  return models.map((m) => {
    if (existing.some((a) => a.id === m.id) || !taken.includes(m.alias)) { taken.push(m.alias); return m; }
    const alias = aliasFor(m.alias, taken);
    taken.push(alias);
    return { ...m, alias };
  });
}

interface RemoteModel { id: string; context_length?: number }

async function listRemoteModels(url: string, apiKey: string): Promise<RemoteModel[] | string> {
  try {
    const r = await fetch(`${url.replace(/\/+$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return `the server answered ${r.status} ${r.statusText}`;
    const j = (await r.json()) as { data?: RemoteModel[] };
    return (j.data ?? []).filter((m) => typeof m?.id === 'string');
  } catch (err) {
    return (err as Error).message;
  }
}

async function setupOwnServer(ctx: Ctx, config: YamlFile): Promise<void> {
  const { p } = ctx;
  explain(`Any server that speaks the OpenAI chat protocol works: Ollama, LM Studio, vLLM,
    oMLX — or a hosted one such as OpenRouter (https://openrouter.ai/api/v1).`);
  const url = await p.askValid('Address of the server (ends in /v1)', 'http://localhost:11434/v1', (v) => (/^https?:\/\/\S+$/.test(v) ? null : 'an address starting with http:// or https://'));
  const apiKey = await p.ask('API key (leave empty if the server needs none)', '');
  let remote = await listRemoteModels(url, apiKey);
  while (typeof remote === 'string') {
    warn(`could not list the models there: ${remote}`);
    if (!(await p.confirm('Try again? (No = type the model name yourself)', p.interactive))) { remote = []; break; }
    remote = await listRemoteModels(url, apiKey);
  }
  let picked: RemoteModel[];
  if (remote.length > 0 && remote.length <= 40) {
    ok(`the server offers ${remote.length} model(s)`);
    picked = await p.chooseMany('Which ones should somora use?', remote.map((m) => ({ label: m.id, value: m })), remote.length === 1 ? [0] : []);
  } else {
    if (remote.length > 40) explain(`The server offers ${remote.length} models — type the names of the ones you want.`);
    const ids = (await p.ask('Model name(s), separated by commas', '')).split(',').map((s) => s.trim()).filter(Boolean);
    const known = remote as RemoteModel[];
    picked = ids.map((id) => known.find((m) => m.id === id) ?? { id });
  }
  if (picked.length === 0) { warn('no model chosen — nothing added'); return; }

  const taken = configuredAliases(config).map((a) => a.alias);
  const models: ModelPreset[] = [];
  for (const m of picked) {
    say(`  ${bold(m.id)}`);
    const alias = await p.askValid('  Short name to call it by', aliasFor(m.id, taken), (v) => (!/^[a-z0-9][a-z0-9._-]*$/i.test(v) ? 'letters, digits, dot, dash' : taken.includes(v) ? 'that name is taken' : null));
    taken.push(alias);
    if (!m.context_length) {
      explain(`How much text the model can hold at once, in tokens — as the SERVER is
        configured (Ollama: num_ctx, vLLM: --max-model-len), not what the model card
        says. Too high and long chats fail; when unsure, keep the careful default.`);
    }
    const ctxWindow = Number(await p.askValid('  Context window (tokens)', String(m.context_length ?? 32768), (v) => (Number.isInteger(Number(v)) && Number(v) >= 2048 ? null : 'a whole number, at least 2048')));
    const caps = ['text'];
    if (await p.confirm('  Can it read images?', false)) caps.push('image');
    if (await p.confirm('  Does it have a thinking / reasoning mode?', false)) caps.push('reasoning');
    models.push({ id: m.id, alias, contextWindow: ctxWindow, capabilities: caps, note: '' });
  }
  const providers = (getIn(config, ['providers']) ?? {}) as Record<string, { baseUrl?: string }>;
  const sameServer = Object.entries(providers).find(([, v]) => v?.baseUrl === url)?.[0];
  let key = sameServer;
  if (!key) {
    const guess = /openrouter/.test(url) ? 'openrouter' : /11434/.test(url) ? 'ollama' : 'local';
    key = await p.askValid('Name for this server in the config', guess in providers ? `${guess}-2` : guess, (v) => (!/^[a-z0-9][a-z0-9_-]*$/i.test(v) ? 'letters, digits, dash' : v in providers ? 'that name is taken' : null));
  }
  // Local servers usually ignore the key, but the client library wants one.
  upsertProvider(config, { key, engine: 'openai-compatible', baseUrl: url, apiKey: apiKey || 'none', models });
}

async function stepModels(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = openConfig();
  const before = configuredAliases(config);
  if (before.length) {
    ok(`configured: ${before.map((a) => a.alias).join(', ')}`);
    if (!(await p.confirm('Connect another provider or add models?', false))) return;
  } else {
    explain(`somora brings no AI of its own — it uses the subscriptions or servers you have.
      Connect at least one; more than one gives your agents a backup when one is down.`);
  }
  const engines = new Set(before.map((a) => a.engine));
  const choices: Array<Choice<'claude' | 'codex' | 'grok' | 'agy' | 'own'>> = [
    { label: 'Claude subscription (Pro / Max)', value: 'claude', hint: claudeLoggedIn() ? 'login found on this machine' : 'log in with your subscription' },
    { label: 'ChatGPT subscription (Plus / Pro / Business)', value: 'codex', hint: codexLoggedIn() ? 'login found on this machine' : 'Codex is bundled' },
    { label: 'Grok subscription (SuperGrok / Premium)', value: 'grok', hint: grokLoggedIn() ? 'login found on this machine' : 'Grok CLI is bundled' },
    { label: 'Google AI subscription (Gemini, Pro / Ultra)', value: 'agy', hint: agyLoggedIn() ? 'login found on this machine' : 'through the Antigravity CLI' },
    { label: 'My own model server or an API key', value: 'own', hint: 'Ollama, LM Studio, vLLM, OpenRouter, …' },
  ];
  const def: number[] = [];
  if (!engines.has('claude-cli') && claudeLoggedIn()) def.push(0);
  if (!engines.has('codex-cli') && codexLoggedIn()) def.push(1);
  if (!engines.has('grok-cli') && grokLoggedIn()) def.push(2);
  if (!engines.has('agy-cli') && agyLoggedIn()) def.push(3);
  if (def.length === 0 && before.length === 0) def.push(0);
  const wanted = await p.chooseMany('What do you want to connect?', choices, def);
  for (const w of wanted) {
    say();
    say(`  ${bold(choices.find((c) => c.value === w)!.label)}`);
    if (w === 'claude') await setupClaude(ctx, config);
    else if (w === 'codex') await setupCodex(ctx, config);
    else if (w === 'grok') await setupGrok(ctx, config);
    else if (w === 'agy') await setupAntigravity(ctx, config);
    else {
      do { await setupOwnServer(ctx, config); } while (await p.confirm('Add another server?', false));
    }
  }
  if (configuredAliases(config).length === 0) {
    warn('no model configured — somora cannot answer without one. Run `somora setup models` when you have a login or a server.');
    return;
  }
  if (save(config, 'config', 'models saved')) ctx.needsRestart = true;
}

// ─── step: search ─────────────────────────────────────────────────────

/** One request to Brave with the key: is it accepted? */
async function braveKeyWorks(key: string): Promise<true | string> {
  try {
    const r = await fetch('https://api.search.brave.com/res/v1/web/search?q=somora&count=1', {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) return true;
    if (r.status === 401 || r.status === 403 || r.status === 422) return `Brave rejected the key (HTTP ${r.status}) — copy it again from the dashboard`;
    if (r.status === 429) return 'Brave answered "rate limited" (429) — the key works, but the monthly quota is used up';
    return `Brave answered HTTP ${r.status}`;
  } catch (err) {
    return `could not reach Brave: ${(err as Error).message}`;
  }
}

/** One search on the SearXNG instance: does it answer with JSON? */
async function searxngWorks(baseUrl: string): Promise<true | string> {
  try {
    const answer = await searxngSearch({ query: 'somora', count: 1 }, baseUrl, 15_000);
    return answer.results.length > 0 ? true : 'the instance answered, but found nothing for a test search';
  } catch (err) {
    return (err as Error).message;
  }
}

/** The Brave half of the search step. True when the config changed. */
async function stepSearchBrave(ctx: Ctx, config: YamlFile): Promise<boolean> {
  const { p } = ctx;
  const current = getIn(config, ['web', 'brave', 'apiKey']);
  if (typeof current === 'string' && current) {
    ok('web search through Brave is on (Brave Search API key present)');
    if (!(await p.confirm('Replace the key?', false))) return false;
  } else {
    explain(`Agents can search the web through the Brave Search API: they get the
      \`web_search\` tool, and \`web_fetch\` reads the pages it finds. The free plan
      allows 2,000 searches a month. Without a key the agents can still read a page
      you give them, but not search.
        1. create an account at  https://api-dashboard.search.brave.com
        2. choose the free "Data for Search" plan and create an API key
        3. paste the key here (it is stored in config.yaml, which only you can read)`);
    if (!(await p.confirm('Do you have a Brave Search API key?', false))) {
      warn('Brave skipped — add it later with `somora setup search`');
      return false;
    }
  }
  const key = await p.askValid('API key', undefined, (v) => (v.length < 10 ? 'that is too short for a key' : /\s/.test(v) ? 'a key has no spaces' : null));
  say(`  ${dim('checking the key with one search…')}`);
  const result = await braveKeyWorks(key);
  if (result !== true) {
    warn(result);
    if (!(await p.confirm('Store it anyway?', false))) return false;
  } else {
    ok('Brave accepted the key');
  }
  setIn(config, ['web', 'brave', 'apiKey'], key);
  return true;
}

/** The SearXNG half of the search step. True when the config changed. */
async function stepSearchSearxng(ctx: Ctx, config: YamlFile): Promise<boolean> {
  const { p } = ctx;
  const current = getIn(config, ['web', 'searxng', 'baseUrl']);
  if (typeof current === 'string' && current) {
    ok(`web search through SearXNG is on (${current})`);
    if (!(await p.confirm('Change the address?', false))) return false;
  } else {
    explain(`If you run your own SearXNG search engine, agents can search through it
      as well, or instead of Brave. It must answer in JSON: \`json\` under
      search.formats in its settings.yml. With both set up, Brave is asked first
      and SearXNG steps in when Brave fails; \`web.search.order\` in config.yaml
      turns that around.`);
    if (!(await p.confirm('Do you run a SearXNG instance?', false))) return false;
  }
  const url = await p.askValid('SearXNG address (for example http://192.0.2.20:8888)', undefined, (v) => (/^https?:\/\/\S+$/i.test(v) ? null : 'an address starting with http:// or https://'));
  say(`  ${dim('checking the instance with one search…')}`);
  const result = await searxngWorks(url);
  if (result !== true) {
    warn(result);
    if (!(await p.confirm('Store it anyway?', false))) return false;
  } else {
    ok('SearXNG answered');
  }
  setIn(config, ['web', 'searxng', 'baseUrl'], url.replace(/\/+$/, ''));
  return true;
}

async function stepSearch(ctx: Ctx): Promise<void> {
  const config = openConfig();
  const brave = await stepSearchBrave(ctx, config);
  const searxng = await stepSearchSearxng(ctx, config);
  if (!brave && !searxng) return;
  if (save(config, 'config', 'web search saved')) ctx.needsRestart = true;
}

// ─── step: browser ────────────────────────────────────────────────────

/** How to install Chromium here, as a command the user is asked to run;
 *  null where there is no simple one (docs/browser.md "Set it up"). */
export function chromiumInstallCommand(platform: NodeJS.Platform, osRelease: string, has: (cmd: string) => boolean): string[] | null {
  if (platform === 'darwin') return has('brew') ? ['brew', 'install', '--cask', 'google-chrome'] : null;
  if (platform !== 'linux') return null;
  const id = /^ID=("?)([^"\n]+)\1/m.exec(osRelease)?.[2] ?? '';
  // Ubuntu ships Chromium only as a snap, and a snap may not open
  // folders starting with a dot such as ~/.somora, where the profile
  // lives: Google Chrome instead (docs/browser.md). The start check
  // below would show a snap that does work.
  if (id === 'ubuntu') return null;
  if (has('apt-get')) return ['sudo', 'apt-get', 'install', '-y', 'chromium'];
  if (has('dnf')) return ['sudo', 'dnf', 'install', '-y', 'chromium'];
  if (has('pacman')) return ['sudo', 'pacman', '-S', '--needed', '--noconfirm', 'chromium'];
  if (has('zypper')) return ['sudo', 'zypper', '--non-interactive', 'install', 'chromium'];
  return null;
}

/** How to install Xvfb, the virtual screen a browser with a window needs
 *  on a machine without one (docs/browser.md "Headed mode"). */
export function xvfbInstallCommand(platform: NodeJS.Platform, has: (cmd: string) => boolean): string[] | null {
  if (platform !== 'linux') return null;
  if (has('apt-get')) return ['sudo', 'apt-get', 'install', '-y', 'xvfb'];
  if (has('dnf')) return ['sudo', 'dnf', 'install', '-y', 'xorg-x11-server-Xvfb'];
  if (has('pacman')) return ['sudo', 'pacman', '-S', '--needed', '--noconfirm', 'xorg-server-xvfb'];
  if (has('zypper')) return ['sudo', 'zypper', '--non-interactive', 'install', 'xorg-x11-server-Xvfb'];
  return null;
}

/** Start the browser once, unseen, with a profile folder under somora's
 *  own folder like the real one, and read a page back. */
async function browserWorks(exe: string, extraArgs: string[], headed?: { xvfb?: string }): Promise<true | string> {
  const dir = mkdtempSync(join(SOMORA_HOME, 'browser-check-'));
  let screen: { display: string; stop(): Promise<void> } | undefined;
  try {
    const { chromium } = await import('playwright-core');
    if (headed?.xvfb) {
      const { startVirtualDisplay } = await import('../browser/display.ts');
      screen = await startVirtualDisplay(headed.xvfb, { width: 1280, height: 800 });
    }
    const ctx = await chromium.launchPersistentContext(dir, {
      executablePath: exe,
      headless: !headed,
      timeout: 30_000,
      // The service's own flags (browser/service.ts launch), so the check
      // starts it the way the agents will.
      args: ['--no-first-run', '--disable-background-networking', '--disable-sync', ...(headed ? ['--disable-blink-features=AutomationControlled'] : []), ...extraArgs],
      ...(headed ? { ignoreDefaultArgs: ['--enable-automation'] } : {}),
      ...(screen ? { env: { ...process.env, DISPLAY: screen.display } } : {}),
    });
    try {
      const page = await ctx.newPage();
      await page.setContent('<title>somora-check</title><p>ok</p>');
      return (await page.title()) === 'somora-check' ? true : 'the browser started but did not show the test page';
    } finally {
      await ctx.close();
    }
  } catch (err) {
    return (err as Error).message.split('\n')[0]!.slice(0, 300);
  } finally {
    await screen?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

async function stepBrowser(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = openConfig();
  const on = getIn(config, ['browser', 'enabled']) === true;
  if (on) {
    ok('the browser is on');
    if (!(await p.confirm('Check that it starts?', false))) return;
  } else {
    explain(`Agents can use a browser of their own: open pages, click, fill in forms, read
      what a page shows — also pages that need JavaScript. You watch it in the web
      client and can take over. It needs Chromium or Chrome on this machine.`);
    if (!(await p.confirm('Let agents use a browser?', false))) return;
  }
  // A path set in config.yaml that is gone would hide every other
  // browser here (Codex review): say so and drop it, with permission.
  const configured = getIn(config, ['browser', 'executablePath']) as string | undefined;
  if (configured && !existsSync(configured)) {
    warn(`browser.executablePath points to ${configured}, which does not exist`);
    if (!(await p.confirm('Remove that setting and look for a browser here?', true))) return;
    deleteIn(config, ['browser', 'executablePath']);
  }
  const pinned = getIn(config, ['browser', 'executablePath']) as string | undefined;
  const found = (): string[] => (pinned ? [pinned] : EXECUTABLE_CANDIDATES.filter((c) => existsSync(c)));
  if (found().length === 0) {
    let osRelease = '';
    try { osRelease = readFileSync('/etc/os-release', 'utf8'); } catch { /* not Linux */ }
    const cmd = chromiumInstallCommand(process.platform, osRelease, onPath);
    if (!cmd) {
      warn('no Chromium or Chrome found, and no simple way to install it here');
      explain(`Install Google Chrome or Chromium yourself (on Ubuntu: Google Chrome from
        google.com/chrome — the Chromium snap may not open somora's folder), then run
        \`somora setup browser\` again.`);
      return;
    }
    if (!(await p.confirm(`No Chromium or Chrome found. Install it now with: ${cmd.join(' ')} ?`, true))) return;
    const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: 'inherit' });
    if (r.status !== 0 || found().length === 0) {
      warn(`the install did not work${r.status !== null ? ` (exit ${r.status})` : ''} — install it yourself, then run \`somora setup browser\` again`);
      return;
    }
  }
  // Every browser found, in the service's order, until one starts: on
  // Ubuntu the Chromium snap wrapper comes before Google Chrome and may
  // fail where Chrome works. One that is not the service's first pick is
  // written to browser.executablePath, so the service uses it too.
  const extraArgs = ((getIn(config, ['browser', 'extraArgs']) as unknown[] | undefined) ?? []).filter((x): x is string => typeof x === 'string');
  let exe: string | null = null;
  for (const candidate of found()) {
    say(`  ${dim(`starting ${candidate} once to check it…`)}`);
    const result = await browserWorks(candidate, extraArgs);
    if (result === true) {
      exe = candidate;
      break;
    }
    warn(`${candidate} does not start: ${result}`);
  }
  if (!exe) {
    explain(`On a server this is usually a missing system library; the message above names
      it. Fix that and run \`somora setup browser\` again. The browser stays off.`);
    if (pinned === undefined && configured && save(config, 'config', 'stale browser path removed')) ctx.needsRestart = true;
    return;
  }
  if (!pinned && exe !== found()[0]) setIn(config, ['browser', 'executablePath'], exe);
  ok('the browser works');
  // With a window or without (docs/browser.md "Headed mode"). Without, it
  // tells every site it is HeadlessChrome and bot filters turn it away;
  // with a window it looks like a browser a person opened. On a machine
  // without a screen the window goes to Xvfb, offered here when missing.
  const { planHeaded } = await import('../browser/display.ts');
  const serverLike = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const headedNow = getIn(config, ['browser', 'headed']) === true;
  explain(serverLike
    ? `Without a window the browser tells every site it is a robot ("HeadlessChrome"),
      and sites with bot filters turn it away. With a window it looks like a normal
      browser. Here there is no screen, so the window goes to a virtual one (Xvfb).`
    : `Without a window the browser tells every site it is a robot ("HeadlessChrome"),
      and sites with bot filters turn it away. With a window it looks like a normal
      browser — the window opens on this screen while an agent browses.`);
  let headed = await p.confirm('Run it with a window?', headedNow || serverLike);
  if (headed) {
    let plan = planHeaded(true);
    if (plan.mode === 'unavailable') {
      const cmd = xvfbInstallCommand(process.platform, onPath);
      if (cmd && (await p.confirm(`Xvfb (the virtual screen) is missing. Install it now with: ${cmd.join(' ')} ?`, true))) {
        spawnSync(cmd[0]!, cmd.slice(1), { stdio: 'inherit' });
        plan = planHeaded(true);
      }
    }
    if (plan.mode === 'unavailable') {
      warn('no screen and no Xvfb — the browser runs without a window');
      explain(`Install Xvfb (usually the package xvfb) and run \`somora setup browser\` again
        for the window.`);
      headed = false;
    } else {
      say(`  ${dim(plan.mode === 'xvfb' ? 'starting it once with a window on Xvfb…' : 'starting it once with a window…')}`);
      const withWindow = await browserWorks(exe, extraArgs, plan.mode === 'xvfb' ? { xvfb: plan.xvfb } : {});
      if (withWindow !== true) {
        warn(`with a window it does not start: ${withWindow} — it runs without one`);
        headed = false;
      } else {
        ok('it works with a window');
      }
    }
  }
  if (headed !== headedNow) setIn(config, ['browser', 'headed'], headed);

  if (!on) setIn(config, ['browser', 'enabled'], true);
  if (save(config, 'config', on ? 'browser settings saved' : 'browser switched on')) ctx.needsRestart = true;
  if (on) return;
  explain(`Pages in your own network (router, NAS, local services) stay closed to it until
    you list them under browser.allowPrivate in config.yaml.`);
}

// ─── step: agent ──────────────────────────────────────────────────────

function personaFiles(name: string, userName: string, language: string): Record<string, string> {
  return {
    'AGENTS.md': `---
name: ${name}
description: Personal assistant
icon: 🤖
---

- Answer in ${language} unless asked otherwise. Be concise and clear.
- Say honestly when you don't know something — never invent facts.
- Use your tools when they help; say what you did, not what you would do.
- If the user asks about your tools, list only what you actually have.
`,
    'SOUL.md': `# Who I am

I am ${name}, a personal assistant. This file describes my character —
edit it (or ask me to) once you know how you want me to be.

For now: I speak plainly, stick to facts and keep things short.
`,
    'USER.md': `# About the user

- Name: ${userName}
- Preferred language: ${language}

(Add what the agent should know about you: role, projects, preferences, timezone, …)
`,
  };
}

async function chooseModel(p: Prompter, question: string, aliases: string[], def: string | undefined, allowNone = false): Promise<string | null> {
  const choices: Array<Choice<string | null>> = aliases.map((a) => ({ label: a, value: a }));
  if (allowNone) choices.push({ label: 'none', value: null });
  const i = def ? aliases.indexOf(def) : -1;
  return await p.choose(question, choices, i >= 0 ? i : allowNone ? choices.length - 1 : 0);
}

/** A backup on a different provider than the primary, when there is one. */
function suggestFallback(config: YamlFile, primary: string): string | undefined {
  const all = configuredAliases(config);
  const mine = all.find((a) => a.alias === primary);
  const other = all.filter((a) => a.provider !== mine?.provider).map((a) => a.alias);
  return pickPreferred('chat', other);
}

async function createAgent(ctx: Ctx, config: YamlFile, existing: string[]): Promise<string | null> {
  const { p } = ctx;
  const aliases = configuredAliases(config).map((a) => a.alias);
  if (aliases.length === 0) { warn('no model configured yet — run `somora setup models` first'); return null; }
  const name = await p.askValid('Name of the agent (lowercase, e.g. your assistant\'s first name)', existing.length ? undefined : 'assistant', (v) =>
    !/^[a-z][a-z0-9-]{0,30}$/.test(v) ? 'lowercase letters, digits and dashes, starting with a letter' : existing.includes(v) ? 'an agent with that name exists' : null);
  ctx.principal ??= await p.ask('What should it call you?', userInfo().username);
  const language = await p.ask('Which language should it answer in?', (process.env.LANG ?? '').startsWith('de') ? 'German' : 'English');
  const model = (await chooseModel(p, 'Which model should it think with?', aliases, pickPreferred('chat', aliases)))!;
  let fallback: string | null = null;
  if (aliases.length > 1) {
    explain('A backup model takes over when the first one is unreachable — best on a different provider.');
    fallback = await chooseModel(p, 'Backup model:', aliases.filter((a) => a !== model), suggestFallback(config, model), true);
  }
  const dir = join(AGENTS_DIR, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(personaFiles(name, ctx.principal, language))) {
    writeFileSync(join(dir, file), text, 'utf8');
  }
  writeFileSync(join(dir, 'agent.yaml'), `# Operator config for this agent. Every option (thinking, sampling, tools,
# voice, rem, …) is described in docs/agents.md.
model: ${model}
${fallback ? `fallback: [${fallback}]\n` : ''}`, 'utf8');
  written.add(join(dir, 'agent.yaml'));
  ok(`agent ${bold(name)} created ${dim(`→ ${tildify(dir)}`)}`);
  ctx.needsRestart = true;
  return name;
}

async function stepAgent(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = openConfig();
  const agents = await listAgents();
  const aliases = configuredAliases(config).map((a) => a.alias);
  if (agents.length === 0) {
    explain(`An agent is one assistant with its own name, character and memory.
      You start with one; more can follow (here, or in the web client).`);
    if (!(await createAgent(ctx, config, []))) return;
  } else {
    await checkAgentModels(ctx, agents, aliases);
  }
  while (await p.confirm('Add another agent?', false)) {
    const names = (await listAgents()).map((a) => a.name);
    if (!(await createAgent(ctx, config, names))) break;
  }
  // A builder comes in addition to the assistant, never instead of it
  // (2026-11-22): offered once there is a chat agent and no builder yet.
  const all = await listAgents();
  if (all.some((a) => a.kind !== 'builder') && !all.some((a) => a.kind === 'builder')) {
    explain(`Besides your assistant, somora can run a builder: a coding agent that plans,
      changes and tests software in a folder you point it at. You follow its task list
      and acceptance list in the web client. It is an agent of its own.`);
    if (await p.confirm('Also add a builder (coding agent)?', false)) {
      await createBuilder(ctx, config, all.map((a) => a.name));
    }
  }
}

/** A builder (docs/builder.md): AGENTS.md with its role, agent.yaml with
 *  kind, model, working folder and steering. No SOUL.md or USER.md: a
 *  builder does not read them. */
async function createBuilder(ctx: Ctx, config: YamlFile, existing: string[]): Promise<string | null> {
  const { p } = ctx;
  const aliases = configuredAliases(config).map((a) => a.alias);
  if (aliases.length === 0) { warn('no model configured yet — run `somora setup models` first'); return null; }
  // A folder of that name may exist without being an agent yet (no
  // readable AGENTS.md): it is never written over.
  const taken = (v: string): boolean => existing.includes(v) || existsSync(join(AGENTS_DIR, v));
  const name = await p.askValid('Name of the builder', taken('builder') ? undefined : 'builder', (v) =>
    !/^[a-z][a-z0-9-]{0,30}$/.test(v) ? 'lowercase letters, digits and dashes, starting with a letter' : taken(v) ? 'an agent or a folder with that name exists' : null);
  explain('Coding works best on a strong model; a local one works too.');
  const model = (await chooseModel(p, 'Which model should it build with?', aliases, pickPreferred('chat', aliases)))!;
  let fallback: string | null = null;
  if (aliases.length > 1) {
    fallback = await chooseModel(p, 'Backup model:', aliases.filter((a) => a !== model), suggestFallback(config, model), true);
  }
  const workspace = await p.askValid('Folder it works in when no project is pinned', '~/somoraworkspace', (v) => (v.trim().length === 0 ? 'a folder, for example ~/code' : null));
  const dir = join(AGENTS_DIR, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'AGENTS.md'), `---
name: ${name}
description: Builds and changes software in the repository it is pointed at.
role: builder
icon: 🔨
---
Rules for this builder that hold in every repository go here. Keep
them short.
`, 'utf8');
  writeFileSync(join(dir, 'agent.yaml'), `# A builder: a coding agent (docs/builder.md). Every option is described
# in docs/agents.md and docs/builder.md.
kind: builder
model: ${model}
${fallback ? `fallback: [${fallback}]\n` : ''}workspace:
  path: ${JSON.stringify(workspace.trim())}
# A message typed while it works goes into the running turn.
steering: true
`, 'utf8');
  written.add(join(dir, 'agent.yaml'));
  ok(`builder ${bold(name)} created ${dim(`→ ${tildify(dir)}`)}`);
  ctx.needsRestart = true;
  explain(`Language servers let the builder see type errors right after each write
      (TypeScript and Python, installed with npm, about a minute).`);
  if (await p.confirm('Install them now?', true)) {
    const { runLspCli } = await import('./lsp.ts');
    const code = await runLspCli(['install']).catch(() => 1);
    if (code !== 0) warn('not all of them installed — try again later with: somora lsp install');
  } else {
    say(`  ${dim('Later: somora lsp install')}`);
  }
  return name;
}

async function checkAgentModels(ctx: Ctx, agents: Array<{ name: string }>, aliases: string[]): Promise<void> {
  const { p } = ctx;
  // Agents whose model is gone would fail on the first message.
  for (const a of agents) {
    const file = agentYaml(a.name);
    const model = getIn(file, ['model']) as string | undefined;
    const known = model === undefined || aliases.includes(model) || model.includes('/');
    if (known) { ok(`${a.name}${model ? dim(` — ${model}`) : ''}`); continue; }
    warn(`${a.name} is set to model '${model}', which is not configured`);
    if (aliases.length && await p.confirm(`Pick a model for ${a.name}?`)) {
      setIn(file, ['model'], (await chooseModel(p, 'Model:', aliases, pickPreferred('chat', aliases)))!);
      if (save(file, 'plain', `${a.name} updated`)) ctx.needsRestart = true;
    }
  }
}

// ─── step: memory ─────────────────────────────────────────────────────

async function stepMemory(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = openConfig();
  const aliases = configuredAliases(config).map((a) => a.alias);
  const agents = (await listAgents()).filter((a) => a.kind !== 'builder');
  if (aliases.length === 0 || agents.length === 0) { warn('needs a model and an agent first — run `somora setup` from the start'); return; }

  explain(`Your agents remember across conversations. Three background jobs do that —
    somora calls them dreaming:
      REM    after a chat goes quiet, an agent notes what was worth keeping
      Deep   twice a day, those notes are filed into a shared wiki
      Lucid  once a week, the wiki is checked for contradictions and duplicates;
             what it finds is shown to you, nothing is changed without a yes`);

  // REM — one model for every agent that dreams (config.yaml rem.model);
  // an agent's own rem.model still wins. Which agents dream is the
  // `dreams` switch in each agent.yaml (new agents dream).
  const dreamState = agents.map((a) => ({ name: a.name, file: agentYaml(a.name) })).map((a) => ({
    ...a,
    on: deriveDreams({
      dreams: getIn(a.file, ['dreams']) as boolean | undefined,
      kind: getIn(a.file, ['kind']) as 'chat' | 'builder' | undefined,
      rem: { enabled: getIn(a.file, ['rem', 'enabled']) as boolean | undefined },
      tools: { deny: getIn(a.file, ['tools', 'deny']) as string[] | undefined },
    }).dreams,
  }));
  const asleep = dreamState.filter((a) => !a.on);
  if (asleep.length > 0 && await p.confirm(`${asleep.map((a) => a.name).join(', ')} ${asleep.length === 1 ? 'does' : 'do'} not dream. Turn dreaming on?`)) {
    for (const a of asleep) {
      setIn(a.file, ['dreams'], true);
      deleteIn(a.file, ['rem', 'enabled']);
      deleteIn(a.file, ['rem', 'participate_in_wiki']);
      if (save(a.file, 'plain', `${a.name} dreams`)) ctx.needsRestart = true;
      a.on = true;
    }
  }
  const dreamers = dreamState.filter((a) => a.on);
  const centralRem = getIn(config, ['rem', 'model']) as string | undefined;
  if (dreamers.length > 0 && centralRem) {
    ok(`REM model: ${centralRem}`);
  } else if (dreamers.length > 0) {
    explain('REM runs often and reads whole conversations — a fast, inexpensive model is the right one. It is set once for every agent that dreams.');
    const model = (await chooseModel(p, 'Model for REM:', aliases, pickPreferred('rem', aliases)))!;
    const rest = aliases.filter((a) => a !== model);
    const fallback = rest.length ? await chooseModel(p, 'Backup model for REM:', rest, pickPreferred('rem', rest), true) : null;
    setIn(config, ['rem', 'model'], model);
    if (fallback) setIn(config, ['rem', 'fallback'], fallback);
  }
  const anyRem = dreamers.length > 0;
  if (anyRem && getIn(config, ['rem', 'dedup', 'judge', 'enabled']) !== true) {
    explain(`Before a new note is kept, a model can check whether your agent already knows
      it. That keeps the memory free of repeats, for a few extra model calls per run.`);
    if (await p.confirm('Turn on this duplicate check?')) setIn(config, ['rem', 'dedup', 'judge', 'enabled'], true);
  }

  // Wiki + Deep + Lucid — platform-wide
  say();
  const vault = getIn(config, ['obsidian', 'vault']) as string | undefined;
  const wikiOn = getIn(config, ['wiki', 'enabled']) === true;
  if (wikiOn && vault) {
    ok(`shared wiki: ${vault}/${(getIn(config, ['wiki', 'vaultSubfolder']) as string | undefined) ?? 'somora'}`);
  } else {
    explain(`The shared wiki is a folder of plain text files that all agents read and Deep
      writes to. If you use Obsidian, point it at your vault and the wiki becomes a
      subfolder of it; otherwise a new folder is fine — you can open it with any editor.`);
    const where = await p.choose('Where should the wiki live?', [
      { label: 'A new folder', value: 'new', hint: vault ? undefined : '~/somora-vault' },
      { label: 'My Obsidian vault (I type the path)', value: 'vault' },
      { label: 'No wiki for now', value: 'skip', hint: 'REM still works; Deep and Lucid stay off' },
    ], vault ? 1 : 0);
    if (where !== 'skip') {
      const path = await p.askValid('Folder', vault ?? (where === 'new' ? '~/somora-vault' : undefined), (v) => {
        if (!v) return 'a folder path, please';
        if (where === 'vault' && !existsSync(expandHome(v))) return `${v} does not exist`;
        return null;
      });
      mkdirSync(expandHome(path), { recursive: true });
      const language = await p.choose('Language of the wiki (folder names, headings, the text Deep writes):', [
        { label: 'English', value: 'en' }, { label: 'Deutsch', value: 'de' },
      ], (process.env.LANG ?? '').startsWith('de') ? 1 : 0);
      explain('Deep and Lucid run rarely and decide what goes into the wiki — take a careful model.');
      const model = (await chooseModel(p, 'Model for Deep and Lucid:', aliases, pickPreferred('deep', aliases)))!;
      setIn(config, ['obsidian', 'vault'], path);
      setIn(config, ['wiki', 'enabled'], true);
      setIn(config, ['wiki', 'language'], language);
      // A backup on another provider, when there is one: without it a
      // run fails for as long as the worker is unreachable.
      const others = aliases.filter((a) => a !== model);
      const backup = others.length ? await chooseModel(p, 'Backup model for Deep and Lucid (used when the first is unreachable):', others, suggestFallback(config, model), true) : null;
      setIn(config, ['wiki', 'deep', 'enabled'], true);
      setIn(config, ['wiki', 'deep', 'model'], model);
      setIn(config, ['wiki', 'lucid', 'enabled'], true);
      setIn(config, ['wiki', 'lucid', 'model'], model);
      if (backup) {
        setIn(config, ['wiki', 'deep', 'fallback'], [backup]);
        setIn(config, ['wiki', 'lucid', 'fallback'], [backup]);
      }
    }
  }
  if (save(config, 'config', 'memory settings saved')) ctx.needsRestart = true;
}

// ─── step: team ───────────────────────────────────────────────────────

async function stepTeam(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const agents = await listAgents();
  if (existsSync(teamFilePath())) {
    ok(`team file present — arrange it in the web client's team window`);
    return;
  }
  if (agents.length < 2) {
    explain(`With one agent there is no team yet. When a second one joins, run
      \`somora setup team\` (or open the team window in the web client): every agent
      then knows who the others are, who reports to whom and whom to ask for what.`);
    return;
  }
  explain(`${agents.length} agents: ${agents.map((a) => a.name).join(', ')}. A team file tells each of them who the others
    are and whom to involve for what. It starts flat — everyone reports to you.`);
  if (!(await p.confirm('Write the team file?'))) return;
  ctx.principal ??= await p.ask('Your name, as the agents should know you', userInfo().username);
  const r = await writeTeamFile(initialTeamFile(agents.map((a) => ({ name: a.name, role: a.role, description: a.description })), ctx.principal));
  ok(`team file written ${dim(`→ ${tildify(r.path)}`)} — refine roles in the web client's team window`);
}

// ─── step: access ─────────────────────────────────────────────────────

function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('100.')) return a.address;
    }
  }
  return null;
}

async function tailscaleHttps(ctx: Ctx, config: YamlFile): Promise<boolean> {
  const { p } = ctx;
  let ts = tailscaleState();
  if (!ts.installed) {
    explain(`Tailscale is a free private network between your own devices. somora uses it
      to be reachable from your phone and laptop — and only from them — with a real
      HTTPS certificate. It needs an account (tailscale.com) and its app on each device.`);
    if (!(await p.confirm('Install Tailscale on this machine now? (official installer, asks for your password)'))) return false;
    p.handOver('sh', ['-c', 'curl -fsSL https://tailscale.com/install.sh | sh']);
    ts = tailscaleState();
    if (!ts.installed) { fail('Tailscale is still not installed — see https://tailscale.com/download'); return false; }
  }
  if (!ts.running && ts.macApp) {
    // The macOS app connects from its own window; `tailscale up` is for the
    // command-line daemon.
    explain('The Tailscale app is installed but this Mac is not connected. Open the Tailscale app from the menu bar and sign in.');
    await p.confirm('Press Enter when the app shows "Connected"', true);
    ts = tailscaleState();
    if (!ts.running) { fail(`not connected (state: ${ts.backendState ?? 'unknown'}) — sign in in the Tailscale app, then \`somora setup access\``); return false; }
  }
  if (!ts.running) {
    explain('Tailscale is installed but this machine is not connected. The next command shows a link — open it and sign in.');
    if (!(await p.confirm('Connect now? (sudo tailscale up)'))) return false;
    p.handOver('sudo', ['tailscale', 'up']);
    ts = tailscaleState();
    if (!ts.running) { fail(`not connected (state: ${ts.backendState ?? 'unknown'}) — run \`sudo tailscale up\`, then \`somora setup access\``); return false; }
  }
  ok(`Tailscale connected${ts.dnsName ? ` as ${ts.dnsName}` : ''}`);
  while (!ts.certsEnabled) {
    explain('One switch is missing in your Tailscale account (once per account):');
    say(`    1. open  ${cyan('https://login.tailscale.com/admin/dns')}`);
    say('    2. turn on "MagicDNS" (if it is off)');
    say('    3. under "HTTPS Certificates" press "Enable HTTPS"');
    if (!(await p.confirm('Done — check again?', p.interactive))) return false;
    ts = tailscaleState();
  }
  const host = ts.dnsName!;
  const certDir = join(SOMORA_HOME, 'certs');
  mkdirSync(certDir, { recursive: true });
  try { chmodSync(certDir, 0o700); } catch { /* best effort */ }
  const cert = join(certDir, `${host}.crt`);
  const key = join(certDir, `${host}.key`);
  const issue = (): { code: number; stderr: string } => {
    const c = tailscaleCertCommand(ts, cert, key, host, null);
    const r = capture(ts.bin, c.args, 120_000);
    if (r.code === 0 && c.toStdout && !writePemPair(r.stdout, cert, key)) return { code: 1, stderr: 'tailscale printed no certificate and key' };
    return r;
  };
  say(`  ${dim('requesting the certificate (can take half a minute)…')}`);
  let r = issue();
  if (r.code !== 0 && isOperatorError(r.stderr)) {
    const user = userInfo().username;
    explain(`Tailscale only lets administrators fetch certificates. One command allows your
      user to do it too — needed so somora can renew the certificate by itself later.`);
    if (await p.confirm(`Allow it? (sudo tailscale set --operator=${user})`)) {
      p.handOver('sudo', ['tailscale', 'set', `--operator=${user}`]);
      r = issue();
    }
  }
  if (r.code !== 0 || !existsSync(cert) || !existsSync(key)) {
    fail(`no certificate: ${r.stderr.trim().split('\n').pop() || 'unknown error'}`);
    say(`  ${dim(`Try by hand:  ${ts.bin === 'tailscale' ? 'tailscale' : `"${ts.bin}"`} cert --cert-file ${tildify(cert)} --key-file ${tildify(key)} ${host}`)}`);
    return false;
  }
  ok(`certificate for ${host}`);
  const rel = (f: string): string => (SOMORA_HOME === join(HOME, '.somora') ? tildify(f) : f);
  setIn(config, ['server', 'host'], '0.0.0.0');
  setIn(config, ['server', 'tls'], { cert: rel(cert), key: rel(key), publicHost: host, renew: 'tailscale' });
  ok('somora renews the certificate by itself from now on (no restart needed)');
  return true;
}

async function stepAccess(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = openConfig();
  const port = serverPort(config);
  const tls = getIn(config, ['server', 'tls']) as { publicHost?: string; renew?: string } | undefined;
  const host = (getIn(config, ['server', 'host']) as string | undefined) ?? '127.0.0.1';
  if (tls?.publicHost) {
    ok(`HTTPS is set up: https://${tls.publicHost}:${port}/web/`);
    if (!tls.renew && tls.publicHost.endsWith('.ts.net')) {
      explain('The certificate is from Tailscale and runs out every 90 days. somora can renew it by itself — without a restart.');
      if (await p.confirm('Turn on automatic renewal?')) {
        setIn(config, ['server', 'tls', 'renew'], 'tailscale');
        if (save(config, 'config', 'automatic renewal on')) ctx.needsRestart = true;
      }
    }
    return;
  }
  explain(`somora's web client runs in any browser. Out of the box it answers only on this
    machine. To use it from your phone or laptop — including microphone and voice —
    it needs HTTPS; the simple way to get that is Tailscale.`);
  const lan = lanAddress();
  const mode = await p.choose('How do you want to reach somora?', [
    { label: 'Tailscale HTTPS', value: 'tailscale', hint: 'your devices only, from anywhere; microphone and voice work (recommended)' },
    { label: 'This machine only', value: 'local', hint: `http://127.0.0.1:${port}/web/` },
    { label: 'Local network, no HTTPS', value: 'lan', hint: `http://${lan ?? '<this machine>'}:${port}/web/ — no microphone, one window at a time` },
  ], host === '0.0.0.0' ? 2 : p.interactive ? 0 : 1);
  if (mode === 'tailscale') {
    if (!(await tailscaleHttps(ctx, config))) {
      warn('HTTPS is not set up — somora stays reachable on this machine only. Run `somora setup access` to try again.');
      return;
    }
  } else if (mode === 'lan') {
    // Since the login key (2026-10-12) the server asks every browser and
    // program for it; what the local network adds is that the traffic,
    // the key included, goes unencrypted (2026-11-22, rehearsal finding).
    explain(`Everyone in your network can then reach somora on port ${port}. It asks for its
      key, but over plain http that key and everything you write travel unencrypted.
      Only do this in a network you trust.`);
    if (!(await p.confirm('Open it to the local network?', false))) return;
    setIn(config, ['server', 'host'], '0.0.0.0');
  } else {
    if (host !== '127.0.0.1') setIn(config, ['server', 'host'], '127.0.0.1');
    deleteIn(config, ['server', 'tls']);
  }
  if (save(config, 'config', 'access settings saved')) ctx.needsRestart = true;
}

// ─── step: start ──────────────────────────────────────────────────────

async function waitHealthy(config: YamlFile, seconds: number): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < seconds; i++) {
    const h = await health(config);
    if (h) return h;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

async function stepStart(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = openConfig();
  const agents = await listAgents();
  if (configuredAliases(config).length === 0 || agents.length === 0) {
    warn('not starting: no model or no agent yet — run `somora setup` again when you have one');
    return;
  }
  let up = await health(config);
  if (!serviceAvailable()) {
    if (!up) {
      warn('no background service on this system. Start somora in a terminal (or tmux):');
      say(`      ${cyan('somora server start --foreground')}`);
      if (getIn(config, ['server', 'auth']) !== 'off') {
        say(`    Then sign a browser in: ${cyan('somora key link')}${dim('  — a browser and the phone ask for the key once')}`);
      }
      return;
    }
    if (ctx.needsRestart) warn('somora is running but was changed — restart it to apply the new settings');
  } else if (!up) {
    const self = somoraSelf(['server', 'start']);
    capture(self.cmd, self.args);
    say(`  ${dim('starting somora…')}`);
    up = await waitHealthy(config, 90);
  } else if (ctx.needsRestart) {
    if (await p.confirm('somora is running. Restart it now to apply the changes? (running conversations are interrupted)')) {
      const self = somoraSelf(['server', 'restart']);
      capture(self.cmd, self.args);
      await new Promise((r) => setTimeout(r, 2000));
      up = await waitHealthy(config, 90);
      ctx.needsRestart = false;
    } else {
      warn('not restarted — the changes apply after:  somora server restart');
    }
  }
  if (!up) {
    fail(`somora does not answer. Look at the log:  ${LOG_HINT}`);
    return;
  }
  ok(`somora ${SOMORA_VERSION} is running`);

  const agent = agents.length === 1 ? agents[0]!.name
    : await p.choose('Send a test message to which agent?', [...agents.map((a) => ({ label: a.name, value: a.name as string | null })), { label: 'skip the test', value: null }], 0);
  if (agent && (agents.length > 1 || await p.confirm(`Send a test message to ${agent}?`))) {
    say(`  ${dim('asking… (the first answer can take a minute)')}`);
    try {
      const r = await localRequest(config, '/chat/send-sync', {
        body: { agent, session: 'setup-check', create_session: true, text: 'This is the setup check. Reply with one short sentence to confirm you are working.' },
        timeoutMs: 180_000,
      });
      const j = r.json as { finalText?: string; outcome?: string; outcome_reason?: string; error?: string; model?: string };
      const text = (j.finalText ?? '').trim();
      if (r.status === 200 && text && j.outcome !== 'failed') {
        ok(`${agent} answered${j.model ? ` on ${j.model}` : ''}: ${text.split('\n')[0]!.slice(0, 200)}`);
        // A backup that answers hides a broken first choice — say so.
        const primary = getIn(agentYaml(agent), ['model']) as string | undefined;
        const primaryId = configuredAliases(config).find((a) => a.alias === primary)?.id ?? primary?.split('/').pop();
        if (j.model && primaryId && j.model !== primaryId) {
          warn(`that was the backup model — the first choice (${primary}) did not respond. Check its login: somora setup models`);
        }
      } else {
        fail(`${agent} did not answer: ${j.error ?? j.outcome_reason ?? j.outcome ?? `HTTP ${r.status}`}`);
        explain(`Usually the login of the model provider: run \`somora setup models\`, or see the log with  ${LOG_HINT}`);
      }
    } catch (err) {
      fail(`test message failed: ${(err as Error).message}`);
    }
  }

  const base = baseUrl(config);
  // The address the phone can open (the network or Tailscale name), not
  // this machine's own loopback (rehearsal finding 2026-11-22).
  const { signInParts } = await import('./key.ts');
  const parts = await signInParts();
  heading('Ready');
  say(`  Web client     ${cyan(`${base}/web/`)}`);
  say(`  Phone          ${cyan(`${parts.phoneBase}/mobile`)}${parts.phoneBase.startsWith('https') ? dim('  (add to home screen)') : parts.phoneReachable ? '' : dim('  (this machine only — see below)')}`);
  say(`  Sign in later  ${cyan('somora key link')}${dim('  — a browser and the phone ask for the key once')}`);
  say(`  Terminal       ${cyan('somora tui')}`);
  say(`  Update         ${cyan('somora update')}`);
  say(`  This assistant ${cyan('somora setup')}${dim('  — or one step: somora setup access')}`);
  say();
  // Sign the browser in right away: the link carries the key. Then the
  // phone, as a question of its own (2026-11-22): its QR code used to be
  // printed every time, also when somora answers only on this machine
  // and the code pointed at 127.0.0.1, which no phone can open.
  if (!parts.authOff) {
    say(`  Sign this browser in once: ${cyan(parts.webLink)}`);
    if (parts.openWeb()) ok('opened in your browser');
    say(`  ${dim("Anyone with this link can use somora — don't share it.")}`);
    say();
  }
  if (!parts.phoneReachable) {
    explain(`The phone app: your phone cannot reach this machine yet — somora answers only
      here. \`somora setup access\` opens it to your network, or to Tailscale with HTTPS
      (which the phone's microphone needs). Then \`somora key link\` shows the code to scan.`);
    return;
  }
  if (await ctx.p.confirm('Sign in your phone now? (shows a code to scan)', true)) {
    say();
    process.stdout.write(parts.qr);
    say();
    say(`  Scan it with the phone's camera, or open ${cyan(`${parts.phoneBase}/mobile/`)}${parts.authOff ? '' : ' and paste the key (somora key)'}.`);
    say(`  ${dim(parts.phoneBase.startsWith('https') ? 'Then add it to the home screen: it opens like an app.' : 'Over plain http the microphone stays off; HTTPS through Tailscale turns it on (somora setup access).')}`);
    say();
  }
}

// ─── entry ────────────────────────────────────────────────────────────

const RUN: Record<Step, (ctx: Ctx) => Promise<void>> = {
  models: stepModels,
  search: stepSearch,
  browser: stepBrowser,
  agent: stepAgent,
  memory: stepMemory,
  team: stepTeam,
  access: stepAccess,
  start: stepStart,
};

export async function runSetupCli(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { process.stdout.write(usage()); return 0; }
  const only = args[0] as Step | undefined;
  if (only && !STEPS.includes(only)) {
    process.stderr.write(`unknown step: ${only}\n\n${usage()}`);
    return 2;
  }
  mkdirSync(SOMORA_HOME, { recursive: true });
  const ctx: Ctx = { p: new Prompter(), needsRestart: false };
  // The lettering on a full run, unless the installer has just shown it.
  const banner = !only && process.env.SOMORA_BANNER_SHOWN !== '1'
    ? renderBanner(`setup ${SOMORA_VERSION}`, { isTTY: process.stdout.isTTY === true, columns: process.stdout.columns, utf8: isUtf8Locale() })
    : '';
  if (banner) process.stdout.write(`${banner}\n`);
  else say(bold(`somora setup`) + dim(`  ${SOMORA_VERSION}`));
  if (!only) say(dim('  Enter takes the suggestion in [brackets]. Ctrl-C stops; run it again to pick up where you left off.'));
  const steps: Step[] = only ? (only === 'start' ? ['start'] : [only, 'start']) : [...STEPS];
  try {
    for (const [i, s] of steps.entries()) {
      heading(only ? STEP_TITLES[s] : `${i + 1}/${steps.length}  ${STEP_TITLES[s]}`);
      // After a single step, only offer the restart/test when something changed.
      if (only && s === 'start' && only !== 'start' && !ctx.needsRestart) { ok('nothing to apply'); break; }
      await RUN[s](ctx);
    }
  } catch (err) {
    fail((err as Error).message);
    return 1;
  }
  return 0;
}
