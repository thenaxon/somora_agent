// Is this tmux's way of saying that no tmux server runs?
//
// Two forms: "no server running on <socket>" when the socket file is there
// but nobody listens, and — when the socket file is missing, as after a
// restart of the machine — "error connecting to <socket> (No such file or
// directory)". Both mean "no sessions", not a failure. Any other reason
// to fail connecting (Permission denied, …) is a real error and stays one.
// tmux sets only LC_CTYPE from the locale, so the system's words for the
// error stay English whatever language the machine speaks.
//
// A missing socket file can also mean that a cleaner of /tmp removed it
// while the server runs on (macOS clears files not used for three days).
// Its sessions are still there, so the callers ask `TMUX_RUNS` first.

const MISSING_SOCKET = /error connecting to .*\(No such file or directory\)/i;

export function isNoTmuxServer(text: string): boolean {
  return /no server running|no sessions/i.test(text) || MISSING_SOCKET.test(text);
}

export function isMissingSocket(text: string): boolean {
  return MISSING_SOCKET.test(text);
}

/** Exits 0 when a tmux of this user runs. The server is "tmux: server" on
 *  Linux and "tmux" on macOS, so no exact match. */
export const TMUX_RUNS = 'pgrep -u "$(id -u)" tmux >/dev/null';

export const SOCKET_GONE = 'tmux runs, but its socket file is gone (a cleaner of /tmp may have removed it). `pkill -USR1 -u "$(id -u)" tmux` makes it again';
