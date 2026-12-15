import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { createGateway, createGatewayServer, createGatewayHandler } from '../src/index.js';
import { parseSSE } from '../src/sse.js';
import { upstream, bodyOf, reply, streamReply, event, deferred, provider } from './helpers.js';

const KEY = 'local-gateway-test-key';
const headers = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const chat = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };

async function fixture(t, handler, options = {}) {
  const baseURL = await upstream(t, async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ group: 'default', data: [{ id: 'm', free: true }] }));
    if (handler) return handler(req, res);
    await bodyOf(req);
    reply(res, '<h1>OK</h1>');
  });
  const gateway = await createGateway({ providers: [provider('agnes', baseURL, { discover: true })], requestTimeoutMs: 3000 });
  const server = createGatewayServer(gateway, { apiKey: KEY, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await server.shutdown({ timeoutMs: 100 }); });
  return { gateway, server, url: `http://127.0.0.1:${server.address().port}` };
}

async function post(url, path, body, extra = {}) {
  return fetch(url + path, { method: 'POST', headers, body: JSON.stringify(body), ...extra });
}

test('健康检查不需要密钥，不调用上游；模型目录需要鉴权', async (t) => {
  let calls = 0;
  const { url } = await fixture(t, (_req, res) => { calls++; reply(res); });
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal((await fetch(url + '/v1/models')).status, 401);
  const response = await fetch(url + '/v1/models', { headers });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data.map((m) => m.id), ['auto', 'group/chat', 'agnes/m']);
  assert.equal(calls, 0);
});

test('Chat HTTP 返回 HTML，网关访问密钥不会被当成上游密钥', async (t) => {
  const { url } = await fixture(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer agnes-upstream-secret');
    assert.equal((await bodyOf(req)).model, 'm');
    reply(res, '<h1>OK</h1>');
  });
  const response = await post(url, '/v1/chat/completions', chat);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-gateway-provider'), 'agnes');
  assert.equal(response.headers.get('x-gateway-model'), 'agnes%2Fm');
  const body = await response.json();
  assert.equal(body.model, 'auto');
  assert.equal(body.choices[0].message.content, '<h1>OK</h1>');
});

test('Responses 和 Messages HTTP 文本接口可通过同一 Chat 上游', async (t) => {
  const { url } = await fixture(t);
  const responses = await post(url, '/v1/responses', { model: 'auto', input: 'hello', max_output_tokens: 64 });
  assert.equal(responses.status, 200);
  const r = await responses.json();
  assert.equal(r.object, 'response');
  assert.equal(r.output.find((o) => o.type === 'message').content[0].text, '<h1>OK</h1>');
  const messages = await post(url, '/v1/messages', { ...chat, max_tokens: 64 }, {
    headers: { 'x-api-key': KEY, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
  });
  assert.equal(messages.status, 200);
  const m = await messages.json();
  assert.equal(m.type, 'message');
  assert.equal(m.content[0].text, '<h1>OK</h1>');
});

test('三种协议的 HTTP SSE 均能结束，禁用代理缓冲', async (t) => {
  const { url } = await fixture(t, async (req, res) => { await bodyOf(req); streamReply(res, 'hello'); });
  for (const [path, body, end] of [
    ['/v1/chat/completions', chat, '[DONE]'],
    ['/v1/responses', { model: 'auto', input: 'hello' }, 'response.completed'],
    ['/v1/messages', { ...chat, max_tokens: 64 }, 'message_stop'],
  ]) {
    const response = await post(url, path, { ...body, stream: true });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const frames = [];
    for await (const frame of parseSSE(response.body)) frames.push(frame);
    assert.ok(frames.some((f) => f.data === end || f.event === end || JSON.parse(f.data).type === end));
  }
});

test('未允许的浏览器来源被拒绝，不能触发模型调用', async (t) => {
  let calls = 0;
  const { url } = await fixture(t, (_req, res) => { calls++; reply(res); });
  const response = await post(url, '/v1/chat/completions', chat, { headers: { ...headers, Origin: 'https://untrusted.example' } });
  assert.equal(response.status, 403);
  assert.equal(calls, 0);
});

test('不支持的接口、方法和 token 精确计数明确报错', async (t) => {
  const { url } = await fixture(t);
  assert.equal((await fetch(url + '/missing', { headers })).status, 404);
  assert.equal((await fetch(url + '/v1/chat/completions', { headers })).status, 405);
  const count = await post(url, '/v1/messages/count_tokens', chat);
  assert.equal(count.status, 501);
  assert.equal((await count.json()).type, 'error');
});

test('错误 JSON、错误媒体类型和过大请求不调用上游', async (t) => {
  let calls = 0;
  const { url } = await fixture(t, (_req, res) => { calls++; reply(res); }, { maxBodyBytes: 128 });
  assert.equal((await fetch(url + '/v1/chat/completions', { method: 'POST', headers, body: '{' })).status, 400);
  assert.equal((await post(url, '/v1/chat/completions', chat, { headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await post(url, '/v1/chat/completions', { ...chat, extra: 'x'.repeat(1024) })).status, 413);
  assert.equal(calls, 0);
});

test('流式断开以错误事件结束，不伪造成功完成', async (t) => {
  const { url } = await fixture(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { content: 'partial' });
    res.end();
  });
  const response = await post(url, '/v1/responses', { model: 'auto', input: 'hello', stream: true });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(text.includes('partial'));
  assert.ok(text.includes('error') || text.includes('response.failed'));
  assert.ok(!text.includes('response.completed'));
});

test('背压等待受网关总 deadline 控制，不遗留 drain 监听', { timeout: 3000 }, async (t) => {
  const url = await upstream(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { content: 'first' });
  });
  const gateway = await createGateway({ providers: [provider('a', url)], requestTimeoutMs: 200 });
  const wrote = deferred();
  class BlockedResponse extends EventEmitter {
    headersSent = false;
    destroyed = false;
    writableEnded = false;
    setHeader() {}
    writeHead() { this.headersSent = true; }
    write() { wrote.resolve(); return false; }
    end() { this.writableEnded = true; }
    destroy() { this.destroyed = true; this.emit('close'); }
  }
  const request = Readable.from([Buffer.from(JSON.stringify({ ...chat, stream: true }))]);
  request.url = '/v1/chat/completions';
  request.method = 'POST';
  request.headers = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
  const response = new BlockedResponse();
  t.after(() => { response.destroy(); gateway.close(); });
  let ended = false;
  const pending = createGatewayHandler(gateway, { apiKey: KEY })(request, response).then(() => { ended = true; });
  await wrote.promise;
  const root = [...gateway.activeRequests][0];
  await once(root.signal, 'abort');
  await setImmediate();
  assert.equal(ended, true);
  await pending;
  assert.equal(response.destroyed, true);
  assert.equal(response.listenerCount('drain'), 0);
  assert.equal(gateway.activeRequests.size, 0);
});

test('HTTP 客户端取消流时关闭上游并释放并发位置', async (t) => {
  const closed = deferred();
  const { url, gateway } = await fixture(t, async (req, res) => {
    await bodyOf(req);
    res.setHeader('Content-Type', 'text/event-stream');
    res.once('close', closed.resolve);
    event(res, { content: 'first' });
  });
  const controller = new AbortController();
  const response = await post(url, '/v1/chat/completions', { ...chat, stream: true }, { signal: controller.signal });
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();
  await closed.promise;
  await reader.cancel().catch(() => {});
  reader.releaseLock();
  assert.equal(gateway.activeRequests.size, 0);
  assert.equal(gateway.states.get('agnes').active, 0);
});

test('优雅退出等待已开始的请求完成', async (t) => {
  const arrived = deferred();
  const release = deferred();
  const { url, server, gateway } = await fixture(t, async (req, res) => { await bodyOf(req); arrived.resolve(); await release.promise; reply(res); });
  const pending = post(url, '/v1/chat/completions', chat);
  await arrived.promise;
  const stopping = server.shutdown({ timeoutMs: 2000 });
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'OK');
  await stopping;
  assert.equal(gateway.closed, true);
});
