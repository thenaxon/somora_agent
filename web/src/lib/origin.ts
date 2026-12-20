// One presentation table for system-originated inbounds.
//
// A user_message that no person and no peer agent wrote — a sentinel
// fire, a tmux wake, a browser hand-back, a voice consult, a late
// agent answer, a finished sub-agent, a rendered video — renders as a
// divider, not a bubble. This table says which glyph, label and
// subtitle each kind gets; the components in web (MessageItem) and
// web-mobile (ChatArea) only draw what it returns. Adding a kind is a
// row here, not a seventh hand-written component.
//
// Shared by both clients: web-mobile imports this file directly
// (../../../web/src/lib/origin.ts). Pure — no React, no DOM.
//
// Source of truth is `origin` (structured, since 2026-09-13). Turns
// recorded before that carry only `from_system`, and the subtitle then
// comes from the regexes the old dividers used over the message text.

import type { FromSystem, TurnOrigin } from '../types/origin';

/** The divider row a message maps to. `subagent` here is the WAKE
 *  ("your sub-agent finished"), not a sub-agent's own session. */
export type OriginRowKind = 'sentinel' | 'tmux' | 'browser' | 'voice' | 'a2a' | 'subagent' | 'job' | 'command' | 'system' | 'peer' | 'card';

export interface OriginPresentation {
  /** Which row matched — components pick their icon set by this. */
  kind: OriginRowKind;
  /** Emoji fallback glyph (mobile draws it as-is; web maps kind → lucide). */
  glyph: string;
  /** Short label: "sentinel", "tmux", "agent answer", … */
  label: string;
  /** One-line detail next to the label; may be empty. */
  subtitle: string;
  /** Small secondary detail (a call id, a task id) — optional. */
  detail?: string;
  /** Accessible name for the divider element. */
  ariaLabel: string;
  /** The message text with the `[marker]` lead-in stripped — what a
   *  reader wants when expanding the divider. */
  body: string;
}

export interface OriginPresentationInput {
  origin?: TurnOrigin | undefined;
  fromSystem?: string | undefined;
  fromAgent?: string | undefined;
  text: string;
}

const VOICE_SUBTITLE_CHARS = 80;

/** Strip the `[sentinel trigger fired]`-style lead-in the server writes
 *  for the model; it is scaffolding, not something a reader needs. */
export function stripOriginMarker(text: string): string {
  return text.replace(/^\[[^\]]*\]\s*/, '').trim();
}

/** Browser view id → the name a person knows: `agent:nova` → `nova`,
 *  `profile:work` → `profile work`. */
function browserViewName(viewId: string): string {
  return viewId.replace(/^agent:/, '').replace(/^profile:/, 'profile ');
}

// --- legacy text regexes (turns without `origin`) -------------------

/** `[Sentinel trigger fired]\ntrigger_id: …\nname: <name>` → name. */
export function sentinelNameFromText(text: string): string {
  return text.match(/^name:\s*(.+)$/im)?.[1]?.trim() ?? '';
}

/** `[tmux attention] Session '<name>' (…` → name. */
export function tmuxSessionFromText(text: string): string {
  return text.match(/Session '([^']+)'/)?.[1] ?? '';
}

/** `[browser] … browser 'agent:nova' …` → `nova`. */
export function browserNameFromText(text: string): string {
  return browserViewName(text.match(/browser '([^']+)'/)?.[1] ?? '');
}

/** `[subagent attention] Task 'task_x' …` → task_x. */
export function subagentTaskFromText(text: string): string {
  return text.match(/Task '([^']+)'/)?.[1] ?? '';
}

/** `[agent answer] <agent> has answered …` → agent. */
export function agentAnswerWhoFromText(text: string): string {
  return /^\[agent answer\]\s*(\w+)/.exec(text)?.[1] ?? '';
}

/** The `[video]` wake in a few words: `ready · <file name>` or
 *  `failed · <model>` — the full path and prompt stay in the body a
 *  click opens (a whole path pushed the divider past a phone's width,
 *  2026-10-13). Any other first line is returned as it is. */
export function videoLineFromText(text: string): string {
  const line = stripOriginMarker(text).split('\n')[0]?.trim() ?? '';
  const ready = /^Your render is ready:\s*(\S+)/.exec(line);
  if (ready) return `ready · ${ready[1]!.split('/').pop()}`;
  const failed = /^The render you started \(([^,]+),/.exec(line);
  if (failed && /\bfailed\b/.test(line)) return `failed · ${failed[1]!.trim()}`;
  return line;
}

/** `about: job` is a finished video, or a background command of the
 *  agent: told apart by the id (the server's `job_<ms>_<4>`; a video has
 *  another form). Also in front of it: `wake-`, the turn about it. */
export function isCommandJob(id: string | undefined): boolean {
  return /^(?:wake-)?job_\d{10,}_[a-z0-9]{4}$/.test(id ?? '');
}

/** `[background job] "npm test" failed after 3 min (exit code 1). Job …`
 *  → `npm test · failed after 3 min`. */
export function commandLineFromText(text: string): string {
  const line = stripOriginMarker(text).split('\n')[0]?.trim() ?? '';
  const m = /^"(.*)"(?: on (\S+))? ((?:finished|failed) after [^(]+|is gone)/.exec(line);
  return m ? `${m[1]}${m[2] ? ` on ${m[2]}` : ''} · ${m[3]!.trim()}` : line;
}

/** `[system: restart] …` → `restart`. */
export function systemCauseFromText(text: string): string {
  return text.match(/^\[system:\s*([^\]]+)\]/)?.[1]?.trim() ?? '';
}

// --- the table ------------------------------------------------------

/** Which divider row a `from_system` word selects. */
function rowFromLegacy(fromSystem: string | undefined): OriginRowKind | null {
  switch (fromSystem) {
    case 'sentinel':
    case 'tmux':
    case 'browser':
    case 'voice':
    case 'a2a':
    case 'subagent':
    case 'job':
    case 'system':
    case 'peer':
    case 'card':
      return fromSystem;
    default:
      return null;
  }
}

/** Which divider row a structured origin selects. Human, peer-agent
 *  and a sub-agent's own brief are bubbles, not dividers → null. */
function rowFromOrigin(origin: TurnOrigin): OriginRowKind | null {
  switch (origin.kind) {
    case 'sentinel':
    case 'tmux':
    case 'browser':
    case 'voice':
      return origin.kind;
    case 'wake':
      return isCommandJob(origin.ref) && origin.about === 'job' ? 'command' : origin.about;
    case 'peer':
      return 'peer';
    case 'card':
      return 'card';
    default:
      return null;
  }
}

/**
 * Glyph, label and subtitle for a system-originated inbound, or null
 * when the message is a normal bubble (a person, a peer agent, a
 * sub-agent's own brief).
 *
 * `origin` wins when present; `fromSystem` is the fallback for turns
 * recorded before the server sent origins. A message from a peer
 * agent (`fromAgent`) is never a divider, whatever else it carries.
 */
export function originPresentation(msg: OriginPresentationInput): OriginPresentation | null {
  if (msg.fromAgent) return null;
  const origin = msg.origin;
  const kind = origin ? rowFromOrigin(origin) : rowFromLegacy(msg.fromSystem);
  if (!kind) return null;
  const text = msg.text ?? '';
  const body = stripOriginMarker(text);

  switch (kind) {
    case 'sentinel':
      // The origin names the trigger since 2026-09-13; older turns carry
      // the name on the prompt's `name:` line.
      return {
        kind,
        glyph: '🔔',
        label: 'Sentinel',
        subtitle: (origin?.kind === 'sentinel' && origin.triggerName) || sentinelNameFromText(text),
        ...(origin?.kind === 'sentinel' ? { detail: origin.triggerId } : {}),
        ariaLabel: 'Sentinel trigger',
        body,
      };
    case 'tmux': {
      const subtitle =
        origin?.kind === 'tmux'
          ? origin.tmuxSession + (origin.tmuxKind ? ` · ${origin.tmuxKind}` : '')
          : tmuxSessionFromText(text);
      return { kind, glyph: '🖥', label: 'tmux', subtitle, ariaLabel: 'tmux attention wake', body };
    }
    case 'browser': {
      let subtitle: string;
      if (origin?.kind === 'browser') {
        const name = browserViewName(origin.viewId);
        const cause = origin.cause === 'activity' ? 'activity' : 'handed back';
        subtitle = name ? `${name} · ${cause}` : cause;
      } else {
        const name = browserNameFromText(text);
        // Old texts: a handoff id in the prompt means the person handed
        // it back on request; otherwise they took over and did things.
        const cause = /handoff [a-z0-9]/i.test(text) ? 'handed back' : 'handed back after your changes';
        subtitle = name ? `${name} · ${cause}` : cause;
      }
      return { kind, glyph: '🌐', label: 'browser', subtitle, ariaLabel: 'browser hand-back wake', body };
    }
    case 'voice':
      return {
        kind,
        glyph: '🎙',
        label: 'voice',
        subtitle: body.length > VOICE_SUBTITLE_CHARS ? `${body.slice(0, VOICE_SUBTITLE_CHARS)}…` : body,
        ...(origin?.kind === 'voice' ? { detail: origin.consultId } : {}),
        ariaLabel: 'voice channel question',
        body,
      };
    case 'a2a':
      return {
        kind,
        glyph: '↩',
        label: 'agent answer',
        subtitle: agentAnswerWhoFromText(text),
        ...(origin?.kind === 'wake' ? { detail: origin.ref } : {}),
        ariaLabel: 'answer from an agent you asked',
        body,
      };
    case 'peer':
      // A task another agent system sent over A2A (docs/a2a.md).
      return {
        kind,
        glyph: '⇄',
        label: 'A2A task',
        subtitle: origin?.kind === 'peer' ? `from ${origin.peer}` : 'from another system',
        ...(origin?.kind === 'peer' ? { detail: origin.taskId } : {}),
        ariaLabel: 'task from another agent system',
        body,
      };
    case 'card':
      // The order of a started card: `[card HC-12 · round 2] …`.
      return {
        kind,
        glyph: '🗂',
        label: 'card',
        subtitle: origin?.kind === 'card' ? `${origin.cardId} · round ${origin.round}` : (text.match(/^\[card ([^\]]+)\]/)?.[1] ?? ''),
        ...(origin?.kind === 'card' ? { detail: origin.project } : {}),
        ariaLabel: 'card started',
        body,
      };
    case 'subagent':
      return {
        kind,
        glyph: '🤖',
        label: 'subagent',
        subtitle: origin?.kind === 'wake' && origin.ref ? origin.ref : subagentTaskFromText(text),
        ariaLabel: 'subagent finished',
        body,
      };
    case 'job':
      return {
        kind,
        glyph: '🎬',
        label: 'video',
        subtitle: videoLineFromText(text),
        ...(origin?.kind === 'wake' ? { detail: origin.ref } : {}),
        ariaLabel: 'video render finished',
        body,
      };
    case 'command':
      return {
        kind,
        glyph: '🏁',
        label: 'background job',
        subtitle: commandLineFromText(text),
        ...(origin?.kind === 'wake' ? { detail: origin.ref } : {}),
        ariaLabel: 'background job ended',
        body,
      };
    case 'system':
      // somora itself speaking. The occasion (`restart`) comes from the
      // origin, else from the `[system: restart]` lead-in.
      return {
        kind,
        glyph: '⚙',
        label: 'system',
        subtitle: (origin?.kind === 'wake' && origin.cause) || systemCauseFromText(text),
        ariaLabel: 'message from somora itself',
        body,
      };
  }
}

/** Every legacy `from_system` word, for type widening at the edges. */
export const FROM_SYSTEM_VALUES: readonly FromSystem[] = [
  'sentinel',
  'tmux',
  'subagent',
  'job',
  'browser',
  'voice',
  'a2a',
  'system',
  'peer',
  'card',
];

// --- the work queue (GET …/work) --------------------------------------
//
// The same table, read from the other side: not "what arrived" but
// "what waits, runs, or is about to arrive". `kind` is the ledger
// item's origin kind; a `wake` carries `about`. Both clients draw the
// queue badge, popover and sheet from these three helpers only.

/** Which lucide icon web picks for a queue row; mobile draws `glyph`. */
export type WorkIconKey = OriginRowKind | 'human' | 'agent';

export interface WorkGlyphLabel {
  glyph: string;
  label: string;
  icon: WorkIconKey;
}

/** Glyph + label for one queue entry by its origin kind (and `about`
 *  for a wake). Unknown kinds fall back to the kind word itself so a
 *  new server kind still renders instead of crashing the popover. */
export function originGlyphLabel(kind: string, about?: string, id?: string): WorkGlyphLabel {
  switch (kind) {
    case 'human':
      return { glyph: '💬', label: 'message', icon: 'human' };
    case 'agent':
      return { glyph: '📨', label: 'agent ask', icon: 'agent' };
    case 'subagent':
      return { glyph: '🤖', label: 'sub-agent', icon: 'subagent' };
    case 'sentinel':
      return { glyph: '🔔', label: 'sentinel', icon: 'sentinel' };
    case 'tmux':
      return { glyph: '🖥', label: 'tmux', icon: 'tmux' };
    case 'browser':
      return { glyph: '🌐', label: 'browser', icon: 'browser' };
    case 'voice':
      return { glyph: '🎙', label: 'voice', icon: 'voice' };
    case 'peer':
      return { glyph: '⇄', label: 'A2A task', icon: 'peer' };
    case 'card':
      return { glyph: '🗂', label: 'card', icon: 'card' };
    case 'wake':
      switch (about) {
        case 'a2a':
          return { glyph: '↩', label: 'agent answer', icon: 'a2a' };
        case 'subagent':
          return { glyph: '🤖', label: 'sub-agent result', icon: 'subagent' };
        case 'job':
          if (isCommandJob(id)) return { glyph: '🏁', label: 'background job', icon: 'command' };
          return { glyph: '🎬', label: 'video', icon: 'job' };
        case 'system':
          return { glyph: '⚙', label: 'system', icon: 'system' };
        default:
          return { glyph: '↩', label: 'wake', icon: 'a2a' };
      }
    default:
      return { glyph: '•', label: kind || 'unknown', icon: 'human' };
  }
}

/** Who asked for a queue entry, as the `/work` route reports it. */
export type WorkRequester = { agent: string; session: string } | { human: true } | { voiceCall: string };

/** "you" / "voice" / "from bea" — the requester column of a row. */
export function workRequesterLabel(requester: WorkRequester | undefined): string {
  if (!requester) return '';
  if ('human' in requester) return 'you';
  if ('voiceCall' in requester) return 'voice';
  return `from ${requester.agent}`;
}

/** The one-liner of the Arriving section: what is on its way back to
 *  this session. `target` is where the work ran (the agent asked, the
 *  sub-agent's own session, the video job). */
export function workArrivingLabel(about: string | undefined, target: { agent: string } | undefined, id?: string): string {
  switch (about) {
    case 'a2a':
      return target ? `answer from ${target.agent} arriving` : 'agent answer arriving';
    case 'subagent':
      return 'sub-agent result arriving';
    case 'job':
      return isCommandJob(id) ? 'end of a background job arriving' : 'video arriving';
    case 'system':
      return 'system message arriving';
    default:
      return 'result arriving';
  }
}

/** `12s`, `3m 05s`, `2h 14m` — a wait or run time. Negative or
 *  missing input reads as `0s`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/** The badge text: `waiting 3 · running · 1 arriving · 2 sub-agents`,
 *  or '' when there is nothing to say — the badge then hides. */
export function workBadgeText(counts: {
  waiting: number;
  running: boolean;
  arriving: number;
  subagents: number;
  asks: number;
}): string {
  const parts: string[] = [];
  if (counts.waiting > 0) parts.push(`waiting ${counts.waiting}`);
  if (counts.running) parts.push('running');
  if (counts.arriving > 0) parts.push(`${counts.arriving} arriving`);
  if (counts.subagents > 0) parts.push(counts.subagents === 1 ? '1 sub-agent' : `${counts.subagents} sub-agents`);
  if (counts.asks > 0) parts.push(counts.asks === 1 ? '1 ask' : `${counts.asks} asks`);
  return parts.join(' · ');
}
