// Cards on project boards (src/projects/cards/). The routes the clients
// use and the ones the agents' card tools call over loopback: the tools
// run in the engine's MCP child too, and only this process can start a
// turn and tell the clients, so every card write comes through here.
//
// Human-only actions (move, send back, archive, edit) have routes the
// card tools never call; the rules on what an agent may do live in the
// service and key on `by` (an agent) versus no `by` (a person).

import type { Context, Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  addNote,
  boardOf,
  CardError,
  changedSinceStart,
  configureCardRuntime,
  createCard,
  editCard,
  findCardProject,
  getCard,
  moveCard,
  sendBack,
  setArchived,
  setPlan,
  startCard,
  submitCard,
} from '../../projects/cards/service.ts';
import { CARD_COLUMNS, type Card, type CardActor } from '../../projects/cards/types.ts';
import { readProject } from '../../projects/store.ts';
import { PROJECT_SLUG_RE, type ProjectFrontmatter } from '../../projects/types.ts';
import type { TurnOrigin } from '../../types/turn-origin.ts';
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

const CreateBody = z.object({
  title: z.string(),
  description: z.string().optional(),
  column: z.enum(CARD_COLUMNS).optional(),
  execution: ExecutionInput,
  instructions: z.string().nullable().optional(),
  doneWhen: z.string().nullable().optional(),
  by: ByAgent.optional(),
});
const EditBody = z
  .object({
    title: z.string().optional(),
    description: z.string().optional(),
    execution: ExecutionInput,
    instructions: z.string().nullable().optional(),
    doneWhen: z.string().nullable().optional(),
  })
  .strict();
const MoveBody = z.object({ column: z.enum(CARD_COLUMNS), index: z.number().int().min(0).optional() });
const SendBackBody = z.object({ notes: z.string() });
const NoteBody = z.object({ text: z.string(), by: ByAgent.optional() });
const StartBody = z.object({ by: ByAgent.optional() });
const PlanBody = z.object({ by: ByAgent, items: z.array(z.object({ text: z.string(), done: z.boolean().optional() })).min(1) });
const SubmitBody = z.object({ by: ByAgent, summary: z.string(), evidence: z.string().optional(), doneWhenMet: z.string().optional() });

/** What a card looks like to a client: the card plus what the server knows about it right now. */
export interface CardView extends Card {
  /** A turn runs in the card's session. */
  running: boolean;
  /** The specification changed after this round started. */
  changedSinceStart: boolean;
}

function view(project: ProjectFrontmatter, card: Card): CardView {
  const running = card.column === 'in_progress' && card.run ? getSessionLockStatus(card.run.agent, card.run.session).busy : false;
  return { ...card, running, changedSinceStart: changedSinceStart(project, card) };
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
      void startTurn({ agent, session, text, workId, origin })
        .then((result) => {
          if (!result) onFailed('the turn did not start', 'start');
          else if (result.error) onFailed(result.error, 'turn');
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
    changed: publishCardChange,
    sessionBusy: (agent, session) => {
      const st = getSessionLockStatus(agent, session);
      return st.busy || st.queueLength > 0;
    },
  });
}

export function registerCardRoutes(app: Hono): void {
  configureRuntime();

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
      return c.json({ prefix: board.prefix, cards: board.cards.map((card) => view(project, card)) });
    }),
  );

  app.post('/projects/:slug/cards', (c) =>
    act(c, async (slug) => {
      const b = await body(c, CreateBody);
      if (!b.ok) return b.res;
      const { by, ...input } = b.data;
      const card = await createCard(slug, input, actor(by), config);
      return c.json({ card: view(await projectOf(slug), card) }, 201);
    }),
  );

  app.get('/projects/:slug/cards/:id', (c) =>
    act(c, async (slug, id) => {
      const { card, history } = await getCard(slug, id);
      return c.json({ card: view(await projectOf(slug), card), history });
    }),
  );

  app.patch('/projects/:slug/cards/:id', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, EditBody);
      if (!b.ok) return b.res;
      const card = await editCard(slug, id, b.data, config);
      return c.json({ card: view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/move', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, MoveBody);
      if (!b.ok) return b.res;
      const card = await moveCard(slug, id, b.data.column, b.data.index);
      return c.json({ card: view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/send-back', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, SendBackBody);
      if (!b.ok) return b.res;
      const card = await sendBack(slug, id, b.data.notes);
      return c.json({ card: view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/note', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, NoteBody);
      if (!b.ok) return b.res;
      const card = await addNote(slug, id, b.data.text, actor(b.data.by));
      return c.json({ card: view(await projectOf(slug), card) });
    }),
  );

  for (const [path, archived] of [['archive', true], ['unarchive', false]] as const) {
    app.post(`/projects/:slug/cards/:id/${path}`, (c) =>
      act(c, async (slug, id) => {
        const card = await setArchived(slug, id, archived);
        return c.json({ card: view(await projectOf(slug), card) });
      }),
    );
  }

  app.post('/projects/:slug/cards/:id/start', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, StartBody);
      if (!b.ok) return b.res;
      const r = await startCard(slug, id, actor(b.data.by), config);
      return c.json({ card: view(await projectOf(slug), r.card), agent: r.agent, session: r.session, round: r.round, freshSession: r.freshSession }, 202);
    }),
  );

  app.post('/projects/:slug/cards/:id/plan', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, PlanBody);
      if (!b.ok) return b.res;
      const card = await setPlan(slug, id, b.data.items, actor(b.data.by));
      return c.json({ card: view(await projectOf(slug), card) });
    }),
  );

  app.post('/projects/:slug/cards/:id/submit', (c) =>
    act(c, async (slug, id) => {
      const b = await body(c, SubmitBody);
      if (!b.ok) return b.res;
      const { by, ...input } = b.data;
      const card = await submitCard(slug, id, input, actor(by));
      return c.json({ card: view(await projectOf(slug), card) });
    }),
  );

  // A card by its id alone (`HC-12`): the prefix names the project.
  app.get('/cards/:id', async (c) => {
    const g = gate(c);
    if (g) return g;
    const id = c.req.param('id').toUpperCase();
    const slug = await findCardProject(id);
    if (!slug) return c.json({ error: `no project has cards named like '${id}'` }, 404);
    try {
      const { card, history } = await getCard(slug, id);
      return c.json({ project: slug, card: view(await projectOf(slug), card), history });
    } catch (err) {
      if (err instanceof CardError) return c.json({ error: err.message }, err.status);
      return c.json({ error: (err as Error).message }, 500);
    }
  });
}
