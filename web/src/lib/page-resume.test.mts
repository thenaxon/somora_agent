import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onPageResume } from './page-resume.ts';

function setup() {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' as DocumentVisibilityState });
  const win = new EventTarget();
  let clock = 0;
  let calls = 0;
  const stop = onPageResume(() => calls++, 2000, { doc: doc as never, win: win as never, now: () => clock });
  return { doc, win, tick: (ms: number) => (clock += ms), calls: () => calls, stop };
}

test('coming back to the page asks again, once per return', () => {
  const s = setup();
  s.doc.dispatchEvent(new Event('visibilitychange')); // hidden: no
  assert.equal(s.calls(), 0);
  s.tick(60_000);
  s.doc.visibilityState = 'visible';
  s.doc.dispatchEvent(new Event('visibilitychange'));
  s.win.dispatchEvent(new Event('focus'));
  s.win.dispatchEvent(new Event('pageshow'));
  assert.equal(s.calls(), 1, 'one return fires several events, one refresh');
  s.tick(3000);
  s.win.dispatchEvent(new Event('online'));
  assert.equal(s.calls(), 2, 'the network returning later asks again');
});

test('after stop nothing fires', () => {
  const s = setup();
  s.stop();
  s.doc.visibilityState = 'visible';
  s.doc.dispatchEvent(new Event('visibilitychange'));
  s.win.dispatchEvent(new Event('focus'));
  assert.equal(s.calls(), 0);
});

test('the network coming back asks again even right after a return (that ask may have failed offline)', () => {
  const s = setup();
  s.tick(60_000);
  s.doc.visibilityState = 'visible';
  s.doc.dispatchEvent(new Event('visibilitychange'));
  s.tick(500);
  s.win.dispatchEvent(new Event('online'));
  assert.equal(s.calls(), 2);
  s.win.dispatchEvent(new Event('focus'));
  assert.equal(s.calls(), 2, 'a focus right after it is the same return');
});
