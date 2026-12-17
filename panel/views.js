// DOM for transcript lines and answer cards. Everything from the meeting or
// the AI is set with textContent, never as HTML.

import { checkEvidence, splitCitations } from '../lib/evidence.js';
import { hasText, speakerOf } from '../lib/prompt.js';
import { PROVIDERS } from '../lib/settings.js';

const cloneTemplate = (id) => document.getElementById(id).content.firstElementChild.cloneNode(true);
const part = (root, selector) => root.querySelector(selector);

export function createLineRow(key) {
  const row = cloneTemplate('line-template');
  row.dataset.key = key;
  return row;
}

export function updateLineRow(row, segment) {
  row.dataset.id = segment.id;
  row.classList.toggle('mine', segment.mine);
  row.classList.toggle('live', !segment.final);
  // Voice-mode lines from the microphone say so, so a wrong one is easy to spot.
  const fromMic = segment.source === 'mic';
  part(row, '.line-who').textContent = fromMic ? `${speakerOf(segment)} · mic` : speakerOf(segment);
  part(row, '.line-who').title = fromMic ? 'Heard by your microphone' : '';
  part(row, '.line-time').textContent = segment.time || '';
  // Voice-mode lines say which language was heard: DE, EN or DE+EN.
  const lang = part(row, '.lang');
  lang.hidden = !segment.lang;
  lang.textContent = (segment.lang || '').toUpperCase();
  lang.dataset.lang = segment.lang || '';
  part(row, '.badge').hidden = segment.final;
  part(row, '.line-text').textContent = segment.text;
  part(row, '[data-action="answer"]').hidden = segment.mine || !hasText(segment);
}

// Text with "[S2]" source ids: the ids become small tags that name the note.
function fillCited(el, line, sources) {
  const names = new Map(sources.map((s) => [s.id, s.name]));
  for (const piece of splitCitations(line)) {
    if (piece.text) {
      el.append(piece.text);
      continue;
    }
    const tag = el.appendChild(document.createElement('span'));
    tag.className = 'cite';
    tag.textContent = piece.cite;
    tag.title = names.has(piece.cite) ? `From your notes: ${names.get(piece.cite)}` : 'Unknown source';
    if (!names.has(piece.cite)) tag.dataset.unknown = '';
  }
  return el;
}

// Lines starting with "- ", "• ", "* " or "1." become list items, a "Q: …"
// line shows the question the AI understood, ``` fences hold code, and the
// first other line is the direct answer, shown in bold. The "Evidence:" block
// is not part of it: the card shows it in its own box.
export function renderAnswer(container, text, sources = []) {
  container.replaceChildren();
  let list = null;
  let code = null;
  let lead = false;
  for (const raw of text.split('\n')) {
    if (/^\s*```/.test(raw)) {
      if (code) {
        code = null;
      } else {
        list = null;
        code = container.appendChild(document.createElement('pre')).appendChild(document.createElement('code'));
      }
      continue;
    }
    if (code) {
      code.textContent += `${code.textContent ? '\n' : ''}${raw}`;
      continue;
    }
    const line = raw.trim().replace(/\*\*/g, '');
    if (!line) {
      list = null;
      continue;
    }
    const bullet = /^([-•*]|\d+[.)])\s+/.exec(line);
    if (bullet && /^\(?not in your notes\)?\.?$/i.test(line.slice(bullet[0].length))) {
      list = null;
      const badge = container.appendChild(document.createElement('p'));
      badge.className = 'not-in-notes';
      badge.textContent = 'Not in your notes';
      continue;
    }
    if (bullet) {
      if (!list) list = container.appendChild(document.createElement('ul'));
      fillCited(list.appendChild(document.createElement('li')), line.slice(bullet[0].length), sources);
      continue;
    }
    list = null;
    const paragraph = container.appendChild(document.createElement('p'));
    if (/^\(?not in your notes\)?\.?$/i.test(line)) {
      paragraph.className = 'not-in-notes';
      paragraph.textContent = 'Not in your notes';
    } else if (/^Q:\s*/i.test(line)) {
      paragraph.className = 'asked';
      paragraph.textContent = line;
    } else {
      if (!lead) paragraph.className = 'lead';
      lead = true;
      fillCited(paragraph, line, sources);
    }
  }
}

export function createCardView(card) {
  const view = cloneTemplate('card-template');
  view.dataset.id = card.id;
  updateCardView(view, card);
  return view;
}

export function updateCardView(view, card) {
  const streaming = card.status === 'streaming';
  view.classList.toggle('streaming', streaming);
  const collapsed = Boolean(card.collapsed);
  view.classList.toggle('collapsed', collapsed);
  const toggle = part(view, '[data-action="toggle"]');
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.title = collapsed ? 'Expand' : 'Collapse';
  toggle.setAttribute('aria-label', toggle.title);
  part(view, '.card-label').textContent = card.label;
  const question = part(view, '.card-question');
  question.textContent = card.question;
  question.hidden = !card.question;
  const sources = card.sources || [];
  const { body, items } = checkEvidence(card.answer, sources);
  renderAnswer(part(view, '.card-answer'), body, sources);

  // Evidence: the words the answer relied on, checked against the notes.
  const evidence = part(view, '.card-evidence');
  evidence.hidden = !items.length || streaming;
  const found = items.filter((item) => item.status === 'found').length;
  const quotes = items.filter((item) => item.status !== 'cited').length;
  part(view, '.card-evidence summary').textContent = quotes
    ? `Evidence from your notes (${found} of ${quotes} quotes found)`
    : `Evidence from your notes (${items.length})`;
  evidence.dataset.tone = items.some((item) => item.status === 'not-found') ? 'warn' : 'ok';
  part(view, '.card-evidence-list').replaceChildren(
    ...items.map((item) => {
      const row = document.createElement('li');
      row.className = 'evidence';
      row.dataset.status = item.status;
      const head = row.appendChild(document.createElement('div'));
      head.className = 'evidence-head';
      head.appendChild(document.createElement('span')).textContent = item.id;
      head.lastChild.className = 'cite';
      head.append(` ${item.name || 'unknown source'} · `);
      const verdict = head.appendChild(document.createElement('strong'));
      verdict.textContent =
        item.status === 'found' ? '✓ found word for word' : item.status === 'cited' ? 'used' : '⚠ not found in your notes';
      const quote = row.appendChild(document.createElement('blockquote'));
      quote.textContent = item.status === 'cited' ? `${item.quote}${item.quote.length >= 220 ? '…' : ''}` : `“${item.quote}”`;
      return row;
    }),
  );

  // The local search matches, only when the AI gave no evidence of its own.
  const notesBox = part(view, '.card-notes');
  const fromNotes = items.length ? [] : card.fromNotes || [];
  notesBox.hidden = !fromNotes.length;
  part(view, '.card-notes summary').textContent = `From your notes (${fromNotes.length})`;
  part(view, '.card-notes-list').replaceChildren(
    ...fromNotes.map(({ name, text }) => {
      const item = document.createElement('div');
      item.className = 'card-note';
      item.appendChild(document.createElement('span')).textContent = name;
      item.appendChild(document.createElement('p')).textContent = text;
      return item;
    }),
  );

  const error = part(view, '.card-error');
  error.hidden = !card.error;
  error.textContent = card.error;

  part(view, '[data-action="copy"]').hidden = streaming || !card.answer.trim();
  part(view, '[data-action="retry"]').hidden = streaming;
  part(view, '[data-action="stop"]').hidden = !streaming;
  part(view, '[data-action="open-settings"]').hidden = card.status !== 'error';

  const time = new Date(card.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const where = card.meetingTitle ? ` · ${card.meetingTitle}` : '';
  const stopped = card.status === 'stopped' ? ' · stopped' : '';
  const notes = card.notes === 'all' ? ' · all notes sent' : card.notes ? ` · ${card.notes} note passages sent` : '';
  const speed = card.firstMs ? ` · first words in ${(card.firstMs / 1000).toFixed(1)} s` : '';
  const { usage } = card;
  const cached = usage?.cached ? ` (${usage.cached.toLocaleString()} cached)` : '';
  const tokens = usage ? ` · ${usage.input.toLocaleString()}${cached} in / ${usage.output.toLocaleString()} out tokens` : '';
  const repeated = card.repeated ? ' · asked before: no new request' : '';
  const cut = card.cut ? ' · cut short at the token limit' : '';
  part(view, '.card-meta').textContent =
    `${time}${where} · ${PROVIDERS[card.provider]?.label || card.provider} ${card.model}${notes}${speed}${tokens}${repeated}${cut}${stopped}`;
}
