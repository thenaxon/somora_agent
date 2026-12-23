// Global chat state provider. Keyed per (agent, session), so
// multi-window UX is fully isolated: window A streaming doesn't
// touch window B's state, doesn't disable B's input, doesn't change
// B's button colors.
//
// Architecture mirrors Orbit's GatewayContext (proven over months
// of daily use) — Map<sessionKey, SessionState> as the single
// source of truth, one EventSource per active subscription, ref-
// counted so windows that close don't kill streams in the
// background. A per-session ChatWindow component subscribes on
// mount, the provider lazy-opens / lazy-closes the SSE.

import type { FromSystem, TurnOrigin } from '../types/origin';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { api, type AttachmentRef, type ProjectInfo } from '../lib/api';
import { attachMedia, historyEventsToMessages, mergeHistorySnapshot } from '../lib/history';
import type {
  AssistantMedia,
  ChatMessage,
  ChatUsage,
  MemoryHitsSnapshot,
  ModelFallback,
} from '../types/chat';

let messageIdSeq = 0;
function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${++messageIdSeq}`;
}

// Double-colon to match the server's pubsub key + survive agent
// names that ever contain a colon. Desktop strips the suffix to
// derive a per-agent streaming Set for the dock — the separator
// must match what's used here.
const sessionKey = (agent: string, session: string) => `${agent}::${session}`;

export interface SessionStreamState {
  streaming: boolean;
  thinking: boolean;
  loading: boolean;
  connected: boolean;
  usage: ChatUsage | null;
  memory: MemoryHitsSnapshot | null;
  /** Currently-pinned project for this (agent, session), or null.
   *  Set on subscribe via fetch, updated by:
   *   - SSE `project` event broadcasts (slash-command / HTTP route)
   *   - re-fetch after each agent-end (catches MCP-tool focus changes
   *     that don't reach SSE because they happen in a child process)
   *  Phase Projects v1. */
  project: ProjectInfo | null;
  /** The most recent finished turn was answered by the fallback model
   *  (null when the primary answered). Drives the header marker and the
   *  first-of-a-streak notice in ChatWindow. */
  lastFallback: ModelFallback | null;
  /** Set for exactly one turn-end when a turn on the primary follows a
   *  fallback streak — carries the primary's ref for the "back" notice. */
  primaryRestored: string | null;
}

const initialStreamState: SessionStreamState = {
  streaming: false,
  thinking: false,
  loading: false,
  connected: false,
  usage: null,
  memory: null,
  project: null,
  lastFallback: null,
  primaryRestored: null,
};

interface ChatContextValue {
  /** Feature-flag from /projects/feature, fetched once at provider
   *  mount. null while loading; true/false once probed. Drives all
   *  UI visibility for the projects feature (chip, sessions column,
   *  slash commands). */
  projectsEnabled: boolean | null;
  subscribe: (agent: string, session: string) => () => void;
  /** Read the current rows / stream state of one session. Plain reads
   *  — they do not make the caller re-render. A component that wants
   *  to follow a session pairs them with `subscribeSession` +
   *  `getSessionVersion` (useChatSessionFromContext does), so only the
   *  windows of the session that changed re-render, not every open
   *  window on every delta of every session (2026-09-24: five
   *  streaming sessions made the desktop crawl). */
  getMessages: (agent: string, session: string) => ChatMessage[];
  getStream: (agent: string, session: string) => SessionStreamState;
  /** Fires `cb` whenever this session's rows, stream state or paging
   *  cursor changed. Returns the unsubscribe fn. */
  subscribeSession: (agent: string, session: string, cb: () => void) => () => void;
  /** Monotonic per-session counter, bumped on every change — the
   *  snapshot for useSyncExternalStore. */
  getSessionVersion: (agent: string, session: string) => number;
  send: (
    agent: string,
    session: string,
    text: string,
    attachments?: AttachmentRef[],
    voice?: { inputModality?: 'voice'; autoPlayRequested?: boolean; sttProvider?: string },
    /** Hand the message into the running turn instead of queuing it. */
    steer?: boolean,
  ) => Promise<void>;
  /** Voice: subscribe to assistant_audio arrivals for one session.
   *  Returns the unsubscribe fn. The handler receives the audio URL;
   *  caller decides whether to actually play it (typically gated by
   *  the per-session auto-play toggle in localStorage). */
  subscribeAudio: (agent: string, session: string, handler: (url: string) => void) => () => void;
  /** Queue view: fires on every event that changes what a session's
   *  work queue looks like — `turn_queued`, `turn_dequeued`,
   *  `turn_started` and the end of a turn (`agent` phase end). The
   *  handler gets the event name; the caller refetches `/work`. */
  subscribeTurnEvents: (
    agent: string,
    session: string,
    handler: (event: TurnQueueEvent) => void,
  ) => () => void;
  abort: (
    agent: string,
    session: string,
  ) => Promise<{ aborted: boolean; ms_running?: number }>;
  /** Take a still-queued user message (by local row id) back out of the
   *  server queue. Resolves with its text + attachment refs for the
   *  composer, or null when it already started / is unknown — the row
   *  loses its queued marker in that case and stays. */
  recall: (
    agent: string,
    session: string,
    messageId: string,
  ) => Promise<{
    text: string;
    attachments: Array<{ hash: string; name: string; mime: string; size: number }>;
  } | null>;
  /** Messages that never started (their turn failed before it began —
   *  e.g. the session's model is gone from config.yaml), for the
   *  composer to offer again. Emptied by the call; announced with the
   *  `turn_unsent` turn event. */
  takeUnsent: (
    agent: string,
    session: string,
  ) => Array<{ text: string; attachments: Array<{ hash: string; name: string; mime: string; size: number }> }>;
  /** Lazy-load older history. Returns true when more is available
   *  after this load (so the caller can keep paging), false when the
   *  beginning of the session has been reached. No-op when there's
   *  nothing more to fetch or a load is already in flight. */
  loadOlder: (agent: string, session: string) => Promise<boolean>;
  /** Whether older messages exist beyond the current loaded slice.
   *  Drives the chat-window's "load older" trigger visibility. */
  getHasMore: (agent: string, session: string) => boolean;
  /** Wipe the in-memory transcript for (agent, session). Used by
   *  `/reset` after the server archives the jsonl — the SSE stream
   *  stays connected on the same session id, the local buffer just
   *  needs to drop so the freshly-empty session shows as empty. */
  clearMessages: (agent: string, session: string) => void;
  /** Refetch the pinned project for (agent, session) and store in
   *  stream state. Called after the chip/switcher mutates focus via
   *  api.setSessionProject / api.clearSessionProject, and also after
   *  every agent-end to catch tool-path focus changes. */
  refreshProject: (agent: string, session: string) => Promise<void>;
}

export type TurnQueueEvent = 'turn_queued' | 'turn_dequeued' | 'turn_started' | 'turn_end' | 'session_model' | 'question' | 'turn_unsent';

const ChatContext = createContext<ChatContextValue>({
  projectsEnabled: null,
  subscribe: () => () => {},
  getMessages: () => [],
  getStream: () => initialStreamState,
  subscribeSession: () => () => {},
  getSessionVersion: () => 0,
  send: async () => {},
  subscribeAudio: () => () => {},
  subscribeTurnEvents: () => () => {},
  abort: async () => ({ aborted: false }),
  recall: async () => null,
  takeUnsent: () => [],
  loadOlder: async () => false,
  getHasMore: () => false,
  clearMessages: () => {},
  refreshProject: async () => {},
});

const INITIAL_HISTORY_LIMIT = 100;
const OLDER_PAGE_SIZE = 100;
/** A window keeps at most this many rows in memory. Rows arrive with
 *  every event of a running turn and were never dropped again, so a
 *  window left open on a busy session grew to thousands of rendered
 *  rows (2026-09-24: 8000 in the memory run). Past the ceiling the
 *  window re-reads the newest `LIVE_ROWS_KEEP` rows from the server
 *  once the turn has ended (see compactRows) — the older ones come
 *  back through "load older" like any history. */
export const LIVE_ROWS_MAX = 400;
export const LIVE_ROWS_KEEP = 300;
/** Wait this long after a turn's end before compacting, so the last
 *  rows of the turn are persisted and the history read has them. */
const COMPACT_DELAY_MS = 1000;

/** All session-keys (agent::session) that are currently streaming.
 *  Drives the dock's per-agent streaming dot — Desktop derives a
 *  Set<agentName> from this snapshot. Its own context, so it changes
 *  only at turn start/end, and the chat context value stays constant
 *  across deltas. */
const StreamingKeysContext = createContext<string[]>([]);

export function useChatContext(): ChatContextValue {
  return useContext(ChatContext);
}

export function useStreamingKeys(): string[] {
  return useContext(StreamingKeysContext);
}

export function ChatProvider({ children }: { children: ReactNode }) {
  const [messages, setMessages] = useState<Record<string, ChatMessage[]>>({});
  // Mirror for callbacks that need the current list synchronously
  // (recall() looks up a row's turnId before its HTTP call).
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [streams, setStreams] = useState<Record<string, SessionStreamState>>({});
  const streamsRef = useRef(streams);
  streamsRef.current = streams;
  // Per-session change listeners (useChatSessionFromContext) and the
  // version each session is at. The layout effect below compares the
  // committed state with the previous commit per key and notifies only
  // the sessions whose rows, stream state or paging cursor moved.
  const sessionListenersRef = useRef<Map<string, Set<() => void>>>(new Map());
  const sessionVersionsRef = useRef<Map<string, number>>(new Map());
  const notifySession = useCallback((key: string) => {
    sessionVersionsRef.current.set(key, (sessionVersionsRef.current.get(key) ?? 0) + 1);
    sessionListenersRef.current.get(key)?.forEach((fn) => fn());
  }, []);
  // Feature-flag for projects — one boot-time probe, then all UI
  // surfaces (chip in ChatWindow, column in SessionsWindow, slash
  // commands in SlashCommandPopup) read this. Starts null so they
  // can render in a hidden/loading state without flashing.
  const [projectsEnabled, setProjectsEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    void api.projectsFeature().then((r) => {
      if (!cancelled) setProjectsEnabled(r.enabled);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // EventSource map (open per session). Ref-counted: a session is
  // opened on first subscribe, closed when refcount hits zero. Each
  // entry also carries an AbortController that signals all in-flight
  // history/loadOlder fetches for that session — closeStream() aborts
  // it so a slow history response can't flip state on a session the
  // user has already left.
  const sourcesRef = useRef<
    Map<string, { es: EventSource; refs: number; loaded: boolean; ac: AbortController }>
  >(new Map());
  // Last time we saw ANY event (data or heartbeat) per session. Drives
  // sleep-recovery: when the tab regains visibility/focus we compare
  // against this and force-reconnect if the gap exceeds the heartbeat
  // window. Without this a wedged SSE after laptop-sleep stays silent
  // until the user manually reloads.
  const lastEventAtRef = useRef<Map<string, number>>(new Map());
  // Track the in-flight assistant message id per session — a delta
  // appends to that bubble, an agent.end finalizes it.
  const streamingIdRef = useRef<Map<string, string>>(new Map());
  // Per-session engine turn id (`t-…`) from the `turn_started` SSE
  // event. Every assistant/error row built while it is current gets
  // stamped with it, so `assistant_media` / `turn_error` — which name
  // that id — land on THIS turn's row and not on "the most recent
  // assistant bubble" (2026-08-28: a failed turn's pictures showed up
  // under the previous answer). Kept after agent:end because media is
  // published after the turn closes.
  const currentTurnIdRef = useRef<Map<string, string>>(new Map());
  // Voice: per-session listeners that fire when an assistant_audio
  // event arrives. ChatWindow registers one to optionally auto-play
  // the audio (gated by its own localStorage toggle).
  const audioListenersRef = useRef<Map<string, Set<(url: string) => void>>>(new Map());
  // Queue view: per-session listeners for the events that move a
  // session's work queue (see subscribeTurnEvents). Fired inline from
  // the SSE handlers below; the ChatWindow's queue badge refetches.
  const turnListenersRef = useRef<Map<string, Set<(event: TurnQueueEvent) => void>>>(new Map());
  const emitTurnEvent = useCallback((key: string, event: TurnQueueEvent) => {
    turnListenersRef.current.get(key)?.forEach((fn) => fn(event));
  }, []);
  // Pending texts we just sent — used to dedupe the server's
  // user_message echo against our optimistic local-user message so
  // we don't render the same text twice.
  const pendingSelfSendsRef = useRef<Map<string, string[]>>(new Map());
  // Per-session map of local-bubble id → turnId for self-sends whose
  // HTTP /chat/send response hasn't returned yet by the time the
  // server's turn_queued SSE arrives (rare but possible — both
  // channels race). Stored as turnId → localId so a late turn_queued
  // event can be buffered and applied once the HTTP response lands.
  const pendingQueuedEventsRef = useRef<Map<string, Map<string, number>>>(new Map());
  // A turn that failed before it began (turn_error with notStarted) can
  // be announced before the HTTP response names its turnId — same race
  // as turn_queued. turnId → error text, applied once the bubble has it.
  const pendingNotStartedRef = useRef<Map<string, Map<string, string>>>(new Map());
  // Own sends by turnId, set the moment the POST answers — the bubble's
  // turnId tag reaches messagesRef only after a render, and an error in
  // between must still find its message (Codex review 2026-12-23).
  const ownSendsRef = useRef<
    Map<string, Map<string, { id: string; text: string; attachments: Array<{ hash: string; name: string; mime: string; size: number }> }>>
  >(new Map());
  // Texts of messages that never started, waiting for the composer.
  const unsentRef = useRef<
    Map<string, Array<{ text: string; attachments: Array<{ hash: string; name: string; mime: string; size: number }> }>>
  >(new Map());
  // Pagination cursor per session: where the loaded slice begins
  // (oldestTs), whether older messages exist beyond, and a guard
  // against concurrent loadOlder calls.
  const paginationRef = useRef<
    Map<string, { hasMore: boolean; oldestTs: number | null; inFlight: boolean }>
  >(new Map());
  // Bumped whenever pagination state changes — drives consumers'
  // re-renders since refs themselves don't trigger React updates.
  const [paginationTick, setPaginationTick] = useState(0);

  // model_fallback arrives BEFORE the fallback engine's deltas; park it
  // per session until the bubble exists, then stamp it on the bubble.
  const pendingFallbackRef = useRef(new Map<string, ModelFallback>());
  // Previous turn's fallback per session — to detect "primary is back".
  const lastFallbackRef = useRef(new Map<string, ModelFallback | null>());

  const patchStream = useCallback((key: string, patch: Partial<SessionStreamState>) => {
    setStreams((prev) => {
      const cur = prev[key] ?? initialStreamState;
      const next = { ...cur, ...patch };
      let changed = false;
      for (const k of Object.keys(patch) as Array<keyof SessionStreamState>) {
        if (cur[k] !== next[k]) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      return { ...prev, [key]: next };
    });
  }, []);

  const appendMessage = useCallback((key: string, msg: ChatMessage) => {
    setMessages((prev) => ({ ...prev, [key]: [...(prev[key] ?? []), msg] }));
  }, []);

  // Insert mid-stream side-channel events (tool calls, memory injects,
  // engine_meta items) ABOVE the currently-streaming assistant bubble
  // so they read as "happened during the turn, before the agent's
  // continued text" — TUI-style ordering. When no bubble is streaming
  // (no event in flight or the turn hasn't produced text yet), this
  // degrades to a plain append at the bottom of the list.
  const insertBeforeStreaming = useCallback((key: string, msg: ChatMessage) => {
    const streamId = streamingIdRef.current.get(key);
    setMessages((prev) => {
      const list = prev[key] ?? [];
      if (!streamId) return { ...prev, [key]: [...list, msg] };
      const idx = list.findIndex((m) => m.id === streamId);
      if (idx < 0) return { ...prev, [key]: [...list, msg] };
      const next = list.slice();
      next.splice(idx, 0, msg);
      return { ...prev, [key]: next };
    });
  }, []);

  const updateAssistantText = useCallback(
    (key: string, msgId: string, patch: Partial<ChatMessage>) => {
      setMessages((prev) => {
        const list = prev[key];
        if (!list) return prev;
        const next = list.map((m) =>
          m.id === msgId && m.role === 'assistant' ? ({ ...m, ...patch } as ChatMessage) : m,
        );
        return { ...prev, [key]: next };
      });
    },
    [],
  );

  // Row ceiling (LIVE_ROWS_MAX). Runs a beat after a turn ended: when
  // the session holds more rows than the ceiling and no new turn has
  // started, the newest LIVE_ROWS_KEEP rows are re-read from the server
  // and replace the list (mergeHistorySnapshot keeps rows newer than
  // the newest persisted one — a queued user bubble stays). The paging
  // cursor comes from that response, so "load older" walks back into
  // the dropped rows exactly like it walks into history. Done at turn
  // end and not per delta so a streaming bubble is never cut away
  // under the model, and with server timestamps rather than the local
  // clock the live rows carry.
  const compactingRef = useRef<Set<string>>(new Set());
  const compactRows = useCallback((agent: string, session: string) => {
    const key = sessionKey(agent, session);
    const entry = sourcesRef.current.get(key);
    if (!entry || !entry.loaded) return;
    if ((messagesRef.current[key]?.length ?? 0) <= LIVE_ROWS_MAX) return;
    if (streamsRef.current[key]?.streaming) return;
    if (compactingRef.current.has(key)) return;
    compactingRef.current.add(key);
    api
      .history(agent, session, { limit: LIVE_ROWS_KEEP, signal: entry.ac.signal })
      .then((res) => {
        if (!sourcesRef.current.get(key)) return;
        // A turn started while we were reading — its rows are not in
        // the snapshot; try again after that turn.
        if (streamsRef.current[key]?.streaming) return;
        setMessages((prev) => ({
          ...prev,
          [key]: mergeHistorySnapshot(historyEventsToMessages(res.events), prev[key] ?? []),
        }));
        paginationRef.current.set(key, {
          hasMore: Boolean(res.hasMore),
          oldestTs: typeof res.oldestTs === 'number' ? res.oldestTs : null,
          inFlight: false,
        });
        setPaginationTick((t) => t + 1);
      })
      .catch((err: Error) => {
        if (err.name === 'AbortError') return;
        // eslint-disable-next-line no-console
        console.warn('[somora-web] row compaction failed', key, err.message);
      })
      .finally(() => compactingRef.current.delete(key));
  }, []);
  const scheduleCompact = useCallback(
    (agent: string, session: string) => {
      const key = sessionKey(agent, session);
      if ((messagesRef.current[key]?.length ?? 0) <= LIVE_ROWS_MAX) return;
      setTimeout(() => compactRows(agent, session), COMPACT_DELAY_MS);
    },
    [compactRows],
  );

  // A turn of our own that failed before it began (turn_error with
  // notStarted): the message was never stored. Its bubble gives way to
  // the error row — a bubble left `pending` would anchor every later
  // reply ABOVE it (2026-12-21 report) — and the text goes back to the
  // composer. If the server stored it after all (its user_message came),
  // the bubble stays and the error goes right under it. Returns false
  // when no bubble carries this turnId yet (the caller buffers).
  const applyNotStarted = useCallback(
    (
      key: string,
      turnId: string,
      message: string,
      known?: { id: string; text: string; attachments: Array<{ hash: string; name: string; mime: string; size: number }> },
    ): boolean => {
      const list = messagesRef.current[key] ?? [];
      const row = known
        ? list.find((m) => m.id === known.id)
        : list.find((m) => m.role === 'user' && m.turnId === turnId);
      if (!row && !known) return false;
      if (row && row.role !== 'user') return false;
      const rowId = known?.id ?? row!.id;
      const errorRow: ChatMessage = { id: newId('err'), role: 'error', ts: Date.now(), text: message, turnId };
      const stored = row?.role === 'user' && !row.pending;
      setMessages((prev) => {
        const cur = prev[key] ?? [];
        const idx = cur.findIndex((m) => m.id === rowId);
        if (idx < 0) return { ...prev, [key]: [...cur, errorRow] };
        const next = cur.slice();
        if (stored) next.splice(idx + 1, 0, errorRow);
        else next.splice(idx, 1, errorRow);
        return { ...prev, [key]: next };
      });
      if (stored) return true;
      const text = known?.text ?? (row?.role === 'user' ? row.text : '');
      const attachments =
        known?.attachments ??
        (row?.role === 'user' ? (row.attachments ?? []).map((a) => ({ hash: a.hash, name: a.name, mime: a.mime, size: a.size })) : []);
      const selfSends = pendingSelfSendsRef.current.get(key);
      const at = selfSends?.indexOf(text) ?? -1;
      if (selfSends && at >= 0) selfSends.splice(at, 1);
      const queue = unsentRef.current.get(key) ?? [];
      queue.push({ text, attachments });
      unsentRef.current.set(key, queue);
      emitTurnEvent(key, 'turn_unsent');
      return true;
    },
    [emitTurnEvent],
  );

  const takeUnsent = useCallback<ChatContextValue['takeUnsent']>((agent, session) => {
    const key = sessionKey(agent, session);
    const queue = unsentRef.current.get(key) ?? [];
    unsentRef.current.delete(key);
    return queue;
  }, []);

  const openStream = useCallback(
    (agent: string, session: string) => {
      const key = sessionKey(agent, session);
      const existing = sourcesRef.current.get(key);
      if (existing) {
        existing.refs += 1;
        return;
      }

      const es = new EventSource(api.streamUrl(agent, session));
      const ac = new AbortController();
      sourcesRef.current.set(key, { es, refs: 1, loaded: false, ac });
      lastEventAtRef.current.set(key, Date.now());
      const bump = () => lastEventAtRef.current.set(key, Date.now());
      patchStream(key, { connected: false, loading: true });

      // Load history for this session-key, then again after every
      // reconnect (see the 'open' handler below).
      //
      // The snapshot is MERGED, never assigned. A history response that
      // lands after the stream already delivered something newer used to
      // replace the whole list and take that with it — which is one of
      // the two ways an answer could vanish after a connection blip
      // (2026-09-09 report). Everything the stream produced after the
      // newest event in the snapshot survives; anything older is what
      // the snapshot itself now carries, in its persisted form.
      // signal: ac.signal so closeStream() aborts an in-flight history
      // fetch instead of letting it land on a no-longer-subscribed key.
      const applyHistory = (events: Parameters<typeof historyEventsToMessages>[0]) => {
        setMessages((prev) => ({
          ...prev,
          [key]: mergeHistorySnapshot(historyEventsToMessages(events), prev[key] ?? []),
        }));
      };
      api
        .history(agent, session, { limit: INITIAL_HISTORY_LIMIT, signal: ac.signal })
        .then((res) => {
          const entry = sourcesRef.current.get(key);
          if (!entry) return;
          entry.loaded = true;
          applyHistory(res.events);
          if (typeof res.oldestTs === 'number') {
            paginationRef.current.set(key, {
              hasMore: Boolean(res.hasMore),
              oldestTs: res.oldestTs,
              inFlight: false,
            });
          } else {
            paginationRef.current.set(key, {
              hasMore: false,
              oldestTs: null,
              inFlight: false,
            });
          }
          // Notify subscribers so the "load older" trigger appears.
          setPaginationTick((t) => t + 1);
          patchStream(key, { loading: false });
        })
        .catch((err: Error) => {
          // An aborted history fetch is the expected outcome when the
          // session was closed mid-load — swallow it silently.
          if (err.name === 'AbortError') return;
          patchStream(key, { loading: false });
          // eslint-disable-next-line no-console
          console.warn('[somora-web] history load failed', key, err.message);
        });

      // Initial project fetch — populates the chip on first subscribe.
      // Empty-handed on 503 (projects feature off) or no pin, which
      // surfaces as project: null and the chip stays hidden.
      void api
        .sessionProject(agent, session)
        .then((info) => {
          const entry = sourcesRef.current.get(key);
          if (!entry) return;
          patchStream(key, { project: info.project });
        })
        .catch(() => {
          /* feature off or unavailable — leave project null */
        });

      function parse<T>(ev: MessageEvent): T | null {
        try {
          return JSON.parse(ev.data) as T;
        } catch {
          return null;
        }
      }

      let openedOnce = false;
      es.addEventListener('open', () => {
        bump();
        patchStream(key, { connected: true });
        // EventSource reconnects on its own, and a plain 'open' told us
        // nothing about what happened while it was away: the turn kept
        // running on the server and its events went nowhere. Ask what we
        // missed, every time the connection comes back.
        // A question asked or answered while there was no stream: the card
        // reads it again — on every open, since the watchdog below opens
        // a new EventSource (whose first open is this one) after a long
        // interruption.
        emitTurnEvent(key, 'question');
        if (!openedOnce) {
          openedOnce = true;
          return;
        }
        api
          .history(agent, session, { limit: INITIAL_HISTORY_LIMIT, signal: ac.signal })
          .then((res) => {
            if (!sourcesRef.current.get(key)) return;
            applyHistory(res.events);
          })
          .catch(() => {
            /* the watchdog below still has the last word */
          });
      });
      es.addEventListener('error', () => patchStream(key, { connected: false }));
      // Heartbeat fires every 20s from the server (sse.publishTimeoutMs +
      // a fixed setInterval) — it has no UI payload, its only job is to
      // keep TCP alive and feed the staleness watchdog below.
      es.addEventListener('heartbeat', () => bump());

      es.addEventListener('status', (ev) => {
        bump();
        patchStream(key, { connected: true });
        const d = parse<{ msg?: string }>(ev as MessageEvent);
        if (d?.msg && d.msg !== 'connected') {
          // eslint-disable-next-line no-console
          console.info('[somora-web] status', key, d.msg);
        }
      });

      es.addEventListener('chat', (ev) => {
        bump();
        const d = parse<{ state: 'delta' | 'final'; text: string }>(ev as MessageEvent);
        if (!d) return;
        // Single assistant bubble per turn. The bubble is created on
        // the FIRST delta (appended at the current bottom of the
        // list), and every subsequent delta + the final update the
        // bubble's text IN PLACE — no reordering. Tool / memory /
        // engine_meta events that fire mid-stream insert themselves
        // BEFORE this bubble so they read as "happened during the
        // turn, above the agent's continued text".
        //
        // Why not "always move to bottom" anymore: the old behavior
        // left an optimistic queued-user-bubble (inserted AFTER the
        // streaming bubble while a previous turn was running) stuck
        // ABOVE the in-flight assistant text on the next delta —
        // the bubble jumped over it. Order looked fine after a
        // reload (JSONL is correctly ordered) but live it was off.
        //
        // Ref bookkeeping (assigning + clearing the streaming id)
        // happens OUTSIDE the setMessages updater. React StrictMode
        // double-invokes updaters in dev — any side effect inside
        // would run twice, with the second pass observing different
        // ref state, and the bubble would be duplicated on every
        // chat:final.
        if (d.state === 'delta') {
          patchStream(key, { thinking: false });
          let trackedId = streamingIdRef.current.get(key);
          const isFirstDelta = !trackedId;
          if (!trackedId) {
            trackedId = newId('msg');
            streamingIdRef.current.set(key, trackedId);
          }
          const id = trackedId;
          setMessages((prev) => {
            const list = prev[key] ?? [];
            if (isFirstDelta) {
              // First delta of a new turn — position the fresh
              // assistant bubble BEFORE the first still-pending
              // user-bubble (a queued message the user typed while
              // waiting for this turn). Without this, the agent's
              // reply would land BELOW any queued user-message
              // already in the list, breaking the natural read
              // order. If no pending user-bubbles exist, append at
              // the bottom as before.
              const insertIdx = list.findIndex(
                (m) => m.role === 'user' && m.pending,
              );
              const turnId = currentTurnIdRef.current.get(key);
              const newBubble: ChatMessage = {
                id,
                role: 'assistant',
                ts: Date.now(),
                text: d.text,
                streaming: true,
                ...(turnId ? { turnId } : {}),
              };
              if (insertIdx < 0) {
                return { ...prev, [key]: [...list, newBubble] };
              }
              const next = list.slice();
              next.splice(insertIdx, 0, newBubble);
              return { ...prev, [key]: next };
            }
            // Subsequent deltas: update in place to preserve position
            // relative to any user-messages or tool events inserted
            // around the bubble.
            const idx = list.findIndex((m) => m.id === id);
            if (idx < 0) {
              return {
                ...prev,
                [key]: [
                  ...list,
                  {
                    id,
                    role: 'assistant',
                    ts: Date.now(),
                    text: d.text,
                    streaming: true,
                    ...(currentTurnIdRef.current.has(key)
                      ? { turnId: currentTurnIdRef.current.get(key) }
                      : {}),
                  },
                ],
              };
            }
            const next = list.slice();
            const existing = next[idx];
            if (!existing || existing.role !== 'assistant') return prev;
            next[idx] = { ...existing, text: d.text, streaming: true };
            return { ...prev, [key]: next };
          });
        } else if (d.state === 'final') {
          const id = streamingIdRef.current.get(key) ?? newId('msg');
          streamingIdRef.current.delete(key);
          setMessages((prev) => {
            const list = prev[key] ?? [];
            const idx = list.findIndex((m) => m.id === id);
            const fb = pendingFallbackRef.current.get(key);
            if (idx < 0) {
              // No bubble in list (no deltas arrived) — append.
              return {
                ...prev,
                [key]: [
                  ...list,
                  {
                    id,
                    role: 'assistant',
                    ts: Date.now(),
                    text: d.text,
                    ...(fb ? { fallback: fb } : {}),
                    ...(currentTurnIdRef.current.has(key)
                      ? { turnId: currentTurnIdRef.current.get(key) }
                      : {}),
                  },
                ],
              };
            }
            const next = list.slice();
            const existing = next[idx];
            if (!existing || existing.role !== 'assistant') return prev;
            next[idx] = { ...existing, text: d.text, streaming: false, ...(fb ? { fallback: fb } : {}) };
            return { ...prev, [key]: next };
          });
        }
      });

      // Model reasoning for the in-flight turn. Same cumulative-text
      // convention and the same bubble as `chat`: the FIRST thinking
      // delta usually arrives before the first chat delta, so it is
      // what creates the turn's assistant bubble (empty text, thinking
      // block on top) — positioned before any still-pending user
      // bubble exactly like the first chat delta would be. Later chat
      // deltas find the id in streamingIdRef and fill the text in
      // place, and their `{ ...existing, text }` spread keeps the
      // thinking field. Ref bookkeeping stays OUTSIDE the updater for
      // the StrictMode reason documented on the chat handler.
      es.addEventListener('thinking', (ev) => {
        bump();
        const d = parse<{ state: 'delta' | 'final'; text: string; truncated?: boolean }>(
          ev as MessageEvent,
        );
        if (!d || typeof d.text !== 'string') return;
        const thinking =
          d.state === 'final'
            ? { text: d.text, streaming: false, ...(d.truncated ? { truncated: true } : {}) }
            : { text: d.text, streaming: true };
        let trackedId = streamingIdRef.current.get(key);
        const isFirst = !trackedId;
        if (!trackedId) {
          trackedId = newId('msg');
          streamingIdRef.current.set(key, trackedId);
        }
        const id = trackedId;
        setMessages((prev) => {
          const list = prev[key] ?? [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx < 0) {
            const turnId = currentTurnIdRef.current.get(key);
            const newBubble: ChatMessage = {
              id,
              role: 'assistant',
              ts: Date.now(),
              text: '',
              streaming: true,
              thinking,
              ...(turnId ? { turnId } : {}),
            };
            const insertIdx = isFirst
              ? list.findIndex((m) => m.role === 'user' && m.pending)
              : -1;
            if (insertIdx < 0) return { ...prev, [key]: [...list, newBubble] };
            const next = list.slice();
            next.splice(insertIdx, 0, newBubble);
            return { ...prev, [key]: next };
          }
          const existing = list[idx];
          if (!existing || existing.role !== 'assistant') return prev;
          const next = list.slice();
          next[idx] = { ...existing, thinking };
          return { ...prev, [key]: next };
        });
      });

      es.addEventListener('model_fallback', (ev) => {
        bump();
        const d = parse<ModelFallback>(ev as MessageEvent);
        if (!d || typeof d.actual !== 'string') return;
        pendingFallbackRef.current.set(key, d);
        // A bubble may already be streaming (engine yielded text before
        // the marker is impossible today, but keep it robust).
        const id = streamingIdRef.current.get(key);
        if (!id) return;
        setMessages((prev) => {
          const list = prev[key];
          if (!list) return prev;
          const idx = list.findIndex((m) => m.id === id);
          const existing = idx >= 0 ? list[idx] : undefined;
          if (!existing || existing.role !== 'assistant') return prev;
          const next = list.slice();
          next[idx] = { ...existing, fallback: d };
          return { ...prev, [key]: next };
        });
      });

      es.addEventListener('agent', (ev) => {
        bump();
        const d = parse<{
          phase: 'start' | 'end';
          usage?: ChatUsage;
          contextWindow?: number;
          fallback?: ModelFallback;
        }>(ev as MessageEvent);
        if (!d) return;
        if (d.phase === 'start') {
          patchStream(key, { streaming: true, thinking: true, primaryRestored: null });
        } else if (d.phase === 'end') {
          emitTurnEvent(key, 'turn_end');
          const fb = d.fallback ?? pendingFallbackRef.current.get(key) ?? null;
          pendingFallbackRef.current.delete(key);
          const prevFb = lastFallbackRef.current.get(key) ?? null;
          lastFallbackRef.current.set(key, fb);
          patchStream(key, {
            streaming: false,
            thinking: false,
            // The window travels beside the usage; the header needs both
            // to show occupancy rather than spend.
            ...(d.usage
              ? { usage: { ...d.usage, ...(d.contextWindow ? { contextWindow: d.contextWindow } : {}) } }
              : {}),
            lastFallback: fb,
            primaryRestored: !fb && prevFb ? prevFb.requested : null,
          });
          // Sweep any leftover streaming=true assistant bubbles —
          // multi-segment turns (tool intervened mid-stream) can
          // leave the pre-tool bubble unfinalized otherwise.
          setMessages((prev) => {
            const list = prev[key];
            if (!list) return prev;
            let changed = false;
            const next = list.map((m) => {
              if (m.role === 'assistant' && (m.streaming || m.thinking?.streaming)) {
                changed = true;
                // An aborted turn may never send the thinking final —
                // stop the block's pulse together with the cursor.
                return {
                  ...m,
                  streaming: false,
                  ...(m.thinking?.streaming ? { thinking: { ...m.thinking, streaming: false } } : {}),
                };
              }
              return m;
            });
            // Belt and braces for the fallback chip: stamp the turn's
            // last assistant bubble if it doesn't carry it yet (e.g. the
            // marker event raced ahead of the bubble's creation).
            if (fb) {
              for (let i = next.length - 1; i >= 0; i -= 1) {
                const m = next[i];
                if (m && m.role === 'assistant') {
                  if (!m.fallback) {
                    next[i] = { ...m, fallback: fb };
                    changed = true;
                  }
                  break;
                }
              }
            }
            if (!changed) return prev;
            return { ...prev, [key]: next };
          });
          streamingIdRef.current.delete(key);
          scheduleCompact(agent, session);
          // Refetch project — tool-path focus changes (project_focus
          // called inside an MCP child for claude-cli / codex-cli)
          // don't reach SSE because the child has no broadcaster.
          // Slash-command / HTTP-route changes DO emit a 'project'
          // event (handler below). Refetching here costs one GET per
          // turn-end; cheap and reliably catches both paths.
          void api
            .sessionProject(agent, session)
            .then((info) => patchStream(key, { project: info.project }))
            .catch(() => {
              /* leave previous state */
            });
        }
      });

      // The session's model was switched — possibly from outside this
      // window (another agent, another client). Listeners re-read the
      // session info so the header shows what the next turn will use.
      es.addEventListener('session_model', () => {
        bump();
        emitTurnEvent(key, 'session_model');
      });

      // A question was asked or settled — the question card re-reads the
      // open question (a non-waiting one comes and goes between turns).
      const onQuestion = () => {
        bump();
        emitTurnEvent(key, 'question');
      };
      es.addEventListener('question_asked', onQuestion);
      es.addEventListener('question_answered', onQuestion);

      es.addEventListener('project', () => {
        bump();
        // Broadcast carries from/to slugs, but the chip needs the
        // full ProjectInfo for name + color, so we re-GET regardless.
        void api
          .sessionProject(agent, session)
          .then((info) => patchStream(key, { project: info.project }))
          .catch(() => {
            /* ignore — chip just won't update */
          });
      });

      es.addEventListener('memory', (ev) => {
        bump();
        const d = parse<{
          count: number;
          topScore?: number;
          refs: string[];
          fullText?: string;
        }>(ev as MessageEvent);
        if (!d) return;
        const snapshot = {
          count: d.count,
          topScore: d.topScore ?? null,
          refs: d.refs,
          ...(d.fullText !== undefined ? { fullText: d.fullText } : {}),
        };
        // Latest snapshot stays in stream state (header pills, badges).
        patchStream(key, { memory: snapshot });
        // Plus a chat-flow item so the user sees what was injected at
        // each turn in scrollback — mirrors the TUI's `◇ memory · …`
        // line. Anchored before the turn's first chat:delta, so it
        // sits ABOVE the agent's reply for the turn it informed.
        insertBeforeStreaming(key, {
          id: newId('mi'),
          role: 'memory_inject',
          ts: Date.now(),
          memory: snapshot,
        });
      });

      es.addEventListener('tool', (ev) => {
        bump();
        const d = parse<{
          phase: 'call' | 'result' | 'error';
          tool: string;
          summary?: string;
          details?: string;
          error?: string;
        }>(ev as MessageEvent);
        if (!d) return;
        if (d.phase === 'call') {
          insertBeforeStreaming(key, {
            id: newId('tc'),
            role: 'tool_call',
            ts: Date.now(),
            toolCall: {
              tool: d.tool,
              ...(d.summary ? { summary: d.summary } : {}),
              ...(d.details ? { details: d.details } : {}),
            },
          });
        } else if (d.phase === 'result') {
          insertBeforeStreaming(key, {
            id: newId('tr'),
            role: 'tool_result',
            ts: Date.now(),
            toolResult: {
              tool: d.tool,
              ...(d.summary ? { summary: d.summary } : {}),
              ...(d.details ? { details: d.details } : {}),
            },
          });
        } else if (d.phase === 'error') {
          insertBeforeStreaming(key, {
            id: newId('tr'),
            role: 'tool_result',
            ts: Date.now(),
            toolResult: { tool: d.tool, error: d.error ?? 'tool failed' },
          });
        }
      });

      es.addEventListener('engine_meta', (ev) => {
        bump();
        const d = parse<{
          engine: string;
          itemType: string;
          label: string;
          summary?: string;
          payload: unknown;
        }>(ev as MessageEvent);
        if (!d) return;
        insertBeforeStreaming(key, {
          id: newId('em'),
          role: 'engine_meta',
          ts: Date.now(),
          meta: {
            engine: d.engine,
            itemType: d.itemType,
            label: d.label,
            ...(d.summary ? { summary: d.summary } : {}),
            payload: d.payload,
          },
        });
      });

      es.addEventListener('assistant_media', (ev) => {
        bump();
        const d = parse<{ turnId: string; media: AssistantMedia[] }>(ev as MessageEvent);
        if (!d || !Array.isArray(d.media) || d.media.length === 0) return;
        // Pair by the engine turn id: the row (assistant OR error)
        // stamped with d.turnId owns the media. A turn that errored
        // before answering has only an error row — the media hangs
        // under that, never under the previous turn's answer. No row
        // at all → a media-only assistant row (see lib/history.ts).
        setMessages((prev) => {
          const list = prev[key] ?? [];
          const next = attachMedia(list, d.turnId, d.media, Date.now());
          if (next.length > list.length) {
            // attachMedia appended a fresh row; keep it above any
            // still-pending user bubbles like the first delta would.
            const row = next[next.length - 1]!;
            const trimmed = next.slice(0, -1);
            const insertIdx = trimmed.findIndex((m) => m.role === 'user' && m.pending);
            if (insertIdx >= 0) trimmed.splice(insertIdx, 0, row);
            else trimmed.push(row);
            return { ...prev, [key]: trimmed };
          }
          return { ...prev, [key]: next };
        });
      });

      es.addEventListener('turn_started', (ev) => {
        bump();
        const d = parse<{ turnId: string }>(ev as MessageEvent);
        if (!d || typeof d.turnId !== 'string') return;
        emitTurnEvent(key, 'turn_started');
        currentTurnIdRef.current.set(key, d.turnId);
        // A bubble that started streaming before this arrived (it
        // shouldn't — turn_start is the engine's first event — but a
        // reconnect can reorder) gets stamped retroactively.
        const streamId = streamingIdRef.current.get(key);
        if (!streamId) return;
        setMessages((prev) => {
          const list = prev[key];
          if (!list) return prev;
          const idx = list.findIndex((m) => m.id === streamId);
          const m = idx >= 0 ? list[idx] : undefined;
          if (!m || m.role !== 'assistant' || m.turnId === d.turnId) return prev;
          const next = list.slice();
          next[idx] = { ...m, turnId: d.turnId };
          return { ...prev, [key]: next };
        });
      });

      es.addEventListener('turn_error', (ev) => {
        bump();
        const d = parse<{ turnId?: string; message: string; engine: string; notStarted?: boolean }>(ev as MessageEvent);
        if (!d || typeof d.message !== 'string') return;
        if (d.notStarted && d.turnId) {
          // Our own message's turn failed before it began. If the HTTP
          // response has not named its turnId yet, keep it for then.
          const own = ownSendsRef.current.get(key)?.get(d.turnId);
          if (own) ownSendsRef.current.get(key)?.delete(d.turnId);
          if (!applyNotStarted(key, d.turnId, d.message, own)) {
            let perSession = pendingNotStartedRef.current.get(key);
            if (!perSession) {
              perSession = new Map();
              pendingNotStartedRef.current.set(key, perSession);
            }
            perSession.set(d.turnId, d.message);
          }
          return;
        }
        const turnId = d.turnId ?? currentTurnIdRef.current.get(key);
        // The failed turn is over as far as text goes; a streaming
        // bubble (partial output before the failure) stays as-is and
        // the error block lands right after it — before any queued
        // user bubbles, same anchor rule as the first delta.
        const row: ChatMessage = {
          id: newId('err'),
          role: 'error',
          ts: Date.now(),
          text: d.message,
          ...(turnId ? { turnId } : {}),
        };
        setMessages((prev) => {
          const list = prev[key] ?? [];
          const insertIdx = list.findIndex((m) => m.role === 'user' && m.pending);
          if (insertIdx < 0) return { ...prev, [key]: [...list, row] };
          const next = list.slice();
          next.splice(insertIdx, 0, row);
          return { ...prev, [key]: next };
        });
      });

      es.addEventListener('turn_dequeued', (ev) => {
        bump();
        const d = parse<{ turnId: string }>(ev as MessageEvent);
        if (!d || typeof d.turnId !== 'string') return;
        emitTurnEvent(key, 'turn_dequeued');
        // Another client (or this one, already handled in recall())
        // took a queued message back. Drop its bubble; the fresh
        // turn_queued events that follow fix the other waiters' counts.
        pendingQueuedEventsRef.current.get(key)?.delete(d.turnId);
        setMessages((prev) => {
          const list = prev[key];
          if (!list) return prev;
          const idx = list.findIndex((m) => m.role === 'user' && m.turnId === d.turnId);
          if (idx < 0) return prev;
          const next = list.slice();
          next.splice(idx, 1);
          return { ...prev, [key]: next };
        });
      });

      es.addEventListener('assistant_audio', (ev) => {
        bump();
        const d = parse<{
          turnId: string;
          url: string;
          mime: string;
          durationMs?: number;
          cacheKey: string;
        }>(ev as MessageEvent);
        if (!d) return;
        // Attach to the most recent assistant message in this session.
        // turnId pairing would be more precise but ChatProvider's
        // assistant rows don't yet carry the engine turnId — last
        // assistant wins, which is correct for the single-turn case
        // (the only one auto-TTS currently fires for).
        setMessages((prev) => {
          const list = prev[key];
          if (!list || list.length === 0) return prev;
          let targetIdx = -1;
          for (let i = list.length - 1; i >= 0; i -= 1) {
            const m = list[i];
            if (m && m.role === 'assistant') {
              targetIdx = i;
              break;
            }
          }
          if (targetIdx < 0) return prev;
          const target = list[targetIdx];
          if (!target || target.role !== 'assistant') return prev;
          const next = list.slice();
          next[targetIdx] = {
            ...target,
            audio: {
              url: d.url,
              mime: d.mime,
              ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
              cacheKey: d.cacheKey,
            },
            turnId: d.turnId,
          };
          return { ...prev, [key]: next };
        });
        // Auto-play hook — listeners registered via subscribeAudio()
        // get notified. Per-session toggle gate lives in the chat
        // window (it has the localStorage state); we just notify.
        const ls = audioListenersRef.current.get(key);
        ls?.forEach((fn) => fn(d.url));
      });

      // Steering: another window on this session learns of a message
      // handed into the running turn. The sender itself already has
      // its optimistic bubble (tagged by steerId from the response).
      es.addEventListener('steer_queued', (ev) => {
        bump();
        const d = parse<{ steerId: string; text: string; ts: number; turnId: string; origin?: TurnOrigin }>(
          ev as MessageEvent,
        );
        if (!d || !d.steerId) return;
        setMessages((prev) => {
          const list = prev[key] ?? [];
          if (list.some((m) => m.role === 'user' && (m.steerId === d.steerId || (m.pending && m.steer && m.text === d.text))))
            return prev;
          return {
            ...prev,
            [key]: [
              ...list,
              {
                id: newId('um'),
                role: 'user',
                ts: d.ts ?? Date.now(),
                text: d.text,
                steer: true,
                steerId: d.steerId,
                pending: true,
                ...(d.origin ? { origin: d.origin } : {}),
              },
            ],
          };
        });
      });

      es.addEventListener('user_message', (ev) => {
        bump();
        const d = parse<{
          text: string;
          ts: number;
          turnId?: string;
          from_agent?: string;
          from_session?: string;
          from_system?: FromSystem;
          origin?: TurnOrigin;
          steer?: true;
          steer_id?: string;
          input?: { modality?: 'text' | 'voice'; source?: 'stt' | 'realtime' };
        }>(ev as MessageEvent);
        if (!d) return;
        if (d.steer) {
          // The running turn's model has read the steered message: clear
          // the bubble's pending state (or append one for a window that
          // never saw the steer_queued event).
          setMessages((prev) => {
            const list = prev[key] ?? [];
            let idx = d.steer_id ? list.findIndex((m) => m.role === 'user' && m.steerId === d.steer_id) : -1;
            if (idx < 0) idx = list.findIndex((m) => m.role === 'user' && m.pending && m.steer && m.text === d.text);
            if (idx >= 0) {
              const cur = list[idx]!;
              if (cur.role !== 'user') return prev;
              const { pending: _p, queued: _q, ...rest } = cur;
              const next = list.slice();
              next[idx] = { ...rest, steer: true, ts: d.ts ?? cur.ts } as ChatMessage;
              return { ...prev, [key]: next };
            }
            return {
              ...prev,
              [key]: [
                ...list,
                {
                  id: newId('um'),
                  role: 'user',
                  ts: d.ts ?? Date.now(),
                  text: d.text,
                  steer: true,
                  ...(d.steer_id ? { steerId: d.steer_id } : {}),
                  ...(d.turnId ? { turnId: d.turnId } : {}),
                  ...(d.from_agent ? { fromAgent: d.from_agent } : {}),
                  ...(d.from_agent && d.from_session ? { fromSession: d.from_session } : {}),
                  ...(d.origin ? { origin: d.origin } : {}),
                },
              ],
            };
          });
          if (!d.from_agent) {
            const pending = pendingSelfSendsRef.current.get(key) ?? [];
            const textIdx = pending.indexOf(d.text);
            if (textIdx >= 0) {
              pending.splice(textIdx, 1);
              pendingSelfSendsRef.current.set(key, pending);
            }
          }
          return;
        }
        // Dedupe + append in a SINGLE setMessages updater so the
        // decision is atomic. An earlier version kept `cleared` in
        // a closure outside the updater and then called appendMessage
        // when `cleared` was still false — but setMessages updaters
        // run asynchronously, so the flag wasn't set yet when the
        // outer code checked it. Result: optimistic bubble + appended
        // echo = duplicate user-message in the chat.
        setMessages((prev) => {
          const list = prev[key] ?? [];
          if (!d.from_agent && !d.from_system) {
            // Self-typed echo: look for the optimistic bubble that
            // owns this turn and clear its pending/queued flags
            // (the turn just transitioned from "waiting" to "running").
            // turnId match is authoritative; text+pending fallback
            // covers the race where the user_message SSE arrives
            // BEFORE the POST /chat/send response — the optimistic
            // bubble doesn't have its turnId tagged yet, so turnId
            // match fails. m.pending acts as the guard against
            // matching a finalized bubble with the same text.
            //
            // Exactly ONE bubble is cleared per echo — each event
            // represents one send. An earlier version mapped over the
            // whole list and cleared every match at once, so sending
            // the same text twice in quick succession stripped BOTH
            // bubbles' queued indicator + pending anchor on the first
            // echo. turnId is scanned first so the fallback can't
            // steal a match that belongs to a different bubble.
            let matchIdx = d.turnId
              ? list.findIndex((m) => m.role === 'user' && m.turnId === d.turnId)
              : -1;
            if (matchIdx < 0) {
              matchIdx = list.findIndex(
                (m) => m.role === 'user' && m.pending && m.text === d.text,
              );
            }
            const matched = matchIdx >= 0 ? list[matchIdx] : undefined;
            if (matched && matched.role === 'user') {
              const { queued: _q, pending: _p, ...rest } = matched;
              const next = list.slice();
              next[matchIdx] = rest as ChatMessage;
              return { ...prev, [key]: next };
            }
            // No match — this came from another client on the same
            // session (e.g., mobile + desktop both watching). Fall
            // through to append.
          }
          return {
            ...prev,
            [key]: [
              ...list,
              {
                id: newId('um'),
                role: 'user',
                ts: d.ts ?? Date.now(),
                text: d.text,
                ...(d.turnId ? { turnId: d.turnId } : {}),
                ...(d.from_agent ? { fromAgent: d.from_agent } : {}),
                ...(d.from_agent && d.from_session ? { fromSession: d.from_session } : {}),
                ...(d.from_system ? { fromSystem: d.from_system } : {}),
                ...(d.origin ? { origin: d.origin } : {}),
                // Spoken, not typed. The same two fields history.ts reads,
                // so a line said in a call looks the same live as it does
                // after a reload.
                ...(d.input?.modality === 'voice' ? { inputModality: 'voice' as const } : {}),
                ...(d.input?.source === 'realtime' || d.input?.source === 'stt'
                  ? { voiceSource: d.input.source }
                  : {}),
              },
            ],
          };
        });
        // The turn is starting — a buffered turn_queued ahead-count
        // for this turnId is moot now. Pruning here also drops
        // buffered entries for OTHER clients' queued turns, which
        // nothing else would ever drain.
        if (d.turnId) {
          const perSession = pendingQueuedEventsRef.current.get(key);
          if (perSession) {
            perSession.delete(d.turnId);
            if (perSession.size === 0) pendingQueuedEventsRef.current.delete(key);
          }
        }
        // Backward-compat: drain the text-based dedupe set so older
        // servers (no turnId in user_message) still don't double-render.
        // Safe to do unconditionally — splicing a missing entry is a no-op.
        if (!d.from_agent && !d.from_system) {
          const pending = pendingSelfSendsRef.current.get(key) ?? [];
          const textIdx = pending.indexOf(d.text);
          if (textIdx >= 0) {
            pending.splice(textIdx, 1);
            pendingSelfSendsRef.current.set(key, pending);
          }
        }
      });

      es.addEventListener('turn_queued', (ev) => {
        bump();
        const d = parse<{ turnId: string; ahead: number }>(ev as MessageEvent);
        if (!d || !d.turnId) return;
        emitTurnEvent(key, 'turn_queued');
        // Find the optimistic bubble that owns this turnId and tag
        // it with the queued indicator. If the bubble hasn't been
        // tagged yet (HTTP response still in flight), stash the
        // ahead-count so `send()` can apply it once it has the id.
        // The tag-or-buffer decision lives INSIDE the updater — an
        // earlier version set a flag in the updater and read it right
        // after setMessages returned, but updaters run at flush time,
        // so the flag was always stale-false and EVERY event landed
        // in the buffer, growing it unboundedly (send() only drains
        // the entry it races with). The ref mutation in here is
        // idempotent, so StrictMode's double-invoked updater is
        // harmless.
        setMessages((prev) => {
          const list = prev[key] ?? [];
          const idx = list.findIndex((m) => m.role === 'user' && m.turnId === d.turnId);
          const target = idx >= 0 ? list[idx] : undefined;
          if (!target || target.role !== 'user') {
            let perSession = pendingQueuedEventsRef.current.get(key);
            if (!perSession) {
              perSession = new Map();
              pendingQueuedEventsRef.current.set(key, perSession);
            }
            perSession.set(d.turnId, d.ahead);
            return prev;
          }
          const next = list.slice();
          next[idx] = { ...target, queued: { ahead: d.ahead } };
          return { ...prev, [key]: next };
        });
      });
    },
    [patchStream, appendMessage, insertBeforeStreaming, updateAssistantText, scheduleCompact, applyNotStarted],
  );

  const closeStream = useCallback((agent: string, session: string) => {
    const key = sessionKey(agent, session);
    const entry = sourcesRef.current.get(key);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    entry.es.close();
    entry.ac.abort();
    sourcesRef.current.delete(key);
    lastEventAtRef.current.delete(key);
    streamingIdRef.current.delete(key);
    // No window watches this session anymore — drop the per-session
    // dedupe/queue bookkeeping so it can't leak or go stale.
    pendingSelfSendsRef.current.delete(key);
    pendingQueuedEventsRef.current.delete(key);
    patchStream(key, { connected: false, streaming: false, thinking: false });
  }, [patchStream]);

  // Tear down an open SSE for (agent, session) and reopen it, preserving
  // the ref count. Used by the staleness watchdog after laptop-sleep /
  // long network interruption: closing the EventSource forces the browser
  // to redo the TCP handshake, and openStream re-fetches the history
  // snapshot so any events that fired while we were offline (other agent
  // talking to this session, sentinel turn, etc.) appear without F5.
  const reopenStream = useCallback(
    (agent: string, session: string) => {
      const key = sessionKey(agent, session);
      const old = sourcesRef.current.get(key);
      if (!old) return;
      const refs = old.refs;
      old.es.close();
      old.ac.abort();
      sourcesRef.current.delete(key);
      lastEventAtRef.current.delete(key);
      // openStream installs a fresh entry with refs:1 — restore the
      // caller-side ref count so closeStream() unsubscribes still match.
      openStream(agent, session);
      const fresh = sourcesRef.current.get(key);
      if (fresh) fresh.refs = refs;
    },
    [openStream],
  );

  // Sleep / network-interruption recovery. After laptop sleep the TCP
  // socket under EventSource often half-closes — the browser's auto-
  // reconnect doesn't fire because no 'error' event comes through, and
  // the next send appears to work but the response stream is dead.
  // Watch visibility/focus/online and force a reconnect on any active
  // session whose last event is older than two heartbeat intervals.
  useEffect(() => {
    const STALE_MS = 45_000; // server heartbeat is 20s; allow 2 misses
    // `online`: the network is back — every stream that is not open now
    // reconnects at once. The browser's own retry of an EventSource that
    // failed while offline can take a long while, and meanwhile a question
    // asked or answered elsewhere stayed unseen (review 2026-10-26).
    const checkAll = (networkBack = false) => {
      const now = Date.now();
      // Over a copy: reopenStream deletes the key and sets it again, and
      // a live Map iterator visits an entry set during the walk. With
      // `online` the fresh EventSource (CONNECTING, so not open) matched
      // again, and again — a synchronous loop opening streams and
      // history/project fetches until the tab died at ~21 GB
      // (2026-11-14 report, Chrome "error code 5").
      for (const [key, entry] of [...sourcesRef.current.entries()]) {
        const last = lastEventAtRef.current.get(key) ?? 0;
        const notOpen = entry.es.readyState !== EventSource.OPEN;
        if (now - last <= STALE_MS && !(networkBack && notOpen) && entry.es.readyState !== EventSource.CLOSED) continue;
        const sep = key.indexOf('::');
        if (sep < 0) continue;
        const agent = key.slice(0, sep);
        const session = key.slice(sep + 2);
        // eslint-disable-next-line no-console
        console.info('[somora-web] sse stale, reconnecting', key, 'gap=', now - last, 'ms');
        reopenStream(agent, session);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') checkAll();
    };
    const onFocus = () => checkAll();
    const onOnline = () => checkAll(true);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
    };
  }, [reopenStream]);

  const subscribe = useCallback<ChatContextValue['subscribe']>(
    (agent, session) => {
      openStream(agent, session);
      return () => closeStream(agent, session);
    },
    [openStream, closeStream],
  );

  // Plain reads off the mirrors — no state in the deps, so the context
  // value never changes because rows moved. Re-rendering is the job of
  // subscribeSession/getSessionVersion (notified from the layout effect
  // below), not of the context.
  const getMessages = useCallback<ChatContextValue['getMessages']>(
    (agent, session) => messagesRef.current[sessionKey(agent, session)] ?? [],
    [],
  );

  const getStream = useCallback<ChatContextValue['getStream']>(
    (agent, session) => streamsRef.current[sessionKey(agent, session)] ?? initialStreamState,
    [],
  );

  const subscribeSession = useCallback<ChatContextValue['subscribeSession']>(
    (agent, session, cb) => {
      const key = sessionKey(agent, session);
      let set = sessionListenersRef.current.get(key);
      if (!set) {
        set = new Set();
        sessionListenersRef.current.set(key, set);
      }
      set.add(cb);
      return () => {
        const cur = sessionListenersRef.current.get(key);
        if (!cur) return;
        cur.delete(cb);
        if (cur.size === 0) sessionListenersRef.current.delete(key);
      };
    },
    [],
  );

  const getSessionVersion = useCallback<ChatContextValue['getSessionVersion']>(
    (agent, session) => sessionVersionsRef.current.get(sessionKey(agent, session)) ?? 0,
    [],
  );

  const send = useCallback<ChatContextValue['send']>(
    async (agent, session, text, attachments, voice, steer) => {
      if (!text.trim() && (!attachments || attachments.length === 0)) return;
      const key = sessionKey(agent, session);
      // Track the text so we can dedupe the server's user_message
      // echo against our optimistic local copy.
      const pending = pendingSelfSendsRef.current.get(key) ?? [];
      pending.push(text);
      pendingSelfSendsRef.current.set(key, pending);
      // Optimistic user-message append — better UX than waiting for
      // the server round-trip. Attachments ride along in display state
      // so the bubble shows the same thumbnail row the user just
      // confirmed in the input.
      const localId = newId('local-user');
      // pending: true marks this bubble as "awaiting server-side turn
      // start". The chat:delta handler uses it as an anchor — a fresh
      // assistant bubble inserts BEFORE the first pending user-bubble
      // so the agent's reply for the CURRENT turn doesn't jump below
      // a queued message the user typed while waiting. Cleared by the
      // user_message SSE handler when the matching turnId arrives.
      appendMessage(key, {
        id: localId,
        role: 'user',
        ts: Date.now(),
        text,
        pending: true,
        ...(steer ? { steer: true } : {}),
        ...(attachments && attachments.length > 0
          ? {
              attachments: attachments.map((a) => ({
                hash: a.hash,
                name: a.name,
                mime: a.mime,
                kind: a.kind,
                size: a.size,
              })),
            }
          : {}),
      });
      try {
        const { turnId, steered, steerId } = await api.send(agent, session, text, attachments, voice, steer);
        if (steer && steered && steerId) {
          // Went into the running turn. The bubble keeps `pending` until
          // the user_message with this steer_id says the model read it.
          setMessages((prev) => {
            const list = prev[key];
            if (!list) return prev;
            return {
              ...prev,
              [key]: list.map((m) => (m.id === localId && m.role === 'user' ? { ...m, steer: true, steerId } : m)),
            };
          });
          return;
        }
        if (steer && !steered) {
          // Nothing steerable was running: it queued as a normal turn.
          setMessages((prev) => {
            const list = prev[key];
            if (!list) return prev;
            return {
              ...prev,
              [key]: list.map((m) => (m.id === localId && m.role === 'user' ? { ...m, steer: false } : m)),
            };
          });
        }
        // Tag the optimistic bubble with the server-issued turnId so
        // future SSE events (turn_queued, user_message) can find it.
        // If turn_queued already arrived (race), drain the buffer and
        // apply the ahead-count in the same setMessages pass.
        if (turnId) {
          const perSession = pendingQueuedEventsRef.current.get(key);
          const bufferedAhead = perSession?.get(turnId);
          if (perSession && bufferedAhead !== undefined) {
            perSession.delete(turnId);
            if (perSession.size === 0) pendingQueuedEventsRef.current.delete(key);
          }
          setMessages((prev) => {
            const list = prev[key];
            if (!list) return prev;
            const next = list.map((m) => {
              if (m.id !== localId) return m;
              if (m.role !== 'user') return m;
              return {
                ...m,
                turnId,
                ...(bufferedAhead !== undefined ? { queued: { ahead: bufferedAhead } } : {}),
              };
            });
            return { ...prev, [key]: next };
          });
          const own = {
            id: localId,
            text,
            attachments: (attachments ?? []).map((a) => ({ hash: a.hash, name: a.name, mime: a.mime, size: a.size })),
          };
          const failedEarly = pendingNotStartedRef.current.get(key);
          const failedMessage = failedEarly?.get(turnId);
          if (failedEarly && failedMessage !== undefined) {
            failedEarly.delete(turnId);
            if (failedEarly.size === 0) pendingNotStartedRef.current.delete(key);
            applyNotStarted(key, turnId, failedMessage, own);
          } else {
            let perSession = ownSendsRef.current.get(key);
            if (!perSession) {
              perSession = new Map();
              ownSendsRef.current.set(key, perSession);
            }
            perSession.set(turnId, own);
            if (perSession.size > 50) perSession.delete(perSession.keys().next().value!);
          }
        }
      } catch (err) {
        // Send failed — remove the pending dedupe entry so a future
        // identical text can still be echoed normally.
        const cur = pendingSelfSendsRef.current.get(key) ?? [];
        const i = cur.indexOf(text);
        if (i >= 0) {
          cur.splice(i, 1);
          pendingSelfSendsRef.current.set(key, cur);
        }
        // Drop the optimistic bubble — it never reached the server. A
        // forever-`pending` bubble would anchor every future assistant
        // reply ABOVE it (see the chat:delta anchor logic) and make the
        // message look sent. ChatWindow's catch surfaces the error and
        // restores the draft.
        setMessages((prev) => {
          const list = prev[key];
          if (!list) return prev;
          return { ...prev, [key]: list.filter((m) => m.id !== localId) };
        });
        throw err;
      }
    },
    [appendMessage, applyNotStarted],
  );

  const abort = useCallback<ChatContextValue['abort']>(async (agent, session) => {
    return api.abort(agent, session);
  }, []);

  // Take a queued message back into the composer. Only rows that still
  // carry `queued` are offered this (MessageItem gates the button); the
  // server is the authority — 409 means the lock went to it meanwhile,
  // in which case the bubble just loses its marker and the caller gets
  // null (Stop is the tool from here on).
  const recall = useCallback<ChatContextValue['recall']>(async (agent, session, messageId) => {
    const key = sessionKey(agent, session);
    const list = messagesRef.current[key] ?? [];
    const row = list.find((m) => m.id === messageId);
    if (!row || row.role !== 'user' || !row.turnId) return null;
    const turnId = row.turnId;
    const res = await api.dequeue(turnId);
    if (res.ok) {
      pendingQueuedEventsRef.current.get(key)?.delete(turnId);
      setMessages((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        const idx = cur.findIndex((m) => m.id === messageId);
        if (idx < 0) return prev;
        const next = cur.slice();
        next.splice(idx, 1);
        return { ...prev, [key]: next };
      });
      return { text: res.text, attachments: res.attachments };
    }
    if (res.reason === 'already_started') {
      setMessages((prev) => {
        const cur = prev[key];
        if (!cur) return prev;
        const idx = cur.findIndex((m) => m.id === messageId);
        const m = idx >= 0 ? cur[idx] : undefined;
        if (!m || m.role !== 'user') return prev;
        const { queued: _q, ...rest } = m;
        const next = cur.slice();
        next[idx] = rest as ChatMessage;
        return { ...prev, [key]: next };
      });
    }
    return null;
  }, []);

  const subscribeAudio = useCallback<ChatContextValue['subscribeAudio']>(
    (agent, session, handler) => {
      const key = sessionKey(agent, session);
      let set = audioListenersRef.current.get(key);
      if (!set) {
        set = new Set();
        audioListenersRef.current.set(key, set);
      }
      set.add(handler);
      return () => {
        const cur = audioListenersRef.current.get(key);
        if (cur) {
          cur.delete(handler);
          if (cur.size === 0) audioListenersRef.current.delete(key);
        }
      };
    },
    [],
  );

  const subscribeTurnEvents = useCallback<ChatContextValue['subscribeTurnEvents']>(
    (agent, session, handler) => {
      const key = sessionKey(agent, session);
      let set = turnListenersRef.current.get(key);
      if (!set) {
        set = new Set();
        turnListenersRef.current.set(key, set);
      }
      set.add(handler);
      return () => {
        const cur = turnListenersRef.current.get(key);
        if (cur) {
          cur.delete(handler);
          if (cur.size === 0) turnListenersRef.current.delete(key);
        }
      };
    },
    [],
  );

  const loadOlder = useCallback<ChatContextValue['loadOlder']>(
    async (agent, session) => {
      const key = sessionKey(agent, session);
      const cur = paginationRef.current.get(key);
      if (!cur) return false;
      if (!cur.hasMore || cur.inFlight || cur.oldestTs === null) return cur.hasMore;
      const entry = sourcesRef.current.get(key);
      cur.inFlight = true;
      paginationRef.current.set(key, cur);
      setPaginationTick((t) => t + 1);
      try {
        const res = await api.history(agent, session, {
          limit: OLDER_PAGE_SIZE,
          before: cur.oldestTs,
          ...(entry ? { signal: entry.ac.signal } : {}),
        });
        const olderMessages = historyEventsToMessages(res.events);
        if (olderMessages.length > 0) {
          setMessages((prev) => ({
            ...prev,
            [key]: [...olderMessages, ...(prev[key] ?? [])],
          }));
        }
        const next = {
          hasMore: Boolean(res.hasMore),
          oldestTs: typeof res.oldestTs === 'number' ? res.oldestTs : cur.oldestTs,
          inFlight: false,
        };
        paginationRef.current.set(key, next);
        setPaginationTick((t) => t + 1);
        return next.hasMore;
      } catch (err) {
        cur.inFlight = false;
        paginationRef.current.set(key, cur);
        setPaginationTick((t) => t + 1);
        if ((err as Error).name === 'AbortError') return cur.hasMore;
        // eslint-disable-next-line no-console
        console.warn('[somora-web] loadOlder failed', key, (err as Error).message);
        return cur.hasMore;
      }
    },
    [],
  );

  const getHasMore = useCallback<ChatContextValue['getHasMore']>(
    // A paginationTick bump notifies every subscribed session (layout
    // effect below), so a window re-reads this when its cursor moved.
    (agent, session) => paginationRef.current.get(sessionKey(agent, session))?.hasMore ?? false,
    [],
  );

  const clearMessages = useCallback<ChatContextValue['clearMessages']>(
    (agent, session) => {
      const key = sessionKey(agent, session);
      setMessages((prev) => ({ ...prev, [key]: [] }));
      // Reset transient streaming refs so a stale tracked-id from
      // before the reset doesn't try to mutate a non-existent bubble
      // when the next chat:delta arrives.
      streamingIdRef.current.delete(key);
      pendingSelfSendsRef.current.delete(key);
      pendingQueuedEventsRef.current.delete(key);
      // Stream state (usage, memory snapshot) clears too — fresh
      // session means none of those snapshots apply anymore.
      patchStream(key, {
        thinking: false,
        streaming: false,
        usage: null,
        memory: null,
      });
      // Pagination resets — the freshly-archived session has no older
      // history, the "load older" button should disappear.
      paginationRef.current.set(key, { hasMore: false, oldestTs: null, inFlight: false });
      setPaginationTick((t) => t + 1);
    },
    [patchStream],
  );

  // Cleanup on provider unmount (rare — App lives as long as the
  // page; but covers HMR + future router-based unmounts). Aborting
  // each entry's controller cancels in-flight history/loadOlder so
  // the resolver does not fire on a torn-down provider.
  useEffect(() => {
    return () => {
      for (const entry of sourcesRef.current.values()) {
        entry.es.close();
        entry.ac.abort();
      }
      sourcesRef.current.clear();
    };
  }, []);

  const refreshProject = useCallback<ChatContextValue['refreshProject']>(
    async (agent, session) => {
      const key = sessionKey(agent, session);
      try {
        const info = await api.sessionProject(agent, session);
        patchStream(key, { project: info.project });
      } catch {
        /* leave previous state — caller can retry */
      }
    },
    [patchStream],
  );

  // Kept as a list whose identity only changes when the SET of
  // streaming sessions changes — a delta patches usage/thinking on the
  // stream record without touching this.
  const streamingKeysRef = useRef<string[]>([]);
  const streamingKeys = useMemo(() => {
    const next = Object.entries(streams)
      .filter(([, s]) => s.streaming)
      .map(([k]) => k);
    const prev = streamingKeysRef.current;
    if (prev.length === next.length && prev.every((k, i) => k === next[i])) return prev;
    streamingKeysRef.current = next;
    return next;
  }, [streams]);

  // Per-session notification: after every commit, find the sessions
  // whose rows or stream record changed since the previous commit and
  // wake their subscribers. A paging change (paginationTick) has no
  // per-key state, so it wakes every subscribed session — rare.
  const prevCommitRef = useRef<{
    messages: Record<string, ChatMessage[]>;
    streams: Record<string, SessionStreamState>;
    paginationTick: number;
  }>({ messages: {}, streams: {}, paginationTick: 0 });
  useLayoutEffect(() => {
    const prev = prevCommitRef.current;
    prevCommitRef.current = { messages, streams, paginationTick };
    const pagingMoved = prev.paginationTick !== paginationTick;
    const changed = new Set<string>();
    for (const key of sessionListenersRef.current.keys()) {
      if (pagingMoved || prev.messages[key] !== messages[key] || prev.streams[key] !== streams[key]) {
        changed.add(key);
      }
    }
    for (const key of changed) notifySession(key);
  }, [messages, streams, paginationTick, notifySession]);

  const value = useMemo<ChatContextValue>(
    () => ({
      projectsEnabled,
      subscribe,
      getMessages,
      getStream,
      subscribeSession,
      getSessionVersion,
      send,
      subscribeAudio,
      subscribeTurnEvents,
      abort,
      recall,
      takeUnsent,
      loadOlder,
      getHasMore,
      clearMessages,
      refreshProject,
    }),
    [
      projectsEnabled,
      subscribe,
      getMessages,
      getStream,
      subscribeSession,
      getSessionVersion,
      send,
      subscribeAudio,
      subscribeTurnEvents,
      abort,
      recall,
      takeUnsent,
      loadOlder,
      getHasMore,
      clearMessages,
      refreshProject,
    ],
  );

  return (
    <ChatContext.Provider value={value}>
      <StreamingKeysContext.Provider value={streamingKeys}>{children}</StreamingKeysContext.Provider>
    </ChatContext.Provider>
  );
}

/** Convenience reader for a specific (agent, session). Subscribes on
 *  mount, unsubscribes on unmount, returns the live snapshot. The
 *  component re-renders when THIS session changes and for nothing
 *  else the provider holds. */
export function useChatSessionFromContext(agent: string, session: string) {
  const ctx = useChatContext();
  useEffect(() => {
    const unsub = ctx.subscribe(agent, session);
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent, session]);
  useSyncExternalStore(
    useCallback((cb: () => void) => ctx.subscribeSession(agent, session, cb), [ctx, agent, session]),
    () => ctx.getSessionVersion(agent, session),
  );

  return {
    messages: ctx.getMessages(agent, session),
    ...ctx.getStream(agent, session),
    send: (
      text: string,
      attachments?: AttachmentRef[],
      voice?: { inputModality?: 'voice'; autoPlayRequested?: boolean; sttProvider?: string },
      steer?: boolean,
    ) => ctx.send(agent, session, text, attachments, voice, steer),
    abort: () => ctx.abort(agent, session),
    recall: (messageId: string) => ctx.recall(agent, session, messageId),
    loadOlder: () => ctx.loadOlder(agent, session),
    hasMore: ctx.getHasMore(agent, session),
    clearMessages: () => ctx.clearMessages(agent, session),
    refreshProject: () => ctx.refreshProject(agent, session),
    subscribeAudio: (handler: (url: string) => void) =>
      ctx.subscribeAudio(agent, session, handler),
    projectsEnabled: ctx.projectsEnabled,
  };
}

