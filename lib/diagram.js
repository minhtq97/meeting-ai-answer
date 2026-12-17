// The meeting diagram: how topics led to decisions, tasks and open questions.
//
// The AI does not write Mermaid or SVG, because small models often get the
// syntax wrong. It writes one link per line in a "### Diagram" section:
//   [topic] Release plan => [decision] Ship on Friday
// This file reads those lines and draws them: Mermaid for the .md file, and
// an SVG for the .html file, which then needs no library and no internet.

export const KINDS = {
  topic: 'Topic',
  decision: 'Decision',
  action: 'Action item',
  question: 'Open question',
};
const MAX_NODES = 18;
const MAX_LABEL = 70;

export const DIAGRAM_RULE = [
  '### Diagram (how topics led to results, one link per line, at most 14 lines, exactly in this form:)',
  '[topic] Release plan => [decision] Ship on Friday',
  'Kinds: topic, decision, action (start with the owner\'s name), question. Keep the kinds in English.',
  'Labels have at most 8 words. Use the same label for the same thing. Only use what was said.',
].join('\n');

const cleanLabel = (text) => {
  const label = text.replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1).trimEnd()}…` : label;
};

const HEADING = /^\s*#{2,4}\s*diagram\b.*$/i;
const LINK = /^\s*(?:[-*•]\s*)?\[(\w+)\]\s*(.+?)\s*(?:=>|->|-->|→)\s*\[(\w+)\]\s*(.+?)\s*$/;

// Returns { text, diagram }: the summary without its diagram section, and
// { nodes: [{ id, kind, label }], edges: [{ from, to }] } or null.
export function splitDiagram(summary) {
  const lines = String(summary || '').split('\n');
  const start = lines.findIndex((line) => HEADING.test(line));
  if (start < 0) return { text: String(summary || '').trim(), diagram: null };
  let end = start + 1;
  while (end < lines.length && !/^\s*#{1,4}\s/.test(lines[end])) end += 1;
  const text = [...lines.slice(0, start), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n').trim();

  const nodes = [];
  const byKey = new Map();
  const edges = [];
  const nodeFor = (rawKind, rawLabel) => {
    const kind = Object.hasOwn(KINDS, rawKind.toLowerCase()) ? rawKind.toLowerCase() : 'topic';
    const label = cleanLabel(rawLabel);
    const key = `${kind}:${label.toLowerCase()}`;
    if (!label) return null;
    if (!byKey.has(key)) {
      if (nodes.length >= MAX_NODES) return null;
      const node = { id: `n${nodes.length + 1}`, kind, label };
      byKey.set(key, node);
      nodes.push(node);
    }
    return byKey.get(key);
  };
  for (const line of lines.slice(start + 1, end)) {
    const match = LINK.exec(line);
    if (!match) continue;
    const from = nodeFor(match[1], match[2]);
    const to = nodeFor(match[3], match[4]);
    if (!from || !to || from === to) continue;
    if (!edges.some((edge) => edge.from === from.id && edge.to === to.id)) edges.push({ from: from.id, to: to.id });
  }
  return { text, diagram: edges.length ? { nodes, edges } : null };
}

// ---------- Mermaid ----------

// Entities keep quotes, brackets and # in a label from breaking the syntax.
const mermaidLabel = (text) => text.replace(/[#"<>&\\[\]{}()|;`]/g, (c) => `#${c.charCodeAt(0)};`);
const SHAPES = { topic: ['(["', '"])'], decision: ['["', '"]'], action: ['["', '"]'], question: ['{{"', '"}}'] };

export function toMermaid({ nodes, edges }) {
  return [
    'flowchart LR',
    ...nodes.map(({ id, kind, label }) => `  ${id}${SHAPES[kind][0]}${mermaidLabel(label)}${SHAPES[kind][1]}:::${kind}`),
    ...edges.map(({ from, to }) => `  ${from} --> ${to}`),
    '  classDef topic fill:#e7f1fb,stroke:#2481cc,color:#12324d',
    '  classDef decision fill:#e6f4ea,stroke:#1e8e3e,color:#0d3b1c',
    '  classDef action fill:#fef3e0,stroke:#c77700,color:#4a2c00',
    '  classDef question fill:#f3e8fd,stroke:#8430ce,color:#37125c',
  ].join('\n');
}

// ---------- SVG ----------

export const escapeHtml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const BOX_W = 210;
const GAP_X = 70;
const GAP_Y = 18;
const LINE_H = 18;
const HEAD_H = 18;
const PAD = 10;
const WRAP = 27; // characters in a line of a box

function wrap(text) {
  const out = [''];
  for (let word of text.split(' ')) {
    while (word.length > WRAP) {
      if (out.at(-1)) out.push('');
      out[out.length - 1] = word.slice(0, WRAP);
      out.push('');
      word = word.slice(WRAP);
    }
    const line = out.at(-1);
    if (line && line.length + word.length + 1 > WRAP) out.push(word);
    else out[out.length - 1] = line ? `${line} ${word}` : word;
  }
  return out.filter(Boolean);
}

// Each box goes one column right of the last thing that leads to it. Links
// that close a circle are ignored for the columns.
function columnsOf({ nodes, edges }) {
  const incoming = new Map(nodes.map((node) => [node.id, []]));
  for (const { from, to } of edges) incoming.get(to).push(from);
  const depth = new Map();
  const visit = (id, path) => {
    if (depth.has(id)) return depth.get(id);
    const before = incoming.get(id).filter((from) => !path.has(from));
    const value = before.length ? 1 + Math.max(...before.map((from) => visit(from, new Set([...path, from])))) : 0;
    depth.set(id, value);
    return value;
  };
  for (const { id } of nodes) visit(id, new Set([id]));
  const columns = [];
  for (const node of nodes) (columns[depth.get(node.id)] ||= []).push(node);
  return columns.filter(Boolean);
}

export function toSvg(diagram) {
  const columns = columnsOf(diagram);
  const boxes = new Map();
  const heightOf = (column) => column.reduce((sum, box) => sum + box.h + GAP_Y, -GAP_Y);
  const laid = columns.map((column, c) =>
    column.map((node) => {
      const lines = wrap(node.label);
      const box = { ...node, lines, x: 1 + c * (BOX_W + GAP_X), y: 0, h: PAD * 2 + HEAD_H + lines.length * LINE_H };
      boxes.set(node.id, box);
      return box;
    }),
  );
  const height = Math.max(...laid.map(heightOf));
  laid.forEach((column, c) => {
    // Boxes follow the order of what leads to them, so fewer lines cross.
    if (c > 0) {
      const pull = (box) => {
        const ys = diagram.edges.filter((e) => e.to === box.id).map((e) => boxes.get(e.from)).filter((b) => b.x < box.x).map((b) => b.y);
        return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0;
      };
      const order = new Map(column.map((box) => [box, pull(box)]));
      column.sort((a, b) => order.get(a) - order.get(b));
    }
    let y = 1 + (height - heightOf(column)) / 2;
    for (const box of column) {
      box.y = y;
      y += box.h + GAP_Y;
    }
  });
  const width = columns.length * BOX_W + (columns.length - 1) * GAP_X + 2;
  const links = diagram.edges.map(({ from, to }) => {
    const a = boxes.get(from);
    const b = boxes.get(to);
    const [x1, y1, x2, y2] = [a.x + BOX_W, a.y + a.h / 2, b.x, b.y + b.h / 2];
    const bend = Math.max(30, Math.abs(x2 - x1) / 2);
    return `<path class="link" d="M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2 - 2} ${y2}" marker-end="url(#arrow)"/>`;
  });
  const shapes = [...boxes.values()].map(
    (box) =>
      `<g class="node ${box.kind}"><rect x="${box.x}" y="${box.y}" width="${BOX_W}" height="${box.h}" rx="8"/>` +
      `<text class="kind" x="${box.x + 12}" y="${box.y + PAD + 10}">${KINDS[box.kind]}</text>` +
      box.lines
        .map((line, i) => `<text x="${box.x + 12}" y="${box.y + PAD + HEAD_H + 13 + i * LINE_H}">${escapeHtml(line)}</text>`)
        .join('') +
      '</g>',
  );
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height + 2}" width="${width}" height="${height + 2}" role="img" aria-label="Diagram: how the topics led to decisions, action items and open questions">`,
    '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path class="tip" d="M0 0L10 5L0 10z"/></marker></defs>',
    ...links,
    ...shapes,
    '</svg>',
  ].join('\n');
}
