// The size of a session somora created. An agent's state is read from its
// screen, so a small viewer must not shrink it (tools/tmux/local.ts
// fixWindowSize). A viewer may ask for more room, though: while a terminal
// that follows its own window is attached, the session grows with it and
// goes back when that terminal leaves.

/** What a coding agent gets at least. */
export const AGENT_WINDOW = { cols: 160, rows: 45 };
const MOST = 1000;
/** A window being dragged sends many sizes; the agent redraws for one. */
const SETTLE_MS = 150;

export interface ViewSize {
  cols: number;
  /** The window plus its status lines. */
  rows: number;
  statusRows: number;
}

/** tmux format for parseViewSize. */
export const VIEW_SIZE_FORMAT = '#{window_width} #{window_height} #{status}';

/** The client size that shows all of a window; null when tmux said nothing usable. */
export function parseViewSize(stdout: string): ViewSize | null {
  const [w, h, status] = stdout.trim().split(' ');
  const cols = Number(w);
  const rows = Number(h);
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 2 || rows < 2) return null;
  // status: on, off, or the number of status lines (2 to 5).
  const statusRows = status === 'off' ? 0 : status === 'on' ? 1 : Number(status) || 1;
  return { cols, rows: rows + statusRows, statusRows };
}

/** Which session is meant: one started anew under the name is another. */
export interface SessionIdentity {
  sessionId?: string | null;
  createdEpoch: number | null;
}

/** Shell command that gives every window of the session this size (the
 *  viewer may switch between them). Fails without touching anything when
 *  the name leads to another session by now. `tmux`: how to call it there. */
export function resizeCommand(tmux: string, name: string, is: SessionIdentity, cols: number, rows: number): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const want = `${is.sessionId ?? ''} ${is.createdEpoch ?? ''}`;
  const fmt = `${is.sessionId ? '#{session_id}' : ''} ${is.createdEpoch === null ? '' : '#{session_created}'}`;
  return (
    `[ "$(${tmux} display-message -p -t ${q(`=${name}:`)} ${q(fmt)} 2>/dev/null)" = ${q(want)} ] || exit 3; ` +
    `for w in $(${tmux} list-windows -t ${q(`=${name}`)} -F '#{window_id}'); do ${tmux} resize-window -t "$w" -x ${cols} -y ${rows} || exit 1; done`
  );
}

const growing = new Map<string, GrowingWindow>();

/** One session growing with the viewer attached to it. */
export class GrowingWindow {
  private timer: NodeJS.Timeout | null = null;
  private last: Promise<void> = Promise.resolve();
  /** What the session has; null after a resize that failed. */
  private now: { cols: number; rows: number } | null = { ...AGENT_WINDOW };
  private ended = false;

  constructor(
    private readonly key: string,
    private readonly statusRows: number,
    /** Gives the session this size; false or a throw: not done. */
    private readonly set: (cols: number, rows: number) => Promise<boolean>,
    private readonly retryMs = 5_000,
  ) {
    growing.set(key, this);
  }

  /** The viewer's terminal has this size now. */
  viewer(cols: number, rows: number): void {
    if (this.ended) return;
    if (this.timer) clearTimeout(this.timer);
    const fit = (n: number, least: number) => Math.min(MOST, Math.max(least, Math.floor(n)));
    this.timer = setTimeout(() => void this.apply(fit(cols, AGENT_WINDOW.cols), fit(rows - this.statusRows, AGENT_WINDOW.rows)), SETTLE_MS);
  }

  /** The viewer is gone, or another one comes: back to the agent's size.
   *  Resolves once that was tried. */
  async release(): Promise<void> {
    if (!this.ended) {
      this.ended = true;
      if (this.timer) clearTimeout(this.timer);
      void this.reset(2);
    }
    await this.last;
  }

  /** Found under its key until it is done: the next viewer waits for it.
   *  A connection that just broke gets two more tries, unless the session
   *  has a new viewer by then. */
  private async reset(retries: number): Promise<void> {
    await this.apply(AGENT_WINDOW.cols, AGENT_WINDOW.rows);
    if (growing.get(this.key) !== this) return;
    if (this.now || retries === 0) growing.delete(this.key);
    else setTimeout(() => growing.get(this.key) === this && void this.reset(retries - 1), this.retryMs).unref();
  }

  private apply(cols: number, rows: number): Promise<void> {
    this.last = this.last.then(async () => {
      if (cols === this.now?.cols && rows === this.now.rows) return;
      this.now = (await this.set(cols, rows).catch(() => false)) ? { cols, rows } : null;
    });
    return this.last;
  }
}

/** Before a viewer attaches: the one it replaces no longer sets the size. */
export async function releaseWindow(key: string): Promise<void> {
  await growing.get(key)?.release();
}
