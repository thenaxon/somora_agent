// Cards on project boards (src/projects/cards/). The routes the clients
// use and the ones the agents' card tools call over loopback: the tools
// run in the engine's MCP child too, and only this process can start a
// turn and tell the clients, so every card write comes through here.
//
// Human-only actions (move, send back, archive) have routes the card
// tools never call; the rules on what an agent may do live in the
// service and key on `by` (an agent) versus no `by` (a person). An edit
// with `by` is card_update: the agent's fields only.

import type { Context, Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  addNote,
  boardOf,
  CardError,
  changedSinceStart,
  checkItem,
  configureCardRuntime,
  createCard,
  AGENT_EDIT_FIELDS,
  editCard,
  findCardProject,
  flushUsed,
  getCard,
  holderNow,
  moveCard,
  PERSON_EDIT_FIELDS,
  sendBack,
  setArchived,
  setPlan,
  startCard,
  submitCard,
} from '../../projects/cards/service.ts';
import { AssigneeSchema, CARD_COLUMNS, type Assignee, type Card, type CardActor, type CardEvent } from '../../projects/cards/types.ts';
import { DUE_FILTERS, dueAtIso, dueTimeOf, OVERVIEW_SCOPES, overviewMatches, projectBadge } from '../../projects/cards/overview.ts';
import { readProject } from '../../projects/store.ts';
import { PROJECT_SLUG_RE, type ProjectFrontmatter } from '../../projects/types.ts';
import type { TurnOrigin } from '../../types/turn-origin.ts';
import { cardTick, configureCardAuto, kickScheduler, liveCardStates, onCardTurnSettled, statesFor, usedFromRows, type CardProbe } from '../../projects/cards/auto.ts';
import { readCardHistory } from '../../projects/cards/store.ts';
import type { CardHandoff, CardState, CardTmux } from '../../projects/cards/types.ts';
import { listTmuxSessions } from '../../tmux/list.ts';
import { modelForKind, resolveAnyRef } from '../../config/types.ts';
import { loadPersona } from '../../persona/loader.ts';
import { modelRef, modelUnavailable } from '../../engine/model-availability.ts';
import { getHistory, isSessionArchived, resolveSessionId, sessionMetaStore } from '../../storage/sessions.ts';
import { listTmuxOrigins, originKey } from '../../tmux/origin-store.ts';
import { readAttentionMirror } from '../../tmux/attention.ts';
import { openAsyncQuestion } from '../async-questions.ts';
import { pendingQuestion } from '../builder-questions.ts';
import type { Inbox } from '../inbox.ts';
import { onTurnSettled, STOPPED_BY_USER } from '../start-turn.ts';
import { listWork, type WorkItem } from '../work-ledger.ts';
import { publishCardChange } from '../activity-stream.ts';
import { logger } from '../logger.ts';
import { config } from '../server-state.ts';
import { DequeuedError, getSessionLockStatus } from '../session-queue.ts';
import { startTurn } from '../start-turn.ts';

import { openWork } from '../work-ledger.ts';

const ByAgent = z.object({ agent: z.string().min(1), session: z.string().min(1).optional() });
const ExecutionInput = z
  .object({
    agent: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    mode: z.enum(['self', 'tmux', 'builder']).nullable().optional(),
    tool: z.string().nullable().optional(),
    toolModel: z.string().nullable().optional(),
    builder: z.string().nullable().optional(),
  })
  .strict()
  .nullable()
  .optional();

// The todo fields (owner, checklist, tags, due, star); their rules are the service's.
const TodoInput = {
  owner: AssigneeSchema.nullable().optional(),
  checklist: z
    .array(z.object({ id: z.string().optional(), text: z.string(), assignee: AssigneeSchema.nullable().optional() }).strict())
    .nullable()
    .optional(),
  tags: z.array(z.string()).nullable().optional(),
  due: z
    .object({ at: z.string(), warn: z.object({ before: z.string() }).strict().nullable().optional() })
    .strict()
    .nullable()
    .optional(),
  starred: z.boolean().optional(),
};
const CreateBody = z.object({
  title: z.string(),
  description: z.string().optional(),
  column: z.enum(CARD_COLUMNS).optional(),
  execution: ExecutionInput,
  instructions: z.string().nullable().optional(),
  doneWhen: z.string().nullable().optional(),
  ...TodoInput,
  by: ByAgent.optional(),
});
const EditBody = z
  .object({
    title: z.string().optional(),
    description: z.string().optional(),
    execution: ExecutionInput,
    instructions: z.string().nullable().optional(),
    doneWhen: z.string().nullable().optional(),
    ...TodoInput,
    by: ByAgent.optional(),
  })
  .strict();

/** What an agent's edit (card_update) may not send: the person's fields,
 *  and what other routes do (moves, archive, the project's settings). */
const NOT_AN_EDIT = ['column', 'index', 'order', 'archived', 'showInOverview', 'run', 'round'];

/** An agent's edit body: only its fields and `by`. The person's fields and
 *  moves are refused (403), anything else is unknown (400) — by name. */
function agentEditRefusal(raw: unknown): { error: string; status: 400 | 403 } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const allowed = new Set<string>([...AGENT_EDIT_FIELDS, 'by']);
  for (const key of Object.keys(raw)) {
    if (allowed.has(key)) continue;
    if ((PERSON_EDIT_FIELDS as readonly string[]).includes(key) || NOT_AN_EDIT.includes(key)) {
      return { error: `an agent cannot change '${key}' of a card — moves, owner, execution, working instructions, done-when, the star and archiving are the person's; card_update changes ${AGENT_EDIT_FIELDS.join(', ')}`, status: 403 };
    }
    return { error: `unknown field '${key}' — card_update changes ${AGENT_EDIT_FIELDS.join(', ')}`, status: 400 };
  }
  const list = (raw as { checklist?: unknown }).checklist;
  if (Array.isArray(list)) {
    for (const [n, item] of list.entries()) {
      if (item && typeof item === 'object' && 'done' in item) return { error: `checklist item ${n + 1}: 'done' cannot be set by an update — tick items with card_check`, status: 403 };
    }
  }
  return null;
}
const MoveBody = z.object({ column: z.enum(CARD_COLUMNS), index: z.number().int().min(0).optional() });
const SendBackBody = z.object({ notes: z.string() });
const NoteBody = z.object({ text: z.string(), by: ByAgent.optional() });
const StartBody = z.object({ by: ByAgent.optional() });
const PlanBody = z.object({ by: ByAgent, items: z.array(z.object({ text: z.string(), done: z.boolean().optional() })).min(1) });
const SubmitBody = z.object({ by: ByAgent, summary: z.string(), evidence: z.string().optional(), doneWhenMet: z.string().optional() });
const CheckBody = z.object({ item: z.string().min(1), done: z.boolean(), note: z.string().optional(), by: ByAgent.optional() });

/** What a card looks like to a client: the card plus what the server knows about it right now. */
export interface CardView extends Card {
  /** A turn runs in the card's session. */
  running: boolean;
  /** The specification changed after this round started. */
  changedSinceStart: boolean;
  /** Yours, queued, waiting for its model, running, needs you, idle, stuck, error — or null. */
  state: CardState | null;
  /** Who holds the card now (the relay): the person, an agent, or null when none is named. */
  holder: Assignee | null;
  /** When it is due, as an ISO timestamp: a date without a time at
   *  `projects.cards.dueTime` (server local time). Absent without `due`. */
  dueAt?: string;
}

function viewWith(project: ProjectFrontmatter, card: Card, state: CardState | null, history: CardEvent[]): CardView {
  const running = card.column === 'in_progress' && card.run ? getSessionLockStatus(card.run.agent, card.run.session).busy : false;
  const dueAt = dueAtIso(card.due, dueTimeOf(config));
  return { ...card, running, changedSinceStart: changedSinceStart(project, card), state, holder: holderNow(project, card, history), ...(dueAt ? { dueAt } : {}) };
}

async function view(project: ProjectFrontmatter, card: Card, history?: CardEvent[]): Promise<CardView> {
  const states = await statesFor(project.slug, [card]);
  return viewWith(project, card, states.get(card.id) ?? null, history ?? (await readCardHistory(project.slug, card.id)));
}

/** A card of the cross-project overview: as on the board, plus its project. */
export interface OverviewCardView extends CardView {
  project: { slug: string; name: string; color?: string };
}

const OverviewQuery = z.object({
  scope: z.enum(OVERVIEW_SCOPES).optional(),
  holder: z.string().min(1).optional(),
  project: z.string().min(1).optional(),
  tag: z.string().min(1).optional(),
  column: z.enum(CARD_COLUMNS).optional(),
  due: z.enum(DUE_FILTERS).optional(),
});

/** What the server knows about a card session right now. */
async function probe(agent: string, session: string): Promise<CardProbe> {
  const lock = getSessionLockStatus(agent, session);
  const question = pendingQuestion(agent, session) !== null || (await openAsyncQuestion(agent, session).catch(() => null)) !== null;
  const attention = readAttentionMirror();
  const tmuxBlocked: string[] = [];
  const tmuxRunning: string[] = [];
  for (const o of listTmuxOrigins()) {
    if (o.agent !== agent || o.session !== session) continue;
    const st = attention[originKey(o.target, o.name)]?.state;
    if (st === 'blocked') tmuxBlocked.push(o.name);
    else if (st === 'running') tmuxRunning.push(o.name);
  }
  const out = delegations(agent, session, ['queued', 'running']);
  const delegated = out.map((w) => w.target.agent);
  const delegatedAsking: string[] = [];
  for (const w of out) {
    if (await askingFor(w)) delegatedAsking.push(w.target.agent);
  }
  return {
    busy: lock.busy || lock.queueLength > 0,
    ...(lock.activeSince ? { activeSince: lock.activeSince } : {}),
    question,
    tmuxBlocked,
    tmuxRunning,
    delegated: [...new Set(delegated)],
    delegatedAsking: [...new Set(delegatedAsking)],
  };
}

/** Work a card session handed to another agent: asks and helpers, not
 *  its own jobs (a video render is work for the card session itself). */
function delegations(agent: string, session: string, states?: WorkItem['state'][]): WorkItem[] {
  return listWork({ requester: { agent, session }, ...(states ? { states } : {}) }).filter(
    (w) => (w.origin.kind === 'agent' || w.origin.kind === 'subagent') && !(w.target.agent === agent && w.target.session === session),
  );
}

/** The agent working on this item asks the person something, in this
 *  item's turn: it runs, and the question came after it started (not a
 *  question left from an earlier turn in that session). */
async function askingFor(w: WorkItem): Promise<boolean> {
  if (w.state !== 'running') return false;
  const since = w.startedAt ?? w.enqueuedAt;
  const live = pendingQuestion(w.target.agent, w.target.session);
  if (live && live.askedAt >= since) return true;
  const stored = await openAsyncQuestion(w.target.agent, w.target.session).catch(() => null);
  return Boolean(stored && stored.askedAt >= since);
}

/** The tmux sessions started from a card session, as the card shows them. */
async function cardTmux(agent: string, session: string): Promise<CardTmux[]> {
  const mine = listTmuxOrigins().filter((o) => o.agent === agent && o.session === session);
  if (mine.length === 0) return [];
  const attention = readAttentionMirror();
  const live = mine.some((o) => !o.target) ? new Map((await listTmuxSessions().catch(() => null))?.map((t) => [t.name, t] as const) ?? []) : null;
  // The session the card started, not a later one under the same name:
  // it was there when the origin was recorded (right after create).
  const same = (o: (typeof mine)[number]): boolean => {
    const t = live?.get(o.name);
    if (!t) return false;
    return t.createdEpoch === null || t.createdEpoch * 1000 <= Date.parse(o.createdAt) + 5_000;
  };
  return mine
    .map((o): CardTmux => {
      const a = attention[originKey(o.target, o.name)];
      return {
        name: o.name,
        ...(o.target ? { target: o.target } : {}),
        ...(o.kind ? { kind: o.kind } : {}),
        state: a?.state ?? null,
        ...(a?.state === 'blocked' && a.rule ? { rule: a.rule } : {}),
        ...(a?.task_started_at ? { taskSince: new Date(a.task_started_at).toISOString() } : {}),
        createdAt: o.createdAt,
        alive: o.target ? null : live ? same(o) : null,
      };
    })
    .sort((x, y) => x.createdAt.localeCompare(y.createdAt));
}

/** Work a card session handed to other agents (builders, helpers), as far as the work ledger still holds it. */
async function cardHandoffs(agent: string, session: string): Promise<CardHandoff[]> {
  const out: CardHandoff[] = [];
  for (const w of delegations(agent, session)) {
    const persona = await loadPersona(w.target.agent).catch(() => null);
    const open = w.state === 'queued' || w.state === 'running';
    out.push({
      id: w.id,
      agent: w.target.agent,
      session: w.target.session,
      builder: persona?.kind === 'builder',
      state: w.state,
      preview: w.preview,
      since: new Date(w.startedAt ?? w.enqueuedAt).toISOString(),
      ...(w.finishedAt ? { finishedAt: new Date(w.finishedAt).toISOString() } : {}),
      asking: open && (await askingFor(w)),
    });
  }
  return out;
}

/** The card's model (or the agent's own) is marked unavailable: until when. */
async function modelWait(agent: string, model: string | undefined): Promise<{ model: string; until: number } | null> {
  const persona = await loadPersona(agent).catch(() => null);
  const ref = model ?? persona?.model;
  if (!ref || !persona) return null;
  const resolved = resolveAnyRef(config, ref);
  const m = resolved ? modelForKind(resolved, persona.kind) : null;
  if (!m) return null;
  const mark = modelUnavailable(modelRef(m));
  return mark ? { model: ref, until: mark.until } : null;
}

async function sessionAlive(agent: string, session: string): Promise<boolean> {
  const id = await resolveSessionId(agent, session).catch(() => null);
  if (!id) return false;
  return !isSessionArchived(id, await sessionMetaStore.get(agent, id));
}

function actor(by: z.infer<typeof ByAgent> | undefined): CardActor {
  return by ? { agent: by.agent, ...(by.session ? { session: by.session } : {}) } : { human: true };
}

/** Wire the service to this process: turns through startTurn, changes to the activity stream. */
function configureRuntime(): void {
  configureCardRuntime({
    async dispatchCardTurn({ agent, session, text, origin, onFailed }) {
      const workId = `card-${randomUUID()}`;
      openWork({ id: workId, origin, target: { agent, session }, text, waiting: false, wake: 'never' });
      // A turn that ran and failed is recorded when it settles (auto.ts).
      void startTurn({ agent, session, text, workId, origin })
        .then((result) => {
          if (!result) onFailed('the turn did not start', 'start');
        })
        .catch((err: unknown) => {
          // Taken out of the queue by the person: not a failure of the card.
          if (err instanceof DequeuedError) return;
          onFailed((err as Error).message, 'start');
        });
    },
    async dispatchWake({ agent, session, text, ref }) {
      const origin: TurnOrigin = { kind: 'wake', about: 'system', ref, cause: 'card' };
      const workId = `card-wake-${randomUUID()}`;
      openWork({ id: workId, origin, target: { agent, session }, text, waiting: false, wake: 'never' });
      void startTurn({ agent, session, text, workId, origin }).catch((err: unknown) => {
        if (err instanceof DequeuedError) return;
        logger.warn({ msg: 'cards.wake_failed', agent, session, err: (err as Error).message });
      });
    },
    changed: (project, id) => {
      publishCardChange(project, id);
      kickScheduler();
    },
    sessionBusy: (agent, session) => {
      const st = getSessionLockStatus(agent, session);
      return st.busy || st.queueLength > 0;
    },
    raiseNotice: (key, n) => inbox?.raise(key, { kind: 'card', ...n }, { count: false }),
    resolveNotice: (key) => inbox?.resolve(key),
    collectUsed: async (agent, session, sinceMs) => usedFromRows(await getHistory(agent, session), sinceMs),
  });
  configureCardAuto({
    config: () => config,
    probe,
    modelWait,
    sessionAlive,
    sessionRows: (agent, session) => getHistory(agent, session),
    dispatchWake: async ({ agent, session, text, ref }) => {
      const origin: TurnOrigin = { kind: 'wake', about: 'system', ref, cause: 'card' };
      const workId = `card-wake-${randomUUID()}`;
      openWork({ id: workId, origin, target: { agent, session }, text, waiting: false, wake: 'never' });
      void startTurn({ agent, session, text, workId, origin }).catch((err: unknown) => {
        if (err instanceof DequeuedError) return;
        logger.warn({ msg: 'cards.wake_failed', agent, session, err: (err as Error).message });
      });
    },
    changed: (project, id) => {
      publishCardChange(project, id);
      kickScheduler();
    },
    raiseNotice: (key, n) => inbox?.raise(key, { kind: 'card', ...n }, { count: false }),
    resolveNotice: (key) => inbox?.resolve(key),
  });
}

let inbox: Inbox | null = null;
let tickTimer: NodeJS.Timeout | null = null;
/** How often cards are looked at without an event: model marks running
 *  out, a tmux approval that has waited a while, states to refresh. */
const CARD_TICK_MS = 30_000;

export function registerCardRoutes(app: Hono, deps: { inbox?: Inbox; tick?: boolean } = {}): void {
  inbox = deps.inbox ?? null;
  configureRuntime();
  // Every turn in a card session: a failure goes on the card, an end
  // without a hand-in gets its reminder (auto.ts).
  onTurnSettled(({ agent, session, origin, result, error }) => {
    if (!/_card-/.test(session)) return;
    void flushUsed(agent, session).catch(() => undefined);
    const outcome = error ? (error instanceof DequeuedError ? 'skipped' : 'threw') : !result ? 'skipped' : result.error === STOPPED_BY_USER ? 'stopped' : result.error ? 'failed' : 'ok';
    const message = error ? (error as Error).message : result?.error;
    void onCardTurnSettled({ agent, session, order: origin.kind === 'card', outcome, ...(message ? { error: message } : {}) }).catch((err: unknown) =>
      logger.warn({ msg: 'cards.turn_settled_failed', agent, session, err: (err as Error).message }),
    );
  });
  if (!tickTimer && deps.tick !== false) {
    tickTimer = setInterval(() => {
      void cardTick().catch((err: unknown) => logger.warn({ msg: 'cards.tick_failed', err: (err as Error).message }));
    }, CARD_TICK_MS);
    tickTimer.unref?.();
  }

  function gate(c: Context): Response | null {
    if (!config.projects?.enabled) return c.json({ error: 'projects feature is disabled (config.projects.enabled=false)' }, 503);
    return null;
  }

  async function body<T>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; data: T } | { ok: false; res: Response }> {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = schema.safeParse(raw);
    if (parsed.success) return { ok: true, data: parsed.data };
    const issue = parsed.error.issues[0];
    return { ok: false, res: c.json({ error: `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}` }, 400) };
  }

  /** Run a card action; CardError carries its status, anything else is a 500. */
  async function act(c: Context, fn: (slug: string, id: string) => Promise<Response>): Promise<Response> {
    const g = gate(c);
    if (g) return g;
    const slug = c.req.param('slug') ?? '';
    if (!PROJECT_SLUG_RE.test(slug)) return c.json({ error: `invalid project slug '${slug}'` }, 400);
    try {
      return await fn(slug, c.req.param('id') ?? '');
    } catch (err) {
      if (err instanceof CardError) return c.json({ error: err.message }, err.status);
      logger.error({ msg: 'cards.route_failed', path: c.req.path, err: (err as Error).message });
      return c.json({ error: (err as Error).message }, 500);
    }
  }

  async function projectOf(slug: string): Promise<ProjectFrontmatter> {
    const p = await readProject(slug);
    if (!p) throw new CardError(`project '${slug}' does not exist`, 404);
    return p;
  }

  app.get('/projects/:slug/cards', (c) =>
    act(c, async (slug) => {
      const board = await boardOf(slug, { includeArchived: c.req.query('includeArchived') === 'true' });
      const project = await projectOf(slug);
      const states = await statesFor(slug, board.cards);
      const cards = await Promise.all(board.cards.map(async (card) => viewWith(project, card, states.get(card.id) ?? null, await readCardHistory(slug, card.id))));
      return c.json({ prefix: board.prefix, cards });
    }),
  );

  app.post('/projects/:slug/cards', (c) =>
    act(c, async (slug) => {
      const b = await body(c, CreateBody);
      if (!b.ok) return b.res;
      const { by, ...input } = b.data;
      const card = await createCard(slug, input, actor(by), config);
      return c.json({ card: await view(await projectOf(slug), card) }, 201);
    }),
  );

  app.get('/projects/:slug/cards/:id', (c) =>
    act(c, async (slug, id) => {
      const { card, history } = await getCard(slug, id);
      const run = card.run;
      const [tmux, handoffs] = run ? await Promise.all([cardTmux(run.agent, run.session), cardHandoffs(run.agent, run.session)]) : [[], []];
      return c.json({ card: await view(await projectOf(slug), card, history), history, tmux, handoffs });
    }),
  );

  // The person's edit; with `by`, an agent's (card_update): its fields only.
  app.patch('/projects/:slug/cards/:id', (c) =>
    act(c, async (slug, id) => {
      const raw: unknown = await c.req.json().catch(() => ({}));
      if (raw && typeof raw === 'object' && 'by' in raw) {
        const refused = agentEditRefusal(raw);
        if (refused) return c.json({ error: refused.error }, refused.status);
      }
      const parsed = EditBody.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return c.json({ error: `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}` }, 400);
      }
      const { by, ...patch } = parsed.data;
      const card = await editCard(slug, id, patch, config, actor(by));
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/move', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, MoveBody);
      if (!b.ok) return b.res;
      const card = await moveCard(slug, id, b.data.column, b.data.index);
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/send-back', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, SendBackBody);
      if (!b.ok) return b.res;
      const card = await sendBack(slug, id, b.data.notes);
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/note', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, NoteBody);
      if (!b.ok) return b.res;
      const card = await addNote(slug, id, b.data.text, actor(b.data.by));
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  for (const [path, archived] of [['archive', true], ['unarchive', false]] as const) {
    app.post(`/projects/:slug/cards/:id/${path}`, (c) =>
      act(c, async (slug, id) => {
        const card = await setArchived(slug, id, archived);
        return c.json({ card: await view(await projectOf(slug), card) });
      }),
    );
  }

  app.post('/projects/:slug/cards/:id/start', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, StartBody);
      if (!b.ok) return b.res;
      const r = await startCard(slug, id, actor(b.data.by), config);
      if (r.queued) return c.json({ card: await view(await projectOf(slug), r.card), agent: r.agent, queued: true, behind: r.behind }, 202);
      return c.json({ card: await view(await projectOf(slug), r.card), agent: r.agent, session: r.session, round: r.round, freshSession: r.freshSession }, 202);
    }),
  );

  app.post('/projects/:slug/cards/:id/plan', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, PlanBody);
      if (!b.ok) return b.res;
      const card = await setPlan(slug, id, b.data.items, actor(b.data.by));
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/submit', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, SubmitBody);
      if (!b.ok) return b.res;
      const { by, ...input } = b.data;
      const card = await submitCard(slug, id, input, actor(by));
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  // Tick or untick a checklist item: the person any; an agent only on its
  // running card, its own items, the person's only with a note.
  app.post('/projects/:slug/cards/:id/check', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, CheckBody);
      if (!b.ok) return b.res;
      const { by, ...input } = b.data;
      const card = await checkItem(slug, id, input, actor(by));
      return c.json({ card: await view(await projectOf(slug), card) });
    }),
  );

  // The cross-project overview (design §5.1): what concerns the person
  // (scope=default) or every live card (scope=all), narrowed by holder,
  // project, tag, column and due date. Each card as on the board, plus
  // its project; in board order within a project, projects by name.
  app.get('/cards', async (c) => {
    const g = gate(c);
    if (g) return g;
    const parsed = OverviewQuery.safeParse(c.req.query());
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return c.json({ error: `${issue?.path.join('.') || 'query'}: ${issue?.message ?? 'invalid'}` }, 400);
    }
    const q = parsed.data;
    try {
      const now = new Date();
      const dueTime = dueTimeOf(config);
      const out: OverviewCardView[] = [];
      for (const e of await liveCardStates()) {
        if (q.project && e.project.slug !== q.project) continue;
        const history = await readCardHistory(e.project.slug, e.card.id);
        const v = viewWith(e.project, e.card, e.state, history);
        if (!overviewMatches({ project: e.project, card: e.card, state: e.state, holder: v.holder }, q, now, dueTime)) continue;
        out.push({ ...v, project: projectBadge(e.project) });
      }
      out.sort((a, b) => a.project.name.localeCompare(b.project.name) || a.project.slug.localeCompare(b.project.slug) || a.order - b.order);
      return c.json({ scope: q.scope ?? 'default', total: out.length, cards: out });
    } catch (err) {
      logger.error({ msg: 'cards.route_failed', path: c.req.path, err: (err as Error).message });
      return c.json({ error: (err as Error).message }, 500);
    }
  });

  // A card by its id alone (`HC-12`): the prefix names the project.
  app.get('/cards/:id', async (c) => {
    const g = gate(c);
    if (g) return g;
    const id = c.req.param('id').toUpperCase();
    const slug = await findCardProject(id);
    if (!slug) return c.json({ error: `no project has cards named like '${id}'` }, 404);
    try {
      const { card, history } = await getCard(slug, id);
      return c.json({ project: slug, card: await view(await projectOf(slug), card, history), history });
    } catch (err) {
      if (err instanceof CardError) return c.json({ error: err.message }, err.status);
      return c.json({ error: (err as Error).message }, 500);
    }
  });
}
