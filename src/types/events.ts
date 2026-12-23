// Internal canonical event format. Persisted as JSONL (later in step 1b+).
// Engine-agnostic — every adapter (anthropic, openai, ...) maps SDK events to this shape.
import type { TurnOrigin } from './turn-origin.ts';

export type NormalizedEvent =
  | {
      kind: 'user_message';
      ts: number;
      engine: string;
      text: string;
      /**
       * Agent-to-agent (A2A) attribution. When set, this user_message
       * was written into THIS session by another somora agent (via
       * `agent_ask` or as a sub-task seed) — NOT by the human user.
       *
       * Semantics:
       *   - undefined → human user (default, unchanged behavior)
       *   - '<agent>' → another agent wrote this turn into the current
       *                 agent's session as part of an A2A flow.
       *
       * Storage: persists in JSONL alongside `text`; replays into
       * cross-engine context with a "[Message from agent <name>]"
       * header so other engines learn provenance during catch-up.
       *
       * TUI: rendered with the sender's icon instead of the user icon.
       */
      from_agent?: string;
      /**
       * A2A: the session the asking agent wrote from (its session id,
       * or 'main'). Set together with from_agent by agent_ask. Lets
       * the receiver address a follow-up to the right session and
       * lets `agent_ask` without an explicit `session` route a reply
       * back there (see src/server/turn-origin.ts).
       */
      from_session?: string;
      /**
       * Marks a user_message that was synthesized by an internal
       * subsystem rather than typed by a human or sent by a peer
       * agent: a sentinel fire, a tmux or browser wake, a voice
       * consult, or a wake-up about a finished agent_ask (`a2a`),
       * sub-agent (`subagent`) or background job (`job`). Clients
       * render the inbound as a centered system divider instead of a
       * regular user-bubble; `origin` below says the same with detail.
       *
       * Note: from_agent and from_system are mutually exclusive — an
       * inbound is either A2A (from another agent) OR system
       * (synthesized by an internal subsystem) OR neither (human
       * user). The renderer picks the bubble class in that order.
       */
      /**
       * `job` means a background job the agent started has finished and
       * brought it back — video renders today. Deliberately not named
       * after the medium: the distinguishing fact is "something you
       * kicked off is done", and video is only the first of those.
       */
      from_system?: 'sentinel' | 'tmux' | 'subagent' | 'job' | 'browser' | 'voice' | 'a2a' | 'system' | 'peer' | 'card';
      /**
       * Where the turn came from, as one value (src/types/turn-origin.ts).
       * Additive since 2026-09-13: from_agent / from_system above stay
       * the fields every older reader uses; a client that knows this
       * one renders glyph, label and subtitle from it instead of
       * parsing the message text. Absent on turns recorded before.
       */
      origin?: TurnOrigin;
      /**
       * Steering (since 2026-09-23): this message was sent while a turn
       * was running and handed to the model inside that turn, before
       * its next step — it did not start a turn of its own. `steer_id`
       * is the id the client got back from `POST /chat/send` with
       * `steer: true`, so it can pair the record with its bubble.
       */
      steer?: true;
      steer_id?: string;
      /**
       * Correlation UUID for an `agent_ask` round-trip. Persisted on
       * BOTH sides: on the caller's side as a tool_call → tool_result
       * pair (the call_id is in the tool_call payload), and on the
       * target's side as user_message.agent_ask_call_id alongside
       * from_agent.
       *
       * Powers `agent_ask_result(call_id)`: the live registry
       * (src/server/ask-calls.ts) answers first; after a restart the
       * route re-reads this field from the target's JSONL.
       */
      agent_ask_call_id?: string;
      /**
       * Memory-recall block (`<memory-context>...</memory-context>`)
       * that was injected at the time THIS turn was sent. Persisted
       * here so history reconstruction at later turns recreates the
       * exact byte sequence we originally sent — required for
       * prefix-cache to match across turns on stateless backends.
       *
       * Without this field, openai-compatible engines have no way to
       * rebuild past user_messages identically (every turn re-queries
       * memory and gets potentially different hits), so any cache
       * breakpoint sitting between the system block and the latest
       * user message gets invalidated turn-after-turn.
       *
       * Engines that don't reconstruct full history (claude-cli /
       * codex-cli with resumed sessions) ignore this field — they
       * inline the memory block into the outgoing user_message text
       * directly, and the underlying provider remembers the prior
       * turns it already saw.
       *
       * TUI rendering should display only `text`, not `ephemeral` —
       * the recall block is internal scaffolding, not user-typed.
       */
      ephemeral?: string;
      /**
       * What the vision worker reported for attachments the model could
       * not see, one entry per file. Stored so the openai-compatible
       * engine — which builds every message, the current one included,
       * from this history — passes them on and keeps them on replay.
       * Before 2026-10-08 they reached the CLI engines only.
       */
      attachment_descriptions?: string[];
      /**
       * User-attached files (Phase Y.B, web upload). Refs only — bytes
       * live at `~/.somora/attachments/<hash>.<ext>` content-
       * addressed. JSONL persists name/mime/size for display +
       * sanity-checks at replay time; the path is derived from the
       * hash on demand.
       */
      attachments?: Array<{
        hash: string;
        name: string;
        mime: string;
        size: number;
      }>;
      /**
       * Input-channel metadata. Populated when the user message
       * arrived through a non-text channel (currently: STT
       * transcription from the mic button on web/mobile, or the
       * `/voice/turn` audio-in endpoint). Drives the auto-TTS
       * policy in run-turn: only voice-input turns are eligible
       * for assistant_audio generation. Absent ⇒ treat as text
       * (backwards-compatible with pre-voice JSONL).
       */
      input?: {
        modality?: 'text' | 'voice';
        /** True if the text was produced by an STT pass (not typed). */
        transcribed?: boolean;
        /** Free-form tag for the STT path used, e.g. provider name. */
        sttProvider?: string;
        /**
         * WHICH spoken path this came from. Two different features
         * write `modality: 'voice'` and they must not be read as one
         * (the operator, 2026-09-12): `stt` is the microphone button — one
         * recording becomes one message you can still edit before
         * sending. `realtime` is a live call, where the sentence was
         * spoken into a standing connection and is recorded after the
         * fact.
         */
        source?: 'stt' | 'realtime';
      };
      /**
       * Per-turn client request: did the client (web / mobile / voice
       * endpoint) ask somora to also generate spoken audio for the
       * assistant reply? The auto-TTS hook in run-turn only fires
       * when this is true AND `input.modality === 'voice'`. Absent ⇒
       * no audio generated (default-safe).
       */
      autoPlayRequested?: boolean;
    }
  | { kind: 'assistant_delta'; ts: number; engine: string; text: string }
  | {
      kind: 'assistant_message';
      ts: number;
      engine: string;
      /** Everything the model wrote this turn, all rounds — what clients show. */
      text: string;
      /** openai-compatible, turns with tool rounds: the text of the last
       *  reply only. The earlier rounds' text is on their tool_call
       *  events (`lead`); a rebuilt history uses both. */
      final?: string;
    }
  /**
   * The model's reasoning text, separate from the reply. `thinking_delta`
   * is CUMULATIVE for the turn (like assistant_delta) and never persisted;
   * `thinking_message` is the final text, persisted to JSONL before the
   * turn's assistant_message. Engines that surface no thinking emit
   * neither. Never replayed to a model and never fed to REM.
   */
  | { kind: 'thinking_delta'; ts: number; engine: string; text: string }
  | {
      kind: 'thinking_message';
      ts: number;
      engine: string;
      text: string;
      /** Set by the server when the text was cut at thinkingContent.maxChars. */
      truncated?: true;
    }
  | {
      /**
       * Audio artifact attached to an assistant_message. Emitted by
       * the auto-TTS hook in run-turn after the assistant text
       * finalizes and the speech-sanitizer accepts it, or by the
       * `/voice/turn` endpoint as part of its synchronous response.
       *
       * Append-only — never mutates the original assistant_message
       * event. Clients pair by `turnId`: when an assistant_audio
       * with matching turnId arrives, render a Play-button on the
       * corresponding assistant bubble.
       */
      kind: 'assistant_audio';
      ts: number;
      engine: string;
      turnId: string;
      audio: {
        /** Absolute URL path served by GET /tts/cache/:hash.:ext. */
        url: string;
        /** Concrete MIME (`audio/wav`, `audio/opus`, `audio/mp4`). */
        mime: string;
        /** Approximate duration of the generated audio in ms. */
        durationMs?: number;
        /** sha256(text+voice+model+format) — debug/forensic only. */
        cacheKey: string;
      };
    }
  | {
      /**
       * Media produced during an assistant turn. Emitted after the turn
       * finalizes, once, listing everything the turn's generation tools
       * made while it ran.
       *
       * Deliberately NOT called `assistant_images`: this string is
       * written into session JSONL and stays there for the life of the
       * session. A video endpoint would otherwise need a second,
       * near-identical event kind, and every reader would have to
       * understand both forever. Instead each entry carries its own
       * `type`, and a reader that meets a type it doesn't know skips
       * that entry.
       *
       * Append-only and paired by `turnId`, exactly like
       * assistant_audio — the original assistant_message is never
       * mutated. Clients render the media on the matching bubble.
       *
       * Why the server volunteers these instead of the agent sending
       * them: a person who asked for a picture should get the picture.
       * Leaving it to the agent to remember means the failure mode is
       * "Done!" with nothing to look at.
       *
       * Refs only — bytes stay in the images directory and are served
       * by GET /images/:id/file. JSONL keeps enough to render a
       * placeholder if the file later disappears. Note that `url` is
       * itself part of the persisted payload: that route has to keep
       * resolving even if a later generalisation adds a /media/ path.
       */
      kind: 'assistant_media';
      ts: number;
      engine: string;
      turnId: string;
      media: Array<{
        /** What this entry is. Adding `video` here — rather than a
         *  second event kind — is exactly what this field was for. */
        type: 'image' | 'video';
        id: string;
        prompt: string;
        mime: string;
        filename: string;
        /**
         * Absolute URL path: `/media/<id>/file`.
         *
         * Rows written on 2026-08-27 carry `/images/<id>/file`. That
         * route stays mounted for good — the string is in session files
         * and cannot be rewritten.
         */
        url: string;
        /** Video: a still, where the provider serves one. */
        thumbUrl?: string;
        /** Video: playing time in seconds. */
        durationSec?: number;
      }>;
    }
  | {
      kind: 'tool_call';
      ts: number;
      engine: string;
      callId: string;
      tool: string;
      input: unknown;
      /** openai-compatible: the text the model wrote in the same reply as
       *  this call (first call of a round only), so a rebuilt history
       *  puts it where it was said instead of after all the work. */
      lead?: string;
      /** openai-compatible catalog mode: how a tool outside the model's
       *  tool list was run — through tool_call, or called directly by its
       *  name (hydrated). `tool` and `input` are the real tool's. */
      via?: 'tool_call' | 'hydrated';
    }
  | { kind: 'tool_result'; ts: number; engine: string; callId: string; output: unknown; error?: string }
  // Engine-internal metadata that the agent emits as a side-channel to
  // the conversation. The canonical case is codex-cli's `todo_list`
  // item — codex tracks an internal plan/checklist that the model
  // updates mid-turn. We don't drive it ourselves; we observe + persist
  // it so REM-dream/memory can read history later, and so the user can
  // optionally see it when their `show.tools` toggle is on. Opaque
  // payload — different engines / future codex versions can ship
  // arbitrary itemType strings without parser churn.
  | {
      kind: 'engine_meta';
      ts: number;
      engine: string;
      /** Raw item-type label as the engine produced it (e.g. 'todo_list',
       *  'hookPrompt'). Clients map known ones to friendly labels (see
       *  src/engine/codex-cli.ts CODEX_META_LABELS) and fall back to the
       *  raw string for unknowns. */
      itemType: string;
      /** The original event payload, untouched. Schema depends on
       *  engine + itemType — treat as opaque. */
      payload: unknown;
    }
  | { kind: 'turn_start'; ts: number; engine: string; turnId: string }
  /**
   * Engine-internal: steer messages (src/server/steer-inbox.ts) were
   * handed to the model at a step boundary, in this order. run-turn
   * turns each into a persisted `user_message` with `steer: true`; the
   * event itself is never written to the session file.
   */
  | {
      kind: 'steer_applied';
      ts: number;
      engine: string;
      messages: Array<{
        id: string;
        text: string;
        ts: number;
        origin: TurnOrigin;
        from_agent?: string;
        from_session?: string;
      }>;
    }
  | {
      kind: 'turn_end';
      ts: number;
      engine: string;
      turnId: string;
      /** `<provider>/<modelId>` that actually produced this turn — the
       *  fallback's when one took over. Stamped by run-turn when the
       *  event is persisted (since 2026-09-21); absent on older turns.
       *  Without it a session file could not answer "which model wrote
       *  this?" once the session's model had been switched. */
      model?: string;
      usage?: {
        tokens_in: number;
        tokens_out: number;
        /** Tokens served from the provider's prefix-cache (subset of tokens_in). Optional — not all engines surface it. */
        tokens_in_cached?: number;
        /** Reasoning/thinking tokens (subset of tokens_out). Optional — only reasoning-capable models surface it. */
        tokens_out_reasoning?: number;
        /** True when tokens_out_reasoning was estimated from streamed reasoning text (backend reported none). */
        tokens_out_reasoning_estimated?: boolean;
        /**
         * Prompt size of the LAST request of this turn — how full the
         * context actually was, not how much was spent getting there.
         *
         * `tokens_in` is a sum across every request a turn makes, which
         * for a tool-using turn is a multiple of the window and cannot
         * be compared against it. Displaying that sum as occupancy is
         * what let a turn read as 58k while the backend was refusing
         * 507k (2026-09-10 report). Engines that can report it do.
         */
        context_tokens?: number;
        /**
         * The window the ENGINE says this model has, when it says so.
         *
         * For a CLI engine the configured `contextWindow` is somora's
         * own guess at a session cap it does not control: codex reports
         * `modelContextWindow` per thread (258,400 for gpt-6-astra on
         * 2026-09-11, against 272,000 configured by hand), and that
         * number is the one the CLI compacts against. Shown instead of
         * the configured value when present.
         */
        context_window?: number;
      };
      /** Tool-call rounds the engine ran this turn (engines that count). */
      rounds?: number;
      /** The engine had to force a no-tools finish (round cap, tool
       *  budget, scaffold leak) and the model then produced a real
       *  answer — a partial result, not a clean one. */
      forced_final?: string;
      /** The final text is a harness marker, not a model answer:
       *  the model looped, leaked scaffold, or never answered. Runtime
       *  signal — never inferred from model text by consumers. */
      degraded?: { reason: string };
    }
  | {
      kind: 'error';
      ts: number;
      engine: string;
      message: string;
      /**
       * The PROVIDER refused or could not serve this request: quota
       * exhausted, auth rejected, host unreachable, backend 5xx. Set by
       * the engine adapter, which is the only place that knows how its
       * provider dresses a failure — never inferred from model text.
       *
       * Two consumers depend on it. The fallback chain may switch models
       * even when text already arrived, because a quota notice that the
       * provider streamed as an assistant message is not an answer
       * (2026-09-09 report: Claude's monthly-limit text set the
       * first-output guard and the configured backups never ran). And
       * the turn result counts as failed rather than completed.
       */
      providerError?: boolean;
      /**
       * The conversation does not fit this model's context window, even
       * after compacting. Not a provider failure: the fallback chain
       * moves on only to a model with a LARGER window (a smaller one
       * cannot hold what this one could not).
       */
      contextOverflow?: boolean;
    }
  // Server-side marker for project focus changes within a session. Fired
  // whenever the user pins a project via slash-command OR an agent
  // autonomously calls project_focus via the Tool surface. Persists in
  // JSONL purely for forensics: lets you reconstruct "from which turn
  // onwards did this session see project context X?" months later
  // without needing to replay session.meta history. The `engine` field
  // is the sentinel `'somora'` here — these aren't engine-emitted.
  | {
      kind: 'project_switched';
      ts: number;
      engine: string;
      from: string | null;
      to: string | null;
      via: 'tool' | 'slash_command' | 'card';
    }
  // Server-side marker: the persona's primary model failed before
  // producing any content and run-turn-fallback re-ran the turn on the
  // configured `fallback:` model. Persisted right before the fallback
  // engine's events so history can mark the turn that follows; clients
  // show a chip on that assistant bubble + a one-time notice. `engine`
  // is the sentinel 'somora'. Refs are `provider/modelId`.
  | {
      kind: 'model_fallback';
      ts: number;
      engine: string;
      requested: string;
      actual: string;
      /** Primary's failure message, trimmed — what the user sees on hover. */
      reason: string;
      /** Every model that died before producing anything on this turn,
       *  in order (the primary first). Present since fallback chains
       *  (2026-09-08); one entry when a single `fallback:` took over. */
      hops?: Array<{ model: string; reason: string }>;
    };

export interface ModelFallbackInfo {
  requested: string;
  actual: string;
  reason: string;
  /** Failed attempts in order, primary first. See NormalizedEvent. */
  hops?: Array<{ model: string; reason: string }>;
}

// Wire format over SSE — orbit-compatible. Deltas are cumulative.
export type SseEvent =
  | { event: 'chat'; data: { state: 'delta' | 'final'; text: string } }
  /** Reasoning text; deltas cumulative like `chat`. `final` precedes the chat final of the same turn. */
  | { event: 'thinking'; data: { state: 'delta' | 'final'; text: string; truncated?: true } }
  | {
      event: 'agent';
      data: {
        phase: 'start' | 'end';
        usage?: {
          tokens_in: number;
          tokens_out: number;
          tokens_in_cached?: number;
          tokens_out_reasoning?: number;
          tokens_out_reasoning_estimated?: boolean;
          /** Prompt size of the turn's last request — occupancy, not spend. */
          context_tokens?: number;
        };
        contextWindow?: number;
        /** The model that ACTUALLY answered (the fallback when one ran). */
        provider?: string;
        model?: string;
        /**
         * Effective thinking depth for this turn. Surfaces what the
         * engine actually applied so clients can show it in the header.
         * 'dormant' = setting present but model lacks 'reasoning' capability.
         */
        thinking?: { level: 'off' | 'low' | 'medium' | 'high'; active: boolean };
        /** Set on phase:'end' when the turn was answered by the fallback model. */
        fallback?: ModelFallbackInfo;
        /** An external agent's turn (docs/external-agents.md): its system;
         *  `unprompted` when the agent wrote on its own, outside a turn. */
        external?: { system: string; unprompted?: boolean };
      };
    }
  | { event: 'model_fallback'; data: ModelFallbackInfo }
  | {
      // Per-turn auto-inject summary — what the runtime pulled from memory
      // before the engine ran. Lets the CLI / orbit show users which notes
      // were surfaced without them having to grep server logs.
      event: 'memory';
      data: {
        count: number;
        topScore?: number;
        // `<source>/<slug>` references in score order, top first.
        refs: string[];
        // Full inject block text — exactly what was concatenated into
        // the engine's systemPrompt/ephemeralContext for this turn.
        // Always present; clients render only when /verbose memory is on.
        fullText: string;
      };
    }
  | {
      // Tool lifecycle event. Server pre-formats the renderable bits:
      //   call   → tool name (stripped of mcp__ prefix) + args summary
      //   result → tool name + result summary (omitted entirely if trivial,
      //            so clients never see "boring" rows like {ok:true})
      //   error  → tool name + error string
      // Clients render summary/error directly without inspecting raw payloads.
      // callId pairs a result or error with its call (parallel calls).
      event: 'tool';
      data:
        | { phase: 'call'; tool: string; callId: string; summary: string; details: string }
        | { phase: 'result'; tool: string; callId: string; summary: string; details: string }
        | { phase: 'error'; tool: string; callId: string; error: string; details?: string };
    }
  | { event: 'status'; data: { msg: string } }
  | {
      // A2A user-message broadcast. Fired ONLY when an `agent_ask` (or
      // similar A2A tool) writes a user_message with `from_agent` set
      // into a session. Used by the TUI of a human watching that
      // session live so they see the inbound A2A turn appear in real
      // time, rendered with the sender's icon instead of their own.
      //
      // Now ALSO fired for self-typed turns so multi-client setups
      // (TUI tail + web window open at once) see each other's
      // inputs live. Senders dedupe their own optimistic copy by
      // recent-text — TUI does this implicitly via the local echo,
      // web's ChatProvider tracks pending texts in a ref.
      event: 'user_message';
      data: {
        text: string;
        ts?: number;
        /** Server-generated turn id. Echoed back so clients can match
         *  this event to an optimistic bubble created from POST
         *  /chat/send (whose response carries the same turnId), and to
         *  clear any pending `turn_queued` indicator on that bubble. */
        turnId?: string;
        /** Set only when the message came from another agent
         *  (A2A). Self-typed user turns omit it. */
        from_agent?: string;
        /** Set only when the inbound was synthesized by an internal
         *  subsystem (today: 'sentinel'). Clients render the message
         *  as a centered system divider. */
        from_system?: 'sentinel' | 'tmux' | 'subagent' | 'job' | 'browser' | 'voice' | 'a2a' | 'system' | 'peer' | 'card';
        /** Same value as on the stored event — see NormalizedEvent. */
        origin?: TurnOrigin;
        agent_ask_call_id?: string;
        /** Steering: this message was handed to the running turn (the
         *  `turnId` here) before its next step; `steer_id` pairs it with
         *  the `steer_queued` event / the POST /chat/send response. */
        steer?: true;
        steer_id?: string;
        /** How the turn was said, when it was not typed. Mirrors the
         *  `input` field on the stored event so the live bubble and the
         *  one rebuilt from history render the same way — dictation and
         *  a standing call look different, and both differ from text. */
        input?: { modality?: 'text' | 'voice'; source?: 'stt' | 'realtime' };
      };
    }
  | {
      // User-turn was enqueued behind a still-running turn on the same
      // (agent, session). Fired by POST /chat/send right after pushing
      // the waiter into the session lock's queue. Clients tag their
      // optimistic user-bubble (matched by turnId from the HTTP
      // response) with a "queued" indicator until the matching
      // `user_message` event arrives — at which point the lock has
      // been acquired and the turn is actually running.
      //
      // `ahead` = number of turns this one must wait for, INCLUDING
      // the currently-running one (so ahead=1 means "next in line").
      // Static snapshot at enqueue time: not updated as the queue
      // drains. Clients show "queued" for ahead=1, "queued · N ahead"
      // for ahead>1.
      event: 'turn_queued';
      data: {
        turnId: string;
        ahead: number;
        /** Phase 2: the ledger id and origin kind of the waiter. */
        workId?: string;
        kind?: string;
      };
    }
  /**
   * A message was accepted for steering into the running turn `turnId`
   * (POST /chat/send with `steer: true`). It is not in the session file
   * yet: the matching `user_message` with the same `steer_id` follows
   * when the engine hands it to the model. Other windows on the session
   * render a pending bubble from this.
   */
  | {
      event: 'steer_queued';
      data: { steerId: string; text: string; ts: number; turnId: string; origin: TurnOrigin };
    }
  /** Builder sessions (docs/builder.md): the task list changed. */
  | { event: 'todo_updated'; data: { todos: Array<{ content: string; status: string; priority?: string }>; by?: string } }
  | {
      event: 'acceptance_updated';
      data: {
        items: Array<{ id: string; requirement: string; status: string; evidence?: string; updatedAt: number; review?: { verdict: string; by: string; note?: string; at: number } }>;
        required: boolean;
        by?: string;
      };
    }
  /** Builder: the agent asked the person a question (ask_user); answer via POST …/answer. */
  | {
      event: 'question_asked';
      data: {
        questionId: string;
        question: string;
        header?: string;
        options: Array<{ label: string; description?: string }>;
        multiple: boolean;
        expiresAt: number;
        /** `permission`: an external agent asks to run something
         *  (docs/external-agents.md). Missing: a builder's ask_user. */
        kind?: 'permission';
        from?: 'external';
        /** The question does not wait: the turn goes on, and the answer
         *  arrives as the person's next message (docs/agents.md). */
        async?: true;
        /** Several questions asked at once (non-waiting only); the
         *  top-level fields repeat the first. */
        parts?: Array<{ question: string; header?: string; options: Array<{ label: string; description?: string }>; multiple: boolean }>;
        /** What the person decides on, in full (markdown): shown on the
         *  card above the options. */
        details?: string;
        /** Non-waiting: `codex` — Codex's own question tool; the reply
         *  text carries the question too. */
        source?: 'ask_user' | 'codex';
      };
    }
  /** The open question was answered or withdrawn. `by: 'message'`: a
   *  non-waiting question the person answered by writing something else. */
  | { event: 'question_answered'; data: { questionId?: string; answered: boolean; choice?: string | null; by?: 'message' } }
  /** Builder: mode / phase / plan path changed. */
  | { event: 'builder_state'; data: { mode: 'attended' | 'unattended'; phase: 'plan' | 'build'; planPath: string | null } }
  | {
      // A queued user turn was taken back before it started
      // (DELETE /chat/queue/:turnId). `turnId` is the same server-
      // issued id the client got from POST /chat/send. Clients drop
      // the optimistic bubble; the initiating client already has the
      // text back in its composer. Followed by fresh `turn_queued`
      // events for the waiters that moved up.
      event: 'turn_dequeued';
      /** `workId` (Phase 2): the work-ledger id — equals `turnId` for a
       *  human turn, a call_id or task_id for anything else. */
      data: { turnId: string; workId?: string };
    }
  | {
      // The engine opened a turn: its own turn id (`t-…`, the one
      // that `assistant_media` / `turn_end` carry in the session
      // file). Clients stamp the assistant bubble they are about to
      // build with it, so late-arriving media and errors can be
      // paired to THIS turn instead of "the most recent bubble" —
      // which, when a turn errors without an assistant message, is
      // the previous turn's (2026-08-28 report: pictures landed a
      // few lines up).
      event: 'turn_started';
      data: { turnId: string };
    }
  | {
      // The turn ended with an error instead of (or after) an
      // assistant message. `status` still carries the same text for
      // older clients; this event adds the engine turn id so the
      // failure renders as a block inside the right turn.
      event: 'turn_error';
      // `notStarted`: the turn failed before it began (model gone from
      // config.yaml, agent missing). `turnId` is then the one POST
      // /chat/send returned, the user's message was not stored, and
      // clients drop its pending state and offer the text again.
      data: { turnId?: string; message: string; engine: string; notStarted?: boolean };
    }
  | {
      // Audio artifact ready for an assistant message. Sibling to
      // `chat: final` — that event delivers the text, this one
      // delivers a play-able URL for the same turn. Clients pair
      // by `turnId` and render a Play-button on the corresponding
      // assistant bubble.
      event: 'assistant_audio';
      data: {
        turnId: string;
        url: string;
        mime: string;
        durationMs?: number;
        cacheKey: string;
      };
    }
  | {
      // Media produced during the turn. Same pairing mechanism as
      // assistant_audio: arrives after the reply, clients attach it to
      // the bubble with the matching turnId. Mirrors the persisted
      // `assistant_media` event — see the note there on why entries
      // carry a `type` instead of the kind naming one medium.
      event: 'assistant_media';
      data: {
        turnId: string;
        media: Array<{
          type: 'image' | 'video';
          id: string;
          prompt: string;
          mime: string;
          filename: string;
          url: string;
          thumbUrl?: string;
          durationSec?: number;
        }>;
      };
    }
  | {
      // Engine-internal metadata (codex todo_list / future side-channel
      // items). Persisted in JSONL by run-turn; clients only render when
      // the `show.tools` toggle is on. Label mapping (raw itemType →
      // friendly word) is shared via src/engine/engine-meta-labels.ts so
      // server + clients stay in sync.
      event: 'engine_meta';
      data: {
        engine: string;
        itemType: string;
        /** Pretty label resolved server-side (e.g. todo_list → "plan").
         *  Falls back to itemType verbatim for unknown types. */
        label: string;
        /** Optional one-liner summary (e.g. "3 items, 2 completed"). */
        summary?: string;
        /** Opaque structured payload — clients render via known itemType
         *  shapes or fall back to compact JSON dump for unknowns. */
        payload: unknown;
      };
    }
  | {
      // Project focus change. Fired when the user (via /projekt slash-
      // command or web button) pins or clears a project for this
      // session. Clients use this to live-update the project-chip in
      // the chat header without polling.
      //
      // `to: null` means the focus was cleared. Agent-initiated focus
      // changes from MCP-routed tool calls (claude-cli / codex-cli)
      // don't have SSE access from the child process — the client
      // catches up on the next chat:final or by refetching
      // /agents/:agent/sessions/:session/project explicitly.
      event: 'project';
      data: {
        from: string | null;
        to: string | null;
        via: 'tool' | 'slash_command' | 'card';
      };
    }
  | {
      // The session's model override was set or cleared (PUT/DELETE
      // …/model). Often done from outside the window that shows the
      // session — an orchestrator agent, another client — so clients
      // re-read the session's model on this instead of showing the old
      // one until reopened. `model: null` = override cleared, the
      // persona default applies again. The running turn keeps the model
      // it started with; the next turn uses the new one.
      event: 'session_model';
      data: {
        model: string | null;
        resolved?: string;
        source: 'session-override' | 'persona-default';
      };
    };
