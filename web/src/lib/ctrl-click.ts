// Ctrl+click on a Mac opens the context menu — and WebKit (Safari, the
// Mac app's web view) still sends a plain `click` after it, even when the
// `contextmenu` handler called preventDefault. Chrome and Firefox do not.
// On a desktop tile that click opened the agent's main chat behind the
// menu (2026-12-21 report). The layers that own tiles note every
// context menu and swallow a ctrl-click that follows it right away.
//
// Keyed on `ctrlKey` instead of "the next click": a real right click
// sends no click afterwards, so a flag would eat the next normal click;
// on Linux and Windows ctrl+click opens no menu and stays a click.

const WINDOW_MS = 1000;
let lastMenuAt = 0;

/** Call from `onContextMenuCapture` of a layer with tiles or rows. */
export function noteContextMenu(now = Date.now()): void {
  lastMenuAt = now;
}

/** True for the click WebKit sends after a ctrl+click context menu. */
export function isClickAfterContextMenu(e: { ctrlKey: boolean }, now = Date.now()): boolean {
  return e.ctrlKey && now - lastMenuAt < WINDOW_MS;
}

/** `onClickCapture` for such a layer. */
export function swallowClickAfterContextMenu(e: { ctrlKey: boolean; preventDefault(): void; stopPropagation(): void }): void {
  if (!isClickAfterContextMenu(e)) return;
  e.preventDefault();
  e.stopPropagation();
}
