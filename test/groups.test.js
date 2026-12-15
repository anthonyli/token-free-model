import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { normalizeConfig } from '../src/config.js';
import { startGatewayServer } from '../src/index.js';
import { productFixture, provider } from './helpers.js';

const env = { PAGEON_KEY: 'pageon-test-key', OTHER_KEY: 'other-test-key' };
const groups = { 'pageon-text': ['a/m', 'b/n'], other: ['b/n'], hidden: ['c/m'] };
const server = {
  port: 0, apiKeyEnvs: ['PAGEON_KEY', 'OTHER_KEY'],
  keyGroups: { PAGEON_KEY: ['pageon-text', 'other'] },
};
const source = (id, options) => provider(id, `https://${id}.invalid/v1`, options);
// C has the highest global priority and shares A's model ID. Neither should put it ahead of B in the group.
const providers = [source('c'), source('b', { models: ['n'] }), source('a')];
const messages = [{ role: 'user', content: 'hello' }];

async function fixture(t, { failures = [], config = {}, options = {} } = {}) {
  const calls = [], reads = [];
  const running = await startGatewayServer(productFixture(t, {
    providers, groups, server, cooldownMs: 1, routing: { waitMs: 0, maxTotalAttempts: 3 }, ...config,
  }), {
    env, ...options,
    fetch: async (url, request) => {
      const id = new URL(url).hostname.split('.')[0];
      if (url.endsWith('/models')) {
        reads.push(id);
        const upstream = (config.providers ?? providers).find(p => p.id === id);
        return Response.json({ data: upstream.models.map(m => ({ id: m.id ?? m, free: upstream.free })) });
      }
      const body = JSON.parse(request.body);
      calls.push(`${id}/${body.model}`);
      const status = failures.shift();
      if (status) return Response.json({ error: {} }, { status });
      return Response.json({ choices: [{ message: { role: 'assistant', content: id }, finish_reason: 'stop' }] });
    },
  });
  t.after(() => running.shutdown({ timeoutMs: 100 }));
  async function post(model, { path = 'chat/completions', session, key = env.PAGEON_KEY } = {}) {
    const headers = path === 'messages' ? { 'x-api-key': key } : { Authorization: 'Bearer ' + key };
    if (session) headers['X-TFM-Session-Id'] = session;
    const body = path === 'responses' ? { model, input: 'hello' } : { model, messages, max_tokens: 64 };
    const res = await fetch(running.baseURL + '/' + path, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    await res.text();
    return res.status;
  }
  async function models(key, query = '') {
    const res = await fetch(running.baseURL + '/models' + query, { headers: { Authorization: 'Bearer ' + key } });
    assert.equal(res.status, 200);
    return (await res.json()).data.map(row => row.id);
  }
  reads.length = 0;
  return { running, calls, post, models, reads };
}

test('指定组优先按组内顺序切换，组外同名模型不插队，同会话保持成功来源', async t => {
  const { post, calls } = await fixture(t, { failures: [429] });
  const session = 'same-session';
  assert.equal(await post('group/pageon-text', { session }), 200);
  await delay(5);
  assert.equal(await post('group/pageon-text', { session }), 200);
  assert.equal(await post('group/pageon-text', { session, key: env.OTHER_KEY }), 200);
  assert.deepEqual(calls, ['a/m', 'b/n', 'b/n', 'a/m']);
});

test('其他自定义组全部不可用后才用未分组同名模型，重叠成员只试一次', async t => {
  const { post, calls, running } = await fixture(t, {
    config: { groups: { 'pageon-text': ['a/m'], other: ['a/m', 'b/n'], extra: ['b/n'] } },
    failures: [503, 503],
  });
  const model = 'group/pageon-text';
  assert.deepEqual(running.gateway.candidates({ model, messages }).map(e => e.publicID), ['a/m', 'b/n', 'c/m']);
  const session = 'ordered-fallback';
  assert.equal(await post(model, { session }), 200);
  assert.deepEqual(calls, ['a/m', 'b/n', 'c/m']);
  await delay(5);
  assert.equal(await post(model, { session }), 200);
  assert.equal(await post(model, { session: 'new' }), 200);
  assert.deepEqual(calls.slice(3), ['c/m', 'a/m']);
});

test('刷新后同一档仍优先同名模型，已限流的渠道不再查目录', async t => {
  for (const requestsPerMinute of [1, 10]) {
    const { post, calls, reads } = await fixture(t, {
      config: {
        providers: [source('a', { discover: true, requestsPerMinute }), source('b', { models: ['n'] }), source('c')],
        groups: { 'pageon-text': ['a/m'], other: ['b/n', 'c/m'] },
      },
      failures: [503],
    });
    assert.equal(await post('group/pageon-text', { session: 'same-model' }), 200);
    assert.deepEqual(reads, requestsPerMinute === 1 ? [] : ['a']);
    assert.deepEqual(calls, ['a/m', 'c/m']);
  }
});

test('绑定 Key 的 auto 先用首组，组内全挂后跨到组外，三协议沿用会话，新会话从首组开始', async t => {
  const { post, calls } = await fixture(t, { failures: [503, 503] });
  const session = 'first';
  assert.equal(await post('auto', { session }), 200);
  assert.deepEqual(calls, ['a/m', 'b/n', 'c/m']);
  await delay(5);
  assert.equal(await post('auto', { path: 'responses', session }), 200);
  assert.equal(await post('auto', { path: 'messages', session }), 200);
  assert.equal(await post('group/other', { session }), 200);
  assert.equal(await post('auto', { session: 'second' }), 200);
  assert.deepEqual(calls.slice(3), ['c/m', 'c/m', 'b/n', 'a/m']);
});

test('组内成员不存在或不可用时只回退到已启用的免费文本模型', async t => {
  const unavailable = [source('paid', { free: false }), source('off', { catalogOnly: true }),
    source('image', { models: [{ id: 'm', outputs: ['image'] }] })];
  const config = {
    groups: { ...groups, 'pageon-text': ['gone/m', 'c/missing', 'paid/m', 'off/m', 'image/m'] },
    providers: [...unavailable, source('c')],
  };
  const { post, calls } = await fixture(t, { config });
  assert.equal(await post('auto'), 200);
  assert.deepEqual(calls, ['c/m']);
  const empty = await fixture(t, { config: { ...config, providers: unavailable } });
  assert.equal(await empty.post('group/pageon-text'), 503);
  assert.deepEqual(empty.calls, []);
});

test('绑定 Key 只能列出和调用 auto 与授权组，三协议都不能直点组内外模型', async t => {
  const { post, calls, models } = await fixture(t);
  assert.deepEqual((await models(env.PAGEON_KEY)).sort(), ['auto', 'group/other', 'group/pageon-text']);
  for (const path of ['chat/completions', 'responses', 'messages']) {
    for (const model of ['auto-local', 'a/m', 'c/m', 'n', 'group/hidden']) {
      assert.equal(await post(model, { path }), 403, path + ' ' + model);
    }
  }
  assert.deepEqual(calls, []);
  assert.ok((await models(env.OTHER_KEY)).includes('a/m'));
  assert.equal(await post('a/m', { key: env.OTHER_KEY }), 200);
  assert.equal(await post('auto', { key: env.OTHER_KEY }), 200);
  assert.equal(await post('group/unknown', { key: env.OTHER_KEY }), 404);
  assert.deepEqual(calls, ['a/m', 'c/m']);
});

test('按图片类型查看目录也不能看到未授权组或真实模型', async t => {
  const image = source('image', { models: [{ id: 'paint', inputs: ['text'], outputs: ['image'] }] });
  const { models, post, calls } = await fixture(t, { config: {
    providers: [...providers, image], groups: { ...groups, hidden: ['image/paint'] },
  } });
  assert.ok((await models(env.OTHER_KEY, '?type=image')).includes('image/paint'));
  const ids = await models(env.PAGEON_KEY, '?type=image');
  assert.deepEqual(ids.sort(), ['auto', 'group/other', 'group/pageon-text']);
  assert.equal(await post('image/paint'), 403);
  assert.deepEqual(calls, []);
});

test('未绑定 Key 手动指定单个模型，失败也不会自动切到同组或组外', async t => {
  const { post, calls } = await fixture(t, { failures: [503] });
  assert.equal(await post('a/m', { key: env.OTHER_KEY }), 503);
  assert.deepEqual(calls, ['a/m']);
});

test('内置编程组在三种协议中只切换匹配成员，组外聊天模型不参与兜底', async t => {
  const config = { providers: [source('chat'), source('a', { models: ['a-coder'] }),
    source('b', { models: [{ id: 'n', capabilities: { code: true } }] }),
    source('paid', { free: false, models: ['coder'] }), source('off', { catalogOnly: true, models: ['coder'] })] };
  const { running, calls, post, models } = await fixture(t, { config, failures: [503] });
  const key = env.OTHER_KEY;
  const members = running.gateway.builtinGroups().find(g => g.id === 'group/code').members;
  assert.deepEqual(members, ['a/a-coder', 'b/n']);
  assert.ok((await models(key)).includes('group/code'));
  assert.equal(await post('group/code'), 403);
  for (const path of ['chat/completions', 'responses', 'messages']) {
    assert.equal(await post('group/code', { key, path, session: 'thread' }), 200);
  }
  assert.deepEqual(calls, ['a/a-coder', 'b/n', 'b/n', 'b/n']);
  running.gateway.setCatalogOnly('a', true);
  running.gateway.setCatalogOnly('b', true);
  assert.equal(await post('group/code', { key }), 503);
  assert.ok(!(await models(key)).includes('group/code'));
  assert.equal(calls.length, 4);
  running.gateway.setCatalogOnly('a', false);
  assert.deepEqual(running.gateway.builtinGroups().find(g => g.id === 'group/code').members, ['a/a-coder']);
});

test('内置分组可独立授权，受限 Key 的 auto 不扩大访问范围', async t => {
  const config = { groups: {}, providers: [source('normal'), source('a', { models: ['deepseek-r1'] })],
    server: { ...server, keyGroups: { PAGEON_KEY: ['reasoning'] } } };
  const { calls, post, models } = await fixture(t, { config });
  assert.deepEqual(await models(env.PAGEON_KEY), ['auto', 'group/reasoning']);
  assert.deepEqual(await models(env.PAGEON_KEY, '?type=image'), ['auto']);
  assert.equal(await post('auto'), 200);
  assert.equal(await post('group/reasoning'), 200);
  for (const id of ['group/chat', 'group/builtin/reasoning', 'a/deepseek-r1']) assert.equal(await post(id), 403);
  assert.deepEqual(calls, ['a/deepseek-r1', 'a/deepseek-r1']);
  await assert.rejects(fixture(t, { config: { ...config, providers: [source('group', { models: ['reasoning'] })] } }));
});

test('已有同名自定义组保持优先，内置长名独立可用，不和固定模型混淆', async t => {
  const key = env.OTHER_KEY;
  const config = { providers: [source('normal'), source('a', { models: ['coder'] })],
    groups: { code: ['normal/m'] }, server: { ...server, keyGroups: { PAGEON_KEY: ['code'] } } };
  const { calls, post, models } = await fixture(t, { config });
  const ids = await models(key);
  assert.ok(ids.includes('group/builtin/code'));
  assert.equal(ids.filter(id => id === 'group/code').length, 1);
  assert.equal(await post('group/code'), 200);
  assert.equal(await post('group/builtin/code'), 403);
  assert.equal(await post('group/builtin/code', { key }), 200);
  assert.deepEqual(calls, ['normal/m', 'a/coder']);
});

test('组名支持中文、数字和 48 字符边界，空组、非法组名与非法成员被拒绝', () => {
  const check = groups => normalizeConfig({ providers, groups });
  assert.doesNotThrow(() => check({ 中文_组: ['a/org/model'], '1': ['b/n'], ['a'.repeat(48)]: ['a/m'] }));
  for (const id of ['', '-bad', '_bad', 'x/y', 'a b', 'a'.repeat(49)]) {
    assert.throws(() => check({ [id]: ['a/m'] }), { code: 'invalid_config' });
  }
  for (const members of [[], 'a/m', [null], ['m'], ['a/'], ['group/other'], ['a/*'], [' a/m']]) {
    assert.throws(() => check({ example: members }), { code: 'invalid_config' });
  }
});

test('未知密钥、未知组或空授权拒绝启动，绑定分组后禁止本机免密', async t => {
  for (const keyGroups of [{ UNKNOWN_KEY: ['other'] }, { PAGEON_KEY: ['other', 'missing'] },
    { PAGEON_KEY: [] }, { PAGEON_KEY: 'other' }]) {
    await assert.rejects(fixture(t, { config: { server: { ...server, keyGroups } } }));
  }
  await assert.rejects(fixture(t, { options: { env: { ...env, GATEWAY_LOCAL_NO_KEY: '1' } } }));
  const { running, post } = await fixture(t, { options: { desktop: true } });
  assert.equal(running.canToggleLocalNoKey, false);
  running.setLocalNoKey(true);
  assert.equal(await post('auto', { key: 'wrong-key' }), 401);
});
