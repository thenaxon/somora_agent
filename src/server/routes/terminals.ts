// Moved unchanged from src/server/index.ts, which calls registerTerminalRoutes()
// where these routes stood, so the registration order is the same.
// Names index.ts shares come in through `routeDeps`; TERMINAL_WS_DEAD_MS, TERMINAL_WS_PING_MS are read from it
// per request (index.ts sets them up later or changes them).

import type { Hono } from 'hono';
import type * as Server from '../index.ts';
import { listTmuxSessions } from '../../tmux/list.ts';
import { getTmuxOrigin } from '../../tmux/origin-store.ts';
import { attachRemoteTmux, listRemoteTmuxSessions, remoteFullViewSize, remoteResizeWindow } from '../../tmux/remote-sessions.ts';
import { GrowingWindow, parseViewSize, releaseWindow, resizeCommand, VIEW_SIZE_FORMAT, type SessionIdentity, type ViewSize } from '../../tmux/window-size.ts';
import { clientHub } from '../../clients/hub.ts';
import { personMachine } from '../../machines/index.ts';
import { terminalCommand, terminalTargets } from '../../machines/person-shell.ts';
import { getFreshConfig } from '../../config/loader.ts';
import { logger } from '../logger.ts';
import { config } from '../server-state.ts';
import { upgradeWebSocket } from '@hono/node-server';
import type { WSContext } from 'hono/ws';
import { homedir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

/** The client size that shows all of a session. null when tmux cannot say. */
async function fullViewSize(session: string): Promise<ViewSize | null> {
  try {
    const { stdout } = await execFileP('tmux', ['display-message', '-p', '-t', `=${session}:`, VIEW_SIZE_FORMAT], { timeout: 3_000 });
    return parseViewSize(stdout);
  } catch {
    return null;
  }
}

const resizeWindow = (session: string, is: SessionIdentity, cols: number, rows: number) =>
  execFileP('sh', ['-c', resizeCommand('tmux', session, is, cols, rows)], { timeout: 3_000 }).then(() => true);

export interface TerminalRoutesDeps {
  readonly TERMINAL_WS_DEAD_MS: typeof Server.TERMINAL_WS_DEAD_MS;
  readonly TERMINAL_WS_PING_MS: typeof Server.TERMINAL_WS_PING_MS;
}

export function registerTerminalRoutes(app: Hono, routeDeps: TerminalRoutesDeps): void {
  // Tmux session listing for the web tmux-app. Joins live `tmux ls`
  // output with somora's origin store. Empty list when no tmux server
  // is running — that's a normal state, not an error.
  // Sessions somora started on SSH resources come along with `target`;
  // a resource that cannot be asked right now is named in `unreachable`.
  app.get('/tmux/sessions', async (c) => {
    const [local, remote] = await Promise.all([listTmuxSessions(), listRemoteTmuxSessions()]);
    return c.json({ sessions: [...local, ...remote.sessions], unreachable: remote.unreachable });
  });

  interface PtyWsBag {
    __pty?: { write(s: string): void; resize(cols: number, rows: number): void; kill(): void };
    __hbTimer?: ReturnType<typeof setInterval>;
    __lastSeenAt?: number;
    /** onClose ran: a PTY started after it (onOpen awaits an import or
     *  the tmux list first) is killed at once instead of living on with
     *  its heartbeat (Fable review 2026-11-10 Nr. 26). */
    __closed?: boolean;
    /** The client's size, when it arrived before the PTY was there
     *  (onOpen awaits an import or the tmux list first): applied once
     *  the PTY starts. Dropping it left the view at 80x24 for good —
     *  the client only sends again when its window changes. */
    __size?: { cols: number; rows: number };
    /** The session grows with this client's window (`grow=1`). */
    __grow?: GrowingWindow;
  }

  /** The client's terminal has this size now. */
  function resizeTerminal(raw: PtyWsBag, cols: number, rows: number): void {
    raw.__pty?.resize(cols, rows);
    raw.__grow?.viewer(cols, rows);
  }

  /** Remember a resize that came before the PTY. */
  function stashEarlySize(raw: PtyWsBag | undefined, data: unknown): void {
    if (!raw || typeof data !== 'string') return;
    try {
      const msg = JSON.parse(data) as { type?: string; cols?: number; rows?: number };
      if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
        raw.__size = { cols: Math.max(2, msg.cols), rows: Math.max(2, msg.rows) };
      }
    } catch {
      /* not a control frame */
    }
  }

  /** Give a just-started PTY the size its client sent before it existed. */
  function applyEarlySize(raw: PtyWsBag): void {
    if (raw.__size) resizeTerminal(raw, raw.__size.cols, raw.__size.rows);
  }

  function armTerminalHeartbeat(
    ws: { send(d: string): void; close(code?: number, reason?: string): void; raw?: unknown },
    bag: PtyWsBag,
    label: string,
  ): void {
    bag.__lastSeenAt = Date.now();
    bag.__hbTimer = setInterval(() => {
      const idle = Date.now() - (bag.__lastSeenAt ?? 0);
      if (idle > routeDeps.TERMINAL_WS_DEAD_MS) {
        logger.info({ msg: `${label}.heartbeat_timeout`, idleMs: idle });
        try {
          ws.close(4000, 'heartbeat timeout');
        } catch {
          /* already closed */
        }
        // close() needs the peer to answer the closing handshake — a dead
        // peer never does. terminate() drops the socket immediately and
        // fires onClose locally (kills the PTY, clears this timer).
        try {
          (ws.raw as { terminate?: () => void } | undefined)?.terminate?.();
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        ws.send('{"type":"ping"}');
      } catch {
        /* socket closed */
      }
    }, routeDeps.TERMINAL_WS_PING_MS);
  }

  /** A close reason may hold 123 bytes; a longer one makes close() throw. */
  function closeWith(ws: WSContext, code: number, reason: string): void {
    const b = Buffer.from(reason);
    try {
      ws.close(code, b.length <= 120 ? reason : b.subarray(0, 120).toString().replace(/\uFFFD$/, ''));
    } catch {
      /* already closed */
    }
  }

  /** The machine may be off, asleep or without a network: worth another
   *  try. A refused key or login stays refused, and asking again and
   *  again could get this server locked out there. */
  function isOutOfReach(err: unknown): boolean {
    const e = err as { level?: string; code?: unknown };
    return e.level === 'client-socket' || e.level === 'client-timeout' || (typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code));
  }

  /** The person's login shell on a resource. Like the local one it lives
   *  as long as the window: a connection that breaks takes it along, and
   *  the client gets a new one (4001) once the machine is back. */
  async function openRemoteShell(ws: WSContext, target: string): Promise<void> {
    try {
      const resource = (await getFreshConfig()).resources[target];
      const machine = await personMachine(target);
      if (!machine || !resource) {
        closeWith(ws, 1008, `there is no resource '${target}' to open a terminal on`);
        return;
      }
      const raw = ws.raw as PtyWsBag | undefined;
      if (raw?.__closed) return;
      const term = await machine.openTerminal(await terminalCommand(machine, resource.workspace), 'shell', {
        onData: (d) => {
          try {
            ws.send(new Uint8Array(d));
          } catch {
            /* socket closed mid-write */
          }
        },
        onExit: (reason, lost) => closeWith(ws, lost ? 4001 : 1000, reason),
      });
      if (!raw) return;
      if (raw.__closed) {
        term.kill();
        return;
      }
      raw.__pty = term;
      applyEarlySize(raw);
      armTerminalHeartbeat(ws, raw, 'terminal.attach');
      logger.info({ msg: 'terminal.attach.open', target });
    } catch (err) {
      logger.error({ msg: 'terminal.attach.remote_failed', target, err: (err as Error).message });
      closeWith(ws, isOutOfReach(err) ? 4002 : 1011, `${target}: ${(err as Error).message}`);
    }
  }

  // Where a terminal can be opened besides this machine.
  app.get('/terminal/targets', async (c) => c.json({ targets: await terminalTargets(async () => (await clientHub()?.list()) ?? []) }));

  // Plain shell terminal: WebSocket bridge to a fresh `$SHELL` PTY
  // rooted in the configured workspace (`config.workspace.default`,
  // usually `~/somoraworkspace`). One terminal per WS connection —
  // closing the WS kills the shell, opening multiple windows gets you
  // multiple independent shells. No session-id concept; nothing
  // persistent to attach to. With `target`, a shell on that resource.
  app.get(
    '/terminal/attach',
    upgradeWebSocket((c) => {
      const target = c.req.query('target') ?? '';
      return {
        async onOpen(_evt, ws) {
          if (target && target !== 'local') {
            await openRemoteShell(ws, target);
            return;
          }
          try {
            const pty = await import('node-pty');
            const shell = process.env.SHELL || '/bin/bash';
            const cwdRaw = config.workspace.default;
            const cwd = cwdRaw.startsWith('~/')
              ? resolvePath(homedir(), cwdRaw.slice(2))
              : resolvePath(cwdRaw);
            const term = pty.spawn(shell, [], {
              name: 'xterm-256color',
              cols: 80,
              rows: 24,
              cwd,
              env: { ...process.env, TERM: 'xterm-256color' },
            });
            term.onData((data: string) => {
              try {
                ws.send(Buffer.from(data, 'utf8'));
              } catch {
                /* socket closed */
              }
            });
            term.onExit(({ exitCode }) => {
              try {
                ws.close(1000, `shell exited (${exitCode})`);
              } catch {
                /* ignore */
              }
            });
            const raw = ws.raw as PtyWsBag | undefined;
            if (raw) {
              if (raw.__closed) {
                term.kill();
                return;
              }
              raw.__pty = term;
              applyEarlySize(raw);
              armTerminalHeartbeat(ws, raw, 'terminal.attach');
            }
            logger.info({ msg: 'terminal.attach.open', shell, cwd });
          } catch (err) {
            logger.error({
              msg: 'terminal.attach.spawn_failed',
              err: (err as Error).message,
            });
            ws.close(1011, `failed to spawn shell: ${(err as Error).message}`);
          }
        },
        onMessage(evt, ws) {
          const raw = ws.raw as PtyWsBag | undefined;
          if (raw) raw.__lastSeenAt = Date.now();
          const term = raw?.__pty;
          if (!term) {
            stashEarlySize(raw, evt.data);
            return;
          }
          const data = evt.data;
          if (typeof data === 'string') {
            // Text frame = control message (JSON): resize, or the pong
            // reply to our heartbeat ping (liveness stamped above).
            try {
              const msg = JSON.parse(data) as { type?: string; cols?: number; rows?: number };
              if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
                term.resize(Math.max(2, msg.cols), Math.max(2, msg.rows));
              }
            } catch {
              /* ignore */
            }
          } else if (data instanceof ArrayBuffer) {
            term.write(Buffer.from(data).toString('utf8'));
          } else if (data instanceof Uint8Array) {
            term.write(Buffer.from(data).toString('utf8'));
          } else if (Buffer.isBuffer(data)) {
            term.write((data as Buffer).toString('utf8'));
          }
        },
        onClose(_evt, ws) {
          const raw = ws.raw as PtyWsBag | undefined;
          if (raw) raw.__closed = true;
          if (raw?.__hbTimer) clearInterval(raw.__hbTimer);
          try {
            raw?.__pty?.kill();
          } catch {
            /* already dead */
          }
          logger.info({ msg: 'terminal.attach.close' });
        },
      };
    }),
  );

  /** Attach to a session somora started on an SSH resource: `tmux attach`
   *  in an SSH PTY on the resource's pooled connection. Only sessions with
   *  an origin there, the same rules as locally (its own size kept). */
  async function openRemote(
    ws: WSContext,
    target: string,
    session: string,
    grow: boolean,
  ): Promise<void> {
    const close = (code: number, reason: string) => closeWith(ws, code, reason);
    // Any name config.yaml allows; the origin check below only passes
    // for a resource somora started a session on.
    if (target.length > 256 || /[\x00-\x1f]/.test(target)) {
      close(1008, 'invalid target');
      return;
    }
    if (!getTmuxOrigin(session, target)) {
      close(1008, `only tmux sessions somora started on ${target} can be opened here`);
      return;
    }
    const listing = await listRemoteTmuxSessions({ fresh: true, target });
    const found = listing.sessions.find((s) => s.name === session);
    if (!found) {
      const why = listing.unreachable[0]?.error;
      // A resource that does not answer may answer soon (4002: the client
      // keeps trying); a session that is not there is final.
      if (why) close(4002, `${target}: ${why}`);
      else close(1008, `tmux session '${session}' not found on ${target}`);
      return;
    }
    const key = `${target}\0${session}`;
    await releaseWindow(key);
    const fixedSize = await remoteFullViewSize(target, session);
    // Closed while asking: attaching now would only detach the viewers
    // the session has (attach -d) for a window that is gone.
    const bag = ws.raw as PtyWsBag | undefined;
    if (bag?.__closed) return;
    try {
      const expect = found.sessionId ? { sessionId: found.sessionId, createdEpoch: found.createdEpoch } : null;
      const term = await attachRemoteTmux(target, session, expect, {
        onData: (d) => {
          try {
            ws.send(new Uint8Array(d));
          } catch {
            /* socket closed mid-write */
          }
        },
        // A lost SSH channel is not the session ending: 4001 lets the
        // client attach again (1000 would leave the window closed).
        onExit: (reason, lost) => {
          try {
            close(lost ? 4001 : 1000, reason);
          } catch {
            /* ignore */
          }
        },
      });
      try {
        ws.send(
          JSON.stringify({
            type: 'attached',
            sessionId: found.sessionId ?? null,
            createdEpoch: found.createdEpoch,
            target,
            ...(fixedSize ? { fixedCols: fixedSize.cols, fixedRows: fixedSize.rows } : {}),
          }),
        );
      } catch {
        /* socket closed mid-write */
      }
      const raw = ws.raw as PtyWsBag | undefined;
      if (raw) {
        if (raw.__closed) {
          term.kill();
          return;
        }
        raw.__pty = term;
        if (grow) raw.__grow = new GrowingWindow(key, fixedSize?.statusRows ?? 1, (cols, rows) => remoteResizeWindow(target, session, found, cols, rows));
        applyEarlySize(raw);
        armTerminalHeartbeat(ws, raw, 'tmux.attach');
      }
      logger.info({ msg: 'tmux.attach.open', session, target });
    } catch (err) {
      logger.error({ msg: 'tmux.attach.remote_failed', session, target, err: (err as Error).message });
      close(4002, `failed to attach on ${target}: ${(err as Error).message}`);
    }
  }

  // Tmux attach: WebSocket bridge to a `tmux attach-session -d -t <name>`
  // PTY. Bidirectional binary frames carry tmux's terminal stream;
  // text frames carry control messages (resize). With `target`, a session
  // somora started on that SSH resource (openRemote above).
  //
  // Flow:
  //   1. Client opens WSS .../tmux/attach?session=<name>
  //   2. Server spawns `tmux attach-session -d -t <name>` in a PTY
  //      sized 80×24 (refined immediately by the first resize msg)
  //   3. PTY stdout → WS binary frames
  //   4. WS binary frames → PTY stdin
  //   5. WS text frames "{type:'resize',cols,rows}" → PTY resize
  //   6. PTY exit → WS close, or WS close → kill PTY
  app.get(
    '/tmux/attach',
    upgradeWebSocket((c) => {
      const session = c.req.query('session') ?? '';
      const target = c.req.query('target') ?? '';
      const grow = c.req.query('grow') === '1';
      return {
        async onOpen(_evt, ws) {
          if (!session || !/^[A-Za-z0-9_./-]+$/.test(session)) {
            ws.close(1008, 'invalid session name');
            return;
          }
          if (target && target !== 'local') {
            await openRemote(ws, target, session, grow);
            return;
          }
          const sessions = await listTmuxSessions();
          const found = sessions.find((s) => s.name === session);
          if (!found) {
            ws.close(1008, `tmux session '${session}' not found`);
            return;
          }
          // A session somora created keeps its own size; the viewer shows
          // all of it (scaled to fit) instead of a cut-out.
          const own = Boolean(getTmuxOrigin(session));
          const key = `\0${session}`;
          await releaseWindow(key);
          const fixedSize = own ? await fullViewSize(session) : null;
          try {
            const pty = await import('node-pty');
            const term = pty.spawn(
              'tmux',
              // A session somora created holds a coding agent whose screen
              // is read: a viewer must not change its size. -f ignore-size
              // (tmux 3.2+) keeps typing and scrolling, only the size is
              // the session's own. A session made by hand follows the
              // viewer as before.
              own
                ? ['attach-session', '-d', '-f', 'ignore-size', '-t', session]
                : ['attach-session', '-d', '-t', session],
              {
                name: 'xterm-256color',
                cols: 80,
                rows: 24,
                cwd: process.env.HOME,
                env: { ...process.env, TERM: 'xterm-256color' },
              },
            );
            // Which session this is: a client that sees it end can tell a
            // session started anew under the same name (new id) from the
            // same one taken over by another client.
            try {
              ws.send(
                JSON.stringify({
                  type: 'attached',
                  sessionId: found.sessionId ?? null,
                  createdEpoch: found.createdEpoch,
                  // Show exactly this many columns and rows (the window plus
                  // its status line); absent: follow the viewer's size.
                  ...(fixedSize ? { fixedCols: fixedSize.cols, fixedRows: fixedSize.rows } : {}),
                }),
              );
            } catch {
              /* socket closed mid-write */
            }
            // PTY → WS. node-pty data is a string; we send as binary so
            // xterm.js decodes the bytes verbatim (tmux emits UTF-8).
            term.onData((data: string) => {
              try {
                ws.send(Buffer.from(data, 'utf8'));
              } catch {
                /* socket closed mid-write */
              }
            });
            term.onExit(({ exitCode }) => {
              try {
                ws.close(1000, `tmux exited (${exitCode})`);
              } catch {
                /* ignore */
              }
            });
            // Stash the term on the raw ws so onMessage / onClose can
            // reach it — WSContext.raw is the underlying node `ws`
            // instance (via @hono/node-server). Hand-rolled property
            // bag because hono's WSContext doesn't expose its own
            // closure scope.
            const raw = ws.raw as PtyWsBag | undefined;
            if (raw) {
              if (raw.__closed) {
                term.kill();
                return;
              }
              raw.__pty = term;
              if (own && grow) raw.__grow = new GrowingWindow(key, fixedSize?.statusRows ?? 1, (cols, rows) => resizeWindow(session, found, cols, rows));
              applyEarlySize(raw);
              armTerminalHeartbeat(ws, raw, 'tmux.attach');
            }
            logger.info({ msg: 'tmux.attach.open', session });
          } catch (err) {
            logger.error({
              msg: 'tmux.attach.spawn_failed',
              session,
              err: (err as Error).message,
            });
            ws.close(1011, `failed to spawn tmux: ${(err as Error).message}`);
          }
        },
        onMessage(evt, ws) {
          const raw = ws.raw as PtyWsBag | undefined;
          if (raw) raw.__lastSeenAt = Date.now();
          const term = raw?.__pty;
          if (!term) {
            stashEarlySize(raw, evt.data);
            return;
          }
          const data = evt.data;
          if (typeof data === 'string') {
            // Text frame = control message (JSON): resize, or the pong
            // reply to our heartbeat ping (liveness stamped above).
            try {
              const msg = JSON.parse(data) as { type?: string; cols?: number; rows?: number };
              if (msg.type === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') {
                resizeTerminal(raw, Math.max(2, msg.cols), Math.max(2, msg.rows));
              }
            } catch {
              // unparseable text → ignore; binary path handles real input
            }
          } else if (data instanceof ArrayBuffer) {
            term.write(Buffer.from(data).toString('utf8'));
          } else if (data instanceof Uint8Array) {
            term.write(Buffer.from(data).toString('utf8'));
          } else if (Buffer.isBuffer(data)) {
            term.write((data as Buffer).toString('utf8'));
          }
        },
        onClose(_evt, ws) {
          const raw = ws.raw as PtyWsBag | undefined;
          if (raw) raw.__closed = true;
          if (raw?.__hbTimer) clearInterval(raw.__hbTimer);
          void raw?.__grow?.release();
          try {
            raw?.__pty?.kill();
          } catch {
            /* already dead */
          }
          logger.info({ msg: 'tmux.attach.close', session });
        },
      };
    }),
  );
}
