// Cutting text for a prompt without breaking a character.
//
// `s.slice(0, n)` counts UTF-16 code units. An emoji outside the Basic
// Multilingual Plane (🪟, 🧠, most new ones) is two units, a surrogate
// pair; a cut between them leaves a lone high surrogate. JSON.stringify
// writes that as `\ud83e`, and strict JSON decoders on the provider side
// reject the whole request ("no low surrogate in string"). The request
// then fails the same way on every retry and on every backup model —
// REM for one agent sat in that loop for two days (report 2026-12-21).

/** `s` cut to at most `n` code units, never inside a surrogate pair. */
export function cutText(s: string, n: number): string {
  if (s.length <= n) return s;
  let end = Math.max(0, n);
  const last = s.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** Like `cutText`, with `marker` appended when something was cut. */
export function cutWithMarker(s: string, n: number, marker: string): string {
  return s.length > n ? `${cutText(s, n)}${marker}` : s;
}
