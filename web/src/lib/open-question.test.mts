// Where the card of an open question stands in the conversation.
//
// Run: npx tsx --test web/src/lib/open-question.test.mts

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askingMessage } from './open-question.ts';

const rows = [{ id: 'a', asked: 'Which one?' }, { id: 'b' }, { id: 'c', asked: 'Which one?' }, { id: 'd', asked: 'Publish it?' }, { id: 'e' }];
const of = (question: string | null) => askingMessage(rows, question, (r) => r.asked);

test('the card takes the place of the call that asked', () => assert.equal(of('Publish it?'), 'd'));
test('asked twice: the latest call is the open one', () => assert.equal(of('Which one?'), 'c'));
test('no call in the history, or nothing open: no place', () => assert.deepEqual([of('May I run this?'), of(null)], [null, null]));
