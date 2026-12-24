// memory_edit: replace one passage, append, or replace the whole body —
// exactly one per call. Run: npx tsx --test src/tools/memory/memory-edit.test.mts
import '../../testing/isolated-home.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editedBody, memoryEdit } from './tools.ts';

const NOTE = '# Plan\n\n- Open: Engram RAM vs disk\n- Open: second box\n';

test('old_string/new_string replaces the one passage', () => {
  assert.equal(
    editedBody(NOTE, { old_string: '- Open: Engram RAM vs disk', new_string: '- Decided: disk' }),
    '# Plan\n\n- Decided: disk\n- Open: second box\n',
  );
  assert.equal(editedBody(NOTE, { old_string: '\n- Open: second box', new_string: '' }), '# Plan\n\n- Open: Engram RAM vs disk\n');
});

test('old_string that is missing or not unique says what to do', () => {
  assert.throws(() => editedBody(NOTE, { old_string: 'nope', new_string: 'x' }), /not found.*memory_get/);
  assert.throws(() => editedBody(NOTE, { old_string: '- Open:', new_string: 'x' }), /occurs 2 times.*unique/);
  assert.throws(() => editedBody('aaa', { old_string: 'aa', new_string: 'x' }), /occurs 2 times/, 'overlapping matches are counted');
  assert.throws(() => editedBody('abc', { old_string: '', new_string: 'x' }), /must not be empty/);
});

test('append adds after a blank line; content replaces everything', () => {
  assert.equal(editedBody(NOTE, { append: '- 2026-12-24: keep the old server\n' }), NOTE.trimEnd() + '\n- 2026-12-24: keep the old server', 'a list item continues the list');
  assert.equal(editedBody(NOTE, { append: 'A closing remark.' }), NOTE.trimEnd() + '\n\nA closing remark.', 'prose after a list: new paragraph');
  assert.equal(editedBody('Some text.', { append: '- item' }), 'Some text.\n\n- item', 'a list after prose: new paragraph');
  assert.equal(editedBody('', { append: 'first' }), 'first');
  assert.equal(editedBody('a', { append: '\n\n    code()\n    more()\n' }), 'a\n\n    code()\n    more()', 'indented code keeps its indent');
  assert.equal(editedBody(NOTE, { content: 'new' }), 'new');
});

test('the input takes exactly one way', () => {
  const ok = (v: object) => memoryEdit.inputSchema.safeParse({ slug: 'plan', ...v }).success;
  assert.ok(ok({ append: 'x' }));
  assert.ok(ok({ content: 'x', frontmatter: { tags: ['a'] } }));
  assert.ok(ok({ old_string: 'a', new_string: '' }));
  assert.ok(!ok({}), 'nothing to do');
  assert.ok(!ok({ content: 'x', append: 'y' }), 'two ways at once');
  assert.ok(!ok({ old_string: 'a' }), 'old_string without new_string');
  assert.ok(!ok({ old_string: '', new_string: 'x' }), 'empty old_string');
});

test('the JSON schema offers the same fields as the input', () => {
  const props = Object.keys((memoryEdit.jsonSchema as { properties: object }).properties).sort();
  assert.deepEqual(props, ['append', 'content', 'frontmatter', 'new_string', 'old_string', 'slug']);
  assert.deepEqual((memoryEdit.jsonSchema as { required: string[] }).required, ['slug']);
});

test('on disk: a body that starts with a --- rule survives, and parallel edits keep both changes', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { MemoryManager } = await import('../../memory/manager.ts');
  const dir = mkdtempSync(join(tmpdir(), 'somora-memory-edit-'));
  // An unknown provider: FTS only, no model download.
  const config = { embedding: { provider: 'test-none', model: 'x' }, chunking: { targetTokens: 400, overlapTokens: 80 } };
  const mgr = new MemoryManager({ agent: '_edit_test', config: config as never, openOnly: true, dbPath: join(dir, 'm.db'), memoryRoot: join(dir, 'memory') });
  try {
    await mgr.init();
    const ctx = { agent: '_edit_test', getMemoryManager: async () => mgr } as never;
    await mgr.writeNote('rule', '---\n\nText after a rule.\n', { description: 'r' });
    const raw = (await mgr.getNote('rule'))!.markdown;
    const matter = (await import('gray-matter')).default;
    assert.equal(matter(raw).content, '---\n\nText after a rule.\n');
    assert.equal(matter(raw).data.description, 'r');

    await mgr.writeNote('log', '# Log\n');
    await Promise.all([1, 2, 3, 4, 5].map((i) => memoryEdit.handler({ slug: 'log', append: `- entry ${i}` }, ctx)));
    const body = matter((await mgr.getNote('log'))!.markdown).content;
    for (const i of [1, 2, 3, 4, 5]) assert.ok(body.includes(`- entry ${i}`), `entry ${i} kept:\n${body}`);
  } finally {
    await mgr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
