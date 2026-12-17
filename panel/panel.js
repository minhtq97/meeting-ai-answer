// Side panel: shows the live captions the reader sees in the meeting tab,
// sends questions to the AI and shows the answers.

import { KnowledgeEngine } from '../lib/kb-engine.js';
import { loadKnowledge, normalizeKnowledge } from '../lib/knowledge.js';
import {
  buildPrompt,
  formatSegment,
  hasText,
  isNoQuestion,
  looksLikeQuestion,
  mayBecomeNoQuestion,
  speakerOf,
  turnOf,
} from '../lib/prompt.js';
import { plainAnswer, usedSources } from '../lib/evidence.js';
import { ProviderError, streamAnswer } from '../lib/providers.js';
import { ANSWER_LANGUAGES, PROVIDERS, loadSettings, normalizeSettings, saveSettings } from '../lib/settings.js';
import { MeetingConnection } from './connection.js';
import { createKnowledgeView, describeIndex } from './knowledge-view.js';
import { createRecordView } from './record-view.js';
import { createSettingsView } from './settings-view.js';
import { createCardView, createLineRow, updateCardView, updateLineRow } from './views.js';
import { nameVoiceLines } from '../lib/speakers.js';
import { createVoice, speechModelOf } from './voice.js';

const AUTO_DEBOUNCE_MS = 1500; // lets someone finish a question that spans several lines
const PENDING_ASK_MAX_AGE_MS = 60_000;
const MAX_CARDS = 30;
const VISIBLE_LINES = 40;

const $ = (id) => document.getElementById(id);

const state = {
  settings: null,
  knowledge: { enabled: true, budget: 'small', docs: [] },
  windowId: null,
  connection: 'connecting', // connecting | no-tab | error | ready
  connectionError: '',
  client: null,
  meeting: null,
  captionsOn: false,
  captionsHint: '',
  tabHidden: false,
  segments: [],
  cards: [], // newest first
};
const controllers = new Map(); // card id -> AbortController
const cardViews = new Map(); // card id -> element
const lineRows = new Map(); // "meetingId:segmentId" -> element
// `unanswered`: auto lines that got no answer (no question in them, yet).
const auto = { pending: new Map(), ready: [], timer: 0, running: false, handled: new Set(), unanswered: new Set() };
const handledAsks = new Set();
// The same question after the same lines gets the same answer: it is shown
// again instead of paying for a new request. Settings or notes changes clear it.
const answered = new Map();
const answerKey = (request, segments) =>
  [
    request.mode === 'auto' ? 'segment' : request.mode,
    request.meeting?.title || '',
    ...segments.filter(hasText).slice(-state.settings.contextSize).map(formatSegment),
    request.question || request.selection || '',
    ...(request.targets || []).map(formatSegment),
  ].join('\n');
const snapshotWaiters = [];
let toastTimer = 0;
let meetingTab;
let settingsView;
let knowledgeView;
let recordView;
let voice;
// The newest snapshot from the caption reader. In voice mode its meeting info
// is kept, but its caption lines are replaced by the voice lines.
let readerSnapshot = null;
let voiceMeeting = null;
const engine = new KnowledgeEngine({
  onStatus: (status) => {
    renderKnowledgeLine();
    if (!document.getElementById('view-knowledge').hidden) {
      document.getElementById('kb-index-status').textContent = describeIndex(status);
    }
  },
});
let loadedDocs = '';

// ---------- Status and controls ----------

function setConnection(connection, detail = '') {
  state.connection = connection;
  state.connectionError = detail;
  renderStatus();
}

function renderStatus() {
  let tone = 'wait';
  let title = 'Connecting…';
  let sub = '';
  let hint = '';
  if (state.connection === 'no-tab') {
    tone = 'off';
    title = 'No meeting open';
    sub = 'Open Google Meet or Microsoft Teams in this window.';
  } else if (state.connection === 'error') {
    tone = 'bad';
    title = "Can't read the meeting";
    sub = state.connectionError;
  } else if (state.connection === 'ready') {
    const name = state.meeting?.title || state.client || 'Meeting';
    if (!state.meeting) {
      title = 'Join the meeting';
      sub = state.client || '';
    } else if (!state.captionsOn) {
      title = name;
      sub = 'Captions are off';
      hint = state.captionsHint;
    } else {
      tone = 'ok';
      title = name;
      sub = `${state.client} · ${state.segments.length} caption lines`;
    }
    if (voice?.active) {
      tone = 'ok';
      title = state.meeting?.title || voice.title || 'Meeting audio';
      const count = state.segments.length;
      sub = `Listening to audio · ${count} line${count === 1 ? '' : 's'}`;
      hint = '';
    }
  }
  $('status-dot').dataset.tone = tone;
  $('status-title').textContent = title;
  $('status-sub').textContent = sub;
  $('status-sub').title = sub;
  $('captions-hint').textContent = hint;
  $('captions-hint').hidden = !hint;
  $('hidden-hint').hidden = !(state.connection === 'ready' && state.meeting && state.tabHidden);
  $('answer-latest').disabled = !latestQuestion();
}

function renderControls() {
  const { provider, models, keys, autoAnswer, questionsOnly, answerLanguage, voiceMic, speechLanguages } = state.settings;
  $('voice-mic').checked = voiceMic;
  if (!voice?.active) $('voice-label').textContent = `Listen to audio (${speechLanguages.replace(/\s*,\s*/g, ' + ')})`;
  for (const input of document.querySelectorAll('input[name="answer-language"]')) input.checked = input.value === answerLanguage;
  $('auto-answer').checked = autoAnswer;
  $('questions-only').checked = questionsOnly;
  $('questions-only').disabled = !autoAnswer;
  $('model-line').textContent = `${PROVIDERS[provider].label} · ${models[provider]}`;
  $('setup-hint').hidden = Boolean(keys[provider]);
  renderKnowledgeLine();
}

function renderKnowledgeLine() {
  const { enabled, docs } = state.knowledge;
  const count = `${docs.length} document${docs.length === 1 ? '' : 's'}`;
  const words = docs.reduce((sum, doc) => sum + doc.words, 0).toLocaleString();
  const indexing = engine.status.state === 'indexing' ? ' · indexing…' : '';
  $('kb-line').textContent = !docs.length
    ? 'Add your knowledge base (notes, documents)'
    : enabled
      ? `Knowledge base: ${count} · ${words} words${indexing}`
      : `Knowledge base: off (${count})`;
}

// Loads the documents' text again only when the list or the on/off switch changed.
function loadEngine() {
  const { enabled, docs } = state.knowledge;
  const key = enabled ? docs.map((doc) => doc.id).join(',') : '';
  if (key === loadedDocs) return;
  loadedDocs = key;
  engine.load(state.knowledge).catch((err) => console.warn('[Meeting AI Answer] knowledge base', err));
}

function applySettings(settings) {
  // Other settings can mean other answers.
  answered.clear();
  state.settings = settings;
  renderControls();
  renderWhoAmI();
  recordView?.render();
  sendOptions();
}

async function updateSettings(patch) {
  applySettings(await saveSettings(patch));
}

function sendOptions() {
  meetingTab?.send({ type: 'options', options: { myName: state.settings.myName } });
}

function note(text) {
  const el = $('auto-note');
  el.textContent = text;
  el.hidden = !text;
}

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4500);
}

// ---------- Messages from the reader ----------

function onReaderMessage(message) {
  if (message.type !== 'snapshot') return;
  readerSnapshot = message;
  if (voice?.active) {
    applySnapshot(voiceSnapshot([]));
    return;
  }
  applySnapshot(message);
}

// A snapshot made of voice lines, with the meeting info from the reader when
// there is one (then the meeting record keeps one file for the meeting).
// With captions on, each meeting line gets the name of who said it, matched
// by time (lib/speakers.js). It runs on every snapshot, because captions come
// in a little after the audio.
function voiceSnapshot(fresh) {
  const base = readerSnapshot?.meeting ? readerSnapshot : null;
  return {
    type: 'snapshot',
    client: base?.client || 'Meeting audio',
    meeting: base?.meeting || voiceMeeting,
    captionsOn: true,
    captionsHint: '',
    hidden: false,
    segments: nameVoiceLines(voice.segments, readerSnapshot?.segments || []),
    fresh,
  };
}

function applySnapshot(message) {
  if (state.connection !== 'ready') {
    state.connection = 'ready';
    sendOptions(); // a new connection starts with default options
  }
  if ((message.meeting?.id ?? null) !== (state.meeting?.id ?? null)) note('');
  state.client = message.client;
  state.meeting = message.meeting;
  state.captionsOn = message.captionsOn;
  state.captionsHint = message.captionsHint || '';
  state.tabHidden = Boolean(message.hidden);
  state.segments = message.segments || [];
  renderTranscript();
  renderStatus();
  renderWhoAmI();
  snapshotWaiters.splice(0).forEach((resolve) => resolve());
  recordView.onSnapshot(message).catch((err) => console.warn('[Meeting AI Answer] meeting record', err));
  if (message.fresh?.length) queueAuto(message.fresh);
}

function waitForSnapshot(ms) {
  if (state.connection === 'ready') return Promise.resolve();
  return new Promise((resolve) => {
    snapshotWaiters.push(resolve);
    setTimeout(resolve, ms);
  });
}

const rowKey = (id) => `${state.meeting?.id ?? ''}:${id}`;

function latestQuestion() {
  for (let i = state.segments.length - 1; i >= 0; i -= 1) {
    const segment = state.segments[i];
    if (!segment.mine && hasText(segment)) return segment;
  }
  return null;
}

function renderTranscript() {
  const list = $('transcript');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const items = state.segments.filter(hasText).slice(-VISIBLE_LINES);
  const keys = new Set(items.map((s) => rowKey(s.id)));
  for (const [key, row] of lineRows) {
    if (keys.has(key)) continue;
    row.remove();
    lineRows.delete(key);
  }
  // Rows are kept and updated in place, so a click is never lost to a re-render.
  items.forEach((segment, index) => {
    const key = rowKey(segment.id);
    let row = lineRows.get(key);
    if (!row) {
      row = createLineRow(key);
      lineRows.set(key, row);
    }
    updateLineRow(row, segment);
    if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
  });
  $('transcript-empty').hidden = items.length > 0;
  $('transcript-count').textContent = state.segments.length ? `(${state.segments.length})` : '';
  if (atBottom) list.scrollTop = list.scrollHeight;
}

// Teams shows your own captions under your display name, and the web client
// does not always say which name is yours. Ask once, with the names seen.
function renderWhoAmI() {
  const box = $('whoami');
  const names = [...new Set(state.segments.map((s) => s.speaker).filter(Boolean))].slice(0, 6);
  // No need to ask when Teams already told the reader (some lines are mine).
  const ask =
    !voice?.active &&
    state.client === 'Microsoft Teams' && !state.settings.myName && names.length > 0 && !state.segments.some((s) => s.mine);
  box.hidden = !ask;
  if (!ask) return;
  const shown = [...$('whoami-names').children].map((chip) => chip.dataset.name).join('\n');
  if (shown === names.join('\n')) return;
  $('whoami-names').replaceChildren(
    ...names.map((name) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.dataset.name = name;
      chip.textContent = name;
      return chip;
    }),
  );
}

// ---------- Answer cards ----------

function describe(request) {
  if (request.mode === 'ask') return { label: 'You asked', question: request.question };
  if (request.mode === 'selection') return { label: 'Selected text', question: request.selection };
  const last = request.targets.at(-1);
  const who = last ? speakerOf(last) : '';
  return {
    label: `${request.mode === 'auto' ? 'Auto · ' : ''}${who}`,
    question: request.targets.map((segment) => segment.text).join('\n'),
  };
}

function contextFor(request) {
  if (request.useContext === false) return [];
  if (!state.meeting || !request.meeting || state.meeting.id !== request.meeting.id) return [];
  // A line is answered with what was said before it.
  const first = request.targets?.[0];
  const end = first ? state.segments.findIndex((segment) => segment.id === first.id) : -1;
  return end >= 0 ? state.segments.slice(0, end) : state.segments;
}

function renderAnswersEmpty() {
  $('answers-empty').hidden = state.cards.length > 0;
  $('clear-answers').hidden = state.cards.length === 0;
}

// Only one answer is open at a time; the others fold to their question.
function openOnly(card) {
  for (const other of state.cards) {
    const collapsed = other !== card;
    if (Boolean(other.collapsed) === collapsed) continue;
    other.collapsed = collapsed;
    updateCard(other);
  }
}

function addCard(card, { reveal = true } = {}) {
  if (reveal) {
    // A reused answer is copied from a card that may be collapsed now.
    card.collapsed = false;
    openOnly(card);
  }
  state.cards.unshift(card);
  const view = createCardView(card);
  cardViews.set(card.id, view);
  $('answers').prepend(view);
  for (const old of state.cards.splice(MAX_CARDS)) removeCardView(old.id);
  renderAnswersEmpty();
  // A new answer can be below the transcript, out of sight: bring it into view.
  if (reveal) view.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function updateCard(card) {
  const view = cardViews.get(card.id);
  if (view) updateCardView(view, card);
}

function removeCardView(id) {
  cardViews.get(id)?.remove();
  cardViews.delete(id);
}

function removeCard(id) {
  controllers.get(id)?.abort('dismissed');
  state.cards = state.cards.filter((card) => card.id !== id);
  removeCardView(id);
  renderAnswersEmpty();
  persistCards();
}

// Session storage survives closing the panel, but not a browser restart.
function persistCards() {
  const cards = state.cards.filter((card) => card.status !== 'streaming');
  chrome.storage.session.set({ cards }).catch(() => {});
}

async function restoreCards() {
  const { cards } = await chrome.storage.session.get('cards');
  if (!Array.isArray(cards)) return;
  for (const card of cards.slice(0, MAX_CARDS).reverse()) addCard(card, { reveal: false });
}

// The lines had no question on their own. They may still be the start of the
// next one ("About your last project," … "what was the hardest part?").
function markUnanswered(request) {
  for (const segment of request.targets || []) auto.unanswered.add(rowKey(segment.id));
}

function noQuestionNote(request) {
  const last = request.targets?.at(-1);
  const who = last ? speakerOf(last) : 'someone';
  const time = last?.time ? ` (${last.time})` : '';
  return `Auto-answer: what ${who} said${time} has no question.`;
}

async function answer(request) {
  const { provider, keys, models, instructions, context, contextSize, answerLength, answerLanguage } = state.settings;
  const apiKey = keys[provider];
  const model = models[provider];
  if (request.mode === 'auto' && !apiKey) {
    note(`Auto-answer is on, but there is no ${PROVIDERS[provider].label} API key yet.`);
    return;
  }
  const segments = contextFor(request);
  const cacheKey = answerKey(request, segments);
  const before = !request.fresh && answered.get(cacheKey);
  if (before) {
    addCard({
      ...before,
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      meetingTitle: request.meeting?.title || '',
      request,
      repeated: true,
      firstMs: 0,
      usage: null,
      ...describe(request),
    });
    persistCards();
    if (request.mode === 'auto') note('');
    return;
  }
  const asked =
    request.mode === 'ask' ? request.question : request.mode === 'selection' ? request.selection : request.targets.map((s) => s.text).join('\n');
  const knowledge = state.knowledge.enabled
    ? await engine.context({
        query: asked,
        context: segments.filter(hasText).slice(-3).map((s) => s.text).join('\n'),
        budget: state.knowledge.budget,
      })
    : null;
  const { system, user } = buildPrompt({
    mode: request.mode,
    meeting: request.meeting,
    segments,
    targets: request.targets,
    question: request.question,
    selection: request.selection,
    instructions,
    context,
    contextSize,
    answerLength,
    answerLanguage,
    knowledge,
  });
  const card = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    status: 'streaming',
    answer: '',
    error: '',
    errorCode: '',
    meetingTitle: request.meeting?.title || '',
    provider,
    model,
    request,
    usage: null,
    notes: knowledge?.mode === 'relevant' ? knowledge.parts : knowledge?.mode === 'full' ? 'all' : 0,
    // Shown word for word under the answer, before the AI has written a word.
    fromNotes: knowledge?.matches || [],
    // The numbered notes the AI got, to check its evidence. Trimmed to the
    // ones it used when the answer is done.
    sources: knowledge?.sources || [],
    firstMs: 0,
    ...describe(request),
  };
  const started = performance.now();
  const controller = new AbortController();
  controllers.set(card.id, controller);
  // An auto answer stays hidden until the text clearly is not NO_QUESTION.
  let visible = request.mode !== 'auto';
  if (visible) addCard(card);

  try {
    const { text, finish, usage } = await streamAnswer({
      provider,
      apiKey,
      model,
      system,
      user,
      signal: controller.signal,
      onText: (_piece, full) => {
        if (!card.firstMs) card.firstMs = Math.round(performance.now() - started);
        card.answer = full;
        if (!visible) {
          if (isNoQuestion(full)) {
            controller.abort('no-question');
            return;
          }
          if (mayBecomeNoQuestion(full)) return;
          visible = true;
          addCard(card);
          return;
        }
        updateCard(card);
      },
    });
    card.answer = text.trim();
    if (!visible) {
      if (!card.answer || isNoQuestion(card.answer)) {
        markUnanswered(request);
        note(noQuestionNote(request));
        return;
      }
      visible = true;
      addCard(card);
    }
    card.status = card.answer ? 'done' : 'error';
    card.usage = usage;
    card.cut = finish === 'length' || finish === 'MAX_TOKENS';
    if (!card.answer) card.error = `The model returned no text${finish ? ` (${finish})` : ''}.`;
    else answered.set(cacheKey, card);
    if (request.mode === 'auto') note('');
  } catch (err) {
    if (controller.signal.aborted) {
      if (controller.signal.reason === 'no-question') {
        markUnanswered(request);
        note(noQuestionNote(request));
        return;
      }
      card.status = 'stopped';
    } else {
      card.status = 'error';
      card.error = err instanceof ProviderError ? err.message : `Something went wrong: ${err?.message || err}`;
      card.errorCode = err?.code || '';
      if (!visible) {
        visible = true;
        addCard(card);
      }
    }
  } finally {
    controllers.delete(card.id);
    card.sources = usedSources(card.answer, card.sources);
    if (visible && state.cards.includes(card)) {
      updateCard(card);
      persistCards();
    }
  }
}

// ---------- Auto-answer ----------
// A question often arrives as several caption lines, because the speaker
// paused. So auto-answer waits for the end of the speaker's turn (they stop
// for TURN_PAUSE_MS, or someone else, you too, starts talking) and then
// checks and answers the whole turn as one question.

const TURN_PAUSE_MS = 1500;

// Explains what auto-answer did with the newest turn, so "why no answer?"
// is always visible in the panel.
const quote = (text) => `“${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`;

function queueAuto(ids) {
  if (!state.meeting) return;
  for (const id of ids) {
    const key = rowKey(id);
    if (auto.handled.has(key) || auto.pending.has(key)) continue;
    const segment = state.segments.find((s) => s.id === id);
    if (!segment || !hasText(segment)) continue;
    if (segment.mine) {
      auto.handled.add(key);
      note(`Skipped your own line (${speakerOf(segment)}: ${quote(segment.text)}).`);
      continue;
    }
    auto.pending.set(key, { meetingId: state.meeting.id, id });
  }
  checkTurnsSoon();
}

function checkTurnsSoon() {
  clearTimeout(auto.timer);
  if (auto.pending.size) auto.timer = setTimeout(checkTurns, 300);
}

function checkTurns() {
  const now = Date.now();
  const bySpeaker = new Map();
  for (const [key, { meetingId, id }] of auto.pending) {
    const segment = meetingId === state.meeting?.id && state.segments.find((s) => s.id === id);
    // Gone, or marked as yours since (you picked your name): nothing to answer.
    if (!segment || segment.mine) {
      auto.pending.delete(key);
      auto.handled.add(key);
      continue;
    }
    if (!bySpeaker.has(segment.speaker)) bySpeaker.set(segment.speaker, []);
    bySpeaker.get(segment.speaker).push({ key, segment });
  }
  for (const [speaker, turn] of bySpeaker) {
    turn.sort((a, b) => a.segment.order - b.segment.order);
    const last = turn.at(-1).segment;
    const later = state.segments.filter((s) => s.order > last.order && hasText(s));
    const someoneElse = later.some((s) => s.speaker !== speaker || s.mine);
    const stillTalking = later.some((s) => s.speaker === speaker && !s.final);
    const paused = now - (last.updatedAt || 0) >= TURN_PAUSE_MS;
    if (!someoneElse && (stillTalking || !paused)) continue;
    for (const { key } of turn) {
      auto.pending.delete(key);
      auto.handled.add(key);
    }
    decideTurn(turn.map(({ segment }) => segment));
  }
  checkTurnsSoon();
}

// A long pause cuts one question into turns. The earlier lines of this
// person's turn that got no answer are its start, so they are asked again.
function withLeadIn(targets) {
  const turn = turnOf(state.segments, targets[0].id);
  const start = turn.findIndex((segment) => segment.id === targets[0].id);
  let from = start;
  while (from > 0 && auto.unanswered.has(rowKey(turn[from - 1].id))) from -= 1;
  return [...turn.slice(from, start), ...targets];
}

function decideTurn(newLines) {
  const { autoAnswer, questionsOnly } = state.settings;
  const targets = withLeadIn(newLines);
  const joined = targets.map((segment) => segment.text).join(' ');
  const said = `${speakerOf(targets[0])}: ${quote(joined)}`;
  if (!autoAnswer) {
    if (looksLikeQuestion(joined)) note(`New question from ${said} Click Answer, or turn on Auto-answer.`);
    return;
  }
  if (questionsOnly && !looksLikeQuestion(joined)) {
    markUnanswered({ targets });
    note(`Skipped ${said}: it does not look like a question.`);
    return;
  }
  note(`Answering ${said}…`);
  auto.ready.push(targets);
  runAuto();
}

// One auto answer at a time, in the order the turns ended.
async function runAuto() {
  if (auto.running) return;
  auto.running = true;
  try {
    while (auto.ready.length) {
      const targets = auto.ready.shift();
      if (state.settings.autoAnswer) await answer({ mode: 'auto', targets, meeting: state.meeting });
    }
  } finally {
    auto.running = false;
  }
}

function cancelAuto() {
  clearTimeout(auto.timer);
  auto.pending.clear();
  auto.ready.length = 0;
}

// ---------- Actions ----------

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  }
}

function onCardAction(action, id) {
  const card = state.cards.find((c) => c.id === id);
  if (!card) return;
  if (action === 'copy') {
    copyText(plainAnswer(card.answer)).then((ok) => toast(ok ? 'Copied.' : 'Could not copy.'));
  } else if (action === 'retry') {
    removeCard(id);
    // A retried auto answer should always answer, so it runs as a normal one.
    const mode = card.request.mode === 'auto' ? 'segment' : card.request.mode;
    answer({ ...card.request, mode, fresh: true });
  } else if (action === 'stop') {
    controllers.get(id)?.abort('stopped');
  } else if (action === 'dismiss') {
    removeCard(id);
  } else if (action === 'show') {
    openOnly(card);
    persistCards();
    cardViews.get(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else if (action === 'toggle') {
    if (card.collapsed) openOnly(card);
    else {
      card.collapsed = true;
      updateCard(card);
    }
    persistCards();
  }
}

function onLineAction(action, id) {
  const targets = turnOf(state.segments, id);
  if (targets.length && action === 'answer') answer({ mode: 'segment', targets, meeting: state.meeting });
}

function onAsk(event) {
  event.preventDefault();
  const input = $('ask-input');
  const question = input.value.trim();
  if (!question) {
    $('ask-error').textContent = 'Type a question first.';
    $('ask-error').hidden = false;
    return;
  }
  input.value = '';
  answer({ mode: 'ask', question, meeting: state.meeting });
}

// Text sent here by the "Answer with AI" right-click menu.
// The Alt+Shift+L shortcut: start listening to the tab it was pressed in.
const PENDING_LISTEN_MAX_AGE_MS = 15_000;
async function handlePendingListen(request) {
  if (!request || request.windowId !== state.windowId) return;
  chrome.storage.session.remove('pendingListen').catch(() => {});
  if (Date.now() - request.at > PENDING_LISTEN_MAX_AGE_MS) return;
  const tab = await chrome.tabs.get(request.tabId).catch(() => null);
  await startVoice(tab).catch((err) => toast(err.message));
}

async function handlePendingAsk(ask) {
  if (!ask || handledAsks.has(ask.at) || ask.windowId !== state.windowId) return;
  if (Date.now() - ask.at > PENDING_ASK_MAX_AGE_MS) return;
  handledAsks.add(ask.at);
  chrome.storage.session.remove('pendingAsk').catch(() => {});
  await waitForSnapshot(2000);
  const sameTab = ask.tabId === meetingTab.tabId;
  answer({ mode: 'selection', selection: ask.text, meeting: sameTab ? state.meeting : null, useContext: sameTab });
}

// ---------- Voice mode ----------

function renderVoice({ active, busy, error, note: info, mic }) {
  const button = $('voice-toggle');
  button.setAttribute('aria-pressed', String(active));
  button.classList.toggle('primary', active);
  $('voice-label').textContent = active
    ? `Stop listening${busy ? ` · writing ${busy}…` : ''}`
    : `Listen to audio (${state.settings.speechLanguages.replace(/\s*,\s*/g, ' + ')})`;
  const { provider } = state.settings;
  const text =
    error ||
    info ||
    (active
      ? `${PROVIDERS[provider].label} · ${speechModelOf(state.settings)}${mic ? ' · meeting + my microphone' : ' · meeting audio'}` +
        (readerSnapshot?.captionsOn ? ' · names from captions' : ' · turn on captions to see who speaks')
      : '');
  $('voice-status').textContent = text;
  $('voice-status').dataset.tone = error ? 'bad' : '';
  $('voice-status').hidden = !text;
  renderStatus();
}

async function toggleVoice() {
  if (voice.active) {
    voice.stop();
    // Back to the captions.
    if (readerSnapshot) applySnapshot(readerSnapshot);
    return;
  }
  // Listen to the meeting tab, or else the tab in front of this window.
  let tab = meetingTab.tabId ? await chrome.tabs.get(meetingTab.tabId).catch(() => null) : null;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, windowId: state.windowId });
  await startVoice(tab);
}

async function startVoice(tab) {
  if (voice.active) return;
  const { provider, keys } = state.settings;
  if (!keys[provider]) {
    settingsView.open();
    return;
  }
  if (!tab) {
    toast('Open the meeting tab first.');
    return;
  }
  voiceMeeting = { id: `audio-${tab.id}-${Date.now().toString(36)}`, title: tab.title || 'Meeting audio' };
  try {
    await voice.start({ tabId: tab.id, title: tab.title || '', mic: state.settings.voiceMic });
  } catch (err) {
    voice.stop();
    renderVoice({ active: false, busy: 0, error: `Could not start listening: ${err.message}`, note: '', mic: false });
    return;
  }
  if (voice.active) {
    // Lines already in the panel are history: only new speech is auto-answered.
    applySnapshot(voiceSnapshot([]));
  }
}

function bindUI() {
  document.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const { action } = button.dataset;
    if (action === 'open-settings') {
      settingsView.open();
      return;
    }
    if (action === 'open-knowledge') {
      knowledgeView.open();
      return;
    }
    const card = button.closest('.card');
    if (card) {
      onCardAction(action, card.dataset.id);
      return;
    }
    const row = button.closest('.line');
    if (row) onLineAction(action, row.dataset.id);
  });
  // The question works as a button: Enter or Space shows its answer.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const question = event.target.closest?.('.card-question');
    if (!question) return;
    event.preventDefault();
    onCardAction('show', question.closest('.card').dataset.id);
  });
  $('answer-latest').addEventListener('click', () => {
    const segment = latestQuestion();
    if (segment) answer({ mode: 'segment', targets: turnOf(state.segments, segment.id), meeting: state.meeting });
  });
  $('auto-answer').addEventListener('change', async (event) => {
    await updateSettings({ autoAnswer: event.target.checked });
    if (!event.target.checked) cancelAuto();
    note('');
  });
  $('questions-only').addEventListener('change', (event) => updateSettings({ questionsOnly: event.target.checked }));
  $('voice-toggle').addEventListener('click', () => {
    toggleVoice().catch((err) => toast(err.message));
  });
  $('voice-mic').addEventListener('change', (event) => {
    updateSettings({ voiceMic: event.target.checked });
    if (voice.active) toast('Stop and start listening again to use the new microphone setting.');
  });
  $('answer-language').addEventListener('change', async (event) => {
    await updateSettings({ answerLanguage: event.target.value });
    toast(`New answers are in ${ANSWER_LANGUAGES[event.target.value]}.`);
  });
  $('whoami-names').addEventListener('click', async (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    await updateSettings({ myName: chip.dataset.name });
    renderWhoAmI();
    toast(`Got it: lines from ${chip.dataset.name} are yours. Change it any time in Settings.`);
  });
  $('show-meeting').addEventListener('click', () => meetingTab.focusTab().catch(() => {}));
  $('clear-answers').addEventListener('click', () => {
    for (const card of [...state.cards]) removeCard(card.id);
  });
  $('ask-form').addEventListener('submit', onAsk);
  $('ask-input').addEventListener('keydown', (event) => {
    // isComposing: Enter also confirms IME input (Vietnamese, Japanese…).
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('ask-form').requestSubmit();
    }
  });
  $('ask-input').addEventListener('input', () => {
    $('ask-error').hidden = true;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) applySettings(normalizeSettings(changes.settings.newValue));
    if (area === 'local' && changes.knowledge) {
      answered.clear();
      state.knowledge = normalizeKnowledge(changes.knowledge.newValue);
      renderKnowledgeLine();
      loadEngine();
      if (!$('view-knowledge').hidden) knowledgeView.render();
    }
    if (area === 'session' && changes.pendingAsk?.newValue) handlePendingAsk(changes.pendingAsk.newValue);
    if (area === 'session' && changes.pendingListen?.newValue) handlePendingListen(changes.pendingListen.newValue);
  });
}

async function init() {
  state.settings = await loadSettings();
  state.knowledge = await loadKnowledge();
  state.windowId = (await chrome.windows.getCurrent()).id;
  settingsView = createSettingsView({
    getSettings: () => state.settings,
    onSaved: applySettings,
    onClose: renderStatus,
  });
  knowledgeView = createKnowledgeView({
    getSettings: () => state.settings,
    getKnowledge: () => state.knowledge,
    getIndexStatus: () => engine.status,
    onSaved: (knowledge) => {
      state.knowledge = knowledge;
      renderKnowledgeLine();
      loadEngine();
    },
  });
  recordView = createRecordView({
    getSettings: () => state.settings,
    onSettings: updateSettings,
    toast,
  });
  await recordView.init();
  loadEngine();
  voice = createVoice({
    getSettings: () => state.settings,
    onSegments: (fresh) => applySnapshot(voiceSnapshot(fresh)),
    onState: renderVoice,
  });
  meetingTab = new MeetingConnection({
    windowId: state.windowId,
    onMessage: onReaderMessage,
    onState: setConnection,
  });
  bindUI();
  renderControls();
  renderStatus();
  await restoreCards();
  renderAnswersEmpty();
  await meetingTab.start();
  // Timers in the meeting tab are slowed down while it is in the background.
  // The panel is visible, so it tells the reader when to look again.
  setInterval(() => meetingTab.send({ type: 'tick' }), 500);
  const { pendingAsk, pendingListen } = await chrome.storage.session.get(['pendingAsk', 'pendingListen']);
  handlePendingAsk(pendingAsk);
  handlePendingListen(pendingListen);
}

init().catch((err) => {
  console.error('[Meeting AI Answer]', err);
  setConnection('error', err.message);
});
