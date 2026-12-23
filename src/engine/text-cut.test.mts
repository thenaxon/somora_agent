// Cutting prompt text without splitting an emoji, and the request-body
// net behind it (report 2026-12-21: REM sent a lone surrogate, strict
// JSON decoders refused every retry).
import '../testing/own-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cutText, cutWithMarker } from './text-cut.ts';
import { wellFormedJsonBody } from '../server/openai-client.ts';

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test('a cut that lands inside an emoji drops the half, never splits it', () => {
  const s = `${'a'.repeat(199)}🪟 every`;
  assert.equal(s.slice(0, 200).length, 200);
  assert.ok(LONE.test(s.slice(0, 200)), 'plain slice leaves a lone half');
  const cut = cutText(s, 200);
  assert.equal(cut, 'a'.repeat(199));
  assert.ok(!LONE.test(cut));
  // One unit later the whole emoji fits and stays.
  assert.equal(cutText(s, 201), `${'a'.repeat(199)}🪟`);
});

test('short text and plain text stay as they are', () => {
  assert.equal(cutText('kurz 🧠', 100), 'kurz 🧠');
  assert.equal(cutText('abcdef', 3), 'abc');
  assert.equal(cutText('🧠', 0), '');
  assert.equal(cutWithMarker('abcdef', 3, '…'), 'abc…');
  assert.equal(cutWithMarker('abc', 3, '…'), 'abc');
  assert.equal(cutWithMarker('x🪟', 2, ' …'), 'x …');
});

test('the request net replaces only lone halves; emoji and escapes survive', () => {
  const body = JSON.stringify({
    model: 'm',
    messages: [{ role: 'user', content: `ok 🪟 then broken ${'🪟'.slice(0, 1)} end` }],
    note: 'text that spells \\ud83e stays text',
  });
  assert.match(body, /\\ud83e/, 'JSON.stringify escapes the lone half');
  const { body: clean, fixed } = wellFormedJsonBody(body);
  assert.equal(fixed, 1);
  const parsed = JSON.parse(clean) as { messages: Array<{ content: string }>; note: string };
  assert.equal(parsed.messages[0]!.content, 'ok 🪟 then broken \uFFFD end');
  assert.equal(parsed.note, 'text that spells \\ud83e stays text');
  assert.ok(!/\\ud[89ab]/i.test(clean.replace(/\\\\ud83e/g, '')));
});

test('a clean body is passed through untouched (same string)', () => {
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'emoji 🪟 fine' }] });
  const out = wellFormedJsonBody(body);
  assert.equal(out.fixed, 0);
  assert.equal(out.body, body);
  const spelled = JSON.stringify({ note: 'literally \\uD83E' });
  assert.deepEqual(wellFormedJsonBody(spelled), { body: spelled, fixed: 0 });
});
