// Is this tmux's way of saying that no tmux server runs?
//
// Two forms: "no server running on <socket>" when the socket file is there
// but nobody listens, and — when the socket file is missing, as after a
// restart of the machine — "error connecting to <socket> (No such file or
// directory)". Both mean "no sessions", not a failure. Any other reason
// to fail connecting (Permission denied, …) is a real error and stays one.
// tmux sets only LC_CTYPE from the locale, so the system's words for the
// error stay English whatever language the machine speaks.

export function isNoTmuxServer(text: string): boolean {
  return /no server running|no sessions/i.test(text) || /error connecting to .*\(No such file or directory\)/i.test(text);
}
