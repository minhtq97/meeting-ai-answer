import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkEvidence,
  citedIds,
  numberSources,
  plainAnswer,
  quoteFound,
  splitCitations,
  splitEvidence,
  usedSources,
} from '../../lib/evidence.js';
import { wholeParts } from '../../lib/knowledge.js';

const { sources, text } = numberSources([
  { name: 'resume.md', text: 'Led the payments team of 6 engineers at Acme.\nCut checkout latency by 40% with Redis caching.' },
  { name: 'answers.md', text: 'Q3 Why do you want this job?\nI want to build tools that “real” people use every day.' },
  { name: 'empty.md', text: '   ' },
]);

const ANSWER = [
  'I led the payments team at Acme and made checkout much faster. [S1]',
  '- I led a team of 6 engineers. [S1]',
  '- I cut checkout latency by 40% with Redis. [S1]',
  '- I like building tools people use daily. [S2]',
  '- I also mentor juniors. (general)',
  '',
  'Evidence:',
  '[S1] "Led the payments team of 6 engineers at Acme"',
  '- [S1]: “cut checkout latency by 40% with Redis caching”',
  '[S2] "I led the infra migration"',
].join('\n');

test('numberSources numbers non-empty notes and tags them for the prompt', () => {
  assert.deepEqual(
    sources.map((s) => [s.id, s.name]),
    [
      ['S1', 'resume.md'],
      ['S2', 'answers.md'],
    ],
  );
  assert.match(text, /^<source id="S1" doc="resume\.md">\nLed the payments team/);
  assert.match(text, /<source id="S2" doc="answers\.md">/);
});

test('a small knowledge base is cut into the same pieces the search uses', () => {
  const parts = wholeParts([{ name: 'a.md', text: 'Q1 First?\nAnswer one.\n\nQ2 Second?\nAnswer two.' }]);
  assert.ok(parts.length >= 2, `${parts.length} parts`);
  assert.ok(parts.every((p) => p.name === 'a.md'));
});

test('citations are found and split for rendering', () => {
  assert.deepEqual(citedIds('a [S1] b [S2, s3] c [S1]'), ['S1', 'S2', 'S3']);
  assert.deepEqual(splitCitations('I led it [S2][S5].'), [{ text: 'I led it' }, { cite: 'S2' }, { cite: 'S5' }, { text: '.' }]);
  assert.deepEqual(splitCitations('No sources here.'), [{ text: 'No sources here.' }]);
});

test('splitEvidence takes the evidence block out of the answer', () => {
  const { body, quotes } = splitEvidence(ANSWER);
  assert.doesNotMatch(body, /Evidence/);
  assert.match(body, /\(general\)$/);
  assert.deepEqual(quotes, [
    { id: 'S1', quote: 'Led the payments team of 6 engineers at Acme' },
    { id: 'S1', quote: 'cut checkout latency by 40% with Redis caching' },
    { id: 'S2', quote: 'I led the infra migration' },
  ]);
  // Other spellings models use.
  assert.equal(splitEvidence('Answer.\n**Evidence:**\n[S1] "x y z w"').quotes.length, 1);
  assert.equal(splitEvidence('Answer.\nEvidence: [S1] "Led the payments team"').quotes[0].id, 'S1');
  assert.equal(splitEvidence('Belege:\n[S1] „Led the payments team“').quotes[0].quote, 'Led the payments team');
  // While streaming, before the block: nothing to split.
  assert.deepEqual(splitEvidence('I led it [S1].\nEvid').quotes, []);
});

test('quoteFound checks quotes word for word, ignoring case, spaces and quote marks', () => {
  const [resume, answers] = sources;
  assert.equal(quoteFound('led the payments team of  6 engineers', resume.text), true);
  assert.equal(quoteFound('build tools that "real" people use', answers.text), true);
  assert.equal(quoteFound('Led the payments team … at Acme', resume.text), true); // left-out words
  assert.equal(quoteFound('Led the payments team of 8 engineers', resume.text), false); // changed number
  assert.equal(quoteFound('at Acme … Led the payments', resume.text), false); // wrong order
  assert.equal(quoteFound('Acme', resume.text), false); // too short to prove anything
});

test('checkEvidence marks each quote found or not, and cited sources without a quote', () => {
  const { items } = checkEvidence(ANSWER, sources);
  assert.deepEqual(
    items.map((i) => [i.id, i.name, i.status]),
    [
      ['S1', 'resume.md', 'found'],
      ['S1', 'resume.md', 'found'],
      ['S2', 'answers.md', 'not-found'], // a made-up quote
    ],
  );
  const cited = checkEvidence('I led the payments team. [S1]', sources).items;
  assert.deepEqual(
    cited.map((i) => [i.id, i.status]),
    [['S1', 'cited']],
  );
  assert.equal(checkEvidence('Evidence:\n[S9] "nothing like this exists"', sources).items[0].status, 'not-found');
  assert.deepEqual(checkEvidence('A general answer.\n- (Not in your notes)', sources).items, []);
});

test('plainAnswer is what Copy gives: no ids, no evidence', () => {
  assert.equal(
    plainAnswer(ANSWER),
    [
      'I led the payments team at Acme and made checkout much faster.',
      '- I led a team of 6 engineers.',
      '- I cut checkout latency by 40% with Redis.',
      '- I like building tools people use daily.',
      '- I also mentor juniors. (general)',
    ].join('\n'),
  );
});

test('usedSources keeps only the notes the answer used', () => {
  assert.deepEqual(
    usedSources('I led it. [S2]', sources).map((s) => s.id),
    ['S2'],
  );
  assert.deepEqual(usedSources('A general answer.', sources), []);
});
