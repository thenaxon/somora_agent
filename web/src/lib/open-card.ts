// "Open card" from anywhere in the web client (an inbox notice links to
// `somora:card/<project>/<id>`): the desktop opens the Projects window,
// which shows the card on its board. The request is kept until the
// window takes it, so it also works when the window opens only now.

export const OPEN_CARD_EVENT = 'somora:open-card';

export interface OpenCardRequest {
  project: string;
  id: string;
  seq: number;
}

let pending: OpenCardRequest | null = null;
let seq = 0;

/** `somora:card/home-cinema/HC-12` → its project and id, else null. */
export function parseCardUrl(url: string): { project: string; id: string } | null {
  // The server's grammar: slugs /^[a-z0-9_-]+$/ (src/projects/types.ts), ids PREFIX-N.
  const m = /^somora:card\/([a-z0-9_-]+)\/([A-Z][A-Z0-9]{0,5}-[1-9][0-9]{0,5})$/.exec(url);
  return m ? { project: m[1]!, id: m[2]! } : null;
}

export function requestOpenCard(project: string, id: string): void {
  pending = { project, id, seq: ++seq };
  window.dispatchEvent(new CustomEvent(OPEN_CARD_EVENT, { detail: pending }));
}

/** The request the Projects window has not shown yet; taking it clears it. */
export function takeOpenCardRequest(): OpenCardRequest | null {
  const r = pending;
  pending = null;
  return r;
}
