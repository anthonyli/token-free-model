import assert from 'node:assert/strict';
import test from 'node:test';
import { createGateway } from '../src/index.js';
import { deferred, provider, reviewed } from './helpers.js';

const sources = ['a', 'b'].map(id => reviewed(provider(id, 'https://' + id + '.invalid/v1',
  { quota: { totalRequests: 1 } })));
const config = {
  providers: sources,
  server: { products: { PAGEON: { models: ['a/m', 'b/m'], maxConcurrency: 1, quota: { totalRequests: 2 } } } },
};
const options = { productId: 'PAGEON', clientId: 'private-client', sessionId: 'private-session' };
const prompt = { model: 'auto', messages: [{ role: 'user', content: 'private-text' }] };
const catalog = () => Response.json({ data: [{ id: 'm', free: true }] });
const ok = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });

test('两个 Next.js 实例共用预算，产品只扣一次，上游按额度组逐次扣减', async t => {
  const used = new Map(), active = new Set(), sent = [], events = [];
  const store = {
    async reserve(input) {
      const { scope, id, quota, maxConcurrency, requestID } = input;
      events.push(input);
      if (scope === 'product' && active.size >= maxConcurrency) return { allowed: false, reason: 'busy' };
      const n = used.get(id) ?? 0;
      if (n >= quota.totalRequests) return { allowed: false, reason: 'exhausted' };
      used.set(id, n + 1);
      if (scope === 'product') active.add(requestID);
      return { allowed: true };
    },
    async release({ requestID }) { active.delete(requestID); },
  };
  const start = deferred(), done = deferred();
  const fetch = async url => {
    if (url.endsWith('/models')) return catalog();
    sent.push(new URL(url).hostname);
    if (sent.length === 1) { start.resolve(); await done.promise; }
    return ok();
  };
  const a = await createGateway(config, { sharedBudget: store, fetch });
  const b = await createGateway(config, { sharedBudget: store, fetch });
  t.after(() => { done.resolve(); a.close(); b.close(); });
  const first = a.chatCompletions(prompt, options);
  await start.promise;
  await assert.rejects(b.chatCompletions(prompt, options), { code: 'product_busy' });
  done.resolve();
  await first;
  await b.chatCompletions(prompt, options);
  await assert.rejects(a.chatCompletions(prompt, options), { code: 'product_quota_exhausted' });
  assert.deepEqual(sent, ['a.invalid', 'b.invalid']);
  assert.deepEqual(Object.fromEntries(used), { PAGEON: 2, a: 1, b: 1 });
  assert.equal(active.size, 0);
  for (const gateway of [a, b]) {
    const usage = gateway.productUsage.snapshot(gateway.config.products.get('PAGEON'));
    assert.deepEqual([usage.requests, usage.rejected], [1, 1]);
    assert.deepEqual(usage.quota, { shared: true });
    assert.deepEqual(gateway.sources()[0].quota, { shared: true });
  }
  assert.doesNotMatch(JSON.stringify(events), /private-|upstream-secret|mock server/);
});

test('共享预算故障或返回含糊结果时不发送请求，不回退到各实例独立计数', async t => {
  for (const bad of ['product', 'upstream', 'ambiguous']) {
    let sent = 0, released = 0;
    const sharedBudget = {
      async reserve({ scope }) {
        if (bad === 'ambiguous' && scope === 'upstream') return { allowed: true, reason: 'exhausted' };
        if (scope === bad) {
          if (scope === 'product') throw Error('hidden');
          return { allowed: 1 };
        }
        return { allowed: true };
      },
      async release() { released++; },
    };
    const gateway = await createGateway(config, { sharedBudget, fetch: url => { if (url.endsWith('/models')) return catalog(); sent++; return ok(); } });
    t.after(() => gateway.close());
    await assert.rejects(gateway.chatCompletions(prompt, options), { code: 'product_usage_unavailable' });
    assert.equal(sent, 0);
    assert.equal(released, bad === 'product' ? 0 : 1);
    assert.equal(gateway.activeRequests.size, 0);
    assert.equal(gateway.states.get('a').active, 0);
  }
});

test('共享扣减期间取消请求或撤销模型后不再发送，完成与中止都只释放一次', async t => {
  for (const change of ['abort', 'disable']) {
    let released = 0, sent = 0;
    const controller = new AbortController();
    const gateway = await createGateway({ ...config, providers: [sources[0]],
      server: { products: { PAGEON: { models: ['a/m'] } } },
    }, {
      sharedBudget: {
        async reserve({ scope }) {
          if (scope === 'upstream') {
            if (change === 'abort') controller.abort();
            else gateway.setCatalogOnly('a', true);
          }
          return { allowed: true };
        },
        async release() { released++; },
      },
      fetch: url => { if (url.endsWith('/models')) return catalog(); sent++; return ok(); },
    });
    t.after(() => gateway.close());
    await assert.rejects(gateway.chatCompletions(prompt, { ...options, signal: controller.signal }),
      { code: change === 'abort' ? 'request_cancelled' : 'no_available_model' });
    assert.equal(sent, 0);
    assert.equal(released, 1);
    assert.equal(gateway.states.get('a').active, 0);
  }
});

test('上游额度在共享预扣途中到期时不再发出请求', async t => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  let sent = 0;
  const gateway = await createGateway({
    providers: [{ ...sources[0], quota: { expiresAt: new Date(now + 20).toISOString() } }],
    server: { products: { PAGEON: { models: ['a/m'] } } },
  }, {
    sharedBudget: {
      async reserve({ scope }) {
        if (scope === 'upstream') now += 50;
        return { allowed: true };
      },
      async release() {},
    },
    fetch: url => { if (url.endsWith('/models')) return catalog(); sent++; return ok(); },
  });
  t.after(() => gateway.close());
  await assert.rejects(gateway.chatCompletions(prompt, options), { code: 'no_available_model' });
  assert.equal(sent, 0);
  assert.equal(gateway.states.get('a').active, 0);
});

test('常驻 SDK 和从休眠恢复的实例发送前重查旧目录，涨价或刷新失败时都停止', async t => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  t.mock.method(Date, 'now', () => now);
  for (const change of ['price', 'error']) {
    const calls = [];
    const gateway = await createGateway({
      providers: [{ ...sources[0], discover: true, quota: { totalRequests: 3 } }],
      server: { products: { PAGEON: { models: ['a/m'] } } },
    }, {
      fetch: (url, { method }) => {
        calls.push(method);
        if (!url.endsWith('/models')) return ok();
        if (calls.length > 1 && change === 'error') throw Error();
        return Response.json({ data: [{ id: 'm', pricing: { prompt: 0, completion: calls.length === 1 ? 0 : 1 } }] });
      },
    });
    t.after(() => gateway.close());
    await gateway.chatCompletions(prompt, options);
    now += 60_000;
    await assert.rejects(gateway.chatCompletions(prompt, options), { code: 'no_available_model' });
    assert.deepEqual(calls, ['GET', 'POST', 'GET']);
  }
});
