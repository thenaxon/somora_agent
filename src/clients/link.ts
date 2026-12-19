// One end of the line: opens operations and sorts what comes back to
// them. What the line is made of is the caller's business.

import { LinkError, PIECE, decodeData, encodeData, CHANNEL, type FromPeer, type Request, type ToPeer } from './protocol.ts';

export interface OperationHandlers {
  onData(channel: number, data: Buffer): void;
  onDone(result: unknown): void;
  onFail(err: LinkError): void;
}

export interface Operation {
  /** Data for it: a file's content, keys typed in a terminal. */
  input(data: Buffer): void;
  /** No more input. */
  end(): void;
  resize(cols: number, rows: number): void;
  /** Stop it. Nothing more is heard of it. */
  cancel(): void;
}

/** Whatever operations can be opened on: a connected app, or the server
 *  as seen from a tool process. */
export interface Opener {
  open(request: Request, handlers: OperationHandlers): Operation;
}

export interface Wire {
  text(data: string): void;
  binary(data: Buffer): void;
}

const IDLE: Operation = { input() {}, end() {}, resize() {}, cancel() {} };

/** An operation that failed before it began. */
export function failed(handlers: OperationHandlers, err: LinkError): Operation {
  queueMicrotask(() => handlers.onFail(err));
  return IDLE;
}

export class Link implements Opener {
  private readonly open_ = new Map<number, OperationHandlers>();
  private nextId = 1;
  private closed = false;
  private readonly wire: Wire;
  private readonly extra: Record<string, unknown>;

  /** `extra` goes into every request (the machine, on the way through the server). */
  constructor(wire: Wire, extra: Record<string, unknown> = {}) {
    this.wire = wire;
    this.extra = extra;
  }

  get busy(): boolean {
    return this.open_.size > 0;
  }

  open(request: Request, handlers: OperationHandlers): Operation {
    if (this.closed) return failed(handlers, new LinkError('not-connected'));
    const id = this.takeId();
    this.open_.set(id, handlers);
    const send = (m: ToPeer) => {
      if (this.open_.has(id)) this.wire.text(JSON.stringify(m));
    };
    send({ ...request, ...this.extra, t: 'open', id });
    return {
      input: (data) => {
        for (let at = 0; at < data.byteLength && this.open_.has(id); at += PIECE) {
          this.wire.binary(encodeData(id, CHANNEL.input, data.subarray(at, at + PIECE)));
        }
      },
      end: () => send({ t: 'end', id }),
      resize: (cols, rows) => send({ t: 'resize', id, cols, rows }),
      cancel: () => {
        send({ t: 'cancel', id });
        this.open_.delete(id);
      },
    };
  }

  private takeId(): number {
    while (this.open_.has(this.nextId)) this.nextId = (this.nextId % 0xffffffff) + 1;
    const id = this.nextId;
    this.nextId = (id % 0xffffffff) + 1;
    return id;
  }

  /** True when the message belonged to an operation. */
  onText(m: FromPeer): boolean {
    if (m.t !== 'done' && m.t !== 'fail') return false;
    const handlers = this.open_.get(m.id);
    this.open_.delete(m.id);
    if (m.t === 'done') handlers?.onDone(m.result);
    else handlers?.onFail(new LinkError(String(m.code), m.message ?? String(m.code), m.lastSeen));
    return true;
  }

  onBinary(frame: Buffer): void {
    const d = decodeData(frame);
    if (d) this.open_.get(d.id)?.onData(d.channel, d.data);
  }

  /** The line is gone: everything still open ends with that. */
  lost(code = 'lost', message = code): void {
    if (this.closed) return;
    this.closed = true;
    const all = [...this.open_.values()];
    this.open_.clear();
    for (const h of all) h.onFail(new LinkError(code, message));
  }
}
