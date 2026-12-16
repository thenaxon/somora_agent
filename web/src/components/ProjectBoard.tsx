// The board of a project (private/projects-board-design.md §8): five
// fixed columns, cards dragged between them, and a side panel with the
// card — execution form, working instructions set apart, done-when,
// description, and its history by round.
//
// The person moves cards anywhere but into In progress: a card gets
// there by being started — by itself from Ready when its agent is free
// in its folder, with Start, or by "do HC-12" in a chat. Except a card
// the person holds: they may take it into In progress ("I'm on it") —
// no agent starts, and it shows "you're on it". In Review the
// panel offers Mark done and Send back with notes. Each card shows the
// state the server reports (queued, running, needs you, stuck …), who
// holds it ("You" or an agent), its due date, tags, star and checklist
// progress. The panel edits the todo fields too: owner, checklist (items
// ticked at once through the check route), tags, due date with an early
// warning, star. The board refetches when the server announces a card
// change. CardFront and CardPanel serve the cross-project overview too
// (ProjectsOverview.tsx).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Archive, ArchiveRestore, ArrowDown, ArrowUp, CalendarClock, CornerUpLeft, Hammer, ListChecks, MessageSquare, NotebookPen, Play, Plus, Save, SquareCheckBig, SquareTerminal, Star, Trash2, Undo2, User, X } from 'lucide-react';
import {
  api,
  type AgentInfo,
  type CardColumn,
  type CardEventInfo,
  type CardExecutionInfo,
  type CardInfo,
  type CardStateInfo,
  type CardHandoffInfo,
  type CardTmuxInfo,
  type CardUsedInfo,
  type ModelOption,
  type ProjectInfo,
} from '../lib/api';
import { useActivity } from './ActivityProvider';
import { btn, ExecutionFields, Field, iconBtn, input, instructionsBox, label, mono, section } from './projects-ui';
import {
  checklistProgress,
  dueBadge,
  heldByYou,
  holderLabel,
  isMine,
  LEAD_TIMES,
  mayTakeIntoProgress,
  moveRow,
  newChecklistKey,
  personAtWork,
  todoDraftFrom,
  todoPatch,
  type TodoDraft,
} from './card-todo';

// ── pure helpers (exported for the render test) ───────────────────────

export const COLUMNS: ReadonlyArray<{ key: CardColumn; title: string }> = [
  { key: 'ideas', title: 'Ideas' },
  { key: 'ready', title: 'Ready' },
  { key: 'in_progress', title: 'In progress' },
  { key: 'review', title: 'Review' },
  { key: 'done', title: 'Done' },
];
export const columnTitle = (c: CardColumn): string => COLUMNS.find((x) => x.key === c)?.title ?? c;

/** Who works the card and how: its own fields, else the project's
 *  defaults; while a round runs or waits for review, the agent that
 *  works it. A card back in Ready shows who will work the next round. */
export function effectiveExecution(card: CardInfo, project: ProjectInfo): CardExecutionInfo & { fromProject: Array<keyof CardExecutionInfo> } {
  const { instructions: _i, ...defaults } = project.cardDefaults ?? {};
  const own = card.execution ?? {};
  const out: CardExecutionInfo & { fromProject: Array<keyof CardExecutionInfo> } = { ...defaults, ...own, fromProject: [] };
  for (const k of Object.keys(defaults) as Array<keyof CardExecutionInfo>) if (own[k] === undefined) out.fromProject.push(k);
  if (card.run && (card.column === 'in_progress' || card.column === 'review')) out.agent = card.run.agent;
  return out;
}

/** Where a card dropped before `beforeId` (null: at the end) lands among
 *  the column's cards as the server counts them: archived ones and the
 *  moved card itself left out, whatever the board's filter hides. */
export function dropIndex(cards: CardInfo[], column: CardColumn, movedId: string, beforeId: string | null): number {
  const others = columnCards(cards.filter((c) => !c.archived), column).filter((c) => c.id !== movedId);
  const at = beforeId ? others.findIndex((c) => c.id === beforeId) : -1;
  return at < 0 ? others.length : at;
}

/** The cards of a column in board order. */
export function columnCards(cards: CardInfo[], column: CardColumn): CardInfo[] {
  return cards.filter((c) => c.column === column).sort((a, b) => a.order - b.order || a.created.localeCompare(b.created));
}

/** History grouped by round, newest round first. Round 0 holds what
 *  happened before the first start. */
export function historyByRound(history: CardEventInfo[]): Array<{ round: number; events: CardEventInfo[] }> {
  const map = new Map<number, CardEventInfo[]>();
  for (const ev of history) {
    const list = map.get(ev.round) ?? [];
    list.push(ev);
    map.set(ev.round, list);
  }
  return [...map.entries()].sort((a, b) => b[0] - a[0]).map(([round, events]) => ({ round, events }));
}

/** The editable fields of a card, for a draft and its diff. */
export interface CardDraft {
  title: string;
  description: string;
  execution: CardExecutionInfo;
  instructions: string;
  doneWhen: string;
}
export const cardDraftFrom = (c: CardInfo): CardDraft => ({
  title: c.title,
  description: c.description,
  execution: { ...(c.execution ?? {}) },
  instructions: c.instructions ?? '',
  doneWhen: c.doneWhen ?? '',
});

/** Execution as the server stores it: empty fields out, tool fields only for tmux, the builder only for builder. */
export function normExecution(e: CardExecutionInfo, fallbackMode?: CardExecutionInfo['mode']): CardExecutionInfo | null {
  const out: CardExecutionInfo = {};
  const put = (k: 'agent' | 'model' | 'tool' | 'toolModel' | 'builder', v: string | undefined) => {
    const t = v?.trim();
    if (t) out[k] = t;
  };
  put('agent', e.agent);
  put('model', e.model);
  if (e.mode) out.mode = e.mode;
  const mode = e.mode ?? fallbackMode;
  if (mode === 'tmux') {
    put('tool', e.tool);
    put('toolModel', e.toolModel);
  }
  if (mode === 'builder') put('builder', e.builder);
  return Object.keys(out).length > 0 ? out : null;
}

/** The PATCH body that turns `card` into `draft`; empty when nothing changed. */
export function cardPatch(card: CardInfo, draft: CardDraft, fallbackMode?: CardExecutionInfo['mode']): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (draft.title.trim() !== card.title) out.title = draft.title.trim();
  if (draft.description.trim() !== card.description) out.description = draft.description;
  const e = normExecution(draft.execution, fallbackMode);
  if (JSON.stringify(e) !== JSON.stringify(card.execution ?? null)) out.execution = e;
  if (draft.instructions.trim() !== (card.instructions ?? '')) out.instructions = draft.instructions.trim() || null;
  if (draft.doneWhen.trim() !== (card.doneWhen ?? '')) out.doneWhen = draft.doneWhen.trim() || null;
  return out;
}

const MODE_ICON = { self: User, tmux: SquareTerminal, builder: Hammer } as const;

const hhmm = (iso: string): string => new Date(iso).toTimeString().slice(0, 5);

/** The badge for a card's state: what it says, its colour, the longer
 *  reason for the tooltip. `running` comes from the live stream when the
 *  board has one (the state is as of the last fetch). */
export function stateBadge(state: CardStateInfo | null, running: boolean, column?: CardColumn): { text: string; color: string; title: string } | null {
  // A question or an approval waiting during the turn still needs the person.
  if (running && state?.kind !== 'needs_you') return { text: `running${state?.kind === 'running' && state.since ? ` ${ago(state.since)}` : ''}`, color: 'var(--ok)', title: 'The agent is at work on it' };
  if (!state || state.kind === 'running') return null;
  switch (state.kind) {
    case 'yours':
      return column === 'in_progress'
        ? { text: "you're on it", color: 'var(--accent)', title: 'You took this card into In progress: no agent works on it' }
        : { text: 'waiting for you', color: 'var(--accent)', title: 'You hold this card: it does not start by itself' };
    case 'queued':
      return { text: `queued behind ${state.behind}`, color: 'var(--text-3)', title: `Its agent finishes ${state.behind} in the same folder first` };
    case 'waiting_quota':
      return { text: `waiting for ${state.model} until ${hhmm(state.until)}`, color: 'var(--warn)', title: `The model ${state.model} is marked unavailable; the card starts by itself once it is free` };
    case 'needs_you':
      return { text: 'needs you', color: 'var(--danger)', title: state.reason };
    case 'idle':
      return state.waitingFor ? { text: `waiting for ${state.waitingFor}`, color: 'var(--text-2)', title: `The agent waits for ${state.waitingFor} it started; it is woken when they finish` } : { text: 'idle', color: 'var(--text-3)', title: 'Nothing runs in its session right now' };
    case 'stuck':
      return { text: 'stuck', color: 'var(--warn)', title: state.reason };
    case 'error':
      return { text: 'error', color: 'var(--danger)', title: state.reason };
  }
}

/** "Needs me": cards in Review and cards that wait for the person. */
export function needsMe(card: CardInfo): boolean {
  if (card.column === 'review') return true;
  const k = card.state?.kind;
  return k === 'needs_you' || k === 'stuck' || k === 'error';
}

/** One line for what ran in a round. */
/** What a card's tmux session is doing, in words. */
export function tmuxStateText(t: CardTmuxInfo): { text: string; color: string } {
  if (t.alive === false) return { text: 'ended', color: 'var(--text-3)' };
  if (t.state === 'blocked') return { text: `waits for an approval${t.rule ? ` (${t.rule})` : ''}`, color: 'var(--warn)' };
  if (t.state === 'running') return { text: 'working', color: 'var(--accent)' };
  if (t.state === 'ready') return { text: 'done, waiting', color: 'var(--text-2)' };
  return { text: 'not looked at yet', color: 'var(--text-3)' };
}

/** The tmux session "Open tmux" opens: on this machine and still there;
 *  one that waits for an approval first, else the newest. */
export function preferredTmux(list: CardTmuxInfo[]): CardTmuxInfo | null {
  const open = list.filter((t) => !t.target && t.alive !== false);
  return open.find((t) => t.state === 'blocked') ?? open.at(-1) ?? null;
}

/** What a handed-out piece of work is doing, in words. */
export function handoffStateText(h: CardHandoffInfo): { text: string; color: string } {
  if (h.asking) return { text: 'asks a question', color: 'var(--warn)' };
  if (h.state === 'queued') return { text: 'queued', color: 'var(--text-2)' };
  if (h.state === 'running') return { text: 'working', color: 'var(--accent)' };
  if (h.state === 'done') return { text: 'reported back', color: 'var(--ok)' };
  return { text: h.state, color: h.state === 'failed' ? 'var(--err)' : 'var(--text-3)' };
}

export function usedLine(u: CardUsedInfo): string {
  const parts: string[] = [];
  parts.push(`${u.turns} turn${u.turns === 1 ? '' : 's'}, ${Math.max(1, Math.round(u.durationMs / 60000))} min`);
  const models = Object.entries(u.models).map(([m, n]) => (n > 1 ? `${m} ×${n}` : m));
  if (models.length) parts.push(models.join(', '));
  if (u.tokensIn || u.tokensOut) parts.push(`${Math.round(u.tokensIn / 1000)}k in / ${Math.round(u.tokensOut / 1000)}k out`);
  if (u.tmux.length) parts.push(`tmux: ${u.tmux.map((t) => `${t.name}${t.tool ? ` (${t.tool}${t.model ? ` ${t.model}` : ''})` : ''}`).join(', ')}`);
  if (u.delegated.length) parts.push(`handed to: ${u.delegated.map((d) => d.to).join(', ')}`);
  return parts.join(' · ');
}

function ago(iso: string): string {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

// ── the board ─────────────────────────────────────────────────────────

export function ProjectBoard({
  project,
  agents,
  models,
  tools,
  onOpenChat,
  onOpenTmux,
  focus,
}: {
  project: ProjectInfo;
  agents: AgentInfo[];
  models: ModelOption[];
  tools: string[];
  onOpenChat?: (agent: string, sessionId: string) => void;
  /** Open a tmux session in its terminal window. */
  onOpenTmux?: (name: string) => void;
  /** Open this card (an inbox notice's "Open card"). */
  focus?: { id: string; seq: number } | null;
}) {
  const activity = useActivity();
  const [cards, setCards] = useState<CardInfo[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [filter, setFilter] = useState<string>(''); // '' | 'review' | 'mine' | agent name
  const [openId, setOpenId] = useState<string | null>(focus?.id ?? null);
  useEffect(() => {
    if (focus) setOpenId(focus.id);
  }, [focus?.seq]);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState<CardColumn | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ column: CardColumn; beforeId: string | null } | null>(null);

  const load = useCallback(async () => {
    try {
      const b = await api.projectCards(project.slug, showArchived);
      setCards(b.cards);
    } catch (e) {
      setError((e as Error).message);
      setCards((c) => c ?? []);
    }
  }, [project.slug, showArchived]);
  useEffect(() => void load(), [load]);
  // Live: any change of a card of this project, and turns starting or ending.
  const change = activity?.cardChange;
  useEffect(() => {
    if (change && change.project === project.slug) void load();
  }, [change?.seq]);
  // The activity stream knows when a turn ends; the card's own flag is
  // only the state at its last fetch.
  const streaming = activity?.streamingSessions;
  const isRunning = (c: CardInfo) => (streaming ? Boolean(c.run && streaming.has(`${c.run.agent}::${c.run.session}`)) : c.running);

  const agentNames = useMemo(() => {
    const s = new Set<string>();
    for (const c of cards ?? []) {
      const a = effectiveExecution(c, project).agent;
      if (a) s.add(a);
    }
    return [...s].sort();
  }, [cards, project.cardDefaults?.agent]);

  const visible = (cards ?? []).filter((c) => {
    if (filter === '') return true;
    if (filter === 'review') return needsMe(c);
    if (filter === 'mine') return isMine(c);
    return effectiveExecution(c, project).agent === filter;
  });

  const create = async (column: CardColumn) => {
    const title = newTitle.trim();
    if (!title) return;
    setError(null);
    try {
      const card = await api.createCard(project.slug, { title, column });
      setNewTitle('');
      setAdding(null);
      await load();
      setOpenId(card.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const drop = async (column: CardColumn, beforeId: string | null) => {
    const id = dragId;
    setDragId(null);
    setDropAt(null);
    if (!id || !cards) return;
    const card = cards.find((c) => c.id === id);
    if (!card) return;
    if (column === 'in_progress' && card.column !== 'in_progress' && !mayTakeIntoProgress(card)) {
      setError(`In progress means started: put ${id} into Ready (it starts when its agent is free) or press Start on the card.`);
      return;
    }
    const at = dropIndex(cards, column, id, beforeId);
    if (card.column === column && columnCards(cards.filter((c) => !c.archived), column).findIndex((c) => c.id === id) === at) return;
    setError(null);
    try {
      await api.moveCard(project.slug, id, column, at);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!cards) return <div style={{ padding: 16, color: 'var(--text-2)' }}>Loading the board…</div>;

  return (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="board">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderBottom: '1px solid var(--bg-3)', fontSize: 12 }}>
        <select data-testid="board-filter" style={{ ...input, width: 'auto', padding: '3px 6px', fontSize: 12 }} value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="">All cards</option>
          <option value="review">Needs me</option>
          <option value="mine">Mine</option>
          {agentNames.map((a) => <option key={a} value={a}>Agent: {a}</option>)}
        </select>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-2)', cursor: 'pointer' }}>
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> archived
        </label>
        <span style={{ flex: 1 }} />
        <span style={{ color: 'var(--text-3)' }}>Cards in Ready start by themselves when their agent is free.</span>
      </div>
      {error && (
        <div data-testid="board-error" style={{ padding: '6px 12px', fontSize: 12, color: 'var(--danger)', borderBottom: '1px solid var(--bg-3)', display: 'flex', gap: 6, alignItems: 'center' }}>
          <AlertTriangle size={12} /> <span style={{ flex: 1 }}>{error}</span>
          <button type="button" style={iconBtn} onClick={() => setError(null)} aria-label="dismiss"><X size={12} /></button>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, padding: 8, flex: 1, minHeight: 0, overflowX: 'auto' }}>
        {COLUMNS.map((col) => {
          const list = columnCards(visible, col.key);
          return (
            <div
              key={col.key}
              data-testid={`board-col-${col.key}`}
              onDragOver={(e) => {
                if (!dragId) return;
                e.preventDefault();
                if (dropAt?.column !== col.key) setDropAt({ column: col.key, beforeId: null });
              }}
              onDrop={(e) => {
                e.preventDefault();
                void drop(col.key, dropAt?.column === col.key ? dropAt.beforeId : null);
              }}
              style={{
                flex: '1 0 176px', minWidth: 176, display: 'flex', flexDirection: 'column', minHeight: 0, borderRadius: 8,
                background: dropAt?.column === col.key ? 'var(--bg-3)' : 'var(--bg-1)', border: '1px solid var(--bg-3)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', borderBottom: '1px solid var(--bg-3)' }}>
                <span style={{ fontWeight: 600, fontSize: 12, color: 'var(--text-1)' }}>{col.title}</span>
                <span style={{ ...mono, fontSize: 11, color: 'var(--text-3)' }}>{list.length}</span>
                <span style={{ flex: 1 }} />
                {(col.key === 'ideas' || col.key === 'ready') && (
                  <button type="button" data-testid={`board-add-${col.key}`} style={iconBtn} title="New card" onClick={() => { setAdding(col.key); setNewTitle(''); }}>
                    <Plus size={14} />
                  </button>
                )}
              </div>
              <div style={{ overflowY: 'auto', flex: 1, padding: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {adding === col.key && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <input data-testid="board-new-title" autoFocus style={input} placeholder="Title of the new card" value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') void create(col.key); if (e.key === 'Escape') setAdding(null); }} />
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button type="button" data-testid="board-new-create" style={btn(true, !newTitle.trim())} disabled={!newTitle.trim()} onClick={() => void create(col.key)}>Add</button>
                      <button type="button" style={btn()} onClick={() => setAdding(null)}>Cancel</button>
                    </div>
                  </div>
                )}
                {list.map((c, i) => (
                  <CardFront
                    key={c.id}
                    card={c}
                    project={project}
                    running={isRunning(c)}
                    selected={openId === c.id}
                    dropBefore={dropAt?.column === col.key && dropAt.beforeId === c.id && dragId !== c.id}
                    onOpen={() => setOpenId(c.id)}
                    onDragStart={() => setDragId(c.id)}
                    onDragEnd={() => { setDragId(null); setDropAt(null); }}
                    onDragOverCard={(before) => dragId && setDropAt({ column: col.key, beforeId: before ? c.id : (list[i + 1]?.id ?? null) })}
                  />
                ))}
                {list.length === 0 && adding !== col.key && <div style={{ fontSize: 11, color: 'var(--text-3)', padding: 4 }}>—</div>}
              </div>
            </div>
          );
        })}
      </div>
      {openId && (
        <CardPanel
          key={openId}
          id={openId}
          project={project}
          agents={agents}
          models={models}
          tools={tools}
          running={(() => { const c = cards.find((x) => x.id === openId); return c ? isRunning(c) : false; })()}
          changeSeq={change?.project === project.slug && change.id === openId ? change.seq : 0}
          onClose={() => setOpenId(null)}
          onChanged={() => void load()}
          onOpenChat={onOpenChat}
          onOpenTmux={onOpenTmux}
        />
      )}
    </div>
  );
}

/** A card on a board or in the overview. Drag props absent: not draggable. */
export function CardFront({
  card,
  project,
  running,
  selected,
  dropBefore = false,
  onOpen,
  onDragStart,
  onDragEnd,
  onDragOverCard,
  chip,
}: {
  card: CardInfo;
  project: ProjectInfo;
  running: boolean;
  selected: boolean;
  dropBefore?: boolean;
  onOpen: () => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onDragOverCard?: (before: boolean) => void;
  /** Shown above the title: the project chip of the overview. */
  chip?: React.ReactNode;
}) {
  const ex = effectiveExecution(card, project);
  const ModeIcon = ex.mode ? MODE_ICON[ex.mode] : null;
  const draggable = Boolean(onDragStart);
  // Who holds it (the relay); the agent shows its model when it works the card itself.
  const holder = card.holder === undefined ? (ex.agent ? { agent: ex.agent } : null) : card.holder;
  const you = heldByYou({ holder });
  const holderText = holderLabel(holder);
  const ownAgent = holder && 'agent' in holder && holder.agent === ex.agent;
  const due = dueBadge(card.due);
  const progress = checklistProgress(card.checklist);
  return (
    <div
      data-testid={`board-card-${card.id}`}
      draggable={draggable}
      onDragStart={draggable ? (e) => { e.dataTransfer.setData('text/plain', card.id); e.dataTransfer.effectAllowed = 'move'; onDragStart?.(); } : undefined}
      onDragEnd={onDragEnd}
      onDragOver={onDragOverCard ? (e) => {
        const r = e.currentTarget.getBoundingClientRect();
        onDragOverCard(e.clientY < r.top + r.height / 2);
      } : undefined}
      onClick={onOpen}
      style={{
        background: 'var(--bg-2)', borderRadius: 7, padding: '6px 8px', cursor: 'pointer', fontSize: 12,
        border: `1px solid ${selected ? 'var(--accent)' : 'var(--bg-3)'}`,
        borderTop: dropBefore ? '3px solid var(--accent)' : undefined,
        opacity: card.archived ? 0.55 : 1,
      }}
    >
      {chip}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ ...mono, fontSize: 10, color: 'var(--text-3)' }}>{card.id}</span>
        {card.round >= 2 && <span style={{ ...mono, fontSize: 10, color: 'var(--warn)' }}>round {card.round}</span>}
        <span style={{ flex: 1 }} />
        {card.starred && <span title="Starred" data-testid="card-front-star"><Star size={12} color="var(--warn)" fill="var(--warn)" /></span>}
        {card.instructions && <span title="Has working instructions"><NotebookPen size={12} color="var(--accent)" /></span>}
        {ModeIcon && !you && <span title={ex.mode}><ModeIcon size={12} color="var(--text-2)" /></span>}
      </div>
      <div style={{ color: 'var(--text-0)', fontWeight: 500, margin: '2px 0 4px', overflowWrap: 'anywhere' }}>{card.title}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
        {holderText && (
          <span data-testid="card-front-holder" title={you ? 'You hold this card' : `${holderText} holds this card`}
            style={{ ...mono, fontSize: 10, padding: '1px 5px', borderRadius: 4, background: you ? 'var(--accent)' : 'var(--bg-3)', color: you ? 'var(--bg-0)' : ownAgent && ex.fromProject.includes('agent') ? 'var(--text-3)' : 'var(--text-1)', fontWeight: you ? 600 : 400 }}>
            {holderText}{ownAgent && ex.model ? ` · ${ex.model}` : ''}
          </span>
        )}
        {due && (
          <span data-testid={`card-front-due-${due.kind}`} title={due.title}
            style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, border: `1px solid ${due.kind === 'later' ? 'var(--bg-3)' : due.color}`, color: due.color, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <CalendarClock size={10} /> {due.text}
          </span>
        )}
        {progress && (
          <span data-testid="card-front-progress" title="Checklist items ticked" style={{ ...mono, fontSize: 10, color: 'var(--text-2)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <ListChecks size={11} /> {progress}
          </span>
        )}
        {(() => {
          const b = stateBadge(card.state, running, card.column);
          if (!b) return null;
          return (
            <span data-testid={running ? 'card-running' : `card-state-${card.state?.kind}`} title={b.title}
              style={{ fontSize: 10, padding: '1px 5px', borderRadius: 4, border: `1px solid ${b.color}`, color: b.color }}>
              {b.text}
            </span>
          );
        })()}
        {card.changedSinceStart && <span style={{ fontSize: 10, color: 'var(--warn)' }}>changed since start</span>}
        {card.archived && <span style={{ fontSize: 10, color: 'var(--text-3)' }}>archived</span>}
      </div>
      {card.tags && card.tags.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 3, marginTop: 4 }} data-testid="card-front-tags">
          {card.tags.map((t) => <span key={t} style={{ fontSize: 10, padding: '0 5px', borderRadius: 8, background: 'var(--bg-1)', color: 'var(--text-2)', border: '1px solid var(--bg-3)' }}>#{t}</span>)}
        </div>
      )}
    </div>
  );
}

// ── the card panel ────────────────────────────────────────────────────

/** The side panel of a card, on a board or in the overview. */
export function CardPanel({
  id,
  project,
  agents,
  models,
  tools,
  running,
  changeSeq,
  onClose,
  onChanged,
  onOpenChat,
  onOpenTmux,
}: {
  id: string;
  project: ProjectInfo;
  agents: AgentInfo[];
  models: ModelOption[];
  tools: string[];
  running: boolean;
  changeSeq: number;
  onClose: () => void;
  onChanged: () => void;
  onOpenChat?: (agent: string, sessionId: string) => void;
  onOpenTmux?: (name: string) => void;
}) {
  const [card, setCard] = useState<CardInfo | null>(null);
  const [history, setHistory] = useState<CardEventInfo[]>([]);
  const [tmux, setTmux] = useState<CardTmuxInfo[]>([]);
  const [handoffs, setHandoffs] = useState<CardHandoffInfo[]>([]);
  const [draft, setDraft] = useState<CardDraft | null>(null);
  const [todo, setTodo] = useState<TodoDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendBackOpen, setSendBackOpen] = useState(false);
  const [notes, setNotes] = useState('');
  const [note, setNote] = useState('');

  const fetchCard = useCallback(async (resetDraft: boolean) => {
    try {
      const r = await api.card(project.slug, id);
      setCard(r.card);
      setHistory(r.history);
      setTmux(r.tmux ?? []);
      setHandoffs(r.handoffs ?? []);
      if (resetDraft) {
        setDraft(cardDraftFrom(r.card));
        setTodo(todoDraftFrom(r.card));
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }, [project.slug, id]);
  useEffect(() => void fetchCard(true), [fetchCard]);
  // Someone else changed it (the agent planned, noted, handed in): refresh
  // the card and its history, keep what the person is typing.
  useEffect(() => {
    if (changeSeq > 0) void fetchCard(false);
  }, [changeSeq]);
  // tmux sessions and handed-out work change without the card changing:
  // look again now and then while it is in progress.
  const inProgress = card?.column === 'in_progress';
  useEffect(() => {
    if (!inProgress) return;
    const t = setInterval(() => void fetchCard(false), 15_000);
    return () => clearInterval(t);
  }, [inProgress, fetchCard]);
  const openTmux = preferredTmux(tmux);

  const fallbackMode = project.cardDefaults?.mode;
  const patch = card && draft && todo ? { ...cardPatch(card, draft, fallbackMode), ...todoPatch(card, todo) } : {};
  const dirty = Object.keys(patch).length > 0;

  /** Run an action. Only Save replaces the draft; a note, a move or a
   *  send-back keeps what the person is still typing. */
  const run = async (fn: () => Promise<CardInfo | void>, after?: () => void, saving = false) => {
    setBusy(true);
    setError(null);
    try {
      const c = await fn();
      if (c) setCard(c);
      if (c && saving) {
        setDraft(cardDraftFrom(c));
        setTodo(todoDraftFrom(c));
      }
      after?.();
      await fetchCard(false);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const { instructions: _pi, ...projectDefaults } = project.cardDefaults ?? {};
  const updTodo = (p: Partial<TodoDraft>) => setTodo((t) => (t ? { ...t, ...p } : t));
  /** Owner: You, or an agent ('' = the project's default agent). A card
   *  you own names no agent; the agents work their checklist items. */
  const setOwner = (value: string) => {
    if (!draft) return;
    if (value === '__you') {
      updTodo({ ownerIsYou: true });
      const { agent: _a, ...rest } = draft.execution;
      setDraft({ ...draft, execution: rest });
    } else {
      updTodo({ ownerIsYou: false });
      setDraft({ ...draft, execution: { ...draft.execution, agent: value || undefined } });
    }
  };
  const agentNames = agents.map((a) => a.name).sort();

  return (
    <div
      data-testid="card-panel"
      style={{
        position: 'absolute', top: 0, right: 0, bottom: 0, width: 'min(470px, 100%)', background: 'var(--bg-0)',
        borderLeft: '1px solid var(--bg-3)', boxShadow: '-8px 0 24px rgba(0,0,0,0.25)', display: 'flex', flexDirection: 'column', zIndex: 2,
      }}
    >
      {!card || !draft || !todo ? (
        <div style={{ padding: 16, color: 'var(--text-2)', display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <span style={{ flex: 1 }}>{error ?? 'Loading…'}</span>
          <button type="button" style={iconBtn} onClick={onClose} aria-label="close card"><X size={16} /></button>
        </div>
      ) : (
        <>
          <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--bg-3)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ ...mono, fontSize: 12, color: 'var(--text-2)' }}>{card.id}</span>
              <span data-testid="card-column" style={{ fontSize: 11, padding: '1px 6px', borderRadius: 4, background: 'var(--bg-3)', color: 'var(--text-1)' }}>{columnTitle(card.column)}</span>
              {card.round > 0 && <span style={{ fontSize: 11, color: 'var(--text-3)' }}>round {card.round}</span>}
              {(() => {
                const b = stateBadge(card.state, running, card.column);
                return b ? <span data-testid="card-panel-state" title={b.title} style={{ fontSize: 11, color: b.color }}>● {b.text}</span> : null;
              })()}
              {card.changedSinceStart && <span style={{ fontSize: 11, color: 'var(--warn)' }} title="This round runs with what the card said when it started">changed since start</span>}
              <span style={{ flex: 1 }} />
              <button type="button" data-testid="card-star" style={iconBtn} disabled={busy} aria-pressed={Boolean(card.starred)} title={card.starred ? 'Unstar' : 'Star: it shows in All cards'}
                onClick={() => void run(() => api.patchCard(project.slug, id, { starred: !card.starred }))}>
                <Star size={16} color={card.starred ? 'var(--warn)' : 'var(--text-2)'} fill={card.starred ? 'var(--warn)' : 'none'} />
              </button>
              <button type="button" style={iconBtn} onClick={onClose} aria-label="close card"><X size={16} /></button>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {card.column === 'review' && (
                <>
                  <button type="button" data-testid="card-done" style={btn(true, busy)} disabled={busy} onClick={() => void run(() => api.moveCard(project.slug, id, 'done'))}>
                    <SquareCheckBig size={13} /> Mark done
                  </button>
                  <button type="button" data-testid="card-send-back" style={btn(false, busy)} disabled={busy} onClick={() => setSendBackOpen((v) => !v)}>
                    <CornerUpLeft size={13} /> Send back with notes
                  </button>
                </>
              )}
              {(card.column === 'ideas' || card.column === 'ready') && !card.archived && !heldByYou(card) && (
                <button type="button" data-testid="card-start" style={btn(true, busy)} disabled={busy} title="Start it now; if its agent works on another card in the same folder, it waits at the top of Ready"
                  onClick={() => void run(async () => {
                    const r = await api.startCard(project.slug, id);
                    return r.card;
                  })}>
                  <Play size={13} /> Start
                </button>
              )}
              {card.column === 'ideas' && !card.archived && (
                <button type="button" data-testid="card-to-ready" style={btn(false, busy)} disabled={busy} onClick={() => void run(() => api.moveCard(project.slug, id, 'ready'))}>
                  Move to Ready
                </button>
              )}
              {mayTakeIntoProgress(card) && card.column !== 'done' && (
                <button type="button" data-testid="card-take" style={btn(false, busy)} disabled={busy} title="You hold this card: move it to In progress while you work on it (no agent starts)"
                  onClick={() => void run(() => api.moveCard(project.slug, id, 'in_progress'))}>
                  <User size={13} /> I'm on it
                </button>
              )}
              {personAtWork(card) && (
                <>
                  <button type="button" data-testid="card-to-review" style={btn(true, busy)} disabled={busy} onClick={() => void run(() => api.moveCard(project.slug, id, 'review'))}>
                    Move to Review
                  </button>
                  <button type="button" data-testid="card-done" style={btn(false, busy)} disabled={busy} onClick={() => void run(() => api.moveCard(project.slug, id, 'done'))}>
                    <SquareCheckBig size={13} /> Mark done
                  </button>
                </>
              )}
              {card.run && onOpenChat && (
                <button type="button" data-testid="card-open-session" style={btn()} onClick={() => onOpenChat(card.run!.agent, card.run!.session)}>
                  <MessageSquare size={13} /> Open session
                </button>
              )}
              {openTmux && onOpenTmux && (
                <button type="button" data-testid="card-open-tmux" style={btn()} title={`Open tmux session ${openTmux.name}`} onClick={() => onOpenTmux(openTmux.name)}>
                  <SquareTerminal size={13} /> Open tmux
                </button>
              )}
              {card.column !== 'in_progress' && (
                <button type="button" style={btn(false, busy)} disabled={busy} onClick={() => void run(() => api.archiveCard(project.slug, id, !card.archived))}>
                  {card.archived ? <><ArchiveRestore size={13} /> Restore</> : <><Archive size={13} /> Archive</>}
                </button>
              )}
              {card.column === 'in_progress' && !personAtWork(card) && (
                <button type="button" style={btn(false, busy)} disabled={busy} title="Back to Ready: it starts again once its agent is free (a running turn is not stopped: stop it in its session first)"
                  onClick={() => { if (window.confirm(`Move ${id} back to Ready? A running turn is not stopped by this.`)) void run(() => api.moveCard(project.slug, id, 'ready')); }}>
                  <Undo2 size={13} /> Back to Ready
                </button>
              )}
              {personAtWork(card) && (
                <button type="button" data-testid="card-back-to-ready" style={btn(false, busy)} disabled={busy} title="Back to Ready: you stop working on it for now"
                  onClick={() => void run(() => api.moveCard(project.slug, id, 'ready'))}>
                  <Undo2 size={13} /> Back to Ready
                </button>
              )}
            </div>
            {sendBackOpen && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <textarea data-testid="card-send-back-notes" autoFocus style={{ ...input, minHeight: 60 }} placeholder="What has to change?" value={notes} onChange={(e) => setNotes(e.target.value)} />
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" data-testid="card-send-back-confirm" style={btn(true, busy || !notes.trim())} disabled={busy || !notes.trim()}
                    onClick={() => void run(() => api.sendBackCard(project.slug, id, notes), () => { setNotes(''); setSendBackOpen(false); })}>
                    Send back to Ready
                  </button>
                  <span style={{ fontSize: 11, color: 'var(--text-3)', alignSelf: 'center' }}>The next start is round {card.round + 1}, in the same session.</span>
                </div>
              </div>
            )}
            {card.state && card.state.kind !== 'running' && 'reason' in card.state && (
              <div data-testid="card-state-reason" style={{ fontSize: 12, color: stateBadge(card.state, false)?.color }}>{card.state.reason}</div>
            )}
            {card.column === 'ideas' && !card.archived && (
              <div style={{ fontSize: 11, color: 'var(--text-3)' }}>In Ready it starts by itself when its agent is free; Start starts it now.</div>
            )}
            {error && <div data-testid="card-error" style={{ fontSize: 12, color: 'var(--danger)' }}><AlertTriangle size={12} className="icon-inline" /> {error}</div>}
          </div>

          <div style={{ padding: 12, overflowY: 'auto', flex: 1, minHeight: 0 }}>
            {(tmux.length > 0 || handoffs.length > 0) && (
              <div style={{ marginBottom: 14 }} data-testid="card-run">
                {tmux.length > 0 && (
                  <>
                    <div style={label}>tmux sessions</div>
                    {tmux.map((t) => {
                      const st = tmuxStateText(t);
                      return (
                        <div key={`${t.target ?? ''}/${t.name}`} data-testid={`card-tmux-${t.name}`} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '3px 0' }}>
                          <SquareTerminal size={13} style={{ color: 'var(--text-3)', flexShrink: 0 }} />
                          <span style={mono}>{t.name}</span>
                          {t.kind && <span style={{ color: 'var(--text-3)' }}>{t.kind}</span>}
                          {t.target && <span style={{ color: 'var(--text-3)' }}>on {t.target}</span>}
                          <span style={{ color: st.color }}>{st.text}</span>
                          {!t.target && t.alive !== false && onOpenTmux && (
                            <button type="button" style={{ ...btn(), marginLeft: 'auto', padding: '2px 8px' }} onClick={() => onOpenTmux(t.name)}>Open</button>
                          )}
                        </div>
                      );
                    })}
                  </>
                )}
                {handoffs.length > 0 && (
                  <>
                    <div style={{ ...label, marginTop: tmux.length > 0 ? 10 : 0 }}>Handed to</div>
                    {handoffs.map((h) => {
                      const st = handoffStateText(h);
                      return (
                        <div key={h.id} data-testid={`card-handoff-${h.agent}`} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, padding: '3px 0' }}>
                          {h.builder ? <Hammer size={13} style={{ color: 'var(--text-3)', flexShrink: 0 }} /> : <User size={13} style={{ color: 'var(--text-3)', flexShrink: 0 }} />}
                          <span>{h.agent}</span>
                          <span style={{ color: st.color }}>{st.text}</span>
                          <span title={h.preview} style={{ color: 'var(--text-3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>{h.preview}</span>
                          {onOpenChat && (
                            <button type="button" style={{ ...btn(), padding: '2px 8px' }} onClick={() => onOpenChat(h.agent, h.session)}>Open session</button>
                          )}
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            )}

            <Field title="Title">
              <input data-testid="card-title" style={input} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </Field>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <Field title="Owner">
                <select data-testid="card-owner" style={input} value={todo.ownerIsYou ? '__you' : (draft.execution.agent ?? '')} onChange={(e) => setOwner(e.target.value)}>
                  <option value="__you">You</option>
                  <option value="">{project.cardDefaults?.agent ? `${project.cardDefaults.agent} (project default)` : 'An agent (pick one under Execution)'}</option>
                  {agentNames.filter((a) => a !== project.cardDefaults?.agent || draft.execution.agent === a).map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </Field>
              <Field title="Holder">
                <div data-testid="card-holder" style={{ fontSize: 12, color: 'var(--text-1)', padding: '6px 0' }}>{holderLabel(card.holder) ?? '—'}</div>
              </Field>
            </div>

            <div style={section} data-testid="card-checklist">
              <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
                <div style={{ ...label, marginBottom: 0 }}>Checklist</div>
                {checklistProgress(card.checklist) && <span style={{ ...mono, fontSize: 11, color: 'var(--text-3)', marginLeft: 8 }}>{checklistProgress(card.checklist)}</span>}
                <span style={{ flex: 1 }} />
                <button type="button" data-testid="card-checklist-add" style={btn()} onClick={() => updTodo({ checklist: [...todo.checklist, { key: newChecklistKey(), text: '', assignee: '' }] })}>
                  <Plus size={12} /> Item
                </button>
              </div>
              {todo.checklist.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-3)' }}>No items. The card is passed along the open items: whoever the first one belongs to holds it.</div>}
              {todo.checklist.map((r, i) => {
                const saved = r.id ? card.checklist?.find((x) => x.id === r.id) : undefined;
                const done = Boolean(saved?.done);
                return (
                  <div key={r.key} data-testid="card-checklist-row" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
                    <input type="checkbox" aria-label={done ? 'untick' : 'tick'} checked={done} disabled={busy || !saved}
                      title={saved ? (saved.done ? `Ticked by ${saved.done.by === 'human' ? 'you' : saved.done.by}${saved.done.note ? `: ${saved.done.note}` : ''}` : 'Tick') : 'Save the new item first'}
                      onChange={(e) => void run(() => api.checkCardItem(project.slug, id, r.id!, e.target.checked))} />
                    <input style={{ ...input, flex: 3, textDecoration: done ? 'line-through' : 'none' }} placeholder="What has to be done" value={r.text}
                      onChange={(e) => updTodo({ checklist: todo.checklist.map((x) => (x.key === r.key ? { ...x, text: e.target.value } : x)) })} />
                    <select aria-label="assignee" style={{ ...input, flex: 2 }} value={r.assignee}
                      onChange={(e) => updTodo({ checklist: todo.checklist.map((x) => (x.key === r.key ? { ...x, assignee: e.target.value } : x)) })}>
                      <option value="">The card's owner</option>
                      <option value="person">You</option>
                      {agentNames.map((a) => <option key={a} value={a}>{a}</option>)}
                      {r.assignee && r.assignee !== 'person' && !agentNames.includes(r.assignee) && <option value={r.assignee}>{r.assignee}</option>}
                    </select>
                    <button type="button" style={iconBtn} disabled={i === 0} onClick={() => updTodo({ checklist: moveRow(todo.checklist, i, i - 1) })} aria-label="move up"><ArrowUp size={14} /></button>
                    <button type="button" style={iconBtn} disabled={i === todo.checklist.length - 1} onClick={() => updTodo({ checklist: moveRow(todo.checklist, i, i + 1) })} aria-label="move down"><ArrowDown size={14} /></button>
                    <button type="button" style={iconBtn} onClick={() => updTodo({ checklist: todo.checklist.filter((x) => x.key !== r.key) })} aria-label="remove item"><Trash2 size={14} /></button>
                  </div>
                );
              })}
            </div>

            <Field title="Tags" hint="Comma-separated.">
              <input data-testid="card-tags" style={input} placeholder="e.g. admin, home" value={todo.tags} onChange={(e) => updTodo({ tags: e.target.value })} />
            </Field>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', marginBottom: 12 }}>
              <div>
                <div style={label}>Due</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <input type="date" data-testid="card-due-date" style={{ ...input, width: 'auto' }} value={todo.dueDate} onChange={(e) => updTodo({ dueDate: e.target.value })} />
                  <input type="time" data-testid="card-due-time" style={{ ...input, width: 'auto' }} value={todo.dueTime} disabled={!todo.dueDate} title="Optional; without a time it counts in the morning" onChange={(e) => updTodo({ dueTime: e.target.value })} />
                  {todo.dueDate && <button type="button" style={iconBtn} aria-label="clear the due date" onClick={() => updTodo({ dueDate: '', dueTime: '', warn: false })}><X size={14} /></button>}
                </div>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: todo.dueDate ? 'var(--text-1)' : 'var(--text-3)', cursor: 'pointer', paddingBottom: 6 }}>
                <input type="checkbox" data-testid="card-due-warn" disabled={!todo.dueDate} checked={todo.warn} onChange={(e) => updTodo({ warn: e.target.checked })} /> Warn earlier
              </label>
              {todo.warn && todo.dueDate && (
                <select data-testid="card-due-lead" style={{ ...input, width: 'auto' }} value={todo.warnBefore} onChange={(e) => updTodo({ warnBefore: e.target.value })}>
                  {LEAD_TIMES.map((l) => <option key={l.value} value={l.value}>{l.label} before</option>)}
                  {!LEAD_TIMES.some((l) => l.value === todo.warnBefore) && <option value={todo.warnBefore}>{todo.warnBefore} before</option>}
                </select>
              )}
            </div>

            <div style={section}>
              <div style={label}>Execution</div>
              {todo.ownerIsYou ? (
                <div style={{ fontSize: 12, color: 'var(--text-3)' }}>Your card names no agent: an agent on a checklist item works it with its own settings.</div>
              ) : (
                <ExecutionFields value={draft.execution} onChange={(p) => setDraft({ ...draft, execution: { ...draft.execution, ...p } })}
                  agents={agents} models={models} tools={tools} fallback={projectDefaults} testid="card-exec" />
              )}
            </div>
            <div style={{ ...instructionsBox, marginBottom: 12 }}>
              <div style={{ ...label, color: 'var(--accent)' }}>Working instructions — these take precedence over the form</div>
              {project.cardDefaults?.instructions && (
                <div style={{ fontSize: 12, color: 'var(--text-2)', whiteSpace: 'pre-wrap', marginBottom: 6 }}>
                  <span style={{ fontWeight: 600 }}>From the project:</span> {project.cardDefaults.instructions}
                </div>
              )}
              <textarea data-testid="card-instructions" style={{ ...input, minHeight: 70 }} placeholder="e.g. As many tmux sessions with DeepSeek as you like, all on xhigh."
                value={draft.instructions} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
            </div>
            <Field title="Done when">
              <textarea data-testid="card-donewhen" style={{ ...input, minHeight: 44 }} placeholder="e.g. Tests green, works in light and dark" value={draft.doneWhen} onChange={(e) => setDraft({ ...draft, doneWhen: e.target.value })} />
            </Field>
            <Field title="Description">
              <textarea data-testid="card-description" style={{ ...input, minHeight: 90 }} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </Field>
            {dirty && (
              <div style={{ display: 'flex', gap: 6, marginBottom: 12, alignItems: 'center' }}>
                <button type="button" data-testid="card-save" style={btn(true, busy)} disabled={busy} onClick={() => void run(() => api.patchCard(project.slug, id, patch), undefined, true)}>
                  <Save size={13} /> Save
                </button>
                <button type="button" style={btn(false, busy)} disabled={busy} onClick={() => { setDraft(cardDraftFrom(card)); setTodo(todoDraftFrom(card)); }}><Undo2 size={13} /> Discard</button>
                {card.column === 'in_progress' && card.run && <span style={{ fontSize: 11, color: 'var(--warn)' }}>The running round keeps what it started with; add a note to tell the agent.</span>}
              </div>
            )}

            <div style={section}>
              <div style={label}>Activity</div>
              <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
                <input data-testid="card-note" style={input} placeholder="Add a note" value={note} onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && note.trim()) void run(() => api.noteCard(project.slug, id, note), () => setNote('')); }} />
                <button type="button" style={btn(false, busy || !note.trim())} disabled={busy || !note.trim()} onClick={() => void run(() => api.noteCard(project.slug, id, note), () => setNote(''))}>Note</button>
              </div>
              {historyByRound(history).map((g) => (
                <div key={g.round} style={{ marginBottom: 10 }}>
                  <div style={{ ...mono, fontSize: 10, color: 'var(--text-3)', marginBottom: 4 }}>{g.round === 0 ? 'BEFORE THE FIRST START' : `ROUND ${g.round}`}</div>
                  {[...g.events].reverse().map((ev, i) => <HistoryRow key={`${ev.ts}-${i}`} ev={ev} />)}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function HistoryRow({ ev }: { ev: CardEventInfo }) {
  const when = new Date(ev.ts).toLocaleString();
  const who = ev.by === 'human' ? 'you' : ev.by;
  const line = (text: React.ReactNode, body?: React.ReactNode, accent?: string) => (
    <div data-testid={`history-${ev.type}`} style={{ fontSize: 12, padding: '4px 0', borderBottom: '1px dashed var(--bg-3)' }}>
      <div style={{ color: accent ?? 'var(--text-1)' }}>
        {text} <span style={{ fontSize: 10, color: 'var(--text-3)' }}>· {who} · {when}</span>
      </div>
      {body && <div style={{ color: 'var(--text-1)', whiteSpace: 'pre-wrap', marginTop: 2 }}>{body}</div>}
    </div>
  );
  switch (ev.type) {
    case 'created':
      return line(`Created in ${columnTitle(ev.column)}`);
    case 'moved':
      return line(`Moved ${columnTitle(ev.from)} → ${columnTitle(ev.to)}`);
    case 'edited':
      return line(`Edited: ${ev.fields.join(', ')}`);
    case 'started':
      return line(
        <b>Started{ev.freshSession ? '' : ' (same session)'}</b>,
        `${ev.agent}${ev.execution.model ? ` · ${ev.execution.model}` : ''} · ${ev.execution.mode ?? 'self'}${ev.execution.tool ? ` · ${ev.execution.tool}${ev.execution.toolModel ? ` ${ev.execution.toolModel}` : ''}` : ''}${ev.execution.builder ? ` · builder ${ev.execution.builder}` : ''}`,
      );
    case 'start_failed':
      return line('Start failed', ev.error, 'var(--danger)');
    case 'queued':
      return line(`Queued behind ${ev.behind}`);
    case 'turn_error':
      return line('The turn ended with an error', ev.error, 'var(--danger)');
    case 'recovered':
      return line('The next turn ran fine');
    case 'resumed':
      return line('somora restarted; the round goes on', undefined, 'var(--warn)');
    case 'lost':
      return line('The card session is gone', ev.error, 'var(--danger)');
    case 'reminded':
      return line('Ended without handing in: reminded to submit or say what is missing', undefined, 'var(--warn)');
    case 'stuck':
      return line(<b>Stuck</b>, ev.reason, 'var(--warn)');
    case 'used':
      return line('Used (collected by somora)', usedLine(ev.used), 'var(--text-2)');
    case 'plan':
      return line(
        'Plan',
        <ul style={{ margin: 0, paddingLeft: 16 }}>
          {ev.items.map((it, i) => <li key={i} style={{ textDecoration: it.done ? 'line-through' : 'none' }}>{it.text}</li>)}
        </ul>,
      );
    case 'note':
      return line('Note', ev.text);
    case 'submitted':
      return line(
        <b>Handed in for review</b>,
        <>
          {ev.summary}
          {ev.evidence && <><br /><span style={{ color: 'var(--text-2)' }}>Evidence: </span>{ev.evidence}</>}
          {ev.doneWhenMet && <><br /><span style={{ color: 'var(--text-2)' }}>Done when: </span>{ev.doneWhenMet}</>}
        </>,
        'var(--ok)',
      );
    case 'sent_back':
      return line(<b>Sent back</b>, ev.notes, 'var(--warn)');
    case 'done':
      return line(<b>Done</b>, undefined, 'var(--ok)');
    case 'checked':
      return line(`${ev.done ? 'Ticked' : 'Unticked'} item ${ev.item}`, ev.note);
    case 'handed_over':
      return line(<b>Passed on to {ev.to === 'human' ? 'you' : ev.to}</b>, undefined, 'var(--accent)');
    case 'due_notified':
      return line(ev.kind === 'warning' ? 'Early warning sent' : 'Due reminder sent', undefined, 'var(--warn)');
    case 'archived':
      return line('Archived');
    case 'unarchived':
      return line('Restored');
  }
}
