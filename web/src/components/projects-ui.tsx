// Building blocks the Projects window and its board share: the styles,
// a labelled field, and the execution form (agent, model, mode, tool and
// tool model or builder) that both the project's card defaults and a
// card use.

import type { AgentInfo, CardExecutionInfo, CardExecutionMode, ModelOption } from '../lib/api';

export const mono: React.CSSProperties = { fontFamily: '"JetBrains Mono", monospace' };
export const label: React.CSSProperties = { ...mono, fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-2)', marginBottom: 4 };
export const input: React.CSSProperties = {
  width: '100%', boxSizing: 'border-box', background: 'var(--bg-1)', color: 'var(--text-0)',
  border: '1px solid var(--bg-3)', borderRadius: 6, padding: '6px 8px', fontSize: 13,
};
export const btn = (primary = false, disabled = false): React.CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 6, fontSize: 12,
  cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
  background: primary ? 'var(--accent)' : 'var(--bg-2)', color: primary ? 'var(--bg-0)' : 'var(--text-1)',
  border: `1px solid ${primary ? 'var(--accent)' : 'var(--bg-3)'}`,
});
export const iconBtn: React.CSSProperties = { background: 'none', border: 'none', color: 'var(--text-2)', cursor: 'pointer', padding: 2, display: 'inline-flex' };
export const section: React.CSSProperties = { borderTop: '1px solid var(--bg-3)', paddingTop: 12, marginTop: 4, marginBottom: 12 };
/** The frame that sets working instructions apart: free text the person wrote for the agent. */
export const instructionsBox: React.CSSProperties = { border: '1px solid var(--accent)', borderLeft: '4px solid var(--accent)', borderRadius: 8, padding: '8px 10px', background: 'var(--bg-2)' };

export function Field({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={label}>{title}</div>
      {children}
      {hint && <div style={{ fontSize: 11, color: 'var(--text-3)', marginTop: 3 }}>{hint}</div>}
    </div>
  );
}

export const MODE_LABEL: Record<CardExecutionMode, string> = { self: 'Self', tmux: 'Via tmux', builder: 'Builder' };
export const MODE_HINT: Record<CardExecutionMode, string> = {
  self: 'The agent works on the card itself.',
  tmux: 'The agent drives a coding agent in tmux.',
  builder: 'The agent hands the order to a builder agent.',
};

/**
 * Agent, model, execution, and the tmux or builder fields under them.
 * `fallback` is what applies when a field is left empty (the project's
 * defaults, for a card); its values show in the empty options.
 */
export function ExecutionFields({
  value,
  onChange,
  agents,
  models,
  tools,
  fallback,
  testid,
}: {
  value: CardExecutionInfo;
  onChange: (patch: Partial<CardExecutionInfo>) => void;
  agents: AgentInfo[];
  models: ModelOption[];
  tools: string[];
  fallback?: CardExecutionInfo;
  /** data-testid prefix, e.g. `projects-def` → `projects-def-agent`. */
  testid: string;
}) {
  const chatAgents = agents.filter((a) => a.kind !== 'external');
  const builders = agents.filter((a) => a.kind === 'builder');
  // An empty field on a card takes the project's value: the option says which.
  const empty = (what: string, from?: string) => (fallback && from ? `${from} · default` : `— ${what} —`);
  const mode = value.mode ?? fallback?.mode;
  return (
    <>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
        <Field title="Agent">
          <select data-testid={`${testid}-agent`} style={input} value={value.agent ?? ''} onChange={(e) => onChange({ agent: e.target.value || undefined })}>
            <option value="">{empty('none', fallback?.agent)}</option>
            {chatAgents.map((a) => <option key={a.name} value={a.name}>{a.icon ? `${a.icon} ` : ''}{a.name}{a.kind === 'builder' ? ' (builder)' : ''}</option>)}
            {value.agent && !chatAgents.some((a) => a.name === value.agent) && <option value={value.agent}>{value.agent}</option>}
          </select>
        </Field>
        <Field title="Model">
          <select data-testid={`${testid}-model`} style={input} value={value.model ?? ''} onChange={(e) => onChange({ model: e.target.value || undefined })}>
            <option value="">{empty("the agent's own", fallback?.model)}</option>
            {models.map((m) => <option key={`${m.provider}/${m.id}`} value={m.ref}>{m.ref}{m.alias ? ` (${m.id})` : ''}</option>)}
            {value.model && !models.some((m) => m.ref === value.model) && <option value={value.model}>{value.model}</option>}
          </select>
        </Field>
        <Field title="Execution" {...(mode ? { hint: MODE_HINT[mode] } : {})}>
          <select data-testid={`${testid}-mode`} style={input} value={value.mode ?? ''} onChange={(e) => onChange({ mode: (e.target.value || undefined) as CardExecutionMode | undefined })}>
            <option value="">{empty('not set', fallback?.mode ? MODE_LABEL[fallback.mode] : undefined)}</option>
            {(Object.keys(MODE_LABEL) as CardExecutionMode[]).map((m) => <option key={m} value={m}>{MODE_LABEL[m]}</option>)}
          </select>
        </Field>
      </div>
      {mode === 'tmux' && (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 12 }}>
          <Field title="Coding agent in tmux">
            <select data-testid={`${testid}-tool`} style={input} value={value.tool ?? ''} onChange={(e) => onChange({ tool: e.target.value || undefined })}>
              <option value="">{empty('not set', fallback?.tool)}</option>
              {tools.map((t) => <option key={t} value={t}>{t}</option>)}
              {value.tool && !tools.includes(value.tool) && <option value={value.tool}>{value.tool}</option>}
            </select>
          </Field>
          <Field title="Its model" hint="As that coding agent names it, e.g. deepseek/deepseek-v4-flash for OpenCode.">
            <input data-testid={`${testid}-toolmodel`} style={{ ...input, ...mono }} placeholder={fallback?.toolModel ?? ''} value={value.toolModel ?? ''} onChange={(e) => onChange({ toolModel: e.target.value })} />
          </Field>
        </div>
      )}
      {mode === 'builder' && (
        <Field title="Builder agent" hint={builders.length === 0 ? 'No builder agent exists yet (docs/builder.md).' : undefined}>
          <select data-testid={`${testid}-builder`} style={input} value={value.builder ?? ''} onChange={(e) => onChange({ builder: e.target.value || undefined })}>
            <option value="">{empty('not set', fallback?.builder)}</option>
            {builders.map((a) => <option key={a.name} value={a.name}>{a.icon ? `${a.icon} ` : ''}{a.name}</option>)}
            {value.builder && !builders.some((a) => a.name === value.builder) && <option value={value.builder}>{value.builder}</option>}
          </select>
        </Field>
      )}
    </>
  );
}
