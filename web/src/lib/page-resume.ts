// "The page is back": the screen was locked or the app was in the
// background, the laptop slept, the network returned, or the window got
// the focus again. Server-sent events may have been lost meanwhile (iOS
// freezes the socket without an error), so whatever a client shows from
// such events — a session's work queue, its "running" — is asked again.
// Fires at most once per `minGapMs`, since one return brings several of
// these events at once; the network coming back always fires.

interface Targets {
  doc: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  win: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  now: () => number;
}

export function onPageResume(cb: () => void, minGapMs = 2000, t: Targets = { doc: document, win: window, now: Date.now }): () => void {
  let last = Number.NEGATIVE_INFINITY;
  const fire = () => {
    const now = t.now();
    if (now - last < minGapMs) return;
    last = now;
    cb();
  };
  const onVisible = () => {
    if (t.doc.visibilityState === 'visible') fire();
  };
  t.doc.addEventListener('visibilitychange', onVisible);
  t.win.addEventListener('pageshow', fire);
  // The network back: always ask, even right after a return. The ask at
  // that return may have failed while still offline.
  const onOnline = () => {
    last = t.now();
    cb();
  };
  t.win.addEventListener('online', onOnline);
  t.win.addEventListener('focus', fire);
  return () => {
    t.doc.removeEventListener('visibilitychange', onVisible);
    t.win.removeEventListener('pageshow', fire);
    t.win.removeEventListener('online', onOnline);
    t.win.removeEventListener('focus', fire);
  };
}
