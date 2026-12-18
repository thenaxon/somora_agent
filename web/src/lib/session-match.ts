/**
 * The same conversation under two spellings: the sessions list opens a
 * window with the canonical id (`20260923-130655_cockpit-final-0923`),
 * `/session <slug>` typed into a window stores the slug
 * (`cockpit-final-0923`), and `main` is both. One window per session
 * means comparing both ways (2026-09-23: the same session was open in
 * two windows, sharing one stream).
 */
export function sameSession(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.endsWith(`_${b}`) || b.endsWith(`_${a}`);
}
