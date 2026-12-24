// memory_edit: replace one passage, append, or replace the whole body —
// exactly one per call. Run: npx tsx --test src/tools/memory/memory-edit.test.mts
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
});

test('append adds after a blank line; content replaces everything', () => {
  assert.equal(editedBody(NOTE, { append: '- 2026-12-24: keep the old server\n' }), NOTE.trimEnd() + '\n\n- 2026-12-24: keep the old server');
  assert.equal(editedBody('', { append: 'first' }), 'first');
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
