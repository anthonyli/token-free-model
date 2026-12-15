import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway } from '../src/index.js';
import { discoverModels } from '../src/catalog.js';

const zero = { prompt: '0', completion: '0.00', request: 0 };
const paid = { ...zero, completion: '0.000001' };
const row = (id, pricing = zero) => ({ id, pricing });

async function catalog(t, kind, data, options = {}) {
  const provider = { id: kind, kind, baseURL: 'https://catalog.invalid/v1', discover: true, ...options };
  let document = { data };
  const attempts = [];
  const gateway = await createGateway({ providers: [provider] }, {
    env: {},
    fetch: async (url, init) => {
      if (url === provider.baseURL + '/models' && init.method === 'GET') return Response.json(document);
      attempts.push(JSON.parse(init.body).model);
      return Response.json({ error: { message: 'offline' } }, { status: 503 });
    },
  });
  t.after(() => gateway.close());
  return {
    gateway,
    attempts,
    ids: () => gateway.models().data.filter((m) => m.owned_by === provider.id).map((m) => m.id),
    refresh(body) { document = body; return gateway.refreshModels(); },
  };
}

test('OpenRouter 只启用零价免费变体和免费路由，并同步聊天能力', async (t) => {
  const { gateway, ids } = await catalog(t, 'openrouter', [
    { ...row('org/a:free'), architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools', 'structured_outputs'] },
    row('openrouter/free'), row('org/a'), row('org/a:free:online'), row('org/b:free', paid),
    { ...row('org/photo:free'), architecture: { output_modalities: ['image'] } },
  ]);
  assert.deepEqual(ids(), ['openrouter/org/a:free', 'openrouter/openrouter/free']);
  const model = gateway.models().data.find((m) => m.id === 'openrouter/org/a:free');
  assert.deepEqual(model.capabilities, { vision: true, tools: true, json: true });
});

test('Kilo 要求明确免费标志、免费 ID 和零价格同时成立', async (t) => {
  const kilo = (id, isFree, pricing) => ({ ...row(id, pricing), isFree });
  const { ids } = await catalog(t, 'kilo', [
    kilo('kilo-auto/free', true), kilo('org/a:free', true), kilo('org/b:free', false),
    kilo('org/c:free', 'true'), kilo('org/d:free', true, paid), kilo('org/e', true), row('org/f:free'),
  ]);
  assert.deepEqual(ids(), ['kilo/kilo-auto/free', 'kilo/org/a:free']);
});

test('免费后缀不能掩盖缺失、格式异常或另行计费的价格项', async (t) => {
  const prices = [null, {}, { prompt: '0' }, { completion: 0 }, { ...zero, prompt: false },
    { ...zero, completion: '' }, { ...zero, request: '-1' }, { ...zero, image: '0.0002' },
    { ...zero, input_cache_read: '1e-500' }, { ...zero, prompt: ' 0 ' }];
  const { ids } = await catalog(t, 'openrouter', [
    { id: 'missing:free' }, ...prices.map((value, i) => row(i + ':free', value)), row('ok:free'),
  ]);
  assert.deepEqual(ids(), ['openrouter/ok:free']);
});

test('同一目录中的重复 ID 去重，价格冲突时无论顺序都禁止路由', async (t) => {
  const { ids } = await catalog(t, 'openrouter', [
    row('ok:free'), row('ok:free'), row('a:free'), row('a:free', paid), row('b:free', paid), row('b:free'),
  ]);
  assert.deepEqual(ids(), ['openrouter/ok:free']);
});

test('OpenRouter、Kilo 的零价格不能覆盖额外计费字段', async t => {
  for (const kind of ['openrouter', 'kilo']) {
    const model = (id, fields = {}) => ({ ...row(id + ':free'), isFree: true, ...fields });
    const { ids } = await catalog(t, kind, [
      model('ok'), model('a', { cost: { output: 1 } }), model('b', { rate: 'x1' }),
      model('c', { price: 0.01 }), model('d', { price: 1 }), model('d'),
    ]);
    assert.deepEqual(ids(), [kind + '/ok:free']);
  }
});

test('显式试用来源严格核对型号、输出类型、收费冲突，拒绝空名单和无类型静态配置', async t => {
  const chat = 'THUDM/GLM-Z1-9B-0414', pic = 'Kwai-Kolors/Kolors';
  const options = { id: 'siliconflow-free', baseURL: 'https://api.siliconflow.cn/v1', apiKey: 'test-only',
    free: true, models: [{ id: chat, outputs: ['text'] }, { id: pic, outputs: ['image'] }] };
  const { ids, refresh, gateway } = await catalog(t, 'curated',
    [row(chat), row(pic), row('other')], options);
  assert.deepEqual(ids(), ['siliconflow-free/' + chat]);
  assert.deepEqual(gateway.sources()[0].mediaModels, [pic]);
  await refresh({ data: [{ id: chat, outputs: ['image'] }, { id: pic, rate: 1 }, row('other')] });
  assert.deepEqual(ids(), []);
  assert.deepEqual(gateway.sources()[0].mediaModels, []);
  for (const change of [{ free: false }, { models: [] }, { models: [chat] }, { discover: false },
    { models: [{ id: chat, outputs: ['text'], price: 0.1 }] }]) {
    await assert.rejects(catalog(t, 'curated', [], { ...options, ...change }), { code: 'invalid_config' });
  }
});

test('远端 OpenAI 兼容来源声明 free 后，自动发现仍只放行明确零价模型', async (t) => {
  const { ids, gateway, attempts } = await catalog(t, 'openai', [
    row('free'), row('paid', paid), { id: 'unknown' },
  ], { free: true });
  assert.deepEqual(ids(), ['openai/free']);
  assert.deepEqual(gateway.sources()[0].discoveredModels, ['free', 'paid', 'unknown']);
  await assert.rejects(gateway.chatCompletions({ model: 'auto', messages: [{ role: 'user', content: 'test' }] }),
    { code: 'all_upstreams_unavailable' });
  assert.deepEqual(attempts, ['free']);
});

test('目录更新后立即移除收费或下架的模型，指定旧 ID 不向上游发请求', async (t) => {
  for (const kind of ['openai', 'openrouter', 'kilo']) {
    const model = (id, pricing) => ({ ...row(id, pricing), isFree: true });
    const { ids, gateway, refresh, attempts } = await catalog(t, kind,
      [model('old:free'), model('gone:free')], { free: true });
    assert.deepEqual(ids(), [kind + '/old:free', kind + '/gone:free']);
    await refresh({ data: [model('old:free', paid), model('new:free')] });
    assert.deepEqual(ids(), [kind + '/new:free']);
    await assert.rejects(gateway.chatCompletions({ model: kind + '/old:free', messages: [{ role: 'user', content: 'test' }] }),
      { code: 'model_not_found' });
    assert.deepEqual(attempts, []);
  }
});

test('开启发现的白名单不能覆盖上游涨价，也不会扩大到名单之外', async (t) => {
  const { ids, refresh } = await catalog(t, 'openai', [row('allowed'), row('other')],
    { free: true, models: ['allowed'] });
  assert.deepEqual(ids(), ['openai/allowed']);
  await refresh({ data: [row('allowed', paid), row('other')] });
  assert.deepEqual(ids(), []);
});

test('远端目录失效时停止使用旧模型，恢复后只启用新目录', async (t) => {
  const { ids, gateway, refresh } = await catalog(t, 'openrouter', [row('old:free')]);
  assert.deepEqual(ids(), ['openrouter/old:free']);
  const [failure] = await refresh({ data: null });
  assert.equal(failure.ok, false);
  assert.ok(gateway.sources()[0].refreshError);
  assert.deepEqual(ids(), []);
  await refresh({ data: [row('fresh:free')] });
  assert.equal(gateway.sources()[0].refreshError, null);
  assert.deepEqual(ids(), ['openrouter/fresh:free']);
});

test('完整目录包含收费及非对话模型的分类，聊天池仍受价格与任务类型约束', async () => {
  const provider = { kind: 'openrouter', baseURL: 'https://catalog.invalid/v1', models: [], free: true };
  const data = [
    { ...row('reader:free'), architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } },
    { ...row('draw:free'), task: 'text-to-image' },
    { ...row('film:free'), modalities: { input: ['text', 'image'], output: ['video'] } },
    { ...row('voice:free', paid), input_modalities: ['text'], output_modalities: ['audio'] },
    { ...row('vectors:free'), type: 'embedding' },
    { ...row('rank:free'), task: 'rerank' },
    { ...row('listen:free'), task: 'transcription' },
    row('opaque:free'), row('opaque:free'), row('bad id '), null,
  ];
  const { ids, models, modelTypes } = await discoverModels(provider, async () => ({ data }));
  assert.deepEqual(ids, data.slice(0, 8).map((m) => m.id));
  assert.deepEqual(modelTypes, [
    { id: 'reader:free', inputs: ['text', 'image'], outputs: ['text'] },
    { id: 'draw:free', inputs: ['text'], outputs: ['image'] },
    { id: 'film:free', inputs: ['text', 'image'], outputs: ['video'] },
    { id: 'voice:free', inputs: ['text'], outputs: ['audio'] },
    { id: 'vectors:free', inputs: ['text'], outputs: ['embedding'] },
    { id: 'rank:free', inputs: ['text'], outputs: ['rerank'] },
    { id: 'listen:free', inputs: ['audio'], outputs: ['text'] },
    { id: 'opaque:free', inputs: ['unknown'], outputs: ['unknown'] },
  ]);
  assert.deepEqual(models.map((m) => m.id), ['reader:free', 'opaque:free']);
  assert.equal(models[0].capabilities.vision, true);
});

test('白名单和账号额度不能把非对话模型加入聊天池，重复 ID 的矛盾声明也不能放行', async () => {
  const provider = { kind: 'allowance', models: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'metered' }], free: true };
  const data = [
    row('a'), { ...row('a'), output_modalities: ['video'] },
    { ...row('b'), task: 'image-generation' }, row('b'),
    { ...row('c'), task: 'chat' }, row('metered', paid), { ...row('unlisted', paid), task: 'chat' },
  ];
  const { models, modelTypes } = await discoverModels(provider, async () => ({ data }));
  assert.deepEqual(modelTypes.map((m) => m.outputs), [['video'], ['image'], ['text'], ['unknown'], ['text']]);
  assert.deepEqual(models.map((m) => m.id), ['c']);
});
