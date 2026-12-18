// One window alone, without the desktop around it: the page behind
// `/web/?view=chat&agent=<name>&session=<ref>` and `?view=file&path=…`
// (lib/mac-app.ts). The Mac app shows it in a Mac window; it works in a
// browser tab just the same. The frame, title and close button are the
// window's around it, not drawn here.

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { answerDraft, broughtDraft, macHas, singleViewSearch, tellMac, type SingleView } from '../lib/mac-app';
import { bringDraft, packDraft, readDraft } from '../lib/chat-handover';
import { agentTint, resolveAgentColor } from '../lib/colors';
import { sessionSlug } from '../lib/session-label';
import { startTheme } from '../lib/theme';
import { useActivityStream } from '../hooks/useActivityStream';
import { useAgents } from '../hooks/useAgents';
import { ActivityProvider } from './ActivityProvider';
import { ChatWindow } from './ChatWindow';
import { FileViewProvider } from './FileViewContext';
import { FileViewWindow } from './FileViewWindow';

/** Whether this page has the keyboard: a window in the background must
 *  neither mark its chat as read nor pull the cursor to itself. */
function usePageFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, []);
  return focused;
}

/** A window of its own in the app, else a tab. */
function openBeside(view: SingleView, title: string): void {
  const tab = () => window.open(`${window.location.pathname}${singleViewSearch(view)}`, '_blank', 'noopener');
  if (!macHas('windows')) {
    tab();
    return;
  }
  const message = view.view === 'chat'
    ? ({ type: 'openChat', agent: view.agent, session: view.session } as const)
    : ({ type: 'openWindow', view, title, width: 760, height: 760 } as const);
  void tellMac(message);
}

const openFile = (path: string) => openBeside({ view: 'file', path }, path.split('/').pop() ?? path);

export function SingleWindow({ view }: { view: SingleView }) {
  // The theme is chosen on the desktop; this window has no menu for it.
  useEffect(() => {
    const follow = (e: StorageEvent) => {
      if (e.key?.startsWith('somora.web.theme')) startTheme();
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, []);
  return view.view === 'chat' ? <SingleChat agentName={view.agent} initialSession={view.session} /> : <SingleFile path={view.path} />;
}

function SingleFile({ path }: { path: string }) {
  useEffect(() => {
    document.title = path.split('/').pop() ?? path;
  }, [path]);
  return (
    <FileViewProvider open={openFile}>
      <Frame>
        <FileViewWindow path={path} />
      </Frame>
    </FileViewProvider>
  );
}

function SingleChat({ agentName, initialSession }: { agentName: string; initialSession: string }) {
  const { agents, loading, error } = useAgents();
  const activity = useActivityStream(agents);
  const focused = usePageFocused();
  const [session, setSession] = useState(initialSession);
  const agent = agents.find((a) => a.name === agentName);

  // Before the chat window below mounts and asks for it.
  useState(() => bringDraft(agentName, initialSession, broughtDraft()));
  useEffect(
    () =>
      answerDraft(() => {
        const d = readDraft(agentName, session);
        return { draft: d ? packDraft(d) : null, uploading: d?.uploading ?? false };
      }),
    [agentName, session],
  );

  useEffect(() => {
    document.title = `${agentName} · ${sessionSlug(session)}`;
  }, [agentName, session]);

  const switchSession = useCallback(
    async (next: string) => {
      // The app refuses when that chat is open elsewhere, and brings it forward.
      if (macHas('windows') && !(await tellMac({ type: 'sessionChanged', agent: agentName, session: next }))) return false;
      setSession(next);
      window.history.replaceState(null, '', singleViewSearch({ view: 'chat', agent: agentName, session: next }));
      return true;
    },
    [agentName],
  );

  if (!agent) {
    return (
      <Frame>
        <div className="single-note">
          {loading ? 'Loading…' : error ? `The server does not answer: ${error}` : `There is no agent named ${agentName}.`}
        </div>
      </Frame>
    );
  }
  return (
    <ActivityProvider value={activity}>
      <FileViewProvider open={openFile}>
        <Frame color={resolveAgentColor(agent)}>
          <ChatWindow
            agent={agent}
            sessionId={session}
            windowFocused={focused}
            seenWhenFocused
            onSwitchSession={switchSession}
            onOpenSession={(name, id) => openBeside({ view: 'chat', agent: name, session: id }, `${name} · ${sessionSlug(id)}`)}
            {...(macHas('windows')
              ? { onOpenBrowser: (id: string, title: string) => void tellMac({ type: 'openBrowser', id, title }) }
              : {})}
          />
        </Frame>
      </FileViewProvider>
    </ActivityProvider>
  );
}

function Frame({ color, children }: { color?: string; children: ReactNode }) {
  return (
    <div className="desktop single" data-testid="single-window">
      <div className={`single-body${color ? ' agent-tinted' : ''}`} style={color ? agentTint(color) : undefined}>
        {children}
      </div>
    </div>
  );
}
