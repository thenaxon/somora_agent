// Provider blocks the setup assistant writes. They mirror the tested
// blocks in docs/models.md — presets.test.mts fails when an id here is
// not in that document, so the two cannot drift apart silently.

export interface ModelPreset {
  id: string;
  alias: string;
  contextWindow: number;
  capabilities: string[];
  /** One line for the picker. */
  note: string;
  reasoning?: { levels: Record<string, string> };
}

export interface ProviderPreset {
  /** Key under `providers:`. */
  key: string;
  engine: 'claude-cli' | 'codex-cli' | 'grok-cli' | 'agy-cli' | 'openai-compatible';
  baseUrl?: string;
  models: ModelPreset[];
}

const FULL = ['text', 'image', 'pdf', 'reasoning'];

export const CLAUDE_PRESET: ProviderPreset = {
  key: 'anthropic',
  engine: 'claude-cli',
  models: [
    { id: 'claude-fable-5-2', alias: 'fable', contextWindow: 1000000, capabilities: FULL, note: 'frontier model' },
    { id: 'claude-opus-5-5', alias: 'opus', contextWindow: 1000000, capabilities: FULL, note: 'recommended for most work' },
    { id: 'claude-sonnet-5-5', alias: 'sonnet', contextWindow: 1000000, capabilities: FULL, note: 'lighter on the subscription budget' },
    { id: 'claude-haiku-5-5', alias: 'haiku', contextWindow: 1000000, capabilities: FULL, note: 'fast and cheap — good for background work' },
  ],
};

export const CODEX_PRESET: ProviderPreset = {
  key: 'openai',
  engine: 'codex-cli',
  models: [
    // No current Codex model takes `minimal` (somora's default for `off`):
    // every one maps `off` to `low`. gpt-5.5 is retired for ChatGPT accounts.
    { id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400, capabilities: FULL, note: 'frontier model', reasoning: { levels: { off: 'low', high: 'xhigh' } } },
    { id: 'gpt-6.2-sol', alias: 'sol', contextWindow: 475000, capabilities: FULL, note: 'strong all-rounder', reasoning: { levels: { off: 'low', high: 'xhigh' } } },
    { id: 'gpt-6.1-terra', alias: 'terra', contextWindow: 475000, capabilities: FULL, note: 'balanced', reasoning: { levels: { off: 'low', high: 'xhigh' } } },
    { id: 'gpt-6-luna', alias: 'luna', contextWindow: 258400, capabilities: FULL, note: 'fast and cheap — good for background work', reasoning: { levels: { off: 'low' } } },
  ],
};

export const GROK_PRESET: ProviderPreset = {
  key: 'xai',
  engine: 'grok-cli',
  models: [
    { id: 'grok-4.7', alias: 'grok', contextWindow: 256000, capabilities: ['text', 'reasoning', 'image'], note: 'frontier model' },
  ],
};

/** Gemini through the Antigravity CLI. Google retires Gemini 4 Argon and
 *  Gemini 3.8 Flash on 2026-11-30 (antigravity.google/docs/models), so
 *  they are not offered. The window is what Antigravity states for Neon
 *  ("up to 512K"); for Carbon and Hydrogen it states none, and the Gemini
 *  API's 1M is not promised through Antigravity — 512K for all three, agy
 *  compacts on its own near its limit anyway. */
export const AGY_PRESET: ProviderPreset = {
  key: 'google',
  engine: 'agy-cli',
  models: [
    { id: 'gemini-4-neon', alias: 'neon', contextWindow: 512000, capabilities: FULL, note: 'frontier model, fast — recommended' },
    { id: 'gemini-4-carbon', alias: 'carbon', contextWindow: 512000, capabilities: FULL, note: 'strongest reasoning, slower' },
    { id: 'gemini-4-hydrogen', alias: 'hydrogen', contextWindow: 512000, capabilities: FULL, note: 'fast everyday model — good for background work' },
  ],
};

/** Default picks per job, in order of preference — the first alias that
 *  is configured wins. Chat wants the best model, the dream workers a
 *  cheap one (REM) or a careful one (Deep, Lucid). */
export const PREFERRED = {
  chat: ['opus', 'fable', 'sol', 'astra', 'sonnet', 'terra', 'grok', 'neon'],
  rem: ['haiku', 'luna', 'sonnet', 'terra', 'hydrogen'],
  deep: ['opus', 'sol', 'sonnet', 'terra', 'fable', 'astra', 'neon', 'carbon'],
} as const;

export function pickPreferred(job: keyof typeof PREFERRED, aliases: string[]): string | undefined {
  return PREFERRED[job].find((a) => aliases.includes(a)) ?? aliases[0];
}

/** `qwen3:32b-instruct` → `qwen3-32b-instruct` — a nickname that is safe
 *  as an alias and unique among `taken`. */
export function aliasFor(modelId: string, taken: string[]): string {
  const base = (modelId.split('/').pop() ?? modelId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'model';
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`;
}
