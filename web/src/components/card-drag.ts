// Dragging cards between columns: the state the project board and the
// All cards pane share (which card is dragged, which column and place it
// would land in) and the props of a column that takes a drop, so both
// look the same (the column under the pointer lights up). What a drop
// does is the caller's: the board moves within its project at a place,
// All cards to the end of the column in the card's own project. The
// rules on where a card may go are in card-todo.ts (dropRefusal).

import { useState } from 'react';
import type { CardColumn } from '../lib/api';

/** Where a dragged card would land: a column, before a card (null: at the end). */
export interface DropAt {
  column: CardColumn;
  beforeId: string | null;
}

export function useCardDrag() {
  /** The dragged card's key (the board: its id; All cards: project/id). */
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<DropAt | null>(null);
  const end = () => {
    setDragId(null);
    setDropAt(null);
  };
  /** A column that takes drops: `onDrop` gets the column and the card it lands before. */
  const columnProps = (column: CardColumn, onDrop: (column: CardColumn, beforeId: string | null) => void) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragId) return;
      e.preventDefault();
      if (dropAt?.column !== column) setDropAt({ column, beforeId: null });
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      onDrop(column, dropAt?.column === column ? dropAt.beforeId : null);
    },
  });
  /** The column's background: lit while a card hovers over it. */
  const columnBackground = (column: CardColumn): string => (dropAt?.column === column ? 'var(--bg-3)' : 'var(--bg-1)');
  return { dragId, dropAt, setDropAt, start: setDragId, end, columnProps, columnBackground };
}
