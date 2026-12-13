import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway, createGatewayServer } from '../src/index.js';
import { bodyOf, deferred, event, provider, reply, streamReply, upstream } from './helpers.js';

const chat = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
const session = { sessionId: 'thread-1', clientId: 'app-1' };
const tool = { type: 'function', function: { name: 'read', parameters: { type: 'object' } } };
const call = { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } };
const followUp = {
  model: 'auto', tools: [tool], messages: [
    { role: 'system', content: '保留已有修改' }, ...chat.messages,
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'file contents' },
  ],
};

function limited(res) {
  res.writeHead(429, { 'Content-Type': 'application/json' });
  res.end('{"error":{"code":"rate_limit_exceeded"}}');
}

// By default A declines the first request, then recovers after a 1 ms cooldown.
async function fixture(t, { routing, sources = { a: {}, b: {} }, handle } = {}) {
  const calls = [];
  const url = await upstream(t, async (req, res) => {
    const body = await bodyOf(req);
    calls.push({ body, headers: req.headers });
    if (handle) await handle(body, res);
    else if (calls.length === 1) limited(res);
    if (!res.headersSent) (body.stream ? streamReply : reply)(res, body.model);
  });
  const providers = Object.entries(sources).map(([id, options]) => provider(id, url, { models: [id], ...options }));
  const gateway = await createGateway({ providers, cooldownMs: 1, requestTimeoutMs: 3000, routing: { waitMs: 0, ...routing } });
  t.after(() => gateway.close());
  const ask = async (options, body = chat) => (await gateway.chatCompletions(body, options)).choices[0].message.content;
  return { gateway, ask, calls, models: () => calls.map(({ body }) => body.model) };
}

test('路由配置拒绝非法策略、拼错的键和越界数值', async () => {
  const providers = [provider('a', 'http://127.0.0.1:39000/v1')];
  for (const routing of [
    { affinity: 'forever' }, { maxSession: 2 }, { maxSessions: 0 }, { sessionTtlMs: -1 },
    { maxTotalAttempts: 0 }, { maxTotalAttempts: 1.5 }, { waitMs: -1 },
  ]) await assert.rejects(createGateway({ providers, routing }), { code: 'invalid_config' });
});

test('切换后当前会话留在 B，换会话、换客户端或不传会话仍从 A 开始', async (t) => {
  const { ask, calls, models } = await fixture(t);
  assert.equal(await ask(session, followUp), 'b');
  for (const { body } of calls) {
    assert.deepEqual(body.messages, followUp.messages);
    assert.deepEqual(body.tools, followUp.tools);
  }
  await delay(5);
  assert.equal(await ask(session), 'b');
  assert.equal(await ask({ ...session, sessionId: 'thread-2' }), 'a');
  assert.equal(await ask({ ...session, clientId: 'app-2' }), 'a');
  assert.equal(await ask(), 'a');
  assert.equal(await ask(session, { ...chat, model: 'a/a' }), 'a');
  assert.equal(await ask(session), 'b');
  assert.deepEqual(models(), ['a', 'b', 'b', 'a', 'a', 'a', 'a', 'b']);
  assert.deepEqual(calls[2].body.messages, chat.messages);
});

test('按轮绑定将工具结果交回 B，下一条用户消息重新优先 A', async (t) => {
  const { ask, gateway, models } = await fixture(t, {
    routing: { affinity: 'turn' },
    handle(body, res) {
      if (body.messages.length !== 2) return;
      if (body.model === 'a') return limited(res);
      const message = { role: 'assistant', content: null, tool_calls: [call] };
      res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: 'tool_calls' }] }));
    },
  });
  const first = await gateway.chatCompletions({ ...followUp, messages: followUp.messages.slice(0, 2) }, session);
  assert.deepEqual(first.choices[0].message, followUp.messages[2]);
  await delay(5);
  assert.equal(await ask(session, followUp), 'b');
  const messages = [...followUp.messages, { role: 'assistant', content: 'done' }, { role: 'user', content: 'next' }];
  assert.equal(await ask(session, { ...followUp, messages }), 'a');
  assert.deepEqual(models(), ['a', 'b', 'b', 'a']);
});

test('已有绑定也不能绕过工具能力和仅本地限制', async (t) => {
  const { ask, models } = await fixture(t, { sources: { a: {}, b: { capabilities: { tools: false } } } });
  assert.equal(await ask(session), 'b');
  await delay(5);
  await assert.rejects(ask(session, { ...chat, model: 'auto-local' }), { code: 'no_available_model' });
  assert.equal(await ask(session, { ...chat, messages: followUp.messages }), 'a');
  assert.deepEqual(models(), ['a', 'b', 'a']);
});

test('关闭绑定后，同一会话下一次请求仍按原顺序', async (t) => {
  const { ask } = await fixture(t, { routing: { affinity: 'off' } });
  assert.equal(await ask(session), 'b');
  await delay(5);
  assert.equal(await ask(session), 'a');
});

test('会话过期或被容量上限淘汰后重新选路', async (t) => {
  const expired = await fixture(t, { routing: { sessionTtlMs: 5 } });
  assert.equal(await expired.ask(session), 'b');
  await delay(12);
  assert.equal(await expired.ask(session), 'a');

  const bounded = await fixture(t, { routing: { maxSessions: 1 } });
  assert.equal(await bounded.ask(session), 'b');
  await delay(5);
  assert.equal(await bounded.ask({ ...session, sessionId: 'thread-2' }), 'a');
  assert.equal(await bounded.ask(session), 'a');
});

test('同一会话并发时，晚返回的旧请求不覆盖较新请求的成功绑定', async (t) => {
  const started = deferred(), release = deferred();
  const { ask } = await fixture(t, {
    sources: { a: { maxConcurrency: 1 }, b: {} },
    async handle(body) {
      if (body.model === 'a') { started.resolve(); await release.promise; }
    },
  });
  const first = ask(session);
  await Promise.race([started.promise, first]);
  try {
    assert.equal(await ask(session), 'b');
  } finally {
    release.resolve();
  }
  assert.equal(await first, 'a');
  assert.equal(await ask(session), 'b');
});

for (const cancel of [false, true]) {
  test(cancel ? '等待绑定模型空位时可取消，不向其他来源发送' : '绑定模型短暂满载时等待空位，不急于回切', async (t) => {
    const started = deferred(), release = deferred();
    const { ask, models } = await fixture(t, {
      routing: { waitMs: 500 },
      sources: { a: {}, b: { maxConcurrency: 1 } },
      async handle(body, res) {
        const prompt = body.messages[0].content;
        if (prompt === 'seed' && body.model === 'a') return limited(res);
        if (prompt === 'hold') { started.resolve(); await release.promise; }
      },
    });
    const prompt = (content) => ({ ...chat, messages: [{ role: 'user', content }] });
    assert.equal(await ask(session, prompt('seed')), 'b');
    await delay(5);
    const busy = ask(session, prompt('hold'));
    await Promise.race([started.promise, busy]);
    const controller = new AbortController();
    const waiting = ask({ ...session, signal: controller.signal });
    try {
      if (cancel) {
        setImmediate(() => controller.abort());
        await assert.rejects(waiting, { code: 'request_cancelled' });
      } else {
        release.resolve();
        assert.equal(await waiting, 'b');
      }
    } finally {
      release.resolve();
    }
    assert.equal(await busy, 'b');
    assert.deepEqual(models(), cancel ? ['a', 'b', 'b'] : ['a', 'b', 'b', 'b']);
  });
}

for (const outcome of ['完成', '取消', '中断']) {
  test(`备用模型流式回答${outcome}，仅完整结束才绑定`, async (t) => {
    const { gateway, ask, models } = await fixture(t, {
      handle(body, res) {
        if (!body.stream) return;
        if (body.model === 'a') return limited(res);
        if (outcome === '完成') return streamReply(res, 'answer');
        res.setHeader('Content-Type', 'text/event-stream');
        event(res, { content: 'partial' });
        if (outcome === '中断') res.end();
      },
    });
    const stream = await gateway.chatCompletions({ ...chat, stream: true }, session);
    if (outcome === '取消') {
      assert.equal((await stream.next()).value.choices[0].delta.content, 'partial');
      await stream.return();
    } else if (outcome === '中断') {
      await assert.rejects(Array.fromAsync(stream), { code: 'upstream_stream_interrupted' });
    } else {
      const chunks = await Array.fromAsync(stream);
      assert.ok(chunks.some((chunk) => chunk.choices[0].delta.content === 'answer'));
    }
    assert.deepEqual(models(), ['a', 'b']);
    await delay(5);
    assert.equal(await ask(session), outcome === '完成' ? 'b' : 'a');
  });
}

test('空回答、截断和残缺的工具参数都不会覆盖上次成功的绑定', async (t) => {
  const broken = { ...call, function: { name: 'read', arguments: '{' } };
  for (const [finish_reason, delta] of [
    ['stop', { content: '' }], ['length', { content: 'partial' }],
    ['tool_calls', { content: null, tool_calls: [broken] }],
  ]) {
    const { ask, models } = await fixture(t, {
      handle(body, res) {
        if (body.messages[0].content === 'retry') {
          if (body.model === 'b') return limited(res);
          const message = { role: 'assistant', ...delta };
          res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason }] }));
        } else if (body.model === 'a') limited(res);
      },
    });
    assert.equal(await ask(session), 'b');
    await delay(5);
    await ask(session, { ...chat, messages: [{ role: 'user', content: 'retry' }] });
    await delay(5);
    assert.equal(await ask(session), 'b');
    assert.deepEqual(models(), ['a', 'b', 'b', 'a', 'b']);
  }
});

test('有会话默认最多发送两次，跳过已耗尽额度的渠道不占次数；无会话仍可继续', async (t) => {
  const sources = {
    expired: { quota: { expiresAt: '2000-01-01T00:00:00Z' } },
    a: { quota: { totalRequests: 4 } }, b: { quota: { totalRequests: 4 } }, c: {},
  };
  const handle = (body, res) => { if (body.model !== 'c') limited(res); };
  const { gateway, ask, models } = await fixture(t, { sources, handle });
  await assert.rejects(ask(session), { status: 429 });
  assert.deepEqual(models(), ['a', 'b']);
  assert.deepEqual(gateway.sources().slice(1, 3).map((s) => s.quota.remaining.totalRequests), [3, 3]);
  await delay(5);
  assert.equal(await ask(), 'c');
  assert.deepEqual(models(), ['a', 'b', 'a', 'b', 'c']);
  const capped = await fixture(t, { sources, handle, routing: { maxTotalAttempts: 1 } });
  await assert.rejects(capped.ask(), { status: 429 });
  assert.deepEqual(capped.models(), ['a']);
});

test('HTTP 三协议按已验证的密钥隔离会话，报告实际发送次数且不透传会话标识', async (t) => {
  const { gateway, calls } = await fixture(t);
  const keys = ['gateway-first', 'gateway-second'];
  const server = createGatewayServer(gateway, { apiKeys: keys });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return server.shutdown({ timeoutMs: 100 }); });
  async function post(path, body, key = keys[0], id = session.sessionId) {
    const credentials = path === 'messages' ? { 'x-api-key': key } : { Authorization: `Bearer ${key}` };
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/${path}`, {
      method: 'POST', headers: { ...credentials, 'Content-Type': 'application/json', 'X-TFM-Session-Id': id },
      body: JSON.stringify(body),
    });
    await res.text();
    return [res.status, res.headers.get('x-gateway-provider'), res.headers.get('x-gateway-attempts')];
  }
  assert.equal((await post('chat/completions', chat, 'bad-key'))[0], 401);
  assert.equal((await post('chat/completions', chat, keys[0], 'invalid,id'))[0], 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(await post('chat/completions', chat), [200, 'b', '2']);
  await delay(5);
  assert.deepEqual(await post('responses', { model: 'auto', input: 'next' }), [200, 'b', '1']);
  assert.deepEqual(await post('messages', { ...chat, max_tokens: 64, stream: true }), [200, 'b', '1']);
  assert.deepEqual(await post('chat/completions', chat, keys[1]), [200, 'a', '1']);
  for (const { body, headers } of calls) {
    assert.equal(headers['x-tfm-session-id'], undefined);
    assert.equal(headers.authorization, `Bearer ${body.model}-upstream-secret`);
    assert.ok(!JSON.stringify(body).includes(session.sessionId));
  }
});

test('旧请求完成前新绑定已被淘汰，旧请求不能再写入或挤掉别的会话', async (t) => {
  const started = deferred(), release = deferred();
  const { ask, models } = await fixture(t, {
    sources: { a: { maxConcurrency: 1 }, b: {} }, routing: { maxSessions: 1 },
    async handle(body) {
      if (body.model === 'a') { started.resolve(); await release.promise; }
    },
  });
  const other = { ...session, sessionId: 'other' };
  const first = ask(session);
  await Promise.race([started.promise, first]);
  try {
    assert.equal(await ask(session), 'b');
    assert.equal(await ask(other), 'b');
  } finally { release.resolve(); }
  assert.equal(await first, 'a');
  assert.equal(await ask(other), 'b');
  assert.deepEqual(models(), ['a', 'b', 'b', 'b']);
});
