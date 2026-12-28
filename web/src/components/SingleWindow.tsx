// One window alone, without the desktop around it: the page behind
// `/web/?view=chat&agent=<name>&session=<ref>`, `?view=file&path=…` and
// `?view=panel&panel=sessions|media|projects` (lib/mac-app.ts). The Mac app shows it in a Mac window; it works in a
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
import { usePageFocused } from '../hooks/usePageFocused';
import { FileViewProvider } from './FileViewContext';
import { FileViewWindow } from './FileViewWindow';
import { MediaWindow } from './MediaWindow';
import { ProjectsWindow } from './ProjectsWindow';
import { SessionsWindow } from './SessionsWindow';
import { bringPanelState, packPanelState, PANEL_TITLE, panelReport, type PanelName } from '../lib/panel-state';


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
  if (view.view === 'chat') return <SingleChat agentName={view.agent} initialSession={view.session} />;
  if (view.view === 'panel') return <SinglePanel panel={view.panel} />;
  return <SingleFile path={view.path} />;
}

/** A terminal for a tmux session: the Mac's terminal app, else nothing here. */
function openTmuxBeside(name: string, target?: string): void {
  if (macHas('terminal') && (!target || macHas('terminal-target'))) void tellMac({ type: 'openTerminal', tmux: name, ...(target ? { target } : {}) });
}

/** Sessions, Media or Projects, as on the desktop. Chats they open go
 *  where chats go: their own window, or the desktop. */
function SinglePanel({ panel }: { panel: PanelName }) {
  const { agents } = useAgents();
  const activity = useActivityStream(agents);
  const openChat = (agent: string, session: string) => openBeside({ view: 'chat', agent, session }, `${agent} · ${sessionSlug(session)}`);
  // Before the window below mounts and takes it.
  useState(() => bringPanelState(panel, broughtDraft()));
  useEffect(
    () =>
      answerDraft(() => {
        const report = panelReport(panel);
        return { draft: report ? packPanelState(report.state) : null, uploading: false, ...(report?.blocked ? { blocked: report.blocked } : {}) };
      }),
    [panel],
  );
  useEffect(() => {
    document.title = PANEL_TITLE[panel];
  }, [panel]);
  return (
    <ActivityProvider value={activity}>
      <FileViewProvider open={openFile}>
        <Frame>
          {panel === 'sessions' && <SessionsWindow onOpenChat={({ agent, sessionId }) => openChat(agent, sessionId)} />}
          {panel === 'media' && <MediaWindow />}
          {panel === 'projects' && <ProjectsWindow onOpenChat={openChat} {...(macHas('terminal') ? { onOpenTmux: openTmuxBeside } : {})} hearsHandedCards />}
        </Frame>
      </FileViewProvider>
    </ActivityProvider>
  );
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
