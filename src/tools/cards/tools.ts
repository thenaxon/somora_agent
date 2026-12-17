// Card tools — the agents' side of the project boards
// (src/projects/cards/). Every call goes to the main server's card
// routes over loopback, also when the tool runs in the main process:
// the server is the one writer of card files, and only it can start a
// card's turn and tell the clients.
//
// What an agent may do is decided there, not here: it creates cards in
// Ideas only, starts a card (In progress) and hands it in (Review).
// Ready, Done and "send back" belong to the person.

import { z } from 'zod';
import { classifyFetchError, loopbackFetch } from '../../server/loopback-fetch.ts';
import type { ToolContext, ToolDefinition } from '../types.ts';

function baseUrl(): string {
  const host = process.env.SOMORA_HOST || '127.0.0.1';
  const port = process.env.SOMORA_PORT || '18737';
  const scheme = process.env.SOMORA_TLS === '1' ? 'https' : 'http';
  return `${scheme}://${host}:${port}`;
}

async function call<T>(tool: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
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

// ─── card_list ──────────────────────────────────────────────────────

const ListInput = z.object({
  project: z.string().min(1),
  column: z.enum(COLUMNS).optional(),
  agent: z.string().min(1).optional(),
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
}

export const cardList: ToolDefinition<z.infer<typeof ListInput>> = {
  name: 'card_list',
  description:
    "List the cards on a project's board (columns ideas, ready, in_progress, review, done), optionally only one column or the cards of one agent. " +
    'Returns id, title, column, round, the agent working it and whether a turn runs on it right now.',
  inputSchema: ListInput,
  jsonSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Project slug (project_list shows them).' },
      column: { enum: [...COLUMNS], description: 'Only the cards in this column.' },
      agent: { type: 'string', description: "Only cards this agent works on or is set on (the card's own agent, not the project default)." },
    },
    required: ['project'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input) {
    const r = await call<{ prefix: string | null; cards: CardLite[] }>('card_list', 'GET', `/projects/${encodeURIComponent(input.project)}/cards`);
    const cards = r.cards
      .filter((c) => !input.column || c.column === input.column)
      .filter((c) => !input.agent || c.run?.agent === input.agent || c.execution?.agent === input.agent)
      .map((c) => ({
        id: c.id,
        title: c.title,
        column: c.column,
        ...(c.round > 0 ? { round: c.round } : {}),
        ...(c.run ? { agent: c.run.agent, session: c.run.session } : c.execution?.agent ? { agent: c.execution.agent } : {}),
        ...(c.execution?.mode ? { mode: c.execution.mode } : {}),
        ...(c.running ? { running: true } : {}),
      }));
    return { project: input.project, prefix: r.prefix, total: cards.length, cards };
  },
};

// ─── card_get ───────────────────────────────────────────────────────

const GetInput = z.object({ card: z.string().min(1) });

export const cardGet: ToolDefinition<z.infer<typeof GetInput>> = {
  name: 'card_get',
  description:
    'Read one card by its id (e.g. HC-12): title, column, round, execution (agent, model, mode, tool, builder), working instructions, done-when, description, and its history (plan, notes, hand-ins, review notes).',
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
});

export const cardCreate: ToolDefinition<z.infer<typeof CreateInput>> = {
  name: 'card_create',
  description:
    "Put a new card on a project's board. A card you create always lands in Ideas; the person decides whether it moves on. " +
    'Fields left out come from the project\'s card defaults when the card is started. The id (e.g. HC-13) comes back.',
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
    },
    required: ['project', 'title'],
    additionalProperties: false,
  },
  toolset: 'cards',
  available,
  async handler(input, ctx) {
    const { project, ...rest } = input;
    const r = await call<{ card: { id: string; column: string } }>('card_create', 'POST', `/projects/${encodeURIComponent(project)}/cards`, { ...rest, by: by(ctx) });
    return { id: r.card.id, column: r.card.column, project };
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
  proposal: z.object({ action: z.string().trim().min(1), target: z.string().trim().min(1), content: z.string().refine((v) => v.trim() !== '', 'content is empty') }).optional(),
});

export const cardSubmit: ToolDefinition<z.infer<typeof SubmitInput>> = {
  name: 'card_submit',
  description:
    'Hand in the card you worked on: it moves to Review for the person. Give a summary, the evidence (commits, changed files, test results, screenshot paths) and what of "Done when" is met. ' +
    'Only the card\'s own agent can, and only while it is In progress. You cannot mark a card done; the person does after the review. ' +
    'If the card prepares an action with an effect outside (a post, an email, a deploy) that the person should approve before it happens, do not carry it out: hand in with a proposal (the action, its target, the exact version). ' +
    'The person can then approve it, and the next round tells you to carry out exactly that version.',
  inputSchema: SubmitInput,
  jsonSchema: {
    type: 'object',
    properties: {
      card: { type: 'string', description: 'Card id, e.g. HC-12.' },
      summary: { type: 'string', description: 'What was done.' },
      evidence: { type: 'string', description: 'Commits, changed files, test results, screenshot paths.' },
      doneWhenMet: { type: 'string', description: 'Which parts of "Done when" are met, and which not.' },
      proposal: {
        type: 'object',
        description: 'Only when you ask the person to approve an action before it happens.',
        properties: {
          action: { type: 'string', description: 'What would be done, e.g. "Publish the post", "Send the email", "Deploy the build".' },
          target: { type: 'string', description: 'Where or to whom: the account, the recipients, the environment.' },
          content: { type: 'string', description: 'The exact version that would be carried out: the full text, the build or commit, the command (at most 100,000 characters).' },
        },
        required: ['action', 'target', 'content'],
        additionalProperties: false,
      },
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
    await call('card_submit', 'POST', cardPath(project, id, 'submit'), { by: by(ctx), ...rest });
    return { card: id, column: 'review', submitted: true };
  },
};

export function cardTools(): ToolDefinition[] {
  return [cardList, cardGet, cardCreate, cardStart, cardPlan, cardNote, cardSubmit] as ToolDefinition[];
}
