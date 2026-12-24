// Shared types between Ink components and the network layer.
// Kept in plain .ts so non-React code (api.ts, stream.ts) can import them
// without dragging React into modules that don't need it.

import type { TurnOrigin } from '../../types/turn-origin.ts';
export type { TurnOrigin };

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

export interface ThinkingState {
  level: ThinkingLevel;
  // True if the active model has the 'reasoning' capability — i.e.
  // the setting is actually being applied. False = dormant.
  active: boolean;
  // Value the engine actually sends when it differs from `level`
  // (per-model reasoning vocabulary, e.g. high → xhigh). 'off' = omitted.
  wire?: string;
}

export interface TurnStats {
  tokensIn: number;
  tokensInCached: number | null;
  /** Prompt size of the turn's last request: how full the window is.
   *  `tokensIn` is the spend across every request the turn made. */
  contextTokens: number | null;
  tokensOut: number;
  tokensOutReasoning: number | null;
  /** True when the reasoning count is an estimate from streamed text. */
  tokensOutReasoningEstimated: boolean;
  contextWindow: number | null;
  provider: string | null;
  model: string | null;
  thinking: ThinkingState | null;
}

export interface SessionThinkingInfo {
  effective: ThinkingLevel | null;
  override: ThinkingLevel | null;
  personaDefault: ThinkingLevel | null;
  modelDefault?: ThinkingLevel | null;
  source: 'session-override' | 'persona-default' | 'model-default' | 'engine-default';
  modelSupportsReasoning: boolean;
  wire?: string | null;
}

import type { SamplingParams } from './sampling.ts';
export type { SamplingParams, SamplingPatch } from './sampling.ts';

export interface SessionSamplingInfo {
  agent: string;
  session: string;
  /** Merged view: model default < agent.yaml < session override. */
  effective: SamplingParams | null;
  override: SamplingParams | null;
  personaDefault: SamplingParams | null;
  modelDefault: SamplingParams | null;
  source: 'session-override' | 'persona-default' | 'model-default' | 'engine-default';
  /** Only the openai-compatible engine honours sampling params;
   *  false = the values are stored but dormant on the active engine. */
  engineSupportsSampling: boolean;
}

export interface AgentInfo {
  name: string;
  description: string;
  /** What a message typed during a turn does by default: true hands it
   *  into the running turn, false queues it (agent.yaml `steering`). */
  steering?: boolean;
  icon?: string;
  /** 'external' for an agent of another system (docs/external-agents.md). */
  kind?: string;
  external?: { system: string; label: string; badge: string; version: string | null };
}

/** A session's open question — an external agent asking "may I run
 *  this?" (docs/external-agents.md). */
export interface SessionQuestion {
  id: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  /** Several options may be chosen ("1,3"). */
  multiple?: boolean;
  expiresAt: number;
  /** Does not wait (docs/agents.md): the answer is the person's next
   *  message — an option's number, or anything they write. */
  async?: boolean;
  /** Several questions asked at once (async only). */
  parts?: Array<{ question: string; header?: string; options: Array<{ label: string; description?: string }>; multiple?: boolean }>;
  /** What the person decides on, in full (markdown). */
  details?: string;
}

export interface SessionSummary {
  id: string;
  slug: string;
  isMain: boolean;
  createdAt: string | null;
  lastActivity: string | null;
  messageCount: number;
  /** Currently-pinned project, if any (Phase Projects v1). */
  projectSlug?: string;
  /** ISO timestamp of the latest unread-candidate event (A2A in,
   *  sentinel in, assistant final reply). Null if none. */
  unreadAt?: string | null;
  /** ISO timestamp of when any client last viewed this session. */
  seenAt?: string | null;
  /** Only in a list fetched with archived sessions included. */
  isArchived?: boolean;
  archivedAt?: string;
}

// Project surface — mirror of the server's project frontmatter, kept lean
// for what the TUI actually renders.
export interface ProjectEntityInfo {
  slug: string;
  label: string;
}

export interface ProjectPathInfo {
  ref: string;
  label?: string;
}

export interface ProjectInfo {
  slug: string;
  name: string;
  entity: string;
  description?: string;
  color?: string;
  tags: string[];
  paths: ProjectPathInfo[];
  archived: boolean;
}

export interface SessionProjectInfo {
  /** Pinned project slug or null if none. */
  slug: string | null;
  /** Loaded project frontmatter (null when slug is null OR when the
   *  pinned slug points at a missing file — server returns `missing:true`
   *  in that case but the TUI just sees `project: null`). */
  project: ProjectInfo | null;
}

export interface ModelInfo {
  provider: string;
  id: string;
  alias: string | null;
  engine: string;
  contextWindow: number;
  capabilities: string[];
  ref: string;
}

export interface SessionModelInfo {
  provider: string;
  modelId: string;
  alias: string | null;
  engine: string;
  contextWindow: number;
  source: 'session-override' | 'persona-default';
  override: string | null;
  personaDefault: string | null;
  /** The session's own model (`override`) is no longer in config.yaml;
   *  the other fields then describe the agent's default, not in use. */
  overrideMissing?: boolean;
}

export interface ResetResult {
  archivedId: string | null;
  reason?: string;
  dreamSpawned?: boolean;
}

// Mirrors the server's TuiConfig schema. Keep in sync with
// src/config/types.ts → TuiConfigSchema. We don't import the server type
// directly so the TUI stays decoupled from server modules.
export interface TuiConfig {
  show: {
    memory: boolean;
    tools: boolean;
  };
  verbose: {
    tools: boolean;
    memory: boolean;
    system: boolean;
    /** Show the model's thinking content (/verbose thinking). Default off. */
    thinking: boolean;
  };
}

// Per-session pending user-turn waiting for its lock. Lives in app
// state (not in the Static-flushed `turns` array) because Static
// items are committed once and can't mutate later — and a queued
// turn needs to transition from "queued · N ahead" to "running" to
// "done" over its lifetime. When the matching user_message SSE
// event arrives the entry is removed from pendingQueued and a
// normal `Turn { kind: 'user' }` is appended to the scrollback.
export interface PendingQueuedTurn {
  /** Local-only id; the Turn appended later gets a fresh id. */
  localId: string;
  /** Server-issued turnId, set after POST /chat/send returns. Used
   *  to pair with turn_queued + user_message SSE events. */
  turnId?: string;
  text: string;
  ts: number;
  /** Set when a turn_queued SSE event arrived. `ahead` = number of
   *  turns this one must wait for (>=1, including current). */
  queued?: { ahead: number };
  /** Handed into the running turn (steering): waits for the agent's
   *  next step, paired with its user_message by this id. */
  steerId?: string;
  /** Sent with steer: true; until the answer the row says so. */
  steer?: boolean;
}

// Where a synthesized inbound came from — the legacy `from_system`
// word. `job` = a finished video render (videogen wake). The
// structured `origin` (src/types/turn-origin.ts) carries the same
// information plus ids; old turns only have this word.
export type FromSystemKind = 'sentinel' | 'tmux' | 'subagent' | 'browser' | 'voice' | 'a2a' | 'job' | 'system' | 'peer' | 'card';

// One entry of GET /agents/:agent/sessions/:session/work — a preview of
// a turn the session runs, waits for, is about to receive, or started
// elsewhere. Shapes mirror the server's WorkItem view (no prompts, no
// tool bodies); the TUI only formats them.
export type WorkKind = TurnOrigin['kind'];

export type WorkRequesterInfo =
  | { agent: string; session: string }
  | { human: true }
  | { voiceCall: string };

export interface WorkItemInfo {
  /** Null only for a waiter the ledger does not know (older server). */
  id: string | null;
  kind: WorkKind;
  /** Wake items: what finished (`a2a` answer, `subagent` result, `job` video). */
  about?: 'a2a' | 'subagent' | 'job' | 'system';
  state: string;
  preview: string;
  target?: { agent: string; session: string };
  requester?: WorkRequesterInfo;
  enqueuedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  turnId?: string;
  /** Waiting entries only: 1 = next to run. */
  position?: number;
}

export interface SessionWork {
  asOf: number;
  agent: string;
  session: string;
  busy: boolean;
  active: WorkItemInfo | null;
  queued: WorkItemInfo[];
  pendingWakes: WorkItemInfo[];
  children: WorkItemInfo[];
}

// All Turn-kinds that the scrollback can render. Kept flat (discriminated
// union) so React reducers don't need a class hierarchy.
export type Turn =
  | {
      kind: 'user';
      id: string;
      text: string;
      fromAgent?: string;
      /** A2A: session id (or 'main') the sender wrote from. */
      fromSession?: string;
      /** Set on synthesized inbounds (sentinel, tmux, …). TUI
       *  renders the row as a compact system-trigger line instead
       *  of a user turn. */
      fromSystem?: FromSystemKind;
      /** Structured origin (server ≥ 2026.09.13). Absent on old
       *  turns — renderers fall back to the legacy fields above. */
      origin?: TurnOrigin;
    }
  /** A reply, or one block of it (layout.ts splitReply): `cont` marks a
   *  block after the first, drawn without the agent's name so the blocks
   *  read as one reply while they scroll away one by one. */
  | {
      kind: 'agent';
      id: string;
      text: string;
      cont?: boolean;
      /** The line's markdown block (blocks.ts), set when the reply was
       *  split; `more` marks a wrapped piece after the line's first. */
      row?: import('./blocks.ts').BlockRow & { more?: boolean };
    }
  | {
      // The model's thinking content for the turn that follows. Only
      // appended when /verbose thinking is on — otherwise the text is
      // discarded at agent-end (the 🧠 header badge and the reasoning
      // token counter are unaffected either way).
      kind: 'thinking';
      id: string;
      text: string;
      /** Server cut the text at its configured cap (ends with …). */
      truncated?: boolean;
    }
  | {
      kind: 'tool';
      id: string;
      tool: string;
      phase: 'call' | 'result' | 'error';
      // Server pre-formats both lines into renderable strings. The TUI
      // never sees raw input/output — see src/server/tool-format.ts.
      summary?: string;
      error?: string;
      // Pretty-printed full payload (for /verbose tools).
      details?: string;
    }
  | {
      kind: 'memory';
      id: string;
      count: number;
      topScore: number | null;
      refs: string[];
      // Full inject text (for /verbose memory).
      fullText?: string;
    }
  | {
      // engine-internal side-channel (codex todo_list, future engines
      // may add more). Visibility piggybacks on show.tools — same
      // bucket conceptually. Detail line for /verbose tools.
      kind: 'engine_meta';
      id: string;
      engine: string;
      itemType: string;
      label: string;
      summary?: string;
      details?: string;
    }
  | { kind: 'system'; id: string; text: string; tone: 'info' | 'warn' | 'error' }
  /** One further line of a multi-line entry (explodeTurn): drawn indented,
   *  in the entry's colour, so the lines read as one entry while they
   *  scroll into the terminal's scrollback one by one. */
  | { kind: 'line'; id: string; text: string; indent: number; color?: string; bold?: boolean }
  /** The somora lettering, greeting an empty session once per run. */
  | { kind: 'banner'; id: string; lines: readonly string[]; tagline: string; hint: string }
  /**
   * Media an agent produced during the turn. A terminal can't show a
   * picture, so this is the PATH — which is the more useful half here
   * anyway: it can be copied, opened, piped. Deliberately not an
   * inline-image escape sequence: only some terminals speak one, and
   * Ink measures such output wrongly enough to shift the cursor.
   */
  | {
      kind: 'media';
      id: string;
      items: Array<{ type: 'image' | 'video'; filename: string; durationSec?: number }>;
    };

// Server-Sent Events from /chat/stream, normalized.
export type StreamEvent =
  | { kind: 'connected' }
  | { kind: 'agent-start'; thinking?: ThinkingState }
  | {
      kind: 'agent-end';
      usage?: {
        tokens_in?: number;
        tokens_in_cached?: number;
        tokens_out?: number;
        tokens_out_reasoning?: number;
        tokens_out_reasoning_estimated?: boolean;
        /** Prompt size of the turn's last request (occupancy, not spend). */
        context_tokens?: number;
      };
      contextWindow?: number;
      provider?: string;
      model?: string;
      thinking?: ThinkingState;
    }
  | { kind: 'chat-delta'; text: string }
  | {
      kind: 'assistant-media';
      items: Array<{ type: 'image' | 'video'; filename: string; durationSec?: number }>;
    }
  | { kind: 'chat-final'; text: string }
  // Thinking content (SSE `event: thinking`). Deltas are CUMULATIVE,
  // same convention as chat-delta. `final` arrives before the chat
  // final of the same turn. Engines without thinking never send it.
  | { kind: 'thinking-delta'; text: string }
  | { kind: 'thinking-final'; text: string; truncated?: boolean }
  | { kind: 'memory'; count: number; topScore: number | null; refs: string[]; fullText?: string }
  | {
      // The persona's primary model failed before producing anything and
      // a `fallback:` model answers this turn. `hops` lists every model
      // that failed so far (primary first) — one entry per hop of a chain.
      kind: 'model-fallback';
      requested: string;
      actual: string;
      reason: string;
      hops?: Array<{ model: string; reason: string }>;
    }
  | {
      kind: 'tool';
      tool: string;
      phase: 'call' | 'result' | 'error' | string;
      summary?: string;
      error?: string;
      details?: string;
    }
  | {
      // Engine internal side-channel (codex todo_list etc.). Rendered
      // by the TUI when show.tools is on, with a slightly dimmer style
      // and a distinct `engine ·` prefix so it's clear it didn't come
      // from somora's tool layer.
      kind: 'engine_meta';
      engine: string;
      itemType: string;
      label: string;
      summary?: string;
      payload: unknown;
    }
  | {
      // Live A2A user_message: another agent wrote into the session
      // we're watching. Rendered with the sender's name as a marker
      // instead of the local user icon.
      //
      // Self-typed sends from other clients (e.g. a web tab open
      // on the same session as the TUI) also come through this
      // event WITHOUT fromAgent — the consumer dedupes its own
      // optimistic copy by recent-text and renders the rest as
      // normal user turns.
      kind: 'user-message';
      text: string;
      /** When the message was stored — the anchor for resync.ts. */
      ts?: number;
      /** A steered message, read by the running turn: its steer id. */
      steerId?: string;
      turnId?: string;
      fromAgent?: string;
      fromSession?: string;
      fromSystem?: FromSystemKind;
      origin?: TurnOrigin;
      callId?: string;
    }
  | {
      // POST /chat/send was accepted but the lock is busy — server
      // pushed this turn into the queue. Carries the turnId that
      // POST /chat/send returned (echoed back) plus how many turns
      // we have to wait for. Driver state owns the per-turnId
      // mapping; renderer just shows "queued · N ahead" until the
      // matching user-message event arrives.
      kind: 'turn-queued';
      turnId: string;
      ahead: number;
    }
  | {
      // A waiting entry left the queue before it started (DELETE
      // /chat/queue from any client). `turnId` is the entry's id; for
      // a human turn it equals the turnId /chat/send returned.
      kind: 'turn-dequeued';
      turnId: string;
    }
  | {
      // A question to the person (an external agent's permission
      // request); answered by typing the option's number.
      kind: 'question';
      question: SessionQuestion;
    }
  | {
      // The open question was answered (here or in another client) or
      // ran out of time.
      kind: 'question-answered';
      questionId: string | null;
      choice: string | null;
      /** A non-waiting question answered by writing something else. */
      byMessage?: boolean;
    }
  | {
      // The session's model was set or cleared from somewhere (another
      // client, an agent, the API). The client re-reads it.
      kind: 'session-model';
    }
  | {
      // Project focus change broadcast (HTTP-route initiated). MCP-routed
      // agent project_focus tool calls don't reach SSE — clients catch
      // those up via fetch on next chat:final.
      kind: 'project';
      from: string | null;
      to: string | null;
      via: 'tool' | 'slash_command' | 'card';
    };
