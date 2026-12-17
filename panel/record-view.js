// The meeting record: saves every caption line of the meeting while the panel
// is open, and lets the user download it as Markdown or HTML, or summarize it
// (with a diagram) with their own API key and a cheap model.
//
// Storage (chrome.storage.local, this browser only):
//   transcriptIndex      [{ key, title, client, startedAt, updatedAt, lines }] newest first
//   transcript:<key>     the record with all its lines

import { toHtml } from '../lib/report.js';
import { PROVIDERS } from '../lib/settings.js';
import {
  MAX_RECORDS,
  emptyRecord,
  fileName,
  mergeSegments,
  planSummary,
  recordTitle,
  summarize,
  toMarkdown,
} from '../lib/transcript.js';

const $ = (id) => document.getElementById(id);
const INDEX = 'transcriptIndex';
const storeKey = (key) => `transcript:${key}`;
const SAVE_GAP_MS = 3000;
// Joining the same Meet code again soon after continues its record; a later
// call with the same code (a weekly meeting) gets a new one.
const RESUME_MS = 2 * 60 * 60 * 1000;
const number = (n) => n.toLocaleString();

const metaOf = (record) => ({
  key: record.key,
  meetingKey: record.meetingKey,
  title: record.title,
  client: record.client,
  startedAt: record.startedAt,
  updatedAt: record.updatedAt,
  lines: record.lines.length,
});

export function createRecordView({ getSettings, onSettings, toast }) {
  let index = [];
  let current = null; // the record of the meeting that is open now
  let currentMeeting = null; // "client:meeting id"
  let selected = ''; // the record key shown in the picker
  let saveTimer = 0;
  let dirty = false;
  let busy = null; // AbortController of a running summary
  const cache = new Map(); // key -> record (loaded)

  function setStatus(text, tone = '') {
    const el = $('record-status');
    el.textContent = text;
    el.dataset.tone = tone;
    el.hidden = !text;
  }

  async function loadIndex() {
    const { [INDEX]: saved } = await chrome.storage.local.get(INDEX);
    index = Array.isArray(saved) ? saved : [];
  }

  async function getRecord(key) {
    if (current?.key === key) return current;
    if (cache.has(key)) return cache.get(key);
    const { [storeKey(key)]: record } = await chrome.storage.local.get(storeKey(key));
    if (record) cache.set(key, record);
    return record || null;
  }

  async function saveRecord(record) {
    index = [metaOf(record), ...index.filter((meta) => meta.key !== record.key)];
    const dropped = index.splice(MAX_RECORDS);
    await chrome.storage.local.set({ [storeKey(record.key)]: record, [INDEX]: index });
    if (dropped.length) await chrome.storage.local.remove(dropped.map((meta) => storeKey(meta.key)));
  }

  function saveSoon() {
    dirty = true;
    if (saveTimer) return;
    saveTimer = setTimeout(flush, SAVE_GAP_MS);
  }

  async function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (!dirty || !current) return;
    dirty = false;
    try {
      await saveRecord(current);
    } catch (err) {
      setStatus(`Could not save the record: ${err.message}`, 'bad');
    }
  }

  async function openMeeting(client, meeting) {
    const meetingKey = `${client}:${meeting.id}`;
    const now = Date.now();
    const recent = index.find((meta) => meta.meetingKey === meetingKey && now - meta.updatedAt < RESUME_MS);
    const record = recent && (await getRecord(recent.key));
    current = record || { ...emptyRecord({ key: `${meetingKey}:${now}`, client, title: meeting.title, now }), meetingKey };
    selected = current.key;
  }

  // Called with every snapshot from the reader.
  let opening = null;
  async function onSnapshot({ client, meeting, segments }) {
    const meetingKey = meeting ? `${client}:${meeting.id}` : null;
    if (meetingKey !== currentMeeting) {
      const ended = current;
      currentMeeting = meetingKey;
      await flush();
      current = null;
      if (ended?.lines.length) toast(`Meeting record saved: ${number(ended.lines.length)} lines. Download it under Meeting record.`);
      if (meetingKey && getSettings().recordTranscript) {
        opening = openMeeting(client, meeting);
        await opening;
        opening = null;
      }
      render();
    }
    if (opening) await opening;
    if (!current || !getSettings().recordTranscript) return;
    if (meeting?.title && current.title !== meeting.title) current.title = meeting.title;
    if (mergeSegments(current, segments || [])) {
      saveSoon();
      render();
    }
  }

  function describe(meta) {
    const when = new Date(meta.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    return `${when} · ${meta.title || meta.client || 'Meeting'} (${number(meta.lines)} lines)`;
  }

  function render() {
    const { recordTranscript } = getSettings();
    $('record-on').checked = recordTranscript;
    for (const input of document.querySelectorAll('input[name="record-format"]')) input.checked = input.value === getSettings().recordFormat;
    $('record-download').textContent = `Download .${getSettings().recordFormat}`;
    const metas = current ? [metaOf(current), ...index.filter((meta) => meta.key !== current.key)] : index;
    if (!metas.some((meta) => meta.key === selected)) selected = metas[0]?.key || '';
    const picker = $('record-pick');
    picker.replaceChildren(
      ...metas.map((meta) =>
        Object.assign(document.createElement('option'), {
          value: meta.key,
          textContent: `${meta.key === current?.key ? '● ' : ''}${describe(meta)}`,
        }),
      ),
    );
    picker.value = selected;
    picker.hidden = !metas.length;
    $('record-empty').hidden = metas.length > 0;
    for (const id of ['record-download', 'record-summarize', 'record-delete']) $(id).disabled = !selected || Boolean(busy);
    $('record-stop').hidden = !busy;
    $('record-count').textContent = current ? `(recording · ${number(current.lines.length)})` : '';
    const meta = metas.find((m) => m.key === selected);
    const provider = getSettings().provider;
    $('record-info').textContent = !meta
      ? ''
      : meta.key === current?.key
        ? `Recording now. Every line from everyone is saved in this browser. Summaries use ${PROVIDERS[provider].label} · ${getSettings().summaryModels[provider]}.`
        : `Saved ${new Date(meta.updatedAt).toLocaleString()}. Summaries use ${PROVIDERS[provider].label} · ${getSettings().summaryModels[provider]}.`;
  }

  function download(record) {
    const format = getSettings().recordFormat;
    const blob =
      format === 'html'
        ? new Blob([toHtml(record)], { type: 'text/html;charset=utf-8' })
        : new Blob([toMarkdown(record)], { type: 'text/markdown;charset=utf-8' });
    const name = fileName(record, format);
    const url = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return name;
  }

  async function onDownload() {
    const record = await getRecord(selected);
    if (!record) return setStatus('This record is gone.', 'bad');
    if (record === current) await flush();
    setStatus(`Downloaded ${download(record)}.`, 'ok');
  }

  async function onSummarize() {
    const record = await getRecord(selected);
    if (!record) return setStatus('This record is gone.', 'bad');
    if (!record.lines.length) return setStatus('There is nothing to summarize yet.', 'bad');
    const { provider, keys, summaryModels, answerLanguage } = getSettings();
    const apiKey = keys[provider];
    const model = summaryModels[provider];
    if (!apiKey) return setStatus(`Add your ${PROVIDERS[provider].label} API key in Settings first.`, 'bad');
    const plan = planSummary(record);
    const ok = confirm(
      `Summarize “${recordTitle(record)}” with ${model}?\n\n` +
        `About ${number(plan.inputTokens)} input tokens in ${plan.requests} request${plan.requests === 1 ? '' : 's'}, ` +
        'paid with your own API key.',
    );
    if (!ok) return;
    busy = new AbortController();
    render();
    try {
      const result = await summarize({
        record,
        provider,
        apiKey,
        model,
        language: answerLanguage,
        signal: busy.signal,
        onProgress: (done, total) => setStatus(`Summarizing… ${done} of ${total} request${total === 1 ? '' : 's'} done.`),
      });
      record.summary = { text: result.text, diagram: result.diagram, provider, model, usage: result.usage, at: Date.now() };
      await saveRecord(record);
      download(record);
      const { input, output, cached } = result.usage;
      const tokens = input || output ? ` ${number(input)}${cached ? ` (${number(cached)} cached)` : ''} in / ${number(output)} out tokens.` : '';
      const what = result.diagram ? 'Summary and diagram added and downloaded.' : 'Summary added and downloaded. The AI gave no diagram.';
      setStatus(`${what}${tokens}`, 'ok');
    } catch (err) {
      setStatus(busy.signal.aborted ? 'Summary stopped.' : err.message, 'bad');
    } finally {
      busy = null;
      render();
    }
  }

  async function onDelete() {
    const record = await getRecord(selected);
    if (!record || !confirm(`Delete the record “${recordTitle(record)}”? This cannot be undone.`)) return;
    if (record === current) {
      // Recording goes on in a new, empty record.
      clearTimeout(saveTimer);
      saveTimer = 0;
      dirty = false;
      current = { ...emptyRecord({ key: `${record.meetingKey}:${Date.now()}`, client: record.client, title: record.title }), meetingKey: record.meetingKey };
    }
    cache.delete(record.key);
    index = index.filter((meta) => meta.key !== record.key);
    await chrome.storage.local.set({ [INDEX]: index });
    await chrome.storage.local.remove(storeKey(record.key));
    selected = '';
    setStatus('Record deleted.', 'ok');
    render();
  }

  $('record-on').addEventListener('change', async (event) => {
    const on = event.target.checked;
    if (!on) {
      await flush();
      current = null;
    }
    // A new record starts with the next snapshot.
    currentMeeting = null;
    await onSettings({ recordTranscript: on });
    render();
  });
  $('record-pick').addEventListener('change', (event) => {
    selected = event.target.value;
    setStatus('');
    render();
  });
  $('record-format').addEventListener('change', async (event) => {
    await onSettings({ recordFormat: event.target.value });
    render();
  });
  $('record-download').addEventListener('click', onDownload);
  $('record-summarize').addEventListener('click', onSummarize);
  $('record-delete').addEventListener('click', onDelete);
  $('record-stop').addEventListener('click', () => busy?.abort());
  // Closing the panel ends the reading; keep what was said until then.
  addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });

  return {
    async init() {
      await loadIndex();
      render();
    },
    onSnapshot,
    render,
  };
}
