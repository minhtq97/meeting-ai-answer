// The knowledge base screen: add files or pasted text, turn the knowledge
// base on or off, pick how much is sent with each answer, remove documents.

import { ACCEPT, readKnowledgeFile } from '../lib/kb-files.js';
import { addDocument, dedupeParagraphs, removeDocument, saveKnowledge } from '../lib/knowledge.js';
import { extractPdfText } from '../lib/providers.js';
import { PROVIDERS } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);
const number = (n) => n.toLocaleString();

export function describeIndex(status) {
  if (status.state === 'indexing') return 'Building the search index…';
  if (status.state === 'indexed') return `Search index ready: ${number(status.passages)} passages (built in ${number(status.ms)} ms).`;
  if (status.state === 'whole') return 'Small enough to be sent whole with each answer.';
  if (status.state === 'error') return `Search index failed: ${status.message}`;
  return '';
}

export function createKnowledgeView({ getSettings, getKnowledge, getIndexStatus, onSaved }) {
  function setStatus(text, tone = '') {
    const status = $('kb-status');
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function render() {
    const { enabled, budget, docs } = getKnowledge();
    $('kb-enabled').checked = enabled;
    $('kb-budget').value = budget;
    $('kb-index-status').textContent = describeIndex(getIndexStatus());
    $('kb-list').replaceChildren(
      ...docs.map((doc) => {
        const item = document.getElementById('kb-item-template').content.firstElementChild.cloneNode(true);
        item.dataset.id = doc.id;
        item.querySelector('.kb-name').textContent = doc.name;
        item.querySelector('.kb-meta').textContent =
          `${number(doc.words)} words · added ${new Date(doc.addedAt).toLocaleDateString()}`;
        return item;
      }),
    );
    $('kb-empty').hidden = docs.length > 0;
    const words = docs.reduce((sum, doc) => sum + doc.words, 0);
    $('kb-count').textContent = docs.length ? `(${docs.length} · ${number(words)} words)` : '';
  }

  function saved(meta) {
    onSaved(meta);
    render();
  }

  async function add(name, text) {
    const { text: clean, removed } = dedupeParagraphs(text);
    saved(await addDocument(getKnowledge(), { name, text: clean }));
    return removed;
  }

  async function onFiles(event) {
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    const { provider, keys, models } = getSettings();
    const notes = [];
    let failed = false;
    for (const file of files) {
      setStatus(`Reading ${file.name}…`);
      try {
        const text = await readKnowledgeFile(file, {
          extractPdf: (filename, base64) => {
            setStatus(`Reading ${file.name} with ${PROVIDERS[provider].label}…`);
            return extractPdfText({ provider, apiKey: keys[provider], model: models[provider], filename, base64 });
          },
        });
        if (!text.trim()) throw new Error(`${file.name} has no text.`);
        const removed = await add(file.name, text);
        notes.push(`Added ${file.name}${removed ? ` (removed ${number(removed)} repeated paragraphs)` : ''}.`);
      } catch (err) {
        failed = true;
        notes.push(err.message);
      }
    }
    setStatus(notes.join('\n'), failed ? 'bad' : 'ok');
  }

  async function onPaste() {
    const text = $('kb-paste-text').value.trim();
    if (!text) {
      setStatus('Paste some text first.', 'bad');
      return;
    }
    const name = $('kb-paste-title').value.trim() || `Notes ${new Date().toLocaleString()}`;
    await add(name, text);
    $('kb-paste-text').value = '';
    $('kb-paste-title').value = '';
    setStatus(`Added ${name}.`, 'ok');
  }

  function open() {
    render();
    setStatus('');
    $('view-main').hidden = true;
    $('view-settings').hidden = true;
    $('view-knowledge').hidden = false;
  }

  function close() {
    $('view-knowledge').hidden = true;
    $('view-main').hidden = false;
  }

  $('kb-files').accept = ACCEPT;
  $('kb-files').addEventListener('change', onFiles);
  $('kb-paste-add').addEventListener('click', onPaste);
  $('kb-enabled').addEventListener('change', async (event) =>
    saved(await saveKnowledge({ ...getKnowledge(), enabled: event.target.checked })),
  );
  $('kb-budget').addEventListener('change', async (event) =>
    saved(await saveKnowledge({ ...getKnowledge(), budget: event.target.value })),
  );
  $('kb-list').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-kb-action="remove"]');
    if (!button) return;
    saved(await removeDocument(getKnowledge(), button.closest('.kb-item').dataset.id));
  });
  $('close-knowledge').addEventListener('click', close);

  return { open, close, render };
}
