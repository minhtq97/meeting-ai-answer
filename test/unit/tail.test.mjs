import assert from 'node:assert/strict';
import { test } from 'node:test';

import '../../content/common.js';

const { tailAfter } = globalThis.__meetingAnswer;

test('a growing caption gives only the new words', () => {
  assert.equal(tailAfter('', 'Hello everyone'), 'Hello everyone');
  assert.equal(tailAfter('Hello everyone.', 'Hello everyone. What is your name?'), 'What is your name?');
  assert.equal(tailAfter('Hello everyone.', 'Hello everyone.'), '');
});

test('a caption that dropped its first words still lines up', () => {
  const consumed = 'Thanks for joining today. We will start with the roadmap and then the budget.';
  const full = 'We will start with the roadmap and then the budget. Any questions before we begin?';
  assert.equal(tailAfter(consumed, full), 'Any questions before we begin?');
});

test('case and punctuation fixes at the end do not repeat the old words', () => {
  const consumed = 'so can we meet on friday';
  const full = 'So can we meet on Friday? Or maybe Monday';
  assert.equal(tailAfter(consumed, full), 'Or maybe Monday');
});

test('works for Japanese, which has no spaces', () => {
  const consumed = '本日はお集まりいただきありがとうございます。';
  const full = 'いただきありがとうございます。何か質問はありますか';
  assert.equal(tailAfter(consumed, full), '何か質問はありますか');
});

test('a late fix of the last words is not a new line', () => {
  assert.equal(tailAfter('we can meet at five', 'we can meet at nine'), '');
  assert.equal(tailAfter('we can meet at five', 'we can meet at nine tomorrow morning'), 'tomorrow morning');
});

test('a replaced caption is returned whole', () => {
  assert.equal(tailAfter('Completely different words here', 'Brand new sentence'), 'Brand new sentence');
});

const { mergeCaption } = globalThis.__meetingAnswer;

test('mergeCaption takes the newest version of a growing or corrected line', () => {
  assert.equal(mergeCaption('', 'Hello'), 'Hello');
  assert.equal(mergeCaption('Hello every', 'Hello everyone, welcome'), 'Hello everyone, welcome');
  assert.equal(mergeCaption('so can we meet on friday', 'So can we meet on Friday?'), 'So can we meet on Friday?');
});

test('mergeCaption keeps words the caption dropped from its start', () => {
  const old = 'Thanks for joining. We will start with the roadmap and then';
  const next = 'start with the roadmap and then the budget. Any questions?';
  assert.equal(
    mergeCaption(old, next),
    'Thanks for joining. We will start with the roadmap and then the budget. Any questions?',
  );
});

test('mergeCaption works for Japanese without spaces', () => {
  assert.equal(
    mergeCaption('本日はお集まりいただきありがとうございます', 'いただきありがとうございます。質問はありますか'),
    '本日はお集まりいただきありがとうございます。質問はありますか',
  );
});
