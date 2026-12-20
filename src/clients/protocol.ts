// What goes over the line between somora and the app on a paired machine.
// The same language is spoken twice: by
// the server to the app, and by a tool process of its own to the server,
// which hands it on.
//
// Text frames are JSON, `t` names the kind; binary frames carry data:
// four bytes operation number (big endian), one byte channel, the rest is
// the data. Many operations run at once; each has a number, given by the
// side that opens it.

/** Both sides must speak the same. The app says so in its hello. */
export const PROTOCOL = 1;
export const PING_MS = 25_000;
/** Two missed pings. */
export const DEAD_MS = 60_000;
/** Larger data goes in pieces of this size, so that a download does not
 *  hold up a terminal. */
export const PIECE = 64 * 1024;

export const CHANNEL = { input: 0, output: 1, errors: 2 } as const;

/** What agents may do, set on that machine. */
export type Allows = 'nothing' | 'files' | 'files and commands';
export const ALLOWS: readonly Allows[] = ['nothing', 'files', 'files and commands'];

/** What the app says about its machine when it connects. */
export interface Hello {
  t: 'hello';
  protocol: number;
  app: string;
  allows: Allows;
  paused: boolean;
  home: string;
  user: string;
  host: string;
  os: string;
  programs: string[];
  /** Its public SSH host keys, base64 as in /etc/ssh/*.pub. */
  hostKeys: string[];
  /** Agents may also see and use its windows: true allowed, false it
   *  could but is not allowed, absent the app is too old for it. Beside
   *  `allows`, so that a server of before knows the hello all the same. */
  screen?: boolean;
}

/** One operation, as asked for. Who asks is named for the person's eyes. */
export interface Request {
  op: 'info' | 'stat' | 'realpath' | 'list' | 'read' | 'write' | 'mkdir' | 'search' | 'run' | 'job-start' | 'job-status' | 'job-log' | 'job-kill' | 'screen';
  agent: string;
  session?: string;
  [param: string]: unknown;
}

export type ToPeer =
  | ({ t: 'open'; id: number; client?: string } & Request)
  /** All input is sent. */
  | { t: 'end'; id: number }
  | { t: 'resize'; id: number; cols: number; rows: number }
  | { t: 'cancel'; id: number };

export type FromPeer =
  | { t: 'done'; id: number; result: unknown }
  | { t: 'fail'; id: number; code: string; message?: string; lastSeen?: string };

export function encodeData(id: number, channel: number, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(5 + data.byteLength);
  out.writeUInt32BE(id, 0);
  out.writeUInt8(channel, 4);
  out.set(data, 5);
  return out;
}

export function decodeData(frame: Buffer): { id: number; channel: number; data: Buffer } | null {
  return frame.byteLength < 5 ? null : { id: frame.readUInt32BE(0), channel: frame.readUInt8(4), data: frame.subarray(5) };
}

/** Why an operation did not go through. The text an agent reads is made
 *  in one place, src/machines/client.ts, which knows the machine's name. */
export class LinkError extends Error {
  readonly code: string;
  readonly lastSeen?: string;
  constructor(code: string, message = code, lastSeen?: string) {
    super(message);
    this.name = 'LinkError';
    this.code = code;
    if (lastSeen) this.lastSeen = lastSeen;
  }
}
