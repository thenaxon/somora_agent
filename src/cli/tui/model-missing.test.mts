// /model on a session whose own model left config.yaml says so instead of
// naming the agent's default as the model in use (the server answers with
// the default's fields plus overrideMissing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCommand, type CommandContext } from './commands.ts';

function context(info: unknown): CommandContext {
  return {
    api: { fetchSessionModel: async () => info },
    agent: 'ada',
    session: 'main',
  } as unknown as CommandContext;
}

const base = { provider: 'p', modelId: 'big-1', alias: 'big', engine: 'openai-compat', contextWindow: 1000, personaDefault: 'big' };

test('/model names a missing session model and how to leave it', async () => {
  const [a] = await runCommand('/model', context({ ...base, source: 'session-override', override: 'gone', overrideMissing: true }));
  assert.equal(a?.kind, 'notice');
  const n = a as { text: string; tone: string };
  assert.equal(n.tone, 'error');
  assert.match(n.text, /'gone'.*no longer in config\.yaml/);
  assert.match(n.text, /\/model default .*\(big\)/);
  assert.doesNotMatch(n.text, /Effective:/);
});

test('/model still names the effective model otherwise', async () => {
  const [a] = await runCommand('/model', context({ ...base, source: 'session-override', override: 'big' }));
  assert.match((a as { text: string }).text, /^Effective: p\/big-1 \(alias: big\)/);
});
