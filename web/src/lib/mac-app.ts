// The Mac app around this page, and the addresses of single windows
// (docs/web.md, "One window alone").
//
// The app shows the web client in Mac windows. Before a page loads it
// puts `window.somoraMac = { features: [...] }` there and listens for
// messages. In a browser none of that exists and every function here
// says "no app", so the page behaves as always.
//
// A page only ever names things (an agent, a session, a path, a tmux
// session); it never sends a command to run.

import { sameSession } from './session-match';
import { isPanelName, type PanelName } from './panel-state';

/** `windows`: chats and files in windows of their own.
 *  `terminal`: terminals open in the Mac's terminal app.
 *  `terminal-target`: a shell too can be one on a resource. An app
 *  without it would open the server's.
 *  `panels`: Sessions, Media and Projects in windows of their own too. */
export type MacFeature = 'windows' | 'terminal' | 'terminal-target' | 'panels';

/** What a window of its own shows. The address has the same fields. */
export type SingleView =
  | { view: 'chat'; agent: string; session: string }
  | { view: 'file'; path: string }
  | { view: 'panel'; panel: PanelName };

export type MacMessage =
  /** The desktop page listens now; the app answers with `windows`. */
  | { type: 'desktopReady' }
  /** Show this in a window of its own, about this large. */
  | { type: 'openWindow'; view: SingleView; title: string; width?: number; height?: number; draft?: string }
  /** Show this chat wherever it is open, else on the desktop. */
  | { type: 'openChat'; agent: string; session: string }
  /** This window's chat moved to another session. */
  | { type: 'sessionChanged'; agent: string; session: string }
  /** Show a browser window of an agent on the desktop. */
  | { type: 'openBrowser'; id: string; title: string }
  | { type: 'openTerminal'; tmux?: string; target?: string };

/** What the app tells the desktop page, as `detail` of a `somora:mac` event.
 *  `draft`: what was typed but not sent (chat-handover.ts). */
export type MacEvent =
  /** The chats and desktop windows in windows of their own, after every
   *  change. `panels` is missing from an app before 0.15. */
  | { type: 'windows'; chats: Array<{ agent: string; session: string }>; panels?: string[] }
  /** A desktop window back from a window of its own, with what it showed. */
  | { type: 'openPanel'; panel: string; draft?: string }
  | { type: 'openChat'; agent: string; session: string; draft?: string }
  | { type: 'openCard'; project: string; id: string }
  | { type: 'openBrowser'; id: string; title: string };

export const MAC_EVENT = 'somora:mac';

interface MacHost {
  somoraMac?: { features?: unknown; draft?: unknown };
  /** This Mac's pairing with the server; the app changes it when the
   *  person pairs or removes the Mac. */
  somoraMacClient?: unknown;
  /** For the app: the draft of this window's chat, or what a desktop
   *  window shows, when it goes back to the desktop. `blocked`: why it
   *  cannot go now, said to the person. */
  somoraMacDraft?: () => { draft: string | null; uploading: boolean; blocked?: string };
  webkit?: { messageHandlers?: { somora?: { postMessage: (m: MacMessage) => Promise<unknown> } } };
}

export function macHas(feature: MacFeature): boolean {
  if (typeof window === 'undefined') return false;
  const host = window as unknown as MacHost;
  const features = host.somoraMac?.features;
  return Array.isArray(features) && features.includes(feature) && !!host.webkit?.messageHandlers?.somora;
}

/** Sends a message; `false` when there is no app or it could not do it. */
export async function tellMac(message: MacMessage): Promise<boolean> {
  const handler = (window as unknown as MacHost).webkit?.messageHandlers?.somora;
  if (!handler) return false;
  try {
    return (await handler.postMessage(message)) !== false;
  } catch {
    return false;
  }
}

/** The pairing of the Mac this page is shown on, sent along with what is
 *  written here: the agent then knows what "on my Mac" means. */
export function macClient(): string | undefined {
  const id = typeof window === 'undefined' ? undefined : (window as unknown as MacHost).somoraMacClient;
  return typeof id === 'string' && id ? id : undefined;
}

/** The draft a window of its own was opened with. */
export function broughtDraft(): unknown {
  return (window as unknown as MacHost).somoraMac?.draft;
}

/** Lets the app ask for the draft of this window's chat; returns the way to stop. */
export function answerDraft(read: () => { draft: string | null; uploading: boolean; blocked?: string }): () => void {
  const host = window as unknown as MacHost;
  host.somoraMacDraft = read;
  return () => {
    if (host.somoraMacDraft === read) delete host.somoraMacDraft;
  };
}

/** Listens for what the app tells the page; returns the way to stop. */
export function onMac(listener: (event: MacEvent) => void): () => void {
  const handle = (e: Event) => listener((e as CustomEvent<MacEvent>).detail);
  window.addEventListener(MAC_EVENT, handle);
  return () => window.removeEventListener(MAC_EVENT, handle);
}

/** Whether a chat is among those in windows of their own. */
export function isInOwnWindow(chats: Array<{ agent: string; session: string }>, agent: string, session: string): boolean {
  return chats.some((c) => c.agent === agent && sameSession(c.session, session));
}

/** The one window an address asks for, or null for the desktop. */
export function parseSingleView(search: string): SingleView | null {
  const q = new URLSearchParams(search);
  if (q.get('view') === 'chat') {
    const agent = q.get('agent');
    return agent ? { view: 'chat', agent, session: q.get('session') || 'main' } : null;
  }
  if (q.get('view') === 'file') {
    const path = q.get('path');
    return path ? { view: 'file', path } : null;
  }
  if (q.get('view') === 'panel') {
    const panel = q.get('panel');
    return isPanelName(panel) ? { view: 'panel', panel } : null;
  }
  return null;
}

export function singleViewSearch(view: SingleView): string {
  const q = new URLSearchParams(view);
  return `?${q}`;
}
