// Right-click on the terminal: on which machine it opens. A plain click
// opens one on the machine somora runs on, as always.

import { useEffect, useState } from 'react';
import { AlertTriangle, Laptop, Server, Square } from 'lucide-react';
import { api, type TerminalTarget } from '../lib/api';
import { ContextMenu, MenuItem, menuHeader } from './ContextMenu';

interface Props {
  x: number;
  y: number;
  onClose: () => void;
  /** Without a target: the machine somora runs on. */
  onOpen: (target?: string) => void;
}

export function TerminalMenu({ x, y, onClose, onOpen }: Props) {
  const [targets, setTargets] = useState<TerminalTarget[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .terminalTargets()
      .then((list) => !cancelled && setTargets(list))
      .catch((err) => !cancelled && setError((err as Error).message));
    return () => {
      cancelled = true;
    };
  }, []);

  const open = (target?: string) => {
    onOpen(target);
    onClose();
  };

  return (
    <ContextMenu x={x} y={y} label="Terminal menu" testId="terminal-menu" onClose={onClose}>
      <div style={menuHeader}>
        <Square size={13} strokeWidth={1.5} />
        <span style={{ fontWeight: 600, color: 'var(--text-0)' }}>terminal</span>
        <span style={{ color: 'var(--text-3)' }}>· open on</span>
      </div>
      <MenuItem icon={<Server size={13} />} label="somora server" hint="default" testId="terminal-on-server" onClick={() => open()} />
      {targets?.map((t) => (
        <MenuItem
          key={t.name}
          icon={t.kind === 'client' ? <Laptop size={13} /> : <Server size={13} />}
          label={t.name}
          hint={t.unavailable ?? (t.kind === 'client' ? 'paired' : 'ssh')}
          {...(t.description ? { title: t.description } : {})}
          disabled={!!t.unavailable}
          testId={`terminal-on-${t.name}`}
          onClick={() => open(t.name)}
        />
      ))}
      {targets === null && !error && <div style={muted}>Loading…</div>}
      {targets?.length === 0 && <div style={muted}>Machines you add under Settings → Remote machines appear here.</div>}
      {error && (
        <div style={{ ...muted, color: 'var(--danger, #e5534b)' }}>
          <AlertTriangle size={11} className="icon-inline" /> {error}
        </div>
      )}
    </ContextMenu>
  );
}

const muted: React.CSSProperties = { padding: '4px 8px', color: 'var(--text-3)', fontSize: 11 };
