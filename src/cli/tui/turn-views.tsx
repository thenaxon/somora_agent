// One component per Turn-kind. Kept dumb — no state, no fetches, just
// rendering.
//
// Color palette (chosen for readability on dark AND light terminals):
//   user role tag:    green
//   agent role tag:   cyan bold
//   tool ▸:           blue + bold
//   tool result ↳:    gray (a real color, NOT dimColor — dimColor is
//                     near-invisible on dark backgrounds)
//   tool error:       red bold
//   memory ◇:         magenta bold (no dim)
//   thinking 🧠:      gray, indented (same tone as tool results)
//   system info:      gray
//   system warn:      yellow
//   system error:     red bold

import { sessionSlugOf } from '../../engine/a2a.ts';
import { Box, Text } from 'ink';
import type { FromSystemKind, Turn, TurnOrigin } from './types.ts';
import { renderInline } from './markdown.tsx';
import { BANNER_HEX } from '../banner.ts';
import { THINKING_MAX_LINES, capLines, hiddenLinesMarker } from './thinking-text.ts';
import { classifyReply, type BlockRow } from './blocks.ts';

export interface VerboseFlags {
  tools: boolean;
  memory: boolean;
}

export function TurnView({
  turn,
  agentName,
  agentIcon,
  verbose,
}: {
  turn: Turn;
  agentName: string;
  agentIcon: string;
  verbose: VerboseFlags;
}) {
  switch (turn.kind) {
    case 'user':
      return (
        <UserTurn
          text={turn.text}
          {...(turn.fromAgent ? { fromAgent: turn.fromAgent } : {})}
          {...(turn.fromSession ? { fromSession: turn.fromSession } : {})}
          {...(turn.fromSystem ? { fromSystem: turn.fromSystem } : {})}
          {...(turn.origin ? { origin: turn.origin } : {})}
        />
      );
    case 'agent':
      if (turn.row) {
        return turn.cont ? (
          <Box paddingLeft={2}>
            <BlockRowView row={turn.row} />
          </Box>
        ) : (
          <Box marginTop={1} flexDirection="column">
            <Text color="cyan" bold>
              {agentIcon ? `${agentIcon} ${agentName}` : agentName}
            </Text>
            <Box paddingLeft={2}>
              <BlockRowView row={turn.row} />
            </Box>
          </Box>
        );
      }
      return turn.cont ? <AgentBody text={turn.text} /> : <AgentTurn text={turn.text} agentName={agentName} agentIcon={agentIcon} />;
    case 'thinking':
      return <ThinkingTurn text={turn.text} truncated={turn.truncated === true} />;
    case 'tool':
      return <ToolEvent {...turn} verbose={verbose.tools} />;
    case 'engine_meta':
      return (
        <EngineMetaEvent
          engine={turn.engine}
          label={turn.label}
          {...(turn.summary ? { summary: turn.summary } : {})}
          {...(turn.details ? { details: turn.details } : {})}
          verbose={verbose.tools}
        />
      );
    case 'memory':
      return (
        <MemoryEvent
          count={turn.count}
          topScore={turn.topScore}
          refs={turn.refs}
          fullText={turn.fullText}
          verbose={verbose.memory}
        />
      );
    case 'media':
      return <MediaNotice items={turn.items} />;
    case 'system':
      return <SystemNotice text={turn.text} tone={turn.tone} />;
    case 'banner':
      return <Banner lines={turn.lines} tagline={turn.tagline} hint={turn.hint} />;
    case 'line':
      return (
        <Box paddingLeft={turn.indent}>
          <Text {...(turn.color ? { color: turn.color } : {})} bold={turn.bold === true}>
            {turn.text.length > 0 ? turn.text : ' '}
          </Text>
        </Box>
      );
  }
}

function Banner({ lines, tagline, hint }: { lines: readonly string[]; tagline: string; hint: string }) {
  return (
    <Box flexDirection="column" marginTop={1} marginBottom={1} paddingLeft={2}>
      {lines.map((l, i) => (
        <Text key={i} color={BANNER_HEX} wrap="truncate">
          {l}
        </Text>
      ))}
      <Text>{tagline}</Text>
      <Text color="gray">{hint}</Text>
    </Box>
  );
}

function UserTurn({
  text,
  fromAgent,
  fromSession,
  fromSystem,
  origin,
}: {
  text: string;
  fromAgent?: string;
  fromSession?: string;
  fromSystem?: FromSystemKind;
  origin?: TurnOrigin;
}) {
  // System inbound (sentinel trigger / tmux attention wake / …):
  // synthesized, not a real user message. Render as a one-line system
  // notice with a glyph + context so it's clearly distinguishable from
  // human and peer-agent turns in scrollback.
  const notice = systemNoticeOf(text, fromSystem, origin);
  if (notice) {
    const { label, name } = notice;
    return (
      <Box marginTop={1}>
        <Text color="gray" bold>
          {label}
        </Text>
        {name ? (
          <>
            <Text color="gray"> · </Text>
            <Text color="gray">{name}</Text>
          </>
        ) : null}
      </Box>
    );
  }
  // A2A inbound (fromAgent set) renders with the sender's name as a
  // cyan tag and a "↬" arrow so it's visually distinct from a turn the
  // local human just typed. Same line height, similar weight — keeps
  // scrollback rhythm intact.
  if (fromAgent) {
    // Sender from a non-main session shows as `↬ nova/craftbox`
    // so mis-routed project traffic is visible in scrollback; main
    // stays the plain `↬ nova` it always was.
    const slug = fromSession ? sessionSlugOf(fromSession) : undefined;
    const tag = `↬ ${fromAgent}${slug && slug !== 'main' ? `/${slug}` : ''}`.padEnd(6, ' ');
    // The tag must not give way to a long message: Ink lays the row out
    // as a flex line and shrank "↬ bea" to "↬ lis" beside a follow-up
    // (the operator, 2026-09-13). The name keeps its width; the text wraps.
    return (
      <Box marginTop={1}>
        <Box flexShrink={0} marginRight={1}>
          <Text color="cyan" bold>
            {tag}
          </Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <Text>{text}</Text>
        </Box>
      </Box>
    );
  }
  return (
    <Box marginTop={1}>
      <Box flexShrink={0}>
        <Text color="green" bold>
          {'user  '}
        </Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text>{text}</Text>
      </Box>
    </Box>
  );
}

// Glyph + label per system-inbound kind. The legacy `from_system` word
// and the structured `origin` name the same kinds; `wake` origins map
// onto their `about` word (a2a / subagent / job) exactly like the
// server derives from_system from them.
export const SYSTEM_LABELS: Record<FromSystemKind, string> = {
  sentinel: '🔔 sentinel',
  subagent: '🤖 subagent',
  browser: '🌐 browser',
  voice: '🎙  voice',
  a2a: '↩  agent answer',
  tmux: '🖥  tmux',
  job: '🎬 video',
  system: '⚙  system',
  peer: '⇄  A2A task',
  card: '🗂  card',
};

/** `job` is also the end of a background command of the agent. */
const COMMAND_MARKER = '[background job]';
export const COMMAND_LABEL = '🏁 background job';
export const isCommandJob = (id: string | null | undefined): boolean => /^(?:wake-)?job_\d{10,}_[a-z0-9]{4}$/.test(id ?? '');

function fromSystemOfOrigin(origin: TurnOrigin): FromSystemKind | undefined {
  switch (origin.kind) {
    case 'sentinel':
    case 'tmux':
    case 'browser':
    case 'voice':
      return origin.kind;
    case 'wake':
      return origin.about;
    case 'peer':
      return 'peer';
    case 'card':
      return 'card';
    default:
      return undefined;
  }
}

// One-line context next to the glyph. Prefers the ids the structured
// origin carries; falls back to the regex-over-prompt-text summaries
// for turns stored before `origin` existed.
export function systemNoticeOf(
  text: string,
  fromSystem: FromSystemKind | undefined,
  origin: TurnOrigin | undefined,
): { label: string; name: string } | null {
  const kind = (origin && fromSystemOfOrigin(origin)) ?? fromSystem;
  if (!kind) return null;
  const label = SYSTEM_LABELS[kind];
  switch (kind) {
    case 'sentinel':
      return { label, name: (origin?.kind === 'sentinel' && origin.triggerName) || summarizeSentinelTriggerText(text) };
    case 'tmux':
      return {
        label,
        name: origin?.kind === 'tmux' ? origin.tmuxSession : summarizeTmuxWakeText(text),
      };
    case 'browser': {
      if (origin?.kind === 'browser') {
        const view = origin.viewId.replace(/^agent:/, '');
        return { label, name: `${view} · ${origin.cause === 'handoff' ? 'handed back' : 'activity'}` };
      }
      const view = (text.match(/browser '([^']+)'/)?.[1] ?? '').replace(/^agent:/, '');
      return { label, name: `${view} · handed back` };
    }
    case 'voice':
      return { label, name: text.replace(/^\[[^\]]*\]\s*/, '').slice(0, 80) };
    case 'a2a':
      return { label, name: text.match(/^\[agent answer\]\s*(\w+)/)?.[1] ?? 'answered' };
    case 'subagent':
      return {
        label,
        name:
          (origin?.kind === 'wake' ? origin.ref : undefined) ??
          text.match(/Task '([^']+)'/)?.[1] ??
          '',
      };
    case 'job':
      return text.startsWith(COMMAND_MARKER) ? { label: COMMAND_LABEL, name: (text.split('\n', 1)[0] ?? '').slice(COMMAND_MARKER.length).trim() } : { label, name: summarizeVideoWakeText(text) };
    case 'peer':
      return { label, name: origin?.kind === 'peer' ? `from ${origin.peer}` : 'from another system' };
    case 'card':
      return {
        label,
        name: origin?.kind === 'card' ? `${origin.cardId} · round ${origin.round}` : text.match(/^\[card ([^\]]+)\]/)?.[1] ?? '',
      };
    case 'system':
      // The occasion in a word: from the origin, else from the
      // `[system: restart]` lead-in of the text.
      return { label, name: (origin?.kind === 'wake' && origin.cause) || text.match(/^\[system:\s*([^\]]+)\]/)?.[1]?.trim() || '' };
  }
}

// First line of the videogen wake prompt without its `[video]` marker
// (`[video] Your render is ready: <path>` / `[video] The render you
// started (…) failed: …`).
function summarizeVideoWakeText(text: string): string {
  const firstLine = text.split('\n', 1)[0] ?? '';
  return firstLine.replace(/^\[video\]\s*/, '').trim();
}

// Pulls the trigger name out of the dispatcher's `buildFirePrompt`
// header block so the TUI can show one-line context next to the
// 🔔 marker instead of dumping the whole [Sentinel trigger fired]…
// block into scrollback.
function summarizeSentinelTriggerText(text: string): string {
  const match = text.match(/^name:\s*(.+)$/im);
  if (match && match[1]) return match[1].trim();
  return '';
}

// Pulls the tmux session name out of the attention-wake prompt
// (`[tmux attention] Session '<name>' (…`).
function summarizeTmuxWakeText(text: string): string {
  const match = text.match(/Session '([^']+)'/);
  if (match && match[1]) return match[1];
  return '';
}

function AgentTurn({
  text,
  agentName,
  agentIcon,
}: {
  text: string;
  agentName: string;
  agentIcon: string;
}) {
  const tag = agentIcon ? `${agentIcon} ${agentName}` : agentName;
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color="cyan" bold>
        {tag}
      </Text>
      <AgentBody text={text} />
    </Box>
  );
}

// Tag on its own row, body indented 2 spaces uniformly. Each line is its
// own Text element so paragraph breaks (empty lines) remain visible and
// inline markdown gets per-line rendering.
export function AgentBody({ text }: { text: string }) {
  const rows = classifyReply(text.split('\n'));
  return (
    <Box paddingLeft={2} flexDirection="column">
      {rows.map((row, i) => (
        <BlockRowView key={i} row={row} />
      ))}
    </Box>
  );
}

/**
 * One row of a reply's block markdown (blocks.ts): code in a gutter, a
 * heading in bold, a list item with its marker, a quote with a bar, a
 * table row aligned and cut at the edge. A `more` row is a wrapped piece
 * of the row before it and keeps its indent.
 */
export function BlockRowView({ row }: { row: BlockRow & { more?: boolean } }) {
  switch (row.kind) {
    case 'blank':
      return <Text> </Text>;
    case 'text':
      return <Text>{row.text.length > 0 ? renderInline(row.text) : ' '}</Text>;
    case 'heading':
      return (
        <Text bold color={row.level <= 2 ? 'whiteBright' : undefined} underline={row.level === 1 && !row.more}>
          {renderInline(row.text)}
        </Text>
      );
    case 'bullet':
      return (
        <Text>
          {' '.repeat(row.indent)}
          <Text color="cyan">{row.more ? ' '.repeat(row.marker.length) : row.marker}</Text> {renderInline(row.text)}
        </Text>
      );
    case 'quote':
      return (
        <Text color="gray">
          │ <Text italic>{renderInline(row.text)}</Text>
        </Text>
      );
    case 'rule':
      return <Text color="gray">{'─'.repeat(32)}</Text>;
    case 'fence':
      return <Text color="gray">{row.open ? `┌─${row.lang ? ` ${row.lang}` : ''}` : '└─'}</Text>;
    case 'code':
      return (
        <Text>
          <Text color="gray">│ </Text>
          <Text color="yellow">{row.text.length > 0 ? row.text : ' '}</Text>
        </Text>
      );
    case 'table':
      return (
        <Text wrap="truncate-end" bold={row.head}>
          {row.text}
        </Text>
      );
    case 'table-rule':
      return (
        <Text wrap="truncate-end" color="gray">
          {row.text}
        </Text>
      );
  }
}

// The model's thinking content for the turn that follows (only
// appended when /verbose thinking is on). Gray + indented like a tool
// result so it reads as "internals", not as the reply. Capped at
// THINKING_MAX_LINES with a `… (+N lines)` marker so a multi-thousand-
// line reasoning dump cannot flood the scrollback. Ink wraps each
// line to the terminal width; no horizontal overflow.
export function ThinkingTurn({ text, truncated }: { text: string; truncated: boolean }) {
  const { lines, hidden } = capLines(text, THINKING_MAX_LINES);
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color="gray" bold>
        🧠 thinking{truncated ? ' (truncated)' : ''}
      </Text>
      <Box paddingLeft={2} flexDirection="column">
        {lines.map((line, i) => (
          <Text key={i} color="gray">
            {line.length > 0 ? line : ' '}
          </Text>
        ))}
        {hidden > 0 ? <Text color="gray">{hiddenLinesMarker(hidden)}</Text> : null}
      </Box>
    </Box>
  );
}

function ToolEvent({
  tool,
  phase,
  summary,
  error,
  details,
  verbose,
}: {
  tool: string;
  phase: 'call' | 'result' | 'error';
  summary?: string;
  error?: string;
  details?: string;
  verbose: boolean;
}) {
  if (phase === 'call') {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text color="blue" bold>
            ▸{' '}
          </Text>
          <Text color="blue" bold>
            {tool}
          </Text>
          {summary ? <Text color="gray"> · {summary}</Text> : null}
        </Box>
        {verbose && details ? <DetailsBlock text={details} /> : null}
      </Box>
    );
  }
  if (phase === 'error') {
    return (
      <Box>
        <Text color="red" bold>
          {'  ↳ error · '}
        </Text>
        <Text color="red">{error ?? '(unknown error)'}</Text>
      </Box>
    );
  }
  // result — server only emits this when there's something worth showing
  // (it suppresses trivial successes like {ok:true} server-side).
  if (!summary && !(verbose && details)) return null;
  return (
    <Box flexDirection="column">
      {summary ? (
        <Box>
          <Text color="gray">{'  ↳ '}</Text>
          <Text color="gray">{summary}</Text>
        </Box>
      ) : null}
      {verbose && details ? <DetailsBlock text={details} /> : null}
    </Box>
  );
}

// Engine-meta event — codex's internal todo_list and future side-
// channel items. Visually dimmer + different prefix than ToolEvent so
// the user reads "engine emitted this" not "we invoked a tool".
function EngineMetaEvent({
  engine,
  label,
  summary,
  details,
  verbose,
}: {
  engine: string;
  label: string;
  summary?: string;
  details?: string;
  verbose: boolean;
}) {
  const short = engine.replace('-cli', '');
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color="gray" bold>
          ◌{' '}
        </Text>
        <Text color="gray" bold>
          {short} · {label}
        </Text>
        {summary ? <Text color="gray"> · {summary}</Text> : null}
      </Box>
      {verbose && details ? <DetailsBlock text={details} /> : null}
    </Box>
  );
}

// Indented multi-line block for /verbose payloads. Kept dim so the
// short summary above remains the primary visual anchor.
function DetailsBlock({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <Box flexDirection="column" paddingLeft={4}>
      {lines.map((line, i) => (
        <Text key={i} color="gray">
          {line.length > 0 ? line : ' '}
        </Text>
      ))}
    </Box>
  );
}

function MemoryEvent({
  count,
  topScore,
  refs,
  fullText,
  verbose,
}: {
  count: number;
  topScore: number | null;
  refs: string[];
  fullText?: string;
  verbose: boolean;
}) {
  const score = topScore !== null ? ` · top=${topScore.toFixed(2)}` : '';
  // Cap the visible ref list at 3 so a recall with 8 hits doesn't smear
  // the whole line with slugs. Surface that there's more behind via "+N".
  const MAX_VISIBLE = 3;
  const visible = refs.slice(0, MAX_VISIBLE);
  const overflow = refs.length - visible.length;
  const refList = visible.length
    ? ` · ${visible.join(', ')}${overflow > 0 ? ` +${overflow} more` : ''}`
    : '';
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color="magenta" bold>
        ◇ memory · {count} hits
        {score}
        {refList}
      </Text>
      {verbose && fullText ? <DetailsBlock text={fullText} /> : null}
    </Box>
  );
}

function SystemNotice({
  text,
  tone,
}: {
  text: string;
  tone: 'info' | 'warn' | 'error';
}) {
  const color = tone === 'error' ? 'red' : tone === 'warn' ? 'yellow' : 'gray';
  const bold = tone === 'error';
  const prefix = tone === 'error' ? '✗' : tone === 'warn' ? '!' : 'i';
  return (
    <Box marginTop={1} flexDirection="column">
      {text.split('\n').map((line, i) => (
        <Text key={i} color={color} bold={bold}>
          {i === 0 ? `${prefix} ` : '  '}
          {line}
        </Text>
      ))}
    </Box>
  );
}

/**
 * What an agent produced, as a line you can act on.
 *
 * A terminal cannot show the picture, so it gets the filename — the
 * half that is actually useful here, since it can be copied and opened.
 * No emoji: composed ones measure differently in Ink than in the
 * terminal, and the resulting off-by-one shifts the whole scrollback
 * upward on every keystroke (2026-05 ZWJ finding).
 */
function MediaNotice({
  items,
}: {
  items: Array<{ type: 'image' | 'video'; filename: string; durationSec?: number }>;
}) {
  return (
    <Box flexDirection="column">
      {items.map((m, i) => (
        <Text key={`${m.filename}-${i}`} color="gray">
          {`  [${m.type}] ${m.filename}`}
          {m.durationSec !== undefined ? ` (${m.durationSec.toFixed(1)}s)` : ''}
        </Text>
      ))}
    </Box>
  );
}
