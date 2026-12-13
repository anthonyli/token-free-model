import { createServer } from 'node:http';

export async function upstream(t, handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => { if (!res.destroyed) { res.statusCode = 500; res.end(); } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

export async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function reply(res, text = 'OK') {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'native-model',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }));
}

export function event(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream', object: 'chat.completion.chunk', created: 1, model: 'native-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

export function streamReply(res, text = 'OK') {
  res.setHeader('Content-Type', 'text/event-stream');
  event(res, { role: 'assistant' });
  event(res, { content: text });
  event(res, {}, 'stop');
  res.end('data: [DONE]\n\n');
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

export function provider(id, baseURL, extra = {}) {
  return { id, baseURL, apiKey: `${id}-upstream-secret`, free: true, models: ['m'], ...extra };
}
