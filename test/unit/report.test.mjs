import assert from 'node:assert/strict';
import { test } from 'node:test';

import { splitDiagram, toMermaid, toSvg } from '../../lib/diagram.js';
import { summaryToHtml, toHtml } from '../../lib/report.js';
import { emptyRecord, fileName, summarize, toMarkdown } from '../../lib/transcript.js';

const SUMMARY = `### Overview
The team planned the release.
### Diagram
[topic] Release plan => [decision] Ship on Friday
- [decision] Ship on Friday => [action] Carol: test "login" [beta]
[topic] release plan -> [question] Who tells support?
this line is not a link
[topic] Release plan => [topic] Release plan
### Action items
- [ ] Carol: test the login`;

const START = Date.UTC(2026, 9, 20, 3);
const record = () => ({
  ...emptyRecord({ key: 'k', client: 'Microsoft Teams', title: 'Sync <b>', now: START }),
  lines: [{ uid: '1', speaker: 'Alice', mine: false, text: 'Ship <em>fast</em> & go', at: START }],
});

test('splitDiagram reads the links and takes the section out of the summary', () => {
  const { text, diagram } = splitDiagram(SUMMARY);
  assert.equal(text, '### Overview\nThe team planned the release.\n### Action items\n- [ ] Carol: test the login');
  assert.deepEqual(
    diagram.nodes.map((n) => [n.kind, n.label]),
    [
      ['topic', 'Release plan'],
      ['decision', 'Ship on Friday'],
      ['action', 'Carol: test "login" [beta]'],
      ['question', 'Who tells support?'],
    ],
  );
  assert.deepEqual(diagram.edges, [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
    { from: 'n1', to: 'n4' },
  ]);
});

test('a summary with no usable diagram still works', () => {
  assert.deepEqual(splitDiagram('### Overview\nFine.'), { text: '### Overview\nFine.', diagram: null });
  assert.deepEqual(splitDiagram('### Overview\nFine.\n### Diagram\nnothing here'), { text: '### Overview\nFine.', diagram: null });
});

test('Mermaid labels cannot break the syntax', () => {
  const code = toMermaid(splitDiagram(SUMMARY).diagram);
  assert.match(code, /^flowchart LR\n {2}n1\(\["Release plan"\]\):::topic\n/);
  assert.match(code, /n3\["Carol: test #34;login#34; #91;beta#93;"\]:::action/);
  assert.match(code, /\n {2}n1 --> n2\n/);
});

test('the SVG escapes labels and survives a circle of links', () => {
  const { diagram } = splitDiagram('### Diagram\n[topic] A <em> => [topic] B\n[topic] B => [topic] A <em>');
  const svg = toSvg(diagram);
  assert.match(svg, /A &lt;em&gt;/);
  assert.doesNotMatch(svg, /<em>|NaN|undefined|Infinity/);
});

test('summaryToHtml handles headings, lists and tasks, and escapes the rest', () => {
  assert.equal(
    summaryToHtml('### Plan\nUse **Redis** <now>\n- one\n- [ ] two\n- [x] three'),
    '<h3>Plan</h3>\n<p>Use <strong>Redis</strong> &lt;now&gt;</p>\n<ul>\n<li>one</li>\n<li class="task">☐ two</li>\n<li class="task">☑ three</li>\n</ul>',
  );
});

test('both files hold the summary, the diagram and the transcript', () => {
  const r = record();
  r.summary = { ...splitDiagram(SUMMARY), model: 'gpt-5.4-nano', usage: null };
  assert.match(toMarkdown(r), /### Diagram\n\n```mermaid\nflowchart LR\n[\s\S]+?\n```\n/);
  const html = toHtml(r);
  assert.match(html, /<title>Sync &lt;b&gt;<\/title>/);
  assert.match(html, /<h2>Summary<\/h2>[\s\S]+<svg [\s\S]+<h2>Transcript<\/h2>/);
  assert.match(html, /Ship &lt;em&gt;fast&lt;\/em&gt; &amp; go/);
  assert.doesNotMatch(html, /<script|src=|href=/, 'no scripts, nothing loaded');
  assert.match(fileName(r, 'html'), /\.html$/);
  assert.doesNotMatch(toHtml(record()), /<h2>(Summary|Diagram)/);
});

test('the summary in the .md file cannot load pictures, hide links or add HTML', () => {
  const r = record();
  const text = '### Plan\n- [ ] **Bob**: ship\n![x](https://evil.example/?q=secret)\n[site](https://evil.example)\n[a]: https://evil.example\n<img src=x>';
  r.summary = { text, model: 'm', usage: null };
  const md = toMarkdown(r);
  assert.match(md, /### Plan\n- \[ \] \*\*Bob\*\*: ship\n/);
  assert.ok(md.includes('!\\[x\\](https'));
  assert.ok(md.includes('[site\\](https'));
  assert.ok(md.includes('[a\\]: https'));
  assert.ok(md.includes('\\<img'));
});

test('summarize asks for a diagram and returns it apart from the text', async () => {
  let system;
  const stream = async (args) => {
    system = args.system;
    return { text: SUMMARY, usage: null };
  };
  const result = await summarize({ record: record(), provider: 'openai', apiKey: 'k', model: 'm', stream });
  assert.match(system, /### Diagram/);
  assert.equal(result.diagram.edges.length, 3);
  assert.doesNotMatch(result.text, /Diagram/);
});
