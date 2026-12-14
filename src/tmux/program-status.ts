// What a coding agent says about itself (OSC 7501, the Program Status
// Protocol herdr took up in 3e31b84e): `ESC ] 7501 ; state=working|
// blocked|idle|done|error|clear : app=… : kind=permission|question|auth
// [: id=…] [: msg=base64]`, ended by BEL or ST. Codex sends it in any
// terminal (0.177: also its startup dialogs, as records with an id:
// startup/trust, startup/hooks, startup/update); Pi sends it when
// PI_PROGRAM_STATUS=1 (somora's tmux sessions set it). Claude Code asks
// the terminal first and gets no answer in tmux; OpenCode does not send.
//
// tmux keeps no trace of it on the screen (capture-pane drops it), so
// each pane gets a tap: `pipe-pane -O` hands the pane's output to a perl
// one-liner that writes only these records, one per line, to a small
// file next to the pane's host's home. A look reads its tail. perl reads
// whatever arrives (no waiting for a newline, which a full-screen TUI
// may not print for long) and keeps only the bytes of a sequence that
// is not complete yet.

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** The program a command line starts: `codex`, `pi`, `opencode`, past
 *  `env`, its options and VAR=value words, and a path in front. */
export function programOfCommand(command: string): string | undefined {
  const words = command.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  if (words[i] === 'env') {
    i += 1;
    while (words[i]?.startsWith('-')) {
      // -u NAME, -C DIR, -S STRING take the next word.
      i += /^(-[uCS]|--unset|--chdir|--split-string)$/.test(words[i]!) ? 2 : 1;
    }
  }
  while (words[i] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1;
  return words[i]?.split('/').pop() || undefined;
}

/** A session name as one safe file name part: no path separators, no
 *  dots (so never `..`), anything unusual written as %XX. */
export function safeName(name: string): string {
  return [...Buffer.from(name, 'utf8')]
    .map((b) => (/[A-Za-z0-9_-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).padStart(2, '0')}`))
    .join('');
}

const DIR = '"$HOME/.cache/somora-tmux"';

/** The records of one pane: `<session>.<pane id>.status`, so two panes
 *  of a session never share a file. As a shell word (expanded where the
 *  pane lives); `paneExpr` is the pane id there (`%12`). */
function paneFile(name: string, paneExpr: string): string {
  return `${DIR}/${safeName(name)}.${paneExpr}.status`;
}

/** The pane a look reads (the session's active pane), as a shell variable. */
function paneVar(name: string): string {
  return `somora_pane=$(tmux display-message -p -t ${shQuote(`=${name}:`)} '#{pane_id}' 2>/dev/null)`;
}

const TAP_PERL =
  '$|=1; my $b=""; while (sysread(STDIN, my $c, 65536)) { $b .= $c; ' +
  'while ($b =~ s/\\e\\]7501;([^\\a\\e]*)(?:\\a|\\e\\\\)//) { print "$1\\n" } ' +
  '$b = substr($b, -4096) if length($b) > 8192 }';

/** Shell commands that make sure the pane's tap runs: started only when
 *  the pane has no pipe yet (`pipe-pane -o` would toggle a running one
 *  off, and a plain `pipe-pane` replaces it). tmux fills in the pane id
 *  (#{pane_id}) in the tap's file name. Quiet when perl or tmux fail: a
 *  pane without the tap is read from its screen as before. */
export function armTapCommand(name: string): string {
  const t = shQuote(`=${name}:`);
  const inner = `perl -e ${shQuote(TAP_PERL)} >> "$HOME/.cache/somora-tmux/${safeName(name)}.#{pane_id}.status"`;
  return `{ [ "$(tmux display-message -p -t ${t} '#{pane_pipe}')" = 1 ] || { mkdir -p ${DIR} && tmux pipe-pane -O -t ${t} ${shQuote(inner)}; }; } >/dev/null 2>&1`;
}

/** The last records of the pane a look reads. Never fails: no file means
 *  no records (no tap yet, perl missing, a pipe of the person's own). */
export function readTapCommand(name: string): string {
  return `{ ${paneVar(name)}; tail -n 64 ${paneFile(name, '"$somora_pane"')} 2>/dev/null; } || true`;
}

/** Forget what an earlier program in the pane said (before starting an agent). */
export function resetTapCommand(name: string): string {
  return `{ ${paneVar(name)} && mkdir -p ${DIR} && : > ${paneFile(name, '"$somora_pane"')}; } >/dev/null 2>&1 || true`;
}

/** Remove the records of the session's panes, with the session. */
export function removeTapCommand(name: string): string {
  return `rm -f ${DIR}/${safeName(name)}.%*.status >/dev/null 2>&1 || true`;
}

export type ProgramState = 'working' | 'blocked' | 'idle';

export interface ProgramStatus {
  /** What the program says now: blocked when it, or any of its dialogs, waits for an answer. */
  state: ProgramState;
  /** The program's own name (codex, pi). */
  app?: string;
  /** What a blocked state waits for: permission, question, auth. */
  kind?: string;
  /** The dialog that blocks (startup/trust …), when it is one with an id. */
  id?: string;
}

interface Record_ {
  state: string;
  app?: string;
  kind?: string;
  id?: string;
}

function parseRecord(line: string): Record_ | null {
  if (line.length > 4096 || /[\u0000-\u001f]/.test(line)) return null;
  const out: Record<string, string> = {};
  for (const pair of line.split(':')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at).trim();
    if (key.length > 16) return null;
    out[key] = pair.slice(at + 1).trim();
  }
  if (!out.state) return null;
  return { state: out.state, ...(out.app ? { app: out.app } : {}), ...(out.kind ? { kind: out.kind } : {}), ...(out.id ? { id: out.id } : {}) };
}

const STATES: Record<string, ProgramState | 'clear'> = {
  working: 'working',
  blocked: 'blocked',
  idle: 'idle',
  done: 'idle',
  error: 'idle',
  clear: 'clear',
};

/** The program's state from its records, oldest first. Records with an
 *  id are dialogs of their own (herdr ignores them; here a blocked one
 *  counts, so a startup dialog is not taken for a ready prompt). Null
 *  when nothing (or a clear) stands. */
export function programStatusOf(lines: string[]): ProgramStatus | null {
  let root: Record_ | null = null;
  let app: string | undefined;
  const dialogs = new Map<string, Record_>();
  for (const raw of lines) {
    const r = parseRecord(raw.trim());
    if (!r) continue;
    const st = STATES[r.state];
    if (!st) continue;
    // Another program now: what the one before said no longer counts.
    if (r.app && app && r.app !== app) {
      root = null;
      dialogs.clear();
    }
    if (r.app) app = r.app;
    if (r.id) {
      if (st === 'clear') dialogs.delete(r.id);
      else dialogs.set(r.id, r);
    } else if (st === 'clear') {
      root = null;
    } else {
      root = r;
    }
  }
  const open = [...dialogs.values()].filter((d) => STATES[d.state] === 'blocked').at(-1);
  if (open) return { state: 'blocked', ...(app ? { app } : {}), ...(open.kind ? { kind: open.kind } : {}), ...(open.id ? { id: open.id } : {}) };
  if (!root) return null;
  const state = STATES[root.state] as ProgramState;
  return { state, ...(app ? { app } : {}), ...(state === 'blocked' && root.kind ? { kind: root.kind } : {}) };
}
