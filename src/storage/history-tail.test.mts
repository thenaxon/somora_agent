// getHistoryPage reads a session from its end; it must return exactly
// what paginateHistory over the whole file returns — same-ts groups at
// the page edge, malformed lines, lines longer than a read step, ts out
// of order. Run: npx tsx --test src/storage/history-tail.test.mts
import '../testing/isolated-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { getHistory, getHistoryPage } from './sessions.ts';
import { paginateHistory } from '../server/history-page.ts';

const AGENT = 'tailtest';
const SESSION = '20261224-090000_tail';
const dir = join(process.env.SOMORA_HOME!, 'agents', AGENT, 'sessions');
mkdirSync(dir, { recursive: true });
const file = join(dir, `${SESSION}.jsonl`);

// Deterministic "random" so a failure reproduces.
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

let ts = 1_800_000_000_000;
const lines: string[] = [];
for (let i = 0; i < 600; i++) {
  if (rnd() > 0.4) ts += 1 + Math.floor(rnd() * 5); // else: same ts as before (a group)
  const evTs = rnd() < 0.03 ? ts - 50 : ts; // now and then one out of order
  const text = rnd() < 0.05 ? 'ü🪟'.repeat(400) : `event ${i} ✓`; // some long, multi-byte
  lines.push(JSON.stringify({ kind: 'assistant_message', ts: evTs, text, turnId: `t${i}` }));
  if (rnd() < 0.02) lines.push('{not json');
  if (rnd() < 0.02) lines.push('');
}
appendFileSync(file, lines.join('\n') + '\n');

test('a page read from the end equals the page over the whole file', async () => {
  const all = await getHistory(AGENT, SESSION);
  const tsList = [...new Set(all.map((e) => e.ts))];
  const befores = [Number.POSITIVE_INFINITY, tsList[tsList.length - 1]!, tsList[300]!, tsList[40]!, tsList[1]!, tsList[0]!];
  for (const chunk of [64, 333, 4096, 1 << 20]) {
    for (const limit of [1, 7, 100, 200, 2000]) {
      for (const before of befores) {
        const want = paginateHistory(all, limit, before);
        const got = await getHistoryPage(AGENT, SESSION, limit, before, chunk);
        assert.deepEqual(got, want, `chunk ${chunk}, limit ${limit}, before ${before}`);
      }
    }
  }
});

test('a missing session is an empty page', async () => {
  assert.deepEqual(await getHistoryPage(AGENT, '20261224-090000_none', 100, Number.POSITIVE_INFINITY), {
    events: [],
    hasMore: false,
    oldestTs: null,
  });
});
