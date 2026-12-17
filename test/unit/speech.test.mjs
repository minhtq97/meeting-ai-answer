import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { normalizeSettings } from '../../lib/settings.js';
import {
  buildSpeechRequest,
  cleanTranscript,
  confidenceOf,
  detectLanguages,
  isEcho,
  mixedExample,
  normalizeTerms,
  speechPrompt,
  tooManyWords,
  transcribe,
  unsure,
} from '../../lib/speech.js';
import { Segmenter } from '../../lib/vad.js';
import { downsample, encodeWav, rms, toBase64 } from '../../lib/wav.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------- wav ----------

test('encodeWav writes a 16 kHz mono PCM header and clamps samples', () => {
  const bytes = encodeWav(Float32Array.from([0, 1, -1, 2]), 16_000);
  const view = new DataView(bytes.buffer);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 4)), 'RIFF');
  assert.equal(new TextDecoder().decode(bytes.slice(8, 12)), 'WAVE');
  assert.equal(view.getUint16(22, true), 1); // mono
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint32(40, true), 8); // 4 samples * 2 bytes
  assert.equal(view.getInt16(46, true), 0x7fff);
  assert.equal(view.getInt16(48, true), -0x8000);
  assert.equal(view.getInt16(50, true), 0x7fff); // 2 is clamped to 1
});

test('downsample 48 kHz to 16 kHz keeps a third of the samples', () => {
  const out = downsample(new Float32Array(4800).fill(0.5), 48_000);
  assert.equal(out.length, 1600);
  assert.ok(Math.abs(out[10] - 0.5) < 1e-6);
});

test('rms and toBase64', () => {
  assert.equal(rms(Float32Array.from([0.5, -0.5])), 0.5);
  assert.equal(rms(new Float32Array(0)), 0);
  assert.equal(toBase64(new Uint8Array([104, 105])), 'aGk=');
});

// ---------- vad ----------

const RATE = 16_000;
const frame = (level, ms = 40) => {
  const out = new Float32Array((RATE * ms) / 1000);
  for (let i = 0; i < out.length; i += 1) out[i] = i % 2 ? level : -level;
  return out;
};

function feed(segmenter, plan) {
  for (const [level, ms] of plan) for (let t = 0; t < ms; t += 40) segmenter.push(frame(level));
}

test('Segmenter cuts speech at a pause and keeps some audio from before', () => {
  const chunks = [];
  const seg = new Segmenter({ rate: RATE, onChunk: (c) => chunks.push(c), now: () => 0 });
  feed(seg, [
    [0.001, 1000], // background noise
    [0.2, 1200], // speech
    [0.001, 800], // pause ends it
    [0.2, 600], // speech again
    [0.001, 800],
  ]);
  assert.equal(chunks.length, 2);
  // 1200 ms speech + up to 300 ms pre-roll + the 650 ms pause.
  const seconds = chunks[0].samples.length / RATE;
  assert.ok(seconds > 1.5 && seconds < 2.4, `first piece is ${seconds}s`);
});

test('Segmenter keeps the whole word after digital silence, with big frames', () => {
  // Chrome tab audio is often exact zeros between words, in 128 ms frames.
  const chunks = [];
  const seg = new Segmenter({ rate: RATE, onChunk: (c) => chunks.push(c) });
  const big = (level) => {
    const out = new Float32Array(2048);
    for (let i = 0; i < out.length; i += 1) out[i] = i % 2 ? level : -level;
    return out;
  };
  for (let i = 0; i < 8; i += 1) seg.push(big(0));
  for (let i = 0; i < 12; i += 1) seg.push(big(0.28)); // ~1.5 s of speech
  for (let i = 0; i < 8; i += 1) seg.push(big(0));
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].speechMs >= 1400, `speech ${chunks[0].speechMs} ms`);
});

test('a long turn is cut at its quietest moment, not in a word', () => {
  const chunks = [];
  const seg = new Segmenter({ rate: RATE, onChunk: (c) => chunks.push(c), now: () => 0, softMs: 99_000, maxMs: 4000 });
  // 3.2 s of speech, a 120 ms dip (shorter than a breath), then more speech.
  feed(seg, [
    [0.001, 400],
    [0.2, 3200],
    [0.02, 120],
    [0.2, 2000],
    [0.001, 800],
  ]);
  assert.equal(chunks.length, 2);
  // The cut is in the dip: the first piece ends 0.3 s pre-roll + 3.2 s speech + the dip.
  const first = chunks[0].samples.length / RATE;
  assert.ok(first > 3.4 && first < 3.8, `first piece is ${first}s`);
  assert.equal(chunks[1].startedAt, chunks[0].startedAt + chunks[0].durationMs);
});

test('after softMs, a breath between sentences ends the piece', () => {
  const chunks = [];
  const seg = new Segmenter({ rate: RATE, onChunk: (c) => chunks.push(c), softMs: 2000 });
  feed(seg, [
    [0.001, 400],
    [0.2, 1200],
    [0.001, 280], // a breath before softMs: no cut
    [0.2, 1200],
    [0.001, 280], // a breath after softMs: cut
    [0.2, 800],
    [0.001, 800],
  ]);
  assert.equal(chunks.length, 2);
});

test('Segmenter drops clicks that are too short to be speech', () => {
  const chunks = [];
  const seg = new Segmenter({ rate: RATE, onChunk: (c) => chunks.push(c) });
  feed(seg, [
    [0.001, 1000],
    [0.3, 160], // a click or cough
    [0.001, 1000],
  ]);
  assert.equal(chunks.length, 0);
});

test('Segmenter cuts a long monologue at maxMs and goes on', () => {
  const chunks = [];
  const seg = new Segmenter({ rate: RATE, onChunk: (c) => chunks.push(c), maxMs: 2000 });
  feed(seg, [
    [0.001, 400],
    [0.2, 5000],
    [0.001, 800],
  ]);
  assert.ok(chunks.length >= 2, `${chunks.length} pieces`);
});

// ---------- prompt and cleaning ----------

test('speechPrompt names the languages, shows a mixed example, and ends with recent text', () => {
  const prompt = speechPrompt({
    languages: 'German, English',
    context: 'Backend sync',
    terms: 'Jürgen;  Kubernetes,\nQ3-Roadmap',
    previous: 'Wir deployen heute.',
  });
  assert.match(prompt, /^Meeting transcript\. Spoken languages: German, English\./);
  assert.match(prompt, /Never translate/);
  assert.match(prompt, /Example: Okay, also ich habe das Deployment gestern gemacht, but the tests are still failing\./);
  assert.match(prompt, /Names and terms: Jürgen, Kubernetes, Q3-Roadmap\./);
  assert.match(prompt, /Topic: Backend sync\./);
  assert.match(prompt, /Wir deployen heute\.$/);
  // Long parts are capped one by one; the instructions always stay.
  const long = speechPrompt({ terms: 'Wort, '.repeat(500), context: 'x'.repeat(500), previous: 'y'.repeat(5000) });
  assert.ok(long.length < 1100, `prompt is ${long.length} chars`);
  assert.match(long, /^Meeting transcript/);
});

test('the mixed example is only for German with English', () => {
  assert.ok(mixedExample('Deutsch, Englisch'));
  assert.equal(mixedExample('Vietnamese, English'), '');
  assert.doesNotMatch(speechPrompt({ languages: 'Vietnamese, English' }), /Example:/);
  assert.equal(normalizeTerms(' a ;b,, c\n'), 'a, b, c');
});

test('isEcho: a mic line that repeats the meeting', () => {
  assert.equal(isEcho('Interessant.', 'Interessant, erzähl mal mehr darüber.'), true);
  assert.equal(isEcho('Können wir das morgen machen?', 'können wir das morgen machen'), true);
  // My own answer to the meeting is not an echo.
  assert.equal(isEcho('Ja, ich schicke dir die Logs.', 'Kannst du mir die Logs schicken?'), false);
  assert.equal(isEcho('Okay.', 'Let us start the sprint review.'), false);
  assert.equal(isEcho('', 'anything'), false);
});

test('unsure: short lines the model was not sure of are dropped', () => {
  assert.equal(confidenceOf(null), null);
  assert.ok(Math.abs(confidenceOf([{ logprob: 0 }, { logprob: Math.log(0.5) }]) - 0.75) < 1e-9);
  assert.equal(unsure('Interessant.', 0.3), true);
  assert.equal(unsure('Interessant.', 0.9), false);
  assert.equal(unsure('Interessant.', null), false); // Gemini gives no score
  assert.equal(unsure('Wir müssen das Deployment heute noch prüfen, sonst wird es knapp.', 0.3), false);
});

test('tooManyWords catches text the audio cannot hold', () => {
  assert.equal(tooManyWords('Können wir das Deployment morgen machen?', 2000), false);
  assert.equal(tooManyWords('Ja.', 100), false); // short answers are fine
  assert.equal(tooManyWords('one two three four five six seven eight nine ten eleven twelve', 600), true);
});

test('cleanTranscript removes subtitle phrases models invent for silence', () => {
  assert.equal(cleanTranscript('Untertitel der Amara.org-Community'), '');
  assert.equal(cleanTranscript('Vielen Dank fürs Zuschauen!'), '');
  assert.equal(cleanTranscript('Thanks for watching.'), '');
  assert.equal(cleanTranscript('[Musik]'), '');
  assert.equal(cleanTranscript('Okay, lass uns starten. Vielen Dank fürs Zuschauen!'), 'Okay, lass uns starten.');
  assert.equal(cleanTranscript('  Können wir das   Deployment morgen machen? '), 'Können wir das Deployment morgen machen?');
});

test('cleanTranscript drops an echoed prompt or example', () => {
  const prompt = speechPrompt({ previous: 'Das ist der letzte Satz vom Meeting.' });
  assert.equal(cleanTranscript('Das ist der letzte Satz vom Meeting.', prompt), '');
  assert.equal(cleanTranscript(prompt, prompt), '');
  assert.equal(cleanTranscript(mixedExample(), prompt), '');
});

test('detectLanguages tells German, English and mixed lines apart', () => {
  assert.equal(detectLanguages('Können wir das Deployment morgen machen?'), 'de');
  assert.equal(detectLanguages('Can you share the roadmap with us today?'), 'en');
  assert.equal(detectLanguages('Ich glaube, we should check the logs first, und dann machen wir weiter.'), 'de+en');
  assert.equal(detectLanguages('Kubernetes Cluster'), '');
});

// ---------- requests ----------

test('OpenAI request sends the wav as multipart, with prompt and no fixed language', async () => {
  const wav = encodeWav(new Float32Array(160));
  const { url, init, prompt } = buildSpeechRequest('openai', {
    apiKey: 'sk-test',
    model: 'gpt-4o-transcribe',
    wav,
    terms: 'Jürgen',
    previous: 'Hallo zusammen.',
  });
  assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal(init.headers.Authorization, 'Bearer sk-test');
  assert.ok(init.body instanceof FormData);
  assert.equal(init.body.get('model'), 'gpt-4o-transcribe');
  assert.equal(init.body.get('prompt'), prompt);
  assert.equal(init.body.get('include[]'), 'logprobs');
  const old = buildSpeechRequest('openai', { apiKey: 'k', model: 'whisper-1', wav });
  assert.equal(old.init.body.get('include[]'), null);
  assert.match(prompt, /Names and terms: Jürgen\..*Hallo zusammen\.$/);
  assert.equal(init.body.get('language'), null);
  assert.equal((await init.body.get('file').arrayBuffer()).byteLength, wav.length);
});

test('Gemini request sends inline audio with a code-switching instruction', () => {
  const wav = encodeWav(new Float32Array(160));
  const { url, init } = buildSpeechRequest('gemini', {
    apiKey: 'AIza-test',
    model: 'gemini-3.8-flash',
    wav,
    languages: 'German, English',
    terms: 'Siobhan, SAP S/4HANA',
    previous: 'Wir fangen an.',
  });
  assert.match(url, /models\/gemini-3\.8-flash:generateContent$/);
  assert.equal(init.headers['x-goog-api-key'], 'AIza-test');
  const body = JSON.parse(init.body);
  assert.equal(body.contents[0].parts[0].inline_data.mime_type, 'audio/wav');
  assert.equal(body.contents[0].parts[0].inline_data.data, toBase64(wav));
  assert.match(body.systemInstruction.parts[0].text, /German, English/);
  assert.match(body.systemInstruction.parts[0].text, /Never translate/);
  assert.match(body.systemInstruction.parts[0].text, /exactly like this: Siobhan, SAP S\/4HANA\./);
  assert.match(body.systemInstruction.parts[0].text, /also ich habe das Deployment/);
  // Only the text said before goes with the audio, not the OpenAI prompt.
  assert.equal(body.contents[0].parts[1].text, 'Said just before (do not repeat it): Wir fangen an.\n\nTranscribe the audio.');
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'low');
});

test('transcribe reads the text from both providers', async () => {
  const wav = encodeWav(new Float32Array(160));
  globalThis.fetch = async () => Response.json({ text: ' Hallo, can you hear me? ' });
  assert.equal((await transcribe({ provider: 'openai', apiKey: 'k', model: 'm', wav })).text, 'Hallo, can you hear me?');
  globalThis.fetch = async () =>
    Response.json({ candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'Ja, let me check.' }] } }] });
  assert.equal((await transcribe({ provider: 'gemini', apiKey: 'k', model: 'gemini-3.8-flash', wav })).text, 'Ja, let me check.');
});

test('transcribe returns a confidence, and asks again without logprobs if refused', async () => {
  const wav = encodeWav(new Float32Array(160));
  globalThis.fetch = async () => Response.json({ text: 'Interessant.', logprobs: [{ token: 'Inter', logprob: Math.log(0.2) }] });
  const sure = await transcribe({ provider: 'openai', apiKey: 'k', model: 'gpt-4o-transcribe', wav });
  assert.ok(Math.abs(sure.confidence - 0.2) < 1e-9);
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(init.body.get('include[]'));
    return sent.length === 1
      ? Response.json({ error: { message: "Unsupported parameter: 'include'." } }, { status: 400 })
      : Response.json({ text: 'Hallo.' });
  };
  const plain = await transcribe({ provider: 'openai', apiKey: 'k', model: 'gpt-4o-mini-transcribe-2099', wav });
  assert.deepEqual(sent, ['logprobs', null]);
  assert.equal(plain.text, 'Hallo.');
  assert.equal(plain.confidence, null);
});

test('transcribe tries once more when the server is busy', async () => {
  const wav = encodeWav(new Float32Array(160));
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return calls === 1 ? Response.json({ error: { message: 'busy' } }, { status: 429 }) : Response.json({ text: 'Genau.' });
  };
  assert.equal((await transcribe({ provider: 'openai', apiKey: 'k', model: 'm', wav, retryDelayMs: 1 })).text, 'Genau.');
  assert.equal(calls, 2);
});

test('transcribe explains a rejected key, does not retry it, and needs a key', async () => {
  const wav = encodeWav(new Float32Array(160));
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return Response.json({ error: { message: 'Incorrect API key' } }, { status: 401 });
  };
  await assert.rejects(transcribe({ provider: 'openai', apiKey: 'bad', model: 'm', wav, retryDelayMs: 1 }), (err) => err.status === 401);
  assert.equal(calls, 1);
  await assert.rejects(transcribe({ provider: 'openai', apiKey: '', model: 'm', wav }), (err) => err.code === 'no_key');
});

test('settings keep voice options and fill defaults', () => {
  const s = normalizeSettings({ speechModels: { openai: ' gpt-4o-mini-transcribe ' }, voiceMic: 1, speechLanguages: '  ', speechTerms: ' Jürgen ' });
  assert.equal(s.speechTerms, 'Jürgen');
  assert.equal(normalizeSettings({}).speechTerms, '');
  assert.equal(s.speechModels.openai, 'gpt-4o-mini-transcribe');
  assert.equal(s.speechModels.gemini, '');
  assert.equal(s.speechLanguages, 'German, English');
  assert.equal(s.voiceMic, true);
});
