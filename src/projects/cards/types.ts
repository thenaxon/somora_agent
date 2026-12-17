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
});
export type CardRun = z.infer<typeof CardRunSchema>;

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
  /** The tmux session still exists; null when it could not be checked (its resource did not answer). */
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
 * `error`. Null where there is nothing to say.
 */
export type CardState =
  | { kind: 'queued'; behind: string }
  | { kind: 'waiting_quota'; model: string; until: string }
  | { kind: 'running'; since?: string }
  | { kind: 'needs_you'; reason: string }
  | { kind: 'idle'; waitingFor?: string }
  | { kind: 'stuck'; reason: string }
  | { kind: 'error'; reason: string };

/** What a hand-in asks the person to approve (design §4.5): the action,
 *  where it goes, and the exact version that would be carried out. */
export interface CardProposal {
  action: string;
  target: string;
  content: string;
}

/** One line of the history file. */
export type CardEvent = { ts: string; by: string; round: number } & (
  | { type: 'created'; column: CardColumn }
  | { type: 'moved'; from: CardColumn; to: CardColumn }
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
  | { type: 'submitted'; summary: string; evidence?: string; doneWhenMet?: string; proposal?: CardProposal }
  | { type: 'sent_back'; notes: string }
  /** The person approved the hand-in made at `submittedAt` (its proposal,
   *  copied): the next round carries it out as it is. */
  | { type: 'approved'; submittedAt: string; proposal: CardProposal }
  | { type: 'done' }
  | { type: 'archived' }
  | { type: 'unarchived' }
);

