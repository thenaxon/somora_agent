// POST /chat/abort names its turn in the query or in a JSON body. Before
// 2026-12-28 a body was ignored, so a stop meant for one session ended the
// first agent's main turn; a field given wrong must not do that either.
// Run: npm test src/server/routes/chat-abort.test.mts
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { ConfigSchema } from '../../config/types.ts';
import { setConfig } from '../server-state.ts';
import { registerChatAbort } from '../chat-aborts.ts';
import { registerChatRoutes, type ChatRoutesDeps } from './chat.ts';

setConfig(ConfigSchema.parse({ providers: {} }));
const app = new Hono();
registerChatRoutes(app, { defaultAgentFallback: async () => 'first', publish: () => {}, remWorker: undefined, subscribe: () => () => {} } as unknown as ChatRoutesDeps);

const running = () => ({ main: registerChatAbort('first', 'main'), other: registerChatAbort('second', 'work') });
const post = (query: string, body?: string, type = 'application/json') =>
  app.request(`/chat/abort${query}`, { method: 'POST', ...(body !== undefined || type ? { headers: { 'content-type': type } } : {}), ...(body !== undefined ? { body } : {}) });

// in the body: that turn stops, not the first agent's main turn
let t = running();
let r = await post('', JSON.stringify({ agent: 'second', session: 'work' }));
assert.equal(r.status, 200);
assert.equal((await r.json()).aborted, true);
assert.equal(t.other.signal.aborted, true);
assert.equal(t.main.signal.aborted, false, 'the default turn is left alone');
t.main.release();
t.other.release();

// in the query, with an empty JSON body as some clients send it
t = running();
r = await post('?agent=second&session=work', '');
assert.equal(r.status, 200);
assert.equal(t.other.signal.aborted, true);
assert.equal(t.main.signal.aborted, false);
t.main.release();
t.other.release();

// given wrong: refused, nothing stops
t = running();
for (const [query, body] of [
  ['', JSON.stringify({ agent: 'second', session: 42 })],
  ['', JSON.stringify({ agent: 'second', session: 'work', turnId: 7 })],
  ['?agent=', undefined],
  ['', '[1]'],
  ['', '{not json'],
] as const) {
  r = await post(query, body);
  assert.equal(r.status, 400, `${query} ${body}`);
}
assert.equal(t.main.signal.aborted, false);
assert.equal(t.other.signal.aborted, false);

// a JSON body sent as a form, as `curl -d` does: read all the same
t = running();
r = await post('', JSON.stringify({ agent: 'second', session: 'work' }), 'application/x-www-form-urlencoded');
assert.equal(r.status, 200);
assert.equal(t.other.signal.aborted, true);
assert.equal(t.main.signal.aborted, false);
t.main.release();
t.other.release();
t = running();

// nothing named: the first agent's main turn, as before
r = await post('', undefined, '');
assert.equal((await r.json()).aborted, true);
assert.equal(t.main.signal.aborted, true);
t.main.release();
t.other.release();
console.log('chat-abort.test: ok');
