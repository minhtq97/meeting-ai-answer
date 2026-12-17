import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_INSTRUCTIONS, DEFAULT_SETTINGS, normalizeSettings } from '../../lib/settings.js';

test('missing or broken settings fall back to defaults', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...DEFAULT_SETTINGS });
  assert.deepEqual(normalizeSettings('nonsense'), { ...DEFAULT_SETTINGS });
  assert.equal(DEFAULT_SETTINGS.questionsOnly, true);
  assert.equal(DEFAULT_SETTINGS.contextSize, 8);
  assert.equal(DEFAULT_SETTINGS.answerLanguage, 'auto');
  assert.equal(DEFAULT_SETTINGS.context, 'Programming interview (software engineering)');
});

test('values are cleaned and kept per provider', () => {
  const settings = normalizeSettings({
    provider: 'gemini',
    keys: { openai: '  sk-1  ', gemini: 'AIza-2' },
    models: { openai: '', gemini: 'gemini-3.5-flash-lite' },
    contextSize: '500',
    instructions: '',
    myName: '  Sam Rowan ',
    autoAnswer: 1,
    questionsOnly: false,
    answerLanguage: 'vi',
  });
  assert.equal(settings.provider, 'gemini');
  assert.deepEqual(settings.keys, { openai: 'sk-1', gemini: 'AIza-2' });
  assert.equal(settings.models.openai, DEFAULT_SETTINGS.models.openai);
  assert.equal(settings.models.gemini, 'gemini-3.5-flash-lite');
  assert.deepEqual(settings.summaryModels, DEFAULT_SETTINGS.summaryModels);
  assert.equal(settings.recordTranscript, true);
  assert.equal(settings.contextSize, 200);
  assert.equal(settings.instructions, '');
  assert.equal(settings.myName, 'Sam Rowan');
  assert.equal(settings.autoAnswer, true);
  assert.equal(settings.questionsOnly, false);
  assert.equal(settings.answerLanguage, 'vi');
  assert.equal(normalizeSettings({ answerLanguage: 'fr' }).answerLanguage, 'auto');
});

test('an unknown provider falls back to OpenAI', () => {
  const settings = normalizeSettings({ provider: 'anthropic' });
  assert.equal(settings.provider, 'openai');
  assert.equal(settings.instructions, DEFAULT_INSTRUCTIONS);
});

test('the meeting record has its own cheap model per provider, and can be turned off', () => {
  assert.deepEqual(DEFAULT_SETTINGS.summaryModels, { openai: 'gpt-5.4-nano', gemini: 'gemini-3.5-flash-lite' });
  const settings = normalizeSettings({ summaryModels: { openai: ' gpt-5-nano ', gemini: '' }, recordTranscript: false });
  assert.deepEqual(settings.summaryModels, { openai: 'gpt-5-nano', gemini: 'gemini-3.5-flash-lite' });
  assert.equal(settings.recordTranscript, false);
});
