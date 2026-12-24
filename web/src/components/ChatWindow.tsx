import { useBrowsers } from './BrowserProvider';
import { BrowserHandoffNotice } from './BrowserHandoffNotice';
// Live ChatWindow: SSE-streaming, history hydration, markdown,
// tool-blocks, live token counts, pinned-to-bottom scroll, send +
// abort. Slash-command popup, drag&drop attachments and the
// memory-inject banner come in subsequent steps.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Brain,
  MoreHorizontal,
  Paperclip,
  Send,
  Square,
  Zap,
  Hourglass,
  Volume2,
  VolumeX,
  Wrench,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api, type AgentInfo, type AttachmentRef } from '../lib/api';
import type { ModelFallback } from '../types/chat';
import { offerDraft, takeDraft } from '../lib/chat-handover';
import { gradientFor, inkVars, resolveAgentColor } from '../lib/colors';
import { hasTechnicalId, sessionSlug } from '../lib/session-label';
import { useSessionInfo } from '../hooks/useSessionInfo';
import { useAgents } from '../hooks/useAgents';
import { useChatZoom } from '../hooks/useChatZoom';
import { useChatContext, useChatSessionFromContext } from './ChatProvider';
import { useActivity } from './ActivityProvider';
import { MessageItem } from './MessageItem';
import { SlashCommandPopup, type SlashCommand } from './SlashCommandPopup';
import { formatSamplingParams } from '../lib/sampling';
import { AttachmentTray, type PendingAttachment } from './AttachmentTray';
import { ScreenshotCapture } from './ScreenshotCapture';
import { MicCapture } from './MicCapture';
import { ChatMenuPopover } from './ChatMenuPopover';
import { ProjectChip } from './ProjectChip';
import { WorkBadge, WorkQueuePopover } from './WorkQueuePopover';
import { BuilderPanel } from './BuilderPanel';
import { QuestionCard } from './QuestionCard';
import { askedQuestionFrom, isAskUserTool } from '../lib/asked-question';
import { askingMessage, watchCard, type CardAway } from '../lib/open-question';
import { useSessionQuestion } from '../hooks/useSessionQuestion';
import { useSessionWork } from '../hooks/useSessionWork';
import type { WorkItemDto } from '../lib/api';

interface Props {
  onOpenBrowser?: (id: string, title: string) => void;
  agent: AgentInfo;
  sessionId: string;
  /** Window-manager focus state. When this flips to true (e.g. user
   *  clicked the window), the chat auto-focuses the input textarea
   *  so they can type immediately without an extra click. */
  windowFocused?: boolean;
  /** Provided by the window manager so slash-commands `/session` and
   *  `/new` can mutate this window's sessionId in place. `false` (or a
   *  promise of it): the window stayed, that session is open in a Mac
   *  window of its own. */
  onSwitchSession?: (sessionId: string) => void | boolean | Promise<boolean>;
  /** Counts as read only with the keyboard in it, not already on opening
   *  (a window of its own can open behind others). */
  seenWhenFocused?: boolean;
  /** Message ids currently pinned (have an open pin-note window).
   *  Drives the bubble pin-icon's active state. */
  pinnedMsgIds?: Set<string>;
  /** Open a new pin-note for one message snapshot. */
  onPin?: (note: import('../types/window').PinNote) => void;
  /** Close the pin-note window for a given message id. */
  onUnpin?: (msgId: string) => void;
  /** Open (or focus) another agent's session — the queue popover's
   *  "From here" rows use it to jump to a sub-agent or an asked agent,
   *  the same way the sessions list opens a chat. */
  onOpenSession?: (agent: string, session: string) => void;
}

function formatTokens(n: number | undefined | null): string {
  if (n === undefined || n === null) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

export function ChatWindow({
  agent,
  sessionId,
  windowFocused,
  onSwitchSession,
  seenWhenFocused,
  pinnedMsgIds,
  onPin,
  onUnpin,
  onOpenBrowser,
  onOpenSession,
}: Props) {
  const browsers = useBrowsers();
  const handoffs = browsers.browsers.filter((b) => b.handoff?.agent === agent.name && b.handoff.session === sessionId);
  const color = resolveAgentColor(agent);
  const { model, thinking, refresh: refreshSessionInfo } = useSessionInfo(
    agent.name,
    sessionId,
  );
  const chat = useChatSessionFromContext(agent.name, sessionId);
  const { question: pendingQuestion, refresh: refreshQuestion } = useSessionQuestion(agent.name, sessionId, true, chat.streaming);
  // An open ask_user card takes the place of the row for that call.
  const openQuestionText = pendingQuestion && pendingQuestion.source !== 'codex' ? pendingQuestion.question : null;
  // Keep the header's model/thinking honest: re-read on a model switch
  // made elsewhere, and around every turn (a turn is where the model is
  // actually resolved — fallback, override, persona default).
  const { subscribeTurnEvents } = useChatContext();
  useEffect(
    () =>
      subscribeTurnEvents(agent.name, sessionId, (event) => {
        if (event === 'session_model' || event === 'turn_started' || event === 'turn_end') refreshSessionInfo();
      }),
    [subscribeTurnEvents, agent.name, sessionId, refreshSessionInfo],
  );
  const activity = useActivity();
  // Agent registry — used to resolve sender color+icon for A2A
  // inbound (user_message.from_agent). Single fetch shared with the
  // dock; useAgents memoizes inside.
  const { agents: allAgents } = useAgents();
  const peerAgents = useMemo(() => {
    const m = new Map<string, { color: string; icon?: string }>();
    for (const a of allAgents) {
      m.set(a.name, {
        color: resolveAgentColor(a),
        ...(a.icon ? { icon: a.icon } : {}),
      });
    }
    return m;
  }, [allAgents]);
  // Tools-toggle persists per agent::session — a reload restores
  // whatever state the user last clicked into. localStorage key is
  // scoped so each chat-window remembers its own preference.
  const showToolsKey = `somora.web.showTools.${agent.name}::${sessionId}`;
  const [showTools, setShowTools] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(showToolsKey) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(showToolsKey, showTools ? '1' : '0');
    } catch {
      /* storage unavailable — drop silently */
    }
  }, [showTools, showToolsKey]);
  // Memory-inject banner — same pattern as showTools. When on and the
  // current turn injected memory hits, a band between header and body
  // shows what was pulled in. Click chevron to expand the full
  // injected text block.
  const showMemoryKey = `somora.web.showMemory.${agent.name}::${sessionId}`;
  const [showMemory, setShowMemory] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(showMemoryKey) === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(showMemoryKey, showMemory ? '1' : '0');
    } catch {
      /* storage unavailable — drop silently */
    }
  }, [showMemory, showMemoryKey]);
  // Thinking-block visibility — per (agent,session), display only. The
  // server keeps capturing + persisting the text; this just decides
  // whether MessageItem renders the 🧠 block. Default ON (collapsed
  // block, one line) so the feature is discoverable; the ••• menu row
  // and `/verbose thinking off` hide it. The operator 2026-09-03: per session,
  // not per browser — "maybe I want it in one session and not another".
  const showThinkingKey = `somora.web.showThinking.${agent.name}::${sessionId}`;
  const [showThinking, setShowThinking] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(showThinkingKey) !== '0';
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(showThinkingKey, showThinking ? '1' : '0');
    } catch {
      /* storage unavailable — drop silently */
    }
  }, [showThinking, showThinkingKey]);
  // Voice auto-play toggle — per (agent,session). When ON and the
  // user submits a turn via mic (STT-transcribed draft), the server
  // generates TTS for the assistant reply and we auto-play it as
  // soon as the assistant_audio SSE event arrives. Per-fenster
  // sticky via localStorage; default seeded from /tts/config the
  // first time the chat is opened.
  const autoPlayKey = `somora.voice.autoPlay.${agent.name}::${sessionId}`;
  const [ttsAvailable, setTtsAvailable] = useState<boolean>(false);
  const [autoPlayAllowOverride, setAutoPlayAllowOverride] = useState<boolean>(true);
  const [autoPlay, setAutoPlay] = useState<boolean>(false);
  // Steering: while a turn runs, send the next message INTO it (before
  // its next step) instead of queuing it behind. Default from the
  // agent's `steering:` setting; flipped per message with the bolt.
  const [steerNext, setSteerNext] = useState<boolean>(agent.steering === true);
  // Builder panel (kind builder): the root ref it observes for width and
  // whether it is collapsed (then only a strip is reserved on the right).
  const chatRootRef = useRef<HTMLDivElement | null>(null);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch('/tts/config')
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .then((d: {
        enabled?: boolean;
        clients?: {
          web?: { autoPlayVoiceReplies?: boolean; allowUserOverride?: boolean };
        };
      }) => {
        if (cancelled) return;
        const enabled = Boolean(d.enabled);
        setTtsAvailable(enabled);
        if (!enabled) return;
        const policy = d.clients?.web ?? {};
        setAutoPlayAllowOverride(policy.allowUserOverride !== false);
        // Seed: localStorage first (sticky), else config default.
        try {
          const stored = window.localStorage.getItem(autoPlayKey);
          if (stored === '1' || stored === '0') {
            setAutoPlay(stored === '1');
          } else {
            setAutoPlay(Boolean(policy.autoPlayVoiceReplies));
          }
        } catch {
          setAutoPlay(Boolean(policy.autoPlayVoiceReplies));
        }
      })
      .catch(() => {
        if (!cancelled) setTtsAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [autoPlayKey]);
  useEffect(() => {
    if (!ttsAvailable) return;
    try {
      window.localStorage.setItem(autoPlayKey, autoPlay ? '1' : '0');
    } catch {
      /* storage unavailable — drop silently */
    }
  }, [autoPlay, autoPlayKey, ttsAvailable]);
  // Tracks whether the CURRENT draft text was produced by an STT pass
  // (mic button) rather than typed. Set in MicCapture's onTranscript;
  // reset when the user types, sends, or otherwise clears the draft.
  // Drives the voice flag in chat.send + the auto-TTS gate server-side.
  const draftFromMicRef = useRef<boolean>(false);
  const [draft, setDraft] = useState('');
  // Slash-command popup state. `slashKey` is a one-shot key-event
  // signal handed to the popup; `slashKeyNonce` keeps it monotonic so
  // the popup can ignore stale signals from React re-renders.
  const slashOpen = draft.trimStart().startsWith('/');
  const [slashKey, setSlashKey] = useState<{ key: string; nonce: number } | null>(null);
  const slashKeyNonceRef = useRef(0);
  const [systemNotice, setSystemNotice] = useState<{
    text: string;
    tone: 'info' | 'error';
  } | null>(null);
  // Phase Y.B — attachments staged for the next turn. Each entry covers
  // a single file's lifecycle: `uploading` → `ready` (hash from server)
  // or `error`. Send is gated on every staged file being either ready
  // (rolls into `attachments[]`) or error (skipped, but doesn't block).
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [dragHover, setDragHover] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Text size for THIS agent's transcript, independent of every other
  // window and of the desktop chrome.
  const { zoom, zoomIn, zoomOut, resetZoom, canZoomIn, canZoomOut } = useChatZoom(agent.name, sessionId);
  const zoomPct = Math.round(zoom * 100);

  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomSentinelRef = useRef<HTMLDivElement>(null);
  // Pinned = "stick to latest". Only flipped to false by trusted user
  // intent (wheel-up, touch-drag-up, pointer-drag-up while NOT scrolling
  // toward the bottom). Programmatic scrolls and content-height changes
  // during streaming must not flip it — that was the root of the
  // intermittent unpin bug.
  const pinnedRef = useRef(true);
  // Suspends the pinned-autoscroll RAF chain while the user is mid-drag
  // on a horizontally-scrolling element inside a bubble (a fenced code
  // block's <pre> scrollbar, a wide <table>'s scrollbar). Each streaming
  // delta otherwise re-runs scrollIntoView 3x via the RAF chain below,
  // which on touch devices contributes to the "horizontal scrollbar
  // won't stay where I dragged it" symptom (Leo 2026-05-16 report).
  // Cleared 300ms after pointerup so a single rapid drag isn't broken
  // by an intervening React commit.
  const userScrollGuardRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Three-dots ••• menu state. We snapshot the anchor button's rect on
  // open so the popover can position itself without prop-drilling refs.
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchorRect, setMenuAnchorRect] = useState<DOMRect | null>(null);
  // Work-queue badge + popover (header). The snapshot comes from
  // GET …/work; while the popover is open it re-reads every 3 s so
  // the wait times keep counting.
  const [workOpen, setWorkOpen] = useState(false);
  const [workAnchorRect, setWorkAnchorRect] = useState<DOMRect | null>(null);
  const { work, refresh: refreshWork } = useSessionWork(agent.name, sessionId, workOpen);

  // Keep the textarea height in sync with the current draft. Driving this
  // from a layout-effect — rather than from the onChange handler alone —
  // ensures the height also shrinks when the draft is cleared from outside
  // typing (e.g. setDraft('') after send, slash-popup dismiss). Previously
  // the field stayed expanded until the turn ended.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    const desired = el.scrollHeight;
    if (desired <= 120) {
      el.style.height = desired + 'px';
      el.style.overflowY = 'hidden';
    } else {
      el.style.height = '120px';
      el.style.overflowY = 'auto';
    }
  }, [draft]);

  // Pinned-to-bottom: only auto-scroll while user is at the bottom
  // of the message list. Manual scroll-up via wheel/touch/drag unpins;
  // programmatic scrolls do not. Lazy-load older messages when the user
  // nears the top of the scrollback — we capture scrollHeight before
  // the load and restore the visual anchor after older slice prepends.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Re-pin when the user scrolls back to (or near) the bottom — even
    // if they had unpinned earlier with a wheel-up. Threshold 120 is
    // intentionally looser than the unpin threshold below so heights
    // that grow by a couple of lines between scroll events don't kick
    // the user off the live tail.
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 120) pinnedRef.current = true;
    if (el.scrollTop < 60 && chat.hasMore) {
      const beforeHeight = el.scrollHeight;
      const beforeTop = el.scrollTop;
      void chat.loadOlder().then(() => {
        // After older messages prepend, the visible content moves
        // down by the height delta. Re-anchor so the user's eye
        // stays on what they were reading.
        requestAnimationFrame(() => {
          const after = scrollRef.current;
          if (!after) return;
          const delta = after.scrollHeight - beforeHeight;
          if (delta > 0) after.scrollTop = beforeTop + delta;
        });
      });
    }
  }, [chat]);

  // Trusted user-intent unpin: wheel-up or touch-drag-up away from
  // the bottom. Programmatic scrolls don't fire these — keeps the
  // auto-pin from getting clobbered during streaming when bubble
  // heights settle a few ms after React commit.
  const userScrollUnpin = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist > 120) pinnedRef.current = false;
  }, []);

  // Pinned auto-scroll: useLayoutEffect runs before paint, so the first
  // correction is invisible to the user. Two RAFs follow to catch late
  // height changes from markdown re-layout (code blocks, images) and
  // tool-block rendering — bug class is "scrollTop set once, then bubble
  // grows another 40px after layout settles, latest line ends up below
  // viewport". RAFs are throttled in background tabs which matches the
  // user's observation that the miss is more frequent there; an extra
  // post-commit retry mitigates it for foreground sessions.
  useLayoutEffect(() => {
    if (!pinnedRef.current) return;
    // Don't fight the user. If they're mid-drag on a code-block's
    // horizontal scrollbar, the RAF chain below would clobber their
    // pointer interaction every streaming delta.
    if (userScrollGuardRef.current) return;
    const sentinel = bottomSentinelRef.current;
    if (sentinel) {
      sentinel.scrollIntoView({ block: 'end' });
    } else {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      if (userScrollGuardRef.current) return;
      const s = bottomSentinelRef.current;
      if (s) s.scrollIntoView({ block: 'end' });
      raf2 = requestAnimationFrame(() => {
        if (userScrollGuardRef.current) return;
        const s2 = bottomSentinelRef.current;
        if (s2) s2.scrollIntoView({ block: 'end' });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
    // `zoom` is a dependency because changing it re-flows the whole
    // transcript: without it, a pinned chat drifts off the latest
    // message the moment the text size changes.
  }, [chat.messages, chat.streaming, chat.thinking, zoom, pendingQuestion?.id]);

  // Set userScrollGuardRef while the user is dragging the horizontal
  // scrollbar of a code block / table inside a bubble. Detection: a
  // pointerdown landing on a <pre> or wide <table> element, cleared 300
  // ms after pointerup so the next render commit doesn't fight a still-
  // active drag. Listener lives on the scrollRef container (not document)
  // so it doesn't fire on other windows' content.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      // Only guard when the gesture starts inside an element that owns
      // horizontal scroll. closest('pre, table') covers both fenced
      // code blocks and markdown tables (rehype-highlight wraps the
      // pre, react-markdown emits tables in a scrollable wrapper).
      if (!target.closest('pre, table')) return;
      userScrollGuardRef.current = true;
      if (releaseTimer) clearTimeout(releaseTimer);
    };
    const onUp = () => {
      if (!userScrollGuardRef.current) return;
      if (releaseTimer) clearTimeout(releaseTimer);
      releaseTimer = setTimeout(() => {
        userScrollGuardRef.current = false;
      }, 300);
    };
    el.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    return () => {
      el.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      if (releaseTimer) clearTimeout(releaseTimer);
    };
  }, []);

  // Auto-focus the input on first focus AND on every mouse-click
  // into the chat (handler below). Effect-based focus alone wasn't
  // enough: clicking inside an already-focused window doesn't
  // transition windowFocused, so the effect never re-runs.
  useEffect(() => {
    if (!windowFocused) return;
    const sel = window.getSelection?.();
    if (sel && sel.toString().length > 0) return;
    textareaRef.current?.focus();
  }, [windowFocused]);

  // Mark session as seen when the ChatWindow becomes focused. Mirrors
  // the mobile activeAgent-change handler. Idempotent server-side
  // (max() clamp), so re-firing on every focus cycle is harmless.
  //
  // Dep IS `postSeen` only (useCallback-stable), NOT the whole
  // `activity` object — that one's `marks` field churns on every
  // turn/seen event, which would otherwise re-fire this effect on
  // every server-side activity tick.
  const postSeen = activity?.postSeen;
  useEffect(() => {
    if (!windowFocused) return;
    postSeen?.(agent.name, sessionId);
  }, [windowFocused, agent.name, sessionId, postSeen]);

  // A reply that lands while this chat has the keyboard and is on
  // screen has been seen — before, only a focus change marked it, so an
  // answer arriving in the chat in front stayed "unread" (2026-12-21).
  const windowFocusedRef = useRef(windowFocused);
  windowFocusedRef.current = windowFocused;
  useEffect(
    () =>
      subscribeTurnEvents(agent.name, sessionId, (event) => {
        if (event === 'turn_end' && windowFocusedRef.current && document.visibilityState === 'visible') postSeen?.(agent.name, sessionId);
      }),
    [subscribeTurnEvents, agent.name, sessionId, postSeen],
  );

  // First-time open: also mark seen even if focus jitter never fires
  // the windowFocused effect (e.g. the click that opened the window
  // landed on a child of the chat, not the titlebar).
  useEffect(() => {
    if (!seenWhenFocused) postSeen?.(agent.name, sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.name, sessionId]);

  // After streaming ends, refocus the textarea so the user can
  // immediately type the next message — the `disabled={streaming}`
  // attribute blurs the field while the agent answers, and the
  // browser doesn't auto-restore focus when disabled flips off.
  // Gate on windowFocused so a streaming-end in a background
  // session doesn't yank focus from whichever window the user is
  // currently looking at.
  useEffect(() => {
    if (chat.streaming) return;
    if (!windowFocused) return;
    textareaRef.current?.focus();
  }, [chat.streaming, windowFocused]);

  const focusTextareaIfPossible = useCallback((target: EventTarget | null) => {
    // Skip when the click landed on a real interactive element so
    // we don't yank focus away mid-action (button click, link,
    // text-selection drag, code-block scroll-grab, etc.).
    if (target instanceof HTMLElement) {
      if (
        target.closest('button') ||
        target.closest('a') ||
        target.closest('input') ||
        target.closest('textarea') ||
        target.closest('pre')
      ) {
        return;
      }
    }
    // Defer focus to next tick: a synchronous .focus() during
    // onMouseDown loses the race against the browser's own
    // default focus dispatch (the click can move focus to whatever
    // element it landed on, after our handler runs). setTimeout(0)
    // queues us after that, so our focus on the textarea wins.
    setTimeout(() => {
      const sel = window.getSelection?.();
      if (sel && sel.toString().length > 0) return;
      textareaRef.current?.focus();
    }, 0);
  }, []);

  // Filter messages by toggles. Tools-toggle hides tool_call +
  // tool_result + engine_meta rows (engine_meta = codex internal
  // plan/state side-channel, conceptually same bucket as tool calls);
  // memory-toggle hides memory_inject rows. State stays intact in
  // either case — toggling on restores the rows.
  const isBuilder = agent.kind === 'builder';
  // A builder's waiting question lives in its task panel; one that does
  // not wait (Codex's own question tool) is a card here too.
  const showQuestionCard = pendingQuestion !== null && (!isBuilder || !!pendingQuestion.async);
  const askingId = useMemo(
    () => askingMessage(chat.messages, openQuestionText, (m) => (m.role === 'tool_call' ? askedQuestionFrom(m.toolCall)?.question : undefined)),
    [chat.messages, openQuestionText],
  );
  const questionRef = useRef<HTMLDivElement>(null);
  const [questionAway, setQuestionAway] = useState<CardAway>(null);
  const questionKey = showQuestionCard && !chat.loading ? pendingQuestion.id : null;
  useEffect(() => {
    if (!questionKey || !scrollRef.current || !questionRef.current) return;
    const stop = watchCard(scrollRef.current, questionRef.current, setQuestionAway);
    return () => {
      stop();
      setQuestionAway(null);
    };
    // Where it stands may change with the history: another element then.
  }, [questionKey, askingId]);
  const visibleMessages = useMemo(() => {
    return chat.messages.filter((m) => {
      // A call's own rows are not engine internals and do not hide with
      // the tool toggle: with tools collapsed, a handover note would be
      // invisible and a session would carry questions from a call
      // nobody can see arriving (the operator, 2026-09-12).
      const isVoiceRow = m.role === 'engine_meta' && m.meta.engine === 'voice';
      // somora's own notes about the conversation (an agent switched the
      // model, someone compacted by hand) are for the person reading
      // it, not engine internals: they stay visible too. So does every
      // compaction, whoever ran it — it is what explains a context gauge
      // that suddenly dropped (2026-10-19 report).
      const isSomoraRow =
        m.role === 'engine_meta' && (m.meta.engine === 'somora' || m.meta.itemType === 'context_compacted');
      // A question the agent asked (ask_user) is part of the conversation,
      // not an engine internal: it stays once its card is answered. While
      // the card is still open the question is on the card at the end of
      // the conversation, or in the builder's panel (2026-11-14 report).
      if (m.role === 'tool_call' && isAskUserTool(m.toolCall.tool)) return m.id !== askingId;
      if (!showTools && !isVoiceRow && !isSomoraRow && (m.role === 'tool_call' || m.role === 'tool_result' || m.role === 'engine_meta')) return false;
      if (!showMemory && m.role === 'memory_inject') return false;
      return true;
    });
  }, [chat.messages, showTools, showMemory, askingId]);

  // Run a slash command resolved by the popup. Returns nothing — the
  // result is communicated via systemNotice (transient banner above
  // the input) or a thrown error. Either way the draft gets cleared.
  // A compaction by hand can take half a minute; the header says so
  // for that long (the notice line clears itself after a few seconds).
  const [compacting, setCompacting] = useState(false);
  const dispatchSlash = useCallback(
    async (cmd: SlashCommand) => {
      try {
        if (cmd.kind === 'model') {
          await api.setSessionModel(agent.name, sessionId, cmd.ref);
          refreshSessionInfo();
          setSystemNotice({ text: `model → ${cmd.ref}`, tone: 'info' });
        } else if (cmd.kind === 'thinking') {
          await api.setSessionThinking(agent.name, sessionId, cmd.level);
          refreshSessionInfo();
          setSystemNotice({ text: `thinking → ${cmd.level}`, tone: 'info' });
        } else if (cmd.kind === 'verbose') {
          // Client-side render preference — no server call.
          setShowThinking(cmd.value === 'on');
          setSystemNotice({ text: `verbose thinking → ${cmd.value}`, tone: 'info' });
        } else if (cmd.kind === 'sampling') {
          await api.setSessionSampling(agent.name, sessionId, cmd.params);
          refreshSessionInfo();
          // Re-read so the notice shows the MERGED result (PUT merges
          // into the existing override) and can flag a dormant engine.
          const info = await api.sessionSampling(agent.name, sessionId).catch(() => null);
          const dormant = info && !info.engineSupportsSampling ? ' (dormant — engine ignores sampling)' : '';
          setSystemNotice({
            text: `sampling → ${formatSamplingParams(info ? info.effective : cmd.params)}${dormant}`,
            tone: 'info',
          });
        } else if (cmd.kind === 'sampling-clear') {
          await api.clearSessionSampling(agent.name, sessionId);
          refreshSessionInfo();
          setSystemNotice({ text: 'sampling override cleared', tone: 'info' });
        } else if (cmd.kind === 'sampling-show') {
          const info = await api.sessionSampling(agent.name, sessionId);
          const source =
            info.source === 'session-override'
              ? 'session override'
              : info.source === 'persona-default'
                ? 'persona default'
                : info.source === 'model-default'
                  ? 'model default'
                  : 'engine default';
          const dormant = !info.engineSupportsSampling ? ' · dormant: engine ignores sampling' : '';
          setSystemNotice({
            text: `sampling: ${formatSamplingParams(info.effective)} · ${source}${dormant}`,
            tone: 'info',
          });
        } else if (cmd.kind === 'session') {
          const stayed = (await onSwitchSession?.(cmd.slug)) === false;
          setSystemNotice({ text: stayed ? `session "${cmd.slug}" is open in its own window` : `switched to session "${cmd.slug}"`, tone: 'info' });
        } else if (cmd.kind === 'new') {
          await api.createSession(agent.name, cmd.slug);
          const stayed = (await onSwitchSession?.(cmd.slug)) === false;
          setSystemNotice({ text: stayed ? `created "${cmd.slug}"` : `created + switched to "${cmd.slug}"`, tone: 'info' });
        } else if (cmd.kind === 'reset') {
          const r = await api.resetSession(agent.name, sessionId);
          // Server archived the old jsonl + touched a fresh empty
          // one. SSE stays connected on the same session id — we just
          // wipe the local buffer so the chat-body reflects the now-
          // empty session immediately. Stream/memory/usage snapshots
          // also clear (fresh session, none of them apply anymore).
          chat.clearMessages();
          setSystemNotice({
            text: r.archivedId
              ? `reset → archived as ${r.archivedId} · REM scheduled`
              : 'reset → session was empty, nothing to archive',
            tone: 'info',
          });
        } else if (cmd.kind === 'compact') {
          setCompacting(true);
          const r = await api.compactSession(agent.name, sessionId, cmd.focus || undefined).finally(() => setCompacting(false));
          // A finished compaction also arrives as a chat row
          // ("context compacted") over the stream.
          setSystemNotice(
            r.status === 'compacted'
              ? { text: r.note ? `compacted · ${r.note}` : 'compacted', tone: 'info' }
              : { text: r.note ?? `nothing compacted (${r.status})`, tone: 'error' },
          );
          refreshSessionInfo();
        } else if (cmd.kind === 'projekt') {
          await api.setSessionProject(agent.name, sessionId, cmd.slug);
          void chat.refreshProject();
          setSystemNotice({ text: `project pinned: ${cmd.slug}`, tone: 'info' });
        } else if (cmd.kind === 'projekt-unlink') {
          await api.clearSessionProject(agent.name, sessionId);
          void chat.refreshProject();
          setSystemNotice({ text: 'project unlinked', tone: 'info' });
        }
      } catch (err) {
        setSystemNotice({ text: `error: ${(err as Error).message}`, tone: 'error' });
      }
    },
    [agent.name, sessionId, onSwitchSession, refreshSessionInfo, chat],
  );

  // Auto-dismiss the notice after a few seconds so it doesn't pile up.
  useEffect(() => {
    if (!systemNotice) return;
    const t = setTimeout(() => setSystemNotice(null), 3500);
    return () => clearTimeout(t);
  }, [systemNotice]);

  // Model fallback: notice ONCE at the start of a fallback streak (not
  // on every turn that keeps using the backup — the ⇄ chip on each
  // bubble and the header marker carry that), and once more when the
  // primary answers again.
  const prevFallbackRef = useRef<ModelFallback | null>(null);
  useEffect(() => {
    const cur = chat.lastFallback;
    const prev = prevFallbackRef.current;
    prevFallbackRef.current = cur;
    if (cur && !prev) {
      setSystemNotice({
        text: `⇄ primary model ${cur.requested} unavailable — answering with ${cur.actual}`,
        tone: 'info',
      });
    }
  }, [chat.lastFallback]);
  useEffect(() => {
    if (!chat.primaryRestored) return;
    setSystemNotice({ text: `✓ primary model ${chat.primaryRestored} is back`, tone: 'info' });
  }, [chat.primaryRestored]);

  // Stage one or more files: drop, paste, or file-picker all flow
  // through here. Each file gets an immediate placeholder row, then
  // the upload kicks off in the background and flips the row to ready
  // / error when the server responds.
  const stageFiles = useCallback((files: FileList | File[]) => {
    const arr = Array.from(files);
    if (arr.length === 0) return;
    const newItems: PendingAttachment[] = arr.map((f) => {
      const id = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const previewUrl = f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined;
      return {
        id,
        ...(previewUrl ? { previewUrl } : {}),
        state: 'uploading',
        name: f.name || 'unnamed',
        size: f.size,
        mimeHint: f.type,
      };
    });
    setPendingAttachments((prev) => [...prev, ...newItems]);
    // Fire each upload in parallel; update the matching row when each
    // resolves. Errors stick to the row, don't bubble up to the user
    // beyond the chip's red border + tooltip.
    arr.forEach((file, i) => {
      const id = newItems[i]!.id;
      api
        .uploadAttachment(file)
        .then((ref) => {
          setPendingAttachments((prev) =>
            prev.map((it) => (it.id === id ? { ...it, state: 'ready', ref } : it)),
          );
        })
        .catch((err: Error) => {
          setPendingAttachments((prev) =>
            prev.map((it) =>
              it.id === id ? { ...it, state: 'error', error: err.message } : it,
            ),
          );
        });
    });
  }, []);

  const removePendingAttachment = useCallback((id: string) => {
    setPendingAttachments((prev) => {
      const it = prev.find((x) => x.id === id);
      if (it?.previewUrl) URL.revokeObjectURL(it.previewUrl);
      return prev.filter((x) => x.id !== id);
    });
  }, []);

  // Paste handler — image bytes from the clipboard arrive as File
  // entries on the ClipboardEvent.clipboardData.items. Non-file paste
  // (plain text) falls through to the textarea's default behavior.
  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const files: File[] = [];
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        stageFiles(files);
      }
    },
    [stageFiles],
  );

  const onSend = useCallback(
    (e?: React.FormEvent) => {
      e?.preventDefault();
      const text = draft.trim();
      const readyAttachments = pendingAttachments
        .filter((p) => p.state === 'ready' && p.ref)
        .map((p) => p.ref as AttachmentRef);
      const stillUploading = pendingAttachments.some((p) => p.state === 'uploading');
      if (stillUploading) {
        setSystemNotice({ text: 'wait — attachment still uploading', tone: 'info' });
        return;
      }
      if (!text && readyAttachments.length === 0) return;
      // Slash commands never go through chat.send — the popup
      // dispatches them directly. If the textarea still holds a
      // slash on Enter, treat it as a no-op.
      if (text.startsWith('/')) return;
      const voiceFlag = draftFromMicRef.current;
      draftFromMicRef.current = false; // consume on send
      setDraft('');
      // Clear staged attachments immediately — they're now in flight
      // via chat.send. Revoke any preview URLs we created.
      pendingAttachments.forEach((p) => p.previewUrl && URL.revokeObjectURL(p.previewUrl));
      setPendingAttachments([]);
      const voice =
        voiceFlag && ttsAvailable
          ? {
              inputModality: 'voice' as const,
              autoPlayRequested: autoPlay,
            }
          : undefined;
      chat
        .send(text, readyAttachments.length > 0 ? readyAttachments : undefined, voice, chat.streaming && steerNext)
        .catch((err: Error) => {
          // eslint-disable-next-line no-console
          console.error('[somora-web] send failed', err.message);
          setSystemNotice({ text: `send failed: ${err.message}`, tone: 'error' });
          // The provider dropped the optimistic bubble; put the text back
          // into the input for a retry — unless the user typed something
          // new in the meantime.
          setDraft((cur) => cur || text);
        });
    },
    [draft, chat, pendingAttachments, ttsAvailable, autoPlay, steerNext],
  );

  // Abort the in-flight turn. Lives on the composer primary button
  // while streaming (Send ↔ Stop same slot). Enqueue-while-streaming
  // remains available via Enter in the textarea — the button itself
  // is Stop and does not send.
  // Take a queued message back into the composer (its ⌛ "edit"
  // affordance). The server hands the text + attachment refs back;
  // attachments re-enter the tray as ready items (already uploaded,
  // same hashes), so a re-send carries them again without a re-upload.
  // Put a taken-back message (text + already-uploaded attachments)
  // into the composer — shared by the bubble's ⌛ "edit" and the
  // queue popover's × on a human entry.
  const restoreToComposer = useCallback(
    (text: string, attachments: Array<{ hash: string; name: string; mime: string; size: number }>, focus = true) => {
      setDraft((cur) => (cur.trim() ? `${cur.replace(/\s+$/, '')}\n${text}` : text));
      if (attachments.length > 0) {
        const kindOf = (mime: string): 'image' | 'pdf' | 'text' =>
          mime.startsWith('image/') ? 'image' : mime === 'application/pdf' ? 'pdf' : 'text';
        setPendingAttachments((prev) => [
          ...prev,
          ...attachments.map((a) => ({
            id: `recall-${a.hash}-${Date.now()}`,
            state: 'ready' as const,
            name: a.name,
            size: a.size,
            mimeHint: a.mime,
            ref: { hash: a.hash, name: a.name, mime: a.mime, size: a.size, kind: kindOf(a.mime) },
          })),
        ]);
      }
      if (!focus) return;
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    },
    [],
  );

  // The draft moves along when this chat changes windows (chat-handover.ts).
  const draftRef = useRef({ draft, pendingAttachments });
  draftRef.current = { draft, pendingAttachments };
  useEffect(() => {
    const brought = takeDraft(agent.name, sessionId);
    if (brought) restoreToComposer(brought.text, brought.attachments);
    return offerDraft(agent.name, sessionId, () => ({
      text: draftRef.current.draft,
      attachments: draftRef.current.pendingAttachments.flatMap((p) => (p.state === 'ready' && p.ref ? [{ hash: p.ref.hash, name: p.ref.name, mime: p.ref.mime, size: p.ref.size }] : [])),
      uploading: draftRef.current.pendingAttachments.some((p) => p.state === 'uploading'),
    }));
  }, [agent.name, sessionId, restoreToComposer]);

  // A message whose turn failed before it began (e.g. the session's model
  // is gone from config.yaml) was never stored: its text comes back here.
  const { takeUnsent } = useChatContext();
  useEffect(() => {
    const restoreUnsent = () => {
      // A chat in the background gets its text back without taking the
      // keyboard from the chat the user is typing in.
      const focus = windowFocusedRef.current !== false;
      for (const m of takeUnsent(agent.name, sessionId)) restoreToComposer(m.text, m.attachments, focus);
    };
    restoreUnsent();
    return subscribeTurnEvents(agent.name, sessionId, (event) => {
      if (event === 'turn_unsent') restoreUnsent();
    });
  }, [takeUnsent, subscribeTurnEvents, agent.name, sessionId, restoreToComposer]);

  const onRecall = useCallback(
    (messageId: string) => {
      void (async () => {
        try {
          const r = await chat.recall(messageId);
          if (!r) {
            setSystemNotice({
              text: 'That message already started — use Stop to interrupt it',
              tone: 'info',
            });
            return;
          }
          restoreToComposer(r.text, r.attachments);
        } catch (err) {
          setSystemNotice({
            text: `Could not take the message back: ${(err as Error).message}`,
            tone: 'error',
          });
        }
      })();
    },
    [chat, restoreToComposer],
  );

  // × on a waiting entry in the queue popover. A human turn that this
  // window sent goes through chat.recall (drops the optimistic bubble
  // and hands the text back); anything else — another client's message,
  // an agent_ask, a spawn, a sentinel fire — is removed straight via
  // DELETE /chat/queue/:id and, if it was a person's text, restored too.
  // Resolves with the note the popover shows inline, or null.
  const removeWorkItem = useCallback(
    async (item: WorkItemDto): Promise<string | null> => {
      if (!item.id) return 'This entry has no id — an older server queued it';
      const id = item.id;
      try {
        if (item.kind === 'human') {
          const row = chat.messages.find((m) => m.role === 'user' && m.turnId === id);
          if (row) {
            const r = await chat.recall(row.id);
            if (!r) return 'That message already started — use Stop to interrupt it';
            restoreToComposer(r.text, r.attachments);
            return null;
          }
        }
        const r = await api.dequeue(id);
        if (!r.ok) {
          return r.reason === 'already_started'
            ? 'That entry already started — use Stop to interrupt it'
            : 'Nothing waits under that id any more';
        }
        if (item.kind === 'human' && r.text) restoreToComposer(r.text, r.attachments);
        return null;
      } catch (err) {
        return `Could not remove it: ${(err as Error).message}`;
      } finally {
        refreshWork();
      }
    },
    [chat, restoreToComposer, refreshWork],
  );

  // Stop on a "From here" row (Phase 4, 2026-09-13): a sub-agent task
  // through /spawn-cancel (cascades to its own children; the parent
  // reads "stopped by the user"), an agent_ask through the abort of
  // the turn it runs as on the target. Both existing routes.
  const stopChildItem = useCallback(async (item: WorkItemDto): Promise<string | null> => {
    if (!item.id) return 'This entry has no id — an older server queued it';
    try {
      if (item.kind === 'subagent') {
        const r = await api.cancelSpawn(item.id);
        return r.ok ? null : (r.error ?? 'could not stop the sub-agent');
      }
      if (!item.target) return 'This entry has no target session to stop';
      const r = await api.abort(item.target.agent, item.target.session);
      return r.aborted ? null : 'Nothing was running there any more';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, []);

  const onAbort = useCallback(() => {
    void (async () => {
      try {
        const r = await chat.abort();
        // Idempotent when nothing is running — still tell the user so
        // Stop doesn't feel broken (s8 report).
        if (!r.aborted) {
          setSystemNotice({
            text: 'Nothing to stop — no active turn',
            tone: 'info',
          });
        }
      } catch (err) {
        setSystemNotice({
          text: `Stop failed: ${(err as Error).message}`,
          tone: 'error',
        });
      }
    })();
  }, [chat]);

  // Auto-play hook: when an assistant_audio event arrives AND the
  // per-session toggle is on, immediately play the audio. Toggle off
  // ⇒ the Play-button stays available in the bubble (user can play
  // manually). Subscribe is idempotent per session.
  useEffect(() => {
    if (!ttsAvailable) return;
    const unsub = chat.subscribeAudio((url) => {
      if (!autoPlay) return;
      try {
        const audio = new Audio(url);
        void audio.play();
      } catch {
        /* autoplay blocked or audio init failed — silent */
      }
    });
    return unsub;
  }, [ttsAvailable, autoPlay, chat]);

  // An external agent runs on its own system's model: name the system.
  const modelLabel = agent.external
    ? `external · ${agent.external.label}${agent.external.version ? ` ${agent.external.version}` : ''}`
    : (model?.alias ?? model?.modelId ?? '—');
  // A switch during a running turn applies from the next turn: the
  // running one keeps the model it started with. Say so, instead of a
  // header that reads as if the turn had changed model mid-answer.
  const modelKey = model ? `${model.provider}/${model.modelId}` : null;
  const [turnModel, setTurnModel] = useState<{ key: string; label: string } | null>(null);
  useEffect(() => {
    if (!chat.streaming) {
      setTurnModel(null);
      return;
    }
    if (modelKey) setTurnModel((prev) => prev ?? { key: modelKey, label: modelLabel });
  }, [chat.streaming, modelKey, modelLabel]);
  const runningTurnModel = turnModel && modelKey && turnModel.key !== modelKey ? turnModel.label : null;
  // Three-state thinking display: active (model supports reasoning + level set),
  // dormant (level set but active model has no 'reasoning' capability — TUI
  // shows the same dormant label), or hidden (no level / off).
  const thinkingLevelSet = thinking?.effective && thinking.effective !== 'off';
  const thinkingActive = thinkingLevelSet && thinking?.modelSupportsReasoning;
  const thinkingDormant = thinkingLevelSet && !thinking?.modelSupportsReasoning;
  // Nothing set on a reasoning model: nothing is sent, the model decides
  // — say so instead of showing nothing, which read as "off".
  const thinkingModelDecides = !thinking?.effective && thinking?.modelSupportsReasoning;
  // No sampling badge in the header: the temperature is configuration,
  // not conversation (the operator 2026-09-03). `/sampling` reports it on
  // demand, same as the TUI.

  const questionCard = questionKey && pendingQuestion && (
    <div key={`question-${questionKey}`} ref={questionRef} className="question-in-chat">
      <QuestionCard agent={agent.name} session={sessionId} question={pendingQuestion} onAnswered={refreshQuestion} />
    </div>
  );
  return (
    <div
      ref={chatRootRef}
      className={isBuilder ? `chat chat-with-panel${panelCollapsed ? ' panel-collapsed' : ''}` : 'chat'}
      onMouseDown={(e) => focusTextareaIfPossible(e.target)}
      onDragEnter={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
          setDragHover(true);
        }
      }}
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault();
        }
      }}
      onDragLeave={(e) => {
        // Only clear when the drag leaves the chat root entirely
        // (relatedTarget outside it). DragLeave fires on every child
        // crossing too, which would flicker the overlay.
        const related = e.relatedTarget as Node | null;
        if (!related || !(e.currentTarget as Node).contains(related)) {
          setDragHover(false);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragHover(false);
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          stageFiles(e.dataTransfer.files);
        }
      }}
      style={{ position: 'relative' }}
    >
      {dragHover && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 50,
            background: `${color}22`,
            border: `2px dashed ${color}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            fontFamily: '"JetBrains Mono", monospace',
            fontSize: 14,
            ...inkVars(color),
          }}
          className="agent-ink"
        >
          drop to attach
        </div>
      )}
      <div className="chat-header">
        <div className="chat-avatar agent-bg" style={{ background: gradientFor(color) }}>
          <span
            style={{
              fontSize: 20,
              lineHeight: 1,
              filter: 'drop-shadow(0 1px 2px rgba(0,0,0,0.3))',
            }}
          >
            {agent.icon ?? '🤖'}
          </span>
        </div>
        <div className="chat-header-info">
          <div
            className="chat-header-name"
            style={{ display: 'flex', alignItems: 'center', gap: 8 }}
          >
            <span>{agent.name}</span>
            {agent.role && (
              <span
                className="agent-ink"
                style={{
                  fontSize: 9,
                  fontFamily: '"JetBrains Mono", monospace',
                  ...inkVars(color),
                  background: `${color}15`,
                  border: `1px solid ${color}40`,
                  padding: '1px 6px',
                  borderRadius: 3,
                  letterSpacing: '0.05em',
                  textTransform: 'uppercase',
                }}
              >
                {agent.role}
              </span>
            )}
            {chat.streaming && (
              <span
                style={{
                  fontSize: 9,
                  fontFamily: '"JetBrains Mono", monospace',
                  color: 'var(--accent)',
                  letterSpacing: '0.05em',
                  textTransform: 'uppercase',
                }}
              >
                streaming…
              </span>
            )}
            {compacting && !chat.streaming && (
              <span
                style={{
                  fontSize: 9,
                  fontFamily: '"JetBrains Mono", monospace',
                  color: 'var(--accent)',
                  letterSpacing: '0.05em',
                  textTransform: 'uppercase',
                }}
              >
                compacting…
              </span>
            )}
            <WorkBadge
              work={work}
              open={workOpen}
              color={color}
              onToggle={(rect) => {
                if (workOpen) {
                  setWorkOpen(false);
                  return;
                }
                setWorkAnchorRect(rect);
                setWorkOpen(true);
                refreshWork();
              }}
            />
          </div>
          <div
            className="chat-header-meta"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              fontFamily: '"JetBrains Mono", monospace',
              fontSize: 10,
            }}
          >
            {/* Slug prominent, technical id dim next to it — same
                convention as the sessions list (user request 2026-07-21). */}
            <span>{sessionSlug(sessionId)}</span>
            {hasTechnicalId(sessionId) && (
              <span style={{ color: 'var(--text-3, var(--text-2))', opacity: 0.7 }} title="session id">
                {sessionId}
              </span>
            )}
            <Sep />
            {model?.overrideMissing && !agent.external ? (
              <>
                <span
                  style={{ color: 'var(--warn)' }}
                  title={`This session is set to ${model.override}, which is no longer in config.yaml. Messages are not sent until the session has a model again.`}
                >
                  ⚠ {model.override} not configured
                </span>
                <button
                  type="button"
                  style={{ color: 'var(--accent)', fontFamily: 'inherit', fontSize: 'inherit', padding: 0, background: 'none', border: 'none', cursor: 'pointer' }}
                  title={`Use the agent's default model (${modelLabel}) for this session`}
                  onClick={() => {
                    void api
                      .clearSessionModel(agent.name, sessionId)
                      .then(() => {
                        refreshSessionInfo();
                        setSystemNotice({ text: `model → ${modelLabel} (agent default)`, tone: 'info' });
                      })
                      .catch((err: Error) => setSystemNotice({ text: err.message, tone: 'error' }));
                  }}
                >
                  use {modelLabel}
                </button>
              </>
            ) : (
              <span title={model?.modelId ?? 'no model resolved'} style={{ color: 'var(--text-1)' }}>
                {modelLabel}
              </span>
            )}
            {runningTurnModel && (
              <span
                style={{ color: 'var(--text-2)' }}
                title={`The running turn still uses ${runningTurnModel}. ${modelLabel} applies from the next turn.`}
              >
                (next turn · now {runningTurnModel})
              </span>
            )}
            {chat.lastFallback && (
              <>
                <Sep />
                <span
                  style={{ color: 'var(--warn)' }}
                  title={
                    `Last turn was answered by the fallback model ${chat.lastFallback.actual}: ` +
                    `${chat.lastFallback.reason}`
                  }
                >
                  ⇄ {chat.lastFallback.actual.slice(chat.lastFallback.actual.indexOf('/') + 1)}
                </span>
              </>
            )}
            {thinkingActive && (
              <>
                <Sep />
                <span
                  style={{ color: 'var(--accent)' }}
                  title={
                    thinking?.wire
                      ? `thinking: ${thinking.effective} — this model receives '${thinking.wire}' (reasoning.levels in config)`
                      : `thinking: ${thinking?.effective}`
                  }
                >
                  🧠 {thinking?.effective}
                  {thinking?.wire ? <span style={{ color: 'var(--text-2)' }}>→{thinking.wire}</span> : null}
                </span>
              </>
            )}
            {thinkingModelDecides && (
              <>
                <Sep />
                <span
                  style={{ color: 'var(--text-2)' }}
                  title="No thinking level set (session, agent or model default): nothing is sent and the model decides — reasoning models usually think. Set one in the chat menu or with /thinking."
                >
                  🧠 auto
                </span>
              </>
            )}
            {thinkingDormant && (
              <>
                <Sep />
                <span
                  style={{ color: 'var(--text-2)' }}
                  title="thinking level is set but the active model has no 'reasoning' capability — switch model, or run /thinking off"
                >
                  thinking={thinking?.effective}{' '}
                  <span style={{ color: 'var(--warn)' }}>(dormant)</span>
                </span>
              </>
            )}
            <Sep />
            <button
              type="button"
              onClick={() => setShowTools((v) => !v)}
              title={showTools ? 'tool-call rendering on' : 'tool-call rendering off'}
              className={showTools ? 'agent-ink' : undefined}
              style={{
                all: 'unset',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                padding: '0 4px',
                borderRadius: 3,
                background: showTools ? `${color}25` : 'transparent',
                border: showTools ? `1px solid ${color}55` : '1px solid var(--line)',
                ...(showTools ? inkVars(color) : { color: 'var(--text-2)' }),
              }}
            >
              <Wrench size={10} />
              <span>tools</span>
            </button>
            {/* External agents get no memory injections: nothing to show or hide. */}
            {!agent.external && (
            <button
              type="button"
              onClick={() => setShowMemory((v) => !v)}
              title={showMemory ? 'memory-inject banner on' : 'memory-inject banner off'}
              className={showMemory ? 'agent-ink' : undefined}
              style={{
                all: 'unset',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                padding: '0 4px',
                borderRadius: 3,
                background: showMemory ? `${color}25` : 'transparent',
                border: showMemory ? `1px solid ${color}55` : '1px solid var(--line)',
                ...(showMemory ? inkVars(color) : { color: 'var(--text-2)' }),
              }}
            >
              <Brain size={10} />
              <span>memory</span>
            </button>
            )}
            {ttsAvailable && autoPlayAllowOverride && (
              <button
                type="button"
                onClick={() => setAutoPlay((v) => !v)}
                title={
                  autoPlay
                    ? 'voice auto-play on (mic input ⇒ spoken reply)'
                    : 'voice auto-play off (mic input ⇒ text only)'
                }
                className={autoPlay ? 'agent-ink' : undefined}
              style={{
                  all: 'unset',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  padding: '0 4px',
                  borderRadius: 3,
                  background: autoPlay ? `${color}25` : 'transparent',
                  border: autoPlay ? `1px solid ${color}55` : '1px solid var(--line)',
                  ...(autoPlay ? inkVars(color) : { color: 'var(--text-2)' }),
                }}
              >
                {autoPlay ? <Volume2 size={10} /> : <VolumeX size={10} />}
                <span>voice</span>
              </button>
            )}
            <Sep />
            {chat.usage?.context_tokens && chat.usage.contextWindow ? (
              // How full the window is, from the turn's LAST request.
              // The ↑ next to it is what the turn SPENT: on a tool-using
              // turn that sum runs past the window several times over,
              // and showing it as occupancy is what hid a context
              // overflow until the backend refused (2026-09-10).
              <span
                style={{
                  color:
                    chat.usage.context_tokens / chat.usage.contextWindow > 0.9
                      ? 'var(--danger, #f85149)'
                      : chat.usage.context_tokens / chat.usage.contextWindow > 0.75
                        ? 'var(--warn, #d29922)'
                        : 'var(--text-2)',
                }}
                title={
                  chat.usage.context_tokens > chat.usage.contextWindow
                    ? `the last request carried ${chat.usage.context_tokens.toLocaleString()} tokens — MORE than the ` +
                      `${chat.usage.contextWindow.toLocaleString()} configured for this model. The number on the right is ` +
                      `what the engine really sent, so the configured contextWindow is too small (see docs/models.md).`
                    : `context filled: ${chat.usage.context_tokens.toLocaleString()} of ${chat.usage.contextWindow.toLocaleString()} tokens in the last request of this turn`
                }
              >
                {/* Past the window the percentage stops being a scale and
                    starts being noise — 300 % in red says nothing a reader
                    can act on (Max, 2026-09-11). Say "over the window"
                    and show the number instead. */}
                {chat.usage.context_tokens > chat.usage.contextWindow
                  ? `▣ >100% (${formatTokens(chat.usage.context_tokens)})`
                  : `▣ ${Math.round((chat.usage.context_tokens / chat.usage.contextWindow) * 100)}%`}
              </span>
            ) : null}
            {/* Σ, because this is a SUM: every request the turn made, not
                the prompt that stands now. A 21-round turn sends its
                context 21 times, so the number can be many times the
                window and must not read like the ▣ next to it. */}
            <span style={{ color: 'var(--text-2)' }} title="prompt tokens spent this turn, summed over every request of the turn (cached part dimmed)">
              Σ↑ {formatTokens(chat.usage?.tokens_in)}
              {chat.usage?.tokens_in_cached ? (
                <span style={{ color: 'var(--text-3)' }}>
                  {' '}
                  ({formatTokens(chat.usage.tokens_in_cached)}¢)
                </span>
              ) : null}
            </span>
            <span style={{ color: 'var(--text-2)' }} title="completion tokens">
              ↓ {formatTokens(chat.usage?.tokens_out)}
              {chat.usage?.tokens_out_reasoning ? (
                <span style={{ color: 'var(--accent)' }}>
                  {' '}
                  ({chat.usage.tokens_out_reasoning_estimated ? '~' : ''}
                  {formatTokens(chat.usage.tokens_out_reasoning)}🧠)
                </span>
              ) : null}
            </span>
            <Sep />
            <span
              style={{
                color: chat.connected ? 'var(--ok)' : 'var(--text-3)',
              }}
              title={chat.connected ? 'SSE stream connected' : 'SSE stream disconnected'}
            >
              ● {chat.connected ? 'connected' : 'offline'}
            </span>
          </div>
        </div>
        <div className="chat-header-actions">
          <div className="chat-zoom" role="group" aria-label="Chat text size">
            <button
              type="button"
              className="chat-icon-btn"
              title={`Smaller chat text (${zoomPct}%)`}
              aria-label="Smaller chat text"
              disabled={!canZoomOut}
              onClick={zoomOut}
            >
              <ZoomOut size={14} />
            </button>
            {/* Only shown off-default: it doubles as the way back to
              * 100%, and at 100% there is nothing to go back to. */}
            {zoom !== 1 && (
              <button
                type="button"
                className="chat-zoom-level"
                title="Reset chat text to 100%"
                onClick={resetZoom}
              >
                {zoomPct}%
              </button>
            )}
            <button
              type="button"
              className="chat-icon-btn"
              title={`Larger chat text (${zoomPct}%)`}
              aria-label="Larger chat text"
              disabled={!canZoomIn}
              onClick={zoomIn}
            >
              <ZoomIn size={14} />
            </button>
          </div>
          {chat.projectsEnabled && (
            <ProjectChip
              agent={agent.name}
              session={sessionId}
              project={chat.project}
              onMutated={() => void chat.refreshProject()}
            />
          )}
          <button
            ref={menuButtonRef}
            type="button"
            className="chat-icon-btn"
            title="Session actions"
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            onClick={() => {
              if (menuOpen) {
                setMenuOpen(false);
                return;
              }
              setMenuAnchorRect(menuButtonRef.current?.getBoundingClientRect() ?? null);
              setMenuOpen(true);
            }}
          >
            <MoreHorizontal size={14} />
          </button>
        </div>
      </div>
      {onOpenBrowser && handoffs.map((b) => <BrowserHandoffNotice key={b.handoff!.id} browser={b} connected={browsers.connected} onOpen={onOpenBrowser} />)}
      <ChatMenuPopover
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        anchorRect={menuAnchorRect}
        model={model}
        streaming={chat.streaming}
        compacting={compacting}
        runningTurnModel={runningTurnModel}
        thinking={thinking}
        showThinking={showThinking}
        onToggleShowThinking={() => setShowThinking((v) => !v)}
        onSlash={dispatchSlash}
        external={agent.external ?? null}
      />
      <WorkQueuePopover
        open={workOpen}
        onClose={() => setWorkOpen(false)}
        anchorRect={workAnchorRect}
        work={work}
        onStop={onAbort}
        onRemove={removeWorkItem}
        onStopChild={stopChildItem}
        onOpenSession={onOpenSession}
      />

      <div
        className="chat-body"
        // CSS `zoom` rather than a font-size cascade: the transcript
        // mixes stylesheet rules with ~10 inline px font sizes
        // (MessageItem, ToolBlocks, EngineMetaBlock), and zoom scales
        // both. It also keeps avatars, code blocks and images in
        // proportion, which is what a magnifier implies. Confined to
        // the scroll container, so header, composer and the rest of the
        // desktop are untouched — and the only getBoundingClientRect in
        // this window reads the header button, outside this element.
        style={{ zoom }}
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={(e) => {
          if (e.deltaY < 0) userScrollUnpin();
        }}
        onTouchMove={userScrollUnpin}
      >
        {chat.hasMore && !chat.loading && (
          <div
            style={{
              textAlign: 'center',
              padding: '8px 0',
              fontFamily: '"JetBrains Mono", monospace',
              fontSize: 10,
            }}
          >
            <button
              type="button"
              onClick={() => {
                const el = scrollRef.current;
                if (!el) return;
                const beforeHeight = el.scrollHeight;
                const beforeTop = el.scrollTop;
                void chat.loadOlder().then(() => {
                  requestAnimationFrame(() => {
                    const after = scrollRef.current;
                    if (!after) return;
                    const delta = after.scrollHeight - beforeHeight;
                    if (delta > 0) after.scrollTop = beforeTop + delta;
                  });
                });
              }}
              style={{
                all: 'unset',
                cursor: 'pointer',
                padding: '2px 8px',
                borderRadius: 3,
                border: '1px solid var(--line-2)',
                color: 'var(--text-2)',
              }}
            >
              ↑ load older
            </button>
          </div>
        )}
        {chat.loading ? (
          <div
            style={{
              color: 'var(--text-3)',
              textAlign: 'center',
              padding: '24px 0',
              fontSize: 11,
            }}
          >
            loading history…
          </div>
        ) : visibleMessages.length === 0 && !questionCard ? (
          <div
            style={{
              color: 'var(--text-3)',
              textAlign: 'center',
              padding: '24px 0',
              fontSize: 11,
            }}
          >
            no messages yet — say hi
          </div>
        ) : (
          visibleMessages.map((m) => {
              const isPinned = pinnedMsgIds?.has(m.id) ?? false;
              const onPinClick = onPin
                ? () => {
                    if (m.role !== 'assistant' || !m.text) return;
                    if (isPinned) {
                      onUnpin?.(m.id);
                      return;
                    }
                    onPin({
                      msgId: m.id,
                      text: m.text,
                      agentName: agent.name,
                      ...(agent.icon ? { agentIcon: agent.icon } : {}),
                      ...(color ? { agentColor: color } : {}),
                      sessionId,
                      sessionLabel: sessionId === 'main' ? 'main' : sessionId,
                      ts: m.ts,
                      pinnedAt: Date.now(),
                    });
                  }
                : undefined;
              return (
                <MessageItem
                  key={m.id}
                  msg={m}
                  agentColor={color}
                  agentIcon={agent.icon}
                  peerAgents={peerAgents}
                  isPinned={isPinned}
                  onAbort={onAbort}
                  onRecall={onRecall}
                  showThinking={showThinking}
                  {...(onPinClick ? { onPinClick } : {})}
                />
              );
            })
        )}
        {chat.thinking && !chat.streaming && (
          <div className="chat-msg agent">
            <div
              className="chat-msg-avatar"
              style={{ background: gradientFor(color), fontSize: 14 }}
            >
              {agent.icon ?? '🤖'}
            </div>
            <div>
              <div className="chat-msg-bubble" style={{ color: 'var(--text-2)' }}>
                <span style={{ animation: 'somora-cursor-blink 1.2s infinite' }}>
                  {agent.name} is thinking…
                </span>
              </div>
            </div>
          </div>
        )}
        {/* The open question comes last, right above the input: what is
            written meanwhile stands above it, and it scrolls with the
            conversation (2026-12-21 report). */}
        {questionCard}
        <div ref={bottomSentinelRef} aria-hidden="true" />
      </div>

      {questionCard && questionAway && (
        <div className="open-question-hint">
          <button type="button" data-testid="open-question-hint" onClick={() => questionRef.current?.scrollIntoView({ block: 'start' })}>
            {questionAway === 'above' ? <ArrowUp size={12} /> : <ArrowDown size={12} />} Open question
          </button>
        </div>
      )}
      <AttachmentTray items={pendingAttachments} onRemove={removePendingAttachment} />

      <form
        className="chat-input"
        onSubmit={onSend}
        style={{ position: 'relative' }}
      >
        {systemNotice && (
          <div
            style={{
              position: 'absolute',
              bottom: '100%',
              left: 8,
              right: 8,
              marginBottom: 4,
              padding: '4px 10px',
              borderRadius: 4,
              background: systemNotice.tone === 'error' ? 'var(--danger)' : 'var(--bg-3)',
              color: systemNotice.tone === 'error' ? '#fff' : 'var(--text-1)',
              fontFamily: '"JetBrains Mono", monospace',
              fontSize: 11,
              border: `1px solid ${systemNotice.tone === 'error' ? 'var(--danger)' : 'var(--line-2)'}`,
              zIndex: 9,
            }}
          >
            {systemNotice.text}
          </div>
        )}
        {slashOpen && !chat.streaming && (
          <SlashCommandPopup
            agent={agent.name}
            draft={draft}
            keyEvent={slashKey}
            onAccept={({ commit, resolved }) => {
              if (resolved) {
                setDraft('');
                void dispatchSlash(resolved);
                textareaRef.current?.focus();
              } else {
                setDraft(commit);
                textareaRef.current?.focus();
              }
            }}
            onDismiss={() => setDraft('')}
          />
        )}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files) stageFiles(e.target.files);
            // Reset so the same file can be picked again next round.
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="chat-icon-btn"
          title="Attach files (or drag & drop / paste)"
          onClick={() => fileInputRef.current?.click()}
        >
          <Paperclip size={14} />
        </button>
        <ScreenshotCapture onCaptured={(file) => stageFiles([file])} />
        <textarea
          ref={textareaRef}
          className="chat-textarea"
          rows={1}
          placeholder={`Message ${agent.name}…  (try /)`}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            // Slash-popup intercepts navigation keys when active.
            // Forward by bumping a nonced one-shot signal so the
            // popup picks up the keystroke without us tracking it
            // explicitly here. Enter+Shift always inserts a newline
            // (default textarea behavior); Enter without shift either
            // accepts the popup row or sends the message.
            if (slashOpen) {
              if (
                e.key === 'ArrowDown' ||
                e.key === 'ArrowUp' ||
                e.key === 'Escape' ||
                e.key === 'Tab' ||
                (e.key === 'Enter' && !e.shiftKey)
              ) {
                e.preventDefault();
                slashKeyNonceRef.current += 1;
                setSlashKey({ key: e.key, nonce: slashKeyNonceRef.current });
                return;
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onSend();
            }
          }}
          style={{ overflowY: 'hidden' }}
        />
        <MicCapture
          onTranscript={(text) => {
            // Append to existing draft (with a separating space) so a
            // user can type a stem and dictate the rest, or vice versa.
            // Empty draft → just set the transcript.
            setDraft((prev) => (prev.trim() ? `${prev.replace(/\s+$/, '')} ${text}` : text));
            draftFromMicRef.current = true;
            textareaRef.current?.focus();
          }}
        />
        {/* Stop is ADDITIVE next to Send while streaming — Send stays
         *  live so queued sends (server session queue) keep working
         *  from the button, not just via Enter. */}
        {chat.streaming && (
          <button
            type="button"
            className="chat-send chat-send-steer"
            title={
              steerNext
                ? 'Steering on: the next message goes into the running turn before its next step. Click to queue instead.'
                : 'Queue: the next message waits until this turn is done. Click to steer it into the running turn.'
            }
            aria-label={steerNext ? 'Steering on' : 'Steering off'}
            aria-pressed={steerNext}
            onClick={() => setSteerNext((v) => !v)}
          >
            {steerNext ? <Zap size={13} /> : <Hourglass size={13} />}
            <span>{steerNext ? 'steer' : 'queue'}</span>
          </button>
        )}
        {chat.streaming && (
          <button
            type="button"
            className="chat-send chat-send-stop"
            title="Stop generating"
            aria-label="Stop generating"
            onClick={onAbort}
          >
            <Square size={14} fill="currentColor" />
          </button>
        )}
        <button
          type="submit"
          className="chat-send"
          title="Send"
          aria-label="Send"
          disabled={!draft.trim()}
        >
          <Send size={14} />
        </button>
      </form>
      {isBuilder && <BuilderPanel agent={agent.name} session={sessionId} hostRef={chatRootRef} onCollapsedChange={setPanelCollapsed} />}
    </div>
  );
}

function Sep() {
  return <span style={{ color: 'var(--line-2)' }}>·</span>;
}
