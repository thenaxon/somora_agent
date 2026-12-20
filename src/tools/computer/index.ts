import type { ToolDefinition } from '../types.ts';
import { computerTool } from './tools.ts';

export function computerTools(): ToolDefinition[] {
  return [computerTool as unknown as ToolDefinition];
}
