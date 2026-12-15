import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, createGatewayServer } from '../src/index.js';
import { bodyOf, event, provider, reply, streamReply, upstream } from './helpers.js';

const chat = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };

async function fixture(t, configs, handle = (model, res) => reply(res, model)) {
  const calls = [];
  const url = await upstream(t, async (req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: configs.map(({ id }) => ({ id, free: true })) }));
    const { model } = await bodyOf(req);
    calls.push(model);
    await handle(model, res);
  });
  const providers = configs.map(({ id, ...options }) => provider(id, url, { models: [id], ...options }));
  const gateway = await createGateway({ providers, maxAttempts: 1, requestTimeoutMs: 3000 });
  t.after(() => gateway.close());
  return { gateway, calls };
}

test('同组早于额度配置声明的来源也受限，指定已用尽的模型不会切到其他账号', async (t) => {
  const { gateway, calls } = await fixture(t, [
    { id: 'mirror', quotaGroup: 'shared' },
    { id: 'owner', kind: 'allowance', quotaGroup: 'shared', quota: { totalRequests: 1 } },
    { id: 'backup' },
  ]);
  await gateway.chatCompletions(chat);
  assert.equal(gateway.sources()[1].quota.remaining.totalRequests, 0);
  await assert.rejects(gateway.chatCompletions({ ...chat, model: 'owner/owner' }), { status: 429, code: 'quota_exhausted' });
  await gateway.chatCompletions(chat);
  assert.deepEqual(calls, ['mirror', 'backup']);
});

test('同组额度冲突时拒绝启动', async (t) => {
  await assert.rejects(fixture(t, [
    { id: 'a', quotaGroup: 'shared', quota: { dailyRequests: 1 } },
    { id: 'b', quotaGroup: 'shared', quota: { dailyRequests: 2 } },
  ]), { code: 'invalid_config' });
});

test('自动跳过过期赠送，依次用完日、月、总额度后返回 429', async (t) => {
  // 避免测试正好跨过额度重置时间。
  const timeZone = new Date().getUTCHours() < 12 ? 'UTC' : 'America/New_York';
  const { gateway, calls } = await fixture(t, [
    { id: 'expired', kind: 'allowance', quota: { expiresAt: '2000-01-01T00:00:00Z' } },
    { id: 'day', kind: 'allowance', quota: { dailyRequests: 1, timeZone } },
    { id: 'month', kind: 'allowance', quota: { monthlyRequests: 1, timeZone } },
    { id: 'total', kind: 'allowance', quota: { totalRequests: 1 } },
  ]);
  for (let i = 0; i < 3; i++) await gateway.chatCompletions(chat);
  await assert.rejects(gateway.chatCompletions(chat), (e) => e.status === 429 && e.code === 'quota_exhausted' && e.retryAfterMs > 0);
  assert.deepEqual(calls, ['day', 'month', 'total']);
  assert.deepEqual(gateway.sources().map((s) => s.quota.reason), ['expired', 'dailyRequests', 'monthlyRequests', 'totalRequests']);
});

test('两个并发请求争用最后一次额度时只有一个发往首选来源', async (t) => {
  const { gateway, calls } = await fixture(t, [
    { id: 'first', quota: { totalRequests: 1 } },
    { id: 'backup' },
  ]);
  const replies = await Promise.all([gateway.chatCompletions(chat), gateway.chatCompletions(chat)]);
  assert.deepEqual(replies.map((r) => r.choices[0].message.content).sort(), ['backup', 'first']);
  assert.deepEqual(calls.sort(), ['backup', 'first']);
});

test('maxAttempts 为 1 时连续跨过 429、402 和 RESOURCE_EXHAUSTED，HTTP 返回最终来源', async (t) => {
  const { gateway, calls } = await fixture(t, [
    { id: 'limited', quotaGroup: 'shared', quota: { totalRequests: 5 }, models: ['limited', 'other'] },
    { id: 'mirror', quotaGroup: 'shared' },
    { id: 'payment' },
    { id: 'resource' },
    { id: 'backup' },
  ], (model, res) => {
    if (model === 'backup') return reply(res, model);
    res.writeHead(model === 'limited' ? 429 : model === 'payment' ? 402 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: model === 'resource' ? { status: 'RESOURCE_EXHAUSTED' } : {} }));
  });
  const apiKey = 'test-only-key';
  const server = createGatewayServer(gateway, { apiKey });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return server.shutdown({ timeoutMs: 100 }); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(chat),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-gateway-provider'), 'backup');
  assert.equal(response.headers.get('x-gateway-model'), 'backup%2Fbackup');
  assert.equal((await response.json()).choices[0].message.content, 'backup');
  await gateway.chatCompletions(chat);
  assert.deepEqual(calls, ['limited', 'payment', 'resource', 'backup', 'backup']);
  assert.equal(gateway.sources()[1].quota.remaining.totalRequests, 4);
});

test('普通失败仍消耗 maxAttempts，且已经发出的请求不退还额度', async (t) => {
  const { gateway, calls } = await fixture(t, [
    { id: 'broken', quota: { totalRequests: 2 } },
    { id: 'backup' },
  ], (_model, res) => { res.writeHead(503); res.end(); });
  await assert.rejects(gateway.chatCompletions(chat), { code: 'all_upstreams_unavailable' });
  assert.deepEqual(calls, ['broken']);
  assert.equal(gateway.sources()[0].quota.remaining.totalRequests, 1);
});

for (const started of [false, true]) {
  test(started ? 'SSE 输出后耗尽额度只中断当前流，下一请求跨组' : 'SSE 首内容前耗尽额度可以跨组重试', async (t) => {
    const { gateway, calls } = await fixture(t, [
      { id: 'first', quotaGroup: 'shared', quota: { totalRequests: 3 } },
      { id: 'mirror', quotaGroup: 'shared' },
      { id: 'backup' },
    ], (model, res) => {
      if (model === 'backup') return streamReply(res, '替补');
      res.setHeader('Content-Type', 'text/event-stream');
      event(res, started ? { content: '部分' } : { role: 'assistant' });
      res.end('data: {"error":{"status":"RESOURCE_EXHAUSTED"}}\n\n');
    });
    let text = '';
    async function consume() {
      const stream = await gateway.chatCompletions({ ...chat, stream: true });
      for await (const chunk of stream) text += chunk.choices[0].delta.content ?? '';
    }
    if (started) {
      await assert.rejects(consume(), { code: 'upstream_quota_exhausted' });
      assert.equal(text, '部分');
      assert.deepEqual(calls, ['first']);
      text = '';
    }
    await consume();
    assert.equal(text, '替补');
    assert.deepEqual(calls, ['first', 'backup']);
    assert.equal(gateway.sources()[1].quota.remaining.totalRequests, 2);
    assert.ok(gateway.sources()[1].cooldownUntil > Date.now());
  });
}
