// The machines paired with this somora: `~/.somora/clients.json` (0600).
// Only a hash of each machine's secret is kept. The name agents use, the
// description and the folder are the resource's and stand in config.yaml
// (`type: client`, `id` below).

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { ALLOWS, type Allows } from './protocol.ts';

const ClientRecordSchema = z.object({
  secretHash: z.string(),
  /** Tells one machine from another: the app's hash of a hardware number. */
  machine: z.string().optional(),
  model: z.string().optional(),
  os: z.string().optional(),
  app: z.string().optional(),
  allows: z.enum(ALLOWS as [Allows, ...Allows[]]).optional(),
  /** `sha256:…` of its SSH host keys. */
  hostKeys: z.array(z.string()).optional(),
  pairedAt: z.string(),
  lastSeen: z.string().optional(),
});
export type ClientRecord = z.infer<typeof ClientRecordSchema>;
const FileSchema = z.object({ clients: z.record(z.string(), ClientRecordSchema) });

export const DEVICE_HEADER = 'x-somora-device';

const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

export class ClientStore {
  private clients: Record<string, ClientRecord>;
  private readonly path: string;

  constructor(path = join(process.env.SOMORA_HOME ?? join(homedir(), '.somora'), 'clients.json')) {
    this.path = path;
    let text: string | null = null;
    try {
      text = readFileSync(path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    // A file that cannot be read is an error, not an empty list: the next
    // write would lose every pairing.
    this.clients = text === null ? {} : FileSchema.parse(JSON.parse(text)).clients;
  }

  /** `record` null takes it out. The file comes first: when it cannot be
   *  written, nothing has changed here either. */
  private put(id: string, record: ClientRecord | null): void {
    const { [id]: _was, ...others } = this.clients;
    const clients = record ? { ...others, [id]: record } : others;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ clients }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    this.clients = clients;
  }

  ids(): string[] {
    return Object.keys(this.clients);
  }

  /** How many are paired, Macs and Windows PCs apart (the update check
   *  sends both). One whose system is not known counts as a Mac. */
  counts(): { macs: number; windows: number } {
    const ids = this.ids();
    const windows = ids.filter((id) => this.get(id)?.os?.startsWith('Windows')).length;
    return { macs: ids.length - windows, windows };
  }

  get(id: string): ClientRecord | undefined {
    return Object.hasOwn(this.clients, id) ? this.clients[id] : undefined;
  }

  /** Pairs a machine and returns what opens the line, this once. With
   *  `id`, that machine gets a new secret and the old one stops working.
   *  `undo` puts back what was there before. */
  add(about: Pick<ClientRecord, 'machine' | 'model' | 'os'>, id = `c_${randomBytes(8).toString('hex')}`): { id: string; secret: string; undo: () => void } {
    const secret = `somora_device_${randomBytes(32).toString('base64url')}`;
    const was = this.get(id) ?? null;
    this.put(id, { ...about, secretHash: hashOf(secret), pairedAt: new Date().toISOString() });
    return { id, secret, undo: () => this.put(id, was) };
  }

  update(id: string, change: Partial<Omit<ClientRecord, 'secretHash' | 'pairedAt'>>): void {
    const was = this.get(id);
    if (was) this.put(id, { ...was, ...change });
  }

  remove(id: string): boolean {
    if (!this.get(id)) return false;
    this.put(id, null);
    return true;
  }

  /** The machine a header `<id>:<secret>` belongs to, or null. */
  accepts(header: string | undefined): string | null {
    const at = header?.indexOf(':') ?? -1;
    if (!header || at < 1) return null;
    const id = header.slice(0, at);
    const want = Buffer.from(this.get(id)?.secretHash ?? hashOf(''), 'hex');
    const given = Buffer.from(hashOf(header.slice(at + 1)), 'hex');
    return timingSafeEqual(want, given) && this.get(id) ? id : null;
  }
}
