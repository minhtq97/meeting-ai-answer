// The full record of a meeting: every caption line from everyone, kept for
// the whole call (the reader only keeps the newest lines). It is saved as a
// Markdown file, and can be summarized with the user's own API key.
//
// A record:
//   { key, client, title, startedAt, updatedAt, lines: [line], summary }
//   line: { uid, speaker, mine, text, at }
//
// Summaries are made to cost little: the transcript is sent in a compact form
// (one line per speaker turn, a time only at the start of a turn), with a
// small model, in one request when it fits, else in parts whose notes are
// joined in a last request.

import { DIAGRAM_RULE, splitDiagram, toMermaid } from './diagram.js';
import { streamAnswer } from './providers.js';

export const MAX_RECORDS = 50;
// About 30k tokens: most meetings up to ~2 hours fit in one request.
export const SINGLE_PASS_CHARS = 120_000;
// About 12k tokens per part for longer meetings.
export const CHUNK_CHARS = 48_000;
const SUMMARY_MAX_OUTPUT = 3_000;
const NOTES_MAX_OUTPUT = 900;

export const emptyRecord = ({ key, client = '', title = '', now = Date.now() }) => ({
  key,
  client,
  title,
  startedAt: now,
  updatedAt: now,
  lines: [],
  summary: null,
});

// The reader numbers lines s1, s2… again after a page reload, so the time a
// line started is part of its id.
export const lineUid = (segment) => `${segment.startedAt || 0}:${segment.id}`;

export const nameOf = (line) => line.speaker || (line.mine ? 'Me' : 'Someone');

// Adds new lines and updates lines that are still being spoken or were fixed.
// Returns true when the record changed.
export function mergeSegments(record, segments, now = Date.now()) {
  const index = new Map(record.lines.map((line, i) => [line.uid, i]));
  let changed = false;
  for (const segment of segments) {
    const text = segment.text?.trim();
    if (!text) continue;
    const uid = lineUid(segment);
    const line = { uid, speaker: segment.speaker || '', mine: Boolean(segment.mine), text, at: segment.startedAt || now };
    const at = index.get(uid);
    if (at === undefined) {
      index.set(uid, record.lines.length);
      record.lines.push(line);
      changed = true;
    } else {
      const old = record.lines[at];
      if (old.text !== line.text || old.speaker !== line.speaker || old.mine !== line.mine) {
        record.lines[at] = line;
        changed = true;
      }
    }
  }
  if (changed) record.updatedAt = now;
  return changed;
}

// Lines in a row from the same person become one turn.
export function turnsOf(lines) {
  const turns = [];
  for (const line of lines) {
    const last = turns.at(-1);
    if (last && last.speaker === nameOf(line)) {
      last.texts.push(line.text);
      last.end = line.at;
    } else {
      turns.push({ speaker: nameOf(line), at: line.at, end: line.at, texts: [line.text] });
    }
  }
  return turns;
}

export const participantsOf = (lines) => [...new Set(lines.map(nameOf))];

const pad = (n) => String(n).padStart(2, '0');
export const clockOf = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
export const dateOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// Caption text is plain text: keep it from turning into Markdown.
export function escapeMd(text) {
  return text
    .replace(/([\\`*_[\]<>|])/g, '\\$1')
    .replace(/^(\s*)([#>+-]|\d+[.)])(\s)/, '$1\\$2$3');
}

// The AI writes the summary as Markdown, from what people said. Keep headings,
// lists and bold, but no pictures, links or HTML: a Markdown app would load a
// picture from any address, and the address could carry words of the meeting.
export const safeSummary = (text) =>
  text.replace(/</g, '\\<').replace(/!\[/g, '!\\[').replace(/\](?=\s*[([:])/g, '\\]');

export function recordTitle(record) {
  return record.title || record.client || 'Meeting';
}

export function fileName(record, format = 'md') {
  const safe = recordTitle(record)
    .replace(/[\\/:*?"<>|#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  const start = new Date(record.startedAt);
  return `${dateOf(record.startedAt)} ${pad(start.getHours())}${pad(start.getMinutes())} ${safe || 'Meeting'}.${format}`;
}

// When the meeting was, from its first to its last line.
export function spanOf({ lines, startedAt, updatedAt }) {
  const first = lines[0]?.at ?? startedAt;
  const last = lines.at(-1)?.at ?? updatedAt;
  return { date: dateOf(first), from: clockOf(first), to: clockOf(last), minutes: Math.max(0, Math.round((last - first) / 60_000)) };
}

export function toMarkdown(record) {
  const { lines } = record;
  const { date, from, to, minutes } = spanOf(record);
  const out = [
    `# ${escapeMd(recordTitle(record))}`,
    '',
    `- **Platform:** ${record.client || 'Unknown'}`,
    `- **Date:** ${date}`,
    `- **Time:** ${from} – ${to} (${minutes} min)`,
    `- **Participants:** ${participantsOf(lines).map(escapeMd).join(', ') || '—'}`,
    `- **Caption lines:** ${lines.length}`,
    '',
    '> Made from live captions, which can mis-hear words.',
    '',
  ];
  if (record.summary?.text) {
    const { text, model, usage, diagram } = record.summary;
    const tokens = usage?.input || usage?.output ? ` · ${usage.input.toLocaleString('en-US')} in / ${usage.output.toLocaleString('en-US')} out tokens` : '';
    out.push('## Summary', '', safeSummary(text.trim()), '');
    if (diagram) out.push('### Diagram', '', '```mermaid', toMermaid(diagram), '```', '');
    out.push(`_Summary by ${model}${tokens}._`, '');
  }
  out.push('## Transcript', '');
  if (!lines.length) out.push('_No captions were recorded._', '');
  for (const turn of turnsOf(lines)) {
    out.push(`**${escapeMd(turn.speaker)}** · ${clockOf(turn.at)}  `, turn.texts.map(escapeMd).join('  \n'), '');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

// ---------- Summary ----------

// The fewest characters that still keep who said what and when.
export function compactTranscript(lines) {
  return turnsOf(lines).map((turn) => `[${clockOf(turn.at)}] ${turn.speaker}: ${turn.texts.join(' ')}`);
}

// Splits the compact lines into parts of at most `max` characters. A turn
// longer than that is cut.
export function chunkLines(lines, max = CHUNK_CHARS) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const raw of lines) {
    const line = raw.length > max ? raw.slice(0, max) : raw;
    if (current.length && size + line.length + 1 > max) {
      chunks.push(current.join('\n'));
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length + 1;
  }
  if (current.length) chunks.push(current.join('\n'));
  return chunks;
}

const LANGUAGE = {
  auto: 'Write in the main language of the meeting.',
  en: 'Write in English.',
  vi: 'Write in Vietnamese. Keep technical terms in English.',
};

// The same for every request, so providers can cache it.
export const SUMMARY_SYSTEM = [
  'You summarize meeting transcripts made from live captions.',
  'Captions can mis-hear words: fix obvious ones from the context. Never invent facts.',
  'Write Markdown with these sections, and leave out a section that has nothing:',
  '### Overview (2-4 sentences)',
  '### Key points ("- " bullets)',
  '### Decisions ("- " bullets)',
  '### Action items ("- [ ] Name: task (due date if said)")',
  '### Open questions ("- " bullets)',
  DIAGRAM_RULE,
  'Keep these English section names. Use the names of the people. Keep it short and concrete.',
].join('\n');

const NOTES_SYSTEM = [
  'You take notes on one part of a meeting transcript made from live captions.',
  'Captions can mis-hear words: fix obvious ones from the context. Never invent facts.',
  'Write only "- " bullets, at most 200 words: key points, decisions, action items with the owner, open questions.',
  'Use the names of the people.',
].join('\n');

export const estimateTokens = (chars) => Math.ceil(chars / 4);

// How the summary will be made, before paying for it.
export function planSummary(record) {
  const lines = compactTranscript(record.lines);
  const chars = lines.reduce((sum, line) => sum + line.length + 1, 0);
  const chunks = chars <= SINGLE_PASS_CHARS ? [lines.join('\n')] : chunkLines(lines);
  return { chunks, chars, requests: chunks.length === 1 ? 1 : chunks.length + 1, inputTokens: estimateTokens(chars) };
}

const addUsage = (total, usage) => {
  if (!usage) return total;
  return {
    input: total.input + (usage.input || 0),
    output: total.output + (usage.output || 0),
    cached: total.cached + (usage.cached || 0),
  };
};

function header(record) {
  const first = record.lines[0]?.at ?? record.startedAt;
  return [
    `Meeting: ${recordTitle(record)} (${record.client || 'unknown app'}, ${dateOf(first)})`,
    `Participants: ${participantsOf(record.lines).join(', ')}`,
  ].join('\n');
}

// Returns { text, diagram, usage, requests }; diagram is null when the AI gave none. `onProgress(done, total)` follows the requests.
export async function summarize({ record, provider, apiKey, model, language = 'auto', signal, onProgress, stream = streamAnswer }) {
  if (!record.lines.length) throw new Error('There is nothing to summarize yet.');
  const { chunks, requests } = planSummary(record);
  const languageRule = LANGUAGE[language] || LANGUAGE.auto;
  let usage = { input: 0, output: 0, cached: 0 };
  let done = 0;
  const ask = async (system, user, maxOutput) => {
    const result = await stream({ provider, apiKey, model, system, user, signal, maxOutput });
    usage = addUsage(usage, result.usage);
    done += 1;
    onProgress?.(done, requests);
    return result.text.trim();
  };

  onProgress?.(0, requests);
  if (chunks.length === 1) {
    const text = await ask(`${SUMMARY_SYSTEM}\n${languageRule}`, `${header(record)}\n\nTranscript:\n${chunks[0]}`, SUMMARY_MAX_OUTPUT);
    return { ...splitDiagram(text), usage, requests };
  }
  // One part at a time: a failed part stops before more requests are paid for.
  const notes = [];
  for (const [i, chunk] of chunks.entries()) {
    notes.push(
      `Part ${i + 1}:\n${await ask(
        `${NOTES_SYSTEM}\n${languageRule}`,
        `${header(record)}\nPart ${i + 1} of ${chunks.length}.\n\nTranscript:\n${chunk}`,
        NOTES_MAX_OUTPUT,
      )}`,
    );
  }
  const text = await ask(
    `${SUMMARY_SYSTEM}\n${languageRule}`,
    `${header(record)}\n\nThe transcript was long, so here are notes on each part, in order:\n\n${notes.join('\n\n')}`,
    SUMMARY_MAX_OUTPUT,
  );
  return { ...splitDiagram(text), usage, requests };
}
