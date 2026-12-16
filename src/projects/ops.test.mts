// Project changes: the shared ops (src/projects/ops.ts) and the routes
// the Projects window uses (create, patch, card options). The agent's
// project_update tool runs the same applyProjectOps.
// Run: npm test src/projects/ops.test.mts (SOMORA_HOME is a throwaway dir)
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ConfigSchema } from '../config/types.ts';
import { setConfig } from '../server/server-state.ts';
import { registerProjectRoutes } from '../server/routes/projects.ts';
import { applyProjectOps, validateCardDefaults, type ProjectOp } from './ops.ts';
import type { ProjectFrontmatter } from './types.ts';

const home = process.env.SOMORA_HOME;
assert.ok(home && !home.endsWith('/.somora'), 'needs a throwaway SOMORA_HOME');
for (const [name, kind] of [['ops-chat', 'chat'], ['ops-builder', 'builder']] as const) {
  await mkdir(join(home!, 'agents', name), { recursive: true });
  await writeFile(join(home!, 'agents', name, 'AGENTS.md'), `---\nname: ${name}\n---\nTest agent.\n`);
  await writeFile(join(home!, 'agents', name, 'agent.yaml'), `model: astra\nkind: ${kind}\n`);
}

const config = ConfigSchema.parse({
  providers: { codex: { engine: 'codex-cli', models: [{ id: 'gpt-6.3-astra', alias: 'astra', contextWindow: 258400 }] } },
  projects: { enabled: true, entities: [{ slug: 'privat', label: 'Privat' }, { slug: 'acme', label: 'acme' }] },
});
setConfig(config);

const base: ProjectFrontmatter = {
  slug: 'kino',
  name: 'Kino',
  entity: 'privat',
  tags: ['a'],
  created: '2026-12-14T00:00:00.000Z',
  updated: '2026-12-14T00:00:00.000Z',
  archived: false,
  paths: [{ ref: '~/a', label: 'A' }, { ref: '~/b' }, { ref: 'https://example.org/c' }],
};
const apply = (ops: ProjectOp[]) => applyProjectOps(base, ops, config, () => 'NOW');

// ── ops ────────────────────────────────────────────────────────────
{
  const n = apply([
    { op: 'set_path_label', ref: '~/b', label: 'B' },
    { op: 'set_path_label', ref: '~/a', label: null },
    { op: 'move_path', ref: 'https://example.org/c', index: 0 },
    { op: 'set_entity', entity: 'acme' },
    { op: 'set_field', field: 'workdir', value: ' ~/code/kino ' },
    { op: 'set_tags', tags: ['x', ' x ', '', 'y'] },
  ]);
  assert.deepEqual(n.paths, [{ ref: 'https://example.org/c' }, { ref: '~/a' }, { ref: '~/b', label: 'B' }]);
  assert.equal(n.entity, 'acme');
  assert.equal(n.workdir, '~/code/kino');
  assert.deepEqual(n.tags, ['x', 'y']);
  assert.deepEqual(base.paths[0], { ref: '~/a', label: 'A' }, 'the input is not changed');
}
// showInOverview: a flag through set_field (true/false or their strings; null clears).
{
  assert.equal(apply([{ op: 'set_field', field: 'showInOverview', value: true }]).showInOverview, true);
  assert.equal(apply([{ op: 'set_field', field: 'showInOverview', value: ' TRUE ' }]).showInOverview, true);
  const on = apply([{ op: 'set_field', field: 'showInOverview', value: true }]);
  for (const value of [false, 'false', null, ''] as const) {
    const off = applyProjectOps(on, [{ op: 'set_field', field: 'showInOverview', value }], config, () => 'NOW');
    assert.equal('showInOverview' in off, false, `${String(value)} clears it`);
  }
  assert.throws(() => apply([{ op: 'set_field', field: 'showInOverview', value: 'yes' }]), /must be true or false/);
  assert.throws(() => apply([{ op: 'set_field', field: 'description', value: true }]), /must be a string or null/);
  assert.equal(base.showInOverview, undefined, 'a project without it is as before');
}
assert.throws(() => apply([{ op: 'set_entity', entity: 'nope' }]), /unknown entity 'nope' — available: privat, acme/);
assert.throws(() => apply([{ op: 'move_path', ref: '~/zz', index: 0 }]), /no path with ref '~\/zz'/);
assert.equal(apply([{ op: 'move_path', ref: '~/a', index: 99 }]).paths.at(-1)?.ref, '~/a', 'an index past the end moves to the end');
{
  const n = apply([{ op: 'set_card_defaults', defaults: { agent: ' ops-chat ', model: 'astra', mode: 'tmux', tool: 'opencode', toolModel: '', builder: null, instructions: '  ' } }]);
  assert.deepEqual(n.cardDefaults, { agent: 'ops-chat', model: 'astra', mode: 'tmux', tool: 'opencode' }, 'empty and null fields are left out');
  assert.equal(applyProjectOps(n, [{ op: 'set_card_defaults', defaults: { agent: '' } }], config, () => 'NOW').cardDefaults, undefined, 'nothing left → no defaults');
  assert.equal(applyProjectOps(n, [{ op: 'set_card_defaults', defaults: null }], config, () => 'NOW').cardDefaults, undefined);
}

// ── defaults against what exists ───────────────────────────────────
assert.equal(await validateCardDefaults({ agent: 'ops-chat', model: 'astra', mode: 'tmux', tool: 'opencode', builder: 'ops-builder' }, config), null);
assert.match((await validateCardDefaults({ agent: 'ghost' }, config))!, /agent 'ghost' does not exist/);
assert.match((await validateCardDefaults({ model: 'gpt-1' }, config))!, /model 'gpt-1' is not configured/);
assert.match((await validateCardDefaults({ tool: 'notepad' }, config))!, /not a coding agent/);
assert.match((await validateCardDefaults({ builder: 'ops-chat' }, config))!, /not a builder agent/);

// ── routes ─────────────────────────────────────────────────────────
const app = new Hono();
registerProjectRoutes(app, { publish: (async () => undefined) as never });
const req = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

const opts = await req('GET', '/projects/card-options');
assert.deepEqual(opts.body.modes, ['self', 'tmux', 'builder']);
assert.ok((opts.body.tools as string[]).includes('opencode') && (opts.body.tools as string[]).includes('codex'));

const created = await req('POST', '/projects', { slug: 'web-kino', name: 'Web Kino', entity: 'privat', paths: [{ ref: '~/kino' }], cardDefaults: { agent: 'ops-chat', mode: 'self' } });
assert.equal(created.status, 201, JSON.stringify(created.body));
assert.deepEqual((created.body.project as ProjectFrontmatter).cardDefaults, { agent: 'ops-chat', mode: 'self' });
assert.equal((await req('POST', '/projects', { slug: 'web-bad', name: 'X', entity: 'privat', cardDefaults: { agent: 'ghost' } })).status, 400);

const patched = await req('PATCH', '/projects/web-kino', {
  ops: [
    { op: 'set_path_label', ref: '~/kino', label: 'Source' },
    { op: 'set_card_defaults', defaults: { agent: 'ops-chat', model: 'astra', mode: 'builder', builder: 'ops-builder', instructions: 'Run npm test first.' } },
  ],
});
assert.equal(patched.status, 200, JSON.stringify(patched.body));
const onDisk = await readFile(join(home!, 'projects', 'web-kino.md'), 'utf8');
assert.match(onDisk, /cardDefaults:\n\s+agent: ops-chat/);
assert.match(onDisk, /label: Source/);

const shown = await req('PATCH', '/projects/web-kino', { ops: [{ op: 'set_field', field: 'showInOverview', value: true }] });
assert.equal(shown.status, 200, JSON.stringify(shown.body));
assert.equal((shown.body.project as ProjectFrontmatter).showInOverview, true);
assert.match(await readFile(join(home!, 'projects', 'web-kino.md'), 'utf8'), /showInOverview: true/);
assert.equal((await req('PATCH', '/projects/web-kino', { ops: [{ op: 'set_field', field: 'showInOverview', value: 'maybe' }] })).status, 400);
assert.equal((await req('PATCH', '/projects/web-kino', { ops: [{ op: 'set_field', field: 'showInOverview', value: 1 }] })).status, 400);

const refused = await req('PATCH', '/projects/web-kino', { ops: [{ op: 'set_card_defaults', defaults: { builder: 'ops-chat' } }] });
assert.equal(refused.status, 400);
assert.match(String(refused.body.error), /not a builder agent/);
assert.doesNotMatch(await readFile(join(home!, 'projects', 'web-kino.md'), 'utf8'), /builder: ops-chat/, 'a refused change writes nothing');
assert.equal((await req('PATCH', '/projects/web-kino', { ops: [{ op: 'rename', slug: 'x' }] })).status, 400, 'unknown op');

// ── the agents' tool takes the same ops and the same checks ──────────
{
  const { projectUpdate } = await import('../tools/projects/tools.ts');
  const ctx = { config, agent: 'ops-chat', session: 's1' } as never;
  const out = (await projectUpdate.handler({ slug: 'web-kino', ops: [{ op: 'move_path', ref: '~/kino', index: 0 }, { op: 'set_card_defaults', defaults: { agent: 'ops-chat', mode: 'tmux', tool: 'codex' } }] }, ctx)) as { project: ProjectFrontmatter };
  assert.deepEqual(out.project.cardDefaults, { agent: 'ops-chat', mode: 'tmux', tool: 'codex' });
  const hidden = (await projectUpdate.handler({ slug: 'web-kino', ops: [{ op: 'set_field', field: 'showInOverview', value: false }] }, ctx)) as { project: ProjectFrontmatter };
  assert.equal(hidden.project.showInOverview, undefined);
  assert.doesNotMatch(await readFile(join(home!, 'projects', 'web-kino.md'), 'utf8'), /showInOverview/);
  const setField = ((projectUpdate.jsonSchema as { properties: { ops: { items: { oneOf: Array<{ properties: { op: { const: string }; field?: { enum: string[] } } }> } } } }).properties.ops.items.oneOf).find((v) => v.properties.op.const === 'set_field')!;
  assert.ok(setField.properties.field!.enum.includes('showInOverview'), 'the tool schema offers it');
  await assert.rejects(projectUpdate.handler({ slug: 'web-kino', ops: [{ op: 'set_card_defaults', defaults: { tool: 'notepad' } }] }, ctx), /not a coding agent/);
  // The hand-written JSON schema lists every op the Zod schema accepts.
  const variants = ((projectUpdate.jsonSchema as { properties: { ops: { items: { oneOf: Array<{ properties: { op: { const: string } } }> } } } }).properties.ops.items.oneOf).map((v) => v.properties.op.const).sort();
  assert.deepEqual(variants, ['add_path', 'archive', 'move_path', 'remove_path', 'set_card_defaults', 'set_card_prefix', 'set_entity', 'set_field', 'set_path_label', 'set_tags', 'unarchive']);
}

console.log('projects ops.test: ok');
process.exit(0);
