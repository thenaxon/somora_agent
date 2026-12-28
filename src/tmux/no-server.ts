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
// Its sessions are still there, so the callers ask `TMUX_SERVERS` first
// and count the sessions gone only when no tmux server runs at all.

const MISSING_SOCKET = /error connecting to .*\(No such file or directory\)/i;

export function isNoTmuxServer(text: string): boolean {
  return /no server running|no sessions/i.test(text) || MISSING_SOCKET.test(text);
}

export function isMissingSocket(text: string): boolean {
  return MISSING_SOCKET.test(text);
}

/** The tmux servers of this user, by pid, after `tmux-servers:`. Servers
 *  only, not clients or other programs: "tmux: server" on Linux, a "tmux"
 *  whose parent is 1 on macOS (both measured 2026-12-28). */
//  pgrep exits 1 for no match and 2 or more (127: none there) when it
//  failed: then nothing is printed, and the check counts as unanswered.
export const TMUX_SERVERS = `p=$(pgrep -u "$(id -u)" -x 'tmux: server'); a=$?; if [ $a -eq 1 ]; then p=$(pgrep -u "$(id -u)" -P 1 -x tmux); a=$?; fi; if [ $a -le 1 ]; then echo "tmux-servers:$(echo $p)"; fi`;

/** The pids, [] for none, null when the check did not answer. */
export function parseTmuxServers(stdout: string): number[] | null {
  const m = /^tmux-servers:([\d ]*)$/m.exec(stdout);
  if (!m) return null;
  return m[1]!.trim() ? m[1]!.trim().split(/\s+/).map(Number) : [];
}

/** Why the sessions are not counted gone, for the person or the agent. */
export function socketGoneText(servers: number[] | null): string {
  if (servers === null) return 'the tmux socket file is missing, and whether tmux still runs could not be checked';
  if (servers.length === 1) return `the tmux socket file is missing, but a tmux server runs (pid ${servers[0]}): either it uses another socket, or a cleaner of /tmp removed this one, and then \`kill -USR1 ${servers[0]}\` makes it again`;
  return `the tmux socket file is missing, but tmux servers run (pids ${servers.join(', ')}): either they use other sockets, or a cleaner of /tmp removed this one, and then \`kill -USR1 <pid>\` with the pid of the server that used it makes it again`;
}
