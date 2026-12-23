// Typed wrapper around the somora HTTP server. Routes mirror what
// the existing TUI (src/cli/tui/api.ts) consumes — same backend,
// different client surface.
//
// All calls go to relative paths so they work both in dev (Vite
// proxy → :18737) and in production (same-origin under :18737/web).

import { macClient } from './mac-app';
import type { FromSystem, TurnOrigin } from '../types/origin';
import type { SamplingParams, SamplingPatch } from './sampling';
export type { SamplingParams, SamplingPatch } from './sampling';
import type { WorkRequester } from './origin';
import type { WebTheme } from './theme';
export type { WorkRequester } from './origin';

export interface AgentInfo {
  name: string;
  description: string;
  icon?: string;
  /** Per-agent display color, hex string. May be unset on older
   *  servers or older AGENTS.md frontmatter — UI falls back to a
   *  deterministic palette by name. */
  color?: string;
  /** Optional short role-tag shown under the agent name in the dock
   *  ("Orchestrator", "Coder", "Researcher" etc.). Falls back to
   *  the literal "agent" when unset. */
  role?: string;
  /** agent.yaml `steering:` — default for a message typed while a turn
   *  runs: true = hand it into the running turn, false = queue. */
  steering?: boolean;
  /** agent.yaml `kind:` — `chat` (default) or `builder` (a coding
   *  harness: no persona prose, short tool set, long turns). `external`:
   *  an agent of another system, chatted with over ACP
   *  (docs/external-agents.md). */
  kind?: 'chat' | 'builder' | 'external';
  /** Set on external agents: where they come from. */
  external?: ExternalAgentMark;
}

/** What a client shows about an external agent's system. */
export interface ExternalAgentMark {
  system: string;
  /** "OpenClaw", "Hermes", or the system's own name. */
  label: string;
  /** The tile-corner sign: an emoji or a short text ("🦞", "☤", "OA"). */
  badge: string;
  /** Set when config.yaml names an image for the badge. */
  badgeImage: string | null;
  /** The agent's version, once somora has talked to it. */
  version: string | null;
  /** Takes work from agents over A2A (docs/a2a.md); else chat only. */
  a2a?: boolean;
}

/** An open question of a session (GET …/question). */
export interface SessionQuestion {
  id: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiple: boolean;
  expiresAt: number;
  /** Does not wait: the turn has gone on, the answer is sent as the
   *  person's next message (expiresAt is 0). */
  async?: boolean;
  /** Several questions asked at once (async only); the fields above
   *  repeat the first. */
  parts?: SessionQuestionPart[];
  /** `codex`: Codex's own question tool — the reply text has it too. */
  source?: 'ask_user' | 'codex';
  /** What the person decides on, in full (markdown), shown on the card. */
  details?: string;
}

export interface SessionQuestionPart {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiple: boolean;
}

/** What the person answered: option labels and/or own words, per part
 *  for a question with several. */
export interface SessionQuestionAnswer {
  answers?: string[];
  text?: string;
  parts?: Array<{ answers?: string[]; text?: string }>;
}

export interface SessionSummary {
  id: string;
  slug: string;
  isMain: boolean;
  createdAt: string;
  lastActivity: string;
  messageCount: number;
  /** Currently-pinned project slug, if any (Phase Projects v1). */
  projectSlug?: string;
  /** Present in a list fetched with `include_archived=true`. */
  isArchived?: boolean;
  archivedAt?: string;
}

// ─── Projects (Phase Projects v1) ────────────────────────────────────

export interface ProjectEntityInfo {
  slug: string;
  label: string;
}

export interface ProjectPathInfo {
  ref: string;
  label?: string;
}

export type CardExecutionMode = 'self' | 'tmux' | 'builder';

/** What a card of the project's board uses when it says nothing itself
 *  (private/projects-board-design.md §2). */
export interface CardDefaultsInfo {
  agent?: string;
  model?: string;
  mode?: CardExecutionMode;
  tool?: string;
  toolModel?: string;
  builder?: string;
  instructions?: string;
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
  archivedAt?: string;
  archiveReason?: string;
  created: string;
  updated: string;
  expires?: string | null;
  workdir?: string;
  cardDefaults?: CardDefaultsInfo;
  /** `HC` in card ids like HC-12; set with the first card. */
  cardPrefix?: string;
}

/** Board columns, fixed internal keys (src/projects/cards/types.ts). */
export type CardColumn = 'ideas' | 'ready' | 'in_progress' | 'review' | 'done';
export type CardExecutionInfo = Omit<CardDefaultsInfo, 'instructions'>;

/** A card as GET /projects/:slug/cards hands it out. */
export interface CardInfo {
  id: string;
  title: string;
  column: CardColumn;
  order: number;
  created: string;
  updated: string;
  createdBy: string;
  execution?: CardExecutionInfo;
  instructions?: string;
  doneWhen?: string;
  archived: boolean;
  archivedAt?: string;
  round: number;
  run?: { agent: string; session: string; startedAt: string; startedFrom?: { agent: string; session: string } };
  description: string;
  /** A turn runs in the card's session right now. */
  running: boolean;
  /** The card was edited after this round started. */
  changedSinceStart: boolean;
  /** A chat asked for it while its agent was busy: told on hand-in. */
  requestedFrom?: { agent: string; session: string };
  /** What the server says about it now (derived, not stored). */
  state: CardStateInfo | null;
}

/** A card's state: Ready — queued, waiting for its model, error;
 *  In progress — running, needs you, idle (maybe waiting for tmux or a
 *  builder), stuck, error. */
export type CardStateInfo =
  | { kind: 'queued'; behind: string }
  | { kind: 'waiting_quota'; model: string; until: string }
  | { kind: 'running'; since?: string }
  | { kind: 'needs_you'; reason: string }
  | { kind: 'idle'; waitingFor?: string }
  | { kind: 'stuck'; reason: string }
  | { kind: 'error'; reason: string };

/** A tmux session started from a card's session. */
export interface CardTmuxInfo {
  name: string;
  /** The SSH resource it runs on; absent = this machine. */
  target?: string;
  kind?: string;
  /** Last seen by the attention watcher: at work, done, waiting for an approval. */
  state: 'running' | 'ready' | 'blocked' | null;
  rule?: string;
  taskSince?: string;
  createdAt: string;
  /** Still exists; null when not checked (remote). */
  alive: boolean | null;
}

/** Work a card's session handed to another agent. */
export interface CardHandoffInfo {
  id: string;
  agent: string;
  session: string;
  builder: boolean;
  state: string;
  preview: string;
  since: string;
  finishedAt?: string;
  /** A question to the person is open in that session. */
  asking: boolean;
}

/** What ran in a round, collected by the server on hand-in. */
export interface CardUsedInfo {
  turns: number;
  models: Record<string, number>;
  engines: string[];
  durationMs: number;
  tokensIn: number;
  tokensOut: number;
  tmux: Array<{ name: string; tool?: string; model?: string }>;
  delegated: Array<{ tool: string; to: string }>;
}

/** An action a hand-in asks the person to approve: what, where, the exact version. */
export interface CardProposalInfo {
  action: string;
  target: string;
  content: string;
}

/** One line of a card's history. */
export type CardEventInfo = { ts: string; by: string; round: number } & (
  | { type: 'created'; column: CardColumn }
  | { type: 'moved'; from: CardColumn; to: CardColumn }
  | { type: 'edited'; fields: string[] }
  | { type: 'started'; agent: string; session: string; execution: CardExecutionInfo; instructions: { project?: string; card?: string }; doneWhen?: string; freshSession: boolean }
  | { type: 'start_failed'; error: string }
  | { type: 'queued'; behind: string }
  | { type: 'turn_error'; error: string }
  | { type: 'resumed' }
  | { type: 'lost'; error: string }
  | { type: 'recovered' }
  | { type: 'reminded' }
  | { type: 'stuck'; reason: string }
  | { type: 'used'; used: CardUsedInfo }
  | { type: 'plan'; items: Array<{ text: string; done?: boolean }> }
  | { type: 'note'; text: string }
  | { type: 'submitted'; summary: string; evidence?: string; doneWhenMet?: string; proposal?: CardProposalInfo }
  | { type: 'sent_back'; notes: string }
  | { type: 'approved'; submittedAt: string; proposal: CardProposalInfo }
  | { type: 'done' }
  | { type: 'archived' }
  | { type: 'unarchived' }
);

/** Card fields the person edits (PATCH) or sets on a new card (POST). */
export interface CardEditBody {
  title?: string;
  description?: string;
  execution?: CardExecutionInfo | null;
  instructions?: string | null;
  doneWhen?: string | null;
}

/** One change for PATCH /projects/:slug (the same ops as project_update). */
export type ProjectOp =
  | { op: 'set_field'; field: 'name' | 'description' | 'color' | 'expires' | 'workdir'; value: string | null }
  | { op: 'set_entity'; entity: string }
  | { op: 'add_path'; ref: string; label?: string }
  | { op: 'remove_path'; ref: string }
  | { op: 'set_path_label'; ref: string; label: string | null }
  | { op: 'move_path'; ref: string; index: number }
  | { op: 'set_tags'; tags: string[] }
  | { op: 'set_card_defaults'; defaults: CardDefaultsInfo | null }
  | { op: 'set_card_prefix'; prefix: string }
  | { op: 'archive'; reason?: string }
  | { op: 'unarchive' };

export interface ProjectCreateBody {
  slug: string;
  name: string;
  entity: string;
  description?: string;
  workdir?: string;
  tags?: string[];
  paths?: ProjectPathInfo[];
  cardDefaults?: CardDefaultsInfo;
}

export interface SessionProjectResponse {
  agent: string;
  session: string;
  slug: string | null;
  project: ProjectInfo | null;
}

export interface ModelOption {
  provider: string;
  id: string;
  alias: string | null;
  engine: string;
  contextWindow: number;
  capabilities: string[];
  /** Stable ref for `/model <ref>` — alias if present, else provider/id. */
  ref: string;
}

/** A machine with the somora app, paired with this server (GET /clients). */
export interface PairedMachine {
  id: string;
  /** The resource's name; null without an entry in config.yaml. */
  name: string | null;
  connected: boolean;
  paused: boolean;
  allows: 'nothing' | 'files' | 'files and commands' | null;
  model: string | null;
  os: string | null;
  app: string | null;
  lastSeen: string | null;
  /** SSH resources that are the same machine. */
  sameMachineAs: string[];
}

/** Server's response from POST /attachments — refs the client then
 *  passes back to /chat/send under `attachments[]`. Bytes never travel
 *  again; the server resolves the hash → on-disk path. */
export interface AttachmentRef {
  hash: string;
  name: string;
  mime: string;
  kind: 'image' | 'pdf' | 'text';
  size: number;
}

/** A single live tmux session as the web tmux-app list-view consumes
 *  it. Joined server-side with somora's origin store, so `origin` is
 *  set when we know who created the session and absent otherwise
 *  ("orphan" — created from a host shell). */
export interface TmuxSessionInfo {
  name: string;
  windows: number;
  activeCommand: string | null;
  activeTitle: string | null;
  createdEpoch: number | null;
  /** tmux's session id (`$12`); new for a session started anew under the same name. */
  sessionId?: string;
  lastActivityEpoch: number | null;
  origin?: {
    name: string;
    agent: string;
    session?: string;
    /** The board card whose session started it. */
    card?: { project: string; id: string };
    createdAt: string;
  };
  /** The SSH resource it runs on (a session somora started there); absent = this machine. */
  target?: string;
}

/** A tmux session's key in the client: its name, `@<target>/<name>` on an SSH resource. */
export function tmuxKey(name: string, target?: string): string {
  return target ? `@${target}/${name}` : name;
}

/** The WebSocket path that attaches to a tmux session. */
export function tmuxAttachPath(name: string, target?: string): string {
  return `/tmux/attach?session=${encodeURIComponent(name)}${target ? `&target=${encodeURIComponent(target)}` : ''}`;
}

export interface LoopState {
  active: boolean;
  agent?: string;
  dreamId?: string;
  startedAt?: string;
  lastActivityAt?: string;
}

export interface DreamStates {
  rem: Record<string, { active: boolean; pendingCount: number }>;
  deep: { active: boolean };
  lucid: {
    active: boolean;
    loopHolder?: string;
    /** Completed runs awaiting review (server-global, not per-agent).
     *  Optional: absent on servers older than 2026-08. */
    pendingRuns?: number;
    /** Pending findings across those runs — what the badge shows
     *  (findings are the actionable unit, mirrors dream_review). */
    pendingFindings?: number;
    /** created_at of the oldest pending run, for staleness hints. */
    oldestPendingAt?: string;
  };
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
   *  the other fields then describe the agent's default. */
  overrideMissing?: boolean;
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface SessionThinkingInfo {
  effective: ThinkingLevel | null;
  override: ThinkingLevel | null;
  personaDefault: ThinkingLevel | null;
  /** The active model's `reasoning.default` in config.yaml. */
  modelDefault?: ThinkingLevel | null;
  /** engine-default = nothing set: nothing is sent and the model decides
   *  (many reasoning models think) — never shown as "off". */
  source: 'session-override' | 'persona-default' | 'model-default' | 'engine-default';
  modelSupportsReasoning: boolean;
  /** Value the engine actually sends when it differs from `effective`
   *  (per-model reasoning vocabulary, e.g. high → xhigh); 'off' = omitted. */
  wire?: string | null;
}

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

/** POST/PATCH a project route; a refusal throws the server's message. */
async function sendProjectJson(method: string, path: string, body: unknown): Promise<{ project: ProjectInfo }> {
  const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { project?: ProjectInfo; error?: string };
  if (!res.ok || !data.project) throw new Error(data.error ?? `${method} ${path} ${res.status}`);
  return { project: data.project };
}

/** A card route; a refusal throws the server's message. */
async function cardJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, { method, ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${method} ${path} ${res.status}`);
  return data;
}

const cardsPath = (slug: string, id?: string, action?: string): string =>
  `/projects/${encodeURIComponent(slug)}/cards${id ? `/${encodeURIComponent(id)}` : ''}${action ? `/${action}` : ''}`;

async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${path} ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

export interface HistoryEvent {
  kind: string;
  ts: number;
  engine?: string;
  text?: string;
  callId?: string;
  tool?: string;
  input?: Record<string, unknown>;
  output?: unknown;
  turnId?: string;
  usage?: {
    tokens_in?: number;
    tokens_in_cached?: number;
    tokens_out?: number;
    tokens_out_reasoning?: number;
    /** True when the reasoning count is an estimate from streamed text. */
    tokens_out_reasoning_estimated?: boolean;
    /** Prompt size of the turn's LAST request: how full the context was.
     *  `tokens_in` is the sum across every request the turn made, which
     *  for a tool-using turn is a multiple of the window. */
    context_tokens?: number;
  };
  ephemeral?: string;
  /** Set on `kind: 'error'` rows — the engine's failure text. */
  message?: string;
  /** Set on `kind: 'thinking_message'` rows when the server cut the
   *  text at its configured cap. */
  truncated?: boolean;
  from_agent?: string;
  from_session?: string;
  from_system?: FromSystem;
  /** Structured origin of a `user_message` row (since 2026-09-13). */
  origin?: TurnOrigin;
  attachments?: Array<{ hash: string; name: string; mime: string; size: number }>;
  /** Set on `kind: 'assistant_audio'` history rows. Tracks the
   *  generated TTS artifact so the client can re-render a Play-button
   *  for past turns on history load. */
  audio?: { url: string; mime: string; durationMs?: number; cacheKey: string };
  /** Set on `kind: 'assistant_media'` history rows — media produced
   *  during that turn, so a reloaded conversation still shows it. */
  media?: Array<{
    type: 'image' | 'video';
    id: string;
    prompt: string;
    mime: string;
    filename: string;
    url: string;
  }>;
  /** Set on `kind: 'engine_meta'` history rows. itemType is the raw
   *  engine-emitted label (e.g. 'todo_list'); payload is opaque. */
  itemType?: string;
  payload?: unknown;
  /** Set on `kind: 'model_fallback'` rows — the persona's fallback model
   *  answered the turn that follows. Refs are `provider/modelId`. */
  requested?: string;
  actual?: string;
  reason?: string;
}

export interface HistoryResponse {
  events: HistoryEvent[];
  /** Server-paginated lazy-load (Phase 1 web): when present, more
   *  older events exist beyond the slice returned. Client passes
   *  `before=oldestTs` on the next call to walk back. Older callers
   *  that didn't request paging see this absent or `false`. */
  hasMore?: boolean;
  /** Timestamp of the oldest event in this slice. Pass as `before`
   *  on the next call to fetch the previous page. */
  oldestTs?: number;
}

/** Spec fields that carry a closed set of values. Mirrors
 *  ENUMERABLE_SPEC_FIELDS on the server. */
export interface MediaListParams {
  kind?: 'image' | 'video';
  query?: string;
  agent?: string;
  limit?: number;
  offset?: number;
}

export interface MediaRecordDto extends ImageRecordDto {
  /** Absent on records written before video existed — those are all
   *  images. */
  kind?: 'image' | 'video';
  width?: number;
  height?: number;
  durationSec?: number;
  thumbPath?: string;
  thumbMime?: string;
}

/** One notice in the inbox (GET /inbox). */
export interface InboxEntryDto {
  key: string;
  kind: 'update' | 'news' | 'config' | 'login' | 'tls' | 'dream' | 'mcp' | 'model' | 'sentinel' | 'a2a' | 'card';
  level: 'info' | 'warning' | 'important';
  title: string;
  text: string;
  url?: string;
  firstSeen: number;
  lastSeen: number;
  count: number;
  readAt?: number;
  resolvedAt?: number;
  muted?: 'until-resolved' | 'forever';
}

export interface MediaListResponse {
  total: number;
  offset: number;
  items: MediaRecordDto[];
  totalBytes: number;
}

export interface VideoJobDto {
  id: string;
  status: 'queued' | 'in_progress' | 'completed' | 'failed';
  modelName: string;
  prompt: string;
  progress?: number;
  queuePosition?: number;
  error?: string;
  mediaId?: string;
  path?: string;
  createdAt: string;
  agent?: string;
}

export interface VideoStatusResponse {
  enabled: boolean;
  reason?: string;
  active?: number;
  limit?: number;
  models?: Array<{
    name: string;
    label: string;
    model: string;
    provider: string;
    wire: string;
    /** Input files the model takes, by type (docs/videogen.md). */
    media?: Record<string, VideoMediaSummary>;
    /** The model's parameters as its provider describes them. */
    params?: Record<string, ModelParamInfo>;
  }>;
  jobs?: VideoJobDto[];
}

/** One parameter as a provider catalog describes it. */
export interface ModelParamInfo {
  type?: string;
  values?: string[];
  min?: number;
  max?: number;
  default?: string | number | boolean;
  note?: string;
}

export interface VideoMediaSummary {
  kind: 'image' | 'video' | 'audio';
  max?: number;
  min?: number;
  max_seconds?: number;
}

export interface GenerateVideoBody {
  prompt: string;
  model?: string;
  seconds?: number;
  size?: string;
  aspect_ratio?: string;
  audio?: boolean;
  quality?: boolean;
  seed?: number;
  /** Input files by meaning; `data` is a data: URI or bare base64. */
  media?: Array<{ type: string; data: string; filename?: string }>;
  /** Provider fields somora has no name for, e.g. a model's own switch. */
  extra?: Record<string, unknown>;
}

export type ImageSpecField =
  | 'resolution'
  | 'aspect_ratio'
  | 'size'
  | 'quality'
  | 'output_format'
  | 'background';

export interface ImageModelOption {
  name: string;
  label: string;
  model: string;
  provider: string;
  defaults: Partial<Record<ImageSpecField, string>>;
}

export interface ImagesStatus {
  enabled: boolean;
  outputDir?: string;
  maxImagesPerTurn?: number;
  models?: ImageModelOption[];
}

export interface ImageCapabilities {
  model: string;
  source: 'catalog' | 'config' | 'unknown';
  known: boolean;
  /** A field absent here has no known constraint — the form offers free
   *  text rather than an empty dropdown. */
  values: Partial<Record<ImageSpecField, string[]>>;
  /** Suggestions for a field the model does NOT restrict — rendered as
   *  a datalist so the value stays free to type. */
  recommended?: Partial<Record<ImageSpecField, string[]>>;
  /** Every parameter the model accepts, or null when the provider
   *  doesn't say. A list is authoritative: a field missing from it is
   *  not supported and must not be offered. */
  supported: string[] | null;
  maxN: number | null;
  maxReferences: number | null;
  defaults: Partial<Record<ImageSpecField, string>>;
}

export interface ImageRecordDto {
  id: string;
  createdAt: string;
  prompt: string;
  modelName: string;
  modelId: string;
  provider: string;
  specs: Record<string, string | number | undefined>;
  path: string;
  filename: string;
  mime: string;
  bytes: number;
  linkedTo: string[];
  costUsd?: number;
  agent?: string;
  session?: string;
  references?: number;
  batchId: string;
  batchIndex: number;
}

export interface ImageListParams {
  query?: string;
  model?: string;
  agent?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface ImageListResponse {
  total: number;
  offset: number;
  images: ImageRecordDto[];
  totalBytes: number;
}

export interface GenerateImageBody {
  prompt: string;
  model?: string;
  resolution?: string;
  aspect_ratio?: string;
  quality?: string;
  output_format?: string;
  background?: string;
  seed?: number;
  n?: number;
  /** Removed 2026-09-10: images live in one place. The server ignores it. */
  save_to?: string;
}

export interface GenerateImageResponse {
  images: ImageRecordDto[];
  costUsd: number | null;
}

// ── Team (team.yaml → "# Your team" block) ────────────────────────────
export interface TeamAgentDto {
  reports_to: string;
  title?: string;
  active?: boolean;
  involve_for?: string[];
  not_for?: string[];
  notes?: string;
}
export interface TeamFileDto {
  version: 1;
  principal: { name: string; title?: string; about?: string };
  rules?: string[];
  agents: Record<string, TeamAgentDto>;
}
export interface TeamIssueDto {
  path: string;
  message: string;
}
export interface TeamResponse {
  enabled: boolean;
  path: string;
  exists: boolean;
  valid: boolean;
  issues: TeamIssueDto[];
  file?: TeamFileDto;
  order?: string[];
  unlisted?: Array<{ name: string; title: string }>;
  missing?: string[];
  warnings?: string[];
  /** PUT only — the previous file, kept as a backup. */
  backup?: string | null;
}
export interface TeamPreviewResponse {
  agent: string;
  valid: boolean;
  issues: TeamIssueDto[];
  warnings?: string[];
  block: string;
  chars?: number;
  softMaxChars?: number;
}

// ── Persona files + prompt preview (Agent window) ─────────────────────
export interface PersonaFileDto {
  name: 'AGENTS.md' | 'SOUL.md' | 'USER.md' | 'agent.yaml';
  exists: boolean;
  content: string;
  hash: string;
  chars: number;
  bytes: number;
  mtime: string | null;
  readOnly: boolean;
}
export interface PromptBudgets {
  teamBlockChars: number;
  personaFileChars: number;
  personaTotalChars: number;
}
/** The agent's `dreams` switch (GET/PUT /agents/:agent/dreams). */
export interface DreamsInfo {
  on: boolean;
  /** What REM runs on; null when it does not dream or has no model. */
  remModel: string | null;
  remModelFrom: 'agent' | 'config' | null;
  /** Set when the agent dreams but REM cannot run. */
  problem?: string;
}
/** The agent's `a2a` switch (GET/PUT /agents/:agent/a2a, docs/a2a.md). */
export interface A2AInfo {
  on: boolean;
  /** False for a builder: never reachable over A2A. */
  available: boolean;
  /** Peers in config.yaml that may reach this agent. */
  peers: string[];
  /** Its A2A address, when config.yaml sets a2a.publicUrl. */
  url?: string;
  /** What keeps it from working. */
  problem?: string;
}
/** POST /agents/:agent/rename (docs/agents.md#renaming-an-agent). */
export interface RenameReport {
  ok: boolean;
  from: string;
  to: string;
  kind: 'somora' | 'external';
  dryRun: boolean;
  changes: string[];
  warnings: string[];
  error?: string;
}
export interface PersonaResponse {
  agent: string;
  kind?: 'chat' | 'builder';
  /** Missing from servers before the switch. */
  dreams?: DreamsInfo | null;
  /** Missing from servers before A2A. */
  a2a?: A2AInfo | null;
  files: PersonaFileDto[];
  budgets: PromptBudgets;
  totals: { personaChars: number };
}
export interface VoiceInstructionsResponse {
  agent: string;
  session: string;
  text: string;
  chars: number;
  /** Hand-written VOICE.md, or derived from the persona. */
  source: 'VOICE.md' | 'derived';
  voice: string;
  language: string;
  consultPolicy: string;
}

/** One setting of config.yaml for the settings window (GET /settings). */
export interface SettingInfo {
  label: string;
  help: string;
  more?: string;
  level: 'basic' | 'advanced';
  sensitive?: boolean;
  unit?: string;
  docs?: string;
  placeholder?: string;
  locked?: string;
  retired?: true;
  ref?: 'model' | 'provider' | 'image-model' | 'video-model' | 'decision-model';
}
export interface SettingFieldInfo {
  path: string;
  kind: 'boolean' | 'integer' | 'number' | 'string' | 'enum' | 'strings' | 'one-or-many' | 'boolean-or-strings' | 'object' | 'map' | 'list';
  section: string;
  default?: unknown;
  enum?: string[];
  min?: number;
  max?: number;
  minExclusive?: boolean;
  nullable?: boolean;
  required?: boolean;
  info?: SettingInfo;
  valueKind?: 'string' | 'number' | 'integer' | 'boolean';
}
export interface SettingsGroupInfo {
  id: string;
  title: string;
  icon: string;
  sections: string[];
  ready: boolean;
}
export interface SettingsView {
  path: string;
  hash: string;
  valid: boolean;
  issues?: Array<{ path: string; message: string }>;
  groups: SettingsGroupInfo[];
  restartSections: string[];
  fields: SettingFieldInfo[];
  values: Record<string, unknown> | null;
  inFile: string[];
  /** Settings an environment variable overrides: path → variable name. */
  envSet?: Record<string, string>;
  /** Names a reference can take, by kind (model, provider, image-model, video-model, decision-model). */
  refOptions?: Record<string, string[]>;
}
export type SettingChange = { path: string; value: unknown } | { path: string; reset: true } | { path: string; secret: string };
export interface SettingsApplyResult {
  ok: boolean;
  hash?: string;
  backup?: string;
  reload?: { ok: boolean; changed?: string[]; restartRequired?: string[]; error?: string };
  error?: string;
  issues?: Array<{ path: string; message: string }>;
  /** 409: the file changed since the window read it. */
  conflict?: boolean;
  /** The file already had these values: nothing written. */
  unchanged?: boolean;
}

export interface PromptPreviewResponse {
  agent: string;
  session: string;
  text: string;
  chars: number;
  parts: Array<{ key: string; label: string; chars: number }>;
  tools: { count: number; schemaChars: number; names: string[] };
  budgets: PromptBudgets;
  notIncluded: string[];
}

export interface BrowserTabInfo {
  tab_id: string;
  url: string;
  title: string;
  agent: string;
  session?: string;
  generation: number;
}
export type BrowserControlMode = 'agent_control' | 'handoff_requested' | 'human_control' | 'paused';
export interface BrowserHandoff {
  id: string;
  agent: string;
  session: string;
  reason: string;
  resumeNote?: string;
  requestedAt: number;
}
export interface BrowserInfo {
  /** `<browser id>@<agent>` — one window per agent, even when several
   *  agents share one Chromium (docs/browser.md). */
  view_id: string;
  /** The agent this window belongs to. */
  agent: string;
  browser_id: string;
  profile: string;
  ephemeral: boolean;
  state: 'running' | 'stopped';
  control: BrowserControlMode;
  human_by?: string;
  handoff?: BrowserHandoff;
  tabs: BrowserTabInfo[];
  last_used: number;
  /** Launched with a window (browser.headed). */
  headed?: boolean;
}

export interface LogLine {
  ts: number;
  /** pino numeric level: 20 debug, 30 info, 40 warn, 50 error. */
  level: number;
  msg: string;
  agent?: string;
  session?: string;
  fields: Record<string, unknown>;
}

export interface LogSnapshot {
  day: string;
  days: string[];
  lines: LogLine[];
  /** Byte offset to continue from; the server never re-reads the file. */
  offset: number;
  truncated: boolean;
}

export const api = {
  /** The end of one day's server log, filtered. */
  logs: (params: { day?: string; minLevel?: number; q?: string; agent?: string; limit?: number } = {}) =>
    getJson<LogSnapshot>(`/logs?${new URLSearchParams(
      Object.entries(params)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => [k, String(v)]),
    ).toString()}`),
  /** Only what was appended since `offset`. */
  logsSince: (offset: number, params: { day?: string; minLevel?: number; q?: string; agent?: string } = {}) =>
    getJson<{ lines: LogLine[]; offset: number; day: string }>(
      `/logs/since?${new URLSearchParams([
        ['offset', String(offset)],
        ...Object.entries(params)
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => [k, String(v)] as [string, string]),
      ]).toString()}`,
    ),
  browserRestart: async (viewId: string) => {
    const res = await fetch(`/browser/${encodeURIComponent(viewId)}/restart`, { method: 'POST' });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  },
  /** Shared browser (docs/browser.md): one entry per open window. */
  browserStatus: () => getJson<{ enabled: boolean; headed?: 'headless' | 'display' | 'xvfb' | 'unavailable'; browsers: BrowserInfo[]; warnings?: string[] }>('/browser/status'),
  browserControl: async (viewId: string, mode: 'human' | 'agent', handoffId?: string) => {
    const res = await fetch(`/browser/${encodeURIComponent(viewId)}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, ...(handoffId ? { handoffId } : {}) }),
    });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `control ${res.status}`);
    return (await res.json()) as { ok: true; control: { mode: BrowserControlMode } };
  },
  persona: (agent: string) => getJson<PersonaResponse>(`/agents/${encodeURIComponent(agent)}/persona`),
  /** Flip the agent's dreams switch; applies at once. */
  setDreams: async (agent: string, on: boolean): Promise<DreamsInfo> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/dreams`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on }),
    });
    const body = (await res.json().catch(() => ({}))) as DreamsInfo & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `PUT dreams ${res.status}`);
    return body;
  },  renameAgent: async (agent: string, to: string, dryRun: boolean): Promise<RenameReport> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, dryRun }),
    });
    const body = (await res.json().catch(() => ({}))) as RenameReport;
    if (!res.ok || !body.ok) throw new Error(body.error ?? `rename ${res.status}`);
    return body;
  },
  setA2A: async (agent: string, on: boolean): Promise<A2AInfo> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/a2a`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on }),
    });
    const body = (await res.json().catch(() => ({}))) as A2AInfo & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `PUT a2a ${res.status}`);
    return body;
  },
  /** Save one persona file. A 409 (changed on disk meanwhile) is thrown
   *  with `status` and `currentContent` attached so the editor can offer
   *  a reload instead of overwriting the agent's own edit. */
  personaSave: async (agent: string, file: string, content: string, baseHash: string): Promise<{ ok: true; hash: string; backup: string | null }> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/persona/${encodeURIComponent(file)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, baseHash }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; currentContent?: string; currentHash?: string };
      const err = new Error(body.error ?? `PUT persona ${res.status}`) as Error & { status?: number; currentContent?: string };
      err.status = res.status;
      err.currentContent = body.currentContent;
      throw err;
    }
    return (await res.json()) as { ok: true; hash: string; backup: string | null };
  },
  promptPreview: (agent: string, session = 'main') =>
    getJson<PromptPreviewResponse>(`/agents/${encodeURIComponent(agent)}/prompt-preview?session=${encodeURIComponent(session)}`),
  /** What the realtime voice model would be told for this agent.
   *  404 when the agent has no voice, 503 when calls are off. */
  voiceInstructions: (agent: string, session = 'main') =>
    getJson<VoiceInstructionsResponse>(`/voice/instructions?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}`),
  teamGet: () => getJson<TeamResponse>('/team'),
  teamPreview: (file: TeamFileDto, agent: string) =>
    getJson<TeamPreviewResponse>('/team/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file, agent }),
    }),
  teamInit: async (principal?: string): Promise<TeamResponse> =>
    getJson<TeamResponse>('/team/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(principal ? { principal } : {}),
    }),
  /** Replace the whole file. A 400 carries `issues`; they are attached to
   *  the thrown error so the editor can show them per field. */
  teamSave: async (file: TeamFileDto): Promise<TeamResponse> => {
    const res = await fetch('/team', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(file),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; issues?: TeamIssueDto[] };
      const err = new Error(body.error ?? `PUT /team ${res.status}`) as Error & { issues?: TeamIssueDto[] };
      err.issues = body.issues ?? [];
      throw err;
    }
    return (await res.json()) as TeamResponse;
  },
  version: () => getJson<{ version: string; update: { latestVersion: string; available: boolean; note?: string } | null }>('/version'),
  configStatus: () =>
    getJson<{
      path: string;
      loadedAt: string;
      changedOnDisk: boolean;
      restartRequiredSections: string[];
      restartAvailable: boolean;
      /** Set while config.yaml does not validate; the last valid version runs. */
      invalid?: { since: string; message: string } | null;
    }>('/config/status'),
  settings: async (): Promise<SettingsView> => {
    const res = await fetch('/settings');
    if (!res.ok) throw new Error(`settings ${res.status}`);
    return (await res.json()) as SettingsView;
  },
  settingsYaml: async (): Promise<{ path: string; hash: string; text: string }> => {
    const res = await fetch('/settings/yaml');
    if (!res.ok) throw new Error(`settings/yaml ${res.status}`);
    return (await res.json()) as { path: string; hash: string; text: string };
  },
  applySettings: async (hash: string, changes: SettingChange[]): Promise<SettingsApplyResult> => {
    const res = await fetch('/settings/apply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hash, changes }) });
    const body = (await res.json().catch(() => ({}))) as SettingsApplyResult;
    return { ...body, ok: res.ok && body.ok !== false, ...(res.status === 409 ? { conflict: true } : {}) };
  },
  testModel: async (provider: string, model: string): Promise<{ ok: boolean; ms?: number; reply?: string; error?: string; note?: string }> => {
    const res = await fetch('/settings/test-model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, model }) });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; ms?: number; reply?: string; error?: string; note?: string };
    return { ...body, ok: res.ok && body.ok === true, ...(!res.ok && !body.error ? { error: `HTTP ${res.status}` } : {}) };
  },
  settingsBackups: async (): Promise<{ backups: Array<{ name: string; at: number; bytes: number }>; keep: number }> => {
    const res = await fetch('/settings/backups');
    if (!res.ok) throw new Error(`settings/backups ${res.status}`);
    return (await res.json()) as { backups: Array<{ name: string; at: number; bytes: number }>; keep: number };
  },
  restoreSettings: async (name: string, hash: string): Promise<SettingsApplyResult> => {
    const res = await fetch('/settings/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, hash }) });
    const body = (await res.json().catch(() => ({}))) as SettingsApplyResult;
    return { ...body, ok: res.ok && body.ok !== false, ...(res.status === 409 ? { conflict: true } : {}) };
  },
  reloadConfig: async (): Promise<{ ok: boolean; changed: string[]; restartRequired: string[]; error?: string }> => {
    const res = await fetch('/config/reload', { method: 'POST' });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      changed?: string[];
      restartRequired?: string[];
      error?: string;
    };
    if (!res.ok) return { ok: false, changed: [], restartRequired: [], error: body.error ?? `reload ${res.status}` };
    return { ok: true, changed: body.changed ?? [], restartRequired: body.restartRequired ?? [] };
  },
  restartServer: async (): Promise<{ ok: boolean; error?: string; expectedDowntimeSeconds?: number }> => {
    const res = await fetch('/server/restart', { method: 'POST' });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; expectedDowntimeSeconds?: number };
    if (!res.ok) return { ok: false, error: body.error ?? `restart ${res.status}` };
    return { ok: true, expectedDowntimeSeconds: body.expectedDowntimeSeconds };
  },
  hostStats: () =>
    getJson<{
      cpu: { loadAvg1: number; cores: number; percent: number };
      mem: { totalBytes: number; availableBytes: number; usedBytes: number; percent: number };
    }>('/host-stats'),
  agents: () => getJson<AgentInfo[]>('/agents'),
  /** The open question of a session, or null. */
  sessionQuestion: async (agent: string, session: string): Promise<SessionQuestion | null> => {
    const r = await getJson<{ question: SessionQuestion | null }>(`/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/question`);
    return r.question;
  },
  /** Answer a session's open question (any agent kind) with the chosen
   *  option label(s), or a full answer (own words, several parts). */
  answerSessionQuestion: async (agent: string, session: string, questionId: string, answer: string[] | SessionQuestionAnswer): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/questions/${encodeURIComponent(questionId)}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Array.isArray(answer) ? { answers: answer } : answer),
    });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? `answer ${res.status}`);
  },
  /** External systems and their agents (GET /external). */
  external: () => getJson<ExternalStatus>('/external'),
  tmuxSessions: () =>
    getJson<{ sessions: TmuxSessionInfo[] }>('/tmux/sessions').then((r) => r.sessions),
  /** Local sessions plus those somora started on SSH resources, and the resources that did not answer. */
  tmuxListing: () =>
    getJson<{ sessions: TmuxSessionInfo[]; unreachable?: Array<{ target: string; error: string }> }>('/tmux/sessions').then((r) => ({
      sessions: r.sessions,
      unreachable: r.unreachable ?? [],
    })),
  /** Where a terminal window can be opened besides the somora server. */
  terminalTargets: () => getJson<{ targets: TerminalTarget[] }>('/terminal/targets').then((r) => r.targets),
  sessions: (agent: string) =>
    getJson<SessionSummary[]>(`/agents/${encodeURIComponent(agent)}/sessions`),
  loopState: () => getJson<LoopState>('/dream/loop-state'),
  dreamStates: () => getJson<DreamStates>('/dream-states'),
  models: () => getJson<ModelOption[]>('/models'),
  sessionModel: (agent: string, session: string) =>
    getJson<SessionModelInfo>(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/model`,
    ),
  setSessionModel: async (agent: string, session: string, model: string): Promise<void> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/model`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`set-model ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  clearSessionModel: async (agent: string, session: string): Promise<void> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/model`,
      { method: 'DELETE' },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`clear-model ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  createSession: async (agent: string, slug: string): Promise<{ id: string; slug: string }> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug }),
    });
    if (res.status === 409) {
      // The name is taken by a live session: that session is the answer.
      const body = (await res.json().catch(() => ({}))) as { id?: string; slug?: string };
      if (body.id) return { id: body.id, slug: body.slug ?? slug };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`create-session ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as { id: string; slug: string };
  },
  /** Compact the session by hand (`/compact [focus]`). Throws with the
   *  server's message on a refusal (a running turn answers 409). */
  compactSession: async (
    agent: string,
    session: string,
    instructions?: string,
  ): Promise<{ status: 'compacted' | 'nothing_to_compact' | 'unsupported'; engine: string; note?: string; tokensBefore?: number; tokensAfter?: number }> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/compact`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(instructions ? { instructions } : {}) },
    );
    const body = (await res.json().catch(() => ({}))) as { error?: string; status?: string; note?: string };
    if (!res.ok && body.status !== 'unsupported') throw new Error(body.error ?? `compact ${res.status}`);
    return body as { status: 'compacted' | 'nothing_to_compact' | 'unsupported'; engine: string; note?: string };
  },
  resetSession: async (
    agent: string,
    session: string,
  ): Promise<{ archivedId: string | null }> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/reset`,
      { method: 'POST' },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`reset ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as { archivedId: string | null };
  },
  sessionThinking: (agent: string, session: string) =>
    getJson<SessionThinkingInfo>(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/thinking`,
    ),
  setSessionThinking: async (
    agent: string,
    session: string,
    level: 'off' | 'low' | 'medium' | 'high' | 'default',
  ): Promise<void> => {
    // 'default' isn't a real value — it removes the override and falls
    // back to persona / engine default. The server expresses that as
    // DELETE; PUT is for the explicit levels only.
    const url = `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/thinking`;
    const res =
      level === 'default'
        ? await fetch(url, { method: 'DELETE' })
        : await fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ level }),
          });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`set-thinking ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  sessionSampling: (agent: string, session: string) =>
    getJson<SessionSamplingInfo>(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/sampling`,
    ),
  /** PUT merges into the existing override; a key set to null removes it. */
  setSessionSampling: async (agent: string, session: string, patch: SamplingPatch): Promise<void> => {
    const url = `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/sampling`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`set-sampling ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  /** DELETE clears the whole session override. */
  clearSessionSampling: async (agent: string, session: string): Promise<void> => {
    const url = `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/sampling`;
    const res = await fetch(url, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`clear-sampling ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  history: (
    agent: string,
    session: string,
    opts?: { limit?: number; before?: number; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams({ agent, session });
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.before !== undefined) params.set('before', String(opts.before));
    return getJson<HistoryResponse>(
      `/chat/history?${params.toString()}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    );
  },
  /** Take a still-queued user turn back before it starts. 200 hands the
   *  original text (+ attachment refs) back so the composer can be
   *  refilled; `already_started` means the lock just went to it (Stop
   *  is the tool for that now); `unknown` means nothing is queued
   *  under that id. Never throws on those three — only on transport
   *  failure. */
  dequeue: async (
    turnId: string,
  ): Promise<
    | {
        ok: true;
        /** The ledger's origin kind (Phase 2): `human` for a person's
         *  turn, `agent` for an agent_ask, `subagent` for a spawn, … */
        kind?: string;
        /** Only a human turn hands its text back; '' otherwise. */
        text: string;
        attachments: Array<{ hash: string; name: string; mime: string; size: number }>;
      }
    | { ok: false; reason: 'already_started' | 'unknown' }
  > => {
    const res = await fetch(`/chat/queue/${encodeURIComponent(turnId)}`, { method: 'DELETE' });
    if (res.status === 409) return { ok: false, reason: 'already_started' };
    if (res.status === 404) return { ok: false, reason: 'unknown' };
    if (!res.ok) throw new Error(`dequeue failed: HTTP ${res.status}`);
    const body = (await res.json()) as {
      kind?: string;
      text?: string;
      attachments?: Array<{ hash: string; name: string; mime: string; size: number }>;
    };
    return {
      ok: true,
      ...(body.kind ? { kind: body.kind } : {}),
      text: body.text ?? '',
      attachments: body.attachments ?? [],
    };
  },
  /** What a session is doing right now, what waits behind it, what is
   *  on its way back to it, and what it started elsewhere
   *  (GET /agents/:agent/sessions/:session/work). Previews only. */
  /** Builder session state: mode, phase, plan path, task list, open question. */
  builderSession: (agent: string, session: string, signal?: AbortSignal) =>
    getJson<BuilderSessionResponse>(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/builder`,
      signal ? { signal } : undefined,
    ),
  patchBuilder: async (
    agent: string,
    session: string,
    patch: { mode?: 'attended' | 'unattended'; phase?: 'plan' | 'build'; planPath?: string | null; acceptanceRequired?: boolean },
  ): Promise<{ state: BuilderStateDto }> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/builder`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`builder ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return (await res.json()) as { state: BuilderStateDto };
  },
  builderGo: async (agent: string, session: string, note?: string): Promise<{ state: BuilderStateDto; turnId: string }> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/builder/go`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(note ? { note } : {}),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `builder/go ${res.status}`);
    }
    return (await res.json()) as { state: BuilderStateDto; turnId: string };
  },
  reviewAcceptance: async (agent: string, session: string, id: string, verdict: 'accepted' | 'rejected', note?: string): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/acceptance/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, verdict, ...(note ? { note } : {}) }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `review ${res.status}`);
    }
  },
  answerQuestion: async (agent: string, session: string, questionId: string, answers: string[], text?: string): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ questionId, answers, ...(text ? { text } : {}) }),
    });
    if (!res.ok) throw new Error(`answer ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  },
  sessionWork: (agent: string, session: string, signal?: AbortSignal) =>
    getJson<SessionWorkResponse>(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/work`,
      signal ? { signal } : undefined,
    ),
  pairedMachines: async (): Promise<PairedMachine[]> => (await getJson<{ clients: PairedMachine[] }>('/clients')).clients,
  /** Ends the pairing at once. */
  removePairedMachine: async (id: string): Promise<void> => {
    const res = await fetch(`/clients/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
  },
  send: async (
    agent: string,
    session: string,
    text: string,
    attachments?: AttachmentRef[],
    voice?: { inputModality?: 'voice'; autoPlayRequested?: boolean; sttProvider?: string },
    steer?: boolean,
  ): Promise<{ turnId: string; steered: boolean; steerId?: string }> => {
    const res = await fetch('/chat/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent,
        session,
        text,
        ...(steer ? { steer: true } : {}),
        ...(macClient() ? { client: macClient() } : {}),
        ...(attachments && attachments.length > 0
          ? {
              attachments: attachments.map(({ hash, name, mime, size }) => ({
                hash,
                name,
                mime,
                size,
              })),
            }
          : {}),
        ...(voice?.inputModality === 'voice' ? { input_modality: 'voice' as const } : {}),
        ...(voice?.sttProvider ? { stt_provider: voice.sttProvider } : {}),
        ...(voice?.autoPlayRequested ? { auto_play_requested: true } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`chat/send ${res.status}: ${body.slice(0, 200)}`);
    }
    // turnId is echoed by the server so the caller can tag its
    // optimistic user-bubble for matching with future SSE events
    // (turn_queued, user_message). Older servers don't return it —
    // empty string is the safe fallback (no queue indicator possible).
    const body = (await res.json().catch(() => ({}))) as { turnId?: string; steered?: boolean; steerId?: string };
    return {
      turnId: typeof body.turnId === 'string' ? body.turnId : '',
      steered: body.steered === true,
      ...(typeof body.steerId === 'string' ? { steerId: body.steerId } : {}),
    };
  },
  uploadAttachment: async (file: File): Promise<AttachmentRef> => {
    // Stream raw bytes — multipart parsing on the server pulls
    // everything into RAM and would cap us at the body-size limit;
    // raw-body keeps the streaming-cap behaviour. Filename rides via
    // X-Somora-Filename header since raw bodies have no envelope.
    const res = await fetch('/attachments', {
      method: 'POST',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Somora-Filename': encodeURIComponent(file.name),
      },
      body: file,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      let msg = body.slice(0, 300);
      try {
        const parsed = JSON.parse(body) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        /* not JSON, keep raw */
      }
      throw new Error(`attachments ${res.status}: ${msg}`);
    }
    return (await res.json()) as AttachmentRef;
  },
  /** Cancel in-flight turn. Returns server body so the UI can surface
   *  `aborted:false` (nothing running) instead of silently no-oping.
   *  Throws on network / non-2xx so callers can toast the failure. */
  /** Stop a sub-agent task this session started (POST /spawn-cancel,
   *  no requesting_agent = the person). Cascades to the sub's own
   *  children; the parent reads "stopped by the user". */
  cancelSpawn: async (taskId: string): Promise<{ ok: boolean; error?: string }> => {
    const res = await fetch('/spawn-cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task_id: taskId }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error ?? `spawn-cancel ${res.status}` };
    }
    return { ok: true };
  },
  abort: async (
    agent: string,
    session: string,
  ): Promise<{ aborted: boolean; ms_running?: number; agent?: string; session?: string }> => {
    let res: Response;
    try {
      res = await fetch(
        `/chat/abort?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}`,
        { method: 'POST' },
      );
    } catch (err) {
      throw new Error(
        `abort request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`abort ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    }
    return (await res.json()) as {
      aborted: boolean;
      ms_running?: number;
      agent?: string;
      session?: string;
    };
  },
  streamUrl: (agent: string, session: string) =>
    `/chat/stream?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}`,
  /** Cross-agent sessions list. Powers the web Sessions tool. */
  globalSessions: (opts?: { includeArchived?: boolean; signal?: AbortSignal }) => {
    const qs = opts?.includeArchived ? '?include_archived=true' : '';
    return getJson<{ sessions: GlobalSessionRow[] }>(
      `/sessions${qs}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    ).then((r) => r.sessions);
  },
  archiveSession: async (agent: string, session: string, reason?: string): Promise<void> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/archive`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reason ? { reason } : {}),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`archive ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  unarchiveSession: async (agent: string, session: string): Promise<void> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/unarchive`,
      { method: 'POST' },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`unarchive ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  /** Build the URL for /export with the chosen format. Used by
   *  SessionsWindow's <a download> buttons — the browser triggers the
   *  file save based on the server's Content-Disposition header. */
  sessionExportUrl: (agent: string, session: string, format: 'json' | 'markdown'): string =>
    `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/export?format=${format}`,

  // ─── Projects ──────────────────────────────────────────────────────

  /** Feature-flag probe — always 200, no ambiguity. Clients use this
   *  at boot to decide whether to render project UI (chip, sessions
   *  column, slash commands). */
  projectsFeature: async (): Promise<{ enabled: boolean; entityCount: number }> => {
    try {
      const res = await fetch('/projects/feature');
      if (!res.ok) return { enabled: false, entityCount: 0 };
      return (await res.json()) as { enabled: boolean; entityCount: number };
    } catch {
      return { enabled: false, entityCount: 0 };
    }
  },

  /** Read the curated entity vocabulary from config. Empty array when
   *  projects.enabled is false on the server (we treat 503 as "feature
   *  off" rather than an error). */
  projectEntities: async (): Promise<ProjectEntityInfo[]> => {
    const res = await fetch('/projects/entities');
    if (!res.ok) return [];
    const data = (await res.json()) as { entities?: ProjectEntityInfo[] };
    return data.entities ?? [];
  },

  /** List configured projects. Includes archived only when explicitly
   *  asked. Empty array when feature is off. */
  projects: async (includeArchived = false): Promise<ProjectInfo[]> => {
    const url = includeArchived ? '/projects?includeArchived=true' : '/projects';
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = (await res.json()) as { projects?: ProjectInfo[] };
    return data.projects ?? [];
  },

  /** What the card-defaults form offers: execution modes and the coding
   *  agents somora recognises in tmux. */
  projectCardOptions: () => getJson<{ modes: CardExecutionMode[]; tools: string[] }>('/projects/card-options'),

  /** Create a project. Throws the server's own message (unknown entity,
   *  bad path, slug taken, unknown agent …). */
  createProject: (body: ProjectCreateBody) =>
    sendProjectJson('POST', '/projects', body).then((r) => r.project),

  /** The board of a project: its card prefix and cards. */
  projectCards: (slug: string, includeArchived = false) =>
    cardJson<{ prefix: string | null; cards: CardInfo[] }>('GET', `${cardsPath(slug)}${includeArchived ? '?includeArchived=true' : ''}`),
  card: (slug: string, id: string) =>
    cardJson<{ card: CardInfo; history: CardEventInfo[]; tmux?: CardTmuxInfo[]; handoffs?: CardHandoffInfo[] }>('GET', cardsPath(slug, id)),
  createCard: (slug: string, body: CardEditBody & { title: string; column?: CardColumn }) =>
    cardJson<{ card: CardInfo }>('POST', cardsPath(slug), body).then((r) => r.card),
  patchCard: (slug: string, id: string, body: CardEditBody) => cardJson<{ card: CardInfo }>('PATCH', cardsPath(slug, id), body).then((r) => r.card),
  moveCard: (slug: string, id: string, column: CardColumn, index?: number) =>
    cardJson<{ card: CardInfo }>('POST', cardsPath(slug, id, 'move'), { column, ...(index !== undefined ? { index } : {}) }).then((r) => r.card),
  /** Start it now (the person's Start): 202, or queued behind the card its agent works on. */
  startCard: (slug: string, id: string) =>
    cardJson<{ card: CardInfo; agent: string; queued?: boolean; behind?: string; session?: string }>('POST', cardsPath(slug, id, 'start'), {}),
  sendBackCard: (slug: string, id: string, notes: string) => cardJson<{ card: CardInfo }>('POST', cardsPath(slug, id, 'send-back'), { notes }).then((r) => r.card),
  /** Approve the proposal of the hand-in made at `submittedAt` (409 when a newer one came in). */
  approveCard: (slug: string, id: string, submittedAt: string) =>
    cardJson<{ card: CardInfo }>('POST', cardsPath(slug, id, 'approve'), { submittedAt }).then((r) => r.card),
  noteCard: (slug: string, id: string, text: string) => cardJson<{ card: CardInfo }>('POST', cardsPath(slug, id, 'note'), { text }).then((r) => r.card),
  archiveCard: (slug: string, id: string, archived: boolean) =>
    cardJson<{ card: CardInfo }>('POST', cardsPath(slug, id, archived ? 'archive' : 'unarchive')).then((r) => r.card),

  /** Apply changes to a project, all or nothing. */
  patchProject: (slug: string, ops: ProjectOp[]) =>
    sendProjectJson('PATCH', `/projects/${encodeURIComponent(slug)}`, { ops }).then((r) => r.project),

  /** Read the current focus for a session. Returns slug=null when no
   *  pin is set OR when the feature is disabled. */
  sessionProject: async (agent: string, session: string): Promise<SessionProjectResponse> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/project`,
    );
    if (!res.ok) {
      return { agent, session, slug: null, project: null };
    }
    return (await res.json()) as SessionProjectResponse;
  },

  /** Pin a project to a session. */
  setSessionProject: async (agent: string, session: string, slug: string): Promise<void> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/project`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug }),
      },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`set-project ${res.status}: ${body.slice(0, 200)}`);
    }
  },

  /** Clear a session's pinned project. */
  clearSessionProject: async (agent: string, session: string): Promise<void> => {
    const res = await fetch(
      `/agents/${encodeURIComponent(agent)}/sessions/${encodeURIComponent(session)}/project`,
      { method: 'DELETE' },
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`clear-project ${res.status}: ${body.slice(0, 200)}`);
    }
  },
  // ── Sentinel ────────────────────────────────────────────────────
  sentinelList: (opts?: { owner?: string; status?: string }) => {
    const q = new URLSearchParams();
    if (opts?.owner) q.set('owner', opts.owner);
    if (opts?.status) q.set('status', opts.status);
    const suffix = q.toString() ? `?${q.toString()}` : '';
    return getJson<{ count: number; triggers: SentinelTrigger[] }>(
      `/sentinel/triggers${suffix}`,
    );
  },
  sentinelGet: (id: string) =>
    getJson<{ trigger: SentinelTrigger }>(
      `/sentinel/triggers/${encodeURIComponent(id)}`,
    ).then((r) => r.trigger),
  sentinelHistory: (id: string, limit: number = 50) =>
    getJson<{ count: number; entries: SentinelFireEntry[] }>(
      `/sentinel/triggers/${encodeURIComponent(id)}/history?limit=${limit}`,
    ).then((r) => r.entries),
  sentinelPause: async (id: string): Promise<void> => {
    const res = await fetch(`/sentinel/triggers/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error(`sentinel pause ${res.status}`);
  },
  sentinelResume: async (id: string): Promise<void> => {
    const res = await fetch(`/sentinel/triggers/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error(`sentinel resume ${res.status}`);
  },
  sentinelDelete: async (id: string): Promise<void> => {
    const res = await fetch(`/sentinel/triggers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error(`sentinel delete ${res.status}`);
  },
  /** A time trigger fires now; a check trigger answers with a dry run of its script. */
  sentinelTest: async (id: string): Promise<{ ok: boolean; hint?: string; dryRun?: SentinelDryRun }> => {
    const res = await fetch(`/sentinel/triggers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error(`sentinel test ${res.status}`);
    return res.json();
  },
  sentinelScript: (id: string) =>
    getJson<{ file: string; lang: string; sha256: string; text?: string; matches: boolean; error?: string }>(
      `/sentinel/triggers/${encodeURIComponent(id)}/script`,
    ),

  // ─── Image generation ──────────────────────────────────────────────
  imagesStatus: () => getJson<ImagesStatus>('/images/status'),
  imageCapabilities: (model: string) =>
    getJson<ImageCapabilities>(`/images/models/${encodeURIComponent(model)}/capabilities`),
  imageCatalog: (provider?: string) =>
    getJson<{ provider: string; models: Array<{ id: string; name?: string }> }>(
      provider ? `/images/catalog?provider=${encodeURIComponent(provider)}` : '/images/catalog',
    ),
  images: (params: ImageListParams = {}) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') q.set(key, String(value));
    }
    const suffix = q.toString();
    return getJson<ImageListResponse>(`/images${suffix ? `?${suffix}` : ''}`);
  },
  generateImage: async (body: GenerateImageBody): Promise<GenerateImageResponse> => {
    const res = await fetch('/images/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => ({}))) as Partial<GenerateImageResponse> & {
      error?: string;
    };
    if (!res.ok) {
      // The server's message is written to be shown as-is — it names
      // the offending field and the values that would have worked.
      throw new Error(payload.error ?? `image generation failed (${res.status})`);
    }
    return payload as GenerateImageResponse;
  },
  forgetImage: async (id: string): Promise<void> => {
    const res = await fetch(`/media/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`forget item ${res.status}`);
  },

  // ─── Media (images + video, one gallery) ───────────────────────────
  // Custom themes from ~/.somora/themes/ (docs/web.md "Themes").
  themes: () => getJson<{ themes: WebTheme[]; invalid: Array<{ id: string; error: string }> }>('/themes'),
  inbox: () => getJson<{ entries: InboxEntryDto[]; unread: number; muted: InboxEntryDto[] }>('/inbox'),
  inboxRead: async (keys?: string[]) => {
    await fetch('/inbox/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(keys ? { keys } : {}) });
  },
  inboxMute: async (key: string, mode: 'until-resolved' | 'forever') => {
    await fetch('/inbox/mute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, mode }) });
  },
  inboxUnmute: async (key: string) => {
    await fetch('/inbox/unmute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
  },
  media: (params: MediaListParams = {}) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') q.set(key, String(value));
    }
    const suffix = q.toString();
    return getJson<MediaListResponse>(`/media${suffix ? `?${suffix}` : ''}`);
  },

  // ─── Video generation (job-based) ──────────────────────────────────
  videoStatus: () => getJson<VideoStatusResponse>('/video/status'),
  generateVideo: async (body: GenerateVideoBody): Promise<{ job: VideoJobDto }> => {
    const res = await fetch('/video/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = (await res.json().catch(() => ({}))) as { job?: VideoJobDto; error?: string };
    if (!res.ok || !payload.job) {
      throw new Error(payload.error ?? `video generation failed (${res.status})`);
    }
    return { job: payload.job };
  },

  // ─── Wiki explorer (read-only) ─────────────────────────────────────
  wikiStatus: () => getJson<{ enabled: boolean; root?: string }>('/wiki/status'),
  wikiTree: () => getJson<WikiTreeResponse>('/wiki/tree'),
  wikiPage: (slug: string) => getJson<WikiPageResponse>(`/wiki/page?slug=${encodeURIComponent(slug)}`),
  wikiGraph: (scope: 'local' | 'global', slug?: string) =>
    getJson<WikiGraphResponse>(
      scope === 'global'
        ? '/wiki/graph?scope=global'
        : `/wiki/graph?scope=local&slug=${encodeURIComponent(slug ?? '')}`,
    ),
  wikiRefresh: async (): Promise<void> => {
    const res = await fetch('/wiki/refresh', { method: 'POST' });
    if (!res.ok) throw new Error(`wiki refresh ${res.status}`);
  },

  // ─── Tool matrix + external MCP servers (docs/mcp.md) ──────────────
  agentTools: (agent: string) =>
    getJson<AgentToolsResponse>(`/agents/${encodeURIComponent(agent)}/tools`),
  setAgentTools: async (agent: string, gating: { deny: string[]; allow: string[] }): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/tools`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gating),
    });
    if (!res.ok) throw new Error(`set agent tools ${res.status}`);
  },
  /** One click in the Abilities window: the server works out the rules
   *  (a family's eye with `group: true` writes one rule for the family). */
  toggleAgentTools: async (agent: string, names: string[], visible: boolean, group = false): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/tools/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names, visible, group }),
    });
    if (!res.ok) throw new Error(`toggle agent tools ${res.status}: ${await res.text().catch(() => '')}`);
  },
  // Skills half of the Abilities matrix (docs/skills.md).
  agentSkills: (agent: string) =>
    getJson<AgentSkillsResponse>(`/agents/${encodeURIComponent(agent)}/skills`),
  setAgentSkills: async (agent: string, gating: { deny: string[]; allow: string[] }): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/skills`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(gating),
    });
    if (!res.ok) throw new Error(`set agent skills ${res.status}`);
  },
  toggleAgentSkills: async (agent: string, names: string[], visible: boolean, group = false): Promise<void> => {
    const res = await fetch(`/agents/${encodeURIComponent(agent)}/skills/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names, visible, group }),
    });
    if (!res.ok) throw new Error(`toggle agent skills ${res.status}: ${await res.text().catch(() => '')}`);
  },
  /** 503 (no servers configured) → { enabled: false }. */
  mcpStatus: async (): Promise<McpStatusResponse> => {
    const res = await fetch('/mcp/status');
    if (res.status === 503) return { enabled: false, servers: {} };
    if (!res.ok) throw new Error(`mcp status ${res.status}`);
    return (await res.json()) as McpStatusResponse;
  },
  mcpReconnect: async (server: string): Promise<void> => {
    const res = await fetch(`/mcp/servers/${encodeURIComponent(server)}/reconnect`, {
      method: 'POST',
    });
    if (!res.ok) throw new Error(`mcp reconnect ${res.status}`);
  },
} as const;

// ─── Tool matrix types — mirror GET /agents/:agent/tools ────────────

export interface AgentToolInfo {
  name: string;
  toolset: string;
  /** Present on tools imported from an external MCP server. */
  mcpServer?: string;
  description: string;
  /** Effective visibility for this agent under its current gating. */
  visible: boolean;
  /** Always true: the server only lists tools whose configuration
   *  exists, so an entry here is always something worth switching.
   *  Kept on the wire for older clients that still read it. */
  availableNow: boolean;
  /** Set on the dream tools and the wiki writing tools: they follow the
   *  agent's dreams switch (Agent window), a click here changes nothing. */
  lockedBy?: 'dreams';
}

export interface AgentSkillsResponse {
  agent: string;
  kind?: 'chat' | 'builder';
  gating: { deny: string[]; allow: string[] } | null;
  /** Always false since 2026.1008.7 (the matrix is always editable);
   *  kept on the wire for older clients. */
  hasPatternRules: boolean;
  skills: Array<{
    name: string;
    description: string;
    /** Requirements (bins/config/env) met on this host. */
    available: boolean;
    unavailableReason?: string;
    visible: boolean;
  }>;
}

export interface AgentToolsResponse {
  agent: string;
  /** chat (default) or builder. */
  kind?: 'chat' | 'builder';
  /** A builder's own tool set (the kind's defaults); null for chat agents. */
  kindDefaults?: string[] | null;
  gating: { deny: string[]; allow: string[] } | null;
  /** Always false since 2026.1008.7 (the matrix is always editable);
   *  kept on the wire for older clients. */
  hasPatternRules: boolean;
  /** Pattern rules in agent.yaml the window did not write (anything but
   *  a family, a server or `*`). Shown as a note; they still apply. */
  handWrittenRules?: string[];
  /** The agent's dreams switch; missing from servers before it. */
  dreams?: boolean;
  tools: AgentToolInfo[];
}

export interface McpServerStatusInfo {
  state: 'connected' | 'pending' | 'failed' | 'needs-auth' | 'disabled';
  toolCount: number;
  transport?: string;
  lastError?: string;
  lastConnectedAt?: number;
  consecutiveFailures: number;
}

export interface McpStatusResponse {
  enabled: boolean;
  servers: Record<string, McpServerStatusInfo>;
}

// ─── Wiki types — mirror src/wiki/explorer.ts ────────────────────────

export interface WikiTreeDir {
  type: 'dir';
  name: string;
  path: string;
  children: WikiTreeNode[];
}

export interface WikiTreePage {
  type: 'page';
  name: string;
  slug: string;
  title: string;
  description: string;
  mtimeMs: number;
}

export type WikiTreeNode = WikiTreeDir | WikiTreePage;

export interface WikiTreeResponse {
  root: string;
  pages: number;
  builtAt: number;
  nodes: WikiTreeNode[];
}

export interface WikiPageRef {
  slug: string;
  title: string;
}

export interface WikiPageResponse {
  slug: string;
  title: string;
  folder: string;
  mtimeMs: number;
  /** Body only — the YAML block is parsed off and returned separately,
   *  or a markdown renderer turns `---` into a rule with YAML spilled
   *  underneath as prose. */
  markdown: string;
  frontmatter: Record<string, unknown>;
  links: WikiPageRef[];
  /** Link targets in the body that match no page. Rendered as broken. */
  unresolved: string[];
  backlinks: WikiPageRef[];
  /** Raw `[[target]]` string → resolved slug, or null when unresolvable.
   *  Resolution lives on the server so Obsidian's matching rules exist
   *  in exactly one place. */
  linkTargets: Record<string, string | null>;
}

export interface WikiGraphNode {
  id: string;
  label: string;
  folder: string;
  degree: number;
}

export interface WikiGraphEdge {
  from: string;
  to: string;
  type: 'wikilink' | 'related';
}

export interface WikiGraphResponse {
  scope: 'local' | 'global';
  nodes: WikiGraphNode[];
  edges: WikiGraphEdge[];
  truncated: boolean;
}

// Sentinel types — kept in sync with src/sentinel/types.ts on the server.
export interface SentinelTrigger {
  id: string;
  name: string;
  intent?: string;
  ownerAgent: string;
  source:
    | {
        type: 'time';
        spec:
          | { type: 'at'; iso: string }
          | { type: 'every'; interval: string }
          | { type: 'daily'; time: string }
          | { type: 'weekly'; day: string; time: string }
          | { type: 'cron'; expression: string };
      }
    | {
        type: 'check';
        description: string;
        interval: string;
        mode: 'once' | 'watch';
        deadline?: string;
        script: { file: string; lang: 'sh' | 'python' | 'node'; sha256: string };
        timeoutMs?: number;
        notifyOnFirst?: boolean;
      };
  evaluator:
    | { type: 'none' }
    | { type: 'ready' }
    | { type: 'decision'; questions: Record<string, unknown>; wake: SentinelWakeRule; perItem?: true };
  /** Check triggers only: counts, last check, next check. */
  check?: SentinelCheckView | null;
  dispatch: { agent: string; session: string; prompt: string };
  policy?: { cooldownMs?: number; maxFiresPerDay?: number };
  createdAt: string;
  status: 'active' | 'paused' | 'error' | 'completed';
  statusReason?: string;
  fireCount: number;
  lastFireAt?: string;
  lastSuccessAt?: string;
  lastErrorAt?: string;
  errorStreak: number;
  nextFireAt?: string;
}

export type SentinelWakeRule =
  | { question: string; minProbability: number }
  | { question: string; choice: string; minConfidence?: number }
  | { question: string; minScore: number };

export interface SentinelCheckResult {
  at: string;
  ms: number;
  ok: boolean;
  ready?: boolean;
  summary?: string;
  dataPreview?: string;
  final?: 'failed';
  decision?: { question: string; value: number | string; detail?: string };
  /** A judged check without perItem got a list of several items. */
  warning?: string;
  error?: string;
  errorClass?: 'temporary' | 'permanent';
}

export interface SentinelCheckView {
  checks: number;
  wakes: number;
  errorsInARow: number;
  nextCheckAt?: string;
  last?: SentinelCheckResult;
  lastDecision?: { at: string; question: string; value: number | string; detail?: string };
  effectiveInterval?: string;
}

export interface SentinelDryRun {
  ok: boolean;
  art: 1 | 2;
  ms: number;
  answer?: { ready?: boolean; summary?: string; data?: unknown; final?: 'failed' };
  error?: string;
  errorClass?: 'temporary' | 'permanent';
  stderr?: string;
  decision?: { ok: true; wake: boolean; question: string; value: number | string; detail?: string } | { ok: false; error: string };
  /** perItem: one answer per item. */
  items?: Array<{ key: string; value?: number | string; wake?: boolean; error?: string }>;
  more?: number;
  warning?: string;
  verdict: string;
}

export interface SentinelFireEntry {
  firedAt: string;
  scheduledFor: string;
  outcome: 'success' | 'error' | 'skipped' | 'updated' | 'judged';
  note?: string;
  skipReason?: string;
  error?: string;
  taskId?: string;
  catchUp?: boolean;
  testMode?: boolean;
}

/** One entry of a session's work queue (GET …/sessions/:session/work).
 *  `id` is the ledger id — a human turn's turnId, an agent_ask's
 *  call_id, a spawn's task_id; null only for a waiter the ledger does
 *  not know (pre-Phase-2 servers), which then cannot be removed. */
export interface WorkItemDto {
  id: string | null;
  /** Origin kind: human | agent | subagent | sentinel | tmux | browser | voice | wake. */
  kind: string;
  /** For a wake: what came back. */
  about?: 'a2a' | 'subagent' | 'job' | 'system';
  state: string;
  /** First 160 characters of the text — the only text the route sends. */
  preview: string;
  /** Where the work runs. */
  target?: { agent: string; session: string };
  requester?: WorkRequester;
  enqueuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  turnId?: string;
  /** 1 = next in line (queued entries only). */
  position?: number;
  error?: string;
}

/** Builder sessions (docs/builder.md): GET …/builder. */
export interface BuilderTodo {
  content: string;
  status: string;
  priority?: string;
}
export interface BuilderStateDto {
  mode: 'attended' | 'unattended';
  phase: 'plan' | 'build';
  planPath: string | null;
  todos: BuilderTodo[];
}
export interface BuilderAcceptanceItem {
  id: string;
  requirement: string;
  status: 'open' | 'passed' | 'failed' | 'not_run';
  evidence?: string;
  updatedAt: number;
  review?: { verdict: 'accepted' | 'rejected'; by: string; note?: string; at: number };
}
export interface BuilderAcceptanceDto {
  items: BuilderAcceptanceItem[];
  required: boolean;
}
export interface BuilderQuestionDto {
  questionId: string;
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiple: boolean;
  askedAt: number;
  expiresAt: number;
}
export interface BuilderTurnDto {
  turnId: string;
  startedAt: number;
  toolCalls: number;
  lastTool?: string;
  lastToolAt?: number;
}
export interface BuilderSessionResponse {
  agent: string;
  session: string;
  kind: 'chat' | 'builder';
  state: BuilderStateDto | null;
  /** Absent on servers before the acceptance list. */
  acceptance?: BuilderAcceptanceDto;
  question: BuilderQuestionDto | null;
  /** The running turn, or null when the session is idle. */
  turn: BuilderTurnDto | null;
}

export interface SessionWorkResponse {
  /** Server clock when the snapshot was taken — elapsed times are
   *  computed against it, not the browser's clock. */
  asOf: number;
  agent: string;
  session: string;
  busy: boolean;
  active: WorkItemDto | null;
  queued: WorkItemDto[];
  pendingWakes: WorkItemDto[];
  children: WorkItemDto[];
}

/** Row shape returned by GET /sessions (cross-agent). The web Sessions
 *  tool consumes this directly; per-agent endpoints still return the
 *  thinner SessionSummary shape for backward compat. */
export interface GlobalSessionRow {
  agent: string;
  agentColor?: string;
  agentIcon?: string;
  sessionId: string;
  slug: string;
  isMain: boolean;
  isArchived: boolean;
  createdAt: string | null;
  lastActivity: string | null;
  messageCount: number;
  byteSize: number;
  engine?: string;
  liveSubscribers: number;
  dream: {
    status: 'dreamed' | 'partial' | 'never';
    coverageTs: number | null;
    lagEvents: number;
  };
  archivedAt?: string;
  archiveReason?: string;
  /** Currently-pinned project slug (Phase Projects v1). */
  projectSlug?: string;
  /** ISO timestamp of the latest unread-candidate event (A2A in,
   *  sentinel in, assistant final). Null if none. Compare with
   *  `seenAt` to decide whether to show an unread badge. */
  unreadAt?: string | null;
  /** ISO timestamp when any client last opened this session. */
  seenAt?: string | null;
  /** Where the session comes from. Absent on older servers. */
  kind?: SessionKind;
  /** The agent that started a sub-agent. */
  startedBy?: string;
  /** The card a card session works on. */
  card?: string;
  /** What a sub-agent's or card's session is still needed for. */
  inUse?: 'turn' | 'question' | 'work' | 'card';
}

export type SessionKind = 'own' | 'subagent' | 'card' | 'a2a' | 'reset';

/** A row of GET /terminal/targets. */
export interface TerminalTarget {
  name: string;
  kind: 'ssh' | 'client';
  description?: string;
  /** Why it cannot be opened now. */
  unavailable?: string;
}

/** GET /external. */
export interface ExternalStatus {
  idleMinutes: number;
  questionTimeoutMinutes: number;
  systems: Array<{
    name: string;
    protocol: string;
    transport: { local: true } | { resource: string };
    agents: Array<{
      name: string;
      badge?: { label: string; badge: string; badgeImage: string | null; version: string | null };
      agentInfo: { name?: string; title?: string | null; version?: string } | null;
      profile: string | null;
      capabilities: Record<string, unknown> | null;
      connections: Array<{ sessionId: string | null; where: string; idleMs: number }>;
    }>;
  }>;
  ignored: Array<{ name: string; system: string }>;
}
