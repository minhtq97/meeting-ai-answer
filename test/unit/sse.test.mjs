import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createSSEParser, readSSE } from '../../lib/sse.js';

function collect(chunks) {
  const events = [];
  const parser = createSSEParser((event) => events.push(event));
  for (const chunk of chunks) parser.push(chunk);
  parser.end();
  return events;
}

test('parses events split across chunks', () => {
  const events = collect(['data: {"a"', ':1}\n', '\ndata: [DONE]\n\n']);
  assert.deepEqual(
    events.map((e) => e.data),
    ['{"a":1}', '[DONE]'],
  );
});

test('handles \\r\\n line endings, even when split between chunks', () => {
  const events = collect(['data: one\r', '\n\r\ndata: two\r\n', '\r\n']);
  assert.deepEqual(
    events.map((e) => e.data),
    ['one', 'two'],
  );
});

test('joins multi-line data and keeps the event name', () => {
  const events = collect(['event: delta\ndata: a\ndata: b\n\n']);
  assert.deepEqual(events, [{ event: 'delta', data: 'a\nb' }]);
});

test('ignores comments and flushes an unterminated last event', () => {
  const events = collect([': keep-alive\n\n', 'data: last']);
  assert.deepEqual(
    events.map((e) => e.data),
    ['last'],
  );
});

test('readSSE reads a streamed Response body', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: x\n'));
      controller.enqueue(encoder.encode('\ndata: y\n\n'));
      controller.close();
    },
  });
  const seen = [];
  await readSSE(new Response(body), (event) => seen.push(event.data));
  assert.deepEqual(seen, ['x', 'y']);
});
