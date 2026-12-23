// A menu at the pointer, for a right-click: on an agent's tile, on the
// terminal. Rendered into a portal on <body> so it sits above windows
// and the taskbar; nudged back inside the viewport when it would spill.
// Visual language mirrors ChatMenuPopover / SlashCommandPopup.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { swallowClickAfterContextMenu } from '../lib/ctrl-click';

const MENU_WIDTH = 260;

interface Props {
  /** Pointer position of the right-click, viewport coordinates. */
  x: number;
  y: number;
  label: string;
  testId: string;
  onClose: () => void;
  children: ReactNode;
}

export function ContextMenu({ x, y, label, testId, onClose, children }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // Measured after every render: what is in the menu comes and grows.
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
    const top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
    if (left !== pos.left || top !== pos.top) setPos({ left, top });
  });

  // Close on outside press, Esc, another context menu, resize.
  useEffect(() => {
    const inside = (e: MouseEvent) => !!ref.current?.contains(e.target as Node);
    function onDown(e: MouseEvent) {
      if (!inside(e)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    }
    function onCtx(e: MouseEvent) {
      if (inside(e)) e.preventDefault();
      else onClose();
    }
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('contextmenu', onCtx, true);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('contextmenu', onCtx, true);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      data-testid={testId}
      className="agent-context-menu"
      style={{
        position: 'fixed',
        left: pos.left,
        top: pos.top,
        zIndex: 10000,
        width: MENU_WIDTH,
        maxHeight: 'calc(100vh - 8px)',
        overflowY: 'auto',
        background: 'var(--bg-2)',
        border: '1px solid var(--line)',
        borderRadius: 6,
        boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
        fontFamily: '"JetBrains Mono", monospace',
        fontSize: 12,
        color: 'var(--text-1)',
        padding: 4,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      // The menu opens under the pointer; WebKit's click after a
      // ctrl+click must not pick its first item either (lib/ctrl-click.ts).
      onClickCapture={swallowClickAfterContextMenu}
    >
      {children}
    </div>,
    document.body,
  );
}

export function MenuItem({
  icon,
  label,
  hint,
  title,
  disabled = false,
  onClick,
  testId,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  title?: string;
  /** Shown greyed; a click does nothing and leaves the menu open. */
  disabled?: boolean;
  onClick: () => void;
  testId: string;
}) {
  const act = disabled ? undefined : onClick;
  return (
    <div
      role="menuitem"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      title={title}
      data-testid={testId}
      className={disabled ? undefined : 'agent-context-menu-item'}
      onClick={act}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          act?.();
        }
      }}
      style={{ ...itemStyle, ...(disabled ? { cursor: 'default', color: 'var(--text-3)' } : {}) }}
    >
      <span style={{ color: disabled ? 'var(--text-3)' : 'var(--text-2)', display: 'inline-flex' }}>{icon}</span>
      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      {hint && <span style={{ color: 'var(--text-3)', fontSize: 11 }}>{hint}</span>}
    </div>
  );
}

export const menuHeader: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '6px 8px 8px',
  borderBottom: '1px solid var(--line)',
  marginBottom: 4,
};
const itemStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 8px',
  borderRadius: 4,
  cursor: 'pointer',
};
