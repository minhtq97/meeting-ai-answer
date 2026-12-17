// OpenAI (Chat Completions) and Google Gemini (generateContent) clients.
// Both stream the answer; onText gets each new piece and the text so far.

import { readSSE } from './sse.js';
import { PROVIDERS } from './settings.js';

const OPENAI_BASE = 'https://api.openai.com/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export class ProviderError extends Error {
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
  }
}

const labelOf = (provider) => PROVIDERS[provider]?.label || provider;

// Reasoning models think before they write the first word. A short spoken
// answer needs little of that, so each model gets the lowest effort its family
// accepts ('' keeps the model's default).
//   gpt-5, gpt-5-mini, gpt-5-nano   minimal (default medium)
//   gpt-5.1 to gpt-5.4, gpt-6-luna  none    (gpt-6-luna defaults to medium)
//   newer gpt and o-series          low
export function openaiEffort(model) {
  if (/(^|-)pro(-|$)|chat|search|^o1-mini/.test(model)) return '';
  if (/^gpt-5(-mini|-nano)?(-\d{4}-\d{2}-\d{2})?$/.test(model)) return 'minimal';
  if (/^gpt-5\.[1-4](\D|$)|^gpt-6-luna/.test(model)) return 'none';
  if (/^(gpt-[5-9]|o\d)/.test(model)) return 'low';
  return '';
}

// Gemini 3 thinks at "medium" by default; "low" answers sooner ("minimal"
// fails on Gemini 3.8 Flash). Lite models already default to a lower level.
const geminiThinking = (id) => (/^gemini-3/.test(id) && !/lite/.test(id) ? 'low' : '');

// Safety nets against a runaway answer; the prompt already asks for a short
// one. Thinking tokens count against the limit, so thinking models get more.
const MAX_OUTPUT_TOKENS = { fast: 1_500, thinking: 4_000 };

// `lean: false` sends none of the effort, thinking and limit settings, for a
// model that refused them. `maxOutput` raises the limit for longer texts
// (meeting summaries); thinking models get room to think on top.
export function buildRequest(provider, { apiKey, model, system, user, lean = true, maxOutput = 0 }) {
  const caps = maxOutput ? { fast: maxOutput, thinking: maxOutput + 2_500 } : MAX_OUTPUT_TOKENS;
  if (provider === 'openai') {
    const body = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
    const effort = openaiEffort(model);
    if (lean && effort) body.reasoning_effort = effort;
    const reasoning = /^(gpt-[5-9]|o\d)/.test(model);
    const limit = !reasoning || effort === 'none' || effort === 'minimal' ? 'fast' : effort === 'low' ? 'thinking' : '';
    if (lean && limit) body.max_completion_tokens = caps[limit];
    return {
      url: `${OPENAI_BASE}/chat/completions`,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      },
    };
  }
  if (provider === 'gemini') {
    const id = model.replace(/^models\//, '');
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
    };
    if (lean) {
      body.generationConfig = { maxOutputTokens: caps.thinking };
      const level = geminiThinking(id);
      if (level) body.generationConfig.thinkingConfig = { thinkingLevel: level };
    }
    return {
      url: `${GEMINI_BASE}/models/${encodeURIComponent(id)}:streamGenerateContent?alt=sse`,
      init: {
        method: 'POST',
        // The key goes in a header, not the URL, so it stays out of logs.
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
      },
    };
  }
  throw new ProviderError(`Unknown provider: ${provider}`);
}

export function parseChunk(provider, data) {
  if (provider === 'openai' && data === '[DONE]') return { text: '', finish: null };
  let json;
  try {
    json = JSON.parse(data);
  } catch {
    return { text: '', finish: null };
  }
  if (json.error) {
    throw new ProviderError(json.error.message || `${labelOf(provider)} error`, { status: Number(json.error.code) || 0 });
  }
  if (provider === 'openai') {
    const choice = json.choices?.[0];
    const usage = json.usage && {
      input: json.usage.prompt_tokens || 0,
      output: json.usage.completion_tokens || 0,
      cached: json.usage.prompt_tokens_details?.cached_tokens || 0,
    };
    return { text: choice?.delta?.content || '', finish: choice?.finish_reason || null, usage };
  }
  if (json.promptFeedback?.blockReason) {
    throw new ProviderError(`Gemini blocked the prompt (${json.promptFeedback.blockReason}).`, { code: 'blocked' });
  }
  const candidate = json.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter((part) => typeof part.text === 'string' && !part.thought)
    .map((part) => part.text)
    .join('');
  const meta = json.usageMetadata;
  const usage = meta && {
    input: meta.promptTokenCount || 0,
    output: (meta.candidatesTokenCount || 0) + (meta.thoughtsTokenCount || 0),
    cached: meta.cachedContentTokenCount || 0,
  };
  return { text, finish: candidate?.finishReason || null, usage };
}

export async function errorFromResponse(provider, response, model) {
  let detail = '';
  try {
    const body = await response.text();
    try {
      const json = JSON.parse(body);
      detail = json.error?.message || json.message || body;
    } catch {
      detail = body;
    }
  } catch {
    // The body is optional; the status alone is enough to explain.
  }
  detail = String(detail).trim().slice(0, 300);
  const label = labelOf(provider);
  const { status } = response;
  let message;
  if (status === 401 || status === 403 || (status === 400 && /api key/i.test(detail))) {
    message = `${label} rejected the API key (${status}). Check it in Settings.`;
  } else if (status === 404) {
    message = `${label} could not find the model "${model}" (404). Pick another model in Settings.`;
  } else if (status === 429) {
    message = `${label} rate limit or quota reached (429). Wait a moment or check your plan.`;
  } else if (status >= 500) {
    message = `${label} had a server error (${status}). Try again.`;
  } else {
    message = `${label} returned an error (${status}).`;
  }
  return new ProviderError(detail ? `${message}\n${detail}` : message, { status });
}

// Models that refused the lean settings; they get plain requests from now on.
const plainModels = new Set();
const refusesLean = (error) =>
  error.status === 400 && /reasoning|thinking|max_completion_tokens|maxOutputTokens/i.test(error.message);

async function send(provider, url, init) {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (init.signal?.aborted) throw err;
    throw new ProviderError(`Could not reach ${labelOf(provider)}: ${err.message}`, { code: 'network' });
  }
}

export async function streamAnswer({ provider, apiKey, model, system, user, signal, onText, maxOutput = 0 }) {
  const label = labelOf(provider);
  if (!apiKey) throw new ProviderError(`Add your ${label} API key in Settings.`, { code: 'no_key' });
  if (!model) throw new ProviderError(`Pick a ${label} model in Settings.`, { code: 'no_model' });
  const id = `${provider}:${model}`;
  const lean = !plainModels.has(id);
  const { url, init } = buildRequest(provider, { apiKey, model, system, user, lean, maxOutput });
  let response = await send(provider, url, { ...init, signal });
  if (!response.ok) {
    const error = await errorFromResponse(provider, response, model);
    if (!lean || !refusesLean(error)) throw error;
    // An effort or thinking level this model does not take: ask again without it.
    plainModels.add(id);
    const plain = buildRequest(provider, { apiKey, model, system, user, lean: false });
    response = await send(provider, plain.url, { ...plain.init, signal });
    if (!response.ok) throw await errorFromResponse(provider, response, model);
  }

  let text = '';
  let finish = null;
  let usage = null;
  await readSSE(response, (event) => {
    const chunk = parseChunk(provider, event.data);
    if (chunk.finish) finish = chunk.finish;
    if (chunk.usage) usage = chunk.usage;
    if (chunk.text) {
      text += chunk.text;
      onText?.(chunk.text, text);
    }
  });
  return { text, finish, usage };
}

const byVersionDesc = (a, b) => b.localeCompare(a, undefined, { numeric: true });
const isOpenAIChatModel = (id) =>
  /^(gpt-|o\d|chatgpt-)/.test(id) &&
  !/(audio|realtime|tts|transcribe|image|embedding|search|moderation|dall-e|whisper|codex|instruct)/.test(id);
const isGeminiTextModel = (id) =>
  /^gemini-/.test(id) && !/(tts|embedding|image|live|native-audio|robotics|computer-use)/.test(id);

export async function listModels(provider, apiKey, { signal } = {}) {
  if (!apiKey) throw new ProviderError('Enter the API key first.', { code: 'no_key' });
  const isOpenAI = provider === 'openai';
  const response = await send(
    provider,
    isOpenAI ? `${OPENAI_BASE}/models` : `${GEMINI_BASE}/models?pageSize=1000`,
    { headers: isOpenAI ? { Authorization: `Bearer ${apiKey}` } : { 'x-goog-api-key': apiKey }, signal },
  );
  if (!response.ok) throw await errorFromResponse(provider, response, '');
  const json = await response.json();
  if (isOpenAI) return (json.data || []).map((m) => m.id).filter(isOpenAIChatModel).sort(byVersionDesc);
  return (json.models || [])
    .filter((m) => m.supportedGenerationMethods?.includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter(isGeminiTextModel)
    .sort(byVersionDesc);
}

// Reads the text of a PDF once, for the knowledge base. Both providers read
// PDFs natively: OpenAI as a "file" content part, Gemini as inline_data.
export async function extractPdfText({ provider, apiKey, model, filename, base64, signal }) {
  const label = labelOf(provider);
  if (!apiKey) {
    throw new ProviderError(`Add your ${label} API key in Settings first: it is used to read PDF files.`, {
      code: 'no_key',
    });
  }
  const instruction =
    'Extract all the text of this document as plain text. Keep headings, lists and line breaks. Do not summarize, translate or add anything.';
  let url;
  let headers;
  let body;
  if (provider === 'openai') {
    url = `${OPENAI_BASE}/chat/completions`;
    headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` };
    body = {
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', file: { filename, file_data: `data:application/pdf;base64,${base64}` } },
            { type: 'text', text: instruction },
          ],
        },
      ],
    };
  } else {
    const id = model.replace(/^models\//, '');
    url = `${GEMINI_BASE}/models/${encodeURIComponent(id)}:generateContent`;
    headers = { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey };
    body = {
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'application/pdf', data: base64 } }, { text: instruction }] }],
    };
    if (geminiThinking(id)) body.generationConfig = { thinkingConfig: { thinkingLevel: geminiThinking(id) } };
  }
  const response = await send(provider, url, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!response.ok) throw await errorFromResponse(provider, response, model);
  const json = await response.json();
  const text =
    provider === 'openai'
      ? json.choices?.[0]?.message?.content
      : (json.candidates?.[0]?.content?.parts || [])
          .filter((part) => !part.thought)
          .map((part) => part.text || '')
          .join('');
  if (!text?.trim()) throw new ProviderError(`${label} returned no text for ${filename}.`);
  return text.trim();
}

export async function testKey({ provider, apiKey, model, signal }) {
  const { text } = await streamAnswer({
    provider,
    apiKey,
    model,
    signal,
    system: 'Reply with the single word OK.',
    user: 'Test',
  });
  return text.trim();
}
