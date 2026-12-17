import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BUDGETS,
  buildIndex,
  chunkText,
  countWords,
  dedupeParagraphs,
  findMatches,
  formatPassages,
  formatWhole,
  normalizeKnowledge,
  searchIndex,
  tokenize,
} from '../../lib/knowledge.js';

test('tokenize drops stopwords and uses character pairs for Japanese', () => {
  assert.deepEqual(tokenize('What is your Kubernetes experience?'), ['kubernetes', 'experience']);
  assert.deepEqual(tokenize('経験'), ['経験']);
  assert.deepEqual(tokenize('開発経験'), ['開発', '発経', '経験']);
});

test('a small knowledge base is formatted whole, in order', () => {
  assert.equal(
    formatWhole([
      { name: 'resume.md', text: 'I am a backend developer.' },
      { name: 'answers.txt', text: 'Why us: I like your product.' },
    ]),
    '<doc title="resume.md">\nI am a backend developer.\n</doc>\n\n<doc title="answers.txt">\nWhy us: I like your product.\n</doc>',
  );
});

function bigText() {
  const filler = Array.from({ length: 300 }, (_, i) => `Paragraph ${i} about office life, lunch breaks and weekly meetings.`.padEnd(900, ' .'));
  return [...filler.slice(0, 150), 'At Acme I migrated our payments service to Kubernetes in 2024.', ...filler.slice(150)].join('\n\n');
}

test('the index finds the passage that matches the question, within the budget', () => {
  const index = buildIndex([{ name: 'notes.md', text: bigText() }]);
  const passages = searchIndex(index, 'Tell me about your Kubernetes migration', BUDGETS.small, 'we talked about lunch');
  // Only the real match: filler that shares a caption word scores far lower.
  assert.equal(passages.length, 1);
  assert.match(passages[0].text, /migrated our payments service to Kubernetes/);
  assert.ok(passages.reduce((sum, p) => sum + p.text.length, 0) <= BUDGETS.small);
});

test('question words count more than the recent caption lines', () => {
  const index = buildIndex([
    { name: 'a', text: 'Terraform modules for AWS networking.' },
    { name: 'b', text: 'We had lunch lunch lunch at the office.' },
  ]);
  const [top] = searchIndex(index, 'terraform', 2000, 'lunch lunch');
  assert.equal(top.name, 'a');
});

test('with no match, the start of each document is sent', () => {
  const index = buildIndex([
    { name: 'resume', text: 'Summary: backend developer.\n\nMore details.' },
    { name: 'notes', text: 'Notes start here.' },
  ]);
  assert.deepEqual(
    searchIndex(index, 'zzzz', 2000).map((p) => p.name),
    ['resume', 'notes'],
  );
});

test('formatPassages groups passages by document', () => {
  assert.equal(
    formatPassages([
      { name: 'a', text: 'one' },
      { name: 'a', text: 'two' },
      { name: 'b', text: 'three' },
    ]),
    '<doc title="a">\none\n\n[…]\n\ntwo\n</doc>\n\n<doc title="b">\nthree\n</doc>',
  );
});

test('dedupeParagraphs removes repeated paragraphs but keeps short repeated lines', () => {
  const long = 'This long paragraph is repeated in the file many times over.';
  const { text, removed } = dedupeParagraphs(`Heading\n\n${long}\n\nHeading\n\n${long.toUpperCase()}\n\nEnd`);
  assert.equal(removed, 1);
  assert.equal(text, `Heading\n\n${long}\n\nHeading\n\nEnd`);
});

test('chunks follow paragraphs and cut very long ones', () => {
  const chunks = chunkText(`short one\n\nshort two\n\n${'Long sentence here. '.repeat(200)}`, 1000);
  assert.equal(chunks[0], 'short one\n\nshort two');
  assert.ok(chunks.slice(1).every((chunk) => chunk.length <= 1000));
});

test('chunks are cut at questions, and a title stays with the question under it', () => {
  const text = 'Q48. Why AWS Lambda?\nServerless\nCold starts\n\nQ49. What is AppSync?\n8. CI/CD & DevOps\nQ53 Describe a CI CD pipeline\nAnswer. GitHub Actions.';
  assert.deepEqual(chunkText(text), [
    'Q48. Why AWS Lambda?\nServerless\nCold starts',
    'Q49. What is AppSync?',
    '8. CI/CD & DevOps\nQ53 Describe a CI CD pipeline\nAnswer. GitHub Actions.',
  ]);
});

test('a long answer keeps its question on every passage, in pieces of about the same size', () => {
  const chunks = chunkText(`Q7 How do you scale?\n${'We add more workers. '.repeat(60)}`, 1000);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every((chunk) => chunk.startsWith('Q7 How do you scale?') && chunk.length <= 1000));
  assert.ok(Math.abs(chunks[0].length - chunks[1].length) < 100);
});

test('findMatches shows the matching question, once, and not a passage with only common words', () => {
  const filler = Array.from({ length: 20 }, (_, i) => `Q${i + 100} Topic ${i}\nOur production pipeline runs tests.`);
  const answer = `Q5 How do you monitor production on AWS?\nAnswer. CloudWatch alarms. ${'X-Ray traces. '.repeat(80)}`;
  const index = buildIndex([{ name: 'bank', text: [...filler, answer].join('\n') }]);
  const matches = findMatches(index, 'How do you monitor production on AWS?');
  assert.equal(matches.length, 1);
  assert.match(matches[0].text, /^Q5 How do you monitor production on AWS\?\nAnswer\. CloudWatch/);
  assert.deepEqual(findMatches(index, 'How do you evaluate a RAG pipeline?'), []);
});

test('normalizeKnowledge keeps valid documents, defaults to on and the small budget', () => {
  assert.deepEqual(normalizeKnowledge(undefined), { enabled: true, budget: 'small', docs: [] });
  const value = normalizeKnowledge({
    enabled: false,
    budget: 'large',
    docs: [{ id: '1', name: 'a', text: 'hello there', addedAt: 5 }, { name: 5 }, null],
  });
  assert.equal(value.enabled, false);
  assert.equal(value.budget, 'large');
  assert.deepEqual(value.docs, [{ id: '1', name: 'a', chars: 11, words: 0, addedAt: 5 }]);
  assert.equal(countWords('Xin chào, 経験 3 years'), 5);
});
