// The card of an open question is the last thing in the conversation,
// right above the input, and scrolls with it: nothing is covered and what
// is written meanwhile stands above it (2026-12-20 and 2026-12-21
// reports). While it is out of sight a hint leads back to it. Shared by
// the desktop and the phone client; no React in here.

/** Where the card is when it is out of sight. */
export type CardAway = 'above' | 'below' | null;

/** Tells whenever the card leaves the visible part of its scroller or
 *  comes back. Returns how to stop. */
export function watchCard(scroller: Element, card: Element, onChange: (away: CardAway) => void): () => void {
  const observer = new IntersectionObserver(
    (entries) => {
      const last = entries[entries.length - 1]!;
      if (last.isIntersecting) return onChange(null);
      onChange(last.boundingClientRect.top < scroller.getBoundingClientRect().top ? 'above' : 'below');
    },
    // A strip of a few pixels is not a card one can see.
    { root: scroller, rootMargin: '-24px 0px -24px 0px' },
  );
  observer.observe(card);
  return () => observer.disconnect();
}

/** The call that asked exactly this, the latest one: its row waits
 *  while the card is open. None for a question that is no call in the
 *  history (an external agent, Codex). */
export function askingMessage<M extends { id: string }>(messages: readonly M[], question: string | null, askedBy: (m: M) => string | undefined): string | null {
  if (!question) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) if (askedBy(messages[i]!) === question) return messages[i]!.id;
  return null;
}
