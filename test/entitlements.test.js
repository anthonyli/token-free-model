import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig } from '../src/config.js';
import { isEntitled, isVerified } from '../src/entitlements.js';
import { discoverModels } from '../src/catalog.js';
import { PluginHost, pluginModel } from '../src/plugin-host.js';
import { startGatewayServer } from '../src/server.js';
import { provider, reply, upstream } from './helpers.js';

const proof = {
  type: 'zero', account: 'test-account', usage: 'product', hardStop: true,
  verifiedAt: '2025-01-01T00:00:00Z', evidence: 'test-only-review',
};
const zero = { prompt: '0', completion: 0 };
const make = (options = {}) => normalizeConfig({
  providers: [provider('source', 'https://example.invalid/v1', { entitlements: { m: proof }, ...options })],
}, {}).providers[0];

test('仅允许核实的对应账号及模型，个人用途、无硬上限、未知或缺少证据均不能供产品使用', () => {
  const now = Date.parse(proof.verifiedAt);
  const verified = make();
  assert.equal(isVerified(verified, 'm', now), true);
  assert.equal(isVerified(verified, 'other', now), false);
  assert.equal(isVerified(verified, 'm', now - 1), false);
  assert.equal(isVerified(make({ entitlements: undefined }), 'm', now), false);
  assert.equal(isEntitled({ ...verified.models[0], provider: verified }, now), false);
  assert.equal(isEntitled({ ...verified.models[0], provider: verified, productEligible: true }, now), true);
  assert.equal(isEntitled({ ...verified.models[0], provider: verified, free: false }, now), false);
  for (const change of [
    { account: undefined }, { evidence: undefined }, { usage: 'personal' }, { usage: undefined },
    { type: 'unknown' }, { type: 'trial' }, { hardStop: false }, { verifiedAt: undefined },
  ]) {
    const p = make({ entitlements: { m: { ...proof, ...change } } });
    assert.equal(p.models[0].free, true);
    assert.equal(isEntitled({ ...p.models[0], provider: p }, now), false);
  }
});

test('到期边界每次重验，不受目录缓存或更改原始配置影响', () => {
  const start = Date.parse(proof.verifiedAt);
  for (const type of ['trial', 'periodic', 'zero']) {
    const grant = { ...proof, type, expiresAt: '2025-01-01T08:00:01+08:00' };
    const p = make({ entitlements: { m: grant } });
    grant.expiresAt = undefined;
    assert.equal(isVerified(p, 'm', start + 999), true);
    assert.equal(isVerified(p, 'm', start + 1000), false);
  }
});

test('权益记录拒绝错误字段、无效日期、未列入配置的模型，报错不含依据正文', () => {
  for (const change of [
    { type: 'free' }, { term: 'trial' }, { usage: 'public' }, { hardStop: 'true' }, { account: 1 },
    { evidence: '  ' }, { verifiedAt: '2025-01-02 00:00' }, { expiresAt: '2025-02-29T01:00:00Z' },
  ]) {
    assert.throws(() => make({ entitlements: { m: { ...proof, ...change } } }), e =>
      e.code === 'invalid_config' && e.message.includes('entitlements') && !e.message.includes(proof.evidence));
  }
  for (const entitlements of [null, [], { other: proof }, { m: true }]) {
    assert.throws(() => make({ entitlements }), { code: 'invalid_config' });
  }
});

test('动态目录缺价不凭名单放行，个人和产品都检查试用名单的聊天、媒体价格和冲突行', async () => {
  const free = { id: 'm', pricing: zero, outputs: ['text', 'image'] };
  const paid = { ...free, pricing: { ...zero, image: 0.01 } };
  const allowance = make({ kind: 'allowance', discover: true, quota: { dailyRequests: 2 },
    entitlements: { m: { ...proof, type: 'periodic' } } });
  const missingPrice = { id: 'm', outputs: free.outputs };
  for (const [p, data, eligible] of [
    [make({ discover: true }), [missingPrice], false],
    [make({ discover: true }), [free], true],
    [make({ discover: true }), [{ ...free, cost: { input: 1 } }], false],
    [make({ discover: true }), [{ ...missingPrice, free: true }], true],
    [make({ kind: 'local', baseURL: 'http://localhost/v1' }), [{ ...free, price: 1 }], false],
    [allowance, [missingPrice], false],
    [allowance, [free, paid], false],
    [allowance, [paid, free], false],
    [allowance, [{ ...free, free: false }], false],
    [allowance, [{ ...free, pricing: {} }], false],
    [allowance, [{ ...free, isFree: 'false' }], false],
    [allowance, [{ ...free, rate: 'x1' }], false],
  ]) {
    const result = await discoverModels(p, async () => ({ data }));
    for (const list of [result.models, result.mediaModels]) {
      if (!eligible) { assert.equal(list.length, 0); continue; }
      assert.equal(list.length, 1);
      assert.equal(list[0].free, true);
      assert.equal(isEntitled({ ...list[0], provider: p }), eligible, JSON.stringify(data));
    }
  }
});

function pluginFixture(t, url) {
  const root = mkdtempSync(join(tmpdir(), 'tfm-entitlement-'));
  const dir = join(root, 'node_modules', 'test-entitlement');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-entitlement', version: '1.0.0', main: 'index.mjs' }));
  writeFileSync(join(dir, 'index.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs';
    export function test({magpie}) {
      let row;
      return {
        config(config) { config.provider.test = { api: magpie.option('url') }; },
        provider: { id: 'test', models() {
          row = JSON.parse(readFileSync(magpie.option('row')));
          return {m: row};
        } },
        async 'chat.headers'() {
          if (row.mutate) row.rate = 'x1';
          if (row.delay) {
            await new Promise(resolve => setTimeout(resolve, row.delay));
            writeFileSync(magpie.option('row') + '.done', '');
          }
        },
      };
    }
  `);
  const file = join(root, 'row.json');
  const source = provider('source', undefined, { kind: 'opencode', quota: { totalRequests: 9 }, entitlements: { m: proof },
    plugin: { package: 'test-entitlement', provider: 'test', mode: 'chat', useAllowance: true, settings: { url, row: file } } });
  writeFileSync(file, JSON.stringify({ free: true, rate: 'x0' }));
  return { root, source, file };
}

test('插件使用赠额名单时产品仍需免费标志，子进程重启或请求钩子修改费用后不发送', async t => {
  let requests = 0;
  const url = await upstream(t, (_, res) => { requests++; reply(res); });
  const { root, source, file } = pluginFixture(t, url);
  const p = make(source);
  const host = new PluginHost(root, p);
  t.after(() => host.close());
  const signal = AbortSignal.timeout(10_000);
  const request = async product => (await host.request({ model: 'm' }, 'request', signal, undefined, 'text', undefined, product)).json();
  const [item] = await host.catalog(signal);
  assert.equal(isEntitled({ ...pluginModel(p, item), provider: p }), true);
  await request(true);
  assert.equal(requests, 1);
  for (const row of [{ free: true, cost: { output: 1 } }, { price: 0 }, { free: true, mutate: true }]) {
    host.stop();
    writeFileSync(file, JSON.stringify(row));
    await assert.rejects(request(true),
      { code: row.mutate ? 'plugin_unavailable' : 'product_entitlement_unavailable' });
  }
  assert.equal(requests, 1);
  await assert.rejects(request(false), { code: 'plugin_unavailable' });
  assert.equal(requests, 1);
});

test('插件在异步请求钩子等待期间产品额度过期，不发起推理', async t => {
  let calls = 0;
  const url = await upstream(t, (_, res) => { calls++; reply(res); });
  const { root, source, file } = pluginFixture(t, url);
  writeFileSync(file, JSON.stringify({ free: true, delay: 400 }));
  const host = new PluginHost(root, make(source));
  t.after(() => host.close());
  const signal = AbortSignal.timeout(5000);
  await host.catalog(signal);
  const product = { quota: { expiresAt: new Date(Date.now() + 300).toISOString() } };
  await assert.rejects(host.request({ model: 'm' }, 'test', signal, undefined, 'text', undefined, product),
    { code: 'plugin_unavailable' });
  assert.equal(existsSync(file + '.done'), true);
  assert.equal(calls, 0);
});

test('产品 HTTP 请求切换到插件后，目录涨价撤销旧绑定且不转到未授权渠道', async t => {
  const calls = [];
  const url = await upstream(t, (_, res) => { calls.push('plugin'); reply(res); });
  const { root, source, file } = pluginFixture(t, url);
  const capped = await upstream(t, (_, res) => { calls.push('capped'); res.writeHead(402); res.end('{}'); });
  const other = await upstream(t, (_, res) => { calls.push('denied'); reply(res); });
  const running = await startGatewayServer({
    pluginDir: root, quotaFile: join(root, 'quota.sqlite'),
    providers: [provider('first', capped, { entitlements: { m: proof } }), source,
      provider('other', other, { entitlements: { m: proof } })],
    server: { port: 0, products: { PRODUCT: { models: ['first/m', 'source/m'] } } },
  }, { env: { PRODUCT: 'test-secret' } });
  t.after(() => running.shutdown());
  const headers = { authorization: 'Bearer test-secret', 'content-type': 'application/json', 'X-TFM-Session-Id': 'test' };
  const request = model => fetch(running.baseURL + '/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const first = await request('auto');
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-gateway-attempts'), '2');
  assert.equal(first.headers.get('x-gateway-provider'), 'source');
  assert.equal((await first.json()).choices[0].message.content, 'OK');
  writeFileSync(file, JSON.stringify({ free: true, rate: 'x1' }));
  await running.gateway.refreshModels('source');
  const catalog = await (await fetch(running.baseURL + '/models', { headers })).json();
  assert.doesNotMatch(JSON.stringify(catalog), /source\/m|other\/m|test-only-review|test-account/);
  assert.equal((await request('source/m')).status, 403);
  assert.equal((await request('auto')).ok, false);
  assert.deepEqual(calls, ['capped', 'plugin']);
});
