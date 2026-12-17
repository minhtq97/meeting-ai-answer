// Settings live in chrome.storage.local, in this browser profile only. The
// side panel reads the API key and sends it only to the chosen provider.

export const PROVIDERS = {
  openai: {
    label: 'OpenAI',
    defaultModel: 'gpt-5.4-mini',
    // Meeting summaries read a long text and need no speed: the cheapest model.
    summaryModel: 'gpt-5.4-nano',
    models: ['gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-6-luna', 'gpt-5-mini', 'gpt-4.1-mini'],
    keyUrl: 'https://platform.openai.com/api-keys',
    keyHint: 'sk-…',
  },
  gemini: {
    label: 'Google Gemini',
    defaultModel: 'gemini-3.8-flash',
    summaryModel: 'gemini-3.5-flash-lite',
    models: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview'],
    keyUrl: 'https://aistudio.google.com/apikey',
    keyHint: 'AIza…',
  },
};

// The answer style lives in the system prompt; these are the user's own extras.
export const DEFAULT_INSTRUCTIONS = '';

// What the meeting is about. It helps the AI fix mis-heard words in captions.
export const DEFAULT_CONTEXT = 'Programming interview (software engineering)';
export const CONTEXT_PRESETS = [
  DEFAULT_CONTEXT,
  'Frontend interview (JavaScript, TypeScript, React)',
  'Backend interview (Java, Spring, databases)',
  'Python and data engineering interview',
  'DevOps and cloud interview (AWS, Kubernetes)',
  'General meeting',
];

// The language the AI answers in. 'auto' follows the question's language.
export const ANSWER_LANGUAGES = {
  auto: 'the language of the question',
  en: 'English',
  vi: 'Tiếng Việt',
};

export const DEFAULT_SETTINGS = Object.freeze({
  provider: 'openai',
  keys: { openai: '', gemini: '' },
  models: { openai: PROVIDERS.openai.defaultModel, gemini: PROVIDERS.gemini.defaultModel },
  summaryModels: { openai: PROVIDERS.openai.summaryModel, gemini: PROVIDERS.gemini.summaryModel },
  instructions: DEFAULT_INSTRUCTIONS,
  context: DEFAULT_CONTEXT,
  myName: '',
  contextSize: 8,
  answerLength: 'detailed',
  answerLanguage: 'auto',
  autoAnswer: false,
  questionsOnly: true,
  recordTranscript: true,
  recordFormat: 'md', // the file type of a downloaded record: 'md' or 'html'
  // Voice mode: speech to text from the meeting audio (for mixed languages).
  speechModels: { openai: '', gemini: '' }, // '' = the default speech model
  speechLanguages: 'German, English',
  speechTerms: '', // names and words the speech model should spell right
  voiceMic: false,
});

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const keys = {};
  const models = {};
  const summaryModels = {};
  for (const id of Object.keys(PROVIDERS)) {
    const summary = typeof s.summaryModels?.[id] === 'string' ? s.summaryModels[id].trim() : '';
    summaryModels[id] = summary || PROVIDERS[id].summaryModel;
    keys[id] = typeof s.keys?.[id] === 'string' ? s.keys[id].trim() : '';
    const model = typeof s.models?.[id] === 'string' ? s.models[id].trim() : '';
    models[id] = model || PROVIDERS[id].defaultModel;
  }
  return {
    provider: PROVIDERS[s.provider] ? s.provider : DEFAULT_SETTINGS.provider,
    keys,
    models,
    summaryModels,
    instructions: typeof s.instructions === 'string' ? s.instructions : DEFAULT_INSTRUCTIONS,
    context: typeof s.context === 'string' ? s.context.trim() : DEFAULT_CONTEXT,
    myName: typeof s.myName === 'string' ? s.myName.trim() : '',
    contextSize: clampInt(s.contextSize, 1, 200, DEFAULT_SETTINGS.contextSize),
    answerLength: s.answerLength === 'short' ? 'short' : 'detailed',
    answerLanguage: Object.hasOwn(ANSWER_LANGUAGES, s.answerLanguage) ? s.answerLanguage : 'auto',
    autoAnswer: Boolean(s.autoAnswer),
    questionsOnly: s.questionsOnly === undefined ? true : Boolean(s.questionsOnly),
    recordTranscript: s.recordTranscript === undefined ? true : Boolean(s.recordTranscript),
    recordFormat: s.recordFormat === 'html' ? 'html' : 'md',
    speechModels: Object.fromEntries(
      Object.keys(PROVIDERS).map((id) => [id, typeof s.speechModels?.[id] === 'string' ? s.speechModels[id].trim() : '']),
    ),
    speechLanguages:
      typeof s.speechLanguages === 'string' && s.speechLanguages.trim()
        ? s.speechLanguages.trim()
        : DEFAULT_SETTINGS.speechLanguages,
    speechTerms: typeof s.speechTerms === 'string' ? s.speechTerms.trim().slice(0, 1000) : '',
    voiceMic: Boolean(s.voiceMic),
  };
}

export async function loadSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return normalizeSettings(settings);
}

export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = normalizeSettings({
    ...current,
    ...patch,
    keys: { ...current.keys, ...patch.keys },
    models: { ...current.models, ...patch.models },
    summaryModels: { ...current.summaryModels, ...patch.summaryModels },
    speechModels: { ...current.speechModels, ...patch.speechModels },
  });
  await chrome.storage.local.set({ settings: next });
  return next;
}
