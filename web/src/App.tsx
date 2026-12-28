// somora-web entry. Mounts the Desktop directly behind KeyGate (main.tsx,
// the login key), or one window alone when the address names one — no
// router beyond that (single-page desktop, all
// navigation happens through the window manager). The ChatProvider
// owns per-session SSE subscriptions + message state so multiple
// chat windows for different agents can stream independently
// without leaking events between sessions.

import { useEffect } from 'react';
import { ChatProvider } from './components/ChatProvider';
import { BrowserProvider } from './components/BrowserProvider';
import { Desktop } from './components/Desktop';
import { SingleWindow } from './components/SingleWindow';
import { parseSingleView } from './lib/mac-app';

// Document-level mouseup-capture handler for Markdown links in chat
// bubbles. We listen on `mouseup` rather than `click` because the
// real-world failure mode on 2026-05-14 (nova) was: mousedown +
// mouseup fired on the anchor as expected, but no click event ever
// followed — the browser had interpreted the gesture as a (cancelled)
// drag-start on the anchor (HTML's `<a>` is draggable by default),
// which silently suppresses the subsequent click. Per-anchor
// `draggable={false}` is also set in AssistantMarkdown to neutralize
// that path; this listener is the belt-and-suspenders fix that opens
// the link from `mouseup` directly, before any drag detection has a
// chance to interfere.
//
// Capture phase + `document` puts us at the very top of the dispatch
// order so we run before any component-tree handler. Narrowed to
// `<a target="_blank">` with http(s) href and primary-button
// unmodified release, so modifier-mouseups + non-blank anchors stay
// native.
function useGlobalMarkdownLinkOpener(): void {
  useEffect(() => {
    const handler = (event: MouseEvent) => {
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // Bail out if the user just finished selecting text. Without this
      // check we hijack every mouseup landing on a link — including the
      // release-after-drag that committed a selection across the link's
      // text. preventDefault + window.open would then dump the just-
      // selected text and pop a tab the user did not want. Report:
      // 2026-05-15_web-client-text-selection-broken.md
      const sel = window.getSelection?.();
      if (sel && sel.toString().length > 0) return;
      const target = event.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      const anchor = target.closest('a');
      if (!anchor) return;
      // FileView-bound anchors don't have target=_blank — they navigate
      // via the React onClick handler in AssistantMarkdown. Skip them
      // here so we don't double-fire or hijack the window-manager path.
      if (anchor.getAttribute('target') !== '_blank') return;
      const href = anchor.getAttribute('href');
      if (!href) return;
      if (!/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      event.stopPropagation();
      window.open(href, '_blank', 'noopener,noreferrer');
    };
    document.addEventListener('mouseup', handler, { capture: true });
    return () => document.removeEventListener('mouseup', handler, { capture: true });
  }, []);
}

// An address that asks for one window shows only that (lib/mac-app.ts).
const single = parseSingleView(window.location.search);
// A desktop window this version does not have (a Mac app newer than the
// server, or a window remembered from a newer one): said, not a desktop
// without the app's bridge.
const unknownPanel = !single && new URLSearchParams(window.location.search).get('view') === 'panel';

export default function App() {
  useGlobalMarkdownLinkOpener();
  return (
    <ChatProvider>
      <BrowserProvider>
        {unknownPanel ? (
          <div className="desktop single" data-testid="single-window">
            <div className="single-body">
              <div className="single-note">This window is not in this version of somora.</div>
            </div>
          </div>
        ) : single ? (
          <SingleWindow view={single} />
        ) : (
          <Desktop />
        )}
      </BrowserProvider>
    </ChatProvider>
  );
}
