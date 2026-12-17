import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  NO_QUESTION,
  buildPrompt,
  formatSegment,
  hasText,
  isNoQuestion,
  isTopicLine,
  looksLikeQuestion,
  mayBecomeNoQuestion,
} from '../../lib/prompt.js';

const meeting = { id: 'abc-defg-hij', title: 'Weekly sync' };
const line = (fields) => ({ id: 's1', order: 1, speaker: 'Alice', text: '', mine: false, final: true, time: '10:30', ...fields });

test('formatSegment names the speaker, and "Me" for my own lines', () => {
  assert.equal(formatSegment(line({ text: 'When can you start?' })), 'Alice: When can you start?');
  assert.equal(formatSegment(line({ text: 'Next Monday.', mine: true })), 'Me: Next Monday.');
  assert.equal(formatSegment(line({ text: 'Hi', speaker: '', time: null })), 'Someone: Hi');
  assert.equal(hasText(line({ text: '   ' })), false);
});

test('only auto mode asks for NO_QUESTION', () => {
  const target = line({ text: 'ok thanks' });
  const auto = buildPrompt({ mode: 'auto', meeting, segments: [target], targets: [target] });
  assert.match(auto.system, /NO_QUESTION/);
  assert.match(auto.system, /interview or meeting/);
  assert.match(auto.user, /Meeting: Weekly sync/);
  assert.match(auto.user, /New:\nAlice: ok thanks$/);
  assert.doesNotMatch(auto.user, /Earlier:/, 'the line being answered is not repeated as context');
  const manual = buildPrompt({ mode: 'segment', meeting, segments: [target], targets: [target] });
  assert.doesNotMatch(manual.system, /NO_QUESTION/);
  assert.match(manual.user, /Answer:\nAlice: ok thanks$/);
});

test('context keeps the newest lines and adds the user instructions', () => {
  const segments = Array.from({ length: 40 }, (_, i) => line({ id: `s${i}`, order: i, text: `line ${i}` }));
  const { system, user } = buildPrompt({
    mode: 'ask',
    meeting,
    segments,
    question: 'What did they decide?',
    contextSize: 5,
    instructions: 'Answer in Vietnamese.',
  });
  assert.match(system, /The user's instructions: Answer in Vietnamese\./);
  assert.match(user, /line 35/);
  assert.doesNotMatch(user, /line 34\b/);
  assert.match(user, /My question: What did they decide\?$/);
});

test('selection mode sends the selected text', () => {
  const { user } = buildPrompt({ mode: 'selection', selection: '  What is the budget? ' });
  assert.match(user, /Selected text: What is the budget\?$/);
});

test('looksLikeQuestion catches common questions in English, Vietnamese and Japanese', () => {
  for (const text of [
    'What is your notice period?',
    'can you walk us through the design',
    'So tell me about your last project',
    'Bạn có thể bắt đầu từ thứ Hai không',
    'Anh làm việc ở đâu',
    '経験は何年ですか',
  ]) {
    assert.equal(looksLikeQuestion(text), true, text);
  }
  for (const text of ['I think we are done.', 'Tôi không biết nữa rồi.', 'よろしくお願いします。']) {
    assert.equal(looksLikeQuestion(text), false, text);
  }
});

test('NO_QUESTION detection tolerates wrapping but not real answers', () => {
  assert.equal(isNoQuestion(NO_QUESTION), true);
  assert.equal(isNoQuestion('`NO_QUESTION`'), true);
  assert.equal(isNoQuestion('No question is too small.'), false);
  assert.equal(mayBecomeNoQuestion('NO_'), true);
  assert.equal(mayBecomeNoQuestion(' "NO_QUES'), true);
  assert.equal(mayBecomeNoQuestion('No,'), false);
  assert.equal(mayBecomeNoQuestion('Sure'), false);
});

test('detailed answers by default, short ones on request, always easy words', () => {
  const targets = [line({ text: 'Tell me about yourself' })];
  const detailed = buildPrompt({ mode: 'segment', targets }).system;
  assert.match(detailed, /first person/);
  assert.match(detailed, /One or two direct sentences/);
  assert.match(detailed, /5-8 "- " bullets/);
  assert.match(detailed, /- Example: …/);
  assert.match(detailed, /easy everyday words/);
  const short = buildPrompt({ mode: 'segment', targets, answerLength: 'short' }).system;
  assert.match(short, /One direct sentence, then 3-5 "- " bullets of up to 15 words/);
  assert.doesNotMatch(short, /5-8/);
});

test('answers follow the question language, or the language the user picked', () => {
  const targets = [line({ text: 'Tell me about yourself' })];
  assert.match(buildPrompt({ mode: 'segment', targets }).system, /Reply in the question's language/);
  const en = buildPrompt({ mode: 'segment', targets, answerLanguage: 'en' }).system;
  assert.match(en, /Always reply in English/);
  assert.doesNotMatch(en, /question's language/);
  const vi = buildPrompt({ mode: 'segment', targets, answerLanguage: 'vi' }).system;
  assert.match(vi, /Always reply in Vietnamese/);
  assert.match(vi, /Keep the markers "Q:", "\[S1\]", "Evidence:" and "\(Not in your notes\)" in English/);
});

test('a question split over several caption lines is read as one', () => {
  const targets = [line({ id: 's1', text: 'So tell me about' }), line({ id: 's2', text: 'your experience with Kubernetes.' })];
  const { system, user } = buildPrompt({ mode: 'auto', targets });
  assert.match(system, /split over several lines \(read them together\)/);
  assert.match(user, /New:\nAlice: So tell me about\nAlice: your experience with Kubernetes\.$/);
});

test('the knowledge base goes into the system prompt, is used first, and must be cited with evidence', () => {
  const knowledge = { text: '<source id="S1" doc="resume.md">\nI led the payments team at Acme.\n</source>', mode: 'full' };
  const { system, user } = buildPrompt({ mode: 'segment', targets: [line({ text: 'Tell me about yourself' })], knowledge });
  assert.match(system, /Always look in the sources first/);
  assert.match(system, /build the answer only from them/);
  assert.match(system, /never invent experience/);
  assert.match(system, /source id after each sentence or bullet/);
  assert.match(system, /"Evidence:"/);
  assert.match(system, /exact words copied from that source/);
  assert.match(system, /\(general\)/);
  assert.match(system, /\(Not in your notes\)/);
  assert.match(system, /<notes>\n<source id="S1" doc="resume\.md">\nI led the payments team at Acme\.\n<\/source>\n<\/notes>$/);
  assert.doesNotMatch(user, /<notes>/);
  const without = buildPrompt({ mode: 'segment', targets: [line({ text: 'Hi' })] });
  assert.doesNotMatch(without.system, /notes/);
});

test('passages of a big knowledge base go in the message, so the system prompt stays the same', () => {
  const knowledge = { text: '<document title="notes">\nKubernetes at Acme\n</document>', mode: 'relevant' };
  const first = buildPrompt({ mode: 'segment', targets: [line({ text: 'Kubernetes?' })], knowledge });
  const second = buildPrompt({ mode: 'segment', targets: [line({ text: 'Budget?' })], knowledge: { ...knowledge, text: 'other' } });
  assert.equal(first.system, second.system);
  assert.doesNotMatch(first.system, /<notes>\n/);
  assert.match(first.system, /best match the question/);
  assert.match(first.user, /^<notes>\n<document title="notes">\nKubernetes at Acme\n<\/document>\n<\/notes>\n/);
});

test('the meeting context turns technical words into technical questions', () => {
  const target = line({ text: 'what is ACID' });
  const { system } = buildPrompt({ mode: 'auto', targets: [target], context: 'Programming interview (software engineering)' });
  assert.match(system, /Context: Programming interview \(software engineering\)\./);
  assert.match(system, /"ACID"/);
  assert.match(system, /Never ask back/);
  assert.match(system, /start with "Q: /);
  assert.ok(system.indexOf('NO_QUESTION') < system.indexOf('Context:'), 'the answer rules come before the context');
  assert.doesNotMatch(buildPrompt({ mode: 'segment', targets: [target] }).system, /Context:/);
});

test('a short line naming a topic counts as a question', () => {
  for (const text of ['Keep Microsystems.', 'Dependency injection', 'C#', 'what is ACID']) assert.equal(looksLikeQuestion(text), true, text);
  for (const text of ['Thank you.', 'Oh.', 'Now.', 'Sounds good, thanks everyone.', 'I think we are done.', 'It works.']) {
    assert.equal(looksLikeQuestion(text), false, text);
  }
  assert.equal(isTopicLine('Kubernetes'), true);
  assert.equal(isTopicLine('okay thanks'), false);
});

test('the prompt stays small: short rules, 8 recent lines, no time stamps', () => {
  const segments = Array.from({ length: 30 }, (_, i) => line({ id: `s${i}`, order: i, text: `line number ${i} of the talk` }));
  const target = line({ id: 't', order: 31, text: 'What is a deadlock?' });
  const { system, user } = buildPrompt({ mode: 'auto', segments: [...segments, target], targets: [target], context: 'Programming interview' });
  assert.ok(system.length < 1800, `system prompt is ${system.length} characters`);
  assert.equal(user.split('\n').filter((l) => l.startsWith('Alice: line number')).length, 8);
  assert.doesNotMatch(user, /\[10:30\]/);
});
