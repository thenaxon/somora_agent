// What can happen to a card, and who may do it (private design: projects
// board, §4). The rules the server enforces:
//
//   - An agent creates cards in Ideas only.
//   - An agent edits a card (card_update) only in its title, description,
//     due date, tags and checklist — never its column, owner, execution,
//     instructions or star, never what is ticked — and not in Done, not
//     archived, not while another agent's round runs on it. The person
//     hears of it when the card is theirs or they hold it.
//   - An agent moves a card only to In progress (by starting it) and to
//     Review (by handing it in). Ready, Done and "send back" are the
//     person's, through the routes the clients use.
//   - Nobody drags a card into In progress: that column means "started",
//     and only a start puts a card there, with its session. Except the
//     person, with a card they hold right now: "I am working on it". Such
//     a card sits In progress without a run — no session, nothing starts,
//     resumes or watches it — and goes back to Ready (handed_over) as
//     soon as an agent holds it.
//   - The relay (cards as todos): a card with a checklist is held by
//     whoever the first open item belongs to. A hand-in with items for
//     someone else still open sends it back to Ready for the next holder
//     instead of to Review: an agent holder starts by itself, the person
//     gets a notice. A card held by the person never starts by itself.
//     The person ticking the last open item sends the card to Review,
//     unless an agent's round runs on it (its hand-in decides) or it is
//     in Review or Done already.
//
// Writes run under the project's cards lock (store.ts), so two starts of
// the same card cannot both win: the second sees In progress and gets 409.
//
// Starting a turn and telling the clients live are the server's; it
// wires them in with configureCardRuntime. The tests wire fakes.

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve as resolvePath } from 'node:path';
import type { Config } from '../../config/types.ts';
import { resolveAnyRef } from '../../config/types.ts';
import { loadPersona } from '../../persona/loader.ts';
import { logger } from '../../server/logger.ts';
import { createSession, findLiveSessionsBySlug, isSessionArchived, resolveSessionId, sessionMetaStore } from '../../storage/sessions.ts';
import type { TurnOrigin } from '../../types/turn-origin.ts';
import { focusProject } from '../focus.ts';
import { validateCardDefaults } from '../ops.ts';
import { listProjects, readProject, writeProject } from '../store.ts';
import { CARD_PREFIX_RE, type ProjectFrontmatter } from '../types.ts';
import { forThePerson, newPersonCardMessage, notifyTarget } from './reminders.ts';
import { appendCardEvent, listCardIds, listCards, readCard, readCardHistory, withCardsLock, writeCard } from './store.ts';
import {
  AssigneeSchema,
  CARD_ID_RE,
  CHECKLIST_ITEM_ID_RE,
  DURATION_RE,
  type Assignee,
  type Card,
  type CardActor,
  type CardColumn,
  type CardEvent,
  type CardExecution,
  type CardUsed,
  type ChecklistItem,
} from './types.ts';

export class CardError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
  }
}

export interface CardRuntime {
  /** Start the card's turn in its session. Fire and forget: resolves
   *  once the turn is dispatched, not when it ends. */
  dispatchCardTurn(args: {
    agent: string;
    session: string;
    text: string;
    origin: TurnOrigin;
    /** The turn could not run, or ended with an engine error. */
    onFailed: (error: string, phase: 'start' | 'turn') => void;
  }): Promise<void>;
  /** Tell a chat session something about a card it started (a wake). */
  dispatchWake(args: { agent: string; session: string; text: string; ref: string }): Promise<void>;
  /** A card changed: the clients refresh their board. */
  changed(project: string, id: string): void;
  /** Is a turn running (or queued) in this session? */
  sessionBusy(agent: string, session: string): boolean;
  /** Notices for the person (the inbox). */
  raiseNotice(key: string, notice: CardNotice): void;
  resolveNotice(key: string): void;
  /** What ran in a card session since `sinceMs` (design §5.4). */
  collectUsed(agent: string, session: string, sinceMs: number): Promise<CardUsed | null>;
}

export interface CardNotice {
  level: 'info' | 'warning' | 'important';
  title: string;
  text: string;
  /** `somora:card/<project>/<id>`: the clients open the card. */
  url: string;
}

/** Inbox keys of a card's notices: one per kind of thing, per card. These
 *  go when the card moves on (`new`: an agent's new todo for the person,
 *  `changed`: an agent changed the person's card — both also when the
 *  person edits or ticks it). */
export const NOTICE_KINDS = ['review', 'stuck', 'error', 'needs', 'yours', 'new', 'changed'] as const;
/** What the person's own edit or tick resolves: they have seen the card. */
const SEEN_KINDS: NoticeKind[] = ['new', 'changed'];
/** Plus `due` (a due reminder): it stays until the card is Done or
 *  archived, or its due date changes. */
export type NoticeKind = (typeof NOTICE_KINDS)[number] | 'due';
export const noticeKey = (kind: NoticeKind, slug: string, id: string): string => `card:${kind}:${slug}/${id}`;
export const cardUrl = (slug: string, id: string): string => `somora:card/${slug}/${id}`;

/** Drop a card's notices (those of NOTICE_KINDS, or the named kinds): it moved on. */
export function resolveNotices(slug: string, id: string, kinds: ReadonlyArray<NoticeKind> = NOTICE_KINDS): void {
  for (const k of kinds) runtime.resolveNotice(noticeKey(k, slug, id));
}

let runtime: CardRuntime = {
  dispatchCardTurn: async () => {
    throw new Error('cards: the turn runtime is not configured');
  },
  dispatchWake: async () => {},
  changed: () => {},
  sessionBusy: () => false,
  raiseNotice: () => {},
  resolveNotice: () => {},
  collectUsed: async () => null,
};

export function configureCardRuntime(r: Partial<CardRuntime>): void {
  runtime = { ...runtime, ...r };
}

const now = (): string => new Date().toISOString();

function actorName(by: CardActor): string {
  return 'agent' in by ? by.agent : 'human' in by ? 'human' : 'somora';
}

function isAgent(by: CardActor): by is { agent: string; session?: string } {
  return 'agent' in by;
}

// ── prefixes and ids ───────────────────────────────────────────────

const FOLD: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', Ä: 'AE', Ö: 'OE', Ü: 'UE' };

/** `Home cinema` → `HC`, `somora` → `SO`; a taken one gets a digit. */
export function suggestCardPrefix(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const folded = name.replace(/[äöüßÄÖÜ]/g, (ch) => FOLD[ch] ?? ch).normalize('NFKD').replace(/[̀-ͯ]/g, '');
  const words = folded.split(/[^A-Za-z0-9]+/).filter((w) => /^[A-Za-z]/.test(w));
  let base = words.length >= 2 ? words.slice(0, 3).map((w) => w[0]).join('') : (words[0] ?? 'P').slice(0, 2);
  base = base.toUpperCase();
  if (!CARD_PREFIX_RE.test(base)) base = 'P';
  if (!used.has(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base.slice(0, 6 - String(n).length)}${n}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error('no free card prefix');
}

async function ensurePrefix(project: ProjectFrontmatter): Promise<string> {
  if (project.cardPrefix) return project.cardPrefix;
  const taken = (await listProjects()).map((p) => p.cardPrefix).filter((p): p is string => Boolean(p));
  const prefix = suggestCardPrefix(project.name, taken);
  await writeProject({ ...project, cardPrefix: prefix, updated: now() });
  logger.info({ msg: 'cards.prefix_assigned', project: project.slug, prefix });
  return prefix;
}

/** The project a card id belongs to, by its prefix. */
export async function findCardProject(id: string): Promise<string | null> {
  const m = CARD_ID_RE.exec(id);
  if (!m) return null;
  const hit = (await listProjects()).find((p) => p.cardPrefix === m[1]);
  return hit?.slug ?? null;
}

// ── reading ────────────────────────────────────────────────────────

async function projectOrThrow(slug: string): Promise<ProjectFrontmatter> {
  const p = await readProject(slug);
  if (!p) throw new CardError(`project '${slug}' does not exist`, 404);
  return p;
}

async function cardOrThrow(slug: string, id: string): Promise<Card> {
  if (!CARD_ID_RE.test(id)) throw new CardError(`invalid card id '${id}' — expected PREFIX-number, e.g. HC-12`, 400);
  const c = await readCard(slug, id);
  if (!c) throw new CardError(`card '${id}' does not exist in project '${slug}'`, 404);
  return c;
}

export async function getCard(slug: string, id: string): Promise<{ card: Card; history: CardEvent[] }> {
  await projectOrThrow(slug);
  const card = await cardOrThrow(slug, id);
  return { card, history: await readCardHistory(slug, id) };
}

export async function boardOf(slug: string, opts: { includeArchived?: boolean } = {}): Promise<{ prefix: string | null; cards: Card[] }> {
  const project = await projectOrThrow(slug);
  const cards = (await listCards(slug)).filter((c) => opts.includeArchived || !c.archived);
  cards.sort((a, b) => a.order - b.order || a.created.localeCompare(b.created));
  return { prefix: project.cardPrefix ?? null, cards };
}

// ── the specification a start works from ───────────────────────────

export interface CardSpec {
  execution: CardExecution;
  instructions: { project?: string; card?: string };
  doneWhen?: string;
}

/** The card's own fields, the missing ones from the project's defaults. */
export function effectiveSpec(project: ProjectFrontmatter, card: Card): CardSpec {
  const { instructions: projectInstructions, ...defaults } = project.cardDefaults ?? {};
  const execution: CardExecution = { ...defaults, ...(card.execution ?? {}) };
  return {
    execution,
    instructions: {
      ...(projectInstructions ? { project: projectInstructions } : {}),
      ...(card.instructions ? { card: card.instructions } : {}),
    },
    ...(card.doneWhen ? { doneWhen: card.doneWhen } : {}),
  };
}

/** The specification as the agent `agent` works it. The card's execution
 *  (model, mode, tool, builder) belongs to the card's agent: another
 *  holder (the relay) works its items itself, with its own model. The
 *  working instructions and "done when" stay. */
export function specFor(project: ProjectFrontmatter, card: Card, agent: string): CardSpec {
  const spec = effectiveSpec(project, card);
  if (!card.owner && spec.execution.agent === agent) return spec;
  return { ...spec, execution: { agent } };
}

/** The fingerprint covers the checklist's texts and assignees, not what
 *  is ticked: ticking is work on the card, not a change to it. A card
 *  without a checklist hashes as before. */
export function specHash(card: Card, spec: CardSpec): string {
  const checklist = card.checklist?.length ? { c: card.checklist.map((i) => ({ t: i.text, a: i.assignee ?? null })) } : {};
  const body = JSON.stringify({ t: card.title, d: card.description, s: spec, ...checklist });
  return createHash('sha256').update(body).digest('hex').slice(0, 16);
}

// ── who holds the card ─────────────────────────────────────────────

/** The card's owner: the person, or its agent (the card's own or the
 *  project default); null when neither names one. */
export function ownerOf(project: ProjectFrontmatter, card: Card): Assignee | null {
  if (card.owner && 'person' in card.owner) return { person: true };
  const agent = effectiveSpec(project, card).execution.agent;
  return agent ? { agent } : null;
}

/** The checklist items still open, each with whom it belongs to. */
export function openItems(project: ProjectFrontmatter, card: Card): Array<{ item: ChecklistItem; holder: Assignee | null }> {
  const owner = ownerOf(project, card);
  return (card.checklist ?? []).filter((i) => !i.done).map((item) => ({ item, holder: item.assignee ?? owner }));
}

/**
 * Who holds the card now (design §4), derived, never stored: whoever
 * the first open checklist item belongs to (an item without assignee is
 * the owner's); with nothing open, or no checklist, the owner. Null when
 * no agent is named anywhere and the person does not own it.
 */
export function holderOf(project: ProjectFrontmatter, card: Card): Assignee | null {
  return openItems(project, card)[0]?.holder ?? ownerOf(project, card);
}

/** The person ticked the last open checklist item and nothing moved the
 *  card since: it waits for them to move it on (design §4), even when
 *  its owner is an agent. */
export function tickedOffByPerson(card: Card, history: CardEvent[]): boolean {
  if (!card.checklist?.length || card.checklist.some((i) => !i.done)) return false;
  for (let i = history.length - 1; i >= 0; i--) {
    const ev = history[i]!;
    if (ev.type === 'checked') return ev.by === 'human';
    // The person taking it into In progress keeps it theirs.
    if (ev.type === 'moved' && ev.to === 'in_progress') continue;
    if (ev.type === 'moved' || ev.type === 'done' || ev.type === 'sent_back' || ev.type === 'queued' || ev.type === 'unarchived' || ev.type === 'created' || ev.type === 'handed_over' || ev.type === 'started') return false;
  }
  return false;
}

/**
 * Who holds the card now, with its history: `holderOf`, except that a
 * card whose last open item the person ticked is theirs until it moves
 * on. The one answer for the scheduler, the card's state and what the
 * clients and tools are shown.
 */
export function holderNow(project: ProjectFrontmatter, card: Card, history: CardEvent[]): Assignee | null {
  return tickedOffByPerson(card, history) ? { person: true } : holderOf(project, card);
}

/** `human` for the person, else the agent's name: as the history writes actors. */
export function holderName(a: Assignee): string {
  return 'person' in a ? 'human' : a.agent;
}

const isPerson = (a: Assignee | null): boolean => Boolean(a && 'person' in a);

/** In progress without a run: the person took the card ("I am working on
 *  it"). No agent round, no session. */
export function personAtWork(card: Card): boolean {
  return card.column === 'in_progress' && !card.run;
}

/** The folder a card's work happens in, for "one card per agent and
 *  folder" (design §0.8): the project's working folder as a real path,
 *  so two projects on the same folder share it; without one, the project. */
export async function folderKey(project: ProjectFrontmatter): Promise<string> {
  if (!project.workdir) return `project:${project.slug}`;
  const expanded = project.workdir.startsWith('~') ? homedir() + project.workdir.slice(1) : project.workdir;
  const abs = resolvePath(expanded);
  return realpath(abs).catch(() => abs);
}

/** Every card of every project that is not archived, with its project
 *  and its folder key (projects archived or without cards left out). */
export async function allLiveCards(): Promise<Array<{ project: ProjectFrontmatter; folder: string; card: Card }>> {
  const out: Array<{ project: ProjectFrontmatter; folder: string; card: Card }> = [];
  for (const project of await listProjects()) {
    if (project.archived) continue;
    const cards = (await listCards(project.slug)).filter((c) => !c.archived);
    if (cards.length === 0) continue;
    const folder = await folderKey(project);
    for (const card of cards) out.push({ project, folder, card });
  }
  return out;
}

/** The card whose session this is (a card session in progress), for
 *  tmux sessions started from it. Null for any other session. */
export async function cardOfSession(agent: string, session: string): Promise<{ project: string; id: string } | null> {
  if (!/_card-/.test(session)) return null;
  try {
    for (const e of await allLiveCards()) {
      if (e.card.run?.agent === agent && e.card.run.session === session) return { project: e.project.slug, id: e.card.id };
    }
  } catch {
    /* a label only */
  }
  return null;
}

/** The card this agent works on in this folder right now, if any. */
export async function occupantOf(agent: string, folder: string, exceptId?: string): Promise<{ slug: string; id: string } | null> {
  for (const e of await allLiveCards()) {
    if (e.card.id === exceptId) continue;
    if (e.card.column === 'in_progress' && e.card.run?.agent === agent && e.folder === folder) return { slug: e.project.slug, id: e.card.id };
  }
  return null;
}

/** Ready means "start when the agent is free": a card there needs one —
 *  or is held by the person, who takes it from there. */
function requireAgentForReady(project: ProjectFrontmatter, card: Card): void {
  if (!holderOf(project, card)) {
    throw new CardError(`card ${card.id} names no agent and project '${project.slug}' has no default agent — pick an agent before it goes to Ready`, 400);
  }
}

/** Has the specification changed since the running round started? */
export function changedSinceStart(project: ProjectFrontmatter, card: Card): boolean {
  if (card.column !== 'in_progress' || !card.run) return false;
  return specHash(card, runSpec(project, card, card.run)) !== card.run.specHash;
}

/** The specification of a round: the card's, or the holder's in a relay round. */
function runSpec(project: ProjectFrontmatter, card: Card, run: { agent: string; relay?: true }): CardSpec {
  return run.relay ? specFor(project, card, run.agent) : effectiveSpec(project, card);
}

// ── writing ────────────────────────────────────────────────────────

async function record(slug: string, card: Card, event: CardEvent): Promise<void> {
  await appendCardEvent(slug, card.id, event);
}

function endOrder(cards: Card[], column: CardColumn, except?: string): number {
  const inCol = cards.filter((c) => c.column === column && c.id !== except && !c.archived);
  return inCol.length === 0 ? 0 : Math.max(...inCol.map((c) => c.order)) + 1;
}

async function validateExecution(execution: CardExecution | undefined, config: Config): Promise<void> {
  const problem = await validateCardDefaults(execution, config);
  if (problem) throw new CardError(problem.replace(/^card defaults:/, 'card execution:'), 400);
}

function cleanText(v: string | null | undefined): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function cleanExecution(e: Partial<Record<keyof CardExecution, string | null | undefined>> | null | undefined): CardExecution | undefined {
  if (!e) return undefined;
  const out: CardExecution = {};
  for (const key of ['agent', 'model', 'tool', 'toolModel', 'builder'] as const) {
    const v = cleanText(e[key]);
    if (v) out[key] = v;
  }
  const mode = e.mode;
  if (mode === 'self' || mode === 'tmux' || mode === 'builder') out.mode = mode;
  return Object.keys(out).length > 0 ? out : undefined;
}

// ── the todo fields: owner, checklist, tags, due, star ─────────────

export interface ChecklistItemInput {
  /** An existing item's id keeps it (and whether it is ticked); new items get one. */
  id?: string;
  text: string;
  /** Absent or null: the card's owner. */
  assignee?: Assignee | null;
}

export interface CardDueInput {
  at: string;
  warn?: { before: string } | null;
}

export interface CardTodoInput {
  /** `{ person: true }` makes it the person's todo; `{ agent }` is the same as `execution.agent`. Null clears. */
  owner?: Assignee | null;
  checklist?: ChecklistItemInput[] | null;
  tags?: string[] | null;
  due?: CardDueInput | null;
  starred?: boolean;
}

const MAX_CHECKLIST = 100;
const MAX_ITEM_TEXT = 500;
const MAX_TAGS = 20;
const MAX_TAG = 40;

async function validateAssignee(a: Assignee, what: string): Promise<void> {
  if (!AssigneeSchema.safeParse(a).success) throw new CardError(`${what}: expected { person: true } or { agent: "<name>" }`, 400);
  if ('agent' in a && !(await loadPersona(a.agent).catch(() => null))) throw new CardError(`${what}: agent '${a.agent}' does not exist`, 400);
}

/**
 * The owner and the execution together: `owner: { agent }` is the card's
 * agent and goes into `execution.agent` (the one place it is kept);
 * `owner: { person: true }` is stored and leaves no agent on the card.
 * Disagreeing values are refused.
 */
function settleOwner(owner: Assignee | null | undefined, execution: CardExecution | undefined): { owner?: Assignee; execution?: CardExecution } {
  if (!owner) return execution ? { execution } : {};
  if ('agent' in owner) {
    if (execution?.agent && execution.agent !== owner.agent) {
      throw new CardError(`owner '${owner.agent}' and execution.agent '${execution.agent}' disagree — a card's agent is its owner`, 400);
    }
    return { execution: { ...(execution ?? {}), agent: owner.agent } };
  }
  if (execution?.agent) {
    throw new CardError(`a card the person owns names no agent (execution.agent is '${execution.agent}') — put agents on the checklist items they do`, 400);
  }
  return { owner: { person: true }, ...(execution ? { execution } : {}) };
}

/** A clean checklist: trimmed texts, ids kept or given, ticks of kept
 *  items carried over from `before`. Empty → undefined. */
async function cleanChecklist(input: ChecklistItemInput[] | null | undefined, before: ChecklistItem[] = []): Promise<ChecklistItem[] | undefined> {
  if (!input || input.length === 0) return undefined;
  if (input.length > MAX_CHECKLIST) throw new CardError(`a checklist holds at most ${MAX_CHECKLIST} items`, 400);
  const was = new Map(before.map((i) => [i.id, i] as const));
  const ids = new Set<string>();
  for (const [n, i] of input.entries()) {
    if (i.id === undefined) continue;
    const id = i.id.trim();
    if (!CHECKLIST_ITEM_ID_RE.test(id)) throw new CardError(`checklist item ${n + 1}: '${i.id}' is not an item id (a letter, then letters or digits, e.g. c3)`, 400);
    if (ids.has(id)) throw new CardError(`checklist item ${n + 1}: id '${id}' is used twice`, 400);
    ids.add(id);
  }
  let next = Math.max(0, ...[...ids, ...was.keys()].map((id) => Number(/^c([0-9]+)$/.exec(id)?.[1] ?? 0))) + 1;
  const out: ChecklistItem[] = [];
  for (const [n, i] of input.entries()) {
    const text = cleanText(i.text);
    if (!text) throw new CardError(`checklist item ${n + 1}: text is required`, 400);
    if (text.length > MAX_ITEM_TEXT) throw new CardError(`checklist item ${n + 1}: text is longer than ${MAX_ITEM_TEXT} characters`, 400);
    if (i.assignee) await validateAssignee(i.assignee, `checklist item ${n + 1}`);
    const id = i.id?.trim() ?? `c${next++}`;
    const done = was.get(id)?.done;
    out.push({ id, text, ...(i.assignee ? { assignee: 'person' in i.assignee ? { person: true } : { agent: i.assignee.agent } } : {}), ...(done ? { done } : {}) });
  }
  return out;
}

function cleanTags(input: string[] | null | undefined): string[] | undefined {
  if (!input) return undefined;
  const tags = [...new Set(input.map((t) => t.trim()).filter((t) => t !== ''))];
  for (const t of tags) {
    if (t.length > MAX_TAG || /[\n,]/.test(t)) throw new CardError(`tag '${t}': at most ${MAX_TAG} characters, no commas or line breaks`, 400);
  }
  if (tags.length > MAX_TAGS) throw new CardError(`a card has at most ${MAX_TAGS} tags`, 400);
  return tags.length > 0 ? tags : undefined;
}

/** A real calendar date (and time), as `DUE_AT_RE` writes it. */
function validDueAt(at: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(at);
  if (!m) return false;
  const [y, mo, d, h = '0', mi = '0', se = '0'] = m.slice(1).map((v) => v ?? '0') as string[];
  const days = new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate();
  return Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= days && Number(h) < 24 && Number(mi) < 60 && Number(se) < 60;
}

function cleanDue(input: CardDueInput | null | undefined): Card['due'] {
  if (!input) return undefined;
  const at = typeof input.at === 'string' ? input.at.trim() : '';
  if (!validDueAt(at)) throw new CardError(`due.at '${input.at}' is not a date: use 2026-12-20 or 2026-12-20T14:00`, 400);
  if (!input.warn) return { at };
  const before = typeof input.warn.before === 'string' ? input.warn.before.trim() : '';
  if (!DURATION_RE.test(before)) throw new CardError(`due.warn.before '${input.warn.before}' is not a lead time: use e.g. 30m, 3h, 1d, 2w`, 400);
  return { at, warn: { before } };
}

/** The todo fields of a create, or the changed ones of an edit, cleaned and checked. */
async function cleanTodo(input: CardTodoInput, before?: Card): Promise<Partial<Pick<Card, 'checklist' | 'tags' | 'due' | 'starred'>>> {
  const out: Partial<Pick<Card, 'checklist' | 'tags' | 'due' | 'starred'>> = {};
  if (input.checklist !== undefined) out.checklist = await cleanChecklist(input.checklist, before?.checklist);
  if (input.tags !== undefined) out.tags = cleanTags(input.tags);
  if (input.due !== undefined) out.due = cleanDue(input.due);
  if (input.starred !== undefined) out.starred = input.starred ? true : undefined;
  return out;
}

export interface CardCreateInput extends CardTodoInput {
  title: string;
  description?: string;
  column?: CardColumn;
  execution?: Partial<Record<keyof CardExecution, string | null>> | null;
  instructions?: string | null;
  doneWhen?: string | null;
}

/**
 * The owner of a card the person creates without naming one (no `owner`,
 * no `execution.agent`): the person, when the project has no default
 * agent — the card could not go to Ready otherwise, and it is their todo.
 * With a default agent, none (the project's agent works it, as always).
 * Agents' cards are never given one.
 */
export function defaultOwner(project: Pick<ProjectFrontmatter, 'cardDefaults'>, input: Pick<CardCreateInput, 'owner'>, execution: CardExecution | undefined, by: CardActor): Assignee | undefined {
  if (!('human' in by) || input.owner !== undefined || execution?.agent || project.cardDefaults?.agent) return undefined;
  return { person: true };
}

export async function createCard(slug: string, input: CardCreateInput, by: CardActor, config: Config): Promise<Card> {
  const title = cleanText(input.title);
  if (!title) throw new CardError('title is required', 400);
  if (input.owner) await validateAssignee(input.owner, 'owner');
  const settled = settleOwner(input.owner, cleanExecution(input.execution));
  const execution = settled.execution;
  await validateExecution(execution, config);
  const todo = await cleanTodo(input);
  // An agent's idea waits for the person; it never lands in Ready.
  const column: CardColumn = isAgent(by) ? 'ideas' : (input.column ?? 'ideas');
  if (column !== 'ideas' && column !== 'ready') throw new CardError(`a new card goes to ideas or ready, not ${column}`, 400);
  return withCardsLock(slug, async () => {
    const project = await projectOrThrow(slug);
    if (project.archived) throw new CardError(`project '${slug}' is archived — restore it before adding cards`, 409);
    const owner = settled.owner ?? defaultOwner(project, input, execution, by);
    const prefix = await ensurePrefix(project);
    const existing = await listCards(slug);
    const numbers = (await listCardIds(slug)).map((id) => Number(CARD_ID_RE.exec(id)?.[2] ?? 0));
    const id = `${prefix}-${numbers.length === 0 ? 1 : Math.max(...numbers) + 1}`;
    const ts = now();
    const instructions = cleanText(input.instructions);
    const doneWhen = cleanText(input.doneWhen);
    const card: Card = {
      id,
      title,
      column,
      order: endOrder(existing, column),
      created: ts,
      updated: ts,
      createdBy: actorName(by),
      ...(execution ? { execution } : {}),
      ...(instructions ? { instructions } : {}),
      ...(doneWhen ? { doneWhen } : {}),
      archived: false,
      round: 0,
      ...(owner ? { owner } : {}),
      ...(todo.checklist ? { checklist: todo.checklist } : {}),
      ...(todo.tags ? { tags: todo.tags } : {}),
      ...(todo.due ? { due: todo.due } : {}),
      ...(todo.starred ? { starred: true } : {}),
      description: (input.description ?? '').trim(),
    };
    if (column === 'ready') requireAgentForReady(project, card);
    await writeCard(slug, card);
    await record(slug, card, { ts, by: actorName(by), round: 0, type: 'created', column });
    logger.info({ msg: 'cards.created', project: slug, id, column, by: actorName(by) });
    runtime.changed(slug, id);
    // An agent made a todo for the person: they hear of it (design §6.2).
    if (isAgent(by) && forThePerson(card)) await newTodoForPerson(slug, project, card, by.agent, 'created', config);
    return card;
  });
}

/**
 * An agent's card concerns the person (they own it, or a checklist item
 * is theirs): a notice "New todo for you", and a message to the notify
 * agent when `projects.cards.notify.on` names `new_person_card`. Once per
 * card: `notified_new` in the history records it, and an update that
 * gives the person an item later asks for it (`alreadyNotifiedNew`). The
 * notice goes when the person moves, edits, ticks or archives the card.
 * Under the cards lock.
 */
async function newTodoForPerson(slug: string, project: ProjectFrontmatter, card: Card, agent: string, how: 'created' | 'updated', config: Config): Promise<void> {
  await record(slug, card, { ts: now(), by: agent, round: card.round, type: 'notified_new' });
  runtime.raiseNotice(noticeKey('new', slug, card.id), {
    level: 'info',
    title: `New todo for you: ${card.title}`,
    text: `${card.id} in ${project.name}, ${how === 'created' ? 'created' : 'given to you'} by ${agent}.`,
    url: cardUrl(slug, card.id),
  });
  void notifyTarget(config, 'new_person_card')
    .then((to) => {
      if (!to) return;
      return runtime.dispatchWake({ ...to, text: newPersonCardMessage(project, card, agent, how), ref: `card-${card.id}-new` });
    })
    .catch((err: unknown) => logger.warn({ msg: 'cards.notify_failed', project: slug, id: card.id, err: (err as Error).message }));
}

export interface CardEditInput extends CardTodoInput {
  title?: string;
  description?: string;
  execution?: Partial<Record<keyof CardExecution, string | null>> | null;
  instructions?: string | null;
  doneWhen?: string | null;
}

/** What an agent may change with card_update: the todo's content, not who
 *  works it, how, or where it stands. */
export const AGENT_EDIT_FIELDS = ['title', 'description', 'due', 'tags', 'checklist'] as const;
/** The person's alone: refused (403) when an agent sends them. */
export const PERSON_EDIT_FIELDS = ['owner', 'execution', 'instructions', 'doneWhen', 'starred'] as const;

/** An agent's edit names only the fields it may change. */
function requireAgentFields(patch: CardEditInput): void {
  for (const key of PERSON_EDIT_FIELDS) {
    if (patch[key] !== undefined) {
      throw new CardError(`an agent cannot change '${key}' of a card — owner, execution, working instructions, done-when and the star are the person's; card_update changes ${AGENT_EDIT_FIELDS.join(', ')}`, 403);
    }
  }
  for (const [n, item] of (patch.checklist ?? []).entries()) {
    if ('done' in (item as unknown as Record<string, unknown>)) throw new CardError(`checklist item ${n + 1}: 'done' cannot be set by an update — tick items with card_check`, 403);
  }
}

/** An agent changes a card only while it may: not Done, not archived, not
 *  while another agent's round runs on it. */
function requireAgentMayEdit(card: Card, agent: string): void {
  if (card.archived) throw new CardError(`card ${card.id} is archived — the person restores it before it changes`, 409);
  if (card.column === 'done') throw new CardError(`card ${card.id} is done — a done card does not change`, 409);
  if (card.column === 'in_progress' && card.run && card.run.agent !== agent) {
    throw new CardError(`card ${card.id}: ${card.run.agent}'s round ${card.round} runs on it — only ${card.run.agent} can change it now; leave a note with card_note`, 409);
  }
}

/** The person's actions that resolve the `changed` notice (and `new`). */
const PERSON_SAW: ReadonlySet<CardEvent['type']> = new Set(['created', 'edited', 'checked', 'moved', 'done', 'sent_back', 'archived', 'unarchived']);

/** Fields agents changed since the person last dealt with the card (moved,
 *  edited, ticked, archived it …): what the `changed` notice lists. */
export function agentChangesSince(history: CardEvent[]): { agents: string[]; fields: string[] } {
  let from = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const ev = history[i]!;
    if (ev.by === 'human' && PERSON_SAW.has(ev.type)) {
      from = i + 1;
      break;
    }
  }
  // In the order they were first changed.
  const agents = new Set<string>();
  const fields = new Set<string>();
  for (const ev of history.slice(from)) {
    if (ev.type !== 'edited' || ev.by === 'human' || ev.by === 'somora') continue;
    agents.add(ev.by);
    for (const f of ev.fields) fields.add(f);
  }
  return { agents: [...agents], fields: [...fields] };
}

/** Has the person been told "New todo for you" about this card? */
export function alreadyNotifiedNew(history: CardEvent[]): boolean {
  return history.some((ev) => ev.type === 'notified_new');
}

/** Ids of checklist items an update added for the person: new items whose
 *  holder (their assignee, else the owner) is the person. */
function personItemsAdded(project: ProjectFrontmatter, before: Card, after: Card): string[] {
  const had = new Set((before.checklist ?? []).map((i) => i.id));
  const owner = ownerOf(project, after);
  return (after.checklist ?? []).filter((i) => !had.has(i.id) && !i.done && isPerson(i.assignee ?? owner)).map((i) => i.id);
}

/**
 * Edit a card. The person (`by` absent or human) any field; an agent
 * (card_update) only title, description, due, tags and the checklist's
 * items — never what is ticked — and not in Done, archived, or while
 * another agent's round runs. A running round keeps the specification it
 * started with; the board shows "changed since start".
 *
 * After an agent's edit the person hears of it when the card is theirs or
 * they hold it (`changed`), and "New todo for you" once per card when the
 * edit gave them an item. A person at work whose card an agent now holds
 * gets it back in Ready (handed_over), as with the person's own edit.
 */
export async function editCard(slug: string, id: string, patch: CardEditInput, config: Config, by: CardActor = { human: true }): Promise<Card> {
  const agent = isAgent(by) ? by.agent : null;
  if (agent) requireAgentFields(patch);
  if (patch.owner) await validateAssignee(patch.owner, 'owner');
  const patchExecution = patch.execution === undefined ? undefined : cleanExecution(patch.execution);
  if (patch.execution !== undefined) await validateExecution(patchExecution, config);
  return withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    if (agent) requireAgentMayEdit(card, agent);
    const next: Card = { ...card };
    const fields: string[] = [];
    // Owner and execution are settled together (an agent owner is execution.agent).
    const settled = settleOwner(patch.owner !== undefined ? patch.owner : card.owner, patch.execution !== undefined ? patchExecution : card.execution);
    const execution = settled.execution;
    if (JSON.stringify(settled.owner ?? null) !== JSON.stringify(card.owner ?? null)) {
      if (settled.owner) next.owner = settled.owner;
      else delete next.owner;
      fields.push('owner');
    }
    const todo = await cleanTodo(patch, card);
    for (const key of ['checklist', 'tags', 'due', 'starred'] as const) {
      if (!(key in todo)) continue;
      const v = todo[key];
      if (JSON.stringify(v ?? null) === JSON.stringify(card[key] ?? null)) continue;
      if (v === undefined) delete next[key];
      else (next as unknown as Record<string, unknown>)[key] = v;
      fields.push(key);
    }
    if (patch.title !== undefined) {
      const t = cleanText(patch.title);
      if (!t) throw new CardError('title cannot be empty', 400);
      if (t !== card.title) (next.title = t), fields.push('title');
    }
    if (patch.description !== undefined && patch.description.trim() !== card.description) {
      next.description = patch.description.trim();
      fields.push('description');
    }
    if (JSON.stringify(execution ?? null) !== JSON.stringify(card.execution ?? null)) {
      if (patch.execution === undefined) await validateExecution(execution, config);
      if (execution) next.execution = execution;
      else delete next.execution;
      fields.push('execution');
    }
    for (const key of ['instructions', 'doneWhen'] as const) {
      if (patch[key] === undefined) continue;
      const v = cleanText(patch[key]);
      if (v === card[key]) continue;
      if (v) next[key] = v;
      else delete next[key];
      fields.push(key);
    }
    if (fields.length === 0) return card;
    const project = await projectOrThrow(slug);
    if (next.column === 'ready') requireAgentForReady(project, next);
    const before = await readCardHistory(slug, id);
    const handOver = personAtWork(next) && !isPerson(holderNow(project, next, before));
    if (handOver) requireAgentForReady(project, next);
    next.updated = now();
    await writeCard(slug, next);
    const actor = agent ?? 'human';
    await record(slug, next, { ts: next.updated, by: actor, round: next.round, type: 'edited', fields });
    if (!isPerson(holderOf(project, next))) resolveNotices(slug, id, ['yours']);
    // A new or removed due date ends the reminder that stood.
    if (fields.includes('due')) resolveNotices(slug, id, ['due']);
    if (agent) {
      logger.info({ msg: 'cards.edited', project: slug, id, by: agent, fields });
      const history = [...before, { ts: next.updated, by: actor, round: next.round, type: 'edited' as const, fields }];
      // The person's card, or one they hold (before or after): they hear what changed.
      if (isPerson(ownerOf(project, next)) || isPerson(holderNow(project, card, before)) || isPerson(holderNow(project, next, history))) {
        const changed = agentChangesSince(history);
        runtime.raiseNotice(noticeKey('changed', slug, id), {
          level: 'info',
          title: `${id} changed by ${changed.agents.join(', ')}: ${changed.fields.join(', ')}`,
          text: `"${next.title}" in ${project.name}.`,
          url: cardUrl(slug, id),
        });
      }
      // It gave the person an item (or made the card theirs): "New todo for you", once per card.
      const becameTheirs = !forThePerson(card) && forThePerson(next);
      if ((becameTheirs || personItemsAdded(project, card, next).length > 0) && !alreadyNotifiedNew(before)) {
        await newTodoForPerson(slug, project, next, agent, 'updated', config);
      }
    } else {
      // The person has seen it.
      resolveNotices(slug, id, SEEN_KINDS);
    }
    if (handOver) return handOverToReady(slug, project, next, actor);
    runtime.changed(slug, id);
    return next;
  });
}

/** The person moves a card to a column, at `index` within it (default: the end). */
export async function moveCard(slug: string, id: string, to: CardColumn, index?: number): Promise<Card> {
  return withCardsLock(slug, async () => moveLocked(slug, await cardOrThrow(slug, id), to, index));
}

/** A move by the person, under the cards lock: the bookkeeping of every
 *  move (order, history, notices). */
async function moveLocked(slug: string, card: Card, to: CardColumn, index?: number): Promise<Card> {
  const id = card.id;
  if (card.archived) throw new CardError(`card ${id} is archived — restore it first`, 409);
  // Into In progress only a start puts a card — or the person, with a
  // card they hold: "I am working on it" (no run, nothing starts).
  const taking = to === 'in_progress' && card.column !== 'in_progress';
  if (taking) {
    const project = await projectOrThrow(slug);
    if (!isPerson(holderNow(project, card, await readCardHistory(slug, id)))) {
      throw new CardError(`In progress means started: ask the card's agent to start ${id} (card_start), it then moves there with its session`, 409);
    }
  }
  if (to === 'ready' && card.column !== 'ready') requireAgentForReady(await projectOrThrow(slug), card);
  const cards = (await listCards(slug)).filter((c) => !c.archived && c.column === to && c.id !== id);
  cards.sort((a, b) => a.order - b.order);
  const at = index === undefined ? cards.length : Math.max(0, Math.min(index, cards.length));
  cards.splice(at, 0, card);
  const ts = now();
  // Renumber the column; only the cards whose order changes are written.
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i]!;
    if (c.id === id) continue;
    if (c.order !== i) await writeCard(slug, { ...c, order: i });
  }
  const from = card.column;
  const next: Card = { ...card, column: to, order: at, updated: ts };
  // Out of Ready, a chat's wish to have it started is gone.
  if (to !== 'ready') delete next.requestedFrom;
  // The person's own work: no agent round, so nothing takes it for one.
  if (taking) delete next.run;
  await writeCard(slug, next);
  if (from !== to) {
    // Out of Review (done, back to Ready …) or out of a stuck round: the person dealt with it.
    resolveNotices(slug, id, to === 'done' ? [...NOTICE_KINDS, 'due'] : NOTICE_KINDS);
    await record(slug, next, to === 'done' ? { ts, by: 'human', round: next.round, type: 'done' } : { ts, by: 'human', round: next.round, type: 'moved', from, to });
    logger.info({ msg: 'cards.moved', project: slug, id, from, to });
  }
  runtime.changed(slug, id);
  return next;
}

/** The person was at work on the card (In progress, no run) and now an
 *  agent holds it: back to Ready with `handed_over`, as in the relay, so
 *  the agent starts it the normal way. `by`: whose edit or tick did it.
 *  Under the cards lock. */
async function handOverToReady(slug: string, project: ProjectFrontmatter, card: Card, by = 'human'): Promise<Card> {
  const holder = holderNow(project, card, await readCardHistory(slug, card.id));
  const ts = now();
  const next: Card = { ...card, column: 'ready', order: endOrder(await listCards(slug), 'ready', card.id), updated: ts };
  await writeCard(slug, next);
  const toName = holder ? holderName(holder) : 'somora';
  await record(slug, next, { ts, by, round: card.round, type: 'handed_over', from: 'human', to: toName });
  resolveNotices(slug, card.id, ['yours']);
  logger.info({ msg: 'cards.handed_over', project: slug, id: card.id, round: card.round, from: 'human', to: toName });
  runtime.changed(slug, card.id);
  return next;
}

/** Review did not pass: the notes go on the card, the card goes back to
 *  Ready, and the next start is the next round in the same session. */
export async function sendBack(slug: string, id: string, notes: string): Promise<Card> {
  const text = cleanText(notes);
  if (!text) throw new CardError('notes are required: say what has to change', 400);
  return withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    if (card.column !== 'review') throw new CardError(`card ${id} is in ${card.column}, not in review`, 409);
    requireAgentForReady(await projectOrThrow(slug), card);
    const ts = now();
    const next: Card = { ...card, column: 'ready', order: endOrder(await listCards(slug), 'ready', id), updated: ts };
    await writeCard(slug, next);
    await record(slug, next, { ts, by: 'human', round: card.round, type: 'sent_back', notes: text });
    resolveNotices(slug, id);
    logger.info({ msg: 'cards.sent_back', project: slug, id, round: card.round });
    runtime.changed(slug, id);
    return next;
  });
}

export async function addNote(slug: string, id: string, text: string, by: CardActor): Promise<Card> {
  const t = cleanText(text);
  if (!t) throw new CardError('text is required', 400);
  const card = await withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    await record(slug, card, { ts: now(), by: actorName(by), round: card.round, type: 'note', text: t });
    runtime.changed(slug, id);
    return card;
  });
  // The person's note on a running card is for its agent: it goes into
  // the card session as a message (queued behind a running turn).
  if (!isAgent(by) && card.column === 'in_progress' && card.run) {
    const run = card.run;
    void runtime
      .dispatchWake({ agent: run.agent, session: run.session, text: `[card ${id}] A note from the person on your card:\n${t}`, ref: `card-${id}-note-${Date.now()}` })
      .catch((err: unknown) => logger.warn({ msg: 'cards.note_delivery_failed', project: slug, id, err: (err as Error).message }));
  }
  return card;
}

function requireCardAgent(card: Card, by: CardActor, what: string): void {
  if (personAtWork(card)) throw new CardError(`card ${card.id} is held by the person — they are working on it (In progress, no agent round); ${what} belongs to a started card`, 409);
  if (card.column !== 'in_progress' || !card.run) throw new CardError(`card ${card.id} is not in progress (it is in ${card.column}) — ${what} belongs to a started card`, 409);
  if (!isAgent(by) || by.agent !== card.run.agent) {
    throw new CardError(`only the card's agent (${card.run.agent}) can ${what} ${card.id}`, 403);
  }
  // Bound to the running round's session: a turn of an earlier round
  // (still running in another session) cannot hand in this one.
  if (by.session && by.session !== card.run.session) {
    throw new CardError(`${card.id} round ${card.round} runs in session ${card.run.session}; ${what} it from there`, 403);
  }
}

export async function setPlan(slug: string, id: string, items: Array<{ text: string; done?: boolean }>, by: CardActor): Promise<Card> {
  const clean = items.map((i) => ({ text: i.text.trim(), ...(i.done ? { done: true } : {}) })).filter((i) => i.text !== '');
  if (clean.length === 0) throw new CardError('the plan needs at least one item', 400);
  return withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    requireCardAgent(card, by, 'plan');
    await record(slug, card, { ts: now(), by: actorName(by), round: card.round, type: 'plan', items: clean });
    runtime.changed(slug, id);
    return card;
  });
}

export interface CheckInput {
  item: string;
  done: boolean;
  note?: string;
}

/**
 * Tick or untick a checklist item (design §4.1). The person ticks any
 * item. An agent only while the card is In progress and it is the card's
 * running agent: its own items freely, an item of the person only with
 * a note saying why (recorded), nobody else's. Ticking is no change to
 * the specification ("changed since start" stays as it was).
 */
export async function checkItem(slug: string, id: string, input: CheckInput, by: CardActor): Promise<Card> {
  const note = cleanText(input.note);
  return withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    if (card.archived) throw new CardError(`card ${id} is archived — restore it first`, 409);
    const at = (card.checklist ?? []).findIndex((i) => i.id === input.item.trim());
    if (at < 0) throw new CardError(`card ${id} has no checklist item '${input.item}'${card.checklist?.length ? ` (items: ${card.checklist.map((i) => i.id).join(', ')})` : ''}`, 404);
    const project = await projectOrThrow(slug);
    const item = card.checklist![at]!;
    if (isAgent(by)) {
      requireCardAgent(card, by, 'check');
      // An item without assignee is the owner's; with no owner named, the running agent's.
      const a = item.assignee ?? ownerOf(project, card) ?? { agent: by.agent };
      if ('person' in a) {
        if (!note) throw new CardError(`item ${item.id} belongs to the person — tick it only with a note saying why (e.g. "the person told me it is done")`, 403);
      } else if (a.agent !== by.agent) {
        throw new CardError(`item ${item.id} belongs to ${a.agent}, not to ${by.agent}`, 403);
      }
    }
    if (Boolean(item.done) === input.done) return card;
    const ts = now();
    const nextItem: ChecklistItem = { ...item };
    if (input.done) nextItem.done = { at: ts, by: actorName(by), ...(note ? { note } : {}) };
    else delete nextItem.done;
    const checklist = card.checklist!.map((i, n) => (n === at ? nextItem : i));
    const next: Card = { ...card, checklist, updated: ts };
    await writeCard(slug, next);
    await record(slug, next, { ts, by: actorName(by), round: card.round, type: 'checked', item: item.id, done: input.done, ...(note ? { note } : {}) });
    logger.info({ msg: 'cards.checked', project: slug, id, item: item.id, done: input.done, by: actorName(by) });
    // The person did their part: the next holder is an agent (it starts
    // from Ready by itself), and "yours" is over.
    if (!isPerson(holderOf(project, next))) resolveNotices(slug, id, ['yours']);
    if (!isAgent(by)) resolveNotices(slug, id, SEEN_KINDS);
    // The person ticked the last open item: the card goes to Review, as
    // their move — unless an agent's round runs on it (its hand-in
    // decides) or it is in Review or Done already.
    if (!isAgent(by) && input.done && !next.checklist!.some((i) => !i.done) && (next.column === 'ideas' || next.column === 'ready' || personAtWork(next))) {
      return moveLocked(slug, next, 'review');
    }
    // The person was at work on it and an agent holds it now: back to Ready.
    if (personAtWork(next)) {
      const holder = holderNow(project, next, await readCardHistory(slug, id));
      if (holder && !isPerson(holder)) return handOverToReady(slug, project, next);
    }
    runtime.changed(slug, id);
    return next;
  });
}

export interface SubmitInput {
  summary: string;
  evidence?: string;
  doneWhenMet?: string;
}

/** How a person-held item reads in a notice or a brief. */
function itemList(items: ChecklistItem[]): string {
  return items.map((i) => i.text).join('; ');
}

/**
 * The card's agent hands it in. Open checklist items for someone else
 * (the first open one is not its own) pass the card on — the relay: back
 * to Ready with `handed_over`, where an agent holder starts by itself and
 * the person gets a notice. Otherwise it goes to Review, as always.
 */
export async function submitCard(slug: string, id: string, input: SubmitInput, by: CardActor): Promise<Card> {
  const summary = cleanText(input.summary);
  if (!summary) throw new CardError('summary is required', 400);
  let passedTo: Assignee | null = null;
  const result = await withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    requireCardAgent(card, by, 'submit');
    const project = await projectOrThrow(slug);
    const ts = now();
    const runAgent = card.run!.agent;
    const nextHolder = openItems(project, card)[0]?.holder ?? null;
    passedTo = nextHolder && ('person' in nextHolder || nextHolder.agent !== runAgent) ? nextHolder : null;
    const to: CardColumn = passedTo ? 'ready' : 'review';
    const next: Card = { ...card, column: to, order: endOrder(await listCards(slug), to, id), updated: ts };
    await writeCard(slug, next);
    const evidence = cleanText(input.evidence);
    const doneWhenMet = cleanText(input.doneWhenMet);
    await record(slug, next, {
      ts,
      by: actorName(by),
      round: card.round,
      type: 'submitted',
      summary,
      ...(evidence ? { evidence } : {}),
      ...(doneWhenMet ? { doneWhenMet } : {}),
    });
    resolveNotices(slug, id, ['stuck', 'error', 'needs']);
    if (passedTo) {
      const toName = holderName(passedTo);
      await record(slug, next, { ts, by: actorName(by), round: card.round, type: 'handed_over', from: runAgent, to: toName });
      logger.info({ msg: 'cards.handed_over', project: slug, id, round: card.round, from: runAgent, to: toName });
      if ('person' in passedTo) {
        const mine = openItems(project, next).filter((o) => isPerson(o.holder)).map((o) => o.item);
        runtime.raiseNotice(noticeKey('yours', slug, id), {
          level: 'info',
          title: `${id} is yours now`,
          text: `"${card.title}": ${runAgent} handed it over (round ${card.round}). Open for you: ${itemList(mine)}`,
          url: cardUrl(slug, id),
        });
      }
      runtime.changed(slug, id);
      return next;
    }
    logger.info({ msg: 'cards.submitted', project: slug, id, round: card.round, agent: card.run?.agent });
    runtime.raiseNotice(noticeKey('review', slug, id), {
      level: 'info',
      title: `${id} ready for review`,
      text: `"${card.title}" (round ${card.round}, ${card.run?.agent ?? 'agent'}): ${summary}`,
      url: cardUrl(slug, id),
    });
    runtime.changed(slug, id);
    return next;
  });
  // What actually ran, beside the agent's own account (design §5.4) —
  // once the turn that handed in has ended, so it counts too.
  if (result.run) {
    const run = result.run;
    const job: UsedJob = { slug, id, round: result.round, agent: run.agent, session: run.session, sinceMs: Date.parse(run.startedAt) };
    if (runtime.sessionBusy(run.agent, run.session)) pendingUsed.set(`${run.agent}\0${run.session}`, job);
    else void recordUsed(job);
  }
  // The chat that said "do HC-12" hears the outcome — unless the card was
  // started from its own session (then the agent already knows).
  const from = result.run?.startedFrom;
  if (from && !(from.agent === result.run!.agent && from.session === result.run!.session)) {
    const handed = passedTo as Assignee | null;
    const text = handed
      ? `[card ${id}] "${result.title}" was passed on to ${'person' in handed ? 'the person' : handed.agent} (round ${result.round}), handed over by ${result.run!.agent}: checklist items for them are open.\nSummary: ${summary}`
      : `[card ${id}] "${result.title}" is in Review (round ${result.round}), handed in by ${result.run!.agent}.\nSummary: ${summary}`;
    void runtime.dispatchWake({ agent: from.agent, session: from.session, text, ref: `card-${id}-r${result.round}` }).catch((err: unknown) => {
      logger.warn({ msg: 'cards.submit_wake_failed', project: slug, id, to: `${from.agent}/${from.session}`, err: (err as Error).message });
    });
  }
  return result;
}

interface UsedJob {
  slug: string;
  id: string;
  round: number;
  agent: string;
  session: string;
  sinceMs: number;
}
const pendingUsed = new Map<string, UsedJob>();

async function recordUsed(job: UsedJob): Promise<void> {
  try {
    const used = await runtime.collectUsed(job.agent, job.session, job.sinceMs);
    if (!used) return;
    await appendCardEvent(job.slug, job.id, { ts: now(), by: 'somora', round: job.round, type: 'used', used });
    runtime.changed(job.slug, job.id);
  } catch (err) {
    logger.warn({ msg: 'cards.used_failed', project: job.slug, id: job.id, err: (err as Error).message });
  }
}

/** A turn in this session settled: a hand-in made during it gets its
 *  "Used" now (the server calls this for every settled turn). */
export async function flushUsed(agent: string, session: string): Promise<void> {
  const key = `${agent}\0${session}`;
  const job = pendingUsed.get(key);
  if (!job || runtime.sessionBusy(agent, session)) return;
  pendingUsed.delete(key);
  await recordUsed(job);
}

export async function setArchived(slug: string, id: string, archived: boolean): Promise<Card> {
  return withCardsLock(slug, async () => {
    const card = await cardOrThrow(slug, id);
    if (card.archived === archived) return card;
    if (archived && card.column === 'in_progress') throw new CardError(`card ${id} is in progress — move it out of In progress first`, 409);
    const ts = now();
    const next: Card = { ...card, archived, updated: ts };
    if (archived) next.archivedAt = ts;
    else {
      delete next.archivedAt;
      next.order = endOrder(await listCards(slug), card.column, id);
    }
    await writeCard(slug, next);
    await record(slug, next, { ts, by: 'human', round: card.round, type: archived ? 'archived' : 'unarchived' });
    if (archived) resolveNotices(slug, id, [...NOTICE_KINDS, 'due']);
    runtime.changed(slug, id);
    return next;
  });
}

// ── start ──────────────────────────────────────────────────────────

const MODE_TEXT = {
  self: (_e: CardExecution) => 'Self: you do the work yourself, in this session.',
  tmux: (e: CardExecution) =>
    `Via tmux: you orchestrate and the coding work runs in tmux with the tmux tool${e.tool ? `, using the coding agent ${e.tool}` : ''}${e.toolModel ? ` with the model ${e.toolModel}` : ''}. Hand in only when every tmux session you started is idle and none waits for an approval.`,
  builder: (e: CardExecution) =>
    `Builder: hand the order to the builder agent ${e.builder ?? '(none named — pick one)'} with builder_dispatch and wait for its report; review its work and hand in the card yourself.`,
} as const;

function indent(text: string): string {
  return text
    .split('\n')
    .map((l) => `  ${l}`)
    .join('\n');
}

/** The brief's checklist section (design §4.2): every item, its state
 *  and whom it belongs to, the agent's own marked. Empty without one. */
function checklistLines(project: ProjectFrontmatter, card: Card, agent: string | undefined): string[] {
  if (!card.checklist?.length) return [];
  const owner = ownerOf(project, card);
  const out = ['Checklist (the card is passed along it: whoever the first open item belongs to holds the card):'];
  for (const item of card.checklist) {
    const a = item.assignee ?? owner;
    const who = !a ? 'unassigned' : 'person' in a ? 'the person' : a.agent === agent ? 'YOU' : a.agent;
    out.push(`- [${item.done ? 'x' : ' '}] ${item.id}: ${item.text} — ${who}${item.done?.note ? ` (ticked: ${item.done.note})` : ''}`);
  }
  out.push(
    'Work only on your items (marked YOU). Tick each with card_check when it is done, then call card_submit. ' +
      'If items for others are still open then, the card is passed on to the next one instead of going to Review. ' +
      'Tick an item of the person only when the person told you it is done, and say so in the note.',
  );
  return out;
}

/** The order the card's turn carries. */
export function cardBrief(project: ProjectFrontmatter, card: Card, spec: CardSpec, round: number, opts: { notes?: string; sameSession: boolean }): string {
  const e = spec.execution;
  const lines: string[] = [];
  lines.push(`[card ${card.id} · round ${round}] Work on card ${card.id} of project "${project.name}" (${project.slug}).`);
  lines.push('', `Title: ${card.title}`);
  lines.push('', 'Execution:', `- ${MODE_TEXT[e.mode ?? 'self'](e)}`);
  if (e.model) lines.push(`- This session runs on the model ${e.model}.`);
  if (spec.instructions.project || spec.instructions.card) {
    lines.push('', 'Working instructions — these take precedence over the execution above:');
    if (spec.instructions.project) lines.push('For every card of this project:', indent(spec.instructions.project));
    if (spec.instructions.card) lines.push('For this card:', indent(spec.instructions.card));
  }
  if (spec.doneWhen) lines.push('', 'Done when:', indent(spec.doneWhen));
  if (card.description) lines.push('', 'Description:', indent(card.description));
  const checklist = checklistLines(project, card, e.agent);
  if (checklist.length) lines.push('', ...checklist);
  if (opts.notes) {
    lines.push('', `Round ${round}: the card came back from Review with these notes:`, indent(opts.notes));
    lines.push(
      opts.sameSession
        ? 'Your earlier rounds are above in this session; reuse tmux sessions from them that are still alive. Fix what the notes name.'
        : 'This is a fresh session; the card history above is all you have of the earlier rounds. Fix what the notes name.',
    );
  }
  lines.push(
    '',
    'How to work the card:',
    `1. First call card_plan (card ${card.id}) with how you will go about it: the sessions, tools and models you will use. It shows the person whether you read the working instructions right.`,
    '2. Use card_note for anything worth reporting on the way.',
    `3. Finish with card_submit: a summary, the evidence (commits, changed files, test results, screenshots) and what of "Done when" is met. It moves the card to Review; only the person marks it Done.`,
    'If you cannot finish, say why with card_note and stop; the card stays In progress.',
  );
  return lines.join('\n');
}

/**
 * Notes the agent starting now has not had yet: those written since the
 * card's last start while no round was running (in Ideas, Ready or
 * Review). A person's note on a running card went into its session
 * already, and the agent's own notes are its own. Exported for tests.
 */
export function unseenNotes(history: CardEvent[], agent: string): Array<{ by: string; text: string }> {
  let from = 0;
  history.forEach((ev, i) => {
    if (ev.type === 'started') from = i;
  });
  let running = history[from]?.type === 'started';
  const out: Array<{ by: string; text: string }> = [];
  for (const ev of history.slice(from)) {
    if (ev.type === 'started') running = true;
    else if (ev.type === 'submitted' || ev.type === 'sent_back' || ev.type === 'done') running = false;
    else if (ev.type === 'moved') running = ev.to === 'in_progress';
    else if (ev.type === 'note' && ev.by !== agent && (!running || ev.by !== 'human')) out.push({ by: ev.by, text: ev.text });
  }
  return out;
}

/** A compact history of the rounds after `afterRound`, for an agent that
 *  did not see them in its session. */
function historyDigest(history: CardEvent[], afterRound = 0): string {
  const out: string[] = [];
  for (const ev of history) {
    if (ev.round <= afterRound) continue;
    if (ev.type === 'plan') out.push(`round ${ev.round} plan: ${ev.items.map((i) => i.text).join('; ')}`);
    else if (ev.type === 'note') out.push(`round ${ev.round} note (${ev.by}): ${ev.text}`);
    else if (ev.type === 'submitted') out.push(`round ${ev.round} handed in: ${ev.summary}${ev.evidence ? ` — evidence: ${ev.evidence}` : ''}`);
    else if (ev.type === 'sent_back') out.push(`round ${ev.round} sent back: ${ev.notes}`);
    else if (ev.type === 'handed_over') out.push(`round ${ev.round} passed on to ${ev.to === 'human' ? 'the person' : ev.to}`);
    else if (ev.type === 'checked') out.push(`round ${ev.round} item ${ev.item} ${ev.done ? 'ticked' : 'unticked'} by ${ev.by === 'human' ? 'the person' : ev.by}${ev.note ? `: ${ev.note}` : ''}`);
  }
  return out.join('\n');
}

/** `card-hc-12`, or `card-hc-12-2` … when a live session of the agent
 *  already carries the name (an older card of that id, removed by hand). */
async function freeCardSlug(agent: string, id: string): Promise<string> {
  const base = `card-${id.toLowerCase()}`;
  for (let n = 1; n < 100; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    if ((await findLiveSessionsBySlug(agent, slug)).length === 0) return slug;
  }
  throw new CardError(`no free session name for card ${id}`, 409);
}

export interface StartResult {
  queued?: false;
  card: Card;
  agent: string;
  session: string;
  round: number;
  freshSession: boolean;
}

/** The agent works another card in the same folder: this one waits at
 *  the top of Ready and starts when that one is handed in. */
export interface QueuedResult {
  queued: true;
  card: Card;
  agent: string;
  /** The card the agent works on now. */
  behind: string;
}

/** Thrown to the scheduler for a card whose agent is busy in its folder. */
export class CardBusyError extends CardError {
  constructor(
    message: string,
    readonly behind: string,
  ) {
    super(message, 409);
  }
}

/**
 * Start a card: claim it (Ideas or Ready → In progress), find or create
 * its card session, pin the project there (so its working folder
 * applies), set the model, record the specification and dispatch the
 * turn. A second start of the same card gets 409.
 */
/** One claim at a time across all projects: "one card per agent and
 *  folder" spans projects that share a folder, which the per-project
 *  cards lock cannot see. Claims are a few file writes. */
let claimChain: Promise<unknown> = Promise.resolve();
function withClaimLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = claimChain.then(fn, fn);
  claimChain = run.catch(() => undefined);
  return run;
}

export async function startCard(slug: string, id: string, by: CardActor, config: Config): Promise<StartResult | QueuedResult> {
  const claimed = await withClaimLock(() => withCardsLock(slug, async (): Promise<Claimed | QueuedResult> => {
    const project = await projectOrThrow(slug);
    const card = await cardOrThrow(slug, id);
    if (card.archived) throw new CardError(`card ${id} is archived`, 409);
    if (personAtWork(card)) throw new CardError(`card ${id} is held by the person — they are working on it (In progress); no agent has anything to do on it now`, 409);
    if (card.column === 'in_progress') throw new CardError(`card ${id} is already started (${card.run ? `${card.run.agent}, session ${card.run.session}` : 'no session'})`, 409);
    if (card.column === 'review') throw new CardError(`card ${id} is in Review — it is started again after the person sends it back`, 409);
    if (card.column === 'done') throw new CardError(`card ${id} is done`, 409);
    // somora starts only what is still in Ready: the person may have taken it back.
    if ('system' in by && card.column !== 'ready') throw new CardError(`card ${id} is no longer in Ready`, 409);
    if (card.run && runtime.sessionBusy(card.run.agent, card.run.session)) {
      throw new CardError(`card ${id}: its round ${card.round} is still running in ${card.run.agent}'s session ${card.run.session} — stop that turn first`, 409);
    }
    // The holder starts (the relay): the card's agent, or the agent of the
    // first open checklist item, which works its items itself (self, its
    // own model) when it is not the card's agent. A card whose last item
    // the person ticked is theirs until it moves on (holderNow).
    const holder = holderNow(project, card, await readCardHistory(slug, id));
    if (holder && 'person' in holder) {
      const mine = openItems(project, card).filter((o) => isPerson(o.holder)).map((o) => o.item);
      throw new CardError(`card ${id} is held by the person${mine.length ? ` (open: ${itemList(mine)})` : ''} — no agent has anything to do on it now`, 409);
    }
    const agent = holder?.agent;
    if (!agent) throw new CardError(`card ${id} names no agent and project '${slug}' has no default agent — pick an agent on the card`, 400);
    const owner = ownerOf(project, card);
    const relay = !(owner && 'agent' in owner && owner.agent === agent);
    const spec = relay ? specFor(project, card, agent) : effectiveSpec(project, card);
    const persona = await loadPersona(agent).catch(() => null);
    if (!persona) throw new CardError(`card ${id}: agent '${agent}' does not exist`, 400);
    if (spec.execution.model && !resolveAnyRef(config, spec.execution.model)) throw new CardError(`card ${id}: model '${spec.execution.model}' is not configured`, 400);
    if (spec.execution.mode === 'builder') {
      if (!spec.execution.builder) throw new CardError(`card ${id} runs via a builder but names none — pick a builder on the card or in the project`, 400);
      const b = await loadPersona(spec.execution.builder).catch(() => null);
      if (!b || b.kind !== 'builder') throw new CardError(`card ${id}: '${spec.execution.builder}' is not a builder agent`, 400);
    }

    // One card per agent and folder (design §0.8). Asked for by a chat or
    // the person, the card waits at the top of Ready; somora's own start
    // from Ready just tries again later.
    const occupant = await occupantOf(agent, await folderKey(project), id);
    if (occupant) {
      if ('system' in by) throw new CardBusyError(`${agent} works on ${occupant.id} in the same folder`, occupant.id);
      const ts = now();
      const ready = (await listCards(slug)).filter((c) => !c.archived && c.column === 'ready' && c.id !== id).sort((a, b) => a.order - b.order);
      for (let i = 0; i < ready.length; i++) if (ready[i]!.order !== i + 1) await writeCard(slug, { ...ready[i]!, order: i + 1 });
      const requestedFrom = isAgent(by) && by.session ? { agent: by.agent, session: by.session } : card.requestedFrom;
      const next: Card = { ...card, column: 'ready', order: 0, updated: ts, ...(requestedFrom ? { requestedFrom } : {}) };
      await writeCard(slug, next);
      if (card.column !== 'ready') await record(slug, next, { ts, by: actorName(by), round: card.round, type: 'moved', from: card.column, to: 'ready' });
      // Asked for explicitly: a refusal recorded before no longer holds it back.
      await record(slug, next, { ts, by: actorName(by), round: card.round, type: 'queued', behind: occupant.id });
      resolveNotices(slug, id, ['error']);
      logger.info({ msg: 'cards.queued', project: slug, id, agent, behind: occupant.id });
      runtime.changed(slug, id);
      return { queued: true, card: next, agent, behind: occupant.id };
    }

    // Round 2+ continues in a card session this agent already had for the
    // card (the last one still there); otherwise a fresh one that gets the
    // history. An agent can come back to a card after another worked a
    // round, so the history is asked, not only the last run.
    const history = await readCardHistory(slug, id);
    const known = history.flatMap((ev) => (ev.type === 'started' && ev.agent === agent ? [ev.session] : [])).reverse();
    let session: string | null = null;
    for (const candidate of known) {
      const resolved = await resolveSessionId(agent, candidate).catch(() => null);
      if (resolved && !isSessionArchived(resolved, await sessionMetaStore.get(agent, resolved))) {
        session = resolved;
        break;
      }
    }
    const freshSession = session === null;
    if (!session) session = await createSession(agent, await freeCardSlug(agent, id));

    const round = card.round + 1;
    const ts = now();
    const startedFrom = isAgent(by) && by.session ? { agent: by.agent, session: by.session } : card.requestedFrom;
    const next: Card = {
      ...card,
      column: 'in_progress',
      order: endOrder(await listCards(slug), 'in_progress', id),
      round,
      updated: ts,
      run: { agent, session, startedAt: ts, ...(startedFrom ? { startedFrom } : {}), specHash: specHash(card, spec), ...(relay ? { relay: true as const } : {}) },
    };
    delete next.requestedFrom;
    await writeCard(slug, next);
    await record(slug, next, {
      ts,
      by: actorName(by),
      round,
      type: 'started',
      agent,
      session,
      execution: spec.execution,
      instructions: spec.instructions,
      ...(spec.doneWhen ? { doneWhen: spec.doneWhen } : {}),
      freshSession,
    });
    return { project, card: next, spec, agent, session, round, freshSession, history };
  }));
  if ('queued' in claimed) return claimed;

  const { card, spec, agent, session, round, freshSession } = claimed;
  resolveNotices(slug, id, ['stuck', 'error', 'needs', 'yours']);
  try {
    await dispatchRound(slug, claimed);
  } catch (err) {
    // Claimed but not running: back to where it came from would hide the
    // attempt; the card stays In progress with the reason in its history
    // so the person sees it and moves it back.
    const message = (err as Error).message;
    await appendCardEvent(slug, id, { ts: now(), by: 'somora', round, type: 'start_failed', error: message });
    runtime.changed(slug, id);
    logger.warn({ msg: 'cards.start_failed', project: slug, id, agent, session, err: message });
    throw new CardError(`card ${id} was claimed but its turn did not start: ${message}`, 409);
  }
  logger.info({ msg: 'cards.started', project: slug, id, agent, session, round, freshSession, mode: spec.execution.mode ?? 'self' });
  runtime.changed(slug, id);
  return { card, agent, session, round, freshSession };
}

interface Claimed {
  project: ProjectFrontmatter;
  card: Card;
  spec: CardSpec;
  agent: string;
  session: string;
  round: number;
  freshSession: boolean;
  /** The history before this start. */
  history: CardEvent[];
}

/** Pin, model, order: the round's first turn in the card session. Also
 *  used after a restart for a round whose order never reached it. */
export async function dispatchRound(slug: string, claimed: Claimed): Promise<void> {
  const { project, card, spec, agent, session, round, freshSession, history } = claimed;
  const id = card.id;
  {
    await focusProject({ agent, session, slug, via: 'card', metaStore: sessionMetaStore });
    // The card's model, or the agent's own when the card names none any
    // more (a reused session keeps an earlier round's override otherwise).
    await sessionMetaStore.update(agent, session, (m) => {
      const next = { ...m } as Record<string, unknown>;
      if (spec.execution.model) next.modelOverride = spec.execution.model;
      else delete next.modelOverride;
      return next as typeof m;
    });
    const lastSentBack = [...history].reverse().find((ev) => ev.type === 'sent_back');
    const notes = lastSentBack && lastSentBack.type === 'sent_back' && lastSentBack.round === round - 1 ? lastSentBack.notes : undefined;
    let text = cardBrief(project, card, spec, round, { ...(notes ? { notes } : {}), sameSession: !freshSession });
    if (freshSession && round > 1) {
      const digest = historyDigest(history);
      if (digest) text += `\n\nCard history so far:\n${indent(digest)}`;
    } else if (!freshSession) {
      // Back after another agent worked rounds in between: what they did.
      const lastHere = Math.max(0, ...history.flatMap((ev) => (ev.type === 'started' && ev.agent === agent && ev.session === session ? [ev.round] : [])));
      const digest = lastHere < round - 1 ? historyDigest(history, lastHere) : '';
      if (digest) text += `\n\nWhat happened on the card since your round ${lastHere} (other agents' rounds):\n${indent(digest)}`;
    }
    // Notes left on the card while it waited: the history digests above
    // carry them already; otherwise they go into the order here.
    if (!text.includes('\n\nCard history so far:') && !text.includes('\n\nWhat happened on the card since')) {
      const pending = unseenNotes(history, agent);
      if (pending.length) {
        const head = round === 1 ? 'Notes on the card' : `Notes on the card since round ${round - 1} ended`;
        text += `\n\n${head} (read them before you plan):\n${indent(pending.map((n) => `- ${n.by === 'human' ? 'the person' : n.by}: ${n.text}`).join('\n'))}`;
      }
    }
    const onFailed = (error: string, phase: 'start' | 'turn') => {
      void appendCardEvent(slug, id, { ts: now(), by: 'somora', round, ...(phase === 'start' ? { type: 'start_failed' as const, error } : { type: 'turn_error' as const, error }) })
        .then(() => runtime.changed(slug, id))
        .catch(() => undefined);
      logger.warn({ msg: phase === 'start' ? 'cards.turn_start_failed' : 'cards.turn_error', project: slug, id, agent, session, round, err: error });
    };
    await runtime.dispatchCardTurn({ agent, session, text, origin: { kind: 'card', project: slug, cardId: id, round }, onFailed });
  }
}

/** The pieces of a running round, rebuilt from the card and its history
 *  (after a restart): the history up to the round's start. */
export async function claimedOf(slug: string, card: Card): Promise<Claimed | null> {
  const project = await readProject(slug);
  if (!project || !card.run) return null;
  const all = await readCardHistory(slug, card.id);
  let at = -1;
  all.forEach((ev, i) => {
    if (ev.type === 'started' && ev.round === card.round) at = i;
  });
  if (at < 0) return null;
  const started = all[at]!;
  // The card as it is now, title to working instructions in one version:
  // an edit since the claim goes with it (the card shows changedSinceStart).
  return {
    project,
    card,
    spec: runSpec(project, card, card.run),
    agent: card.run.agent,
    session: card.run.session,
    round: card.round,
    freshSession: started.type === 'started' ? started.freshSession : false,
    history: all.slice(0, at),
  };
}
