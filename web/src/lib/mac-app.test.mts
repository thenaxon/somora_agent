// The Mac app bridge: addresses of single windows, and that a plain
// browser never sees an app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isInOwnWindow, macClient, macHas, parseSingleView, singleViewSearch, tellMac, type SingleView } from './mac-app';

test('an address names one window, or the desktop', () => {
  assert.equal(parseSingleView(''), null);
  assert.equal(parseSingleView('?view=chat'), null, 'a chat needs its agent');
  assert.equal(parseSingleView('?view=file'), null);
  assert.equal(parseSingleView('?view=unknown&agent=ada'), null);
  assert.deepEqual(parseSingleView('?view=chat&agent=ada'), { view: 'chat', agent: 'ada', session: 'main' });
  const views: SingleView[] = [
    { view: 'chat', agent: 'ada', session: '20260923-130655_plan' },
    { view: 'file', path: '/home/ada/a & b/Übersicht #1.md' },
    { view: 'panel', panel: 'projects' },
  ];
  assert.equal(parseSingleView('?view=panel'), null);
  assert.equal(parseSingleView('?view=panel&panel=wiki'), null, 'only the windows that can go alone');
  for (const v of views) assert.deepEqual(parseSingleView(singleViewSearch(v)), v);
});

test('a chat in its own window is found under both spellings of its session', () => {
  const own = [{ agent: 'ada', session: '20260923-130655_plan' }];
  assert.ok(isInOwnWindow(own, 'ada', 'plan'));
  assert.ok(isInOwnWindow(own, 'ada', '20260923-130655_plan'));
  assert.ok(!isInOwnWindow(own, 'bob', 'plan'));
  assert.ok(!isInOwnWindow(own, 'ada', 'main'));
});

test('no app: no features, messages report false; an app that refuses or fails too', async () => {
  const g = globalThis as { window?: unknown };
  g.window = {};
  assert.equal(macHas('windows'), false);
  assert.equal(await tellMac({ type: 'desktopReady' }), false);
  const app = (postMessage: () => Promise<unknown>, features: unknown) => ({ somoraMac: { features }, webkit: { messageHandlers: { somora: { postMessage } } } });
  g.window = app(async () => true, ['windows']);
  assert.equal(macHas('windows'), true);
  assert.equal(macHas('terminal'), false, 'only what the app says it can do');
  assert.equal(await tellMac({ type: 'desktopReady' }), true);
  g.window = app(async () => false, ['windows']);
  assert.equal(await tellMac({ type: 'desktopReady' }), false);
  g.window = app(async () => { throw new Error('no'); }, 'windows');
  assert.equal(macHas('windows'), false);
  assert.equal(await tellMac({ type: 'desktopReady' }), false);
  delete g.window;
});

test('the pairing of the Mac, and none in a browser', () => {
  const g = globalThis as { window?: unknown };
  const before = g.window;
  g.window = {};
  assert.equal(macClient(), undefined);
  g.window = { somoraMacClient: 'c_1' };
  assert.equal(macClient(), 'c_1');
  g.window = { somoraMacClient: 7 };
  assert.equal(macClient(), undefined);
  g.window = before;
});
