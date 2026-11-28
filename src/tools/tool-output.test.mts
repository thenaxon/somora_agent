// tool-output: full copies of shortened results. They are the only full
// copy, so they are kept for good; only a retention set on purpose
// (toolOutput.retentionDays) removes older ones.
// Run: npx tsx src/tools/tool-output.test.mts (needs SOMORA_HOME set to
// a throwaway dir — scripts/run-tests.mjs does that)
import assert from 'node:assert/strict';
import { readFile, stat, utimes } from 'node:fs/promises';
import { saveToolOutput, startToolOutputSweeper, sweepToolOutput, toolOutputDir } from './tool-output.ts';
import { ToolOutputConfigSchema } from '../config/types.ts';

const DAY = 24 * 60 * 60 * 1000;
const agent = 'test-agent';
const file = await saveToolOutput(agent, 'exec-stdout', 'hello\nworld\n');
assert.ok(file && file.startsWith(toolOutputDir(agent)), String(file));
assert.equal(await readFile(file!, 'utf8'), 'hello\nworld\n');

// A year-old file: without a retention it is never removed — the default.
const yearAgo = new Date(Date.now() - 365 * DAY);
await utimes(file!, yearAgo, yearAgo);
assert.equal(await sweepToolOutput([agent], undefined), 0);
await stat(file!);
// A bad value never turns into a deletion.
for (const bad of [0, -1, 2.5, Number.NaN]) assert.equal(await sweepToolOutput([agent], bad), 0, String(bad));
await stat(file!);
// The boot/hourly sweeper with no retention keeps it too.
startToolOutputSweeper(() => [agent], () => undefined);
await new Promise((r) => setTimeout(r, 50));
await stat(file!);

// With a retention set on purpose: only files beyond it go.
const fresh = await saveToolOutput(agent, 'exec-stdout', 'new\n');
const eightDays = new Date(Date.now() - 8 * DAY);
await utimes(file!, eightDays, eightDays);
assert.equal(await sweepToolOutput([agent], 30), 0, '8 days old, 30 kept');
assert.equal(await sweepToolOutput([agent], 7), 1, '8 days old, 7 kept');
await assert.rejects(stat(file!));
await stat(fresh!);

// unknown agent dir is not an error
assert.equal(await sweepToolOutput(['nobody-here'], 7), 0);

// The setting: absent = never; only whole days of at least 1; no stray keys.
assert.deepEqual(ToolOutputConfigSchema.parse(undefined), {});
assert.equal(ToolOutputConfigSchema.parse({ retentionDays: 90 }).retentionDays, 90);
for (const bad of [{ retentionDays: 0 }, { retentionDays: -3 }, { retentionDays: 1.5 }, { retentionDays: 'never' }, { retention: 7 }]) {
  assert.equal(ToolOutputConfigSchema.safeParse(bad).success, false, JSON.stringify(bad));
}
console.log('tool-output.test: ok');
process.exit(0);
