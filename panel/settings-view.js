// The settings screen. A field is saved as soon as it is committed, so going
// back never loses a pasted key.

import { listModels, testKey } from '../lib/providers.js';
import { CONTEXT_PRESETS, PROVIDERS, saveSettings } from '../lib/settings.js';
import { SPEECH_MODELS } from '../lib/speech.js';

const $ = (id) => document.getElementById(id);

export function createSettingsView({ getSettings, onSaved, onClose }) {
  let draft = null;
  let shown = null; // the provider whose key and model are in the inputs

  function setStatus(text, tone = '') {
    const status = $('settings-status');
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function setModelOptions(ids) {
    $('model-options').replaceChildren(...ids.map((id) => Object.assign(document.createElement('option'), { value: id })));
  }

  function showProvider(provider) {
    shown = provider;
    const info = PROVIDERS[provider];
    $('provider').value = provider;
    $('api-key').value = draft.keys[provider] || '';
    $('api-key').placeholder = info.keyHint;
    $('model').value = draft.models[provider] || info.defaultModel;
    $('model').placeholder = info.defaultModel;
    $('summary-model').value = draft.summaryModels[provider] || info.summaryModel;
    $('summary-model').placeholder = info.summaryModel;
    const speech = SPEECH_MODELS[provider];
    $('speech-model').value = draft.speechModels[provider] || '';
    $('speech-model').placeholder = speech.defaultModel;
    $('speech-model-options').replaceChildren(
      ...speech.models.map((id) => Object.assign(document.createElement('option'), { value: id })),
    );
    $('key-link').href = info.keyUrl;
    $('key-link').textContent = `Get your ${info.label} API key`;
    setModelOptions(info.models);
  }

  function readFields() {
    draft.keys[shown] = $('api-key').value.trim();
    draft.models[shown] = $('model').value.trim();
    draft.summaryModels[shown] = $('summary-model').value.trim();
    draft.speechModels[shown] = $('speech-model').value.trim();
    draft.speechLanguages = $('speech-languages').value.trim();
    draft.speechTerms = $('speech-terms').value.trim();
    draft.provider = $('provider').value;
    draft.instructions = $('instructions').value;
    draft.context = $('meeting-context').value.trim();
    draft.answerLength = $('answer-length').value;
    draft.myName = $('my-name').value.trim();
    draft.contextSize = Number($('context-size').value);
  }

  async function save() {
    readFields();
    try {
      const saved = await saveSettings(draft);
      draft = structuredClone(saved);
      onSaved(saved);
      setStatus('Saved.', 'ok');
    } catch (err) {
      setStatus(`Could not save: ${err.message}`, 'bad');
    }
  }

  function open() {
    draft = structuredClone(getSettings());
    showProvider(draft.provider);
    $('instructions').value = draft.instructions;
    $('meeting-context').value = draft.context;
    $('speech-languages').value = draft.speechLanguages;
    $('speech-terms').value = draft.speechTerms;
    $('answer-length').value = draft.answerLength;
    $('my-name').value = draft.myName;
    $('context-size').value = String(draft.contextSize);
    $('api-key').type = 'password';
    $('toggle-key').textContent = 'Show';
    setStatus('');
    $('view-main').hidden = true;
    $('view-settings').hidden = false;
    if (!draft.keys[shown]) $('api-key').focus();
  }

  async function close() {
    await save();
    $('view-settings').hidden = true;
    $('view-main').hidden = false;
    onClose?.();
  }

  async function run(label, task) {
    readFields();
    setStatus(label);
    try {
      await task(shown);
    } catch (err) {
      setStatus(err.message, 'bad');
    }
  }

  $('provider').addEventListener('change', () => {
    // Keep what was typed for the previous provider, then show the new one.
    draft.keys[shown] = $('api-key').value.trim();
    draft.models[shown] = $('model').value.trim();
    draft.summaryModels[shown] = $('summary-model').value.trim();
    draft.speechModels[shown] = $('speech-model').value.trim();
    showProvider($('provider').value);
    save();
  });
  $('context-options').replaceChildren(
    ...CONTEXT_PRESETS.map((value) => Object.assign(document.createElement('option'), { value })),
  );
  for (const id of ['api-key', 'model', 'summary-model', 'speech-model', 'speech-languages', 'speech-terms', 'meeting-context', 'answer-length', 'instructions', 'my-name', 'context-size']) {
    $(id).addEventListener('change', save);
  }
  $('settings-form').addEventListener('submit', (event) => {
    event.preventDefault();
    save();
  });
  $('close-settings').addEventListener('click', close);
  $('toggle-key').addEventListener('click', () => {
    const input = $('api-key');
    input.type = input.type === 'password' ? 'text' : 'password';
    $('toggle-key').textContent = input.type === 'password' ? 'Show' : 'Hide';
  });
  $('load-models').addEventListener('click', () =>
    run('Loading models…', async (provider) => {
      const ids = await listModels(provider, draft.keys[provider]);
      setModelOptions(ids.length ? ids : PROVIDERS[provider].models);
      setStatus(`${ids.length} models found. Click the model box to pick one.`, 'ok');
    }),
  );
  $('test-key').addEventListener('click', () =>
    run('Testing…', async (provider) => {
      const reply = await testKey({ provider, apiKey: draft.keys[provider], model: draft.models[provider] });
      setStatus(`It works. ${draft.models[provider]} replied: “${reply.slice(0, 60)}”`, 'ok');
    }),
  );

  return { open, close };
}
