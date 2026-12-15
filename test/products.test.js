import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { startGatewayServer } from '../src/index.js';
import { deferred, provider, reviewed } from './helpers.js';

const env = { FIRST: 'test-first-key', SECOND: 'test-second-key', GATEWAY_API_KEY: 'test-owner-key' };
const source = (id, options) => reviewed(provider(id, 'https://' + id + '.invalid/v1', options));
const primary = { models: ['a/m', 'b/m'] };
const chat = { model: 'auto', messages: [{ role: 'user', content: 'public data' }] };
const ok = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
const rejected = status => Response.json({ error: {} }, { status });
const priced = price => Response.json({ data: [{ id: 'm', pricing: { prompt: price, completion: 0 } }] });

async function fixture(t, { providers = [source('a'), source('b'), source('c')], products = {
  FIRST: primary, SECOND: { models: ['c/m'] },
}, server, config, catalog = () => priced(0), send = ok, quotaFile } = {}) {
  if (!quotaFile) {
    const dir = mkdtempSync(join(tmpdir(), 'tfm-http-products-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    quotaFile = join(dir, 'usage.sqlite');
  }
  const sent = [], reads = [];
  const running = await startGatewayServer({
    providers, quotaFile, routing: { maxTotalAttempts: 6, waitMs: 0 }, ...config,
    server: { port: 0, products, ...server },
  }, { env, fetch: async (url, init) => {
    const id = new URL(url).hostname.split('.')[0];
    const body = init.body && JSON.parse(init.body);
    if (url.endsWith('/models')) {
      assert.equal(url, 'https://' + id + '.invalid/v1/models');
      assert.equal(init.method, 'GET');
      assert.equal(body, undefined);
      reads.push(id);
      return catalog({ id, init });
    }
    sent.push(id + '/' + (body?.model ?? 'poll'));
    return send({ id, url, body, init });
  } });
  t.after(() => running.shutdown({ timeoutMs: 250 }));
  const call = (path, body, key = env.FIRST) => fetch(running.baseURL + '/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + key, 'X-TFM-Session-Id': 'same-id', 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const ask = (body = chat, key) => call('chat/completions', body, key);
  const usage = async key => (await call('usage', undefined, key)).json();
  const list = async () => (await (await call('models')).json()).data.map(row => row.id);
  return { running, ask, usage, list, call, sent, reads, quotaFile };
}

test('产品配置必须完整，不允许免密、未登记的 Key 或通配符，不能使用默认主 Key 绕过', async t => {
  const providers = [source('a')];
  const options = { models: ['a/m'] };
  const products = { FIRST: options };
  for (const server of [
    { apiKeyEnvs: ['FIRST'] }, { products, apiKeyEnvs: ['FIRST', 'SECOND'] },
    { products, keyGroups: { SECOND: ['chat'] } }, { products: {} },
    ...[{}, { models: [] }, { models: ['m'] }, { models: ['a/*'] }, { models: ['missing/m'] },
      { ...options, maxConcurrency: 0 }, { ...options, maxConcurrency: null },
      { ...options, quota: { dailyRequests: -1 } }, { ...options, allowed: true }].map(item => ({ products: { FIRST: item } })),
  ]) {
    await assert.rejects(startGatewayServer({ server: { port: 0, ...server }, providers }, { env }),
      error => !Object.values(env).some(key => error.message.includes(key)));
  }
  await assert.rejects(startGatewayServer({ server: { products }, providers },
    { env: { ...env, GATEWAY_LOCAL_NO_KEY: '1' } }), /免 Key/);
  const { ask, call, sent } = await fixture(t);
  assert.equal((await ask(chat, env.GATEWAY_API_KEY)).status, 401);
  assert.equal((await call('usage', undefined, 'bad-token')).status, 401);
  assert.equal((await call('usage', {})).status, 405);
  assert.equal((await ask({ ...chat, product: 'SECOND' })).status, 400);
  for (const model of ['m', 'c/m']) assert.equal((await ask({ ...chat, model })).status, 403);
  assert.deepEqual(sent, []);
});

test('自定义组耗尽后，三种文本协议均不向列表外的 C 发送请求或按需刷新其目录', async t => {
  for (const path of ['chat/completions', 'responses', 'messages']) {
    const { call, sent, usage, reads } = await fixture(t, {
      providers: [source('a'), source('c', { discover: true }), source('b')],
      config: { groups: { first: ['a/m'], fallback: ['c/m', 'b/m'] } },
      server: { keyGroups: { FIRST: ['first'] } },
      send: ({ id }) => id === 'c' ? ok() : rejected(402),
    });
    assert.deepEqual(reads.sort(), ['a', 'b', 'c']);
    reads.length = 0;
    const res = await call(path, path === 'responses' ? { model: 'auto', input: 'hi' } : { ...chat, max_tokens: 16 });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('X-Gateway-Attempts'), '2');
    assert.deepEqual(sent, ['a/m', 'b/m']);
    assert.deepEqual(reads, []);
    const stats = await usage();
    assert.deepEqual([stats.requests, stats.attempts, stats.switches, stats.failed], [1, 2, 1, 1]);
    assert.deepEqual(stats.failures, { quota_exhausted: 1 });
    assert.deepEqual(stats.attemptFailures, { upstream_quota_exhausted: 2 });
  }
});

test('缺少核验、过期、用途不符、标价冲突的模型和同一来源的其他模型均不能接收请求', async t => {
  const a = source('a', { models: ['m', 'other', 'expired', 'personal', 'unknown', { id: 'paid', price: 1 }] });
  const allowed = ['m', 'expired', 'personal', 'unknown', 'paid'].map(id => 'a/' + id);
  delete a.entitlements.m;
  a.entitlements.expired.expiresAt = '2025-11-13T00:00:00Z';
  a.entitlements.personal.usage = 'personal';
  a.entitlements.unknown.type = 'unknown';
  const { ask, sent, list } = await fixture(t, {
    providers: [a], products: { FIRST: { models: allowed } },
    // Even a free listing cannot replace the local entitlement checks.
    catalog: () => Response.json({ data: a.models.map(m => ({ id: m.id ?? m, free: true })) }),
  });
  assert.deepEqual(await list(), ['auto']);
  for (const model of [...allowed, 'a/other']) assert.equal((await ask({ ...chat, model })).status, 403);
  assert.equal((await ask()).status, 503);
  assert.deepEqual(sent, []);
});

test('上次成功的来源在刷新涨价、目录失败或账号拒绝后停止参与产品路由', async t => {
  let price = 0, status = 200;
  const { running, ask, sent, list } = await fixture(t, {
    providers: [source('a', { discover: true }), source('b'), source('c')],
    catalog: ({ id }) => id !== 'a' ? priced(0) : price < 0 ? rejected(500) : priced(price),
    send: ({ id }) => id === 'b' && status !== 200 ? rejected(status) : ok(),
  });
  assert.equal((await ask()).status, 200);
  price = 1;
  await running.gateway.refreshModels('a');
  assert.ok(!(await list()).includes('a/m'));
  assert.equal((await ask()).status, 200);
  price = -1;
  await running.gateway.refreshModels('a');
  status = 401;
  assert.equal((await ask()).status, 503);
  assert.ok(!(await list()).includes('b/m'));
  running.gateway.cooldowns.clear();
  status = 200;
  assert.equal((await ask()).status, 503);
  price = 0;
  await running.gateway.refreshModels('a');
  assert.equal((await ask()).status, 200);
  assert.deepEqual(sent, ['a/m', 'b/m', 'b/m', 'a/m']);
});

test('等待前一来源期间备用模型价格变化，重试不得使用旧目录', async t => {
  const started = deferred(), finish = deferred();
  let price = 0;
  const { running, ask, sent } = await fixture(t, {
    providers: [source('a'), source('b', { discover: true }), source('c')],
    catalog: ({ id }) => priced(id === 'b' ? price : 0),
    send: async ({ id }) => {
      if (id !== 'a') return ok();
      started.resolve();
      await finish.promise;
      return rejected(402);
    },
  });
  const res = ask();
  await started.promise;
  price = 1;
  await running.gateway.refreshModels('b');
  finish.resolve();
  assert.equal((await res).status, 429);
  assert.deepEqual(sent, ['a/m']);
});

test('图片切换与视频轮询仍逐次校验授权，任务原来源失去资格后不查询或下载', async t => {
  const video = source('studio', { models: [{ id: 'clip', outputs: ['video'] }], discover: true });
  const images = id => source(id, { models: [{ id: 'paint', outputs: ['image'] }] });
  let price = 0;
  const { call, sent, running, usage } = await fixture(t, {
    providers: [video, images('a'), images('c')],
    products: { FIRST: { models: ['studio/clip', 'a/paint'] }, SECOND: { models: ['c/paint'] } },
    catalog: ({ id }) => Response.json({ data: [id === 'studio'
      ? { id: 'clip', outputs: ['video'], pricing: { prompt: 0, completion: price } }
      : { id: 'paint', outputs: ['image'], free: true }] }),
    send: ({ id }) => {
      return id === 'studio' ? Response.json({ id: 'job' }) : id === 'c' ? Response.json({ data: [{ url: 'other' }] }) : rejected(429);
    },
  });
  assert.equal((await call('images/generations', { model: 'auto', prompt: 'test' })).status, 429);
  const task = await (await call('videos', { model: 'auto', prompt: 'test' })).json();
  assert.equal((await call('videos/' + task.id, undefined, env.SECOND)).status, 404);
  assert.equal((await call('videos/' + task.id)).status, 200);
  price = 2;
  await running.gateway.refreshModels('studio');
  for (const suffix of ['', '/content']) assert.equal((await call('videos/' + task.id + suffix)).status, 403);
  assert.deepEqual(sent, ['a/paint', 'studio/clip', 'studio/poll']);
  const stats = await usage();
  assert.deepEqual([stats.requests, stats.attempts, stats.switches], [3, 3, 0]);
});

test('同一产品并发满不影响其他产品，两个产品仍共用同一上游总量', async t => {
  const a = source('a', { quota: { totalRequests: 2 } });
  const started = deferred(), finish = deferred();
  const { ask, sent, usage } = await fixture(t, {
    providers: [a], products: { FIRST: { models: ['a/m'], maxConcurrency: 1 }, SECOND: { models: ['a/m'] } },
    send: async () => {
      if (sent.length === 1) { started.resolve(); await finish.promise; }
      return ok();
    },
  });
  const pending = ask();
  await started.promise;
  try {
    const busy = await ask();
    assert.equal(busy.status, 429);
    assert.equal((await busy.json()).error.code, 'product_busy');
    assert.equal((await ask(chat, env.SECOND)).status, 200);
    assert.equal((await usage()).active, 1);
  } finally { finish.resolve(); }
  assert.equal((await pending).status, 200);
  assert.equal((await ask(chat, env.SECOND)).status, 429);
  assert.equal((await usage()).active, 0);
  assert.equal((await usage()).rejected, 1);
  assert.deepEqual(sent, ['a/m', 'a/m']);
});

test('流式输出后不重放，断流计入失败并释放产品并发', async t => {
  const { ask, usage, sent } = await fixture(t, {
    products: { FIRST: { ...primary, maxConcurrency: 1 } },
    send: ({ id }) => id === 'a' ? new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }) : ok(),
  });
  const stream = await ask({ ...chat, stream: true });
  assert.match(await stream.text(), /partial/);
  assert.deepEqual(sent, ['a/m']);
  const before = await usage();
  assert.deepEqual([before.active, before.succeeded, before.failed, before.attempts], [0, 0, 1, 1]);
  assert.equal((await ask()).status, 200);
  assert.deepEqual(sent, ['a/m', 'b/m']);
});

test('同一产品的最后一次请求预算仅一个请求能用，重启和更换 Key 值后仍保留', async t => {
  const products = { FIRST: { ...primary, quota: { totalRequests: 1 } } };
  const { ask, running, quotaFile, sent } = await fixture(t, { products });
  const results = await Promise.all([ask(), ask(), ask()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 429, 429]);
  assert.deepEqual(sent, ['a/m']);
  await running.shutdown();
  const key = 'new-test-key';
  const next = await startGatewayServer({ providers: [source('a'), source('b')], quotaFile,
    server: { port: 0, products } }, {
    env: { FIRST: key }, fetch: (url, init) => {
      assert.equal(init.method, 'GET');
      assert.ok(url.endsWith('/models'));
      return priced(0);
    },
  });
  t.after(() => next.shutdown());
  const get = token => fetch(next.baseURL + '/usage', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await get(env.FIRST)).status, 401);
  const stats = await (await get(key)).json();
  assert.deepEqual([stats.requests, stats.rejected, stats.quota.remaining.totalRequests], [1, 2, 0]);
});

test('嵌入式网关需要可信 productId，同名 clientId 不能代替授权，在线换账号不能绕过额度组', async t => {
  const providers = [
    source('a', { quota: { totalRequests: 1 }, quotaGroup: 'shared' }),
    source('b', { quotaGroup: 'shared' }), source('c'),
  ];
  const { running, sent, usage } = await fixture(t, {
    providers, config: { groups: { writing: ['a/m'] } },
    server: { keyGroups: { FIRST: ['writing'] } },
  });
  const { gateway } = running;
  const options = { productId: 'FIRST', clientId: 'same', sessionId: 'session' };
  await assert.rejects(gateway.chatCompletions(chat, { clientId: 'FIRST' }), { code: 'product_required' });
  await assert.rejects(gateway.chatCompletions(chat, { productId: 'unknown' }), { code: 'product_required' });
  await assert.rejects(gateway.chatCompletions({ ...chat, model: 'a/m' }, options), { status: 403 });
  await gateway.chatCompletions(chat, options);
  assert.throws(() => gateway.replaceProvider('b', { providers: [providers[0], { ...providers[1], apiKey: 'changed' }] }), /核实/);
  await assert.rejects(gateway.chatCompletions(chat, options), { code: 'quota_exhausted' });
  await gateway.chatCompletions(chat, { ...options, productId: 'SECOND' });
  assert.deepEqual(sent, ['a/m', 'c/m']);
  assert.equal((await usage()).requests, 2);
  assert.equal((await usage(env.SECOND)).requests, 1);
});

test('产品查询模型时复核过期目录，只读取本产品授权的来源，不扣推理预算', async t => {
  let now = Date.parse('2026-02-01T00:00:00Z'), price = 0;
  t.mock.method(Date, 'now', () => now);
  const { list, sent, reads, usage, call } = await fixture(t, {
    providers: [source('a', { discover: true }), source('b'), source('c', { discover: true })],
    catalog: ({ init, id }) => init.cache === 'no-store' ? priced(id === 'a' ? price : 0) : rejected(500),
  });
  assert.ok((await list()).includes('a/m'));
  reads.length = 0;
  now += 60_000;
  price = 1;
  assert.equal((await call('models?type=invalid')).status, 400);
  assert.deepEqual(reads, []);
  const models = await list();
  assert.ok(!models.includes('a/m'));
  assert.ok(models.includes('b/m'));
  assert.deepEqual(reads.sort(), ['a', 'b']);
  assert.deepEqual(sent, []);
  assert.equal((await usage()).requests, 0);
});
