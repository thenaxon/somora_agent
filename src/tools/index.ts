// Top-level tools surface. Server constructs a single ToolRegistry,
// registers all groups, and hands ToolContext to each invocation.

import { ToolRegistry } from './registry.ts';
import { memoryTools } from './memory/index.ts';
import { dreamTools } from './dream/index.ts';
import { timeTools } from './time/index.ts';
import { webTools } from './web/index.ts';
import { somoraDocsTools } from './docs/index.ts';
import { resourceTools } from './resources/index.ts';
import { fileTools } from './file/index.ts';
import { analyzeFileTools } from './file/index.ts';
import { agentTools } from './agents/index.ts';
import { execTools } from './exec/index.ts';
import { tmuxTools } from './tmux/index.ts';
import { skillTools } from './skill/index.ts';
import { wikiTools } from './wiki/index.ts';
import { projectTools } from './projects/index.ts';
import { cardTools } from './cards/tools.ts';
import { sentinelTools } from './sentinel/index.ts';
import { imageTools } from './image/index.ts';
import { decisionTools } from './decision/tools.ts';
import { setToolsetLookup } from './gating.ts';
import { videoTools } from './video/index.ts';
import { browserTools } from './browser/index.ts';
import { computerTools } from './computer/index.ts';
import { builderTools } from './builder/tools.ts';

export { ToolRegistry } from './registry.ts';
export type { ToolContext, ToolDefinition, ToolInvoker, ToolResult } from './types.ts';
export { memoryTools } from './memory/index.ts';
export { dreamTools } from './dream/index.ts';
export { timeTools } from './time/index.ts';
export { webTools } from './web/index.ts';
export { somoraDocsTools } from './docs/index.ts';
export { resourceTools } from './resources/index.ts';
export { fileTools, analyzeFileTools } from './file/index.ts';
export { agentTools, configureSpawnTools } from './agents/index.ts';
export {
  configureExecConcurrencyCaps,
  execTools,
  logExecCaps,
  recoverOrphanedJobs,
} from './exec/index.ts';
export { tmuxTools } from './tmux/index.ts';
export { skillTools } from './skill/index.ts';
export { wikiTools } from './wiki/index.ts';
export { projectTools } from './projects/index.ts';
export { cardTools } from './cards/tools.ts';
export { sentinelTools } from './sentinel/index.ts';
export { imageTools } from './image/index.ts';
export { videoTools } from './video/index.ts';
export { browserTools } from './browser/index.ts';
export { configureDreamRunTool } from './dream/index.ts';

/**
 * Single source of truth for "every tool somora exposes". Both registration
 * sites — the in-process HTTP/agent-loop registry (`src/server/index.ts`)
 * and the MCP child-process registry (`src/mcp/server.ts`) — call this so
 * the two engine paths can never drift. Adding a new tool bundle: import it
 * above and add ONE `registerMany()` line below; both sites pick it up.
 *
 * The two registries are separate ToolRegistry instances (the MCP server
 * runs in a child process per claude-cli/codex-cli turn — different process,
 * different memory) but they're populated by the same code, so the
 * effective tool set is identical across all three engines.
 *
 * Bug 2026-05-07 (Phase X scaffold): adding `skillTools()` only to the HTTP
 * site left claude-cli blind to the new tool. Dual-registry consolidation
 * is the fix that prevents the class of bug going forward.
 */
export function registerAllTools(registry: ToolRegistry): void {
  registry.registerMany(memoryTools());
  registry.registerMany(dreamTools());
  registry.registerMany(timeTools());
  registry.registerMany(webTools());
  registry.registerMany(somoraDocsTools());
  registry.registerMany(resourceTools());
  registry.registerMany(fileTools());
  registry.registerMany(analyzeFileTools());
  registry.registerMany(agentTools());
  registry.registerMany(execTools());
  registry.registerMany(tmuxTools());
  registry.registerMany(skillTools());
  registry.registerMany(wikiTools());
  // Project tools self-gate via their `available` probe on
  // config.projects.enabled — when disabled, the registry filters them
  // out of the model-facing list. So we always register; only the
  // visibility flips based on config. Same pattern as wikiTools.
  registry.registerMany(projectTools());
  // Board cards: same gate as the project tools (projects.enabled).
  registry.registerMany(cardTools());
  registry.registerMany(sentinelTools());
  // Same self-gating pattern: registered unconditionally, hidden by
  // their `available` probe unless imageGen is enabled AND has a
  // model configured. A tool the agent can see but cannot run is
  // worse than one that isn't offered.
  registry.registerMany(imageTools());
  registry.registerMany(videoTools());
  // decision_evaluate: self-gates on decisions.model via `available`.
  registry.registerMany(decisionTools());
  // Shared browser: self-gates on config.browser.enabled via `available`.
  registry.registerMany(browserTools());
  registry.registerMany(computerTools());
  // Builder tools (task list, questions, plan): registered for everyone,
  // offered to builders by their kind allow-list (gating.ts) — a chat
  // agent sees them only when its agent.yaml allows them.
  registry.registerMany(builderTools());
  // The gating needs each built-in tool's family to tell an exception
  // under a `toolset:` rule from an old "only these" list (gating.ts).
  setToolsetLookup((name) => registry.get(name)?.toolset);
}
