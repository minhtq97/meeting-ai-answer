// Evidence for answers that come from the user's knowledge base.
//
// The notes go to the AI as numbered sources:
//   <source id="S2" doc="resume.md">…</source>
// The AI puts the id after each point it took from a source ("… [S2]") and
// ends with the words it relied on, copied from the source:
//   Evidence:
//   [S2] "Led the payments team of 6 engineers at Acme"
// The panel then checks each quote against the real source text on this
// computer, so a quote the AI made up is shown as "not found".

const MAX_QUOTE_CHARS = 300;

const escapeAttr = (text) => String(text).replace(/"/g, "'").replace(/[<>]/g, '');

// parts: [{ name, text }] in order. Returns the sources and the text for the prompt.
export function numberSources(parts) {
  const sources = parts
    .filter((part) => part?.text?.trim())
    .map((part, i) => ({ id: `S${i + 1}`, name: part.name || 'notes', text: part.text.trim() }));
  const text = sources.map((s) => `<source id="${s.id}" doc="${escapeAttr(s.name)}">\n${s.text}\n</source>`).join('\n\n');
  return { sources, text };
}

// "[S2]", "[S2, S5]", "[S2][S5]" -> ['S2', 'S5']
const CITE = /\[\s*(S\d+(?:\s*[,;]\s*S\d+)*)\s*\]/gi;
export function citedIds(text) {
  const ids = new Set();
  for (const match of String(text || '').matchAll(CITE)) {
    for (const id of match[1].split(/[,;]/)) ids.add(id.trim().toUpperCase());
  }
  return [...ids];
}

// Splits a line into text and citation pieces, for rendering:
//   'I led it [S2].' -> [{ text: 'I led it' }, { cite: 'S2' }, { text: '.' }]
export function splitCitations(line) {
  const pieces = [];
  let at = 0;
  for (const match of String(line).matchAll(CITE)) {
    const before = line.slice(at, match.index).replace(/\s+$/, '');
    if (before) pieces.push({ text: before });
    for (const id of match[1].split(/[,;]/)) pieces.push({ cite: id.trim().toUpperCase() });
    at = match.index + match[0].length;
  }
  const rest = line.slice(at);
  if (rest) pieces.push({ text: rest });
  return pieces;
}

const EVIDENCE_HEAD = /^\s*[*_#]*\s*(evidence|belege?|nachweise?|bằng chứng|根拠)\s*[*_]*\s*:?\s*[*_]*\s*$/i;
const EVIDENCE_INLINE = /^\s*[*_#]*\s*(evidence|belege?|nachweise?|bằng chứng|根拠)\s*[*_]*\s*:\s*(.+)$/i;
// [S2] "quote"  /  - [S2]: “quote”  /  S2 — 'quote'
const QUOTE_LINE = /^\s*(?:[-•*]\s*)?\[?\s*(S\d+)\s*\]?\s*[:\-–—]?\s*["“„«'‘](.+?)["”“»'’]?\s*$/i;

// Splits the answer into the part to read aloud and the evidence lines.
// Returns { body, quotes: [{ id, quote }] }. While the answer is still
// streaming, a half-written "Evid…" line simply stays in the body.
export function splitEvidence(answer) {
  const lines = String(answer || '').split('\n');
  let start = -1;
  let first = '';
  for (let i = 0; i < lines.length; i += 1) {
    if (EVIDENCE_HEAD.test(lines[i])) {
      start = i;
      break;
    }
    const inline = EVIDENCE_INLINE.exec(lines[i]);
    if (inline && /\bS\d+/i.test(inline[2])) {
      start = i;
      first = inline[2];
      break;
    }
  }
  if (start < 0) return { body: String(answer || ''), quotes: [] };
  const quotes = [];
  for (const raw of [first, ...lines.slice(start + 1)]) {
    const match = QUOTE_LINE.exec(raw);
    if (!match) continue;
    quotes.push({ id: match[1].toUpperCase(), quote: match[2].trim().slice(0, MAX_QUOTE_CHARS) });
  }
  return { body: lines.slice(0, start).join('\n').replace(/\s+$/, ''), quotes };
}

// Case, spaces, quote marks and dashes do not count; "…" or "..." in a quote
// may stand for left-out words.
const normalize = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[“”„«»"]/g, '"')
    .replace(/[‘’`']/g, "'")
    .replace(/[–—‑]/g, '-')
    .replace(/\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export function quoteFound(quote, sourceText) {
  const source = normalize(sourceText);
  const pieces = normalize(quote)
    .replace(/^[\s.,;:"'-]+|[\s.,;:"'-]+$/g, '')
    .split(/\s*(?:\.\.\.|…)\s*/)
    .map((piece) => piece.replace(/^[\s.,;:"'-]+|[\s.,;:"'-]+$/g, ''))
    .filter(Boolean);
  if (!pieces.length || pieces.join(' ').length < 8) return false;
  let at = 0;
  for (const piece of pieces) {
    const found = source.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return true;
}

// Everything the card shows as evidence. `status`:
//   found      the quote is in the source, word for word
//   not-found  the AI quoted words the source does not have
//   cited      the answer cites the source but gave no quote for it
export function checkEvidence(answer, sources = []) {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const { body, quotes } = splitEvidence(answer);
  const items = [];
  const quoted = new Set();
  for (const { id, quote } of quotes) {
    const source = byId.get(id);
    if (!source) {
      items.push({ id, name: '', quote, status: 'not-found' });
      continue;
    }
    quoted.add(id);
    items.push({ id, name: source.name, quote, status: quoteFound(quote, source.text) ? 'found' : 'not-found' });
  }
  for (const id of citedIds(body)) {
    const source = byId.get(id);
    if (source && !quoted.has(id)) {
      items.push({ id, name: source.name, quote: source.text.slice(0, 220), status: 'cited' });
      quoted.add(id);
    }
  }
  return { body, items };
}

// For Copy: the answer to say, without source ids or the evidence block.
export function plainAnswer(answer) {
  return splitEvidence(answer)
    .body.replace(/\s*\[\s*S\d+(?:\s*[,;]\s*S\d+)*\s*\]/gi, '')
    .replace(/[ \t]+$/gm, '');
}

// Only the sources the answer used are kept with a saved card.
export function usedSources(answer, sources = []) {
  const { body, quotes } = splitEvidence(answer);
  const ids = new Set([...citedIds(body), ...quotes.map((q) => q.id)]);
  return sources.filter((s) => ids.has(s.id));
}
