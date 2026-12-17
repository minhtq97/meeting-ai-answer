// Speech to text for the voice mode. A piece of meeting audio goes to the
// user's own provider:
//   OpenAI  /v1/audio/transcriptions (gpt-4o-transcribe and friends)
//   Gemini  generateContent with the audio inline
//
// Meetings here mix German and English, often in one sentence. Fixing the
// language to one of them makes the model translate or garble the other, so
// the language is never fixed. Instead the prompt says which languages are
// spoken and that every word stays in the language it was said in.

import { ProviderError, errorFromResponse } from './providers.js';
import { PROVIDERS } from './settings.js';
import { toBase64 } from './wav.js';

const OPENAI_BASE = 'https://api.openai.com/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const SPEECH_MODELS = {
  openai: {
    // Best accuracy for mixed languages; about $0.006 per minute of audio.
    defaultModel: 'gpt-4o-transcribe',
    models: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'],
  },
  gemini: {
    defaultModel: PROVIDERS.gemini.defaultModel,
    models: PROVIDERS.gemini.models,
  },
};

export const DEFAULT_SPEECH_LANGUAGES = 'German, English';

// whisper-1 reads only ~224 tokens of prompt; the newer models read more,
// but a short prompt is faster. The parts are capped one by one, so the
// instructions are never cut off.
const MAX_TERMS_CHARS = 250;
const MAX_TOPIC_CHARS = 100;
const MAX_PREVIOUS_CHARS = 250;

// Speech models copy the style of the text before the audio. A real mixed
// sentence shows them that switching language mid-sentence is normal here.
const MIXED_EXAMPLES = [
  [/german|deutsch/i, /english|englisch/i, 'Okay, also ich habe das Deployment gestern gemacht, but the tests are still failing.'],
];

const clip = (text, max) => (text.length > max ? `${text.slice(0, max).replace(/[,;\s]+\S*$/, '')}` : text);

// "Anna, Kubernetes,  Q3-Roadmap" -> "Anna, Kubernetes, Q3-Roadmap"
export const normalizeTerms = (terms = '') =>
  String(terms)
    .split(/[,;\n]+/)
    .map((term) => term.trim())
    .filter(Boolean)
    .join(', ');

export function mixedExample(languages = DEFAULT_SPEECH_LANGUAGES) {
  return MIXED_EXAMPLES.find(([a, b]) => a.test(languages) && b.test(languages))?.[2] || '';
}

// The prompt is also the model's "previous text", so it ends with what was
// said just before this piece.
export function speechPrompt({ languages = DEFAULT_SPEECH_LANGUAGES, context = '', terms = '', previous = '' } = {}) {
  const langs = languages.trim() || DEFAULT_SPEECH_LANGUAGES;
  const parts = [
    `Meeting transcript. Spoken languages: ${langs}. The speakers switch between them, often in the middle of a sentence.`,
    'Write every word in the language it was spoken. Never translate. Keep English technical terms in English.',
  ];
  const example = mixedExample(langs);
  if (example) parts.push(`Example: ${example}`);
  const words = normalizeTerms(terms);
  if (words) parts.push(`Names and terms: ${clip(words, MAX_TERMS_CHARS)}.`);
  if (context.trim()) parts.push(`Topic: ${clip(context.trim(), MAX_TOPIC_CHARS)}.`);
  if (previous.trim()) parts.push(previous.trim().slice(-MAX_PREVIOUS_CHARS));
  return parts.join(' ');
}

function geminiInstruction(languages, terms = '') {
  const langs = languages.trim() || DEFAULT_SPEECH_LANGUAGES;
  const example = mixedExample(langs);
  const words = normalizeTerms(terms);
  return [
    'You transcribe meeting audio word for word.',
    `The speakers use ${langs} and switch between them, even inside one sentence.`,
    example ? `For example: "${example}"` : '',
    'Write each word in the language it was spoken in, with correct spelling for that language (German nouns capitalized, umlauts and ß).',
    words ? `Spell these names and terms exactly like this: ${clip(words, MAX_TERMS_CHARS * 2)}.` : '',
    'Never translate, summarize or fix grammar. Leave out filler sounds like "ähm" and "uh".',
    'Return only the transcript as plain text. If there is no clear speech, return nothing.',
  ]
    .filter(Boolean)
    .join(' ');
}

// `prompt` is what the model was told, so an echo of it can be removed later.
export function buildSpeechRequest(
  provider,
  { apiKey, model, wav, languages = DEFAULT_SPEECH_LANGUAGES, terms = '', context = '', previous = '' },
) {
  if (provider === 'openai') {
    const prompt = speechPrompt({ languages, terms, context, previous });
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    form.append('temperature', '0');
    form.append('prompt', prompt);
    // How sure the model is of each word: invented words score low.
    if (wantsLogprobs(model)) form.append('include[]', 'logprobs');
    return {
      url: `${OPENAI_BASE}/audio/transcriptions`,
      init: { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form },
      prompt,
    };
  }
  if (provider === 'gemini') {
    const id = model.replace(/^models\//, '');
    const instruction = geminiInstruction(languages, terms);
    const before = previous.trim().slice(-MAX_PREVIOUS_CHARS);
    const topic = context.trim() ? `Meeting topic: ${clip(context.trim(), MAX_TOPIC_CHARS)}.\n` : '';
    const ask = before
      ? `${topic}Said just before (do not repeat it): ${before}\n\nTranscribe the audio.`
      : `${topic}Transcribe the audio.`;
    const body = {
      systemInstruction: { parts: [{ text: instruction }] },
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'audio/wav', data: toBase64(wav) } }, { text: ask }] }],
      generationConfig: { temperature: 0 },
    };
    if (/^gemini-3/.test(id) && !/lite/.test(id)) body.generationConfig.thinkingConfig = { thinkingLevel: 'low' };
    return {
      url: `${GEMINI_BASE}/models/${encodeURIComponent(id)}:generateContent`,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
      },
      prompt: `${instruction} ${before}`,
    };
  }
  throw new ProviderError(`Unknown provider: ${provider}`);
}

// Phrases speech models invent for silence or noise. Most come from subtitles
// in their training data, and German ones are common.
const HALLUCINATIONS = [
  /\buntertitel(ung)? (der|von|im auftrag|by)\b[^!?]*?(amara\.org[\w-]*|community|zdf|ard|wdr|swr|ndr|funk)\b[.!]?/gi,
  /\buntertitel(ung)? (der|von|im auftrag|by)\b[^.!?]*[.!?]?/gi,
  /\b(copyright|©)\s*(wdr|zdf|swr|ndr|ard)[^.]*\.?/gi,
  /\b(vielen )?dank (fürs|für's|für das) zu(schauen|hören)[.!]?/gi,
  /\bbis zum nächsten mal[.!]?/gi,
  /\b(thanks|thank you) (so much )?for watching[.!]?/gi,
  /\bplease subscribe[^.]*[.!]?/gi,
  /\bsubtitles by [^.]*\.?/gi,
  /\[(music|musik|applause|applaus|silence|stille|no speech|inaudible)\]|\((music|musik|silence|stille|no speech)\)/gi,
];

// Removes invented phrases and an echoed prompt. Returns '' when nothing
// real is left.
export function cleanTranscript(text, prompt = '') {
  let out = String(text || '').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  // On silence some models return their prompt.
  if (prompt && out.length > 15 && prompt.includes(out)) return '';
  if (/^Meeting transcript\. Spoken languages:/i.test(out)) return '';
  for (const pattern of HALLUCINATIONS) out = out.replace(pattern, ' ');
  out = out.replace(/\s+/g, ' ').trim();
  if (!/\p{L}/u.test(out)) return '';
  return out;
}

const GERMAN = new Set(
  (
    'und ich nicht das ist wir der den dem des ein eine einen einem einer zu mit auf für aber auch es sie ' +
    'haben habe hat kann können könnte noch oder wenn dann schon ja nein genau mal doch sind war waren bitte danke ' +
    'jetzt hier wie warum wann wo können müssen muss soll sollen werden wird wurde dass weil nur sehr gut ' +
    'mein meine dein deine unser unsere ihr ihre bei nach von vom zum zur über unter durch gegen ohne ' +
    'heute morgen gestern eigentlich vielleicht natürlich halt gerade kein keine nicht nichts etwas alles'
  ).split(' '),
);
const ENGLISH = new Set(
  (
    'the and is are we you it to of that this with for on have has can could will would what how why when where ' +
    'but not just do does did be been being they them their our your my me he she his her there here about ' +
    'from at by or if then yes no okay right think know need want should going get got make really very ' +
    'please thanks thank today tomorrow yesterday actually maybe because only some any all'
  ).split(' '),
);

// Which of German and English a line is in: 'de', 'en', 'de+en' or ''.
// Words like "Deployment" inside a German sentence are normal, so a line is
// mixed only when both languages have real grammar words in it.
export function detectLanguages(text) {
  const words = String(text || '')
    .toLowerCase()
    .match(/[\p{L}']+/gu);
  if (!words) return '';
  let de = 0;
  let en = 0;
  for (const word of words) {
    if (GERMAN.has(word) || /[äöüß]/.test(word)) de += 1;
    else if (ENGLISH.has(word)) en += 1;
  }
  const total = de + en;
  if (!total) return '';
  const minority = Math.min(de, en);
  if (minority >= 2 && minority / total >= 0.2) return 'de+en';
  return de >= en ? 'de' : 'en';
}

// Plain speech is about 2-4 words a second. Far more words than the audio
// can hold means the model made text up (it does that on noise and music).
const MAX_WORDS_PER_SECOND = 7;
// `durationMs` is the whole piece, pauses between words included.
export function tooManyWords(text, durationMs) {
  const words = String(text || '').match(/[\p{L}\p{N}']+/gu)?.length || 0;
  return words > 4 && words / Math.max(0.5, durationMs / 1000) > MAX_WORDS_PER_SECOND;
}

// Lowercase words of 2+ letters, umlauts included.
const wordsOf = (text) => (String(text || '').toLowerCase().match(/\p{L}{2,}/gu) || []);

// The mic line repeats the meeting: most of its words were just said there.
export function isEcho(micText, meetingText) {
  const mic = wordsOf(micText);
  if (!mic.length) return false;
  const said = new Set(wordsOf(meetingText));
  return mic.filter((word) => said.has(word)).length / mic.length >= 0.6;
}

// gpt-4o-transcribe and gpt-4o-mini-transcribe tell how sure they are.
const noLogprobs = new Set(); // models that refused the option
export const wantsLogprobs = (model) => /^gpt-4o(-mini)?-transcribe/.test(model) && !noLogprobs.has(model);

// Average chance of the words, 0..1, or null when the model did not say.
export function confidenceOf(logprobs) {
  if (!Array.isArray(logprobs) || !logprobs.length) return null;
  const sum = logprobs.reduce((n, item) => n + Math.exp(Number(item.logprob) || 0), 0);
  return sum / logprobs.length;
}

// A short line the model was not sure of is most likely invented from noise.
// Long lines are kept: real speech with one hard word also scores lower.
const MIN_CONFIDENCE = 0.5;
export function unsure(text, confidence) {
  if (confidence === null || confidence === undefined) return false;
  return wordsOf(text).length <= 4 && confidence < MIN_CONFIDENCE;
}

const RETRY_DELAY_MS = 800;
const retryable = (err) => err.code === 'network' || err.status === 429 || err.status >= 500;

async function sendOnce(provider, label, url, init, model, signal) {
  let response;
  try {
    response = await fetch(url, { ...init, signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ProviderError(`Could not reach ${label}: ${err.message}`, { code: 'network' });
  }
  if (!response.ok) throw await errorFromResponse(provider, response, model);
  return response.json();
}

// Returns { text, prompt, confidence }. A busy or failing server gets one more try, as a
// lost piece is a lost sentence.
export async function transcribe({ provider, apiKey, model, wav, languages, terms, context, previous, signal, retryDelayMs = RETRY_DELAY_MS }) {
  const label = PROVIDERS[provider]?.label || provider;
  if (!apiKey) throw new ProviderError(`Add your ${label} API key in Settings.`, { code: 'no_key' });
  if (!model) throw new ProviderError(`Pick a speech model in Settings.`, { code: 'no_model' });
  const request = () => buildSpeechRequest(provider, { apiKey, model, wav, languages, terms, context, previous });
  let { url, init, prompt } = request();
  let json;
  try {
    json = await sendOnce(provider, label, url, init, model, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (err.status === 400 && /include|logprob/i.test(err.message) && wantsLogprobs(model)) {
      // This model does not give logprobs: ask again without, and remember.
      noLogprobs.add(model);
      ({ url, init, prompt } = request());
    } else if (retryable(err)) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      if (signal?.aborted) throw err;
      ({ url, init, prompt } = request()); // a FormData body is read once
    } else {
      throw err;
    }
    json = await sendOnce(provider, label, url, init, model, signal);
  }
  const text =
    provider === 'openai'
      ? String(json.text || '')
      : (json.candidates?.[0]?.content?.parts || [])
          .filter((part) => typeof part.text === 'string' && !part.thought)
          .map((part) => part.text)
          .join('');
  return { text: text.trim(), prompt, confidence: provider === 'openai' ? confidenceOf(json.logprobs) : null };
}
