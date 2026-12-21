// Scrollable message list for the active agent. Auto-pins to the
// bottom unless the user has scrolled up to read (then we leave them
// alone). All chat-stream state is passed in from MobileApp — no
// SSE-owning hook here, to keep the subscription single per active agent.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import type { AskedQuestion } from '../../../web/src/lib/asked-question';
import { askingMessage, watchCard, type CardAway } from '../../../web/src/lib/open-question';

const ASKED_REMARK_PLUGINS = [remarkGfm];
import { MARKDOWN_COMPONENTS } from './markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import type { ChatMessage, ThinkingContent } from '../hooks/useChatStream';
import type { AgentInfo } from '../hooks/useAgents';
import type { BuilderTurnInfo } from '../hooks/useBuilderTurn';
import { ActivityBlock } from './ActivityBlock';
import { resolveAgentColor } from '../hooks/agentColors';
// The presentation table for system-originated inbounds is shared
// with the desktop client — one file, both surfaces.
import { originPresentation, type OriginPresentation } from '../../../web/src/lib/origin';

interface Props {
  /** The question of the open card, if any: the card takes the place of
   *  its row in the conversation until it is answered. */
  openQuestionText?: string | null;
  questionId?: string | null;
  questionCard?: React.ReactNode;
  agent: string;
  messages: ChatMessage[];
  streaming: boolean;
  connectionError: string | null;
  /** Transient status (abort outcome). Shown as info banner. */
  statusNotice?: string | null;
  /** Full agent registry — used to resolve sender color+icon for
   *  A2A inbound (msg.fromAgent) AND the active agent's own color+
   *  icon for outgoing/agent bubbles. Mobile mirrors web's per-
   *  agent coloring instead of the older uniform `--bg-2`. */
  agents: AgentInfo[];
  /** Aborts the in-flight turn. Wired to useChatStream.abort. The
   *  streaming agent-bubble keeps its always-on Stop (no hover
   *  affordance on touch) IN ADDITION to the composer Stop — both
   *  trigger the same abort. */
  onAbort: () => void;
  /** Take a queued (not yet started) message back into the composer.
   *  Wired to useChatStream.recall by MobileApp; the "↩ edit" button
   *  on a queued bubble calls it with the bubble's id. */
  onRecall?: (messageId: string) => void;
  /** Older history exists; scrolling to the top (or the button there)
   *  loads the next page. */
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  /** The session's tool switch: activity rows are drawn only when on. */
  showTools?: boolean;
  /** Draw the notes recalled for each turn (the header's memory switch). */
  showMemory?: boolean;
  /** A turn runs in this session (its work queue says so), and since
   *  when. The latest activity row is then the live one. */
  busy?: boolean;
  liveStartedAt?: number;
  /** A builder session's lists and running turn, for the latest row. */
  builder?: BuilderTurnInfo | null;
}

export function ChatArea({
  agent,
  messages,
  streaming,
  connectionError,
  statusNotice,
  agents,
  onAbort,
  onRecall,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  showTools = false,
  showMemory = false,
  busy = false,
  liveStartedAt,
  builder,
  openQuestionText = null,
  questionId = null,
  questionCard,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const userScrolledUpRef = useRef(false);
  // Older history: asked for when the list is scrolled near its top;
  // the read position stays put while the page lands above it.
  const olderRef = useRef({ hasOlder, loadingOlder, onLoadOlder });
  olderRef.current = { hasOlder, loadingOlder, onLoadOlder };
  const keepPositionRef = useRef<{ height: number; top: number } | null>(null);
  const askOlder = () => {
    const el = scrollRef.current;
    const o = olderRef.current;
    if (!el || !o.hasOlder || o.loadingOlder || !o.onLoadOlder || keepPositionRef.current) return;
    keepPositionRef.current = { height: el.scrollHeight, top: el.scrollTop };
    o.onLoadOlder();
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      userScrolledUpRef.current = distance > 80;
      if (el.scrollTop < 200) askOlder();
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    const keep = keepPositionRef.current;
    const el = scrollRef.current;
    if (!keep || !el || loadingOlder) return;
    el.scrollTop = el.scrollHeight - keep.height + keep.top;
    keepPositionRef.current = null;
  }, [messages, loadingOlder]);

  useEffect(() => {
    if (userScrolledUpRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        el.scrollTop = el.scrollHeight;
      });
    });
  }, [messages, questionId]);

  // The card of an open question stands at the end of the conversation
  // and scrolls with it; the call that asked waits until it is answered.
  const askingId = useMemo(() => askingMessage(messages, openQuestionText, (m) => m.asked?.question), [messages, openQuestionText]);
  const questionRef = useRef<HTMLDivElement>(null);
  const [questionAway, setQuestionAway] = useState<CardAway>(null);
  useEffect(() => {
    if (!questionId || !scrollRef.current || !questionRef.current) return;
    const stop = watchCard(scrollRef.current, questionRef.current, setQuestionAway);
    return () => {
      stop();
      setQuestionAway(null);
    };
  }, [questionId, askingId]);
  const card = questionId && questionCard && (
    <div key={`question-${questionId}`} ref={questionRef} className="question-in-chat">
      {questionCard}
    </div>
  );

  // Lookup table: agent name → resolved color + icon. Used for
  // both the active agent's own bubbles AND A2A peer inbounds.
  const agentLookup = useMemo(() => {
    const m = new Map<string, { color: string; icon?: string }>();
    for (const a of agents) {
      m.set(a.name, {
        color: resolveAgentColor(a),
        ...(a.icon ? { icon: a.icon } : {}),
      });
    }
    return m;
  }, [agents]);

  const activeAgentInfo = agentLookup.get(agent);

  // The latest activity row: live while the session works, and the one
  // a builder's lists describe.
  const lastActivityId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]!.role === 'activity') return messages[i]!.id;
    return null;
  }, [messages]);
  // The live block says the agent is working: no typing dots beside it.
  const liveActivityShown =
    showTools && busy && messages.some((m) => m.id === lastActivityId && m.activity?.endedAt === undefined);

  return (
    <>
      {connectionError && <div className="banner info">{connectionError}</div>}
      {statusNotice && <div className="banner info">{statusNotice}</div>}
      <div className="chat-scroll" ref={scrollRef}>
        {hasOlder && (
          <div className="chat-older">
            {loadingOlder ? (
              <span>Loading older messages…</span>
            ) : (
              <button type="button" onClick={askOlder}>
                Load older messages
              </button>
            )}
          </div>
        )}
        {messages.length === 0 && !streaming && !card && (
          <div className="chat-empty">
            Say something to <strong>{agent}</strong>.
          </div>
        )}
        {messages.map((m) => m.id === askingId && card ? null : m.role === 'memory' ? (
          showMemory && m.memory ? <MemoryLine key={m.id} memory={m.memory} /> : null
        ) : m.role === 'asked' ? (
          m.asked ? <AskedQuestionRow key={m.id} asked={m.asked} /> : null
        ) : m.role === 'activity' ? (
          showTools && m.activity ? (
            <ActivityBlock
              key={m.id}
              agent={agent}
              activity={m.activity}
              live={busy && m.id === lastActivityId && m.activity.endedAt === undefined}
              {...(liveStartedAt !== undefined ? { liveStartedAt } : {})}
              {...(m.id === lastActivityId && builder ? { builder } : {})}
              {...(activeAgentInfo?.color ? { color: activeAgentInfo.color } : {})}
            />
          ) : null
        ) : (
          <MobileMessage
            key={m.id}
            msg={m}
            activeAgentColor={activeAgentInfo?.color}
            {...(activeAgentInfo?.icon ? { activeAgentIcon: activeAgentInfo.icon } : {})}
            agentLookup={agentLookup}
            onAbort={onAbort}
            {...(onRecall ? { onRecall } : {})}
          />
        ))}
        {/* Typing-indicator: shown when the server is working but the
            agent hasn't started emitting text yet (model thinking,
            ToolSearch, tool_call still running). Disappears as soon
            as the first chat.delta lands and the streaming bubble
            takes over. Three-dot animation lives in styles.css. */}
        {streaming && !liveActivityShown && !messages.some((m) => m.role === 'agent' && m.streaming) && (
          <div className="msg-row agent" aria-live="polite">
            <div
              className="msg-bubble agent typing-indicator"
              style={
                activeAgentInfo?.color
                  ? {
                      background: `${activeAgentInfo.color}1f`,
                      borderColor: `${activeAgentInfo.color}30`,
                    }
                  : undefined
              }
            >
              <span className="typing-dot" />
              <span className="typing-dot" />
              <span className="typing-dot" />
            </div>
          </div>
        )}
        {/* The open question comes last, right above the input: what is
            written meanwhile stands above it (2026-12-21 report). */}
        {card}
      </div>
      {card && questionAway && (
        <div className="open-question-hint">
          <button type="button" data-testid="open-question-hint" onClick={() => questionRef.current?.scrollIntoView({ block: 'start' })}>
            <span aria-hidden="true">{questionAway === 'above' ? '↑' : '↓'}</span> Open question
          </button>
        </div>
      )}
    </>
  );
}

interface MobileMessageProps {
  msg: ChatMessage;
  activeAgentColor?: string;
  activeAgentIcon?: string;
  agentLookup: ReadonlyMap<string, { color: string; icon?: string }>;
  onAbort: () => void;
  onRecall?: (messageId: string) => void;
}

// One row in the chat scroll. Handles five visual variants:
//   - sentinel divider (centered, system styling, Bell icon)
//   - conversation note (context compacted — same divider, no expand)
//   - peer-agent inbound (right side, sender's color+icon)
//   - user (right side, neutral — same look as before)
//   - assistant (left side, active agent's color+icon)
//   - error (left side, compact danger block — the turn failed;
//     rendered IN the turn so later turns don't shift, 2026-08-28)
// A streaming agent-bubble additionally carries an always-on Stop
// (composer shows a second Stop next to Send — both abort).
function MobileMessage({
  msg,
  activeAgentColor,
  activeAgentIcon,
  agentLookup,
  onAbort,
  onRecall,
}: MobileMessageProps) {
  if (msg.role === 'note') return <ConversationNote text={msg.text} ts={msg.ts} />;
  if (msg.role === 'error') {
    return (
      <div className="msg-row error" role="alert">
        <div className="msg-col">
          <div className="msg-bubble error">
            <span className="msg-error-glyph" aria-hidden="true">⚠</span> {msg.text}
            {msg.mediaNote && (
              <MediaNote images={msg.mediaNote.images} videos={msg.mediaNote.videos} />
            )}
          </div>
          <span className="msg-time">{formatMobileTime(msg.ts)}</span>
        </div>
      </div>
    );
  }
  // System-originated inbound (sentinel fire, tmux/browser/subagent/
  // video wake, late agent answer, voice consult): a centered divider
  // or a quiet note, not a bubble. Which one, and what it says, comes
  // from the ONE table both clients share (web/src/lib/origin.ts),
  // fed by the structured `origin` — with the legacy from_system +
  // text regexes for turns recorded before the server sent origins.
  if (msg.role === 'user') {
    const pres = originPresentation({
      origin: msg.origin,
      fromSystem: msg.fromSystem,
      fromAgent: msg.fromAgent,
      text: msg.text,
    });
    if (pres) {
      return pres.kind === 'voice' ? (
        <VoiceNote pres={pres} ts={msg.ts} />
      ) : (
        <OriginDivider pres={pres} ts={msg.ts} />
      );
    }
  }
  const isPeer = msg.role === 'user' && !!msg.fromAgent;
  const peer = isPeer && msg.fromAgent ? agentLookup.get(msg.fromAgent) : undefined;
  const isAgent = msg.role === 'agent';

  const variant: string = isPeer ? 'peer-agent' : msg.role;
  const bubbleStyle: React.CSSProperties = {};
  if (isPeer && peer) {
    bubbleStyle.background = `${peer.color}1f`;
    bubbleStyle.borderColor = `${peer.color}30`;
  } else if (isAgent && activeAgentColor) {
    bubbleStyle.background = `${activeAgentColor}1f`;
    bubbleStyle.borderColor = `${activeAgentColor}30`;
  }

  const avatarColor = isPeer ? peer?.color : activeAgentColor;
  const avatarIcon = isPeer ? peer?.icon : activeAgentIcon;

  return (
    <div className={`msg-row ${variant}`}>
      {(isPeer || isAgent) && (
        <span
          className="msg-avatar"
          style={
            avatarColor
              ? { background: `linear-gradient(135deg, ${avatarColor}, ${avatarColor}88)` }
              : undefined
          }
        >
          {avatarIcon ?? '🤖'}
        </span>
      )}
      <div className="msg-col">
        <div className={`msg-bubble ${variant}`} style={bubbleStyle}>
          {isAgent && msg.thinking && <ThinkingLine thinking={msg.thinking} hasText={!!msg.text} />}
          {isAgent && !msg.text && msg.mediaNote ? null : isAgent ? (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              rehypePlugins={[rehypeHighlight]}
              components={MARKDOWN_COMPONENTS}
            >
              {msg.text}
            </ReactMarkdown>
          ) : (
            msg.text
          )}
          {isAgent && msg.streaming && <span className="msg-streaming-cursor" />}
          {isAgent && msg.streaming && (
            <button
              type="button"
              className="msg-stop-btn"
              onClick={onAbort}
              aria-label="Stop generating"
              title="Stop generating"
            >
              <StopIcon />
            </button>
          )}
          {isAgent && msg.audio && <PlayAudioButton url={msg.audio.url} />}
          {isAgent && msg.fallback && (
            <span
              className="msg-fallback"
              title={
                msg.fallback.hops && msg.fallback.hops.length > 1
                  ? `Answered by ${msg.fallback.actual} after ${msg.fallback.hops.length} models failed:\n` +
                    msg.fallback.hops.map((h, i) => `${i + 1}. ${h.model}: ${h.reason}`).join('\n')
                  : `Answered by the fallback model ${msg.fallback.actual} — the primary ` +
                    `${msg.fallback.requested} failed before producing anything: ${msg.fallback.reason}`
              }
            >
              ⇄ fallback · {msg.fallback.actual.split('/').pop()}
            </span>
          )}
          {isAgent && msg.mediaNote && (
            <MediaNote images={msg.mediaNote.images} videos={msg.mediaNote.videos} />
          )}
        </div>
        <span className="msg-time">
          {msg.role === 'user' && msg.steer && (
            <span className="msg-queued msg-steer" title={msg.pending ? 'Waiting for the running turn to read it' : 'Read by the running turn'}>
              <span>⚡ {msg.pending ? 'steering…' : 'steered'}</span>
              <span className="msg-queued-sep">·</span>
            </span>
          )}
          {msg.role === 'user' && msg.queued && (
            <span className="msg-queued" title="Waiting for the previous turn to finish">
              <HourglassIcon />
              <span>queued</span>
              {msg.queued.ahead > 1 && <span>· {msg.queued.ahead - 1} ahead</span>}
              <span className="msg-queued-sep">·</span>
            </span>
          )}
          {/* Recall: while the server still holds the message in line it
           *  can be taken back into the composer, edited and re-sent —
           *  Stop only interrupts the RUNNING turn (2026-08-26 ask). */}
          {msg.role === 'user' && msg.queued && !msg.fromAgent && !msg.fromSystem && onRecall && (
            <button
              type="button"
              className="msg-recall-btn"
              onClick={() => onRecall(msg.id)}
              aria-label="Edit queued message"
              title="Take back and edit"
            >
              ↩ edit
            </button>
          )}
          {formatMobileTime(msg.ts)}
        </span>
      </div>
    </div>
  );
}

// Compact reasoning line at the top of an agent bubble — the phone
// version of the web's ThinkingBlock. One row, never a big open box:
//   thinking, no reply text yet — the row plus the LAST line of the
//     reasoning underneath it, muted and ellipsised, so the user sees
//     the model working without the bubble growing on a small screen;
//   thinking, reply text arrived — just the row, pulsing until the
//     thinking final lands;
//   final — just the row. Tap to expand: full text, plain (half-formed
//     markdown mid-stream renders badly), pre-wrap, capped at ~50vh and
//     scrollable, with the server's truncation note when flagged.
// A manual tap wins for the life of the row: `userOpen` starts as null
// ("no opinion") and is never reset by prop updates, so a late final
// does not snap a block the user opened shut.
function ThinkingLine({ thinking, hasText }: { thinking: ThinkingContent; hasText: boolean }) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const streaming = thinking.streaming === true;
  const open = userOpen ?? false;
  const peek = streaming && !hasText && !open ? lastNonEmptyLine(thinking.text) : '';
  // Keep an opened box pinned to the newest line while deltas arrive.
  useEffect(() => {
    if (!open || !streaming) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, streaming, thinking.text]);
  return (
    <div
      className={`thinking-line ${open ? 'open' : ''} ${streaming ? 'streaming' : ''} ${hasText ? 'with-text' : ''}`}
    >
      <button
        type="button"
        className="thinking-head"
        onClick={() => setUserOpen(!open)}
        aria-expanded={open}
        aria-label={open ? 'Hide thinking' : 'Show thinking'}
      >
        <span className="thinking-head-row">
          <span className="thinking-label">🧠 thinking</span>
          {streaming && (
            <span className="thinking-pulse" aria-label="thinking in progress">…</span>
          )}
          <span className="thinking-chevron" aria-hidden="true">
            <ChevronIcon up={open} />
          </span>
        </span>
        {peek && <span className="thinking-peek">{peek}</span>}
      </button>
      {open && (
        <div className="thinking-body" ref={bodyRef}>
          {thinking.text}
          {!streaming && thinking.truncated && (
            <span className="thinking-truncated"> (truncated by the server)</span>
          )}
        </div>
      )}
    </div>
  );
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? '';
    if (line) return line;
  }
  return '';
}

// Inline line-art chevron (lucide path) — mobile bundle keeps the
// "no lucide-react" rule, see MicButton.tsx.
function ChevronIcon({ up }: { up: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {up ? <path d="m18 15-6-6-6 6" /> : <path d="m6 9 6 6 6-6" />}
    </svg>
  );
}

// The PWA deliberately shows no images or video: it is a phone client
// for reading and replying, and the desktop app is where media gets
// looked at. But saying NOTHING would make a turn that produced a
// picture read as "the agent answered without delivering" — so the
// bubble carries one line naming what exists and where to see it.
function MediaNote({ images, videos }: { images: number; videos: number }) {
  const parts: string[] = [];
  if (images > 0) parts.push(images === 1 ? '1 image' : `${images} images`);
  if (videos > 0) parts.push(videos === 1 ? '1 video' : `${videos} videos`);
  if (parts.length === 0) return null;
  return <div className="msg-media-note">{parts.join(' · ')} · open in the web app</div>;
}

// Inline line-art Hourglass — path copied from lucide-react so the
// mobile bundle keeps the "no lucide-react" rule (see MicButton.tsx).
// Same visual language as the Sentinel Bell on web; gray stroke,
// no fill. 12×12 at the timestamp baseline.
function HourglassIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 22h14" />
      <path d="M5 2h14" />
      <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
      <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
    </svg>
  );
}

// Inline line-art Stop (filled square). Used by the always-on Stop
// button on a streaming agent bubble. Filled because "stop" needs a
// solid visual hit-target on touch; outline would read as decorative.
function StopIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

// Centered system divider for every system-originated inbound —
// sentinel fire, tmux wake, browser hand-back, subagent finished,
// agent answer, video ready. Same visual language as the web's
// OriginDivider: a thin rule with glyph + label + detail + time. No
// bubble, since this wasn't sent by a person or an agent. The glyph,
// label and subtitle come from the shared presentation table, so a
// new origin kind is a table row on both surfaces at once.
//
// One line by default; a tap opens the full wake text underneath.
function OriginDivider({ pres, ts }: { pres: OriginPresentation; ts: number }) {
  const [expanded, setExpanded] = useState(false);
  const time = formatMobileTime(ts);
  const canExpand = pres.body.length > 0;
  return (
    <div className="sentinel-wrap">
      <div
        className={`sentinel-divider ${canExpand ? 'expandable' : ''}`}
        aria-label={pres.ariaLabel}
        {...(canExpand
          ? {
              role: 'button',
              tabIndex: 0,
              'aria-expanded': expanded,
              onClick: () => setExpanded((v) => !v),
            }
          : {})}
      >
        <span className="sentinel-rule" />
        <span className="sentinel-body">
          <span className="sentinel-icon" aria-hidden="true">{pres.glyph}</span>
          <span className="sentinel-label">{pres.label}</span>
          {pres.subtitle && (
            <>
              <span className="sentinel-sep">·</span>
              <span className="sentinel-name">{pres.subtitle}</span>
            </>
          )}
          <span className="sentinel-sep">·</span>
          <span className="sentinel-time">{time}</span>
          {canExpand && (
            <span className="sentinel-chevron" aria-hidden="true">{expanded ? '▴' : '▾'}</span>
          )}
        </span>
        <span className="sentinel-rule" />
      </div>
      {expanded && <pre className="sentinel-full">{pres.body}</pre>}
    </div>
  );
}

// A line about the conversation itself (today: the history was
// compacted). Same thin divider as a wake, without the expand — the
// sentence is the whole content, so it wraps instead.
function ConversationNote({ text, ts }: { text: string; ts: number }) {
  return (
    <div className="sentinel-wrap">
      <div className="sentinel-divider conversation-note" aria-label={text}>
        <span className="sentinel-rule" />
        <span className="sentinel-body">
          <span className="sentinel-icon" aria-hidden="true">◌</span>
          <span className="sentinel-label">{text}</span>
          <span className="sentinel-sep">·</span>
          <span className="sentinel-time">{formatMobileTime(ts)}</span>
        </span>
        <span className="sentinel-rule" />
      </div>
    </div>
  );
}

// A question the agent's own voice channel asked while the user was on
// a call. Not a peer agent, not the user typing — a quiet wrapping
// block (the desktop's .voice-note), because a consult can run to 700
// characters and a one-line divider cannot hold that.
function VoiceNote({ pres, ts }: { pres: OriginPresentation; ts: number }) {
  return (
    <div className="voice-note" aria-label={pres.ariaLabel}>
      <div className="voice-note-head">
        <span className="sentinel-icon" aria-hidden="true">{pres.glyph}</span>
        <span className="voice-note-label">{pres.label}</span>
        <span className="voice-note-time">{formatMobileTime(ts)}</span>
      </div>
      <div className="voice-note-body">{pres.body}</div>
    </div>
  );
}

function formatMobileTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const dd = String(d.getDate()).padStart(2, '0');
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mo}. ${hh}:${mm}`;
}

// Per-bubble Play-button for agent turns that have a server-generated
// TTS audio artifact attached. Tappable to replay; tap again to stop.
function PlayAudioButton({ url }: { url: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  function onClick() {
    if (playing && audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      setPlaying(false);
      return;
    }
    const audio = new Audio(url);
    audioRef.current = audio;
    audio.onended = () => {
      setPlaying(false);
      audioRef.current = null;
    };
    audio.onerror = () => {
      setPlaying(false);
      audioRef.current = null;
    };
    audio.play().then(
      () => setPlaying(true),
      () => setPlaying(false),
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={playing ? 'Stop' : 'Play voice reply'}
      style={{
        marginTop: 6,
        background: 'transparent',
        border: '1px solid var(--border-2, #444)',
        borderRadius: 4,
        color: 'var(--text-2, #888)',
        cursor: 'pointer',
        fontSize: 12,
        padding: '4px 10px',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
      }}
    >
      <span aria-hidden="true">{playing ? '⏸' : '▶'}</span>
      <span>{playing ? 'Stop' : 'Play'}</span>
    </button>
  );
}

/** The notes recalled for a turn: how many, the best score, the first
 *  few references; a tap shows the text the agent was given. */
function MemoryLine({ memory }: { memory: NonNullable<ChatMessage['memory']> }) {
  const [open, setOpen] = useState(false);
  const shown = memory.refs.slice(0, 3);
  const more = memory.refs.length - shown.length;
  return (
    <div className="memory-line">
      <button type="button" className="memory-line-head" onClick={() => memory.fullText && setOpen((v) => !v)} aria-expanded={open}>
        <span className="memory-line-title">memory · {memory.count} note{memory.count === 1 ? '' : 's'}</span>
        {typeof memory.topScore === 'number' && <span className="memory-line-dim">top {memory.topScore.toFixed(2)}</span>}
        {shown.map((r) => <span key={r} className="memory-line-ref">{r}</span>)}
        {more > 0 && <span className="memory-line-dim">+{more} more</span>}
        {memory.fullText && <span className="memory-line-dim memory-line-toggle">{open ? 'hide' : 'show'}</span>}
      </button>
      {open && memory.fullText && <pre className="memory-line-text">{memory.fullText}</pre>}
    </div>
  );
}

/** A question the agent asked (ask_user), as it stays in the conversation
 *  once its card is answered: question, details and options, read-only.
 *  The answer is the person's message after it. */
function AskedQuestionRow({ asked }: { asked: AskedQuestion }) {
  return (
    <div className="asked-question" data-testid="asked-question">
      <div className="asked-question-head">{asked.header ?? 'Question'}</div>
      <div className="question-card-text">{asked.question}</div>
      {asked.details && (
        <div className="question-card-details">
          <ReactMarkdown remarkPlugins={ASKED_REMARK_PLUGINS}>{asked.details}</ReactMarkdown>
        </div>
      )}
      {asked.options.length > 0 && (
        <ul className="asked-question-options">
          {asked.options.map((o) => (
            <li key={o.label}>
              <strong>{o.label}</strong>
              {o.description && <span className="asked-question-desc"> · {o.description}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
