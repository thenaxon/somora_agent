// Desktop = the whole app surface. Background grid + radial
// gradients live in `.desktop` / `.desktop::before` / `::after` from
// the click-dummy CSS. Inside `.desktop-area` we mount: the agent
// dock (left), the live windows from the window manager, and the
// taskbar (bottom). Window manager state is owned here so dock
// clicks + taskbar focus + per-window drag/resize all coordinate.

import { OPEN_CARD_EVENT, requestOpenCard, takeOpenCardRequest, type OpenCardRequest } from '../lib/open-card';
import { bringPanelState, handCardOver, isPanelName, packPanelState, PANEL_TITLE, panelOfKind, panelReport, type PanelName } from '../lib/panel-state';
import { bringDraft, packDraft, readDraft } from '../lib/chat-handover';
import { isInOwnWindow, macHas, onMac, tellMac, type MacEvent, type SingleView } from '../lib/mac-app';
import { sessionSlug } from '../lib/session-label';
import { AGENT_RENAMED_EVENT } from './RenameAgent';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BookOpen, FolderKanban, Globe, ImagePlus, MessagesSquare, Mic, ScrollText, Square, Terminal, Users, Wrench } from 'lucide-react';
import { DesktopIcons, type DesktopIcon } from './DesktopIcons';
import { AgentTile } from './AgentTile';
import { AgentContextMenu } from './AgentContextMenu';
import { TerminalMenu } from './TerminalMenu';
import { StartMenu, type StartApp } from './StartMenu';
import { signOut } from './KeyGate';
import { readHidden, toggled, writeHidden } from '../lib/start-menu';
import { AppTile } from './AppTile';
import { Taskbar } from './Taskbar';
import { Window } from './Window';
import { ChatWindow } from './ChatWindow';
import { TmuxListWindow } from './TmuxListWindow';
import { TmuxTerminalWindow } from './TmuxTerminalWindow';
import { BrowserListWindow } from './BrowserListWindow';
import { LogsWindow } from './LogsWindow';
import { SettingsWindow } from './SettingsWindow';
import { BrowserWindow } from './BrowserWindow';
import { ShellTerminalWindow } from './ShellTerminalWindow';
import { SessionsWindow } from './SessionsWindow';
import { SentinelWindow } from './SentinelWindow';
import { WikiWindow } from './WikiWindow';
import { ToolsWindow } from './ToolsWindow';
import { TeamWindow } from './TeamWindow';
import { ProjectsWindow } from './ProjectsWindow';
import { AgentConfigWindow } from './AgentConfigWindow';
import { ExternalAgentPanel } from './ExternalAgentPanel';
import { MediaWindow } from './MediaWindow';
import { PinNoteWindow } from './PinNoteWindow';
import { FileViewWindow } from './FileViewWindow';
import { FileViewProvider } from './FileViewContext';
import { useStreamingKeys } from './ChatProvider';
import { useAgents } from '../hooks/useAgents';
import { useDreamStates } from '../hooks/useDreamStates';
import { usePageFocused } from '../hooks/usePageFocused';
import { useLoopState } from '../hooks/useLoopState';
import { useWindowManager, type OpenChatArgs } from '../hooks/useWindowManager';
import type { WindowState } from '../types/window';
import { useActivityStream } from '../hooks/useActivityStream';
import { useWikiEnabled } from '../hooks/useWikiEnabled';
import { useProjectsEnabled } from '../hooks/useProjectsEnabled';
import { useMediaEnabled } from '../hooks/useMediaEnabled';
import { useBrowsers } from './BrowserProvider';
import { useVoiceEnabled } from '../hooks/useVoiceEnabled';
import { VoiceWindow } from './VoiceWindow';
import { ActivityProvider } from './ActivityProvider';
import type { AgentInfo } from '../lib/api';
import { resolveAgentColor } from '../lib/colors';

export function Desktop() {
  const { agents, loading, error } = useAgents();
  const loopState = useLoopState();
  const dreamStates = useDreamStates();
  const wm = useWindowManager();
  // A chat counts as looked at only while this page has the keyboard —
  // in the Mac app the desktop may sit behind another window, and a chat
  // already in front on it got no "seen" when the person came back
  // (2026-12-21 report).
  const pageFocused = usePageFocused();
  // An agent was renamed (RenameAgent): close its windows, then reload so
  // the agent list, tiles and saved layout use the new name.
  useEffect(() => {
    const onRenamed = (e: Event) => {
      const { from } = (e as CustomEvent<{ from: string; to: string }>).detail;
      for (const w of wm.windows) if (w.agentName === from) wm.close(w.id);
      setTimeout(() => window.location.reload(), 300);
    };
    window.addEventListener(AGENT_RENAMED_EVENT, onRenamed);
    return () => window.removeEventListener(AGENT_RENAMED_EVENT, onRenamed);
  }, [wm]);
  const streamingKeys = useStreamingKeys();
  const wikiEnabled = useWikiEnabled();
  const projectsEnabled = useProjectsEnabled();
  // "Open card" (an inbox notice): the Projects window comes up and shows
  // it, also when it is in a window of its own in the Mac app.
  const openCardRef = useRef<(card: OpenCardRequest) => void>(() => undefined);
  useEffect(() => {
    const onOpenCard = (e: Event) => openCardRef.current((e as CustomEvent<OpenCardRequest>).detail);
    window.addEventListener(OPEN_CARD_EVENT, onOpenCard);
    return () => window.removeEventListener(OPEN_CARD_EVENT, onOpenCard);
  }, []);
  const media = useMediaEnabled();
  const voice = useVoiceEnabled();
  const browserState = useBrowsers();
  const browserEnabled = browserState.enabled;
  const browserWaiting = browserState.browsers.filter((b) => b.handoff);
  // Saved layouts outlive the agents in them. Once the server has
  // actually answered (not loading, not offline), chat windows for
  // agents it does not serve are dropped — otherwise they linger
  // invisible, because the render below skips them, while still taking
  // up a slot in Arrange.
  const { dropOrphanChats } = wm;
  useEffect(() => {
    if (loading || error) return;
    dropOrphanChats(new Set(agents.map((a) => a.name)));
  }, [agents, loading, error, dropOrphanChats]);

  // Cross-agent activity feed: covers streaming-dots for agents whose
  // chat window the user has NOT opened (ChatProvider only knows about
  // sessions with active subscribers), plus unread-state cross-client
  // sync. See src/hooks/useActivityStream.ts.
  const activity = useActivityStream(agents);

  // Streaming agents — union of (a) ChatProvider's own session
  // EventSources (windows the user has open) and (b) the cross-agent
  // activity SSE (covers sentinel-fired turns on closed-window
  // sessions). Either signal lights the dock dot.
  const streamingAgents = useMemo(() => {
    const own = streamingKeys.map((k) => k.split('::')[0]!);
    const merged = new Set<string>(own);
    for (const a of activity.streamingAgents) merged.add(a);
    return merged;
  }, [streamingKeys, activity.streamingAgents]);

  /** Chat + task panel side by side: the panel folds below 640 px. */
  const BUILDER_WINDOW_SIZE = { w: 960, h: 620 };
  // In the Mac app a chat can be in a window of its own. It is open once:
  // asking for it on the desktop brings that window forward.
  const [ownWindows, setOwnWindows] = useState<Array<{ agent: string; session: string }>>([]);
  // Sessions, Media and Projects in windows of their own, the same way.
  const [ownPanels, setOwnPanels] = useState<PanelName[]>([]);
  const openPanelHere: Record<PanelName, () => void> = { sessions: wm.openSessionsList, media: wm.openImages, projects: wm.openProjects };
  function openPanel(panel: PanelName) {
    if (ownPanels.includes(panel)) void tellMac({ type: 'openWindow', view: { view: 'panel', panel }, title: PANEL_TITLE[panel] });
    else openPanelHere[panel]();
  }
  openCardRef.current = (card) => {
    if (!ownPanels.includes('projects')) return wm.openProjects();
    // That window is another page: it hears the card through the shared storage.
    takeOpenCardRequest();
    handCardOver(card.project, card.id);
    openPanel('projects');
  };
  function openChat(args: OpenChatArgs) {
    if (isInOwnWindow(ownWindows, args.agentName, args.sessionId)) {
      void tellMac({ type: 'openChat', agent: args.agentName, session: args.sessionId });
      return;
    }
    wm.openChat(args);
  }
  function switchSession(win: WindowState, sessionId: string): boolean {
    if (win.agentName && isInOwnWindow(ownWindows, win.agentName, sessionId)) {
      void tellMac({ type: 'openChat', agent: win.agentName, session: sessionId });
      return false;
    }
    wm.setWindowSession(win.id, sessionId);
    return true;
  }
  function detach(win: WindowState) {
    const panel = panelOfKind(win.kind);
    if (panel) {
      const report = panelReport(panel);
      if (report?.blocked) {
        window.alert(report.blocked);
        return;
      }
      void tellMac({ type: 'openWindow', view: { view: 'panel', panel }, title: win.title, width: win.w, height: win.h, ...(report ? { draft: packPanelState(report.state) } : {}) }).then((done) => {
        if (done) wm.close(win.id);
      });
      return;
    }
    const view: SingleView | null =
      win.kind === 'chat' && win.agentName
        ? { view: 'chat', agent: win.agentName, session: win.sessionId ?? 'main' }
        : win.kind === 'file-view' && win.filePath
          ? { view: 'file', path: win.filePath }
          : null;
    if (!view) return;
    const draft = view.view === 'chat' ? readDraft(view.agent, view.session) : null;
    if (draft?.uploading) {
      window.alert('A file is still being uploaded. Try again when it is done.');
      return;
    }
    void tellMac({ type: 'openWindow', view, title: win.title, width: win.w, height: win.h, ...(draft ? { draft: packDraft(draft) } : {}) }).then((done) => {
      if (done) wm.close(win.id);
    });
  }
  const onDetach = macHas('windows') ? detach : undefined;
  const onPanelDetach = macHas('panels') ? detach : undefined;

  // Terminals open in the Mac's terminal app. With Option held, or when
  // that fails, in a window here.
  async function inMacTerminal(message: { tmux?: string; target?: string }): Promise<boolean> {
    const click = window.event;
    if (!macHas('terminal') || (click instanceof MouseEvent && click.altKey)) return false;
    return tellMac({ type: 'openTerminal', ...message });
  }
  function openTmuxTerm(name: string, target?: string) {
    void inMacTerminal({ tmux: name, ...(target ? { target } : {}) }).then((done) => {
      if (!done) wm.openTmuxTerm(name, target);
    });
  }
  function openShellTerm(target?: string) {
    const there = target ? (macHas('terminal-target') ? inMacTerminal({ target }) : Promise.resolve(false)) : inMacTerminal({});
    void there.then((done) => {
      if (!done) wm.openShellTerm(target);
    });
  }
  // Right-click on the terminal: on which machine.
  const [terminalMenu, setTerminalMenu] = useState<{ x: number; y: number } | null>(null);
  const closeTerminalMenu = useCallback(() => setTerminalMenu(null), []);

  // What the Mac app asks of the desktop. A chat asked for before the
  // agents are known waits for them.
  const [askedChats, setAskedChats] = useState<Array<{ agent: string; session: string }>>([]);
  const onMacEvent = (e: MacEvent) => {
    if (e.type === 'windows') {
      setOwnWindows(e.chats);
      const panels = (e.panels ?? []).filter(isPanelName);
      setOwnPanels(panels);
      for (const w of wm.windows) {
        const panel = panelOfKind(w.kind);
        if (panel && panels.includes(panel)) wm.close(w.id);
      }
      // A chat that just got its window, or a layout restored with both.
      for (const w of wm.windows) {
        if (w.kind === 'chat' && w.agentName && isInOwnWindow(e.chats, w.agentName, w.sessionId ?? 'main')) wm.close(w.id);
      }
    } else if (e.type === 'openChat') {
      bringDraft(e.agent, e.session, e.draft);
      setAskedChats((prev) => [...prev, { agent: e.agent, session: e.session }]);
    } else if (e.type === 'openPanel' && isPanelName(e.panel)) {
      // Back from its own window, with what it showed there.
      bringPanelState(e.panel, e.draft);
      openPanelHere[e.panel]();
    }
    if (e.type === 'openCard') requestOpenCard(e.project, e.id);
    else if (e.type === 'openBrowser') wm.openBrowser(e.id, e.title);
  };
  const onMacEventRef = useRef(onMacEvent);
  onMacEventRef.current = onMacEvent;
  useEffect(() => {
    const stop = onMac((e) => onMacEventRef.current(e));
    if (macHas('windows')) void tellMac({ type: 'desktopReady' });
    return stop;
  }, []);
  useEffect(() => {
    if (askedChats.length === 0 || loading) return;
    setAskedChats([]);
    for (const { agent: name, session } of askedChats) {
      const agent = agents.find((a) => a.name === name);
      if (agent) openAgentSession(agent, session, sessionSlug(session), true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askedChats, loading, agents]);

  /** `here`: on the desktop even when it has a window of its own (the app
   *  is just putting it back). */
  function openAgentSession(agent: AgentInfo, sessionId: string, label: string, here = false) {
    (here ? wm.openChat : openChat)({
      agentName: agent.name,
      sessionId,
      agentLabel: `${agent.name} · ${label}`,
      ...(agent.role ? { agentMeta: agent.role.toLowerCase() } : {}),
      ...(agent.icon ? { agentIcon: agent.icon } : {}),
      ...(agent.kind === 'builder' ? { size: BUILDER_WINDOW_SIZE } : {}),
    });
  }

  function handleAgentClick(agent: AgentInfo) {
    openAgentSession(agent, 'main', 'main');
  }

  // Right-click on an agent tile → its context menu (Open main / recent
  // sessions / New session… / All sessions…). One menu at a time; the
  // menu closes itself on outside press, Esc, resize.
  const [agentMenu, setAgentMenu] = useState<{ agent: AgentInfo; x: number; y: number } | null>(null);

  // Start menu (koala in the taskbar) and the tiles taken off the
  // desktop — per browser, like the tile positions.
  const [startOpen, setStartOpen] = useState(false);
  const [startAnchor, setStartAnchor] = useState<HTMLElement | null>(null);
  const [hiddenTiles, setHiddenTiles] = useState<Set<string>>(readHidden);
  function toggleDesktop(id: string) {
    setHiddenTiles((prev) => {
      const next = toggled(prev, id);
      writeHidden(next);
      return next;
    });
  }
  const closeStart = useCallback(() => setStartOpen(false), []);
  const closeAgentMenu = useCallback(() => setAgentMenu(null), []);

  function handleAgentContextMenu(agent: AgentInfo, e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setAgentMenu({ agent, x: e.clientX, y: e.clientY });
  }

  // Names of agents whose chat is currently open as a window —
  // drives the .active highlight on the dock tile.
  const activeAgentIds = new Set(
    wm.windows
      .filter((w) => w.kind === 'chat' && w.agentName)
      .map((w) => w.agentName as string)
      .concat(ownWindows.map((w) => w.agent)),
  );

  // Apps whose window is open — drives the .active highlight, same as
  // activeAgentIds does for agents.
  const activeApps = new Set(
    wm.windows.flatMap((w) => {
      if (w.kind === 'tmux-list') return ['tmux'];
      if (w.kind === 'browser-list' || w.kind === 'browser') return ['browser'];
      if (w.kind === 'sessions-list') return ['sessions'];
      if (w.kind === 'sentinel') return ['sentinel'];
      if (w.kind === 'wiki') return ['wiki'];
      if (w.kind === 'tools') return ['tools'];
      if (w.kind === 'images') return ['images'];
      if (w.kind === 'team') return ['team'];
      if (w.kind === 'projects') return ['projects'];
      return [];
    }).concat(ownPanels.map((p) => (p === 'media' ? 'images' : p))),
  );

  const lucidPending = dreamStates?.lucid.pendingFindings ?? 0;
  const lucidOldestPendingAt = dreamStates?.lucid.oldestPendingAt;

  // One flat icon list — agents first, then apps. That is only the
  // DEFAULT placement (fills the left column top-down, i.e. the old
  // dock); each icon keeps whatever cell the user drags it to, and
  // agents/apps are freely interleavable (see DesktopIcons.tsx).
  // Every app once, for the desktop tiles and the start menu alike — an
  // app added here shows up in both. Optional apps only when enabled.
  const lucidTitle =
    `${lucidPending} lucid finding${lucidPending === 1 ? '' : 's'} awaiting review` +
    (lucidOldestPendingAt ? ` (oldest run from ${lucidOldestPendingAt.slice(0, 10)})` : '') +
    ' — review with any agent via dream_review';
  const apps: Array<StartApp & { tileGlyph: React.ReactNode }> = [
    { id: 'app:tmux', label: 'tmux', glyph: <Terminal size={15} />, tileGlyph: <Terminal size={28} />, active: activeApps.has('tmux'), open: () => wm.openTmuxList() },
    // Non-singleton: every click spawns another independent terminal
    // window, so it never shows an active state.
    { id: 'app:terminal', label: 'terminal', glyph: <Square size={14} strokeWidth={1.5} />, tileGlyph: <Square size={26} strokeWidth={1.5} />, active: false, open: () => openShellTerm(), menu: (x, y) => setTerminalMenu({ x, y }), hint: 'Open terminal · right-click: on another machine' },
    { id: 'app:sessions', label: 'sessions', glyph: <MessagesSquare size={14} />, tileGlyph: <MessagesSquare size={26} />, active: activeApps.has('sessions'), open: () => openPanel('sessions') },
    { id: 'app:sentinel', label: 'sentinel', glyph: <Bell size={14} />, tileGlyph: <Bell size={26} />, active: activeApps.has('sentinel'), open: () => wm.openSentinelList() },
    { id: 'app:tools', label: 'abilities', glyph: <Wrench size={14} />, tileGlyph: <Wrench size={26} />, active: activeApps.has('tools'), open: () => wm.openTools() },
    { id: 'app:team', label: 'team', glyph: <Users size={14} />, tileGlyph: <Users size={26} />, active: activeApps.has('team'), open: () => wm.openTeam() },
    // Projects (docs/projects.md) — only when projects.enabled.
    ...(projectsEnabled
      ? [{ id: 'app:projects', label: 'projects', glyph: <FolderKanban size={14} />, tileGlyph: <FolderKanban size={26} />, active: activeApps.has('projects'), open: () => openPanel('projects') }]
      : []),
    { id: 'app:logs', label: 'log', glyph: <ScrollText size={14} />, tileGlyph: <ScrollText size={26} />, active: activeApps.has('logs'), open: () => wm.openLogs() },
    // Realtime voice — only when a provider is configured AND at least
    // one agent may be called.
    ...(voice.enabled
      ? [{ id: 'app:voice', label: 'voice', glyph: <Mic size={14} />, tileGlyph: <Mic size={26} />, active: activeApps.has('voice'), open: () => wm.openVoice() }]
      : []),
    // Shared browser (docs/browser.md) — only when browser.enabled.
    ...(browserEnabled
      ? [
          {
            id: 'app:browser',
            label: 'browser',
            glyph: <Globe size={14} color={browserWaiting.length ? 'var(--warn, #d29922)' : undefined} />,
            tileGlyph: <Globe size={26} color={browserWaiting.length ? 'var(--warn, #d29922)' : undefined} />,
            active: activeApps.has('browser'),
            open: () => wm.openBrowserList(),
          },
        ]
      : []),
    // Only when imageGen/videoGen is configured — probe-driven, like wiki.
    ...(media.any
      ? [{ id: 'app:images', label: 'media', glyph: <ImagePlus size={14} />, tileGlyph: <ImagePlus size={26} />, active: activeApps.has('images'), open: () => openPanel('media') }]
      : []),
    // Lucid is platform-wide wiki cleanup, so its pending-review badge
    // lives on the wiki and not on any single agent (2026-07-29
    // feedback: pending lucid runs were invisible in the UI).
    ...(wikiEnabled
      ? [
          {
            id: 'app:wiki',
            label: 'wiki',
            glyph: <BookOpen size={14} />,
            tileGlyph: <BookOpen size={26} />,
            active: activeApps.has('wiki'),
            open: () => wm.openWiki(),
            ...(lucidPending > 0 ? { badge: lucidPending } : {}),
          },
        ]
      : []),
  ];

  // One flat icon list — agents first, then apps. That is only the
  // DEFAULT placement (fills the left column top-down, i.e. the old
  // dock); each icon keeps whatever cell the user drags it to, and
  // agents/apps are freely interleavable (see DesktopIcons.tsx). Tiles
  // taken off the desktop (start menu, agent menu) are left out; their
  // cell is kept for when they come back.
  const desktopIcons: DesktopIcon[] = [
    ...agents.map((agent) => ({
      id: `agent:${agent.name}`,
      node: (
        <AgentTile
          agent={agent}
          onClick={handleAgentClick}
          onContextMenu={handleAgentContextMenu}
          offline={!!error}
          streaming={streamingAgents.has(agent.name)}
          unread={activity.unreadAgents.has(agent.name)}
          loopHolder={loopState.active ? loopState.agent : null}
          active={activeAgentIds.has(agent.name)}
          {...(dreamStates ? { dreamStates } : {})}
        />
      ),
    })),
    ...apps.map((app) => ({
      id: app.id,
      node: (
        <AppTile
          label={app.label}
          icon={app.tileGlyph}
          active={app.active}
          onClick={app.open}
          {...(app.hint ? { title: app.hint } : {})}
          {...(app.menu
            ? {
                onContextMenu: (e: React.MouseEvent) => {
                  e.preventDefault();
                  e.stopPropagation();
                  app.menu!(e.clientX, e.clientY);
                },
              }
            : {})}
          {...(app.badge
            ? {
                badge: (
                  <span className="rem-badge lucid" title={lucidTitle}>
                    {app.badge > 9 ? '9+' : app.badge}
                  </span>
                ),
              }
            : {})}
        />
      ),
    })),
  ].filter((icon) => !hiddenTiles.has(icon.id));

  return (
    <ActivityProvider value={activity}>
    <FileViewProvider open={wm.openFileView}>
    <div className="desktop">
      <div className="desktop-area">
        <DesktopIcons icons={desktopIcons} loading={loading} error={error} />

        {wm.windows.map((win) => {
          if (win.kind === 'chat') {
            const agent = agents.find((a) => a.name === win.agentName);
            if (!agent) return null;
            const color = resolveAgentColor(agent);
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
                agentColor={color}
                {...(onDetach ? { onDetach } : {})}
              >
                <ChatWindow
                  agent={agent}
                  sessionId={win.sessionId ?? 'main'}
                  windowFocused={wm.focusedId === win.id && !win.minimized && pageFocused}
                  onSwitchSession={(sessionId) => switchSession(win, sessionId)}
                  pinnedMsgIds={wm.pinnedMsgIds}
                  onPin={wm.openPinNote}
                  onUnpin={wm.unpinMessage}
                  onOpenBrowser={wm.openBrowser}
                  onOpenSession={(agentName, sessionId) => {
                    const target = agents.find((a) => a.name === agentName);
                    if (!target) return;
                    openAgentSession(target, sessionId, sessionId === 'main' ? 'main' : sessionId);
                  }}
                />
              </Window>
            );
          }
          if (win.kind === 'pin-note' && win.pinNote) {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <PinNoteWindow note={win.pinNote} />
              </Window>
            );
          }
          if (win.kind === 'file-view' && win.filePath) {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
                {...(onDetach ? { onDetach } : {})}
              >
                <FileViewWindow path={win.filePath} />
              </Window>
            );
          }
          if (win.kind === 'tmux-list') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <TmuxListWindow onAttach={openTmuxTerm} />
              </Window>
            );
          }
          if (win.kind === 'voice') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <VoiceWindow agents={agents} />
              </Window>
            );
          }
          if (win.kind === 'settings') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <SettingsWindow />
              </Window>
            );
          }
          if (win.kind === 'logs') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <LogsWindow />
              </Window>
            );
          }
          if (win.kind === 'browser-list') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <BrowserListWindow onOpen={(viewId, title) => wm.openBrowser(viewId, title)} />
              </Window>
            );
          }
          if (win.kind === 'browser' && win.browserViewId) {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <BrowserWindow viewId={win.browserViewId} />
              </Window>
            );
          }
          if (win.kind === 'tmux-term' && win.tmuxName) {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <TmuxTerminalWindow tmuxName={win.tmuxName} tmuxTarget={win.tmuxTarget} />
              </Window>
            );
          }
          if (win.kind === 'shell-term') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <ShellTerminalWindow {...(win.shellTarget ? { target: win.shellTarget } : {})} />
              </Window>
            );
          }
          if (win.kind === 'sessions-list') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
                {...(onPanelDetach ? { onDetach: onPanelDetach } : {})}
              >
                <SessionsWindow
                  onOpenChat={({ agent, sessionId, agentLabel }) => {
                    const agentInfo = agents.find((a) => a.name === agent);
                    openChat({
                      agentName: agent,
                      sessionId,
                      agentLabel,
                      ...(agentInfo?.role ? { agentMeta: agentInfo.role.toLowerCase() } : {}),
                      ...(agentInfo?.icon ? { agentIcon: agentInfo.icon } : {}),
                      ...(agentInfo?.kind === 'builder' ? { size: BUILDER_WINDOW_SIZE } : {}),
                    });
                  }}
                />
              </Window>
            );
          }
          if (win.kind === 'sentinel') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <SentinelWindow />
              </Window>
            );
          }
          if (win.kind === 'wiki') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <WikiWindow
                  slug={win.wikiSlug}
                  onSlugChange={(slug) => wm.setWikiSlug(win.id, slug)}
                />
              </Window>
            );
          }
          if (win.kind === 'images') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
                {...(onPanelDetach ? { onDetach: onPanelDetach } : {})}
              >
                <MediaWindow />
              </Window>
            );
          }
          if (win.kind === 'tools') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <ToolsWindow />
              </Window>
            );
          }
          if (win.kind === 'projects') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
                {...(onPanelDetach ? { onDetach: onPanelDetach } : {})}
              >
                <ProjectsWindow
                  onOpenChat={(agent, sessionId) => {
                    const agentInfo = agents.find((a) => a.name === agent);
                    openChat({
                      agentName: agent,
                      sessionId,
                      agentLabel: agent,
                      ...(agentInfo?.role ? { agentMeta: agentInfo.role.toLowerCase() } : {}),
                      ...(agentInfo?.icon ? { agentIcon: agentInfo.icon } : {}),
                      ...(agentInfo?.kind === 'builder' ? { size: BUILDER_WINDOW_SIZE } : {}),
                    });
                  }}
                  onOpenTmux={openTmuxTerm}
                />
              </Window>
            );
          }
          if (win.kind === 'team') {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                <TeamWindow />
              </Window>
            );
          }
          if (win.kind === 'agent-config' && win.agentName) {
            return (
              <Window
                key={win.id}
                win={win}
                focused={wm.focusedId === win.id}
                onFocus={wm.focus}
                onClose={wm.close}
                onMinimize={wm.minimize}
                onToggleMaximize={wm.toggleMaximize}
                onMove={wm.move}
                onResize={wm.resize}
              >
                {(() => {
                  const ext = agents.find((a) => a.name === win.agentName)?.external;
                  return ext ? <ExternalAgentPanel agentName={win.agentName} mark={ext} /> : <AgentConfigWindow agentName={win.agentName} />;
                })()}
              </Window>
            );
          }
          return null;
        })}
      </div>
      {agentMenu && (
        <AgentContextMenu
          agent={agentMenu.agent}
          x={agentMenu.x}
          y={agentMenu.y}
          onClose={closeAgentMenu}
          onOpenSession={(a, sessionId, label) => {
            openAgentSession(a, sessionId, label);
            setStartOpen(false);
          }}
          onOpenSessionsTool={() => {
            openPanel('sessions');
            setStartOpen(false);
          }}
          onOpenConfig={(a) => {
            wm.openAgentConfig(a.name);
            setStartOpen(false);
          }}
          onDesktop={!hiddenTiles.has(`agent:${agentMenu.agent.name}`)}
          onToggleDesktop={() => toggleDesktop(`agent:${agentMenu.agent.name}`)}
        />
      )}
      {terminalMenu && (
        <TerminalMenu
          x={terminalMenu.x}
          y={terminalMenu.y}
          onClose={closeTerminalMenu}
          onOpen={(target) => {
            openShellTerm(target);
            setStartOpen(false);
          }}
        />
      )}
      {startOpen && (
        <StartMenu
          agents={agents.map((agent) => ({
            agent,
            working: streamingAgents.has(agent.name),
            unread: activity.unreadAgents.has(agent.name),
          }))}
          apps={apps}
          hidden={hiddenTiles}
          onToggleDesktop={toggleDesktop}
          onOpenAgent={handleAgentClick}
          onAgentMenu={(agent, x, y) => setAgentMenu({ agent, x, y })}
          onOpenSettings={wm.openSettings}
          onSignOut={() => void signOut()}
          onClose={closeStart}
          anchor={startAnchor}
        />
      )}
      <Taskbar
        onOpenBrowsers={wm.openBrowserList}
        windows={wm.windows}
        focusedId={wm.focusedId}
        agents={agents}
        onFocus={wm.focus}
        onAutoArrange={wm.autoArrange}
        onSaveLayout={wm.saveLayout}
        onRestoreLayout={wm.restoreLayout}
        onOpenSettings={wm.openSettings}
        startOpen={startOpen}
        onToggleStart={(anchor) => {
          setStartAnchor(anchor);
          setStartOpen((o) => !o);
        }}
        desktopShown={wm.desktopShown}
        onShowDesktop={wm.toggleShowDesktop}
      />
    </div>
    </FileViewProvider>
    </ActivityProvider>
  );
}
