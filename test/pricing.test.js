import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/gateway.js';
import { normalizeConfig } from '../src/config.js';
import { loadWorkspace } from '../src/workspace.js';
import { pricing } from '../src/pricing.js';
import { deferred } from './helpers.js';

const provider = { id: 'meter', baseURL: 'https://provider.invalid/v1', apiKey: 'test-secret',
  models: ['chat', { id: 'paint', outputs: ['image'] }], free: true, discover: false };
const zero = { prompt: '0', completion: 0, image: '0.0000' };
const chat = { id: 'chat', pricing: zero };
const paint = { id: 'paint', outputs: ['image'], free: true };
const messages = [{ role: 'user', content: 'test' }];
const claims = () => ({ ...structuredClone(pricing), intervalMs: 1000, maxAgeMs: 2500 });
const ids = gateway => gateway.models().data.filter(row => row.owned_by === provider.id).map(row => row.id);

test('按工作目录覆盖价格路径与定时规则，零价转收费自动停用并在下一次核实免费后恢复', { timeout: 8000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tf-prices-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.tfm'));
  const config = claims();
  config.profiles.test = { source: 'catalog', path: 'public/rates', evidence: 'zero', flag: 'isFree' };
  config.channels.meter = 'test';
  writeFileSync(join(root, '.tfm', 'pricing.json'), JSON.stringify(config));
  writeFileSync(join(root, '.tfm', 'config.json'), JSON.stringify({ providers: [provider], refreshIntervalMs: 0 }));
  const { config: workspace } = loadWorkspace({ env: { TFM_HOME: root } });
  let updates = 0;
  const second = deferred(), third = deferred();
  const calls = [];
  const gateway = await createGateway(workspace, {
    fetch: async (url, init) => {
      calls.push([url, init.method, init.redirect, init.cache]);
      return Response.json({ data: [{ ...chat, isFree: true,
        pricing: { ...zero, image: calls.length === 2 ? 0.001 : 0 } }, paint] });
    },
    onEvent(event) {
      if (event.type !== 'refreshed') return;
      updates++;
      if (updates === 2) second.resolve();
      if (updates === 3) third.resolve();
    },
  });
  t.after(() => gateway.close());
  const keepAlive = setTimeout(() => {}, 7000);
  t.after(() => clearTimeout(keepAlive));
  assert.deepEqual(ids(gateway), ['meter/chat']);
  assert.deepEqual(gateway.sources()[0].mediaModels, []);
  await second.promise;
  assert.deepEqual(ids(gateway), []);
  assert.match(gateway.sources()[0].priceStatus.disabled.find(m => m.id === 'chat').reason, /非零价格/);
  await assert.rejects(gateway.chatCompletions({ model: 'meter/chat', messages }), /已停用/);
  await third.promise;
  assert.deepEqual(ids(gateway), ['meter/chat']);
  assert.deepEqual(calls, Array(3).fill(['https://provider.invalid/v1/public/rates', 'GET', 'error', 'no-store']));
});

test('失败、下架、缺价、冲突与过期关闭指定模型、媒体、组和自动路由，未发起推理', async t => {
  let now = Date.now(), data = [chat, paint], failure = false, posts = 0;
  t.mock.method(Date, 'now', () => now);
  const gateway = await createGateway({ providers: [provider], groups: { mine: ['meter/chat', 'meter/paint'] },
    pricing: claims() }, { fetch: async (_, init) => {
      if (init.method !== 'GET') posts++;
      return failure ? new Response(null, { status: 503 }) : Response.json({ data });
    } });
  t.after(() => gateway.close());
  const [start] = gateway.sources();
  assert.equal(start.priceStatus.expiresAt, now + 2500);
  assert.deepEqual(start.enabledModels, ['chat']);
  assert.deepEqual(start.mediaModels, ['paint']);
  now += 2500;
  assert.deepEqual(ids(gateway), []);
  assert.deepEqual(gateway.sources()[0].mediaModels, []);
  assert.ok(gateway.builtinGroups().every(g => !g.members.length));
  assert.throws(() => gateway.candidates({ model: 'meter/chat', messages }), /过期/);
  assert.throws(() => gateway.candidates({ model: 'group/mine', messages }), /免费模型/);
  assert.throws(() => gateway.candidates({ model: 'auto', messages }), /免费模型/);
  failure = true;
  await gateway.refreshModels();
  const [failed] = gateway.sources();
  assert.match(failed.priceStatus.reason, /503/);
  assert.equal(failed.priceStatus.disabled.length, 2);
  failure = false;
  for (const [items, why] of [
    [[], /未列出/], [[{ id: 'chat' }], /未确认免费/],
    [[chat, { ...chat, cost: { audio: 1 } }], /非零价格/],
    [[{ ...chat, pricing: { prompt: 0 } }], /缺少完整/],
  ]) {
    data = items;
    await gateway.refreshModels();
    assert.deepEqual(ids(gateway), []);
    const status = gateway.sources()[0].priceStatus;
    assert.match(status.disabled.find(m => m.id === 'chat').reason, why);
    assert.doesNotMatch(JSON.stringify(status), /test-secret/);
    await assert.rejects(gateway.call('image', { model: 'meter/paint', prompt: 'x' }), /已停用/);
  }
  assert.equal(posts, 0);
});

test('价格规则不能跨站发送密钥、关闭同步、跳过核价或接受损坏的配置', () => {
  for (const path of ['https://other.invalid/api', '//other.invalid', '../x', '%2e%2e', 'path?key=secret', 'a\\b', '']) {
    const config = claims();
    config.profiles.standard.path = path;
    assert.throws(() => normalizeConfig({ providers: [provider], pricing: config }), { code: 'invalid_config' });
  }
  for (const change of [{ intervalMs: 0 }, { maxAgeMs: 500 }, { version: 9 }, { channels: { meter: 'missing' } },
    { profiles: { fake: { source: 'static' } } }, { trustUnknown: true }]) {
    assert.throws(() => normalizeConfig({ providers: [provider], pricing: { ...claims(), ...change } }),
      { code: 'invalid_config' });
  }
});

test('手动配置的回环代理也要核价，免费别名与回环地址均不能覆盖计费项', async t => {
  const p = { ...provider, baseURL: 'http://127.0.0.1:12345/v1' };
  let posts = 0;
  const g = await createGateway({ providers: [p] }, { fetch: async (_, init) => {
    if (init.method === 'POST') posts++;
    return Response.json({ data: [{ id: 'chat', free: true, price_per_request: 1 }, { id: 'paint' }] });
  } });
  t.after(() => g.close());
  assert.deepEqual(ids(g), []);
  assert.equal(g.sources()[0].priceStatus.disabled.length, 2);
  await assert.rejects(g.chatCompletions({ model: 'meter/chat', messages }), /已停用/);
  assert.equal(posts, 0);
});
