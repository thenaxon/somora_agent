// Root component of the somora mobile PWA. Owns the active-agent
// state AND the chat-stream hook so it's instantiated exactly once
// per active agent (no duplicate SSE subscriptions in children).

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AvatarRow } from './AvatarRow';
import { ChatArea } from './ChatArea';
import { MessageInput } from './MessageInput';
import { useAgents } from '../hooks/useAgents';
import { useLastAgent } from '../hooks/useLastAgent';
import { useChatStream } from '../hooks/useChatStream';
import { useDreamStates } from '../hooks/useDreamStates';
import { useActivityStream } from '../hooks/useActivityStream';
import { Koala } from './Koala';
import { useWakeLock } from '../hooks/useWakeLock';
import { WorkBadge, WorkSheet } from './WorkSheet';
import { useSessionWork, type WorkItemDto } from '../hooks/useSessionWork';
import { useSessionModel } from '../hooks/useSessionModel';
import { useMemorySwitch, useToolSwitch } from '../hooks/useToolSwitch';
import { useBuilderTurn } from '../hooks/useBuilderTurn';
import { useBuilderPanel } from '../hooks/useBuilderPanel';
import { BuilderButton, BuilderSheet } from './BuilderSheet';
import { resolveAgentColor } from '../hooks/agentColors';
import { SessionSheet } from './SessionSheet';
import { SettingsButton, SettingsSheet, type SettingRow } from './SettingsSheet';
import { AgentOrderSheet } from './AgentOrderSheet';
import { QuestionCard, useSessionQuestion } from './QuestionCard';
import { CallSheet, PhoneIcon } from './CallSheet';
import { FileSheet } from './FileSheet';
import { useFileSheet } from '../hooks/useFileSheet';
import { FileOpenProvider } from './markdown';
import { fetchVoiceStatus, useVoiceCall, type VoiceStatus } from '../../../web/src/hooks/useVoiceCall';
import { sessionKey } from '../hooks/useActivityStream';
import { MAIN_SESSION, labelForRef, modelLabel, readLastSession, writeLastSession, type OpenSession } from '../hooks/session-pick';
import type { SessionSummary } from '../../../web/src/lib/api';
import type { AttachmentRef } from './AttachmentPicker';

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function MobileApp() {
  const { agents, loading, error, saveOrder } = useAgents();
  const [lastAgent, setLastAgent] = useLastAgent();
  const [activeAgent, setActiveAgent] = useState<string | null>(null);
  // The session each agent is open in. An agent opens where it was
  // left on this phone (localStorage), main otherwise.
  const [openSessions, setOpenSessions] = useState<Record<string, OpenSession>>({});
  const session = useMemo<OpenSession>(
    () => (activeAgent ? openSessions[activeAgent] ?? readLastSession(storage(), activeAgent) : MAIN_SESSION),
    [activeAgent, openSessions],
  );
  // A local file an agent linked in chat (FileSheet, hooks/useFileSheet).
  const fileSheet = useFileSheet();
  const pickSession = useCallback((agentName: string, next: OpenSession) => {
    setOpenSessions((prev) => ({ ...prev, [agentName]: next }));
    writeLastSession(storage(), agentName, next);
  }, []);
  const chat = useChatStream(activeAgent, session.id);
  const sessionModel = useSessionModel(activeAgent, session.id, chat.subscribeModelEvents);
  const [sessionSheetOpen, setSessionSheetOpen] = useState(false);
  const [orderSheetOpen, setOrderSheetOpen] = useState(false);

  // A remembered session may be gone (archived from the desktop), and a
  // jump from the work sheet knows the session only by its reference:
  // check against the agent's list, fall back to main, settle the name.
  useEffect(() => {
    if (!activeAgent || session.id === 'main') return;
    let cancelled = false;
    const agentName = activeAgent;
    const ref = session.id;
    fetch(`/agents/${encodeURIComponent(agentName)}/sessions`)
      .then((r) => (r.ok ? (r.json() as Promise<SessionSummary[]>) : null))
      .then((list) => {
        // No answer = no verdict; the session stays as it is.
        if (cancelled || !list) return;
        const hit = list.find((s) => s.id === ref) ?? list.find((s) => s.slug === ref);
        if (!hit) pickSession(agentName, MAIN_SESSION);
        else if (hit.id !== ref || hit.slug !== session.slug) pickSession(agentName, { id: hit.id, slug: hit.slug });
      })
      .catch(() => {
        /* offline — keep showing what we have */
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAgent, session.id]);
  // A recalled queued message travels ChatArea → recall() → here → the
  // composer. MessageInput owns its draft state, so the hand-over is a
  // nonce'd prop rather than lifting the whole draft up.
  const [draftInject, setDraftInject] = useState<{ text: string; nonce: number; append?: boolean; attachments?: AttachmentRef[] } | null>(null);
  // Work queue (header badge + bottom sheet): the /work snapshot of the
  // open session, refetched on queue-moving SSE events
  // and every 3 s while the sheet is open.
  const [workOpen, setWorkOpen] = useState(false);
  const { work, refresh: refreshWork } = useSessionWork(activeAgent, session.id, chat.subscribeTurnEvents, workOpen);
  // Tool activity in the chat (docs/mobile.md "Tool activity"): the
  // header switch per session, and a builder's lists for the block.
  const activeInfo = agents.find((a) => a.name === activeAgent);
  const activeKind = activeInfo?.kind;
  const activeColor = activeInfo ? resolveAgentColor(activeInfo) : undefined;
  const [showTools, toggleTools, toolsChanged] = useToolSwitch(activeAgent, session.id, activeKind);
  const [showMemory, toggleMemory, memoryChanged] = useMemorySwitch(activeAgent, session.id);
  const sessionBusy = Boolean(work && (work.busy || work.active));
  const builderTurn = useBuilderTurn(activeAgent, session.id, activeKind === 'builder' && showTools, sessionBusy);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [deviceOpen, setDeviceOpen] = useState(false);
  const builderPanel = useBuilderPanel(activeAgent, session.id, activeKind === 'builder', builderOpen, sessionBusy);
  // Another agent or session: the sheet belongs to the one it was opened on.
  useEffect(() => setBuilderOpen(false), [activeAgent, session.id]);
  const builderTodos = builderPanel.data?.state?.todos ?? builderTurn?.todos ?? [];
  const openBuilderTasks = builderTodos.filter((t) => t.status === 'pending' || t.status === 'in_progress').length;
  useEffect(() => {
    setWorkOpen(false);
    setSessionSheetOpen(false);
  }, [activeAgent, session.id]);
  // × on a waiting entry: any kind, by ledger id. A person's text goes
  // back into the composer, as the bubble's "↩ edit" does.
  const removeWorkItem = async (item: WorkItemDto): Promise<string | null> => {
    if (!item.id) return 'This entry has no id — an older server queued it';
    const r = await chat.dequeueWork(item.id);
    refreshWork();
    if (!r.ok) return r.note;
    if (item.kind === 'human' && r.text) setDraftInject({ text: r.text, nonce: Date.now() });
    return null;
  };
  // ■ on a running "From here" entry: a sub-agent task through
  // /spawn-cancel (no requesting_agent = the person; cascades), an
  // agent_ask through the abort of its target's turn.
  const stopChildItem = async (item: WorkItemDto): Promise<string | null> => {
    if (!item.id) return 'This entry has no id — an older server queued it';
    try {
      if (item.kind === 'subagent') {
        const res = await fetch('/spawn-cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task_id: item.id }),
        });
        refreshWork();
        if (res.ok) return null;
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        return body.error ?? `Could not stop it (HTTP ${res.status})`;
      }
      if (!item.target) return 'This entry has no target session to stop';
      const res = await fetch(
        `/chat/abort?agent=${encodeURIComponent(item.target.agent)}&session=${encodeURIComponent(item.target.session)}`,
        { method: 'POST' },
      );
      refreshWork();
      if (!res.ok) return `Could not stop it (HTTP ${res.status})`;
      const body = (await res.json().catch(() => ({}))) as { aborted?: boolean };
      return body.aborted ? null : 'Nothing was running there any more';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  // Poll /dream-states every 30s for the avatar-row pulse + REM badge.
  // Empty defaults until the first response lands.
  const dreamStates = useDreamStates();
  // Cross-agent activity: streaming dots on inactive agents + unread
  // badges for any session with movement since the user last looked.
  const activity = useActivityStream(agents);

  // Auto-mark the open session as seen whenever the user switches to
  // it. Other clients will clear their badge live
  // via the broadcast. Dep is `postSeen` only (useCallback-stable),
  // not the whole `activity` object — its `unreadAgents` / `marks`
  // churn on every server tick.
  const postSeen = activity.postSeen;
  useEffect(() => {
    if (!activeAgent) return;
    postSeen(activeAgent, session.id);
  }, [activeAgent, session.id, postSeen]);

  // An own message whose turn failed before it began comes back to the
  // composer (it was never stored).
  const subscribeUnsent = chat.subscribeUnsent;
  useEffect(
    () => subscribeUnsent((text, attachments) => setDraftInject({ text, attachments, append: true, nonce: Date.now() })),
    [subscribeUnsent],
  );

  // An answer that lands while the session is on screen has been seen.
  const subscribeTurnEvents = chat.subscribeTurnEvents;
  useEffect(() => {
    if (!activeAgent) return;
    return subscribeTurnEvents((event) => {
      if (event === 'turn_end' && document.visibilityState === 'visible') postSeen(activeAgent, session.id);
    });
  }, [activeAgent, session.id, postSeen, subscribeTurnEvents]);

  // Foreground/visibility change: tapping back into the app counts as
  // "looking" — re-fire seen on the active session so a desktop sibling
  // that handled a turn while phone was backgrounded doesn't keep
  // showing the badge on the mobile side.
  useEffect(() => {
    if (!activeAgent) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        postSeen(activeAgent, session.id);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [activeAgent, session.id, postSeen]);

  // Voice: TTS availability + per-agent (== per "main" session) auto-
  // play toggle. Sticky in localStorage; seeded from /tts/config the
  // first time the agent is opened.
  const [ttsEnabled, setTtsEnabled] = useState<boolean>(false);
  const [autoPlayAllowOverride, setAutoPlayAllowOverride] = useState<boolean>(true);
  const [autoPlayDefault, setAutoPlayDefault] = useState<boolean>(false);
  const [autoPlay, setAutoPlay] = useState<boolean>(false);
  useEffect(() => {
    let cancelled = false;
    fetch('/tts/config')
      .then((r) => (r.ok ? r.json() : { enabled: false }))
      .then((d: {
        enabled?: boolean;
        clients?: {
          mobile?: { autoPlayVoiceReplies?: boolean; allowUserOverride?: boolean };
        };
      }) => {
        if (cancelled) return;
        const enabled = Boolean(d.enabled);
        setTtsEnabled(enabled);
        if (!enabled) return;
        const policy = d.clients?.mobile ?? {};
        setAutoPlayAllowOverride(policy.allowUserOverride !== false);
        setAutoPlayDefault(Boolean(policy.autoPlayVoiceReplies));
      })
      .catch(() => {
        if (!cancelled) setTtsEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Per-agent sticky toggle: read whenever active agent changes.
  useEffect(() => {
    if (!ttsEnabled || !activeAgent) return;
    const key = `somora.mobile.voice.autoPlay.${activeAgent}`;
    try {
      const stored = window.localStorage.getItem(key);
      if (stored === '1' || stored === '0') setAutoPlay(stored === '1');
      else setAutoPlay(autoPlayDefault);
    } catch {
      setAutoPlay(autoPlayDefault);
    }
  }, [activeAgent, ttsEnabled, autoPlayDefault]);
  useEffect(() => {
    if (!ttsEnabled || !activeAgent) return;
    const key = `somora.mobile.voice.autoPlay.${activeAgent}`;
    try {
      window.localStorage.setItem(key, autoPlay ? '1' : '0');
    } catch {
      /* localStorage unavailable — drop silently */
    }
  }, [autoPlay, activeAgent, ttsEnabled]);

  // Auto-play hook: assistant_audio arrives + toggle on ⇒ play.
  useEffect(() => {
    if (!ttsEnabled) return;
    const unsub = chat.subscribeAudio((url) => {
      if (!autoPlay) return;
      try {
        const audio = new Audio(url);
        void audio.play();
      } catch {
        /* autoplay blocked / audio init fail — silent */
      }
    });
    return unsub;
  }, [ttsEnabled, autoPlay, chat]);

  useEffect(() => {
    if (activeAgent || agents.length === 0) return;
    const fromLast = lastAgent && agents.find((a) => a.name === lastAgent)
      ? lastAgent
      : null;
    setActiveAgent(fromLast ?? agents[0]!.name);
  }, [agents, lastAgent, activeAgent]);

  const switchAgent = (name: string) => {
    setActiveAgent(name);
    setLastAgent(name);
  };

  // Local-only union: activity SSE knows about turns started server-
  // wide; the optimistic `chat.streaming` from the active session may
  // toggle on a fraction of a millisecond before the activity event
  // round-trips. Union ensures the active agent's dot lights instantly.
  function mergeStreaming(serverSet: Set<string>, localActive: string | null): Set<string> {
    if (!localActive) return serverSet;
    if (serverSet.has(localActive)) return serverSet;
    const out = new Set(serverSet);
    out.add(localActive);
    return out;
  }

  // The dot on an avatar: something unread in any session of that agent
  // — except the one on screen right now.
  const openKey = activeAgent ? sessionKey(activeAgent, session.id) : null;
  const unreadAgentsShown = useMemo(() => {
    const out = new Set<string>();
    for (const k of activity.unreadSessions) {
      if (k === openKey) continue;
      out.add(k.slice(0, k.indexOf('::')));
    }
    return out;
  }, [activity.unreadSessions, openKey]);

  // Header model: what the session is set to — or, when a backup model
  // answered the last turn, that one (in the warning colour).
  const lastAgentMessage = [...chat.messages].reverse().find((m) => m.role === 'agent');
  // Only while it still says something about the model in use: after a
  // switch to another model the last turn's stand-in is history.
  const info = sessionModel.info;
  const lastFallback = lastAgentMessage?.fallback ?? null;
  const fallback =
    // A session model that is gone wins: the header must say why sends are refused.
    lastFallback && !info?.overrideMissing && (!info || lastFallback.requested === `${info.provider}/${info.modelId}` || lastFallback.requested === info.alias)
      ? lastFallback
      : null;
  const activeExternal = agents.find((a) => a.name === activeAgent)?.external ?? null;
  const headerModel = activeExternal
    ? `external · ${activeExternal.label}${activeExternal.version ? ` ${activeExternal.version}` : ''}`
    : fallback
      ? labelForRef(fallback.actual, [])
      : modelLabel(sessionModel.info);
  // Every agent can ask the person: ask_user, or an external agent's
  // permission request.
  const question = useSessionQuestion(activeAgent, session.id, chat.streaming, chat.subscribeTurnEvents);

  // Keep the screen awake while the app is open. Sticky per browser;
  // the hook re-acquires the lock every time the app comes back to the
  // foreground, because the browser drops it whenever the page hides.
  const wakeLock = useWakeLock();

  // Calls (realtime voice): who can be called, and the call itself. The
  // call lives here, not in its sheet, so the tap on the call button can
  // start it — a phone allows audio only from a gesture.
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [callOpen, setCallOpen] = useState(false);
  const [callTarget, setCallTarget] = useState<{ agent: string; session: string } | null>(null);
  const voiceCall = useVoiceCall();
  useEffect(() => {
    let alive = true;
    void fetchVoiceStatus().then((s) => { if (alive) setVoiceStatus(s); });
    return () => { alive = false; };
  }, []);
  const callable = Boolean(voiceStatus?.enabled && activeAgent && voiceStatus.agents.includes(activeAgent));
  const startCall = () => {
    if (!activeAgent) return;
    const target = { agent: activeAgent, session: session.slug };
    setCallTarget(target);
    setCallOpen(true);
    void voiceCall.connect(target.agent, target.session);
  };

  // A broken config.yaml: the server keeps the last valid version and
  // edits do nothing — say so on the phone too. Checked on start, when
  // the app comes back to the front, and every minute.
  const [configProblem, setConfigProblem] = useState(false);
  useEffect(() => {
    let alive = true;
    const check = () =>
      fetch('/config/status')
        .then((r) => (r.ok ? (r.json() as Promise<{ invalid?: unknown }>) : null))
        .then((d) => {
          if (alive && d) setConfigProblem(Boolean(d.invalid));
        })
        .catch(() => undefined);
    void check();
    const t = setInterval(check, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // The view settings behind the header's settings button (SettingsSheet):
  // each only where it applies, as its button used to be.
  const settingRows: SettingRow[] = [
    ...(activeAgent
      ? [
          { id: 'tools', icon: '🔧', label: 'Tool activity in chat', hint: 'the calls of each turn as a block', on: showTools, onToggle: toggleTools, changed: toolsChanged },
          { id: 'memory', icon: '🧠', label: 'Recalled notes in chat', hint: 'what memory brought to each turn', on: showMemory, onToggle: toggleMemory, changed: memoryChanged },
        ]
      : []),
    ...(ttsEnabled && autoPlayAllowOverride && activeAgent
      ? [{ id: 'voice', icon: autoPlay ? '🔊' : '🔇', label: 'Read replies aloud', hint: 'when you spoke the message', on: autoPlay, onToggle: () => setAutoPlay((v) => !v), changed: autoPlay !== autoPlayDefault }]
      : []),
  ];

  // What belongs to the phone, not to the chat on screen: opens from the
  // koala (docs/mobile.md "Keeping the screen awake").
  const deviceRows: SettingRow[] = [
    ...(!wakeLock.unsupported
      ? [{
          id: 'awake',
          icon: wakeLock.enabled ? '☀️' : '🌙',
          label: 'Keep screen awake',
          hint: wakeLock.unreliable
            ? 'iOS before 18.4 may sleep anyway'
            : wakeLock.enabled && !wakeLock.active
              ? 'starts once you touch the app'
              : 'while this app is open',
          on: wakeLock.enabled,
          onToggle: () => wakeLock.setEnabled(!wakeLock.enabled),
          changed: wakeLock.enabled,
        }]
      : []),
  ];

  return (
    <FileOpenProvider value={fileSheet.open}>
    <div className="mobile-shell">
      {fileSheet.path && <FileSheet path={fileSheet.path} onClose={fileSheet.close} />}
      <header className="mobile-header">
        {deviceRows.length > 0 ? (
          <button
            type="button"
            data-testid="device-button"
            className="mobile-header-mark mobile-header-mark-button"
            onClick={() => {
              setWorkOpen(false);
              setSessionSheetOpen(false);
              setBuilderOpen(false);
              setSettingsOpen(false);
              setDeviceOpen((v) => !v);
            }}
            aria-haspopup="dialog"
            aria-expanded={deviceOpen}
            aria-label={deviceRows.some((r) => r.changed) ? 'this phone (some settings on)' : 'this phone'}
          >
            <Koala size={24} />
            {deviceRows.some((r) => r.changed) && <span className="header-settings-dot" data-testid="device-dot" aria-hidden="true" />}
          </button>
        ) : (
          <span className="mobile-header-mark">
            <Koala size={24} />
          </span>
        )}
        {activeAgent ? (
          <button
            type="button"
            className="mobile-header-pick"
            onClick={() => {
              setWorkOpen(false);
              setSettingsOpen(false);
              setDeviceOpen(false);
              setBuilderOpen(false);
              setSessionSheetOpen((v) => !v);
            }}
            aria-haspopup="dialog"
            aria-expanded={sessionSheetOpen}
            aria-label={`${activeAgent}, session ${session.slug}${headerModel ? `, model ${headerModel}` : ''} — switch session or model`}
          >
            <span className="mobile-header-title">
              {activeAgent}
              <span className="mobile-header-session"> · {session.slug}</span>
            </span>
            <span className="mobile-header-caret" aria-hidden="true">▾</span>
            {headerModel && (
              <span
                className={`mobile-header-model ${fallback || info?.overrideMissing ? 'fallback' : ''}`}
                title={
                  fallback
                    ? `${fallback.requested} did not answer — ${fallback.actual} stepped in`
                    : info?.overrideMissing
                      ? `This session's model is no longer in config.yaml — pick another one`
                      : undefined
                }
              >
                {fallback ? `⇄ ${headerModel}` : headerModel}
              </span>
            )}
          </button>
        ) : (
          <span className="mobile-header-title">somora</span>
        )}
        <WorkBadge work={work} open={workOpen} onToggle={() => {
          if (!workOpen) refreshWork();
          setSessionSheetOpen(false);
          setSettingsOpen(false);
          setDeviceOpen(false);
          setBuilderOpen(false);
          setWorkOpen((v) => !v);
        }} />
        {activeAgent && activeKind === 'builder' && (
          <BuilderButton
            open={builderOpen}
            openTasks={openBuilderTasks}
            color={activeColor}
            onToggle={() => {
              setWorkOpen(false);
              setSettingsOpen(false);
              setDeviceOpen(false);
              setSessionSheetOpen(false);
              setBuilderOpen((v) => !v);
            }}
          />
        )}
        {callable && (
          <button
            type="button"
            data-testid="call-button"
            onClick={startCall}
            aria-label={`call ${activeAgent}`}
            title={`call ${activeAgent} in this session`}
            style={{
              marginLeft: 6,
              background: 'transparent',
              border: '1px solid var(--border-2, #444)',
              borderRadius: 6,
              padding: '4px 8px',
              color: 'var(--accent, #6cf)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 12,
            }}
          >
            <PhoneIcon size={14} />
          </button>
        )}
        {settingRows.length > 0 && (
          <SettingsButton
            open={settingsOpen}
            changed={settingRows.some((r) => r.changed)}
            onToggle={() => {
              setWorkOpen(false);
              setSessionSheetOpen(false);
              setBuilderOpen(false);
              setDeviceOpen(false);
              setSettingsOpen((v) => !v);
            }}
          />
        )}
      </header>

      {callOpen && callTarget && (
        <CallSheet
          call={voiceCall}
          agent={callTarget.agent}
          session={callTarget.session}
          agents={agents.map((a) => ({ name: a.name, color: resolveAgentColor(a), icon: a.icon }))}
          maxCallMinutes={voiceStatus?.maxCallMinutes ?? 20}
          onClose={() => setCallOpen(false)}
        />
      )}

      {activeAgent && activeKind === 'builder' && (
        <BuilderSheet
          open={builderOpen}
          onClose={() => setBuilderOpen(false)}
          agent={activeAgent}
          data={builderPanel.data}
          actions={builderPanel.actions}
          refresh={builderPanel.refresh}
        />
      )}

      {settingsOpen && settingRows.length > 0 && <SettingsSheet rows={settingRows} onClose={() => setSettingsOpen(false)} />}
      {deviceOpen && deviceRows.length > 0 && <SettingsSheet title="This phone" label="this phone" rows={deviceRows} onClose={() => setDeviceOpen(false)} />}
      <WorkSheet
        open={workOpen}
        onClose={() => setWorkOpen(false)}
        work={work}
        onStop={() => void chat.abort()}
        onRemove={removeWorkItem}
        onStopChild={stopChildItem}
        canOpenSession={(agentName) => agents.some((a) => a.name === agentName)}
        onOpenSession={(agentName, sessionRef) => {
          // A child in any session of an agent this phone knows is one
          // tap away. The reference may be an id or a name — the check
          // against the agent's list settles which.
          if (!agents.some((a) => a.name === agentName)) return false;
          pickSession(agentName, sessionRef === 'main' ? MAIN_SESSION : { id: sessionRef, slug: sessionRef });
          switchAgent(agentName);
          return true;
        }}
      />

      {activeAgent && (
        <SessionSheet
          open={sessionSheetOpen}
          onClose={() => setSessionSheetOpen(false)}
          agent={activeAgent}
          session={session}
          unreadSessions={activity.unreadSessions}
          streamingSessions={activity.streamingSessions}
          onPick={(next) => pickSession(activeAgent, next)}
          modelInfo={sessionModel.info}
          onSetModel={sessionModel.setModel}
          streaming={chat.streaming}
          external={activeExternal !== null}
          onOrderAgents={() => {
            setSessionSheetOpen(false);
            setOrderSheetOpen(true);
          }}
        />
      )}
      {orderSheetOpen && <AgentOrderSheet agents={agents} onClose={() => setOrderSheetOpen(false)} onSave={saveOrder} />}

      {error && <div className="banner error">{error}</div>}
      {configProblem && (
        <div className="banner error" role="alert">
          config.yaml does not validate — somora keeps running on the last valid version. Fix the file (somora config check).
        </div>
      )}
      {loading && agents.length === 0 && (
        <div className="banner info">Loading agents…</div>
      )}

      <AvatarRow
        agents={agents}
        activeAgent={activeAgent}
        onSelect={switchAgent}
        streamingAgents={mergeStreaming(activity.streamingAgents, chat.streaming ? activeAgent : null)}
        unreadAgents={unreadAgentsShown}
        dreamStates={dreamStates}
        onLongPress={() => setOrderSheetOpen(true)}
      />

      {activeAgent ? (
        <>
          <ChatArea
            agent={activeAgent}
            agents={agents}
            messages={chat.messages}
            connectionError={chat.connectionError}
            statusNotice={chat.statusNotice}
            streaming={chat.streaming}
            onAbort={() => void chat.abort()}
            hasOlder={chat.hasOlder}
            loadingOlder={chat.loadingOlder}
            onLoadOlder={() => void chat.loadOlder()}
            showTools={showTools}
            showMemory={showMemory}
            busy={sessionBusy}
            openQuestionText={question.question && question.question.source !== 'codex' ? question.question.question : null}
            questionId={question.question?.id ?? null}
            questionCard={question.question && <QuestionCard agent={activeAgent} session={session.id} question={question.question} onAnswered={question.refresh} />}
            {...(work?.active?.startedAt !== undefined ? { liveStartedAt: work.active.startedAt } : {})}
            builder={builderTurn}
            onRecall={(id) => {
              void chat.recall(id).then((r) => {
                if (r) setDraftInject({ text: r.text, nonce: Date.now() });
              });
            }}
          />
          <MessageInput
            agent={activeAgent}
            onSend={chat.send}
            autoPlayEnabled={autoPlay}
            streaming={chat.streaming}
            onAbort={() => void chat.abort()}
            draftInject={draftInject}
            steeringDefault={agents.find((a) => a.name === activeAgent)?.steering === true}
          />
        </>
      ) : (
        <div className="chat-empty">
          {agents.length === 0 && !loading
            ? 'No agents are configured on this somora.'
            : 'Pick an agent above.'}
        </div>
      )}
    </div>
    </FileOpenProvider>
  );
}
