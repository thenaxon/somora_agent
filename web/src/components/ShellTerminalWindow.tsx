// xterm.js attached to a fresh `$SHELL` PTY via /terminal/attach: in the
// somora workspace, or on a resource. One terminal per window — open
// multiple windows for parallel shells. Closing the window kills
// the shell.

import { XTermBridge } from './XTermBridge';

export function ShellTerminalWindow({ target }: { target?: string }) {
  return <XTermBridge attachPath={`/terminal/attach${target ? `?target=${encodeURIComponent(target)}` : ''}`} busyLabel={target ? `shell on ${target}` : 'shell'} />;
}
