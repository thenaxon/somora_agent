// Cards on a project's board (private design: projects board, §3).
//
// A card is a task an agent works on to its specification: by itself,
// by driving coding agents in tmux, or by handing it to a builder. Two
// files per card:
//
//   ~/.somora/projects/cards/<slug>/<id>.md      the card: frontmatter + description
//   ~/.somora/projects/cards/<slug>/<id>.jsonl   its history, append-only
//
// The card is editable, the history is not; the card's story is read
// from the history, never from editable text.

import { z } from 'zod';
import { CARD_PREFIX_RE, CardDefaultsSchema } from '../types.ts';

/** Fixed internal keys; the UI says Ideas, Ready, In progress, Review, Done. */
export const CARD_COLUMNS = ['ideas', 'ready', 'in_progress', 'review', 'done'] as const;
export type CardColumn = (typeof CARD_COLUMNS)[number];

/** `HC-12`: the project's prefix and a running number. */
export const CARD_ID_RE = new RegExp(`^(${CARD_PREFIX_RE.source.slice(1, -1)})-([1-9][0-9]{0,5})$`);

/** Who works on the card and how — the project's card defaults without
 *  their instructions (a card has its own, see `instructions`). */
export const CardExecutionSchema = CardDefaultsSchema.omit({ instructions: true });
export type CardExecution = z.infer<typeof CardExecutionSchema>;

/** Who did something: a person at a client, an agent in a session, or
 *  somora itself (a start from Ready, a reminder). */
export type CardActor = { human: true } | { agent: string; session?: string } | { system: true };

export const CardRunSchema = z.object({
  /** The agent working the card and its card session. */
  agent: z.string().min(1),
  session: z.string().min(1),
  startedAt: z.string().min(1),
  /** The chat that said "do HC-12" — told when the card is handed in. */
  startedFrom: z.object({ agent: z.string().min(1), session: z.string().min(1) }).optional(),
  /** Fingerprint of the specification at start; a different one now
   *  means "changed since start". */
  specHash: z.string().min(1),
  /** The relay: the round's agent holds the card for checklist items and
   *  is not the card's own agent, so it works them itself (mode self),
   *  with its own model and none of the card's tool or builder. */
  relay: z.literal(true).optional(),
});
export type CardRun = z.infer<typeof CardRunSchema>;

/** Who a card or a checklist item belongs to: the person, or an agent. */
export const AssigneeSchema = z.union([z.object({ person: z.literal(true) }).strict(), z.object({ agent: z.string().min(1) }).strict()]);
export type Assignee = z.infer<typeof AssigneeSchema>;

/** `c1`, `c12`: a checklist item's short id, stable across edits. */
export const CHECKLIST_ITEM_ID_RE = /^[a-z][a-z0-9]{0,11}$/;

/** One item of a card's checklist. The card is passed along the open
 *  items (the relay): whoever the first open one belongs to holds it. */
export const ChecklistItemSchema = z.object({
  id: z.string().regex(CHECKLIST_ITEM_ID_RE),
  text: z.string().min(1),
  /** Absent: the card's owner. */
  assignee: AssigneeSchema.optional(),
  /** Ticked: when, by whom (`human` or the agent), and why when an agent
   *  ticked an item of the person. */
  done: z.object({ at: z.string().min(1), by: z.string().min(1), note: z.string().min(1).optional() }).optional(),
});
export type ChecklistItem = z.infer<typeof ChecklistItemSchema>;

/** `2026-12-20` or `2026-12-20T14:00` (server local time). */
export const DUE_AT_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/;
/** A lead time: `30m`, `3h`, `1d`, `2w`. */
export const DURATION_RE = /^([1-9][0-9]{0,3})(m|h|d|w)$/;

export const CardDueSchema = z.object({
  at: z.string().regex(DUE_AT_RE),
  /** An early warning this long before `at`; absent = none. */
  warn: z.object({ before: z.string().regex(DURATION_RE) }).optional(),
});
export type CardDue = z.infer<typeof CardDueSchema>;

/** `3h` → milliseconds; null when it is not a lead time. */
export function durationMs(text: string): number | null {
  const m = DURATION_RE.exec(text);
  if (!m) return null;
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return Number(m[1]) * unit;
}

export const CardFrontmatterSchema = z.object({
  id: z.string().regex(CARD_ID_RE),
  title: z.string().min(1),
  column: z.enum(CARD_COLUMNS),
  /** Position within the column, ascending. */
  order: z.number().default(0),
  created: z.string().min(1),
  updated: z.string().min(1),
  /** `human`, or the agent that created it (agents create in Ideas only). */
  createdBy: z.string().min(1),
  execution: CardExecutionSchema.optional(),
  /** Working instructions: free text, takes precedence over `execution`. */
  instructions: z.string().min(1).optional(),
  doneWhen: z.string().min(1).optional(),
  archived: z.boolean().default(false),
  archivedAt: z.string().optional(),
  /** 0 before the first start; each start counts one up. */
  round: z.number().int().min(0).default(0),
  run: CardRunSchema.optional(),
  /** A chat asked for the card while its agent was busy in the same
   *  folder: it waits in Ready, and this chat is told on hand-in. */
  requestedFrom: z.object({ agent: z.string().min(1), session: z.string().min(1) }).optional(),
  /** Only `{ person: true }` is stored: an agent card names its agent in
   *  `execution.agent` (absent = today's behaviour). */
  owner: AssigneeSchema.optional(),
  checklist: z.array(ChecklistItemSchema).optional(),
  tags: z.array(z.string().min(1)).optional(),
  due: CardDueSchema.optional(),
  starred: z.boolean().optional(),
});
export type CardFrontmatter = z.infer<typeof CardFrontmatterSchema>;

/** A card as the routes hand it out: the frontmatter and the description. */
export interface Card extends CardFrontmatter {
  description: string;
}

/** What ran in a round (design §5.4): from the card session's own record. */
export interface CardUsed {
  turns: number;
  /** `provider/model` (or the engine when no model was stamped) → turns. */
  models: Record<string, number>;
  engines: string[];
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  /** tmux sessions created from the card session. */
  tmux: Array<{ name: string; tool?: string; model?: string }>;
  /** Work handed to others: builders, helpers, colleagues. */
  delegated: Array<{ tool: string; to: string }>;
}

/** A tmux session started from the card's session (detail view). */
export interface CardTmux {
  name: string;
  /** The SSH resource it runs on; absent = this machine. */
  target?: string;
  /** The coding agent declared at create (opencode, codex, claude, …). */
  kind?: string;
  /** What the attention watcher saw last: at work, done, waiting for an approval. */
  state: 'running' | 'ready' | 'blocked' | null;
  /** While blocked: the detection rule that matched. */
  rule?: string;
  /** When its current task started. */
  taskSince?: string;
  createdAt: string;
  /** The tmux session still exists; null when not checked (remote). */
  alive: boolean | null;
}

/** Work the card's session handed to another agent (detail view). */
export interface CardHandoff {
  id: string;
  agent: string;
  session: string;
  /** The agent is a builder (kind: builder). */
  builder: boolean;
  state: string;
  preview: string;
  since: string;
  finishedAt?: string;
  /** A question to the person is open in that session. */
  asking: boolean;
}

/**
 * The card's state right now (design §3.3), derived, never stored:
 * Ready — `queued` (its agent works another card in the same folder),
 * `waiting_quota` (its model is marked unavailable), `error`;
 * In progress — `running`, `needs_you`, `idle` (nothing runs; with
 * `waitingFor` when the agent waits for tmux or a builder), `stuck`,
 * `error`. A card in Ready held by the person is `yours`: it never
 * starts by itself; so is a card the person took into In progress
 * (no run: they are at work on it). Null where there is nothing to say.
 */
export type CardState =
  | { kind: 'yours' }
  | { kind: 'queued'; behind: string }
  | { kind: 'waiting_quota'; model: string; until: string }
  | { kind: 'running'; since?: string }
  | { kind: 'needs_you'; reason: string }
  | { kind: 'idle'; waitingFor?: string }
  | { kind: 'stuck'; reason: string }
  | { kind: 'error'; reason: string };

/** One line of the history file. */
export type CardEvent = { ts: string; by: string; round: number } & (
  | { type: 'created'; column: CardColumn }
  | { type: 'moved'; from: CardColumn; to: CardColumn }
  /** The person changed the card, or an agent (card_update) its title,
   *  description, due date, tags or checklist. */
  | { type: 'edited'; fields: string[] }
  | {
      type: 'started';
      agent: string;
      session: string;
      execution: CardExecution;
      instructions: { project?: string; card?: string };
      doneWhen?: string;
      freshSession: boolean;
    }
  | { type: 'start_failed'; error: string }
  /** Asked to start while its agent works on another card in the folder:
   *  it waits at the top of Ready (an earlier refusal no longer stands). */
  | { type: 'queued'; behind: string }
  /** somora restarted while the round ran; the card session goes on. */
  | { type: 'resumed' }
  /** The card session is gone (deleted or archived) — the round cannot go on. */
  | { type: 'lost'; error: string }
  /** A turn ran fine again after a failed one. */
  | { type: 'recovered' }
  /** The agent's turn ended without a hand-in; it was asked to submit or say what is missing. */
  | { type: 'reminded' }
  /** It ended again without a hand-in after the reminder. */
  | { type: 'stuck'; reason: string }
  /** What actually ran in the round, collected by somora on hand-in. */
  | { type: 'used'; used: CardUsed }
  /** The card's turn ran but ended with an engine error. */
  | { type: 'turn_error'; error: string }
  | { type: 'plan'; items: Array<{ text: string; done?: boolean }> }
  | { type: 'note'; text: string }
  | { type: 'submitted'; summary: string; evidence?: string; doneWhenMet?: string }
  | { type: 'sent_back'; notes: string }
  | { type: 'done' }
  /** A checklist item ticked or unticked; an agent ticking the person's item says why. */
  | { type: 'checked'; item: string; done: boolean; note?: string }
  /** The relay: handed in with items for someone else open, the card went
   *  back to Ready for the next holder (`human` or an agent). */
  | { type: 'handed_over'; from: string; to: string }
  /** A reminder fired for this due time (`for`: the due date it was for). */
  | { type: 'due_notified'; kind: 'warning' | 'due'; for: string }
  /** The person was told "New todo for you" about this card (an agent's
   *  create or update made it concern them): once per card. */
  | { type: 'notified_new' }
  | { type: 'archived' }
  | { type: 'unarchived' }
);

