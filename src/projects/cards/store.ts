// Card files on disk. Only the main server writes them (the agents'
// card tools go through its routes), so one in-process lock per project
// keeps two writers from interleaving: a start racing another start, or
// a move racing a submit, always reads the other's result.

import { appendFile, mkdir, open, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import matter from 'gray-matter';
import { projectsDir } from '../store.ts';
import { PROJECT_SLUG_RE } from '../types.ts';
import { CARD_ID_RE, CardFrontmatterSchema, type Card, type CardEvent } from './types.ts';

export function cardsDir(slug: string): string {
  if (!PROJECT_SLUG_RE.test(slug)) throw new Error(`invalid project slug '${slug}'`);
  return join(projectsDir(), 'cards', slug);
}

function cardBase(slug: string, id: string): string {
  if (!CARD_ID_RE.test(id)) throw new Error(`invalid card id '${id}' — expected PREFIX-number, e.g. HC-12`);
  return join(cardsDir(slug), id);
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

const chains = new Map<string, Promise<unknown>>();

/** Run `fn` alone among the writers of this project's cards. */
export function withCardsLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(slug) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  chains.set(slug, tail);
  void tail.then(() => {
    if (chains.get(slug) === tail) chains.delete(slug);
  });
  return run;
}

export async function readCard(slug: string, id: string): Promise<Card | null> {
  let raw: string;
  try {
    raw = await readFile(`${cardBase(slug, id)}.md`, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  const parsed = matter(raw);
  const result = CardFrontmatterSchema.safeParse({ ...(parsed.data ?? {}), id });
  if (!result.success) {
    throw new Error(`card '${id}' has invalid frontmatter: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return { ...result.data, description: parsed.content.replace(/^\n+/, '').replace(/\s+$/, '') };
}

export async function writeCard(slug: string, card: Card): Promise<void> {
  const { description, ...front } = card;
  // gray-matter cannot write undefined values; drop them.
  const data = JSON.parse(JSON.stringify(front)) as Record<string, unknown>;
  const content = matter.stringify(description ? `\n${description}\n` : '', data);
  const path = `${cardBase(slug, card.id)}.md`;
  await mkdir(cardsDir(slug), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, path);
}

/** All card ids of a project, archived ones included. */
export async function listCardIds(slug: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(cardsDir(slug));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  return entries
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -3))
    .filter((id) => CARD_ID_RE.test(id));
}

/** All cards of a project. A card file that does not parse is skipped:
 *  one broken file must not take the board down. */
export async function listCards(slug: string): Promise<Card[]> {
  const out: Card[] = [];
  for (const id of await listCardIds(slug)) {
    try {
      const c = await readCard(slug, id);
      if (c) out.push(c);
    } catch {
      /* skipped, see above */
    }
  }
  return out;
}

/** One append at a time per history file: background events (what ran,
 *  a failed turn) come outside the cards lock, and a long event may take
 *  more than one write. */
const appendChains = new Map<string, Promise<void>>();

export function appendCardEvent(slug: string, id: string, event: CardEvent): Promise<void> {
  let file: string;
  try {
    file = `${cardBase(slug, id)}.jsonl`;
  } catch (err) {
    return Promise.reject(err); // callers chain .catch(): never a throw
  }
  // The place in the chain is taken now, in call order.
  const prev = appendChains.get(file) ?? Promise.resolve();
  const run = prev.then(async () => {
    await mkdir(cardsDir(slug), { recursive: true });
    // A torn last line from a crash: start on a line of our own, so this
    // event is not glued to it and skipped with it (it may withdraw an approval).
    await appendFile(file, `${(await endsMidLine(file)) ? '\n' : ''}${JSON.stringify(event)}\n`, 'utf8');
  });
  const settled = run.catch(() => undefined);
  appendChains.set(file, settled);
  void settled.then(() => {
    if (appendChains.get(file) === settled) appendChains.delete(file);
  });
  return run;
}

async function endsMidLine(file: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, 'r');
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
  try {
    const { size } = await fh.stat();
    if (size === 0) return false;
    const buf = Buffer.alloc(1);
    await fh.read(buf, 0, 1, size - 1);
    return buf[0] !== 0x0a;
  } finally {
    await fh.close();
  }
}

export async function readCardHistory(slug: string, id: string): Promise<CardEvent[]> {
  let raw: string;
  try {
    raw = await readFile(`${cardBase(slug, id)}.jsonl`, 'utf8');
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out: CardEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as CardEvent);
    } catch {
      /* a torn last line from a crash: skip it */
    }
  }
  return out;
}
