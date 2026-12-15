import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/index.js';
import { upstream, bodyOf, reply, event, streamReply, deferred, provider } from './helpers.js';

const input = (model = 'auto', rest = {}) => ({ model, messages: [{ role: 'user', content: 'hello' }], ...rest });

async function make(t, config, options) {
  const gateway = await createGateway(config, options);
  t.after(() => gateway.close());
  return gateway;
}

test('SDK 可嵌入，密钥仅发往配置的上游，公开模型名保持 auto', async (t) => {
  const url = await upstream(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer agnes-upstream-secret');
    if (req.url === '/v1/models') return res.end(JSON.stringify({ group: 'default', data: [{ id: 'm', free: true }] }));
    const body = await bodyOf(req);
    assert.equal(body.model, 'm');
    reply(res, '<h1>OK</h1>');
  });
  const logs = [];
  const gateway = await make(t, { providers: [provider('agnes', url, { discover: true })] }, { onEvent: (event) => logs.push(event) });
  const result = await gateway.chatCompletions(input());
  assert.equal(result.model, 'auto');
  assert.equal(result.choices[0].message.content, '<h1>OK</h1>');
  assert.equal(logs.at(-1).type, 'completed');
  assert.ok(!JSON.stringify(logs).includes('upstream-secret'));
  assert.ok(!JSON.stringify(gateway.sources()).includes('upstream-secret'));
});

test('auto 在 429 后切到下一服务商，并遵守共享额度冷却', async (t) => {
  let first = 0;
  let second = 0;
  const a = await upstream(t, (_req, res) => {
    first++;
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  });
  const b = await upstream(t, (_req, res) => { second++; reply(res, 'backup'); });
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)] });
  assert.equal((await gateway.chatCompletions(input())).choices[0].message.content, 'backup');
  await gateway.chatCompletions(input());
  assert.equal(first, 1);
  assert.equal(second, 2);
  assert.ok(gateway.sources()[0].cooldownUntil > Date.now() + 50_000);
});

test('同服务商的一个模型失败，不会禁止切换到该服务商的其他模型', async (t) => {
  const tried = [];
  const url = await upstream(t, async (req, res) => {
    const { model } = await bodyOf(req);
    tried.push(model);
    if (model === 'broken') { res.writeHead(503); res.end(); }
    else reply(res, 'next model');
  });
  const gateway = await make(t, { providers: [provider('a', url, { models: ['broken', 'working'] })] });
  assert.equal((await gateway.chatCompletions(input())).choices[0].message.content, 'next model');
  assert.deepEqual(tried, ['broken', 'working']);
});

test('指定模型失败不会换成其他模型', async (t) => {
  let second = 0;
  const a = await upstream(t, (_req, res) => { res.writeHead(503); res.end(); });
  const b = await upstream(t, (_req, res) => { second++; reply(res); });
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)] });
  await assert.rejects(gateway.chatCompletions(input('a/m')), (e) => e.status === 503 && e.code === 'upstream_error');
  assert.equal(second, 0);
});

test('不对普通参数错误或安全策略拒绝自动换模型', async (t) => {
  for (const [status, code] of [[400, 'invalid_parameter'], [403, 'content_policy_violation']]) {
    let second = 0;
    const a = await upstream(t, (_req, res) => { res.writeHead(status); res.end(JSON.stringify({ error: { code, message: 'rejected' } })); });
    const b = await upstream(t, (_req, res) => { second++; reply(res); });
    const gateway = await make(t, { providers: [provider('a', a), provider('b', b)] });
    await assert.rejects(gateway.chatCompletions(input()), (e) => e.status === status && !e.retryable);
    assert.equal(second, 0);
    assert.equal(gateway.sources()[0].cooldownUntil, null);
  }
});

test('没有显式声明免费的模型不被自动选择或列出', async (t) => {
  let calls = 0;
  const url = await upstream(t, (_req, res) => { calls++; reply(res); });
  const gateway = await make(t, { providers: [provider('a', url, { free: false })] });
  assert.deepEqual(gateway.models().data.map((m) => m.id), ['auto']);
  await assert.rejects(gateway.chatCompletions(input()), { code: 'no_available_model' });
  await assert.rejects(gateway.chatCompletions(input('a/m')), { code: 'model_not_enabled' });
  assert.equal(calls, 0);
});

test('能力显式不支持时跳过候选，但不删除工具或结构化输出要求', async (t) => {
  let skipped = 0;
  const a = await upstream(t, (_req, res) => { skipped++; reply(res); });
  const b = await upstream(t, async (req, res) => {
    const body = await bodyOf(req);
    assert.equal(body.tools[0].function.name, 'edit');
    assert.equal(body.response_format.type, 'json_object');
    reply(res);
  });
  const gateway = await make(t, { providers: [provider('a', a, { capabilities: { tools: false } }), provider('b', b)] });
  await gateway.chatCompletions(input('auto', {
    tools: [{ type: 'function', function: { name: 'edit', parameters: { type: 'object' } } }],
    response_format: { type: 'json_object' },
  }));
  assert.equal(skipped, 0);
});

test('回环代理目录同步失败时仅保留诊断信息，停用旧型号', async (t) => {
  let healthy = true;
  const url = await upstream(t, (req, res) => {
    assert.equal(req.method, 'GET');
    if (!healthy) { res.writeHead(500); res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'one', free: true }, { id: 'two', free: true }, { id: 'one', free: true }] }));
  });
  const gateway = await make(t, { providers: [{ id: 'a', baseURL: url, free: true }] });
  const ids = ['auto', 'group/chat', 'a/one', 'a/two'];
  assert.deepEqual(gateway.models().data.map((m) => m.id), ids);
  healthy = false;
  const result = await gateway.refreshModels();
  assert.equal(result[0].ok, false);
  assert.deepEqual(gateway.models().data.map((m) => m.id), ['auto']);
  assert.match(gateway.sources()[0].priceStatus.reason, /500/);
  assert.deepEqual(gateway.sources()[0].discoveredModels, ['one', 'two']);
});

test('单独重试失败的来源只刷新它的目录，未知来源不会触发全量同步', async (t) => {
  const calls = [], events = [];
  const providers = ['a', 'b'].map((id) => ({ id, baseURL: `https://${id}.test/v1`, free: true }));
  let healthy = false;
  const gateway = await make(t, { providers }, {
    onEvent: (event) => events.push(event),
    fetch: async (url) => {
      calls.push(url);
      if (!healthy && url.startsWith('https://a.')) return new Response('', { status: 503 });
      return Response.json({ data: [{ id: 'm' }] });
    },
  });
  assert.match(gateway.sources()[0].refreshError, /503/);
  healthy = true;
  calls.length = 0;
  for (const id of ['missing', '', null, 0]) {
    await assert.rejects(gateway.refreshModels(id), { code: 'invalid_request' });
  }
  assert.deepEqual(await gateway.refreshModels('a'), [{ provider: 'a', ok: true, count: 1 }]);
  assert.deepEqual(calls, ['https://a.test/v1/models']);
  assert.equal(gateway.sources()[0].refreshError, null);
  assert.deepEqual(gateway.sources().map((source) => source.discoveredModels), [['m'], ['m']]);
  assert.deepEqual(events, [{ type: 'refreshed' }, { type: 'refreshed', provider: 'a' }]);
});

test('单独重试与全量同步重叠时共享同一来源的请求，其他来源照常刷新', async (t) => {
  const calls = [], events = [];
  const providers = ['a', 'b'].map((id) => ({ id, baseURL: `https://${id}.test/v1`, free: true }));
  let hold;
  const gateway = await make(t, { providers }, {
    onEvent: (event) => events.push(event),
    fetch: async (url) => {
      calls.push(url);
      if (url.startsWith('https://b.')) await hold?.promise;
      return Response.json({ data: [{ id: 'm' }] });
    },
  });
  for (const retryFirst of [true, false]) {
    calls.length = events.length = 0;
    hold = deferred();
    const first = retryFirst ? gateway.refreshModels('a') : gateway.refreshModels();
    const retry = gateway.refreshModels('a');
    const full = gateway.refreshModels();
    assert.equal(first, retryFirst ? retry : full);
    assert.equal(retry, gateway.refreshModels('a'));
    assert.equal(full, gateway.refreshModels());
    assert.deepEqual((await retry).map((r) => r.provider), ['a']);
    assert.deepEqual(events, [{ type: 'refreshed', provider: 'a' }]);
    hold.resolve();
    assert.deepEqual((await full).map((r) => r.provider), ['a', 'b']);
    assert.deepEqual(calls, ['https://a.test/v1/models', 'https://b.test/v1/models']);
    assert.deepEqual(events, [{ type: 'refreshed', provider: 'a' }, { type: 'refreshed' }]);
  }
});

test('无效或含混的模型名不会被当成任意转发地址', async (t) => {
  let calls = 0;
  const url = await upstream(t, (_req, res) => { calls++; reply(res); });
  const gateway = await make(t, { providers: [provider('a', url), provider('b', url)] });
  await assert.rejects(gateway.chatCompletions(input('m')), { code: 'invalid_request' });
  await assert.rejects(gateway.chatCompletions(input('https://example.com/secret')), { code: 'model_not_found' });
  assert.equal(calls, 0);
});

test('流式首内容前失败可切换，正常输出稳定的公共模型名', async (t) => {
  const a = await upstream(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { role: 'assistant' });
    res.end('data: {"error":{"status":503,"message":"busy"}}\n\n');
  });
  const b = await upstream(t, (_req, res) => streamReply(res, '流式回答'));
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)] });
  const stream = await gateway.chatCompletions(input('auto', { stream: true }));
  let text = '';
  for await (const chunk of stream) {
    assert.equal(chunk.model, 'auto');
    text += chunk.choices?.[0]?.delta?.content ?? '';
  }
  assert.equal(text, '流式回答');
  assert.equal(gateway.activeRequests.size, 0);
});

test('流式已输出后断开，不拼接另一个模型的回答', async (t) => {
  let second = 0;
  const a = await upstream(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { content: 'partial' });
    res.end();
  });
  const b = await upstream(t, (_req, res) => { second++; streamReply(res, 'wrong'); });
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)] });
  const stream = await gateway.chatCompletions(input('auto', { stream: true }));
  const text = [];
  await assert.rejects(async () => { for await (const chunk of stream) text.push(chunk.choices[0].delta.content); }, { code: 'upstream_stream_interrupted' });
  assert.ok(text.includes('partial'));
  assert.equal(second, 0);
  assert.equal(gateway.activeRequests.size, 0);
  let nextText = '';
  const next = await gateway.chatCompletions(input('auto', { stream: true }));
  for await (const chunk of next) nextText += chunk.choices[0].delta.content ?? '';
  assert.equal(nextText, 'wrong');
  assert.equal(second, 1);
});

test('最后一个候选同样受首内容超时限制', async (t) => {
  const url = await upstream(t, (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders(); });
  const gateway = await make(t, { providers: [provider('a', url)], firstTokenTimeoutMs: 30, requestTimeoutMs: 2000 });
  await assert.rejects(gateway.chatCompletions(input('auto', { stream: true })), { code: 'all_upstreams_unavailable' });
  assert.equal(gateway.activeRequests.size, 0);
});

test('非流式单次等待超时后仍有总预算尝试备用模型', async (t) => {
  const a = await upstream(t, async (req, _res) => { await bodyOf(req); });
  const b = await upstream(t, (_req, res) => reply(res, 'timeout backup'));
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)], attemptTimeoutMs: 30, requestTimeoutMs: 2000 });
  assert.equal((await gateway.chatCompletions(input())).choices[0].message.content, 'timeout backup');
});

test('总 deadline 在换模型后继续生效，不重新计算', async (t) => {
  const a = await upstream(t, (_req, res) => { res.writeHead(503); res.end(); });
  const b = await upstream(t, async (req, _res) => { await bodyOf(req); });
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)], attemptTimeoutMs: 2000, requestTimeoutMs: 80 });
  await assert.rejects(gateway.chatCompletions(input()), { code: 'request_timeout' });
  assert.equal(gateway.activeRequests.size, 0);
  assert.equal(gateway.sources()[1].cooldownUntil, null);
});

test('同额度池的多个渠道在 429 后一起冷却', async (t) => {
  let samePool = 0;
  const a = await upstream(t, (_req, res) => { res.writeHead(429); res.end(); });
  const b = await upstream(t, (_req, res) => { samePool++; reply(res); });
  const c = await upstream(t, (_req, res) => reply(res, 'different pool'));
  const gateway = await make(t, { providers: [provider('a', a, { quotaGroup: 'shared' }), provider('b', b, { quotaGroup: 'shared' }), provider('c', c)] });
  assert.equal((await gateway.chatCompletions(input())).choices[0].message.content, 'different pool');
  assert.equal(samePool, 0);
});

test('SDK 流可以在开始消费前取消并释放并发位置', async (t) => {
  const closed = deferred();
  const url = await upstream(t, (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.once('close', closed.resolve);
    event(res, { content: 'first' });
  });
  const gateway = await make(t, { providers: [provider('a', url)] });
  const stream = await gateway.chatCompletions(input('auto', { stream: true }));
  stream.cancel();
  await closed.promise;
  assert.equal(gateway.activeRequests.size, 0);
  assert.equal(gateway.states.get('a').active, 0);
});

test('SDK 和底层事件流在首次 next 前 return 也会释放资源', async (t) => {
  for (const raw of [false, true]) {
    const closed = deferred();
    const url = await upstream(t, (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.once('close', closed.resolve);
      event(res, { content: 'first' });
    });
    const gateway = await make(t, { providers: [provider('a', url)] });
    const stream = raw
      ? (await gateway.request('chat', input('auto', { stream: true }))).events
      : await gateway.chatCompletions(input('auto', { stream: true }));
    assert.equal((await stream.return()).done, true);
    await closed.promise;
    assert.equal(gateway.activeRequests.size, 0);
    assert.equal(gateway.states.get('a').active, 0);
  }
});

test('用户取消不继续尝试下一服务商，也不冷却账号', async (t) => {
  const arrived = deferred();
  let first = 0;
  let second = 0;
  const a = await upstream(t, async (req, res) => {
    await bodyOf(req);
    first++;
    if (first === 1) arrived.resolve();
    else reply(res);
  });
  const b = await upstream(t, (_req, res) => { second++; reply(res); });
  const gateway = await make(t, { providers: [provider('a', a), provider('b', b)] });
  const controller = new AbortController();
  const request = gateway.chatCompletions(input(), { signal: controller.signal });
  await arrived.promise;
  controller.abort();
  await assert.rejects(request, { code: 'request_cancelled' });
  assert.equal(second, 0);
  assert.equal(gateway.sources()[0].cooldownUntil, null);
  assert.equal(gateway.activeRequests.size, 0);
  await gateway.chatCompletions(input());
  assert.equal(first, 2);
});

test('并发已满时自动转到其他服务商，不无限排队', async (t) => {
  const arrived = deferred();
  const release = deferred();
  const a = await upstream(t, async (_req, res) => { arrived.resolve(); await release.promise; reply(res, 'first'); });
  const b = await upstream(t, (_req, res) => reply(res, 'second'));
  const gateway = await make(t, { providers: [provider('a', a, { maxConcurrency: 1 }), provider('b', b)] });
  const pending = gateway.chatCompletions(input());
  await arrived.promise;
  assert.equal((await gateway.chatCompletions(input())).choices[0].message.content, 'second');
  release.resolve();
  await pending;
});

test('配置模型白名单阻止目录中的图片视频模型进入 auto', async (t) => {
  const url = await upstream(t, (req, res) => {
    if (req.method === 'GET') res.end(JSON.stringify({ data: [{ id: 'chat', free: true }, { id: 'video', free: true }] }));
    else reply(res);
  });
  const gateway = await make(t, { providers: [provider('a', url, { models: ['chat'], discover: true })] });
  assert.deepEqual(gateway.models().data.map((m) => m.id), ['auto', 'group/chat', 'a/chat']);
  assert.deepEqual(gateway.sources()[0].discoveredModels, ['chat', 'video']);
});

test('客户端不能通过额外选路字段绕过宿主的模型白名单', async (t) => {
  let calls = 0;
  const url = await upstream(t, (_req, res) => { calls++; reply(res); });
  const gateway = await make(t, { providers: [provider('a', url)] });
  for (const extra of [{ models: ['paid'] }, { fallbacks: ['paid'] }, { provider: { order: ['paid'] } }, { base_url: 'https://elsewhere.example' }]) {
    await assert.rejects(gateway.chatCompletions(input('auto', extra)), { code: 'invalid_request' });
  }
  assert.equal(calls, 0);
});

test('错误消息不泄漏上游密钥', async (t) => {
  const url = await upstream(t, (_req, res) => {
    res.writeHead(400);
    res.end(JSON.stringify({ error: { message: 'invalid key a-upstream-secret Bearer private-value' } }));
  });
  const gateway = await make(t, { providers: [provider('a', url)] });
  await assert.rejects(gateway.chatCompletions(input()), (error) => !error.message.includes('a-upstream-secret') && !error.message.includes('private-value'));
});
