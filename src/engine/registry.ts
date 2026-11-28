import type { EngineName } from '../config/types.ts';
import { claudeCliEngine } from './claude-cli.ts';
import { codexCliEngine } from './codex-cli.ts';
import { grokCliEngine } from './grok-cli.ts';
import { agyCliEngine } from './agy-cli.ts';
import { openAiCompatibleEngine } from './openai-compatible.ts';
import type { AgentEngine } from './types.ts';

export const engineRegistry: Record<EngineName, AgentEngine> = {
  'claude-cli': claudeCliEngine,
  'codex-cli': codexCliEngine,
  'grok-cli': grokCliEngine,
  'agy-cli': agyCliEngine,
  'openai-compatible': openAiCompatibleEngine,
};
