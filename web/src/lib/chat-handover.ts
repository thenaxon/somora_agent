// What a person has typed but not sent lives in the chat window that
// shows it. When a chat moves between the desktop and a window of its
// own (the Mac app), the text and the uploaded files move along.

export interface ChatDraft {
  text: string;
  attachments: Array<{ hash: string; name: string; mime: string; size: number }>;
}

interface OpenDraft extends ChatDraft {
  /** A file is still on its way to the server: it cannot move yet. */
  uploading: boolean;
}

const key = (agent: string, session: string) => `${agent}::${session}`;
const open = new Map<string, () => OpenDraft>();
const arriving = new Map<string, ChatDraft>();

/** A mounted chat window says how to read its draft; returns the way to stop. */
export function offerDraft(agent: string, session: string, read: () => OpenDraft): () => void {
  const k = key(agent, session);
  open.set(k, read);
  return () => {
    if (open.get(k) === read) open.delete(k);
  };
}

/** What is typed in the open window of this chat; null when nothing is. */
export function readDraft(agent: string, session: string): OpenDraft | null {
  const draft = open.get(key(agent, session))?.();
  return draft && (draft.text.trim() || draft.attachments.length > 0 || draft.uploading) ? draft : null;
}

/** Keeps a draft for the window about to open. */
export function bringDraft(agent: string, session: string, json: unknown): void {
  if (typeof json !== 'string') return;
  try {
    const d = JSON.parse(json) as Partial<ChatDraft> | null;
    if (typeof d?.text === 'string' && Array.isArray(d.attachments)) arriving.set(key(agent, session), { text: d.text, attachments: d.attachments });
  } catch {
    /* no draft then */
  }
}

/** The draft brought for this chat, once. */
export function takeDraft(agent: string, session: string): ChatDraft | null {
  const k = key(agent, session);
  const draft = arriving.get(k) ?? null;
  arriving.delete(k);
  return draft;
}

/** As the app carries it. */
export function packDraft(draft: ChatDraft): string {
  return JSON.stringify({ text: draft.text, attachments: draft.attachments });
}
