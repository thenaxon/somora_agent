// Single SSE subscription for the active agent's open session. Auto-
// unsubscribes when the agent changes and resubscribes to the new one.
// Loads history on agent-switch so the chat surface shows the existing
// conversation immediately, then streams new events on top.
//
import type { AttachmentRef } from '../components/AttachmentPicker';

// SSE event protocol (must match what the server's createTurnSerializer
// + run-turn.ts publish() actually emit — see ChatProvider in web/ for
// the desktop equivalent):
//   - 'chat' { state: 'delta', text }  — running cumulative text
//   - 'chat' { state: 'final', text }  — final assistant text for the turn
//   - 'thinking' { state: 'delta'|'final', text, truncated? } — model
//                                          reasoning, cumulative like
//                                          `chat`; final lands before
//                                          the chat final of the turn
//   - 'agent' { phase: 'start'|'end', usage?: ... } — turn lifecycle
//   - 'status' { msg }                  — error / connection messages
//   - 'tool' { phase, tool, callId?, details? } — folded into the turn's
//                                          activity row (history.ts)
//   - 'memory' { count, refs, ... }      — the notes recalled for the turn: a
//                                          memory row, drawn when the memory
//                                          switch is on (history.ts)
//   - 'project' ...                     — project pin (ignored by mobile)
//
// User-message events are NOT broadcast over SSE — the user knows what
// they sent (we add it optimistically client-side on send() success).

//   - 'turn_started' { turnId }        — engine turn id; stamps the agent bubble
//   - 'turn_error' { turnId?, message } — turn failed; error block in that turn
//   - 'turn_dequeued' { turnId }       — a queued user turn was taken back
//   - 'assistant_media' { turnId, media } — paired to the row of THAT turn
//   - 'engine_meta' { itemType, summary? } — only context_compacted: a note row

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  applyLiveMemory,
  applyLiveTool,
  closeLiveActivities,
  compactionNoteText,
  countMedia,
  findTurnRow,
  historyEventsToMessages,
  mergeHistorySnapshot,
  prependOlderMessages,
  newId,
  type ChatMessage,
  type ModelFallback,
  type HistoryEvent,
  type LiveMemoryEvent,
  type LiveToolEvent,
  type ThinkingContent,
} from './history';

import type { FromSystem, TurnOrigin } from '../../../web/src/types/origin';

export type { ChatMessage, ThinkingContent } from './history';

/** An aborted or errored turn may never send the thinking final —
 *  stop the line's pulse together with the text cursor. Returns the
 *  same array when nothing had to change. */
function settleStreams(prev: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const next = prev.map((m) => {
    if (m.role !== 'agent' || !(m.streaming || m.thinking?.streaming)) return m;
    changed = true;
    return {
      ...m,
      streaming: false,
      ...(m.thinking?.streaming ? { thinking: { ...m.thinking, streaming: false } } : {}),
    };
  });
  return changed ? next : prev;
}

export interface ChatStream {
  messages: ChatMessage[];
  /** True from the moment the user sends until the server emits
   *  agent.phase='end'. */
  streaming: boolean;
  /** Older history exists beyond what is loaded. The list starts with
   *  the newest HISTORY_PAGE events, like the web client; scrolling to
   *  the top loads the next page. */
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => Promise<void>;
  /** Transient status line (abort outcome, etc.). Cleared by the
   *  next successful send or after a short timer in the consumer. */
  statusNotice: string | null;
  /** Send a user message via POST /chat/send. Optionally includes
   *  staged attachment refs (already uploaded to /attachments).
   *  Optimistically appends to local messages so the bubble shows
   *  up without waiting for the server. */
  send: (
    text: string,
    attachments?: AttachmentRef[],
    voice?: { inputModality?: 'voice'; autoPlayRequested?: boolean },
    /** Into the running turn instead of the queue (agent.yaml `steering:`
     *  is the default; the composer's toggle flips it per message). */
    steer?: boolean,
  ) => Promise<void>;
  /** Voice: callback invoked when an `assistant_audio` event arrives.
   *  Caller decides whether to auto-play (typically gated by their
   *  per-session toggle). Returns unsubscribe. */
  subscribeAudio: (handler: (url: string) => void) => () => void;
  /** Abort the in-flight turn for this session. POST /chat/abort;
   *  close-out still lands as chat:final + agent:end. Surfaces
   *  aborted:false / HTTP failures via statusNotice so Stop never
   *  silently no-ops. */
  abort: () => Promise<void>;
  /** Take a still-queued message back (DELETE /chat/queue/:turnId) so
   *  it can be edited and re-sent — the operator's 2026-08-26 ask. Resolves
   *  with the original text when the server still had it waiting;
   *  null (with a statusNotice) when it already started or failed.
   *  The bubble is removed from the list on success. */
  recall: (messageId: string) => Promise<{ text: string } | null>;
  /** Queue view: fires on every event that moves the session's work
   *  queue — turn_queued, turn_dequeued, turn_started, and the end of a
   *  turn (agent phase end). The header badge refetches /work on it.
   *  Stable across renders (ref-backed). */
  subscribeTurnEvents: (handler: (event: TurnQueueEvent) => void) => () => void;
  /** Model view: fires when the session's model was switched
   *  (`session_model`), from this client or anywhere else. Stable
   *  across renders (ref-backed). */
  subscribeModelEvents: (handler: () => void) => () => void;
  /** Fires with the text of an own message whose turn failed before it
   *  began (turn_error with notStarted — e.g. the session's model is
   *  gone from config.yaml). It was never stored; the composer offers it
   *  again. Stable across renders (ref-backed). */
  subscribeUnsent: (handler: (text: string, attachments: AttachmentRef[]) => void) => () => void;
  /** Remove any waiting entry from the queue by its ledger id
   *  (DELETE /chat/queue/:id, no body = the person may remove
   *  anything). A human turn hands its text back for the composer;
   *  its bubble is dropped locally. Never throws — the failure reason
   *  comes back as `note`. */
  dequeueWork: (
    id: string,
  ) => Promise<{ ok: true; kind?: string; text?: string } | { ok: false; note: string }>;
  /** Last connection error if the SSE link dropped. Null when healthy. */
  connectionError: string | null;
}

export type TurnQueueEvent = 'turn_queued' | 'turn_dequeued' | 'turn_started' | 'turn_end' | 'question';

/** History events per page — the same as the web client. A long
 *  session (tens of MB of history) loads in a fraction of a second. */
const HISTORY_PAGE = 100;

interface HistoryPage {
  events?: HistoryEvent[];
  hasMore?: boolean;
  oldestTs?: number;
}

export function useChatStream(agent: string | null, session: string = 'main'): ChatStream {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  // Where the loaded window starts, and whether there is more before it.
  const pageRef = useRef<{ oldestTs: number | null; inFlight: boolean; key: string }>({ oldestTs: null, inFlight: false, key: '' });
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  // Track the currently-streaming agent message id outside React state
  // so successive deltas can find it without re-render races.
  const streamingIdRef = useRef<string | null>(null);
  const agentRef = useRef<string | null>(agent);
  // Voice: subscribers waiting for assistant_audio events.
  const audioListenersRef = useRef<Set<(url: string) => void>>(new Set());
  // Queue view: subscribers refetching /work on queue-moving events.
  const turnListenersRef = useRef<Set<(event: TurnQueueEvent) => void>>(new Set());
  // Model view: subscribers refetching the session's model when it was
  // switched (from here, another client, or an agent).
  const modelListenersRef = useRef<Set<() => void>>(new Set());
  const emitTurnEvent = (event: TurnQueueEvent) => {
    turnListenersRef.current.forEach((fn) => fn(event));
  };
  // Buffer of turn_queued events that arrived before the matching
  // POST /chat/send response landed (HTTP and SSE channels can race).
  // Keyed by turnId; consumed by send() when it gets its turnId back.
  const pendingQueuedRef = useRef<Map<string, number>>(new Map());
  // A turn_error with notStarted can race the POST response the same
  // way: turnId → error text, applied once send() knows its turnId.
  const pendingNotStartedRef = useRef<Map<string, string>>(new Map());
  // turnId → own message, for handing a never-started one back.
  const sentTextsRef = useRef<Map<string, { text: string; attachments: AttachmentRef[] }>>(new Map());
  const unsentListenersRef = useRef<Set<(text: string, attachments: AttachmentRef[]) => void>>(new Set());
  // The session on screen; a send that comes back after a switch must
  // not touch the new one.
  const activeKeyRef = useRef('');
  activeKeyRef.current = `${agent ?? ''}::${session}`;
  // Own message whose turn failed before it began: the bubble gives way
  // to the error row (a bubble left `pending` anchors every later reply
  // above it — 2026-12-21 report), the text goes back to the composer.
  // A bubble no longer pending (stored after all) keeps its place and
  // gets the error right under it.
  const applyNotStarted = (turnId: string, message: string, sent: { text: string; attachments: AttachmentRef[] }) => {
    const row: ChatMessage = { id: newId('e'), role: 'error', ts: Date.now(), text: message, turnId };
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.role === 'user' && m.turnId === turnId);
      if (idx < 0) return [...prev, row];
      const target = prev[idx]!;
      const next = prev.slice();
      if (target.role === 'user' && target.pending) next.splice(idx, 1, row);
      else next.splice(idx + 1, 0, row);
      return next;
    });
    setConnectionError(null);
    setStreaming(false);
    sentTextsRef.current.delete(turnId);
    // The server sends notStarted only for a turn that failed before its
    // user_message was stored, so the message always goes back.
    if (sent.text || sent.attachments.length > 0) unsentListenersRef.current.forEach((fn) => fn(sent.text, sent.attachments));
  };
  // The engine's id for the turn in flight (from `turn_started`).
  // Agent bubbles and error blocks are stamped with it so a late
  // `assistant_media` pairs to THIS turn — not to whichever agent row
  // happens to be last (2026-08-28: an errored turn had no agent row,
  // so its pictures were hung under the previous answer).
  const currentTurnIdRef = useRef<string | null>(null);
  // Latest rendered list, for callbacks (recall) that need to read a
  // row synchronously without going through a setState updater.
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  // Sleep-recovery: timestamp of the last SSE event (heartbeat or data)
  // for this subscription. Drives the staleness check below — when the
  // tab regains visibility/focus after iOS Safari has frozen the TCP
  // socket, we compare against this and force a reconnect if the gap
  // exceeds two heartbeat intervals.
  const lastEventAtRef = useRef<number>(0);
  // Bumping this state-counter re-runs the main subscribe effect, which
  // tears down the old EventSource and opens a fresh one. Used by the
  // visibility / focus / online listeners below.
  const [reopenTick, setReopenTick] = useState(0);

  useEffect(() => {
    agentRef.current = agent;
    if (!agent) return;

    let cancelled = false;
    setMessages([]);
    setStreaming(false);
    setConnectionError(null);
    streamingIdRef.current = null;
    currentTurnIdRef.current = null;
    // Buffered ahead-counts belong to the previous session —
    // a stale entry must not be applied to a bubble on the new one.
    pendingQueuedRef.current.clear();
    pendingNotStartedRef.current.clear();
    sentTextsRef.current.clear();

    // 1. Hydrate from /chat/history (most-recent N events). The
    //    turnId-aware conversion lives in history.ts (unit-tested).
    //
    //    MERGED, never assigned: a snapshot that lands after the stream
    //    already delivered something newer would otherwise replace the
    //    list and take that with it — one of the two ways an answer
    //    disappeared after a connection blip (2026-09-09 report).
    //    Only the newest page — also after a reconnect, which used to
    //    fetch the whole session again (85 MB for a long one).
    const pageKey = `${agent}\u0000${session}`;
    pageRef.current = { oldestTs: null, inFlight: false, key: pageKey };
    setHasOlder(false);
    setLoadingOlder(false);
    const syncHistory = () =>
      fetch(`/chat/history?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}&limit=${HISTORY_PAGE}`)
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as HistoryPage;
          if (cancelled) return;
          const restored = historyEventsToMessages(body.events ?? []);
          setMessages((prev) => mergeHistorySnapshot(restored, prev));
          // The first page sets where older history starts; a later
          // snapshot after a reconnect leaves pages already scrolled in.
          if (pageRef.current.key === pageKey && pageRef.current.oldestTs === null) {
            pageRef.current.oldestTs = typeof body.oldestTs === 'number' ? body.oldestTs : null;
            setHasOlder(Boolean(body.hasMore) && typeof body.oldestTs === 'number');
          }
        })
        .catch((err) => {
          if (cancelled) return;
          console.warn('[somora-mobile] history load failed:', err);
        });
    void syncHistory();

    // 2. Subscribe to SSE for live events.
    const url = `/chat/stream?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}`;
    const es = new EventSource(url);
    lastEventAtRef.current = Date.now();
    const bump = () => { lastEventAtRef.current = Date.now(); };

    let openedOnce = false;
    const onOpen = () => {
      if (cancelled) return;
      bump();
      setConnectionError(null);
      // The browser reconnects an EventSource on its own, and the turn
      // kept running on the server meanwhile. Ask what was missed rather
      // than waiting for the staleness watchdog further down.
      // A model switch between the first read and this connection (or
      // while it was down) sent its event to nobody: read it again.
      modelListenersRef.current.forEach((fn) => fn());
      if (!openedOnce) {
        openedOnce = true;
        return;
      }
      void syncHistory();
      // A question asked or answered while the connection was down sent
      // its event to nobody: the card reads the open question again.
      emitTurnEvent('question');
    };
    const onError = () => {
      if (cancelled) return;
      setConnectionError('Connection is shaky — trying to reconnect…');
    };
    // Server emits `heartbeat` every 20s; its only job is keeping TCP
    // alive and feeding the staleness watchdog. No UI payload.
    const onHeartbeat = () => { bump(); };

    const onChat = (e: MessageEvent) => {
      bump();
      let d: { state?: string; text?: string } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.text !== 'string') return;
      const text = d.text;

      // First delta appends a fresh bubble at the current bottom.
      // Subsequent deltas + final update the SAME bubble in place
      // so optimistic user-bubbles inserted while the previous turn
      // was running stay below the agent's text instead of being
      // jumped over on every render. See ChatProvider.tsx for the
      // matching desktop logic.
      if (d.state === 'delta') {
        let id = streamingIdRef.current;
        const isFirstDelta = !id;
        if (!id) {
          id = newId('a');
          streamingIdRef.current = id;
        }
        const trackedId = id;
        setMessages((prev) => {
          if (isFirstDelta) {
            // Anchor the fresh agent bubble BEFORE any still-pending
            // user-bubble — queued messages stay below the agent's
            // reply for the current turn instead of being jumped
            // over by the first delta. See ChatProvider.tsx for the
            // matching desktop logic.
            const insertIdx = prev.findIndex((m) => m.role === 'user' && m.pending);
            const newBubble: ChatMessage = {
              id: trackedId,
              role: 'agent',
              ts: Date.now(),
              text,
              streaming: true,
              ...(currentTurnIdRef.current ? { turnId: currentTurnIdRef.current } : {}),
            };
            if (insertIdx < 0) return [...prev, newBubble];
            const next = prev.slice();
            next.splice(insertIdx, 0, newBubble);
            return next;
          }
          const idx = prev.findIndex((m) => m.id === trackedId);
          if (idx < 0) {
            return [
              ...prev,
              {
                id: trackedId,
                role: 'agent',
                ts: Date.now(),
                text,
                streaming: true,
                ...(currentTurnIdRef.current ? { turnId: currentTurnIdRef.current } : {}),
              },
            ];
          }
          const next = prev.slice();
          const existing = next[idx];
          if (!existing || existing.role !== 'agent') return prev;
          next[idx] = { ...existing, text, streaming: true };
          return next;
        });
      } else if (d.state === 'final') {
        const id = streamingIdRef.current ?? newId('a');
        streamingIdRef.current = null;
        setMessages((prev) => {
          const idx = prev.findIndex((m) => m.id === id);
          if (idx < 0) {
            return [
              ...prev,
              {
                id,
                role: 'agent',
                ts: Date.now(),
                text,
                ...(currentTurnIdRef.current ? { turnId: currentTurnIdRef.current } : {}),
              },
            ];
          }
          const next = prev.slice();
          const existing = next[idx];
          if (!existing || existing.role !== 'agent') return prev;
          next[idx] = { ...existing, text, streaming: false };
          return next;
        });
      }
    };

    // Model reasoning for the in-flight turn. Same cumulative-text
    // convention and the SAME bubble as `chat`: the first thinking
    // delta usually arrives before the first chat delta, so it is what
    // creates the turn's agent bubble (empty text, thinking line on
    // top), anchored before any still-pending user bubble exactly like
    // the first chat delta would be. Later chat deltas find the id in
    // streamingIdRef and fill the text in place; their `{ ...existing,
    // text }` spread keeps the thinking field. Ref bookkeeping stays
    // outside the updater (updaters run at flush time — see the
    // turn_queued note below).
    const onThinking = (e: MessageEvent) => {
      bump();
      let d: { state?: string; text?: string; truncated?: boolean } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.text !== 'string') return;
      if (d.state !== 'delta' && d.state !== 'final') return;
      const thinking: ThinkingContent =
        d.state === 'final'
          ? { text: d.text, streaming: false, ...(d.truncated ? { truncated: true } : {}) }
          : { text: d.text, streaming: true };
      let id = streamingIdRef.current;
      const isFirst = !id;
      if (!id) {
        id = newId('a');
        streamingIdRef.current = id;
      }
      const trackedId = id;
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === trackedId);
        if (idx < 0) {
          const newBubble: ChatMessage = {
            id: trackedId,
            role: 'agent',
            ts: Date.now(),
            text: '',
            streaming: true,
            thinking,
            ...(currentTurnIdRef.current ? { turnId: currentTurnIdRef.current } : {}),
          };
          const insertIdx = isFirst
            ? prev.findIndex((m) => m.role === 'user' && m.pending)
            : -1;
          if (insertIdx < 0) return [...prev, newBubble];
          const next = prev.slice();
          next.splice(insertIdx, 0, newBubble);
          return next;
        }
        const existing = prev[idx];
        if (!existing || existing.role !== 'agent') return prev;
        const next = prev.slice();
        next[idx] = { ...existing, thinking };
        return next;
      });
    };

    const onAgent = (e: MessageEvent) => {
      bump();
      let d: { phase?: string; fallback?: ModelFallback } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d) return;
      if (d.phase === 'start') {
        setStreaming(true);
      } else if (d.phase === 'end') {
        emitTurnEvent('turn_end');
        setStreaming(false);
        streamingIdRef.current = null;
        // Sweep leftover streaming flags (text cursor AND thinking
        // pulse) — an aborted turn sends neither final.
        const fb = d.fallback;
        setMessages((prev) => {
          const settled = closeLiveActivities(settleStreams(prev), Date.now());
          if (!fb) return settled;
          // phase:'end' carries the fallback of the turn that just
          // finished — stamp the last agent row so the ⇄ marker shows
          // without a reload (history replay folds model_fallback the
          // same way).
          for (let i = settled.length - 1; i >= 0; i -= 1) {
            const m = settled[i];
            if (m && m.role === 'agent') {
              if (m.fallback) return settled;
              const next = settled.slice();
              next[i] = { ...m, fallback: fb };
              return next;
            }
          }
          return settled;
        });
      }
    };

    const onStatus = (e: MessageEvent) => {
      bump();
      let d: { msg?: string } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || !d.msg) return;
      if (d.msg.startsWith('error') || d.msg.startsWith('turn failed')) {
        setConnectionError(d.msg);
        setStreaming(false);
        streamingIdRef.current = null;
        setMessages((prev) => closeLiveActivities(settleStreams(prev), Date.now()));
      }
    };

    const onAssistantAudio = (e: MessageEvent) => {
      bump();
      let d: { turnId?: string; url?: string; mime?: string; durationMs?: number } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.url !== 'string' || typeof d.mime !== 'string') return;
      const audio = {
        url: d.url,
        mime: d.mime,
        ...(typeof d.durationMs === 'number' ? { durationMs: d.durationMs } : {}),
      };
      setMessages((prev) => {
        // Attach to the most recent agent message (single-session,
        // single-turn-at-a-time on mobile, so last agent message is
        // the right target).
        for (let i = prev.length - 1; i >= 0; i -= 1) {
          const m = prev[i];
          if (m && m.role === 'agent') {
            const next = prev.slice();
            next[i] = { ...m, audio };
            return next;
          }
        }
        return prev;
      });
      audioListenersRef.current.forEach((fn) => fn(audio.url));
    };

    const onAssistantMedia = (e: MessageEvent) => {
      bump();
      let d: { turnId?: string; media?: unknown[] } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || !Array.isArray(d.media) || d.media.length === 0) return;
      const note = countMedia(d.media);
      const turnId = typeof d.turnId === 'string' ? d.turnId : undefined;
      setMessages((prev) => {
        // Pair by turnId only. A row of another turn is never the
        // right home — that is how pictures ended up "a few lines up"
        // when the producing turn errored (2026-08-28 report).
        const idx = findTurnRow(prev, turnId);
        if (idx >= 0) {
          const next = prev.slice();
          next[idx] = { ...prev[idx]!, mediaNote: note };
          return next;
        }
        const row: ChatMessage = {
          id: newId('m'),
          role: 'agent',
          ts: Date.now(),
          text: '',
          ...(turnId ? { turnId } : {}),
          mediaNote: note,
        };
        const insertIdx = prev.findIndex((m) => m.role === 'user' && m.pending);
        if (insertIdx < 0) return [...prev, row];
        const next = prev.slice();
        next.splice(insertIdx, 0, row);
        return next;
      });
    };

    const onTurnStarted = (e: MessageEvent) => {
      bump();
      let d: { turnId?: string } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.turnId !== 'string') return;
      emitTurnEvent('turn_started');
      const turnId = d.turnId;
      currentTurnIdRef.current = turnId;
      // A bubble that started streaming before this arrived (engines
      // that emit text before turn_start) gets stamped retroactively.
      const streamId = streamingIdRef.current;
      if (!streamId) return;
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.id === streamId);
        const target = idx >= 0 ? prev[idx] : undefined;
        if (!target || target.turnId === turnId) return prev;
        const next = prev.slice();
        next[idx] = { ...target, turnId };
        return next;
      });
    };

    const onTurnError = (e: MessageEvent) => {
      bump();
      let d: { turnId?: string; message?: string; engine?: string } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.message !== 'string') return;
      if ((d as { notStarted?: boolean }).notStarted && typeof d.turnId === 'string') {
        const sent = sentTextsRef.current.get(d.turnId);
        if (sent === undefined) pendingNotStartedRef.current.set(d.turnId, d.message);
        else applyNotStarted(d.turnId, d.message, sent);
        return;
      }
      const turnId = typeof d.turnId === 'string' ? d.turnId : currentTurnIdRef.current ?? undefined;
      const row: ChatMessage = {
        id: newId('e'),
        role: 'error',
        ts: Date.now(),
        text: d.message,
        ...(turnId ? { turnId } : {}),
      };
      // Same anchor rule as the first delta: the block belongs to the
      // turn in flight, above any message queued behind it. Streaming
      // state is left to agent:end, which still follows.
      setMessages((prev) => {
        const insertIdx = prev.findIndex((m) => m.role === 'user' && m.pending);
        if (insertIdx < 0) return [...prev, row];
        const next = prev.slice();
        next.splice(insertIdx, 0, row);
        return next;
      });
    };

    // A compaction (before the turn, mid-turn, after an overflow, or
    // the engine's own) arrives as engine_meta. It goes above the reply
    // it precedes: before the streaming bubble when one exists, else
    // before any still-pending user bubble — same rule as the first
    // delta. The other engine_meta rows are not shown on the phone.
    const onEngineMeta = (e: MessageEvent) => {
      bump();
      let d: { itemType?: string; summary?: string; payload?: unknown } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || d.itemType !== 'context_compacted') return;
      const row: ChatMessage = {
        id: newId('n'),
        role: 'note',
        ts: Date.now(),
        text: typeof d.summary === 'string' && d.summary ? d.summary : compactionNoteText(d.payload),
      };
      const streamId = streamingIdRef.current;
      setMessages((prev) => {
        let insertIdx = streamId ? prev.findIndex((m) => m.id === streamId) : -1;
        if (insertIdx < 0) insertIdx = prev.findIndex((m) => m.role === 'user' && m.pending);
        if (insertIdx < 0) return [...prev, row];
        const next = prev.slice();
        next.splice(insertIdx, 0, row);
        return next;
      });
    };

    const onTurnDequeued = (e: MessageEvent) => {
      bump();
      let d: { turnId?: string } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.turnId !== 'string') return;
      emitTurnEvent('turn_dequeued');
      const turnId = d.turnId;
      pendingQueuedRef.current.delete(turnId);
      // Another client (or this one, already handled in recall()) took
      // the message back — it never became a turn, so the bubble goes.
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.role === 'user' && m.turnId === turnId);
        if (idx < 0) return prev;
        const next = prev.slice();
        next.splice(idx, 1);
        return next;
      });
    };

    const onUserMessage = (e: MessageEvent) => {
      bump();
      let d:
        | {
            text?: string;
            ts?: number;
            turnId?: string;
            from_agent?: string;
            from_session?: string;
            from_system?: FromSystem;
            origin?: TurnOrigin;
            steer?: true;
            steer_id?: string;
          }
        | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.text !== 'string') return;
      const dd = d;
      if (dd.steer) {
        // The running turn's model read a steered message: the bubble
        // goes from "steering…" to "steered" (or appears, when another
        // client sent it).
        setMessages((prev) => {
          let idx = dd.steer_id ? prev.findIndex((m) => m.role === 'user' && m.steerId === dd.steer_id) : -1;
          if (idx < 0) idx = prev.findIndex((m) => m.role === 'user' && m.pending && m.steer && m.text === dd.text);
          if (idx >= 0) {
            const { pending: _p, queued: _q, ...rest } = prev[idx]!;
            const next = prev.slice();
            next[idx] = { ...rest, steer: true, ts: dd.ts ?? rest.ts } as ChatMessage;
            return next;
          }
          return [
            ...prev,
            {
              id: newId('u'),
              role: 'user',
              text: dd.text!,
              ts: dd.ts ?? Date.now(),
              steer: true,
              ...(dd.steer_id ? { steerId: dd.steer_id } : {}),
              ...(dd.turnId ? { turnId: dd.turnId } : {}),
              ...(dd.from_agent ? { fromAgent: dd.from_agent } : {}),
              ...(dd.origin ? { origin: dd.origin } : {}),
            },
          ];
        });
        return;
      }
      // Dedupe + append in a SINGLE setMessages updater so the
      // decision is atomic. Three cases:
      //   1. Self-typed echo with matching pending bubble in OUR
      //      list → clear pending/queued, drop the echo.
      //   2. Self-typed echo with NO matching bubble (this client
      //      didn't send it — it's coming from a sibling client on
      //      the same session, e.g. mobile watching while desktop
      //      sends) → append as a new user-message.
      //   3. A2A (fromAgent) / sentinel inbound → append.
      // The turn is starting — a buffered turn_queued ahead-count for
      // this turnId is moot now. Pruning here also drops buffered
      // entries for OTHER clients' queued turns, which nothing else
      // would ever drain.
      if (dd.turnId) pendingQueuedRef.current.delete(dd.turnId);
      setMessages((prev) => {
        if (!dd.from_agent && !dd.from_system) {
          // Exactly ONE bubble is cleared per echo — each event
          // represents one send. An earlier version mapped over the
          // whole list and cleared every match at once, so sending
          // the same text twice in quick succession stripped BOTH
          // bubbles' queued indicator + pending anchor on the first
          // echo. turnId is scanned first so the text fallback can't
          // steal a match that belongs to a different bubble.
          let matchIdx = dd.turnId
            ? prev.findIndex((m) => m.role === 'user' && m.turnId === dd.turnId)
            : -1;
          if (matchIdx < 0) {
            matchIdx = prev.findIndex(
              (m) => m.role === 'user' && m.pending && m.text === dd.text,
            );
          }
          const matched = matchIdx >= 0 ? prev[matchIdx] : undefined;
          if (matched) {
            const { queued: _q, pending: _p, ...rest } = matched;
            const next = prev.slice();
            next[matchIdx] = rest as ChatMessage;
            return next;
          }
          // No optimistic bubble owns this message — it came from
          // another client on the same session. Fall through to
          // append so the user sees it live, not just after reload.
        }
        return [
          ...prev,
          {
            id: newId('um'),
            role: 'user',
            ts: dd.ts ?? Date.now(),
            text: dd.text!,
            ...(dd.turnId ? { turnId: dd.turnId } : {}),
            ...(dd.from_agent ? { fromAgent: dd.from_agent } : {}),
            ...(dd.from_system ? { fromSystem: dd.from_system } : {}),
            ...(dd.origin ? { origin: dd.origin } : {}),
          },
        ];
      });
    };

    const onTurnQueued = (e: MessageEvent) => {
      bump();
      let d: { turnId?: string; ahead?: number } | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.turnId !== 'string' || typeof d.ahead !== 'number') return;
      emitTurnEvent('turn_queued');
      const turnId = d.turnId;
      const ahead = d.ahead;
      // Find the optimistic bubble carrying this turnId and tag it.
      // If no bubble has it yet (HTTP /chat/send response in flight),
      // buffer the ahead-count so send() can apply it once the id
      // lands. The tag-or-buffer decision lives INSIDE the updater —
      // an earlier version set a flag in the updater and read it right
      // after setMessages returned, but updaters run at flush time, so
      // the flag was always stale-false and EVERY event landed in the
      // buffer, growing it unboundedly. The ref mutation in here is
      // idempotent, so StrictMode's double-invoked updater is harmless.
      setMessages((prev) => {
        const idx = prev.findIndex((m) => m.role === 'user' && m.turnId === turnId);
        const target = idx >= 0 ? prev[idx] : undefined;
        if (!target) {
          pendingQueuedRef.current.set(turnId, ahead);
          return prev;
        }
        const next = prev.slice();
        next[idx] = { ...target, queued: { ahead } };
        return next;
      });
    };

    es.addEventListener('open', onOpen);
    es.addEventListener('error', onError);
    es.addEventListener('heartbeat', onHeartbeat);
    es.addEventListener('chat', onChat);
    es.addEventListener('thinking', onThinking);
    es.addEventListener('agent', onAgent);
    es.addEventListener('status', onStatus);
    es.addEventListener('assistant_audio', onAssistantAudio);
    es.addEventListener('assistant_media', onAssistantMedia);
    es.addEventListener('user_message', onUserMessage);
    es.addEventListener('turn_queued', onTurnQueued);
    es.addEventListener('turn_started', onTurnStarted);
    es.addEventListener('turn_error', onTurnError);
    es.addEventListener('turn_dequeued', onTurnDequeued);
    es.addEventListener('engine_meta', onEngineMeta);
    const onTool = (e: MessageEvent) => {
      bump();
      let d: LiveToolEvent | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d || typeof d.tool !== 'string' || !d.phase) return;
      const ev = d;
      setMessages((prev) => applyLiveTool(prev, ev, Date.now(), currentTurnIdRef.current));
    };
    es.addEventListener('tool', onTool);
    // The notes recalled for this turn: a row above its reply.
    const onMemory = (e: MessageEvent) => {
      bump();
      let d: LiveMemoryEvent | null = null;
      try { d = JSON.parse(e.data); } catch { return; }
      if (!d) return;
      const ev = d;
      setMessages((prev) => applyLiveMemory(prev, ev, Date.now(), currentTurnIdRef.current));
    };
    es.addEventListener('memory', onMemory);
    const onSessionModel = () => {
      bump();
      modelListenersRef.current.forEach((fn) => fn());
    };
    es.addEventListener('session_model', onSessionModel);
    // A question was asked or settled: the question card re-reads it (a
    // non-waiting one comes and goes between turns).
    const onQuestion = () => {
      bump();
      emitTurnEvent('question');
    };
    es.addEventListener('question_asked', onQuestion);
    es.addEventListener('question_answered', onQuestion);

    return () => {
      cancelled = true;
      es.removeEventListener('open', onOpen);
      es.removeEventListener('error', onError);
      es.removeEventListener('heartbeat', onHeartbeat);
      es.removeEventListener('chat', onChat);
      es.removeEventListener('thinking', onThinking);
      es.removeEventListener('agent', onAgent);
      es.removeEventListener('status', onStatus);
      es.removeEventListener('assistant_audio', onAssistantAudio);
      es.removeEventListener('assistant_media', onAssistantMedia);
      es.removeEventListener('user_message', onUserMessage);
      es.removeEventListener('turn_queued', onTurnQueued);
      es.removeEventListener('turn_started', onTurnStarted);
      es.removeEventListener('turn_error', onTurnError);
      es.removeEventListener('turn_dequeued', onTurnDequeued);
      es.removeEventListener('engine_meta', onEngineMeta);
      es.removeEventListener('tool', onTool);
      es.removeEventListener('memory', onMemory);
      es.removeEventListener('question_asked', onQuestion);
      es.removeEventListener('question_answered', onQuestion);
      es.close();
    };
  }, [agent, session, reopenTick]);

  // Sleep-recovery: iOS Safari aggressively freezes TCP sockets when
  // the PWA goes to the background — EventSource appears alive but no
  // bytes flow, no error fires. On returning to the foreground, check
  // when we last saw any event; if it's been longer than two heartbeat
  // intervals, bump reopenTick to force the main effect to recreate
  // the EventSource (which also re-hydrates from /chat/history so
  // anything broadcast while we slept is recovered).
  useEffect(() => {
    if (!agent) return;
    const STALE_MS = 45_000; // server heartbeat is 20s; allow 2 misses
    const checkStale = () => {
      const last = lastEventAtRef.current;
      if (last === 0) return;
      if (Date.now() - last <= STALE_MS) return;
      setReopenTick((n) => n + 1);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') checkStale();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', checkStale);
    window.addEventListener('online', checkStale);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', checkStale);
      window.removeEventListener('online', checkStale);
    };
  }, [agent]);

  // Auto-dismiss abort/status notices so they don't stick forever.
  useEffect(() => {
    if (!statusNotice) return;
    const t = setTimeout(() => setStatusNotice(null), 4000);
    return () => clearTimeout(t);
  }, [statusNotice]);

  const send: ChatStream['send'] = async (text, attachments, voice, steer) => {
    if (!agent) return;
    const sentKey = `${agent}::${session}`;
    setStatusNotice(null);
    // Optimistically add the user's message so the bubble appears
    // instantly — the server doesn't broadcast user_message back to
    // SSE subscribers, so without this the message would only show
    // up on the next history-reload. Attachment-thumbs in the user's
    // own bubble are a Phase-3 polish; v1 just shows the text.
    const localId = newId('u');
    const userMsg: ChatMessage = {
      id: localId,
      role: 'user',
      ts: Date.now(),
      text: text || (attachments && attachments.length > 0
        ? `📎 ${attachments.map((a) => a.name).join(', ')}`
        : ''),
      pending: true,
      ...(steer ? { steer: true } : {}),
    };
    setMessages((prev) => [...prev, userMsg]);
    setStreaming(true);
    try {
      const res = await fetch('/chat/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agent,
          session,
          text,
          ...(attachments && attachments.length > 0
            ? { attachments: attachments.map((a) => ({ hash: a.hash, name: a.name, mime: a.mime })) }
            : {}),
          ...(voice?.inputModality === 'voice' ? { input_modality: 'voice' as const } : {}),
          ...(voice?.autoPlayRequested ? { auto_play_requested: true } : {}),
          ...(steer ? { steer: true } : {}),
        }),
      });
      if (!res.ok) throw new Error(`chat/send ${res.status}`);
      const body = (await res.json().catch(() => ({}))) as { turnId?: string; steered?: boolean; steerId?: string };
      if (steer && body.steered && body.steerId) {
        // Went into the running turn. The bubble stays `pending`
        // ("steering…") until the user_message with this steer_id says
        // the model read it.
        const steerId = body.steerId;
        setMessages((prev) => prev.map((m) => (m.id === localId && m.role === 'user' ? { ...m, steer: true, steerId } : m)));
        return;
      }
      if (steer) {
        // Nothing steerable was running: it queued as a normal turn.
        setMessages((prev) => prev.map((m) => (m.id === localId && m.role === 'user' ? { ...m, steer: false } : m)));
      }
      const turnId = typeof body.turnId === 'string' ? body.turnId : '';
      if (turnId) {
        // If turn_queued already arrived before we got the HTTP
        // response back, drain its buffered ahead-count and apply
        // it in the same setMessages pass that adds the turnId.
        const bufferedAhead = pendingQueuedRef.current.get(turnId);
        if (bufferedAhead !== undefined) pendingQueuedRef.current.delete(turnId);
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== localId) return m;
            if (m.role !== 'user') return m;
            return {
              ...m,
              turnId,
              ...(bufferedAhead !== undefined ? { queued: { ahead: bufferedAhead } } : {}),
            };
          }),
        );
        // Switched to another session meanwhile: its refs were reset and
        // this message's fate belongs to the session it was sent in.
        if (activeKeyRef.current === sentKey) {
          const sent = { text, attachments: attachments ?? [] };
          sentTextsRef.current.set(turnId, sent);
          if (sentTextsRef.current.size > 50) sentTextsRef.current.delete(sentTextsRef.current.keys().next().value!);
          const failedEarly = pendingNotStartedRef.current.get(turnId);
          if (failedEarly !== undefined) {
            pendingNotStartedRef.current.delete(turnId);
            applyNotStarted(turnId, failedEarly, sent);
          }
        }
      }
    } catch (err) {
      console.warn('[somora-mobile] /chat/send failed:', err);
      setStreaming(false);
      // Drop the optimistic bubble — it never reached the server. Leaving
      // it `pending` forever would anchor future assistant replies above
      // it and make the message look sent. Rethrow so MessageInput's
      // catch restores the draft for a retry (HTTP errors previously
      // never threw, which left that restore path dead).
      setMessages((prev) => prev.filter((m) => m.id !== localId));
      throw err;
    }
  };

  const abort: ChatStream['abort'] = async () => {
    if (!agent) return;
    try {
      const res = await fetch(`/chat/abort?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}`, {
        method: 'POST',
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        setStatusNotice(`Stop failed: ${res.status}${body ? ` ${body.slice(0, 120)}` : ''}`);
        return;
      }
      const body = (await res.json()) as { aborted?: boolean };
      // Idempotent when nothing is running — still tell the user so
      // Stop doesn't feel broken during pre-lock / already-finished.
      if (!body.aborted) {
        setStatusNotice('Nothing to stop — no active turn');
      } else {
        setStatusNotice(null);
      }
    } catch (err) {
      console.warn('[somora-mobile] /chat/abort failed:', err);
      setStatusNotice(
        `Stop failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const subscribeAudio: ChatStream['subscribeAudio'] = (handler) => {
    audioListenersRef.current.add(handler);
    return () => {
      audioListenersRef.current.delete(handler);
    };
  };

  // Take a queued message back before it starts. Only a bubble that
  // already has its server turnId can be recalled — the id is what the
  // server keys the waiting payload by. A 409 means the lock went to it
  // in the meantime: the bubble becomes an ordinary sent message and
  // Stop is the tool from here on.
  const recall: ChatStream['recall'] = async (messageId) => {
    if (!agent) return null;
    // Read the id off the latest rendered list — a setMessages updater
    // runs at flush time, so a flag set inside one would still be stale
    // here (see the turn_queued buffer note above).
    const turnId = messagesRef.current.find((x) => x.id === messageId)?.turnId;
    if (!turnId) {
      setStatusNotice('Message has no turn id yet — try again in a second');
      return null;
    }
    const tid = turnId;
    try {
      const res = await fetch(`/chat/queue/${encodeURIComponent(tid)}`, { method: 'DELETE' });
      if (res.status === 409) {
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== messageId) return m;
            const { queued: _q, pending: _p, ...rest } = m;
            return rest as ChatMessage;
          }),
        );
        setStatusNotice('That message just started — use Stop to interrupt it');
        return null;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        setStatusNotice(`Edit failed: ${res.status}${body ? ` ${body.slice(0, 120)}` : ''}`);
        return null;
      }
      const body = (await res.json()) as { ok?: boolean; text?: string };
      if (!body.ok || typeof body.text !== 'string') {
        setStatusNotice('Edit failed: unexpected server reply');
        return null;
      }
      pendingQueuedRef.current.delete(tid);
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      setStatusNotice(null);
      return { text: body.text };
    } catch (err) {
      console.warn('[somora-mobile] /chat/queue delete failed:', err);
      setStatusNotice(`Edit failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  // Ref-backed and created once, so the queue hook's effect does not
  // re-subscribe on every render of MobileApp.
  const subscribeTurnEvents = useCallback<ChatStream['subscribeTurnEvents']>((handler) => {
    turnListenersRef.current.add(handler);
    return () => {
      turnListenersRef.current.delete(handler);
    };
  }, []);

  const subscribeUnsent = useCallback<ChatStream['subscribeUnsent']>((handler) => {
    unsentListenersRef.current.add(handler);
    return () => {
      unsentListenersRef.current.delete(handler);
    };
  }, []);

  const subscribeModelEvents = useCallback<ChatStream['subscribeModelEvents']>((handler) => {
    modelListenersRef.current.add(handler);
    return () => {
      modelListenersRef.current.delete(handler);
    };
  }, []);

  // × in the queue sheet. Same route as recall(), but by ledger id and
  // for any kind — a message from another client, an agent_ask, a
  // spawn, a sentinel fire. The bubble carrying that turnId (if this
  // phone drew one) goes; turn_dequeued from the server covers the
  // other clients.
  const dequeueWork: ChatStream['dequeueWork'] = async (id) => {
    try {
      const res = await fetch(`/chat/queue/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res.status === 409) return { ok: false, note: 'That entry already started — use Stop to interrupt it' };
      if (res.status === 404) return { ok: false, note: 'Nothing waits under that id any more' };
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return { ok: false, note: `Remove failed: ${res.status}${body ? ` ${body.slice(0, 120)}` : ''}` };
      }
      const body = (await res.json()) as { ok?: boolean; kind?: string; text?: string };
      if (!body.ok) return { ok: false, note: 'Remove failed: unexpected server reply' };
      pendingQueuedRef.current.delete(id);
      setMessages((prev) => prev.filter((m) => !(m.role === 'user' && m.turnId === id)));
      return {
        ok: true,
        ...(body.kind ? { kind: body.kind } : {}),
        ...(typeof body.text === 'string' ? { text: body.text } : {}),
      };
    } catch (err) {
      console.warn('[somora-mobile] /chat/queue delete failed:', err);
      return { ok: false, note: `Remove failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  };

  const loadOlder = async (): Promise<void> => {
    const page = pageRef.current;
    if (!agent || page.inFlight || page.oldestTs === null) return;
    const key = page.key;
    page.inFlight = true;
    setLoadingOlder(true);
    try {
      const res = await fetch(
        `/chat/history?agent=${encodeURIComponent(agent)}&session=${encodeURIComponent(session)}&limit=${HISTORY_PAGE}&before=${page.oldestTs}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as HistoryPage;
      if (pageRef.current.key !== key) return; // switched session meanwhile
      const older = historyEventsToMessages(body.events ?? []);
      setMessages((prev) => prependOlderMessages(older, prev));
      pageRef.current.oldestTs = typeof body.oldestTs === 'number' ? body.oldestTs : null;
      setHasOlder(Boolean(body.hasMore) && typeof body.oldestTs === 'number');
    } catch (err) {
      console.warn('[somora-mobile] loading older history failed:', err);
    } finally {
      if (pageRef.current.key === key) pageRef.current.inFlight = false;
      setLoadingOlder(false);
    }
  };

  return {
    messages,
    streaming,
    hasOlder,
    loadingOlder,
    loadOlder,
    send,
    subscribeAudio,
    abort,
    recall,
    subscribeTurnEvents,
    subscribeModelEvents,
    subscribeUnsent,
    dequeueWork,
    connectionError,
    statusNotice,
  };
}
