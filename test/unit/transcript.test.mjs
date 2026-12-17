import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRequest } from '../../lib/providers.js';
import {
  CHUNK_CHARS,
  SINGLE_PASS_CHARS,
  chunkLines,
  clockOf,
  compactTranscript,
  emptyRecord,
  escapeMd,
  fileName,
  mergeSegments,
  planSummary,
  summarize,
  toMarkdown,
  turnsOf,
} from '../../lib/transcript.js';

const T0 = new Date(2026, 9, 20, 10, 2).getTime();
const seg = (id, speaker, text, minute = 0, extra = {}) => ({
  id,
  speaker,
  text,
  mine: false,
  final: true,
  startedAt: T0 + minute * 60_000,
  ...extra,
});

test('lines are added once and updated while they are spoken', () => {
  const record = emptyRecord({ key: 'k', client: 'Microsoft Teams', title: 'Weekly sync', now: T0 });
  assert.equal(mergeSegments(record, [seg('s1', 'Alice', 'Hello every'), seg('s2', 'Bob', '  ')], T0), true);
  assert.equal(record.lines.length, 1);
  assert.equal(mergeSegments(record, [seg('s1', 'Alice', 'Hello everyone.')], T0), true);
  assert.equal(record.lines.length, 1);
  assert.equal(record.lines[0].text, 'Hello everyone.');
  assert.equal(mergeSegments(record, [seg('s1', 'Alice', 'Hello everyone.')], T0), false);
});

test('the reader numbering again after a reload does not overwrite old lines', () => {
  const record = emptyRecord({ key: 'k', now: T0 });
  mergeSegments(record, [seg('s1', 'Alice', 'Before reload')]);
  mergeSegments(record, [seg('s1', 'Alice', 'After reload', 5)]);
  assert.deepEqual(
    record.lines.map((line) => line.text),
    ['Before reload', 'After reload'],
  );
});

test('a record keeps every line, not only the newest 150', () => {
  const record = emptyRecord({ key: 'k', now: T0 });
  for (let i = 0; i < 400; i += 1) {
    // Each snapshot holds only a window of recent lines, like the reader sends.
    const window = [];
    for (let j = Math.max(0, i - 149); j <= i; j += 1) window.push(seg(`s${j}`, 'A', `line ${j}`));
    mergeSegments(record, window);
  }
  assert.equal(record.lines.length, 400);
});

test('lines in a row from one person become one turn', () => {
  const record = emptyRecord({ key: 'k', now: T0 });
  mergeSegments(record, [
    seg('s1', 'Alice', 'So tell me about'),
    seg('s2', 'Alice', 'your last project?', 0.1),
    seg('s3', '', 'Sure.', 1, { mine: true }),
    seg('s4', 'Alice', 'Great.', 2),
  ]);
  assert.deepEqual(
    turnsOf(record.lines).map((turn) => [turn.speaker, turn.texts.length]),
    [
      ['Alice', 2],
      ['Me', 1],
      ['Alice', 1],
    ],
  );
  assert.deepEqual(compactTranscript(record.lines), [
    '[10:02] Alice: So tell me about your last project?',
    '[10:03] Me: Sure.',
    '[10:04] Alice: Great.',
  ]);
});

test('the Markdown file has a header, everyone who spoke, and the transcript', () => {
  const record = emptyRecord({ key: 'k', client: 'Microsoft Teams', title: 'Weekly sync', now: T0 });
  mergeSegments(record, [seg('s1', 'Alice', 'Hi *all*'), seg('s2', 'Bob', '# not a heading', 45)]);
  const md = toMarkdown(record);
  assert.match(md, /^# Weekly sync\n/);
  assert.match(md, /- \*\*Platform:\*\* Microsoft Teams/);
  assert.match(md, /- \*\*Date:\*\* 2026-10-20/);
  assert.match(md, /- \*\*Time:\*\* 10:02 – 10:47 \(45 min\)/);
  assert.match(md, /- \*\*Participants:\*\* Alice, Bob/);
  assert.match(md, /## Transcript\n\n\*\*Alice\*\* · 10:02 {2}\nHi \\\*all\\\*\n/);
  assert.match(md, /\\# not a heading/);
  assert.doesNotMatch(md, /## Summary/);

  record.summary = { text: '### Overview\nIt went well.', model: 'gpt-5.4-nano', usage: { input: 1200, output: 80, cached: 0 } };
  const withSummary = toMarkdown(record);
  assert.ok(withSummary.indexOf('## Summary') < withSummary.indexOf('## Transcript'));
  assert.match(withSummary, /_Summary by gpt-5.4-nano · 1,200 in \/ 80 out tokens._/);
});

test('file names are safe and sort by date', () => {
  const record = emptyRecord({ key: 'k', title: 'Q4: plan / review?', now: T0 });
  assert.equal(fileName(record), '2026-10-20 1002 Q4 plan review.md');
  assert.equal(escapeMd('a_b [c] <d>'), 'a\\_b \\[c\\] \\<d\\>');
  assert.equal(clockOf(T0), '10:02');
});

test('a long transcript is cut into parts that keep whole lines', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(30));
  const chunks = chunkLines(lines, 100);
  assert.ok(chunks.every((chunk) => chunk.length <= 100));
  assert.equal(chunks.join('\n'), lines.join('\n'));
});

test('a short meeting is summarized in one request with a raised output limit', async () => {
  const record = emptyRecord({ key: 'k', client: 'Microsoft Teams', title: 'Sync', now: T0 });
  mergeSegments(record, [seg('s1', 'Alice', 'We ship on Friday.'), seg('s2', 'Bob', 'I will write the release notes.', 1)]);
  assert.equal(planSummary(record).requests, 1);
  const calls = [];
  const stream = async (args) => {
    calls.push(args);
    return { text: ' ### Overview\nShip Friday. ', usage: { input: 100, output: 20, cached: 0 } };
  };
  const progress = [];
  const result = await summarize({
    record,
    provider: 'openai',
    apiKey: 'sk-test',
    model: 'gpt-5.4-nano',
    stream,
    onProgress: (done, total) => progress.push(`${done}/${total}`),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxOutput, 3000);
  assert.match(calls[0].user, /Participants: Alice, Bob/);
  assert.match(calls[0].user, /\[10:02\] Alice: We ship on Friday\./);
  assert.equal(result.text, '### Overview\nShip Friday.');
  assert.deepEqual(result.usage, { input: 100, output: 20, cached: 0 });
  assert.deepEqual(progress, ['0/1', '1/1']);
});

test('a long meeting is summarized in parts, then once more from the notes', async () => {
  const record = emptyRecord({ key: 'k', now: T0 });
  const words = 'word '.repeat(2_000);
  const count = Math.ceil((SINGLE_PASS_CHARS * 1.5) / words.length);
  mergeSegments(
    record,
    Array.from({ length: count }, (_, i) => seg(`s${i}`, i % 2 ? 'Alice' : 'Bob', words, i)),
  );
  const plan = planSummary(record);
  assert.ok(plan.chunks.length >= 2);
  assert.ok(plan.chunks.every((chunk) => chunk.length <= CHUNK_CHARS));
  const calls = [];
  const stream = async (args) => {
    calls.push(args);
    return { text: `notes ${calls.length}`, usage: { input: 10, output: 1, cached: 2 } };
  };
  const result = await summarize({ record, provider: 'gemini', apiKey: 'k', model: 'm', stream });
  assert.equal(calls.length, plan.requests);
  assert.equal(calls.length, plan.chunks.length + 1);
  assert.match(calls.at(-1).user, /Part 1:\nnotes 1/);
  assert.equal(result.usage.input, 10 * calls.length);
});

test('nothing to summarize is an error, not a paid request', async () => {
  await assert.rejects(
    summarize({ record: emptyRecord({ key: 'k' }), provider: 'openai', apiKey: 'k', model: 'm', stream: () => assert.fail() }),
    /nothing to summarize/,
  );
});

test('maxOutput raises the output limit for both providers', () => {
  const openai = JSON.parse(buildRequest('openai', { apiKey: 'k', model: 'gpt-5.4-nano', system: 's', user: 'u', maxOutput: 3000 }).init.body);
  assert.equal(openai.max_completion_tokens, 3000);
  const plain = JSON.parse(buildRequest('openai', { apiKey: 'k', model: 'gpt-5.4-nano', system: 's', user: 'u' }).init.body);
  assert.equal(plain.max_completion_tokens, 1500);
  const gemini = JSON.parse(buildRequest('gemini', { apiKey: 'k', model: 'gemini-3.5-flash-lite', system: 's', user: 'u', maxOutput: 3000 }).init.body);
  assert.equal(gemini.generationConfig.maxOutputTokens, 5500);
});
