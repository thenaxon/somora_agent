// Card tools — the agents' side of the project boards
// (src/projects/cards/). Every call goes to the main server's card
// routes over loopback, also when the tool runs in the main process:
// the server is the one writer of card files, and only it can start a
// card's turn and tell the clients.
//
// What an agent may do is decided there, not here: it creates cards in
// Ideas only, changes a card's title, description, due date, tags and
// checklist items (card_update), starts a card (In progress), ticks its
// checklist items and hands it in (Review, or back to Ready for the next
// holder when items for someone else are open). Ready, Done, "send back",
// the owner and the execution belong to the person.

import { z } from 'zod';
import { classifyFetchError, loopbackFetch } from '../../server/loopback-fetch.ts';
import type { ToolContext, ToolDefinition } from '../types.ts';

function baseUrl(): string {
  const host = process.env.SOMORA_HOST || '127.0.0.1';
  const port = process.env.SOMORA_PORT || '18737';
  const scheme = process.env.SOMORA_TLS === '1' ? 'https' : 'http';
  return `${scheme}://${host}:${port}`;
}

async function call<T>(tool: string, method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await loopbackFetch(`${baseUrl()}${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    const c = classifyFetchError(err);
    throw new Error(`${tool} [${c.category}${c.code ? '/' + c.code : ''}]: ${c.message}`);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(`${tool}: ${data.error ?? `HTTP ${res.status}`}`);
  return data;
}

function by(ctx: ToolContext): { agent: string; session?: string } {
  return { agent: ctx.agent, ...(ctx.session ? { session: ctx.session } : {}) };
}

const available = (ctx: ToolContext): boolean => Boolean(ctx.config.projects?.enabled);

/** `hc-12` → `HC-12`; the routes want the id as the card shows it. */
function normId(id: string): string {
  return id.trim().toUpperCase();
}

/** The project of a card, from its prefix. */
async function projectOf(tool: string, id: string): Promise<string> {
  const r = await call<{ project: string }>(tool, 'GET', `/cards/${encodeURIComponent(id)}`);
  return r.project;
}

function cardPath(project: string, id: string, action?: string): string {
  return `/projects/${encodeURIComponent(project)}/cards/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;
}

const COLUMNS = ['ideas', 'ready', 'in_progress', 'review', 'done'] as const;

type Assignee = { person: true } | { agent: string };

/** `"person"` or an agent's name → what the routes take. */
function assigneeOf(name: string): Assignee {
  const n = name.trim();
  return n.toLowerCase() === 'person' ? { person: true } : { agent: n };
}

/** What the routes hand out → `"person"` or the agent's name. */
function nameOf(a: Assignee | null | undefined): string | undefined {
  return !a ? undefined : 'person' in a ? 'person' : a.agent;
}

/** `2/3`: ticked of all checklist items. */
function progressOf(checklist: Array<{ done?: unknown }> | undefined): string | undefined {
  return checklist?.length ? `${checklist.filter((i) => i.done).length}/${checklist.length}` : undefined;
}

// ─── card_list ──────────────────────────────────────────────────────

const ListInput = z.object({
  project: z.string().min(1).optional(),
  column: z.enum(COLUMNS).optional(),
  agent: z.string().min(1).optional(),
  scope: z.enum(['default', 'all']).optional(),
  holder: z.string().min(1).optional(),
  tag: z.string().min(1).optional(),
  due: z.enum(['overdue', 'today', 'week']).optional(),
});

interface CardLite {
  id: string;
  title: string;
  column: string;
  round: number;
  execution?: { agent?: string; mode?: string };
  run?: { agent: string; session: string };
  running: boolean;
  archived: boolean;
  owner?: Assignee;
  holder?: Assignee | null;
  checklist?: Array<{ done?: unknown }>;
  tags?: string[];
  due?: { at: string; warn?: { before: string } };
  starred?: boolean;
  state?: { kind: string } | null;
  project?: { slug: string; name: string };
}

/** One card as card_list shows it. */
function liteRow(c: CardLite, withProject: boolean): Record<string, unknown> {
  return {
    id: c.id,
    title: c.title,
    ...(withProject && c.project ? { project: c.project.slug } : {}),
    column: c.column,
    ...(c.round > 0 ? { round: c.round } : {}),
    ...(c.run ? { agent: c.run.agent, session: c.run.session } : c.execution?.agent ? { agent: c.execution.agent } : {}),
    ...(c.execution?.mode ? { mode: c.execution.mode } : {}),
    ...(c.running ? { running: true } : {}),
    ...(withProject && c.state ? { state: c.state.kind } : {}),
    ...(c.owner ? { owner: nameOf(c.owner) } : {}),
    ...(c.holder ? { holder: nameOf(c.holder) } : {}),
    ...(progressOf(c.checklist) ? { checklist: progressOf(c.checklist) } : {}),
    ...(c.tags?.length ? { tags: c.tags } : {}),
    ...(c.due ? { due: c.due } : {}),
    ...(c.starred ? { starred: true } : {}),
  };
}

const byAgent = (agent: string | undefined) => (c: CardLite): boolean =>
  !agent || c.run?.agent === agent || c.execution?.agent === agent || nameOf(c.holder) === agent;

export const cardList: ToolDefinition<z.infer<typeof ListInput>> = {
  name: 'card_list',
  description:
    "List cards. With a project: the cards on that project's board (columns ideas, ready, in_progress, review, done), optionally only one column or the cards of one agent. " +
    'Without a project: the overview across all projects — by default what concerns the person (cards the person holds, cards in Review, cards that need the person, are stuck or failed, starred cards, ' +
    'and all cards of projects shown in the overview); scope "all" for every live card. Filters: holder ("person" or an agent), tag, due (overdue, today, week), column. ' +
    'Returns id, title, column, round, the agent working it, whether a turn runs on it right now, and where set: ' +
    'the owner and the current holder ("person" or an agent), checklist progress (2/3), tags, due date and star; in the overview also the project and the state.',
  inputSchema: ListInput,
  jsonSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Project slug (project_list shows them). Leave out for the overview across all projects.' },
      column: { enum: [...COLUMNS], description: 'Only the cards in this column.' },
      agent: { type: 'string', description: "Only cards this agent works on, is set on (the card's own agent, not the project default) or holds now." },
      scope: { enum: ['default', 'all'], description: '"default" = what concerns the person, "all" = every live card. Default: "default" without a project, "all" with one.' },
      holder: { type: 'string', description: 'Only cards held now by "person" or by this agent.' },
      tag: { type: 'string', description: 'Only cards with this tag.' },
      due: { enum: ['overdue', 'today', 'week'], description: 'Only cards due: overdue (time passed), today, or this week (today and the six days after), in server local time.' },
    },
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input) {
    // The overview route: without a project, or with a project for a due
    // date or a scope (every card of the project unless the scope says so).
    if (!input.project || input.scope || input.due) {
      const q = new URLSearchParams();
      if (input.project) q.set('project', input.project);
      const scope = input.scope ?? (input.project ? 'all' : undefined);
      if (scope) q.set('scope', scope);
      for (const k of ['holder', 'tag', 'due', 'column'] as const) if (input[k]) q.set(k, input[k]!);
      const qs = q.toString();
      const r = await call<{ scope: string; cards: CardLite[] }>('card_list', 'GET', `/cards${qs ? `?${qs}` : ''}`);
      const cards = r.cards.filter(byAgent(input.agent)).map((c) => liteRow(c, true));
      return { ...(input.project ? { project: input.project } : {}), scope: r.scope, total: cards.length, cards };
    }
    const r = await call<{ prefix: string | null; cards: CardLite[] }>('card_list', 'GET', `/projects/${encodeURIComponent(input.project)}/cards`);
    const cards = r.cards
      .filter((c) => !input.column || c.column === input.column)
      .filter(byAgent(input.agent))
      .filter((c) => !input.holder || (input.holder.trim().toLowerCase() === 'person' ? nameOf(c.holder) === 'person' : nameOf(c.holder) === input.holder.trim()))
      .filter((c) => !input.tag || (c.tags ?? []).some((t) => t.toLowerCase() === input.tag!.toLowerCase()))
      .map((c) => liteRow(c, false));
    return { project: input.project, prefix: r.prefix, total: cards.length, cards };
  },
};

// ─── card_get ───────────────────────────────────────────────────────

const GetInput = z.object({ card: z.string().min(1) });

export const cardGet: ToolDefinition<z.infer<typeof GetInput>> = {
  name: 'card_get',
  description:
    'Read one card by its id (e.g. HC-12): title, column, round, execution (agent, model, mode, tool, builder), working instructions, done-when, description, ' +
    'owner ({person: true} when it is the person\'s todo) and holder, the checklist (items with id, text, assignee, done), tags, due date (at, warn.before), star, ' +
    'and its history (plan, notes, ticked items, hand-ins and hand-overs, review notes).',
  inputSchema: GetInput,
  jsonSchema: {
    type: 'object',
    properties: { card: { type: 'string', description: 'Card id, e.g. HC-12.' } },
    required: ['card'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input) {
    return call('card_get', 'GET', `/cards/${encodeURIComponent(normId(input.card))}`);
  },
};

// ─── card_create ────────────────────────────────────────────────────

const ExecutionInput = z
  .object({
    agent: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    mode: z.enum(['self', 'tmux', 'builder']).optional(),
    tool: z.string().min(1).optional(),
    toolModel: z.string().min(1).optional(),
    builder: z.string().min(1).optional(),
  })
  .strict();

const CreateInput = z.object({
  project: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  execution: ExecutionInput.optional(),
  instructions: z.string().optional(),
  doneWhen: z.string().optional(),
  owner: z.string().min(1).optional(),
  checklist: z.array(z.object({ text: z.string().min(1), assignee: z.string().min(1).optional() }).strict()).optional(),
  tags: z.array(z.string().min(1)).optional(),
  due: z.object({ at: z.string().min(1), warn: z.object({ before: z.string().min(1) }).strict().optional() }).strict().optional(),
});

export const cardCreate: ToolDefinition<z.infer<typeof CreateInput>> = {
  name: 'card_create',
  description:
    "Put a new card on a project's board. A card you create always lands in Ideas; the person decides whether it moves on. " +
    'Fields left out come from the project\'s card defaults when the card is started. The id (e.g. HC-13) comes back. ' +
    'A todo for the person: owner "person". A checklist passes the card along its items: whoever the first open item belongs to ' +
    '(its assignee, else the owner) holds the card; an agent holder starts it from Ready, the person gets it as their todo.',
  inputSchema: CreateInput,
  jsonSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Project slug.' },
      title: { type: 'string', description: 'Short name of the task.' },
      description: { type: 'string', description: 'The task in Markdown: context, links.' },
      execution: {
        type: 'object',
        description: 'Who works on it and how. Leave out what the project default should decide.',
        properties: {
          agent: { type: 'string' },
          model: { type: 'string', description: 'Model alias or provider/id.' },
          mode: { enum: ['self', 'tmux', 'builder'], description: 'self = the agent itself; tmux = it drives a coding agent in tmux; builder = it hands the order to a builder.' },
          tool: { type: 'string', description: 'tmux only: opencode, codex, claude, pi, …' },
          toolModel: { type: 'string', description: 'tmux only: the model inside that tool.' },
          builder: { type: 'string', description: 'builder only: the builder agent.' },
        },
        additionalProperties: false,
      },
      instructions: { type: 'string', description: 'Working instructions in free text; they take precedence over `execution`.' },
      doneWhen: { type: 'string', description: 'When the card counts as done.' },
      owner: { type: 'string', description: '"person" for a todo of the person, or an agent name (the same as execution.agent). Default: the project\'s agent.' },
      checklist: {
        type: 'array',
        description: 'Items in order. assignee: "person" or an agent name; left out = the owner.',
        items: { type: 'object', properties: { text: { type: 'string' }, assignee: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
      tags: { type: 'array', items: { type: 'string' }, description: 'Free tags, e.g. tax, home.' },
      due: {
        type: 'object',
        description: 'Due date: at = 2026-12-20 or 2026-12-20T14:00 (server local time); warn.before = an early warning that long before (30m, 3h, 1d, 2w).',
        properties: {
          at: { type: 'string' },
          warn: { type: 'object', properties: { before: { type: 'string' } }, required: ['before'], additionalProperties: false },
        },
        required: ['at'],
        additionalProperties: false,
      },
    },
    required: ['project', 'title'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const { project, owner, checklist, ...rest } = input;
    const body = {
      ...rest,
      ...(owner ? { owner: assigneeOf(owner) } : {}),
      ...(checklist ? { checklist: checklist.map((i) => ({ text: i.text, ...(i.assignee ? { assignee: assigneeOf(i.assignee) } : {}) })) } : {}),
      by: by(ctx),
    };
    const r = await call<{ card: { id: string; column: string } }>('card_create', 'POST', `/projects/${encodeURIComponent(project)}/cards`, body);
    return { id: r.card.id, column: r.card.column, project };
  },
};

// ─── card_update ────────────────────────────────────────────────────

const UpdateInput = z
  .object({
    card: z.string().min(1),
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    due: z
      .object({ at: z.string().min(1), warn: z.object({ before: z.string().min(1) }).strict().nullable().optional() })
      .strict()
      .nullable()
      .optional(),
    tags: z.array(z.string().min(1)).nullable().optional(),
    checklist: z
      .array(z.object({ id: z.string().min(1).optional(), text: z.string().min(1), assignee: z.string().nullable().optional() }).passthrough())
      .nullable()
      .optional(),
  })
  // Anything else goes to the server, which refuses it by name (owner,
  // column, execution …), so the agent learns what it cannot do.
  .passthrough();

export const cardUpdate: ToolDefinition<z.infer<typeof UpdateInput>> = {
  name: 'card_update',
  description:
    'Change an existing card when the todo changed: a new due date, an item added, reworded, reassigned, reordered or removed, a better title or description, other tags. ' +
    'Give only the fields to change. checklist replaces the whole list: every item to keep with its id (card_get shows them, e.g. c2), new items without an id, an item left out is removed; ' +
    'what is ticked stays as it is (tick with card_check). due: null removes the due date; tags: null removes all tags. ' +
    "Not for moving a card, its owner, its agent, model or mode, working instructions, done-when, the star or archiving: those are the person's. " +
    "Refused on a card in Done or archived, and while another agent's round runs on it. The person is told when the card is theirs or they hold it.",
  inputSchema: UpdateInput,
  jsonSchema: {
    type: 'object',
    properties: {
      card: { type: 'string', description: 'Card id, e.g. HC-12.' },
      title: { type: 'string', description: 'New title.' },
      description: { type: 'string', description: 'New description (Markdown); replaces the old one.' },
      due: {
        type: ['object', 'null'],
        description: 'New due date: at = 2026-12-20 or 2026-12-20T14:00 (server local time); warn.before = an early warning that long before (30m, 3h, 1d, 2w). null removes it.',
        properties: {
          at: { type: 'string' },
          warn: { type: ['object', 'null'], properties: { before: { type: 'string' } }, required: ['before'], additionalProperties: false },
        },
        required: ['at'],
        additionalProperties: false,
      },
      tags: { type: ['array', 'null'], items: { type: 'string' }, description: 'The new tags (replace the old ones); null or [] removes them.' },
      checklist: {
        type: ['array', 'null'],
        description: 'The whole checklist in its new order: kept items with their id, new ones without. assignee: "person", an agent name, or left out = the card\'s owner.',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, text: { type: 'string' }, assignee: { type: ['string', 'null'] } },
          required: ['text'],
          additionalProperties: false,
        },
      },
    },
    required: ['card'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const { card, checklist, ...rest } = input;
    const id = normId(card);
    const project = await projectOf('card_update', id);
    const body: Record<string, unknown> = {
      ...rest,
      ...(checklist !== undefined
        ? {
            checklist:
              checklist === null
                ? null
                : checklist.map(({ id: itemId, text, assignee, ...extra }) => ({
                    ...extra,
                    ...(itemId ? { id: itemId.trim() } : {}),
                    text,
                    ...(assignee?.trim() ? { assignee: assigneeOf(assignee) } : {}),
                  })),
          }
        : {}),
      by: by(ctx),
    };
    const r = await call<{ card: { column: string; checklist?: Array<{ done?: unknown }>; holder?: Assignee | null; due?: unknown; tags?: string[] } }>(
      'card_update',
      'PATCH',
      cardPath(project, id),
      body,
    );
    return {
      card: id,
      project,
      updated: true,
      column: r.card.column,
      ...(progressOf(r.card.checklist) ? { checklist: progressOf(r.card.checklist) } : {}),
      ...(r.card.holder ? { holder: nameOf(r.card.holder) } : {}),
      ...(r.card.due ? { due: r.card.due } : {}),
      ...(r.card.tags?.length ? { tags: r.card.tags } : {}),
    };
  },
};

// ─── card_start ─────────────────────────────────────────────────────

const StartInput = z.object({ card: z.string().min(1) });

export const cardStart: ToolDefinition<z.infer<typeof StartInput>> = {
  name: 'card_start',
  description:
    'Start a card when the person asks you to ("do HC-12"). The card moves to In progress and its agent works on it in a card session of its own, with the card\'s model and the project\'s working folder — not in this chat. ' +
    'You get the agent and session back; when the card is handed in, this chat is told. A card sent back from Review starts its next round the same way. ' +
    'If its agent is still working on another card in the same folder, the card waits at the top of Ready (queued: true, behind: that card) and starts by itself after it. ' +
    'Start only cards the person asked for.',
  inputSchema: StartInput,
  jsonSchema: {
    type: 'object',
    properties: { card: { type: 'string', description: 'Card id, e.g. HC-12.' } },
    required: ['card'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const id = normId(input.card);
    const project = await projectOf('card_start', id);
    const r = await call<{ agent: string; session?: string; round?: number; queued?: boolean; behind?: string }>('card_start', 'POST', cardPath(project, id, 'start'), { by: by(ctx) });
    if (r.queued) return { card: id, project, started: false, queued: true, agent: r.agent, behind: r.behind, note: `${r.agent} is working on ${r.behind} in the same folder; ${id} starts by itself after it.` };
    return { card: id, project, started: true, agent: r.agent, session: r.session, round: r.round };
  },
};

// ─── card_check ─────────────────────────────────────────────────────

const CheckInput = z.object({
  card: z.string().min(1),
  item: z.string().min(1),
  done: z.boolean().optional(),
  note: z.string().optional(),
});

export const cardCheck: ToolDefinition<z.infer<typeof CheckInput>> = {
  name: 'card_check',
  description:
    "Tick (or untick with done:false) an item of the checklist of the card you are working on, by the item's id (card_get shows them, e.g. c2). " +
    'Only while the card is In progress and you are its agent: your own items freely; an item of the person only with a note saying why ' +
    '(e.g. "the person told me it is done"), recorded on the card; items of other agents not at all.',
  inputSchema: CheckInput,
  jsonSchema: {
    type: 'object',
    properties: {
      card: { type: 'string', description: 'Card id, e.g. HC-12.' },
      item: { type: 'string', description: 'Checklist item id, e.g. c2.' },
      done: { type: 'boolean', description: 'false unticks. Default true.' },
      note: { type: 'string', description: 'Why; required for an item of the person.' },
    },
    required: ['card', 'item'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const id = normId(input.card);
    const project = await projectOf('card_check', id);
    const done = input.done ?? true;
    const r = await call<{ card: { checklist?: Array<{ done?: unknown }>; holder?: Assignee | null } }>('card_check', 'POST', cardPath(project, id, 'check'), {
      by: by(ctx),
      item: input.item.trim(),
      done,
      ...(input.note ? { note: input.note } : {}),
    });
    return { card: id, item: input.item.trim(), done, checklist: progressOf(r.card.checklist), ...(r.card.holder ? { holder: nameOf(r.card.holder) } : {}) };
  },
};

// ─── card_plan / card_note / card_submit ────────────────────────────

const PlanInput = z.object({
  card: z.string().min(1),
  items: z.array(z.object({ text: z.string().min(1), done: z.boolean().optional() })).min(1),
});

export const cardPlan: ToolDefinition<z.infer<typeof PlanInput>> = {
  name: 'card_plan',
  description:
    'Set your plan for the card you are working on: the steps, and which sessions, tools and models you will use. Call it first; call it again to tick steps off (it replaces the previous plan). Only the card\'s own agent can.',
  inputSchema: PlanInput,
  jsonSchema: {
    type: 'object',
    properties: {
      card: { type: 'string', description: 'Card id, e.g. HC-12.' },
      items: {
        type: 'array',
        description: 'The steps, in order; mark finished ones done:true.',
        items: { type: 'object', properties: { text: { type: 'string' }, done: { type: 'boolean' } }, required: ['text'], additionalProperties: false },
      },
    },
    required: ['card', 'items'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const id = normId(input.card);
    const project = await projectOf('card_plan', id);
    await call('card_plan', 'POST', cardPath(project, id, 'plan'), { by: by(ctx), items: input.items });
    return { card: id, planned: input.items.length };
  },
};

const NoteInput = z.object({ card: z.string().min(1), text: z.string().min(1) });

export const cardNote: ToolDefinition<z.infer<typeof NoteInput>> = {
  name: 'card_note',
  description: "Add a note to a card's history: progress worth reporting, a problem, what blocks you. The person sees it on the card.",
  inputSchema: NoteInput,
  jsonSchema: {
    type: 'object',
    properties: { card: { type: 'string', description: 'Card id, e.g. HC-12.' }, text: { type: 'string', description: 'The note.' } },
    required: ['card', 'text'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const id = normId(input.card);
    const project = await projectOf('card_note', id);
    await call('card_note', 'POST', cardPath(project, id, 'note'), { by: by(ctx), text: input.text });
    return { card: id, noted: true };
  },
};

const SubmitInput = z.object({
  card: z.string().min(1),
  summary: z.string().min(1),
  evidence: z.string().optional(),
  doneWhenMet: z.string().optional(),
});

export const cardSubmit: ToolDefinition<z.infer<typeof SubmitInput>> = {
  name: 'card_submit',
  description:
    'Hand in the card you worked on: it moves to Review for the person. Give a summary, the evidence (commits, changed files, test results, screenshot paths) and what of "Done when" is met. ' +
    'With checklist items for someone else still open, the card is passed on instead: back to Ready for the next holder (the person, or another agent who starts it). Tick your items with card_check first. ' +
    'Only the card\'s own agent can, and only while it is In progress. You cannot mark a card done; the person does after the review.',
  inputSchema: SubmitInput,
  jsonSchema: {
    type: 'object',
    properties: {
      card: { type: 'string', description: 'Card id, e.g. HC-12.' },
      summary: { type: 'string', description: 'What was done.' },
      evidence: { type: 'string', description: 'Commits, changed files, test results, screenshot paths.' },
      doneWhenMet: { type: 'string', description: 'Which parts of "Done when" are met, and which not.' },
    },
    required: ['card', 'summary'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const id = normId(input.card);
    const project = await projectOf('card_submit', id);
    const { card: _c, ...rest } = input;
    const r = await call<{ card: { column: string; holder?: Assignee | null } }>('card_submit', 'POST', cardPath(project, id, 'submit'), { by: by(ctx), ...rest });
    if (r.card.column === 'ready') return { card: id, column: 'ready', submitted: true, passedTo: nameOf(r.card.holder) };
    return { card: id, column: r.card.column, submitted: true };
  },
};

export function cardTools(): ToolDefinition[] {
  return [cardList, cardGet, cardCreate, cardUpdate, cardStart, cardPlan, cardNote, cardCheck, cardSubmit] as ToolDefinition[];
}
