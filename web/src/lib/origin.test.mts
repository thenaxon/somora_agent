// Run: npx tsx web/src/lib/origin.test.mts
//
// The presentation table for system-originated inbounds: structured
// `origin` first, legacy `from_system` + text regexes for turns
// recorded before 2026-09-13, and bubbles (null) for people, peer
// agents and a sub-agent's own brief.
import assert from 'node:assert/strict';
import { commandLineFromText, originPresentation, videoLineFromText } from './origin';

// --- bubbles, not dividers ------------------------------------------
assert.equal(originPresentation({ text: 'hi', origin: { kind: 'human', via: 'chat' } }), null);
assert.equal(originPresentation({ text: 'hi', origin: { kind: 'human', via: 'voice-stt' } }), null);
assert.equal(
  originPresentation({ text: 'hi', origin: { kind: 'agent', from: { agent: 'x' } }, fromAgent: 'x' }),
  null,
);
assert.equal(originPresentation({ text: 'brief', origin: { kind: 'subagent', depth: 1 } }), null);
assert.equal(originPresentation({ text: 'hi' }), null);
assert.equal(originPresentation({ text: 'hi', fromAgent: 'x' }), null);
// A peer message never becomes a divider, whatever from_system says.
assert.equal(originPresentation({ text: 'hi', fromAgent: 'x', fromSystem: 'a2a' }), null);

// --- sentinel ---------------------------------------------------------
const sentinelText = '[Sentinel trigger fired]\ntrigger_id: trg_1\nname: nightly digest\nwhen: …';
{
  const p = originPresentation({
    text: sentinelText,
    origin: { kind: 'sentinel', triggerId: 'trg_1', taskId: 'task_1' },
  });
  assert.equal(p?.kind, 'sentinel');
  assert.equal(p?.subtitle, 'nightly digest');
  assert.equal(p?.detail, 'trg_1');
  assert.equal(p?.body.startsWith('trigger_id: trg_1'), true);
}
{
  const p = originPresentation({ text: sentinelText, fromSystem: 'sentinel' });
  assert.equal(p?.kind, 'sentinel');
  assert.equal(p?.subtitle, 'nightly digest');
  assert.equal(p?.detail, undefined);
}

// --- tmux -------------------------------------------------------------
const tmuxText = "[tmux attention] Session 'build-42' (claude) became ready — …";
{
  const p = originPresentation({
    text: tmuxText,
    origin: { kind: 'tmux', tmuxSession: 'build-42', tmuxKind: 'claude' },
  });
  assert.equal(p?.kind, 'tmux');
  assert.equal(p?.subtitle, 'build-42 · claude');
}
assert.equal(
  originPresentation({ text: tmuxText, origin: { kind: 'tmux', tmuxSession: 'build-42' } })?.subtitle,
  'build-42',
);
assert.equal(originPresentation({ text: tmuxText, fromSystem: 'tmux' })?.subtitle, 'build-42');

// --- browser ----------------------------------------------------------
const handoffText = "[browser] The user handed browser 'agent:nova' back to you (handoff h1). …";
const activityText = "[browser] The user took over browser 'agent:nova', did something there …";
{
  const p = originPresentation({
    text: handoffText,
    origin: { kind: 'browser', viewId: 'agent:nova', cause: 'handoff', handoffId: 'h1' },
  });
  assert.equal(p?.kind, 'browser');
  assert.equal(p?.subtitle, 'nova · handed back');
}
assert.equal(
  originPresentation({
    text: activityText,
    origin: { kind: 'browser', viewId: 'profile:work', cause: 'activity' },
  })?.subtitle,
  'profile work · activity',
);
assert.equal(
  originPresentation({ text: handoffText, fromSystem: 'browser' })?.subtitle,
  'nova · handed back',
);
assert.equal(
  originPresentation({ text: activityText, fromSystem: 'browser' })?.subtitle,
  'nova · handed back after your changes',
);

// --- voice ------------------------------------------------------------
const long = 'x'.repeat(120);
{
  const p = originPresentation({
    text: `[voice consult] ${long}`,
    origin: { kind: 'voice', consultId: 'c1' },
  });
  assert.equal(p?.kind, 'voice');
  assert.equal(p?.body, long);
  assert.equal(p?.subtitle, `${'x'.repeat(80)}…`);
  assert.equal(p?.detail, 'c1');
}
assert.equal(originPresentation({ text: '[voice] short', fromSystem: 'voice' })?.subtitle, 'short');

// --- wake: a background command --------------------------------------
{
  const text = '[background job] "npm test" on studio failed after 3 min (exit code 1). Job job_1797775926415_c7ck.';
  const p = originPresentation({ text, origin: { kind: 'wake', about: 'job', ref: 'job_1797775926415_c7ck' } });
  assert.equal(p?.kind, 'command');
  assert.equal(p?.label, 'background job');
  assert.equal(p?.subtitle, 'npm test on studio · failed after 3 min');
  assert.equal(commandLineFromText('[background job] "a "b" c" is gone without an exit code: x. Job j.'), 'a "b" c · is gone');
}

// --- wake: a2a / subagent / job -------------------------------------
const answerText = '[agent answer] ada has answered the question you sent to session main …';
{
  const p = originPresentation({
    text: answerText,
    origin: { kind: 'wake', about: 'a2a', ref: 'call_9' },
  });
  assert.equal(p?.kind, 'a2a');
  assert.equal(p?.label, 'agent answer');
  assert.equal(p?.subtitle, 'ada');
  assert.equal(p?.detail, 'call_9');
}
assert.equal(originPresentation({ text: answerText, fromSystem: 'a2a' })?.subtitle, 'ada');

const subText = "[subagent attention] Task 'task_7' (sub-agent 'ada', session …) finished";
{
  const p = originPresentation({
    text: subText,
    origin: { kind: 'wake', about: 'subagent', ref: 'task_7', depth: 1 },
  });
  assert.equal(p?.kind, 'subagent');
  assert.equal(p?.subtitle, 'task_7');
}
assert.equal(originPresentation({ text: subText, fromSystem: 'subagent' })?.subtitle, 'task_7');

const videoText = '[video] Your render is ready: /tmp/a.mp4\nModel veo, prompt "…".\nThe user already sees it.';
{
  const p = originPresentation({
    text: videoText,
    origin: { kind: 'wake', about: 'job', ref: 'job_3' },
  });
  assert.equal(p?.kind, 'job');
  assert.equal(p?.label, 'video');
  assert.equal(p?.subtitle, 'ready · a.mp4', 'the file name, not the whole path');
  assert.equal(p?.detail, 'job_3');
  assert.ok(p?.body.includes('/tmp/a.mp4'), 'the full path stays in the body');
}
assert.equal(originPresentation({ text: videoText, fromSystem: 'job' })?.subtitle, 'ready · a.mp4');
assert.equal(
  videoLineFromText('[video] The render you started (veo 3, "a koala, reading") failed: quota exceeded.'),
  'failed · veo 3',
);
assert.equal(videoLineFromText('[video] something else entirely'), 'something else entirely');

// --- wake: system (somora itself speaking) ---------------------------
{
  const text = '[system: restart] The server restart you requested is done: somora 1.0.0 → 1.0.1, back after 4 s.';
  const p = originPresentation({ text, origin: { kind: 'wake', about: 'system', ref: 'restart-1', cause: 'restart' } });
  assert.equal(p?.kind, 'system');
  assert.equal(p?.label, 'system');
  assert.equal(p?.glyph, '⚙');
  assert.equal(p?.subtitle, 'restart');
  assert.equal(p?.body, 'The server restart you requested is done: somora 1.0.0 → 1.0.1, back after 4 s.');
  // without the structured origin: the cause comes from the lead-in
  assert.equal(originPresentation({ text, fromSystem: 'system' })?.subtitle, 'restart');
  // a system message without a cause still renders, with an empty subtitle
  assert.equal(originPresentation({ text: 'plain', origin: { kind: 'wake', about: 'system', ref: 'x' } })?.subtitle, '');
  // never mistaken for an agent's answer or a video
  assert.notEqual(p?.label, 'agent answer');
  assert.notEqual(p?.label, 'video');
}

// Every legacy word maps to a row.
for (const fs of ['sentinel', 'tmux', 'subagent', 'job', 'browser', 'voice', 'a2a', 'system'] as const) {
  assert.notEqual(originPresentation({ text: '', fromSystem: fs }), null, fs);
}

console.log('origin.test: all assertions passed');

// --- the work queue helpers --------------------------------------------
import {
  formatElapsed,
  originGlyphLabel,
  workArrivingLabel,
  workBadgeText,
  workRequesterLabel,
} from './origin';

assert.deepEqual(originGlyphLabel('human'), { glyph: '💬', label: 'message', icon: 'human' });
assert.equal(originGlyphLabel('agent').label, 'agent ask');
assert.deepEqual(originGlyphLabel('wake', 'system'), { glyph: '⚙', label: 'system', icon: 'system' });
assert.equal(workArrivingLabel('system', undefined), 'system message arriving');
assert.equal(originGlyphLabel('subagent').icon, 'subagent');
assert.equal(originGlyphLabel('sentinel').glyph, '🔔');
assert.equal(originGlyphLabel('wake', 'a2a').label, 'agent answer');
assert.equal(originGlyphLabel('wake', 'subagent').label, 'sub-agent result');
assert.equal(originGlyphLabel('wake', 'job').label, 'video');
assert.equal(originGlyphLabel('wake', 'job', 'wake-job_1797775926415_c7ck').label, 'background job');
assert.equal(workArrivingLabel('job', undefined, 'job_1797775926415_c7ck'), 'end of a background job arriving');
assert.equal(originGlyphLabel('wake').label, 'wake');
// A kind the client has never heard of still gets a row.
assert.equal(originGlyphLabel('telepathy').label, 'telepathy');
assert.equal(originGlyphLabel('').label, 'unknown');

assert.equal(workRequesterLabel(undefined), '');
assert.equal(workRequesterLabel({ human: true }), 'you');
assert.equal(workRequesterLabel({ voiceCall: 'c1' }), 'voice');
assert.equal(workRequesterLabel({ agent: 'bea', session: 'main' }), 'from bea');

assert.equal(workArrivingLabel('a2a', { agent: 'bea' }), 'answer from bea arriving');
assert.equal(workArrivingLabel('a2a', undefined), 'agent answer arriving');
assert.equal(workArrivingLabel('subagent', { agent: 'ada' }), 'sub-agent result arriving');
assert.equal(workArrivingLabel('job', undefined), 'video arriving');
assert.equal(workArrivingLabel(undefined, undefined), 'result arriving');

assert.equal(formatElapsed(0), '0s');
assert.equal(formatElapsed(-5000), '0s');
assert.equal(formatElapsed(Number.NaN), '0s');
assert.equal(formatElapsed(12_400), '12s');
assert.equal(formatElapsed(185_000), '3m 05s');
assert.equal(formatElapsed(8_040_000), '2h 14m');

assert.equal(workBadgeText({ waiting: 0, running: false, arriving: 0, subagents: 0, asks: 0 }), '');
assert.equal(workBadgeText({ waiting: 3, running: true, arriving: 0, subagents: 0, asks: 0 }), 'waiting 3 · running');
assert.equal(workBadgeText({ waiting: 0, running: false, arriving: 1, subagents: 2, asks: 1 }), '1 arriving · 2 sub-agents · 1 ask');
assert.equal(workBadgeText({ waiting: 0, running: false, arriving: 0, subagents: 1, asks: 2 }), '1 sub-agent · 2 asks');

console.log('origin.test (work queue): all assertions passed');
