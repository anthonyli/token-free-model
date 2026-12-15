import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway, defaultConfig } from '../src/index.js';
import { normalizeConfig } from '../src/config.js';

const session = { sessionId: 'random-session', clientId: 'product-a' };
const input = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
const success = (content) => Response.json({
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 321, prompt_tokens_details: { cached_tokens: 200 }, completion_tokens: 17 },
});
const limited = (after, status = 429) => Response.json({ error: {} }, {
  status, headers: after ? { 'Retry-After': String(after) } : {},
});

async function setup(t, handle, { sources = { a: 'x', b: 'y' }, routing, ...config } = {}) {
  const calls = [], events = [];
  const providers = Object.entries(sources).map(([id, model]) => ({
    id, free: true, models: [model], baseURL: 'https://' + id + '.invalid/v1',
    quota: { dailyRequests: 25 },
  }));
  const gateway = await createGateway({ providers, routing, ...config }, {
    fetch: async (url, options) => {
      const id = new URL(url).hostname.split('.')[0];
      if (options.method === 'GET') return Response.json({ data: [{ id: sources[id], free: true }] });
      calls.push(id);
      return handle(calls.length, id, JSON.parse(options.body)) ?? success(id);
    },
    onEvent: (event) => events.push(event),
  });
  t.after(() => gateway.close());
  return { gateway, calls, events, ask: (body = input, options = session) => gateway.request('chat', body, options) };
}

test('六轮间歇限流，复用会话只换一次，且没有切换探针或摘要调用', async (t) => {
  for (const sticky of [true, false]) {
    let turn = 0;
    const { ask, calls, events } = await setup(t, (_, id, body) => {
      assert.equal(body.messages.length, turn * 2 - 1);
      if (id === 'a' && turn % 2 === 0) return limited();
    }, { cooldownMs: 1 });
    const messages = [], answers = [];
    for (turn = 1; turn <= 6; turn++) {
      messages.push({ role: 'user', content: 'round-' + turn });
      const { data, provider } = await ask({ ...input, messages }, sticky ? session : {});
      messages.push(data.choices[0].message);
      answers.push(provider);
      await delay(5);
    }
    assert.equal(answers.join(''), sticky ? 'abbbbb' : 'ababab');
    assert.equal(calls.length, sticky ? 7 : 9);
    const completed = events.filter(e => e.type === 'completed');
    assert.equal(completed.length, 6);
    assert.deepEqual(completed[1].usage, { inputTokens: 321, cachedTokens: 200, outputTokens: 17 });
    assert.ok(!JSON.stringify(events).includes(session.sessionId));
    assert.ok(!JSON.stringify(events).includes('round-'));
  }
});

test('已绑定来源的短暂限流仅重试一次，且实际发送计入额度', async (t) => {
  const { ask, calls, gateway } = await setup(t, (n) => n === 2 ? limited(0.025) : undefined);
  await ask();
  const result = await ask();
  assert.equal(result.attempts, 2);
  assert.equal(result.provider, 'a');
  assert.deepEqual(calls, ['a', 'a', 'a']);
  assert.equal(gateway.sources()[0].quota.remaining.dailyRequests, 22);
});

test('反复短限流不会无限等待，明确额度不足或长限流直接换组', async (t) => {
  for (const [status, wait, expected] of [[429, 0.02, 'aaa'], [402, 0.02, 'aab'], [429, 30, 'aab']]) {
    const { ask, calls } = await setup(t, (n, id) => n > 1 && id === 'a' ? limited(wait, status) : undefined);
    await ask();
    if (expected === 'aaa') await assert.rejects(ask(), { status: 429, attempts: 2 });
    else assert.equal((await ask()).provider, 'b');
    assert.equal(calls.join(''), expected);
  }
});

test('首次换源优先选择同模型的独立来源，不污染下一会话的优先级', async (t) => {
  const { ask, calls } = await setup(t, (n) => n === 1 ? limited() : undefined, {
    sources: { a: 'exact-v1', b: 'different', c: 'exact-v1' }, cooldownMs: 1,
  });
  assert.equal((await ask()).provider, 'c');
  await delay(5);
  assert.equal((await ask()).provider, 'c');
  assert.equal((await ask(input, { sessionId: 'new' })).provider, 'a');
  assert.deepEqual(calls, ['a', 'c', 'c', 'a']);
});

test('有绑定也不能猜测签名历史来自哪个账号，显式指定原来源才可转发', async (t) => {
  const { ask, calls } = await setup(t, (n) => n === 2 ? limited() : undefined);
  const body = { ...input, messages: [
    { role: 'assistant', content: 'done', reasoning_details: [{ type: 'reasoning.encrypted', data: 'private' }] },
    ...input.messages,
  ] };
  await assert.rejects(ask(body), { status: 400 });
  await ask();
  await assert.rejects(ask(body), { status: 400 });
  await assert.rejects(ask({ ...body, model: 'a/x' }), { status: 429 });
  assert.deepEqual(calls, ['a', 'a']);
});

test('配置来源为 .env 时路由设置与 SDK 配置的含义一致', () => {
  const config = defaultConfig({
    TFM_AFFINITY: 'turn', TFM_ROUTE_WAIT_MS: '0', TFM_MAX_SESSIONS: '50',
    TFM_SESSION_TTL_MS: '4000', TFM_MAX_TOTAL_ATTEMPTS: '3',
  });
  assert.deepEqual(normalizeConfig(config, {}).routing, {
    affinity: 'turn', waitMs: 0, maxSessions: 50, sessionTtlMs: 4000, maxTotalAttempts: 3,
  });
  assert.throws(() => normalizeConfig(defaultConfig({ TFM_MAX_TOTAL_ATTEMPTS: 'invalid' })), { code: 'invalid_config' });
});
