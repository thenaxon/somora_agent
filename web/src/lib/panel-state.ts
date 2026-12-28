// Desktop windows that can go to a window of their own in the Mac app
// (docs/web.md, "One window alone"): Sessions, Media and Projects. What
// one shows (its selection, filters, search) goes along when it moves,
// both ways, the way a chat's draft does (chat-handover.ts).
//
// Each window reports what it shows as it changes (`notePanelState`);
// moving it reads that and packs it. The window that opens takes what it
// was brought (`takePanelState`) as its start.

export const PANELS = ['sessions', 'media', 'projects'] as const;
export type PanelName = (typeof PANELS)[number];

/** The desktop's window kind of each, and back. */
export const PANEL_KIND: Record<PanelName, string> = { sessions: 'sessions-list', media: 'images', projects: 'projects' };
export const PANEL_TITLE: Record<PanelName, string> = { sessions: 'Sessions', media: 'Media', projects: 'Projects' };

export function panelOfKind(kind: string): PanelName | null {
  return PANELS.find((p) => PANEL_KIND[p] === kind) ?? null;
}

export function isPanelName(name: unknown): name is PanelName {
  return typeof name === 'string' && (PANELS as readonly string[]).includes(name);
}

/** What a window shows, and why it cannot move right now (unsaved
 *  changes, a generation running), if so. */
export interface PanelReport {
  state: Record<string, unknown>;
  blocked?: string;
}

const latest = new Map<PanelName, PanelReport>();
const brought = new Map<PanelName, Record<string, unknown>>();

export function notePanelState(panel: PanelName, report: PanelReport): void {
  latest.set(panel, report);
}

export function panelReport(panel: PanelName): PanelReport | undefined {
  return latest.get(panel);
}

export function packPanelState(state: Record<string, unknown>): string {
  return JSON.stringify(state);
}

/** What a window was brought, for its next start; anything not an object is dropped. */
export function bringPanelState(panel: PanelName, packed: unknown): void {
  if (typeof packed !== 'string') return;
  try {
    const state = JSON.parse(packed) as unknown;
    if (state && typeof state === 'object' && !Array.isArray(state)) brought.set(panel, state as Record<string, unknown>);
  } catch {
    /* not ours: start as usual */
  }
}

/** Taking it clears it: a later start is a fresh one. */
export function takePanelState(panel: PanelName): Record<string, unknown> {
  const state = brought.get(panel) ?? {};
  brought.delete(panel);
  return state;
}

/** A field of a brought state, when it has the type wanted. */
export function pick<T extends string | number | boolean>(state: Record<string, unknown>, key: string, fallback: T, allowed?: readonly T[]): T {
  const v = state[key];
  if (typeof v !== typeof fallback) return fallback;
  if (allowed && !allowed.includes(v as T)) return fallback;
  return v as T;
}

export function pickList(state: Record<string, unknown>, key: string): string[] {
  const v = state[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

// "Open card" while Projects is in a window of its own: that window is
// another page. The desktop leaves the request in the shared storage;
// the window hears it (a storage event fires in the other pages only).
export const CARD_HANDOFF_KEY = 'somora.web.open-card';

export function handCardOver(project: string, id: string): void {
  try {
    localStorage.setItem(CARD_HANDOFF_KEY, JSON.stringify({ project, id, at: Date.now() }));
  } catch {
    /* storage full or off: the card stays unopened, the window still comes forward */
  }
}

function parseCard(raw: string | null): { project: string; id: string; at: number } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { project?: unknown; id?: unknown; at?: unknown };
    return typeof v.project === 'string' && typeof v.id === 'string' ? { project: v.project, id: v.id, at: typeof v.at === 'number' ? v.at : 0 } : null;
  } catch {
    return null;
  }
}

export function cardHandedOver(e: Pick<StorageEvent, 'key' | 'newValue'>): { project: string; id: string } | null {
  if (e.key !== CARD_HANDOFF_KEY) return null;
  const card = parseCard(e.newValue);
  return card ? { project: card.project, id: card.id } : null;
}

/** How long a card handed over waits for a window that is still loading. */
const HANDOFF_FRESH_MS = 60_000;

/** The card waiting in the storage, taken once: a window that opens
 *  later does not open it again, nor one older than a minute. */
export function takeHandedCard(now = Date.now(), given?: Pick<Storage, 'getItem' | 'removeItem'>): { project: string; id: string } | null {
  let card: ReturnType<typeof parseCard> = null;
  try {
    // Reading localStorage itself throws where storage is off.
    const store = given ?? localStorage;
    card = parseCard(store.getItem(CARD_HANDOFF_KEY));
    store.removeItem(CARD_HANDOFF_KEY);
  } catch {
    return null;
  }
  return card && now - card.at <= HANDOFF_FRESH_MS ? { project: card.project, id: card.id } : null;
}
