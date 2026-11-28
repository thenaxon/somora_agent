// Where a tool's full output goes when the model only gets part of it.
//
// exec fits its result to ~60k chars, the registry caps every result at
// its size cap, file_search budgets hit text. Until now the rest was
// gone — the model saw a cut and a hint to "narrow the command". Coding
// harnesses keep the full text in a file next to the tool result and
// hand the model the path, so it can `file_read` a window or
// `file_search` inside it instead of re-running the command. Same here:
// ~/.somora/agents/<agent>/tool-output/<tool>-<ts>-<rand>.<ext>
//
// These files are the only full copy (the session keeps the shortened
// result), so they are kept for good. Only `toolOutput.retentionDays` in
// config.yaml, set on purpose, deletes older ones; the sweep then runs at
// boot and once an hour and reads the setting each time, so a change
// needs no restart. Until 2026-11-28 a fixed 7-day sweep deleted them —
// against the rule that somora keeps every turn for later training.
// The directory is under the agent's own home, so the read policy allows
// it and nothing else needs to know.

import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../server/logger.ts';

const SOMORA_HOME = process.env.SOMORA_HOME ?? join(homedir(), '.somora');

export function toolOutputDir(agent: string): string {
  return join(SOMORA_HOME, 'agents', agent, 'tool-output');
}

/**
 * Persist `text` for later paging. Returns the absolute path, or null
 * when writing failed (a missing file must never fail the tool call
 * itself — the caller then simply omits the path).
 */
export async function saveToolOutput(
  agent: string,
  tool: string,
  text: string,
  ext: 'txt' | 'json' = 'txt',
): Promise<string | null> {
  try {
    const dir = toolOutputDir(agent);
    await mkdir(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const rand = Math.random().toString(36).slice(2, 6);
    const safeTool = tool.replace(/[^a-z0-9_-]/gi, '_');
    const file = join(dir, `${safeTool}-${ts}-${rand}.${ext}`);
    await writeFile(file, text, 'utf8');
    return file;
  } catch (err) {
    logger.warn({ msg: 'tool.output_save_failed', agent, tool, err: (err as Error).message });
    return null;
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Remove files older than `retentionDays` for the given agents. Without a
 *  retention (undefined, or anything but a whole number of days of at least
 *  1) nothing is removed: never deleting is the default, and a bad value
 *  must not turn into a deletion. */
export async function sweepToolOutput(agents: string[], retentionDays: number | undefined, now = Date.now()): Promise<number> {
  if (retentionDays === undefined || !Number.isInteger(retentionDays) || retentionDays < 1) return 0;
  const maxAgeMs = retentionDays * DAY_MS;
  let removed = 0;
  for (const agent of agents) {
    const dir = toolOutputDir(agent);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const p = join(dir, name);
      try {
        const st = await stat(p);
        if (now - st.mtimeMs > maxAgeMs) {
          await rm(p, { force: true });
          removed++;
        }
      } catch {
        /* best-effort */
      }
    }
  }
  if (removed > 0) logger.info({ msg: 'tool.output_swept', removed, retentionDays });
  return removed;
}

let sweepTimer: ReturnType<typeof setInterval> | undefined;

/** Boot hook: sweep now and every hour, with the retention read fresh
 *  each time (none = keep everything). Idempotent. */
export function startToolOutputSweeper(listAgents: () => Promise<string[]> | string[], retentionDays: () => number | undefined): void {
  if (sweepTimer) return;
  const run = async () => {
    try {
      const days = retentionDays();
      if (days === undefined) return;
      await sweepToolOutput(await listAgents(), days);
    } catch (err) {
      logger.warn({ msg: 'tool.output_sweep_failed', err: (err as Error).message });
    }
  };
  void run();
  sweepTimer = setInterval(run, 60 * 60 * 1000);
  sweepTimer.unref?.();
}
