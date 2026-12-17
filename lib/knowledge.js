// The user's knowledge base: their project notes, documents, prepared answers.
//
// A small one goes into every prompt whole. The prompt then starts with the
// same text each time, so OpenAI and Gemini can cache it.
// A big one (up to millions of words) is cut into passages and indexed once
// (BM25). Each answer then sends only the passages that best match the
// question, within a size budget the user picks.

export const FULL_LIMIT = 4_000; // characters sent whole (about 1,000 tokens)
export const BUDGETS = { small: 3_000, medium: 6_000, large: 15_000 }; // characters of passages per answer
const CHUNK_SIZE = 1_000;
const K1 = 1.2;
const B = 0.75;
const MIN_SCORE_SHARE = 0.25; // a passage must score at least this share of the best one

// Scripts written without spaces between words.
const NO_SPACES = /[぀-ヿ㐀-鿿豈-﫿가-힯]/;
const STOPWORDS = new Set(
  'a about also an and any are as at be been but by can could describe did do does explain for from give had has have how i if in into is it its me my of on or our please so some tell that the their them then there these they this to us was we were what when where which who why will with would you your'.split(
    ' ',
  ),
);

export function tokenize(text) {
  const tokens = [];
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    if (NO_SPACES.test(word)) {
      // Japanese, Chinese, Korean: pairs of characters stand in for words.
      if (word.length === 1) tokens.push(word);
      for (let i = 0; i < word.length - 1; i += 1) tokens.push(word.slice(i, i + 2));
    } else if (word.length > 1 && !STOPWORDS.has(word)) {
      tokens.push(word);
    }
  }
  return tokens;
}

// Pieces of about the same size, so no short tail is left over.
function splitLong(text, size) {
  const pieces = [];
  const target = Math.ceil(text.length / Math.ceil(text.length / size));
  const lastBreak = (window) => Math.max(window.lastIndexOf('. '), window.lastIndexOf('。'), window.lastIndexOf('\n'));
  let rest = text;
  while (rest.length > size) {
    const near = lastBreak(rest.slice(0, target));
    const far = lastBreak(rest.slice(0, size));
    const end = near > target * 0.5 ? near : far > size * 0.5 ? far : -1;
    const cut = end >= 0 ? end + 1 : size;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

// A line that starts a new part of the text:
//   'question'  "Q12 …", or a question on its own line after a blank line
//   'title'     "## …", "8. CI/CD & DevOps"
function headingKind(line, afterBlank) {
  if (/^Q\s*\d+\b/i.test(line) || (afterBlank && line.length <= 200 && /[?？]$/.test(line))) return 'question';
  if (/^#{1,6}\s/.test(line)) return 'title';
  if (line.length <= 80 && /^\d{1,2}(?:\.\d+)*[.)]?\s+\p{Lu}/u.test(line) && !/[.。]$/.test(line)) return 'title';
  return '';
}

// Cuts the text at headings, so one passage never mixes two questions.
// A title stays with the question under it ("8 CI CD" + "Q53 …").
function splitSections(text) {
  const sections = [];
  let lines = [];
  let head = '';
  let open = false; // the part has text, or a question, so the next heading starts a new part
  let afterBlank = true;
  const flush = () => {
    const body = lines.join('\n').trim();
    if (body) sections.push({ head, text: body });
    lines = [];
    head = '';
    open = false;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const kind = line ? headingKind(line, afterBlank) : '';
    if (kind && open) flush();
    if (kind) head = line;
    if (line && kind !== 'title') open = true;
    lines.push(line);
    afterBlank = !line;
  }
  flush();
  return sections;
}

// Passages of about `size` characters, cut at headings and paragraphs:
// [{ text, section }]. A long section keeps its heading on every passage, so
// each one still says which question it answers.
function chunkSections(text, size) {
  const chunks = [];
  for (const [number, section] of splitSections(text).entries()) {
    const prefix = section.head ? `${section.head}\n` : '';
    let current = '';
    let first = true;
    const flush = () => {
      if (current) chunks.push({ text: first ? current : prefix + current, section: number });
      if (current) first = false;
      current = '';
    };
    const room = size - prefix.length;
    for (const paragraph of section.text.split(/\n\s*\n/)) {
      const part = paragraph.trim();
      if (!part) continue;
      if (part.length > room) {
        flush();
        for (const piece of splitLong(part, room)) {
          current = piece;
          flush();
        }
        continue;
      }
      if (current && current.length + part.length + 2 > room) flush();
      current = current ? `${current}\n\n${part}` : part;
    }
    flush();
  }
  return chunks;
}

export const chunkText = (text, size = CHUNK_SIZE) => chunkSections(text, size).map((chunk) => chunk.text);

// Drops repeated paragraphs (ignoring case and spacing). Short lines such as
// headings may repeat and are kept.
export function dedupeParagraphs(text) {
  const seen = new Set();
  const kept = [];
  let removed = 0;
  for (const paragraph of text.split(/\n\s*\n/)) {
    const part = paragraph.trim();
    if (!part) continue;
    const key = part.replace(/\s+/g, ' ').toLowerCase();
    if (key.length > 40 && seen.has(key)) {
      removed += 1;
      continue;
    }
    seen.add(key);
    kept.push(part);
  }
  return { text: kept.join('\n\n'), removed };
}

export const countWords = (text) => (text.match(/[\p{L}\p{N}]+/gu) || []).length;

// ---------- Search index ----------

// postings: term -> [passage, count, passage, count, …]
export function buildIndex(docs) {
  const chunks = [];
  const lengths = [];
  const postings = new Map();
  for (const [number, doc] of docs.entries()) {
    for (const { text, section } of chunkSections(doc.text, CHUNK_SIZE)) {
      const id = chunks.length;
      chunks.push({ name: doc.name, text, section: `${number}:${section}` });
      const counts = new Map();
      let length = 0;
      for (const token of tokenize(text)) {
        counts.set(token, (counts.get(token) || 0) + 1);
        length += 1;
      }
      lengths.push(length);
      for (const [term, count] of counts) {
        const list = postings.get(term);
        if (list) list.push(id, count);
        else postings.set(term, [id, count]);
      }
    }
  }
  const average = lengths.reduce((sum, n) => sum + n, 0) / (lengths.length || 1) || 1;
  return { chunks, lengths, postings, average };
}

// The best passages for `query` within `budget` characters, in document
// order. Words from `context` (the last caption lines) count less.
export function searchIndex(index, query, budget, context = '') {
  const weights = new Map();
  for (const token of tokenize(context)) weights.set(token, 0.3);
  for (const token of tokenize(query)) weights.set(token, 1);
  const scores = new Map();
  const total = index.chunks.length;
  for (const [term, weight] of weights) {
    const list = index.postings.get(term);
    if (!list) continue;
    const df = list.length / 2;
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    for (let i = 0; i < list.length; i += 2) {
      const id = list[i];
      const count = list[i + 1];
      const norm = count + K1 * (1 - B + (B * index.lengths[id]) / index.average);
      scores.set(id, (scores.get(id) || 0) + (weight * idf * count * (K1 + 1)) / norm);
    }
  }
  // Passages far below the best match (often only a caption word matched)
  // would only make the prompt longer and slower.
  const sorted = [...scores].sort((a, b) => b[1] - a[1]);
  const floor = (sorted[0]?.[1] || 0) * MIN_SCORE_SHARE;
  let ranked = sorted.filter(([, score]) => score >= floor).map(([id]) => id);
  // Nothing matches: the start of each document (usually a summary) is the best guess.
  if (!ranked.length) {
    const seen = new Set();
    ranked = index.chunks.map((chunk, id) => (seen.has(chunk.name) ? -1 : (seen.add(chunk.name), id))).filter((id) => id >= 0);
  }
  const picked = [];
  let used = 0;
  for (const id of ranked) {
    const size = index.chunks[id].text.length;
    if (used + size > budget) {
      if (used > budget * 0.8) break;
      continue;
    }
    picked.push(id);
    used += size;
  }
  return picked.sort((a, b) => a - b).map((id) => index.chunks[id]);
}

// The passages to show the user word for word ("From your notes"): the best
// ones that contain at least half of the question's words, and at least half
// of their weight. A rare word ("RAG") weighs more than a common one
// ("pipeline"), and a word the notes never use weighs the most.
export function findMatches(index, query, { limit = 2, maxChars = 1_600 } = {}) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return [];
  const hits = new Map();
  const weights = new Map();
  const scores = new Map();
  const total = index.chunks.length;
  let totalWeight = 0;
  for (const term of terms) {
    const list = index.postings.get(term) || [];
    const df = list.length / 2;
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    totalWeight += idf;
    for (let i = 0; i < list.length; i += 2) {
      const id = list[i];
      const count = list[i + 1];
      const norm = count + K1 * (1 - B + (B * index.lengths[id]) / index.average);
      hits.set(id, (hits.get(id) || 0) + 1);
      weights.set(id, (weights.get(id) || 0) + idf);
      scores.set(id, (scores.get(id) || 0) + (idf * count * (K1 + 1)) / norm);
    }
  }
  const need = Math.max(1, Math.ceil(terms.length * 0.5));
  // One match per question: its first passage, where the answer starts.
  const firstOf = new Map();
  index.chunks.forEach((chunk, id) => {
    if (!firstOf.has(chunk.section)) firstOf.set(chunk.section, id);
  });
  const shown = new Set();
  return [...scores]
    .filter(([id]) => hits.get(id) >= need && weights.get(id) >= totalWeight * 0.5)
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => firstOf.get(index.chunks[id].section) ?? id)
    .filter((id) => !shown.has(id) && shown.add(id))
    .slice(0, limit)
    .map((id) => {
      const { name, text } = index.chunks[id];
      return { name, text: text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text };
    });
}

// ---------- Prompt text ----------

const docTag = (name, text) => `<doc title="${name.replace(/"/g, "'")}">\n${text.trim()}\n</doc>`;

export const formatWhole = (docs) => docs.map((doc) => docTag(doc.name, doc.text)).join('\n\n');

// A small knowledge base as numbered sources: each document in the same
// question-sized pieces the search uses, so the AI can cite "[S3]".
export const wholeParts = (docs) => docs.flatMap((doc) => chunkText(doc.text).map((text) => ({ name: doc.name, text })));

export function formatPassages(passages) {
  const byDoc = new Map();
  for (const passage of passages) {
    if (!byDoc.has(passage.name)) byDoc.set(passage.name, []);
    byDoc.get(passage.name).push(passage.text);
  }
  return [...byDoc].map(([name, parts]) => docTag(name, parts.join('\n\n[…]\n\n'))).join('\n\n');
}

// ---------- Storage (chrome.storage.local) ----------
// The list of documents (small) is in "knowledge". Each document's text has
// its own key, so turning the knowledge base on or off does not rewrite
// megabytes of text.

const META_KEY = 'knowledge';
export const textKey = (id) => `kbdoc:${id}`;

export function normalizeKnowledge(raw) {
  const docs = Array.isArray(raw?.docs)
    ? raw.docs
        .filter((doc) => doc && typeof doc.id === 'string' && typeof doc.name === 'string')
        .map((doc) => ({
          id: doc.id,
          name: doc.name,
          chars: Number(doc.chars ?? doc.text?.length) || 0,
          words: Number(doc.words) || 0,
          addedAt: Number(doc.addedAt) || 0,
        }))
    : [];
  return {
    enabled: raw?.enabled !== false,
    budget: BUDGETS[raw?.budget] ? raw.budget : 'small',
    docs,
  };
}

export const totalChars = (docs) => docs.reduce((sum, doc) => sum + (doc.chars ?? doc.text?.length ?? 0), 0);

export async function loadKnowledge() {
  const { [META_KEY]: raw } = await chrome.storage.local.get(META_KEY);
  // Version 2.1 kept the text inside the list. Move it to its own keys once.
  const inline = raw?.docs?.filter((doc) => typeof doc?.text === 'string') || [];
  if (inline.length) {
    const texts = Object.fromEntries(inline.map((doc) => [textKey(doc.id), doc.text]));
    const meta = normalizeKnowledge({
      ...raw,
      docs: raw.docs.map((doc) => ({ ...doc, words: doc.words || countWords(doc.text || '') })),
    });
    await chrome.storage.local.set({ ...texts, [META_KEY]: meta });
    return meta;
  }
  return normalizeKnowledge(raw);
}

export async function saveKnowledge(meta) {
  const value = normalizeKnowledge(meta);
  await chrome.storage.local.set({ [META_KEY]: value });
  return value;
}

// Adds a document; one with the same name is replaced.
export async function addDocument(meta, { name, text }) {
  const replaced = meta.docs.filter((doc) => doc.name === name);
  const doc = { id: crypto.randomUUID(), name, chars: text.length, words: countWords(text), addedAt: Date.now() };
  await chrome.storage.local.set({ [textKey(doc.id)]: text });
  if (replaced.length) await chrome.storage.local.remove(replaced.map((old) => textKey(old.id)));
  return saveKnowledge({ ...meta, docs: [...meta.docs.filter((old) => old.name !== name), doc] });
}

export async function removeDocument(meta, id) {
  await chrome.storage.local.remove(textKey(id));
  return saveKnowledge({ ...meta, docs: meta.docs.filter((doc) => doc.id !== id) });
}

export async function loadTexts(docs) {
  const stored = await chrome.storage.local.get(docs.map((doc) => textKey(doc.id)));
  return docs.map((doc) => ({ name: doc.name, text: stored[textKey(doc.id)] || '' }));
}
