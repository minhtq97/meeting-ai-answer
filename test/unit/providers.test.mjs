import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { ProviderError, buildRequest, listModels, openaiEffort, parseChunk, streamAnswer } from '../../lib/providers.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function sseResponse(lines, init = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' }, ...init });
}

function mockFetch(respond) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return respond(url, init);
  };
  return calls;
}

const ask = { system: 'rules', user: 'question' };

test('OpenAI request streams chat completions with a bearer key', () => {
  const { url, init } = buildRequest('openai', { apiKey: 'sk-test', model: 'gpt-5.4-mini', ...ask });
  assert.equal(url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(init.headers.Authorization, 'Bearer sk-test');
  const body = JSON.parse(init.body);
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.max_completion_tokens, 1500);
  assert.equal(body.model, 'gpt-5.4-mini');
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'question' },
  ]);
});

test('Gemini request keeps the key out of the URL and lowers thinking for Gemini 3', () => {
  const { url, init } = buildRequest('gemini', { apiKey: 'AIza-test', model: 'models/gemini-3.8-flash', ...ask });
  assert.equal(
    url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse',
  );
  assert.doesNotMatch(url, /AIza/);
  assert.equal(init.headers['x-goog-api-key'], 'AIza-test');
  const body = JSON.parse(init.body);
  assert.deepEqual(body.systemInstruction, { parts: [{ text: 'rules' }] });
  assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: 'question' }] }]);
  assert.deepEqual(body.generationConfig, { maxOutputTokens: 4000, thinkingConfig: { thinkingLevel: 'low' } });

  const lite = JSON.parse(buildRequest('gemini', { apiKey: 'k', model: 'gemini-3.5-flash-lite', ...ask }).init.body);
  assert.deepEqual(lite.generationConfig, { maxOutputTokens: 4000 });
  const old = JSON.parse(buildRequest('gemini', { apiKey: 'k', model: 'gemini-2.5-flash', ...ask }).init.body);
  assert.deepEqual(old.generationConfig, { maxOutputTokens: 4000 });
});

test('each OpenAI model gets the lowest reasoning effort it takes', () => {
  const effort = (model) => JSON.parse(buildRequest('openai', { apiKey: 'k', model, ...ask }).init.body);
  assert.equal(openaiEffort('gpt-5-mini'), 'minimal');
  assert.equal(openaiEffort('gpt-5-nano-2025-08-07'), 'minimal');
  assert.equal(openaiEffort('gpt-5.1'), 'none');
  assert.equal(openaiEffort('gpt-5.4-nano'), 'none');
  assert.equal(openaiEffort('gpt-6-luna'), 'none');
  assert.equal(openaiEffort('gpt-5.5'), 'low');
  assert.equal(openaiEffort('o4-mini'), 'low');
  assert.equal(openaiEffort('gpt-5-pro'), '');
  assert.equal(openaiEffort('gpt-5-chat-latest'), '');
  assert.equal(openaiEffort('gpt-4.1-mini'), '');

  assert.equal(effort('gpt-5.5').max_completion_tokens, 4000, 'room for some thinking');
  const plain = effort('gpt-4.1-mini');
  assert.equal(plain.reasoning_effort, undefined);
  assert.equal(plain.max_completion_tokens, 1500);
  const pro = effort('gpt-5-pro');
  assert.equal(pro.reasoning_effort, undefined);
  assert.equal(pro.max_completion_tokens, undefined, 'no limit when the thinking is unknown');
});

test('a model that refuses the effort is asked again without it, and remembered', async () => {
  const calls = mockFetch((_url, init) =>
    JSON.parse(init.body).reasoning_effort
      ? Response.json(
          { error: { message: "Unsupported value: 'reasoning_effort' does not support 'minimal' with this model.", code: 'unsupported_value' } },
          { status: 400 },
        )
      : sseResponse(['data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n']),
  );
  const first = await streamAnswer({ provider: 'openai', apiKey: 'sk', model: 'gpt-5-mini-2026-01-01', ...ask });
  assert.equal(first.text, 'OK');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.reasoning_effort, undefined);
  assert.equal(calls[1].body.max_completion_tokens, undefined);
  await streamAnswer({ provider: 'openai', apiKey: 'sk', model: 'gpt-5-mini-2026-01-01', ...ask });
  assert.equal(calls.length, 3, 'the next answer goes plain at once');

  mockFetch(() => Response.json({ error: { message: 'API key not valid.' } }, { status: 400 }));
  await assert.rejects(
    streamAnswer({ provider: 'gemini', apiKey: 'bad', model: 'gemini-3.8-flash', ...ask }),
    /rejected the API key/,
  );
});

test('parseChunk reads deltas and skips Gemini thought parts', () => {
  assert.deepEqual(parseChunk('openai', '{"choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}'), {
    text: 'Hi',
    finish: null,
    usage: undefined,
  });
  assert.deepEqual(parseChunk('openai', '[DONE]'), { text: '', finish: null });
  const gemini = parseChunk(
    'gemini',
    '{"candidates":[{"content":{"parts":[{"text":"plan","thought":true},{"text":"Answer"}]},"finishReason":"STOP"}]}',
  );
  assert.deepEqual(gemini, { text: 'Answer', finish: 'STOP', usage: undefined });
  assert.throws(() => parseChunk('openai', '{"error":{"message":"boom"}}'), ProviderError);
});

test('streamAnswer streams OpenAI text piece by piece, with token usage', async () => {
  const calls = mockFetch(() =>
    sseResponse([
      'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"The meeting "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"is at 3pm."},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":1024}}}\n\n',
      'data: [DONE]\n\n',
    ]),
  );
  const pieces = [];
  const result = await streamAnswer({
    provider: 'openai',
    apiKey: 'sk-test',
    model: 'gpt-5.4-mini',
    ...ask,
    onText: (piece, full) => pieces.push([piece, full]),
  });
  assert.equal(result.text, 'The meeting is at 3pm.');
  assert.equal(result.finish, 'stop');
  assert.deepEqual(result.usage, { input: 1200, output: 40, cached: 1024 });
  assert.deepEqual(pieces.at(-1), ['is at 3pm.', 'The meeting is at 3pm.']);
  assert.equal(calls.length, 1);
});

test('streamAnswer streams Gemini text', async () => {
  mockFetch(() =>
    sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Xin "}],"role":"model"}}]}\r\n\r\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"chào"}],"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":900,"candidatesTokenCount":30,"thoughtsTokenCount":12}}\r\n\r\n',
    ]),
  );
  const result = await streamAnswer({ provider: 'gemini', apiKey: 'AIza', model: 'gemini-3.8-flash', ...ask });
  assert.equal(result.text, 'Xin chào');
  assert.deepEqual(result.usage, { input: 900, output: 42, cached: 0 });
});

test('errors explain what to fix', async () => {
  await assert.rejects(
    streamAnswer({ provider: 'openai', apiKey: '', model: 'gpt-5.4-mini', ...ask }),
    (err) => err instanceof ProviderError && err.code === 'no_key' && /Settings/.test(err.message),
  );

  mockFetch(() => new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 }));
  await assert.rejects(
    streamAnswer({ provider: 'openai', apiKey: 'sk-bad', model: 'gpt-5.4-mini', ...ask }),
    (err) => err.status === 401 && /rejected the API key/.test(err.message) && /Incorrect API key/.test(err.message),
  );

  mockFetch(() => new Response(JSON.stringify({ error: { code: 400, message: 'API key not valid.' } }), { status: 400 }));
  await assert.rejects(
    streamAnswer({ provider: 'gemini', apiKey: 'bad', model: 'gemini-3.8-flash', ...ask }),
    /Google Gemini rejected the API key/,
  );

  mockFetch(() => new Response('{}', { status: 404 }));
  await assert.rejects(
    streamAnswer({ provider: 'gemini', apiKey: 'k', model: 'gemini-9', ...ask }),
    /could not find the model "gemini-9"/,
  );

  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(
    streamAnswer({ provider: 'openai', apiKey: 'k', model: 'm', ...ask }),
    (err) => err.code === 'network' && /Could not reach OpenAI/.test(err.message),
  );
});

test('an abort stops the stream and is not turned into a provider error', async () => {
  const controller = new AbortController();
  globalThis.fetch = async (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  const pending = streamAnswer({ provider: 'openai', apiKey: 'k', model: 'm', ...ask, signal: controller.signal });
  controller.abort('no-question');
  await assert.rejects(pending, (err) => err === 'no-question');
});

test('listModels keeps text models only, newest first', async () => {
  mockFetch((url) => {
    if (url.includes('openai')) {
      return Response.json({
        data: [{ id: 'gpt-5.4-mini' }, { id: 'text-embedding-3-small' }, { id: 'gpt-6-luna' }, { id: 'whisper-1' }],
      });
    }
    return Response.json({
      models: [
        { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      ],
    });
  });
  assert.deepEqual(await listModels('openai', 'sk'), ['gpt-6-luna', 'gpt-5.4-mini']);
  assert.deepEqual(await listModels('gemini', 'AIza'), ['gemini-3.8-flash', 'gemini-3.5-flash-lite']);
});
