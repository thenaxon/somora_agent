// What is typed moves with the chat from one window to the other, once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bringDraft, offerDraft, packDraft, readDraft, takeDraft } from './chat-handover';

test('a draft moves once, and only to its own chat', () => {
  const file = { hash: 'h', name: 'a.png', mime: 'image/png', size: 3 };
  let text = 'half a sent';
  const stop = offerDraft('ada', 'main', () => ({ text, attachments: [file], uploading: false }));
  text += 'ence';
  const draft = readDraft('ada', 'main')!;
  assert.equal(draft.text, 'half a sentence');
  bringDraft('ada', 'main', packDraft(draft));
  assert.equal(takeDraft('bob', 'main'), null);
  assert.deepEqual(takeDraft('ada', 'main'), { text: 'half a sentence', attachments: [file] });
  assert.equal(takeDraft('ada', 'main'), null);
  stop();
  assert.equal(readDraft('ada', 'main'), null);
});

test('nothing typed is no draft; a running upload is told', () => {
  let uploading = false;
  const stop = offerDraft('ada', 'x', () => ({ text: ' ', attachments: [], uploading }));
  assert.equal(readDraft('ada', 'x'), null);
  uploading = true;
  assert.equal(readDraft('ada', 'x')?.uploading, true);
  stop();
});

test('what is no draft is left out', () => {
  for (const bad of [undefined, null, 5, 'x', '{}', '{"text":1,"attachments":[]}', '{"text":"a"}', 'null']) bringDraft('ada', 'y', bad);
  assert.equal(takeDraft('ada', 'y'), null);
});
