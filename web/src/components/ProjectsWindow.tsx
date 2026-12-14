// Projects window (private/projects-board-design.md §2, stage A). Left:
// every project, filtered by entity and text, archived ones on request,
// and "New project". Right: the selected project as a form — name,
// entity, description, working folder, tags, its pointers (add, label,
// reorder, remove), the defaults its board cards will use, and the
// sessions it is pinned to. Nothing is written while typing: Save turns
// the draft into the same ops the agents' project_update tool uses
// (PATCH /projects/:slug), and the server checks them all or writes
// nothing. Thin-client rule, as in the Team window.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Archive, ArchiveRestore, ArrowDown, ArrowUp, Check, FolderPlus, MessageSquare, Plus, RefreshCw, Save, Trash2, Undo2 } from 'lucide-react';
import {
  api,
  type AgentInfo,
  type CardDefaultsInfo,
  type CardExecutionMode,
  type GlobalSessionRow,
  type ModelOption,
  type ProjectEntityInfo,
  type ProjectInfo,
  type ProjectOp,
} from '../lib/api';

// ── pure helpers (exported for the render test) ───────────────────────

export interface PathRow {
  /** Stable React key. */
  key: string;
  /** The ref this row had on the server; absent for a new row. */
  origRef?: string;
  ref: string;
  label: string;
}

export interface ProjectDraft {
  name: string;
  entity: string;
  description: string;
  color: string;
  workdir: string;
  expires: string;
  tags: string[];
  paths: PathRow[];
  cardDefaults: CardDefaultsInfo;
}

let rowSeq = 0;
export const newRowKey = (): string => `row-${++rowSeq}`;

export function draftFrom(p: ProjectInfo): ProjectDraft {
  return {
    name: p.name,
    entity: p.entity,
    description: p.description ?? '',
    color: p.color ?? '',
    workdir: p.workdir ?? '',
    expires: p.expires ?? '',
    tags: [...p.tags],
    paths: p.paths.map((x) => ({ key: newRowKey(), origRef: x.ref, ref: x.ref, label: x.label ?? '' })),
    cardDefaults: { ...(p.cardDefaults ?? {}) },
  };
}

/** Card defaults as the server stores them: trimmed, empty fields out,
 *  tool fields only for tmux, the builder only for builder. */
export function normDefaults(d: CardDefaultsInfo): CardDefaultsInfo | null {
  const out: CardDefaultsInfo = {};
  const put = (k: 'agent' | 'model' | 'tool' | 'toolModel' | 'builder' | 'instructions', v: string | undefined) => {
    const t = v?.trim();
    if (t) out[k] = t;
  };
  put('agent', d.agent);
  put('model', d.model);
  if (d.mode) out.mode = d.mode;
  if (d.mode === 'tmux') {
    put('tool', d.tool);
    put('toolModel', d.toolModel);
  }
  if (d.mode === 'builder') put('builder', d.builder);
  put('instructions', d.instructions);
  return Object.keys(out).length > 0 ? out : null;
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The ops that turn `server` into `draft`, in an order the server can apply. */
export function projectDiffOps(server: ProjectInfo, draft: ProjectDraft): ProjectOp[] {
  const ops: ProjectOp[] = [];
  if (draft.name.trim() !== server.name) ops.push({ op: 'set_field', field: 'name', value: draft.name.trim() });
  if (draft.entity !== server.entity) ops.push({ op: 'set_entity', entity: draft.entity });
  const field = (f: 'description' | 'color' | 'workdir' | 'expires', now: string, was: string | null | undefined) => {
    const v = f === 'description' ? now : now.trim();
    if (v !== (was ?? '')) ops.push({ op: 'set_field', field: f, value: v === '' ? null : v });
  };
  field('description', draft.description, server.description);
  field('color', draft.color, server.color);
  field('workdir', draft.workdir, server.workdir);
  field('expires', draft.expires, server.expires);
  const tags = draft.tags.map((t) => t.trim()).filter(Boolean);
  if (!sameJson(tags, server.tags)) ops.push({ op: 'set_tags', tags });

  // Pointers: removed, then label changes and additions, then the order.
  const rows = draft.paths.map((r) => ({ ...r, ref: r.ref.trim(), label: r.label.trim() })).filter((r) => r.ref !== '');
  const kept = new Set(rows.filter((r) => r.origRef !== undefined && r.ref === r.origRef).map((r) => r.ref));
  for (const p of server.paths) if (!kept.has(p.ref)) ops.push({ op: 'remove_path', ref: p.ref });
  const order: string[] = server.paths.filter((p) => kept.has(p.ref)).map((p) => p.ref);
  for (const r of rows) {
    if (r.origRef !== undefined && r.ref === r.origRef) {
      const was = server.paths.find((p) => p.ref === r.ref)?.label ?? '';
      if (r.label !== was) ops.push({ op: 'set_path_label', ref: r.ref, label: r.label === '' ? null : r.label });
    } else {
      ops.push({ op: 'add_path', ref: r.ref, ...(r.label ? { label: r.label } : {}) });
      order.push(r.ref);
    }
  }
  const wanted = rows.map((r) => r.ref);
  if (!sameJson(order, wanted)) wanted.forEach((ref, index) => ops.push({ op: 'move_path', ref, index }));

  const d = normDefaults(draft.cardDefaults);
  if (!sameJson(d, server.cardDefaults ? normDefaults(server.cardDefaults) : null)) ops.push({ op: 'set_card_defaults', defaults: d });
  return ops;
}

/** A project slug from its name: lowercase, umlauts spelled out, dashes. */
export function slugFromName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** The kind of pointer, read from the shape of the ref (src/projects/scheme.ts). */
export function pointerKind(ref: string): 'local' | 'url' | 'resource' | '?' {
  const r = ref.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(r)) return 'url';
  if (r.startsWith('~/') || r === '~' || r.startsWith('/')) return 'local';
  if (/^[a-z0-9_-]+:\//.test(r)) return 'resource';
  return '?';
}

// ── styles (same building blocks as the Team window) ──────────────────

const mono: React.CSSProperties = { fontFamily: '"JetBrains Mono", monospace' };
const label: React.CSSProperties = { ...mono, fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-2)', marginBottom: 4 };
const input: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box', background: 'var(--bg-1)', color: 'var(--text-0)',
  border: '1px solid var(--bg-3)', borderRadius: 6, padding: '6px 8px', fontSize: 13,
};
const btn = (primary = false, disabled = false): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 6, fontSize: 12,
  cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
  background: primary ? 'var(--accent)' : 'var(--bg-2)', color: primary ? 'var(--bg-0)' : 'var(--text-1)',
  border: `1px solid ${primary ? 'var(--accent)' : 'var(--bg-3)'}`,
});
const iconBtn: React.CSSProperties = { background: 'none', border: 'none', color: 'var(--text-2)', cursor: 'pointer', padding: 2, display: 'inline-flex' };
const section: React.CSSProperties = { borderTop: '1px solid var(--bg-3)', paddingTop: 12, marginTop: 4, marginBottom: 12 };

function Field({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={label}>{title}</div>
      {children}
      {hint && <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 3 }}>{hint}</div>}
    </div>
  );
}

const MODE_LABEL: Record<CardExecutionMode, string> = { self: 'Self', tmux: 'Via tmux', builder: 'Builder' };
const MODE_HINT: Record<CardExecutionMode, string> = {
  self: 'The agent works on the card itself.',
  tmux: 'The agent drives a coding agent in tmux.',
  builder: 'The agent hands the order to a builder agent.',
};

// ── the window ────────────────────────────────────────────────────────

export function ProjectsWindow({ onOpenChat }: { onOpenChat?: (agent: string, sessionId: string) => void }) {
  const [projects, setProjects] = useState<ProjectInfo[] | null>(null);
  const [entities, setEntities] = useState<ProjectEntityInfo[]>([]);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [tools, setTools] = useState<string[]>([]);
  const [sessions, setSessions] = useState<GlobalSessionRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null); // a slug, or 'new'
  const [draft, setDraft] = useState<ProjectDraft | null>(null);
  const [search, setSearch] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newSlug, setNewSlug] = useState('');
  const [slugEdited, setSlugEdited] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [ps, es] = await Promise.all([api.projects(true), api.projectEntities()]);
      setProjects(ps);
      setEntities(es);
    } catch (e) {
      setError((e as Error).message);
      setProjects([]);
    }
    // Pickers and the session list are extras; the form works without them.
    void api.agents().then(setAgents).catch(() => undefined);
    void api.models().then(setModels).catch(() => undefined);
    void api.projectCardOptions().then((o) => setTools(o.tools)).catch(() => undefined);
    void api.globalSessions({ includeArchived: false }).then(setSessions).catch(() => undefined);
  }, []);
  useEffect(() => void load(), [load]);

  const current = useMemo(() => projects?.find((p) => p.slug === selected) ?? null, [projects, selected]);
  const ops = useMemo(() => (current && draft ? projectDiffOps(current, draft) : []), [current, draft]);
  const dirty = selected === 'new' ? Boolean(draft?.name.trim()) : ops.length > 0;

  const select = (slug: string | null) => {
    if (dirty && !window.confirm('Discard the unsaved changes?')) return;
    setError(null);
    setNotice(null);
    setSelected(slug);
    const p = projects?.find((x) => x.slug === slug);
    setDraft(p ? draftFrom(p) : null);
  };

  const startNew = () => {
    if (dirty && !window.confirm('Discard the unsaved changes?')) return;
    setError(null);
    setNotice(null);
    setSelected('new');
    setNewSlug('');
    setSlugEdited(false);
    setDraft({ name: '', entity: entityFilter || entities[0]?.slug || '', description: '', color: '', workdir: '', expires: '', tags: [], paths: [], cardDefaults: {} });
  };

  const upd = (patch: Partial<ProjectDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const updDefaults = (patch: Partial<CardDefaultsInfo>) => setDraft((d) => (d ? { ...d, cardDefaults: { ...d.cardDefaults, ...patch } } : d));
  const updRow = (key: string, patch: Partial<PathRow>) => setDraft((d) => (d ? { ...d, paths: d.paths.map((r) => (r.key === key ? { ...r, ...patch } : r)) } : d));
  const moveRow = (key: string, by: number) =>
    setDraft((d) => {
      if (!d) return d;
      const i = d.paths.findIndex((r) => r.key === key);
      const j = i + by;
      if (i < 0 || j < 0 || j >= d.paths.length) return d;
      const paths = [...d.paths];
      [paths[i], paths[j]] = [paths[j]!, paths[i]!];
      return { ...d, paths };
    });

  const replaceProject = (p: ProjectInfo) => setProjects((ps) => [p, ...(ps ?? []).filter((x) => x.slug !== p.slug)]);

  const save = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      if (selected === 'new') {
        const slug = (slugEdited ? newSlug : slugFromName(draft.name)).trim();
        const d = normDefaults(draft.cardDefaults);
        const paths = draft.paths.filter((r) => r.ref.trim()).map((r) => ({ ref: r.ref.trim(), ...(r.label.trim() ? { label: r.label.trim() } : {}) }));
        const p = await api.createProject({
          slug,
          name: draft.name.trim(),
          entity: draft.entity,
          ...(draft.description.trim() ? { description: draft.description } : {}),
          ...(draft.workdir.trim() ? { workdir: draft.workdir.trim() } : {}),
          ...(draft.tags.length ? { tags: draft.tags } : {}),
          ...(paths.length ? { paths } : {}),
          ...(d ? { cardDefaults: d } : {}),
        });
        replaceProject(p);
        setSelected(p.slug);
        setDraft(draftFrom(p));
        setNotice('created');
      } else if (current) {
        const p = await api.patchProject(current.slug, ops);
        replaceProject(p);
        setDraft(draftFrom(p));
        setNotice('saved');
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const setArchived = async (archived: boolean) => {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const p = await api.patchProject(current.slug, [archived ? { op: 'archive' } : { op: 'unarchive' }]);
      replaceProject(p);
      setDraft(draftFrom(p));
      setNotice(archived ? 'archived' : 'restored');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!projects) return <div style={{ padding: 16, color: 'var(--text-2)' }} data-testid="projects-loading">Loading…</div>;

  const entityLabel = (slug: string) => entities.find((e) => e.slug === slug)?.label ?? slug;
  const q = search.trim().toLowerCase();
  const visible = projects
    .filter((p) => showArchived || !p.archived)
    .filter((p) => !entityFilter || p.entity === entityFilter)
    .filter((p) => !q || [p.name, p.slug, p.description ?? '', ...p.tags].some((s) => s.toLowerCase().includes(q)))
    .sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name));
  const chatAgents = agents.filter((a) => a.kind !== 'external');
  const builders = agents.filter((a) => a.kind === 'builder');
  const pinned = current
    ? sessions.filter((s) => s.projectSlug === current.slug).sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
    : [];
  const d = draft?.cardDefaults ?? {};

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }} data-testid="projects-window">
      {error && (
        <div data-testid="projects-error" style={{ padding: '6px 12px', borderBottom: '1px solid var(--bg-3)', fontSize: 12, color: 'var(--danger)' }}>
          <AlertTriangle size={12} className="icon-inline" /> {error}
        </div>
      )}
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        {/* List */}
        <div style={{ width: 290, flexShrink: 0, borderRight: '1px solid var(--bg-3)', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6, borderBottom: '1px solid var(--bg-3)' }}>
            <div style={{ display: 'flex', gap: 6 }}>
              <input data-testid="projects-search" style={input} placeholder="Search projects" value={search} onChange={(e) => setSearch(e.target.value)} />
              <button type="button" style={btn(false, busy)} disabled={busy} onClick={() => void load()} title="Reload"><RefreshCw size={13} /></button>
            </div>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <select data-testid="projects-entity-filter" style={{ ...input, flex: 1 }} value={entityFilter} onChange={(e) => setEntityFilter(e.target.value)}>
                <option value="">All entities</option>
                {entities.map((e) => <option key={e.slug} value={e.slug}>{e.label}</option>)}
              </select>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-2)', whiteSpace: 'nowrap', cursor: 'pointer' }}>
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> archived
              </label>
            </div>
            <button type="button" data-testid="projects-new" style={btn(true, entities.length === 0)} disabled={entities.length === 0} onClick={startNew}
              title={entities.length === 0 ? 'Add an entity under projects.entities in config.yaml first' : undefined}>
              <FolderPlus size={14} /> New project
            </button>
          </div>
          <div style={{ overflowY: 'auto', flex: 1, padding: 6 }}>
            {visible.length === 0 && <div style={{ padding: 10, color: 'var(--text-3)', fontSize: 12 }}>No projects match.</div>}
            {visible.map((p) => (
              <div
                key={p.slug}
                data-testid={`projects-item-${p.slug}`}
                onClick={() => select(p.slug)}
                style={{
                  padding: '6px 8px', borderRadius: 8, marginBottom: 4, cursor: 'pointer', opacity: p.archived ? 0.55 : 1,
                  background: selected === p.slug ? 'var(--bg-3)' : 'transparent',
                  borderLeft: `3px solid ${p.color || 'var(--bg-3)'}`,
                }}
              >
                <div style={{ fontWeight: 600, color: 'var(--text-0)', fontSize: 13 }}>{p.name}</div>
                <div style={{ fontSize: 11, color: 'var(--text-2)' }}>
                  {entityLabel(p.entity)} · {p.paths.length} pointer{p.paths.length === 1 ? '' : 's'}{p.archived ? ' · archived' : ''}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Detail */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          {!draft && <div style={{ padding: 16, color: 'var(--text-2)' }}>Select a project on the left, or create a new one.</div>}
          {draft && (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid var(--bg-3)' }}>
                <span style={{ fontWeight: 700, color: 'var(--text-0)' }}>{selected === 'new' ? 'New project' : current?.name}</span>
                {current && <span style={{ ...mono, fontSize: 11, color: 'var(--text-3)' }}>{current.slug}</span>}
                {current?.archived && <span style={{ ...mono, fontSize: 10, color: 'var(--warn)' }}>ARCHIVED</span>}
                <span style={{ flex: 1 }} />
                {dirty && <span style={{ fontSize: 12, color: 'var(--warn)' }}>unsaved changes</span>}
                {!dirty && notice && <span style={{ fontSize: 12, color: 'var(--ok)' }}><Check size={12} className="icon-inline" /> {notice}</span>}
                {current && (
                  <button type="button" style={btn(false, busy || dirty)} disabled={busy || dirty} onClick={() => void setArchived(!current.archived)}
                    title={current.archived ? 'Restore the project' : 'Archive: hidden from lists, pins keep working, nothing is deleted'}>
                    {current.archived ? <><ArchiveRestore size={13} /> Restore</> : <><Archive size={13} /> Archive</>}
                  </button>
                )}
                <button type="button" style={btn(false, !dirty || busy)} disabled={!dirty || busy}
                  onClick={() => { setError(null); if (current) setDraft(draftFrom(current)); else setDraft({ ...draft, name: '', description: '', workdir: '', tags: [], paths: [], cardDefaults: {} }); }} title="Discard unsaved changes">
                  <Undo2 size={13} /> Discard
                </button>
                <button type="button" data-testid="projects-save" style={btn(true, !dirty || busy)} disabled={!dirty || busy} onClick={() => void save()}>
                  <Save size={13} /> {selected === 'new' ? 'Create' : 'Save'}
                </button>
              </div>

              <div style={{ padding: 12, overflowY: 'auto', flex: 1, minHeight: 0 }} data-testid="projects-form">
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <Field title="Name">
                    <input data-testid="projects-name" style={input} value={draft.name} onChange={(e) => upd({ name: e.target.value })} />
                  </Field>
                  {selected === 'new' ? (
                    <Field title="Slug" hint="Fixed once created — sessions refer to it.">
                      <input data-testid="projects-slug" style={{ ...input, ...mono }} value={slugEdited ? newSlug : slugFromName(draft.name)}
                        onChange={(e) => { setSlugEdited(true); setNewSlug(e.target.value.toLowerCase()); }} />
                    </Field>
                  ) : (
                    <Field title="Entity">
                      <select data-testid="projects-entity" style={input} value={draft.entity} onChange={(e) => upd({ entity: e.target.value })}>
                        {entities.map((e) => <option key={e.slug} value={e.slug}>{e.label}</option>)}
                        {!entities.some((e) => e.slug === draft.entity) && <option value={draft.entity}>{draft.entity} (not in config)</option>}
                      </select>
                    </Field>
                  )}
                </div>
                {selected === 'new' && (
                  <Field title="Entity">
                    <select data-testid="projects-entity" style={input} value={draft.entity} onChange={(e) => upd({ entity: e.target.value })}>
                      {entities.map((e) => <option key={e.slug} value={e.slug}>{e.label}</option>)}
                    </select>
                  </Field>
                )}
                <Field title="Description" hint="Shown to the agent in every turn of a session this project is pinned to.">
                  <textarea style={{ ...input, minHeight: 56 }} value={draft.description} onChange={(e) => upd({ description: e.target.value })} />
                </Field>
                <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr', gap: 12 }}>
                  <Field title="Working folder" hint="Relative paths and exec run here while the project is pinned. Created on pinning if missing.">
                    <input data-testid="projects-workdir" style={{ ...input, ...mono }} placeholder="~/code/my-repo" value={draft.workdir} onChange={(e) => upd({ workdir: e.target.value })} />
                  </Field>
                  <Field title="Color">
                    <div style={{ display: 'flex', gap: 6 }}>
                      {/* A colour input cannot be empty: without a colour of its own the
                          project shows a faded picker, not a colour it does not have. */}
                      <input type="color" aria-label="pick a color" title={draft.color ? draft.color : 'No color — pick one'}
                        value={/^#[0-9a-f]{6}$/i.test(draft.color) ? draft.color : '#888888'} onChange={(e) => upd({ color: e.target.value })}
                        style={{ width: 34, height: 32, padding: 0, border: '1px solid var(--bg-3)', borderRadius: 6, background: 'var(--bg-1)', opacity: draft.color ? 1 : 0.3 }} />
                      <input style={{ ...input, ...mono }} placeholder="none" value={draft.color} onChange={(e) => upd({ color: e.target.value })} />
                    </div>
                  </Field>
                  <Field title="Expires" hint="Information only.">
                    <input type="date" style={input} value={draft.expires.slice(0, 10)} onChange={(e) => upd({ expires: e.target.value })} />
                  </Field>
                </div>
                <Field title="Tags" hint="Comma-separated.">
                  <input style={input} value={draft.tags.join(', ')} onChange={(e) => upd({ tags: e.target.value.split(',').map((t) => t.trimStart()) })} />
                </Field>

                {/* Pointers */}
                <div style={section}>
                  <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
                    <div style={{ ...label, marginBottom: 0 }}>Pointers</div>
                    <span style={{ fontSize: 11, color: 'var(--text-3)', marginLeft: 8 }}>~/local · https://url · resource:/path on another machine</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" data-testid="projects-add-path" style={btn()} onClick={() => upd({ paths: [...draft.paths, { key: newRowKey(), ref: '', label: '' }] })}>
                      <Plus size={12} /> Add
                    </button>
                  </div>
                  {draft.paths.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-3)' }}>No pointers yet.</div>}
                  {draft.paths.map((r, i) => (
                    <div key={r.key} data-testid="projects-path-row" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ ...mono, fontSize: 10, width: 58, textAlign: 'center', color: pointerKind(r.ref) === '?' && r.ref.trim() ? 'var(--danger)' : 'var(--text-3)' }}>
                        {r.ref.trim() ? `[${pointerKind(r.ref)}]` : ''}
                      </span>
                      <input style={{ ...input, ...mono, flex: 3 }} placeholder="~/path, https://…, host:/path" value={r.ref} onChange={(e) => updRow(r.key, { ref: e.target.value })} />
                      <input style={{ ...input, flex: 2 }} placeholder="label (optional)" value={r.label} onChange={(e) => updRow(r.key, { label: e.target.value })} />
                      <button type="button" style={iconBtn} disabled={i === 0} onClick={() => moveRow(r.key, -1)} aria-label="move up"><ArrowUp size={14} /></button>
                      <button type="button" style={iconBtn} disabled={i === draft.paths.length - 1} onClick={() => moveRow(r.key, 1)} aria-label="move down"><ArrowDown size={14} /></button>
                      <button type="button" style={iconBtn} onClick={() => upd({ paths: draft.paths.filter((x) => x.key !== r.key) })} aria-label="remove pointer"><Trash2 size={14} /></button>
                    </div>
                  ))}
                </div>

                {/* Card defaults */}
                <div style={section} data-testid="projects-card-defaults">
                  <div style={label}>Card defaults</div>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 8 }}>
                    What a card on this project's board uses when it does not say otherwise.
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
                    <Field title="Agent">
                      <select data-testid="projects-def-agent" style={input} value={d.agent ?? ''} onChange={(e) => updDefaults({ agent: e.target.value })}>
                        <option value="">— none —</option>
                        {chatAgents.map((a) => <option key={a.name} value={a.name}>{a.icon ? `${a.icon} ` : ''}{a.name}{a.kind === 'builder' ? ' (builder)' : ''}</option>)}
                        {d.agent && !chatAgents.some((a) => a.name === d.agent) && <option value={d.agent}>{d.agent}</option>}
                      </select>
                    </Field>
                    <Field title="Model">
                      <select data-testid="projects-def-model" style={input} value={d.model ?? ''} onChange={(e) => updDefaults({ model: e.target.value })}>
                        <option value="">— the agent's own —</option>
                        {models.map((m) => <option key={`${m.provider}/${m.id}`} value={m.ref}>{m.ref}{m.alias ? ` (${m.id})` : ''}</option>)}
                        {d.model && !models.some((m) => m.ref === d.model) && <option value={d.model}>{d.model}</option>}
                      </select>
                    </Field>
                    <Field title="Execution" {...(d.mode ? { hint: MODE_HINT[d.mode] } : {})}>
                      <select data-testid="projects-def-mode" style={input} value={d.mode ?? ''} onChange={(e) => updDefaults({ mode: (e.target.value || undefined) as CardExecutionMode | undefined })}>
                        <option value="">— not set —</option>
                        {(Object.keys(MODE_LABEL) as CardExecutionMode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
                      </select>
                    </Field>
                  </div>
                  {d.mode === 'tmux' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 12 }}>
                      <Field title="Coding agent in tmux">
                        <select data-testid="projects-def-tool" style={input} value={d.tool ?? ''} onChange={(e) => updDefaults({ tool: e.target.value })}>
                          <option value="">— not set —</option>
                          {tools.map((t) => <option key={t} value={t}>{t}</option>)}
                          {d.tool && !tools.includes(d.tool) && <option value={d.tool}>{d.tool}</option>}
                        </select>
                      </Field>
                      <Field title="Its model" hint="As that coding agent names it, e.g. deepseek/deepseek-v4-flash for OpenCode.">
                        <input data-testid="projects-def-toolmodel" style={{ ...input, ...mono }} value={d.toolModel ?? ''} onChange={(e) => updDefaults({ toolModel: e.target.value })} />
                      </Field>
                    </div>
                  )}
                  {d.mode === 'builder' && (
                    <Field title="Builder agent" hint={builders.length === 0 ? 'No builder agent exists yet (docs/builder.md).' : undefined}>
                      <select data-testid="projects-def-builder" style={input} value={d.builder ?? ''} onChange={(e) => updDefaults({ builder: e.target.value })}>
                        <option value="">— not set —</option>
                        {builders.map((a) => <option key={a.name} value={a.name}>{a.icon ? `${a.icon} ` : ''}{a.name}</option>)}
                        {d.builder && !builders.some((a) => a.name === d.builder) && <option value={d.builder}>{d.builder}</option>}
                      </select>
                    </Field>
                  )}
                  <div style={{ border: '1px solid var(--accent)', borderLeft: '4px solid var(--accent)', borderRadius: 8, padding: '8px 10px', background: 'var(--bg-2)' }}>
                    <div style={{ ...label, color: 'var(--accent)' }}>Working instructions for every card</div>
                    <textarea data-testid="projects-def-instructions" style={{ ...input, minHeight: 70 }}
                      placeholder="e.g. Run npm test before handing in. You may open as many tmux sessions as you need."
                      value={d.instructions ?? ''} onChange={(e) => updDefaults({ instructions: e.target.value })} />
                    <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 3 }}>Free text. A card's own instructions come after these and take precedence.</div>
                  </div>
                </div>

                {/* Sessions */}
                {current && (
                  <div style={section}>
                    <div style={label}>Pinned in {pinned.length} session{pinned.length === 1 ? '' : 's'}</div>
                    {pinned.length === 0 && <div style={{ fontSize: 12, color: 'var(--text-3)' }}>Pin it in a chat with /project {current.slug} or the folder button in the chat header.</div>}
                    {pinned.map((s) => (
                      <div key={`${s.agent}/${s.sessionId}`} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', fontSize: 13 }}>
                        <span>{s.agentIcon ?? '🤖'}</span>
                        <span style={{ fontWeight: 600, color: 'var(--text-0)' }}>{s.agent}</span>
                        <span style={{ ...mono, fontSize: 11, color: 'var(--text-2)' }}>{s.slug}</span>
                        <span style={{ fontSize: 11, color: 'var(--text-3)' }}>{s.lastActivity ? new Date(s.lastActivity).toLocaleString() : ''}</span>
                        <span style={{ flex: 1 }} />
                        {onOpenChat && (
                          <button type="button" style={{ ...btn(), padding: '2px 8px' }} onClick={() => onOpenChat(s.agent, s.sessionId)}>
                            <MessageSquare size={12} /> open
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
