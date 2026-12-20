// The machines paired through the somora app, in Settings → Remote
// machines: is it connected, what it allows, and the way to end the
// pairing. What agents may do there is set on the machine itself; this
// page only shows it.

import { useCallback, useEffect, useState } from 'react';
import { api, type PairedMachine } from '../lib/api';

const EVERY_MS = 5_000;

export function seenText(at: string | null, now = new Date()): string {
  if (!at) return 'never connected';
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return `last seen ${d.toDateString() === now.toDateString() ? time : `${d.toLocaleDateString()} ${time}`}`;
}

export function PairedMachines({ describe, onRemoved }: { describe: (name: string) => string | undefined; onRemoved: (name: string | null) => void }) {
  const [machines, setMachines] = useState<PairedMachine[]>([]);
  const [unread, setUnread] = useState(false);
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setMachines(await api.pairedMachines());
      setUnread(false);
    } catch {
      setUnread(true);
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), EVERY_MS);
    return () => clearInterval(timer);
  }, [load]);

  const remove = async (m: PairedMachine) => {
    setAsking(null);
    setError(null);
    try {
      await api.removePairedMachine(m.id);
      onRemoved(m.name);
    } catch (err) {
      setError((err as Error).message);
    }
    await load();
  };

  if (machines.length === 0 && !error && !unread) return null;
  return (
    <section className="settings-box" data-testid="paired-machines">
      <header className="settings-box-head">
        <span>Paired through the somora app</span>
      </header>
      {error && <p className="settings-error settings-box-help">{error}</p>}
      {unread && <p className="settings-error settings-box-help">The server does not answer. {machines.length > 0 ? 'What is shown here may be out of date.' : 'Paired machines cannot be shown.'}</p>}
      {machines.map((m) => {
        const name = m.name ?? m.model ?? m.id;
        const about = m.name ? describe(m.name) : undefined;
        return (
          <div key={m.id} className="settings-row" data-testid={`paired-${name}`}>
            <div className="settings-row-main">
              <span className="settings-label">
                <span className={`settings-live ${m.connected ? (m.paused ? 'paused' : 'on') : ''}`} aria-hidden />
                {name}
                <span className="settings-entry-sub">{m.connected ? (m.paused ? 'access paused' : 'connected') : seenText(m.lastSeen)}</span>
              </span>
              <span className="settings-control">
                {asking === m.id ? (
                  <>
                    <span className="settings-help inline">Agents lose access at once.</span>
                    <button type="button" className="settings-text-btn danger" onClick={() => void remove(m)}>Remove {name}</button>
                    <button type="button" className="settings-text-btn" onClick={() => setAsking(null)}>Keep</button>
                  </>
                ) : (
                  <button type="button" className="settings-text-btn" onClick={() => setAsking(m.id)}>Remove…</button>
                )}
              </span>
            </div>
            {about && <p className="settings-help">{about}</p>}
            <p className="settings-help">
              {!m.name
                ? 'Its entry in config.yaml is gone, so agents cannot use it. Remove it, or pair the machine again.'
                : m.allows
                  ? `Allows ${m.allows}. This is set in the somora app on that machine.`
                  : 'It has not been connected yet.'}
            </p>
            <p className="settings-path">
              {[m.model, m.os, m.app && `somora app ${m.app}`].filter(Boolean).join(' · ')}
              {m.sameMachineAs.length > 0 && ` · also here over SSH: ${m.sameMachineAs.join(', ')}`}
            </p>
          </div>
        );
      })}
    </section>
  );
}
