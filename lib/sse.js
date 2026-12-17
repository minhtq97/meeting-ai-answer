// Minimal Server-Sent Events reader for streamed AI responses. Both OpenAI
// and Gemini (with alt=sse) send `data: {json}` lines separated by blank lines.

export function createSSEParser(onEvent) {
  let buffer = '';
  let data = [];
  let event = '';

  const handleLine = (line) => {
    if (line === '') {
      if (data.length) onEvent({ event: event || 'message', data: data.join('\n') });
      data = [];
      event = '';
      return;
    }
    if (line.startsWith(':')) return; // comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
  };

  return {
    push(chunk) {
      buffer += chunk;
      // A trailing \r may be the first half of \r\n, so it waits for the next chunk.
      const cut = buffer.endsWith('\r') ? buffer.length - 1 : buffer.length;
      const lines = buffer.slice(0, cut).replace(/\r\n?/g, '\n').split('\n');
      buffer = lines.pop() + buffer.slice(cut);
      for (const line of lines) handleLine(line);
    },
    end() {
      if (buffer) handleLine(buffer.replace(/\r$/, ''));
      buffer = '';
      handleLine('');
    },
  };
}

export async function readSSE(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSSEParser(onEvent);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.end();
  } catch (err) {
    reader.cancel().catch(() => {});
    throw err;
  }
}
