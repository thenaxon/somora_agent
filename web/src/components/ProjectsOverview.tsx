// The cross-project overview (Projects window, "All cards" above the
// projects): the board's columns across every project, from GET /cards.
// By default what concerns the person — cards they hold, cards in Review,
// cards that need them, starred cards, every card of a project shown in
// the overview; "Everything" is every live card. Ideas and Done are
// hidden until asked for. Filters for holder, project, tag and due date
// work on what the server sent. Scope, filters and the Ideas/Done toggles
// are remembered in the browser (card-todo.ts). A card opens the board's card panel.
// Cards are dragged between columns with the board's rules and look
// (card-drag.ts): a dropped card goes to the end of that column in its
// own project; within a column nothing moves (a column mixes projects,
// the order is per project). Refreshes on every card change.
// "New card" creates a card in Ideas or Ready of a chosen project (the one used
// last here, remembered with the other settings); the server makes it
// the person's when that project has no default agent.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Plus, RefreshCw, X } from 'lucide-react';
import { api, type AgentInfo, type CardColumn, type ModelOption, type OverviewCardInfo, type ProjectInfo } from '../lib/api';
import { inkVars } from '../lib/colors';
import { useActivity } from './ActivityProvider';
import { CardFront, CardPanel, COLUMNS } from './ProjectBoard';
import { useCardDrag } from './card-drag';
import { defaultNewCardProject, dropRefusal, filterOverview, newCardProjects, NO_OVERVIEW_FILTERS, overviewColumnCards, overviewColumns, overviewDropTarget, overviewOptions, readOverviewPrefs, writeOverviewPrefs, type OverviewFilters } from './card-todo';
import { btn, iconBtn, input, mono } from './projects-ui';

/** The chip naming a card's project, in the project's colour. */
export function ProjectTag({ project }: { project: { name: string; color?: string } }) {
  const color = project.color || 'var(--text-2)';
  const hex = color.startsWith('#');
  return (
    <div style={{ marginBottom: 3 }}>
      <span data-testid="overview-project-chip" className={hex ? 'agent-ink' : undefined}
        style={{
          ...mono, fontSize: 10, padding: '0 6px', borderRadius: 4, display: 'inline-block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          background: hex ? `${color}22` : 'var(--bg-3)', border: `1px solid ${hex ? `${color}66` : 'var(--bg-3)'}`, ...(hex ? inkVars(color) : { color }),
        }}>
        {project.name}
      </span>
    </div>
  );
}

const select: React.CSSProperties = { ...input, width: 'auto', padding: '3px 6px', fontSize: 12 };

export function ProjectsOverview({
  projects,
  agents,
  models,
  tools,
  onOpenChat,
  onOpenTmux,
}: {
  projects: ProjectInfo[];
  agents: AgentInfo[];
  models: ModelOption[];
  tools: string[];
  onOpenChat?: (agent: string, sessionId: string) => void;
  onOpenTmux?: (name: string) => void;
}) {
  const activity = useActivity();
  const [prefs] = useState(readOverviewPrefs);
  const [scope, setScope] = useState<'default' | 'all'>(prefs.scope);
  const [cards, setCards] = useState<OverviewCardInfo[] | null>(null);
  const [filters, setFilters] = useState<OverviewFilters>(prefs.filters);
  const [show, setShow] = useState(prefs.show);
  const [newCardProject, setNewCardProject] = useState(prefs.newCardProject);
  const [newCardColumn, setNewCardColumn] = useState(prefs.newCardColumn);
  useEffect(() => writeOverviewPrefs({ scope, filters, show, newCardProject, newCardColumn }), [scope, filters, show, newCardProject, newCardColumn]);
  // The New card form: open or not, its title and project.
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newProject, setNewProject] = useState('');
  const [open, setOpen] = useState<{ project: string; id: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const drag = useCardDrag();
  const keyOf = (c: OverviewCardInfo) => `${c.project.slug}/${c.id}`;

  const load = useCallback(async () => {
    try {
      const r = await api.overviewCards({ scope });
      setCards(r.cards);
    } catch (e) {
      setError((e as Error).message);
      setCards((c) => c ?? []);
    }
  }, [scope]);
  useEffect(() => void load(), [load]);
  // Live: a change of any card, on any board.
  const change = activity?.cardChange;
  useEffect(() => {
    if (change) void load();
  }, [change?.seq]);
  const streaming = activity?.streamingSessions;
  const isRunning = (c: OverviewCardInfo) => (streaming ? Boolean(c.run && streaming.has(`${c.run.agent}::${c.run.session}`)) : c.running);

  const options = useMemo(() => overviewOptions(cards ?? []), [cards]);
  const visible = useMemo(() => filterOverview(cards ?? [], filters), [cards, filters]);
  const columns = overviewColumns(COLUMNS, show);
  const projectOf = (slug: string) => projects.find((p) => p.slug === slug);
  const openProject = open ? projectOf(open.project) : undefined;
  const set = (p: Partial<OverviewFilters>) => setFilters((f) => ({ ...f, ...p }));
  const filtered = filters.holder || filters.project || filters.tag || filters.due;

  /** A card dropped on a column: to its end, in the card's own project,
   *  by the board's route and rules; its own column: nothing. */
  const drop = async (column: CardColumn) => {
    const key = drag.dragId;
    drag.end();
    const card = (cards ?? []).find((c) => keyOf(c) === key);
    if (!card || !overviewDropTarget(card, column)) return;
    const refusal = dropRefusal(card, column);
    if (refusal) {
      setError(refusal);
      return;
    }
    setError(null);
    try {
      await api.moveCard(card.project.slug, card.id, column);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const targets = useMemo(() => newCardProjects(projects), [projects]);
  const startNew = () => {
    setNewTitle('');
    setNewProject(defaultNewCardProject(projects, newCardProject));
    setAdding(true);
  };
  /** A new card in Ideas or Ready of the chosen project; it is the
   *  person's when that project has no default agent (the server decides). */
  const create = async () => {
    const title = newTitle.trim();
    if (!title || !newProject) return;
    setError(null);
    try {
      const card = await api.createCard(newProject, { title, column: newCardColumn });
      setNewCardProject(newProject);
      // Show the column it went to.
      if (newCardColumn === 'ideas' && !show.ideas) setShow({ ...show, ideas: true });
      setAdding(false);
      setNewTitle('');
      await load();
      setOpen({ project: newProject, id: card.id });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!cards) return <div style={{ padding: 16, color: 'var(--text-2)' }}>Loading all cards…</div>;

  return (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="overview">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px', borderBottom: '1px solid var(--bg-3)', fontSize: 12, flexWrap: 'wrap' }}>
        <select data-testid="overview-scope" style={select} value={scope} onChange={(e) => setScope(e.target.value as 'default' | 'all')}
          title="Default: what concerns you — cards you hold, in Review, needing you, starred, and every card of a project shown in All cards">
          <option value="default">Default</option>
          <option value="all">Everything</option>
        </select>
        <select data-testid="overview-holder" style={select} value={filters.holder} onChange={(e) => set({ holder: e.target.value })}>
          <option value="">Any holder</option>
          <option value="person">You</option>
          {options.agents.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
        <select data-testid="overview-project" style={select} value={filters.project} onChange={(e) => set({ project: e.target.value })}>
          <option value="">All projects</option>
          {options.projects.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
        </select>
        <select data-testid="overview-tag" style={select} value={filters.tag} onChange={(e) => set({ tag: e.target.value })}>
          <option value="">Any tag</option>
          {options.tags.map((t) => <option key={t} value={t}>#{t}</option>)}
        </select>
        <select data-testid="overview-due" style={select} value={filters.due} onChange={(e) => set({ due: e.target.value as OverviewFilters['due'] })}>
          <option value="">Any due date</option>
          <option value="overdue">Overdue</option>
          <option value="today">Today</option>
          <option value="week">This week</option>
        </select>
        {filtered && <button type="button" style={btn()} onClick={() => setFilters(NO_OVERVIEW_FILTERS)}>Clear filters</button>}
        <button type="button" data-testid="overview-new" style={btn(false, targets.length === 0)} disabled={targets.length === 0}
          title={targets.length === 0 ? 'Create a project first' : 'A new card in Ideas or Ready of a project'} onClick={startNew}>
          <Plus size={13} /> New card
        </button>
        <span style={{ flex: 1 }} />
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-2)', cursor: 'pointer' }}>
          <input type="checkbox" data-testid="overview-show-ideas" checked={show.ideas} onChange={(e) => setShow({ ...show, ideas: e.target.checked })} /> Ideas
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text-2)', cursor: 'pointer' }}>
          <input type="checkbox" data-testid="overview-show-done" checked={show.done} onChange={(e) => setShow({ ...show, done: e.target.checked })} /> Done
        </label>
        <button type="button" style={iconBtn} onClick={() => void load()} title="Reload"><RefreshCw size={13} /></button>
      </div>
      {adding && (
        <div data-testid="overview-new-form" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderBottom: '1px solid var(--bg-3)', fontSize: 12 }}
          onKeyDown={(e) => { if (e.key === 'Escape') setAdding(false); }}>
          <input data-testid="overview-new-title" autoFocus style={{ ...input, flex: 1, padding: '3px 6px', fontSize: 12 }} placeholder="Title of the new card" value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void create(); }} />
          <select data-testid="overview-new-project" style={select} value={newProject} onChange={(e) => setNewProject(e.target.value)} title="The project the card goes to">
            {targets.map((p) => <option key={p.slug} value={p.slug}>{p.name}</option>)}
          </select>
          <select data-testid="overview-new-column" style={select} value={newCardColumn} onChange={(e) => setNewCardColumn(e.target.value === 'ready' ? 'ready' : 'ideas')} title="The column the card goes to">
            <option value="ideas">Ideas</option>
            <option value="ready">Ready</option>
          </select>
          <button type="button" data-testid="overview-new-create" style={btn(true, !newTitle.trim() || !newProject)} disabled={!newTitle.trim() || !newProject} onClick={() => void create()}>Add</button>
          <button type="button" style={btn()} onClick={() => setAdding(false)}>Cancel</button>
        </div>
      )}
      {error && (
        <div data-testid="overview-error" style={{ padding: '6px 12px', fontSize: 12, color: 'var(--danger)', borderBottom: '1px solid var(--bg-3)', display: 'flex', gap: 6, alignItems: 'center' }}>
          <AlertTriangle size={12} /> <span style={{ flex: 1 }}>{error}</span>
          <button type="button" style={iconBtn} onClick={() => setError(null)} aria-label="dismiss"><X size={12} /></button>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, padding: 8, flex: 1, minHeight: 0, overflowX: 'auto' }}>
        {columns.map((col) => {
          const list = overviewColumnCards(visible, col.key);
          return (
            <div key={col.key} data-testid={`overview-col-${col.key}`}
              {...drag.columnProps(col.key, (column) => void drop(column))}
              style={{ flex: '1 0 190px', minWidth: 190, display: 'flex', flexDirection: 'column', minHeight: 0, borderRadius: 8, background: drag.columnBackground(col.key), border: '1px solid var(--bg-3)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', borderBottom: '1px solid var(--bg-3)' }}>
                <span style={{ fontWeight: 600, fontSize: 12, color: 'var(--text-1)' }}>{col.title}</span>
                <span style={{ ...mono, fontSize: 11, color: 'var(--text-3)' }}>{list.length}</span>
              </div>
              <div style={{ overflowY: 'auto', flex: 1, padding: 6, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {list.map((c) => {
                  const p = projectOf(c.project.slug);
                  if (!p) return null;
                  return (
                    <CardFront key={`${c.project.slug}/${c.id}`} card={c} project={p} running={isRunning(c)}
                      selected={open?.project === c.project.slug && open.id === c.id}
                      onOpen={() => setOpen({ project: c.project.slug, id: c.id })}
                      onDragStart={() => drag.start(keyOf(c))}
                      onDragEnd={drag.end}
                      chip={<ProjectTag project={c.project} />} />
                  );
                })}
                {list.length === 0 && <div style={{ fontSize: 11, color: 'var(--text-3)', padding: 4 }}>—</div>}
              </div>
            </div>
          );
        })}
      </div>
      {cards.length === 0 && (
        <div style={{ position: 'absolute', top: 48, left: 0, right: 0, textAlign: 'center', fontSize: 12, color: 'var(--text-3)', pointerEvents: 'none' }}>
          {scope === 'default' ? 'Nothing waits for you.' : 'No cards on any board.'}
        </div>
      )}
      {open && openProject && (
        <CardPanel
          key={`${open.project}/${open.id}`}
          id={open.id}
          project={openProject}
          agents={agents}
          models={models}
          tools={tools}
          running={(() => { const c = cards.find((x) => x.project.slug === open.project && x.id === open.id); return c ? isRunning(c) : false; })()}
          changeSeq={change?.project === open.project && change.id === open.id ? change.seq : 0}
          onClose={() => setOpen(null)}
          onChanged={() => void load()}
          onOpenChat={onOpenChat}
          onOpenTmux={onOpenTmux}
        />
      )}
    </div>
  );
}
