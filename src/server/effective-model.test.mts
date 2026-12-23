// A session set to a model that config.yaml no longer has (2026-12-21
// report: an alias removed in September, a session from July).
import '../testing/own-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigSchema } from '../config/types.ts';
import type { Persona } from '../persona/loader.ts';
import { missingSessionModel, resolveEffectiveModel } from './effective-model.ts';

const config = ConfigSchema.parse({
  providers: {
    p: {
      engine: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-test-ABCDEFGHIJKLMNOP',
      models: [{ id: 'big', alias: 'opus', contextWindow: 1000 }],
    },
  },
});
const persona = { name: 'ada', model: 'opus' } as unknown as Persona;

test('a removed alias is reported, and does not quietly become the default', () => {
  assert.equal(missingSessionModel(config, { modelOverride: 'gpt55' }), 'gpt55');
  assert.equal(resolveEffectiveModel(config, persona, { modelOverride: 'gpt55' }), null);
});

test('a configured override and no override are not missing', () => {
  assert.equal(missingSessionModel(config, { modelOverride: 'opus' }), null);
  assert.equal(missingSessionModel(config, {}), null);
  assert.equal(missingSessionModel(config, { modelOverride: '' }), null);
  assert.equal(resolveEffectiveModel(config, persona, {})?.modelId, 'big');
});
