import assert from 'node:assert/strict';
import test from 'node:test';
import { agnesProvider } from '../src/agnes.js';
import { discoverModels } from '../src/catalog.js';
import { envPrefix } from '../src/channel-presets.js';
import { normalizeConfig } from '../src/config.js';
import { freeSources } from '../src/free-sources.js';
import { createGateway } from '../src/gateway.js';
import { defaultConfig } from '../src/presets.js';
import { createPricedGateway } from './helpers.js';

const account = 'a'.repeat(32);
const sources = {
  fortytwo: ['https://api.fortytwo.network/v1', 'deepseek/deepseek-v4.1-flash-1017:free'],
  qiniu: ['https://api.qnaigc.com/v1', 'nvidia/nemotron-3-ultra-550b-a55b0-free'],
  cloudflare: ['https://api.cloudflare.com/client/v4/accounts/' + account + '/ai/v1', '@cf/qwen/qwen3.8-27b'],
  modelbest: ['https://api.modelbest.cn/v1', 'MiniCPM-V-4.7-1B'],
  dots: ['https://note3-prev-api.askdiandian.com/v1', 'dots3-note-prev'],
  unisound: ['https://maas-api.unisound.com/v1', 'u2-flash'],
  'siliconflow-free': ['https://api.siliconflow.cn/v1', 'THUDM/GLM-Z1-9B-0414'],
};
const messages = [{ role: 'user', content: 'hello' }];
const config = (env, catalog = false) => defaultConfig(env, { catalog, probeLocal: false });
const activeModels = source => source.models.filter(m => !m.expiresAt || Date.parse(m.expiresAt) > Date.now());
const trial = 'XingChenAGI/Xing4.1-Preview';

function optIn(id) {
  const key = envPrefix(id);
  return { [key + '_API_KEY']: 'test-' + id, [key + '_TRIAL']: '1',
    ...(id === 'cloudflare' && { CLOUDFLARE_ACCOUNT_ID: account }) };
}

test('未接入预览只查询公开价格页，核验失败不放行，其他离线预览保留输入输出类型', async t => {
  const env = Object.fromEntries(Object.keys(sources).map(id => [envPrefix(id) + '_API_KEY', 'unused']));
  assert.deepEqual(config(env).providers, []);
  const providers = config(env, true).providers.filter(p => Object.hasOwn(sources, p.id));
  let calls = 0;
  const gateway = await createGateway({ providers }, { env, fetch: async () => { calls++; throw Error(); } });
  t.after(() => gateway.close());
  assert.equal(gateway.sources().length, Object.keys(sources).length);
  for (const s of gateway.sources()) {
    assert.equal(s.catalogOnly, true);
    assert.deepEqual(s.enabledModels, []);
    assert.deepEqual(s.mediaModels, []);
    assert.throws(() => gateway.setCatalogOnly(s.provider, false), { code: 'invalid_request' });
    if (s.priceStatus) {
      assert.deepEqual(s.catalogModels, []);
      assert.equal(s.priceStatus.disabled.length, freeSources[s.provider].models.length);
      continue;
    }
    assert.ok(s.catalogModels.includes(sources[s.provider][1]));
    for (const m of activeModels(freeSources[s.provider])) {
      const type = s.modelTypes.find(row => row.id === m.id);
      assert.deepEqual(type, { id: m.id, inputs: m.inputs, outputs: m.outputs });
      assert.ok(s.catalogModels.includes(m.id));
    }
  }
  assert.equal(calls, 3);
  assert.deepEqual(gateway.models().data.map(m => m.id), ['auto']);
});

test('Cloudflare 账户 ID 必须是 32 位十六进制，不能注入路径', () => {
  for (const id of [undefined, 'a'.repeat(31), '../ai', account + '/proxy', 'g'.repeat(32)]) {
    assert.throws(() => config({ ...optIn('cloudflare'), CLOUDFLARE_ACCOUNT_ID: id }), { code: 'invalid_config' });
  }
});

test('八个官网来源未读到价格时全部停用、说明原因且拒绝直接调用', async t => {
  const ids = ['rime', 'elevenlabs', 'bilibili', 'moss', 'scaledown', 'cloudflare', 'dots', 'unisound'];
  const env = Object.assign({ BILIBILI_FREE: '1' }, ...ids.filter(id => id !== 'bilibili').map(optIn));
  let calls = 0;
  const gateway = await createGateway(config(env), { env, fetch: async () => { calls++; throw Error('unexpected'); } });
  t.after(() => gateway.close());
  assert.deepEqual(gateway.sources().map(s => s.provider).sort(), [...ids].sort());
  for (const source of gateway.sources()) {
    assert.deepEqual(source.enabledModels, []);
    assert.deepEqual(source.mediaModels, []);
    assert.match(source.priceStatus.reason, /官网.*下载失败/);
    assert.deepEqual(source.priceStatus.disabled.map(m => m.id), freeSources[source.provider].models.map(m => m.id));
  }
  for (const type of ['text', 'audio', 'image', 'video', 'embedding']) {
    assert.deepEqual(gateway.models(undefined, type).data.map(m => m.id), ['auto']);
  }
  await assert.rejects(gateway.chatCompletions({ model: 'dots/dots3-note-prev', messages }), { code: 'model_not_found' });
  assert.equal(calls, ids.length);
});

test('免密钥翻译仅在指定的官方端点启用，不允许携带密钥', () => {
  const env = { BILIBILI_FREE: '1', BILIBILI_API_KEY: 'unused' };
  const [provider] = config(env).providers;
  const check = change => normalizeConfig({ providers: [{ ...provider, ...change }] }, env).providers[0];
  assert.equal(provider.id, 'bilibili');
  assert.equal(check({}).apiKey, undefined);
  for (const change of [{ apiKey: 'test' }, { apiKeyEnv: 'BILIBILI_API_KEY' },
    { baseURL: 'https://example.invalid/v1' }, { models: [{ ...provider.models[0], directOnly: false }] }]) {
    assert.throws(() => check(change), { code: 'invalid_config' });
  }
});

test('免费名单排除付费版、非赠额型号和不兼容的接口', () => {
  const ids = id => freeSources[id].models.map(m => m.id);
  for (const id of ['fortytwo', 'qiniu', 'dots']) assert.deepEqual(ids(id), [sources[id][1]]);
  assert.deepEqual(ids('unisound'), ['u2-flash', 'u2-med', 'u2-radimed']);
  for (const id of ids('cloudflare')) {
    assert.doesNotMatch(id, /^@cf\/(?:deepseek-ai\/deepseek-v4|zai-org\/glm-5|moonshotai\/kimi-k2\.[67]|thinkingmachines\/inkling)/);
  }
  for (const id of ids('modelbest')) assert.doesNotMatch(id, /^(?:MiniCPM-OCR-1\.0|MiniCPM5|VoxCPM)/);
  for (const id of ids('siliconflow-free').filter(id => id !== trial)) {
    assert.doesNotMatch(id, /^(?:Pro\/|XingChenAGI\/|FunAudioLLM\/)/);
  }
  const direct = id => freeSources[id].models.filter(m => m.directOnly).map(m => m.id);
  assert.deepEqual(direct('unisound'), ['u2-med', 'u2-radimed']);
  assert.deepEqual(direct('modelbest'), ['MiniCPM-OCR-Jev']);
  assert.deepEqual(direct('siliconflow-free'), [trial, 'tencent/Hunyuan-MT-7B', 'PaddlePaddle/PaddleOCR-VL-1.5']);
});

test('自定义 JSON 不能伪造预设、换站点、扩充名单或解除指定调用，允许缩小名单', () => {
  const env = { ...optIn('cloudflare'), AGNES_API_KEY: 'intl', AGNES_CN_API_KEY: 'china' };
  const check = provider => normalizeConfig({ providers: [provider] }, env).providers[0];
  for (const item of [...Object.keys(sources), 'mimo', 'moss', 'agnes', 'agnes-cn']) {
    const provider = item.startsWith('agnes') ? agnesProvider(item) : {
      id: item, kind: 'curated', baseURL: freeSources[item].baseURL.replace('{accountId}', account),
      models: freeSources[item].models, free: true, apiKey: 'test-only',
    };
    const [first] = provider.models;
    const reduced = check({ ...provider, models: [first] });
    assert.equal(reduced.models.length, 1);
    for (const change of [
      { id: 'unknown' }, { baseURL: 'https://example.invalid/v1' }, { baseURL: provider.baseURL + '/alternative' },
      { discover: item.startsWith('agnes') ? false : !freeSources[item].discover }, { apiKey: undefined, apiKeyEnv: undefined }, { apiKey: '  ' },
      { price: 1 }, { is_paid: true }, { free: false }, { models: [{ ...first, outputs: ['audio', 'video'] }] },
      { models: [{ ...first, id: 'not-listed' }] }, { models: [{ ...first, is_free: false }] },
      { models: [{ ...first, output_pricing: 0.1 }] }, { catalogOnly: true, discover: true },
      ...provider.models.filter(m => m.directOnly).map(m => ({ models: [{ ...m, directOnly: false }] })),
    ]) assert.throws(() => check({ ...provider, ...change }), { code: 'invalid_config' }, item);
  }
  const [cloudflare] = config(optIn('cloudflare')).providers;
  for (const invalid of ['preview', 'abc', account + '%2F', account + '/v1']) {
    assert.throws(() => check({ ...cloudflare, baseURL: cloudflare.baseURL.replace(account, invalid) }),
      { code: 'invalid_config' });
  }
  assert.throws(() => check({ ...agnesProvider('agnes'), baseURL: agnesProvider('agnes-cn').baseURL }),
    { code: 'invalid_config' });
  assert.equal(check({ id: 'custom', kind: 'openai', baseURL: 'https://custom.invalid/v1',
    free: true, models: ['my-model'] }).models[0].id, 'my-model');
});

test('短期限免的官方截止时间传至发现结果，不允许配置延长或移除', async () => {
  const id = 'siliconflow-free';
  const model = freeSources[id].models.find(m => m.id === trial);
  const check = m => normalizeConfig({ providers: [{ id, baseURL: sources[id][0], kind: 'curated',
    free: true, apiKey: 'testing', models: [m] }] }, {}).providers[0];
  const provider = check(model);
  const expiresAt = '2026-12-16T00:00:00+08:00';
  assert.equal(provider.models[0].expiresAt, expiresAt);
  const { models } = await discoverModels(provider, async () => ({ data: [{ id: trial, free: true }] }));
  assert.equal(models[0].expiresAt, expiresAt);
  for (const expiresAt of [undefined, '2027-01-01T00:00:00Z', '']) {
    assert.throws(() => check({ ...model, expiresAt }), { code: 'invalid_config' });
  }
});

test('跨过限免截止时间后，已同步的型号也须立即从预览和调用列表移除', async t => {
  const deadline = Date.parse('2026-12-16T00:00:00+08:00');
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now);
  const id = 'siliconflow-free';
  const env = optIn(id);
  const preview = config({}, true).providers.find(p => p.id === id);
  const previewGateway = await createGateway({ providers: [preview] }, { env: {} });
  t.after(() => previewGateway.close());
  const gateway = await createGateway(config(env), { env,
    fetch: async () => Response.json({ data: [{ id: trial, free: true }, { id: sources[id][1], free: true }] }) });
  t.after(() => gateway.close());
  const model = id + '/' + trial;
  const visible = () => [
    previewGateway.sources()[0].catalogModels.includes(trial),
    gateway.sources()[0].enabledModels.includes(trial),
    gateway.models().data.some(m => m.id === model),
  ];
  assert.deepEqual(visible(), [true, true, true]);
  assert.equal(gateway.candidates({ model, messages })[0].publicID, model);
  now = deadline;
  assert.deepEqual(visible(), [false, false, false]);
  assert.throws(() => gateway.candidates({ model, messages }), /限免活动已结束/);
  assert.deepEqual(gateway.sources()[0].enabledModels, [sources[id][1]]);
});

test('目录重复记录中的收费标记和非零单价优先，忽略名单外的免费标签', async () => {
  const env = optIn('modelbest');
  const [provider] = normalizeConfig(config(env), env).providers;
  const id = sources.modelbest[1];
  const ok = { id, free: true, is_free: true, input_pricing: '0.0', output_pricing: 0, isPaid: false };
  const read = data => discoverModels(provider, async () => ({ data }));
  assert.deepEqual((await read([ok])).ids, [id]);
  for (const charge of [{}, { is_free: false }, { is_paid: true }, { requiresPayment: true },
    { input_pricing: 1 }, { outputPricing: '0.01' }, { input_cost_per_token: '1e-6' },
    { pricePerRequest: 0.02 }, { output_price: null }]) {
    const result = await read([ok, { id, ...charge }, ok, { id: 'another', free: true }]);
    for (const list of Object.values(result)) assert.deepEqual(list, []);
  }
});

for (const [id, [url, model]] of Object.entries(sources)) {
  test(id + ' 仅向官方接口发送相应密钥和精确型号，排除发现的付费型号', async t => {
    const env = optIn(id);
    const source = freeSources[id];
    const calls = [];
    let data = source.models.map(m => ({ id: m.id, free: true }));
    data.push({ id: 'paid', free: false }, { id: 'extra', free: true });
    const gateway = await createPricedGateway(config(env), {
      env, fetch: async (requestURL, init) => {
        const headers = new Headers(init.headers);
        calls.push([requestURL, headers.get('authorization'), headers.get('api-key'),
          init.body ? JSON.parse(init.body).model : null]);
        if (requestURL.endsWith('/models')) return Response.json({ data });
        return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      },
    });
    t.after(() => gateway.close());
    const expected = (path, m) => [url + path, id === 'dots' ? null : 'Bearer test-' + id,
      id === 'dots' ? 'test-dots' : null, m];
    const fullID = id + '/' + model;
    await gateway.chatCompletions({ model: fullID, messages });
    assert.deepEqual(calls, [...(source.discover ? [expected('/models', null)] : []),
      expected('/chat/completions', model)]);
    const automatic = gateway.candidates({ model: 'auto', messages }).map(m => m.id);
    const [status] = gateway.sources();
    assert.deepEqual([...status.enabledModels, ...status.mediaModels].sort(), activeModels(source).map(m => m.id).sort());
    for (const m of activeModels(source)) {
      if (m.directOnly || !m.outputs.includes('text')) assert.ok(!automatic.includes(m.id));
      if (m.directOnly) assert.equal(gateway.candidates({ model: id + '/' + m.id, messages })[0].id, m.id);
    }
    assert.ok(automatic.includes(model));
    if (source.discover) {
      data = [{ id: model, price: 1 }, { id: model, free: true }, { id: model + '-pro', free: true }];
      await gateway.refreshModels();
      assert.deepEqual(gateway.sources()[0].enabledModels, []);
      assert.deepEqual(gateway.sources()[0].mediaModels, []);
      assert.throws(() => gateway.candidates({ model: fullID, messages }), { code: 'model_not_found' });
    }
  });
}

test('向量与重排请求走各自的上游接口', async t => {
  const env = { ...optIn('cloudflare'), ...optIn('siliconflow-free') };
  const calls = [];
  const gateway = await createPricedGateway(config(env), {
    env, fetch: async (url, request) => {
      if (url.endsWith('/models')) return Response.json({ data: freeSources['siliconflow-free'].models.map(m => ({ ...m, free: true })) });
      calls.push([url, JSON.parse(request.body).model]);
      return url.endsWith('/rerank') ? Response.json({ results: [{ index: 0, relevance_score: 1 }] })
        : Response.json({ data: [{ index: 0, embedding: [0, 1] }] });
    },
  });
  t.after(() => gateway.close());
  await gateway.call('embedding', { model: 'cloudflare/@cf/baai/bge-m3', input: 'a' });
  await gateway.call('embedding', { model: 'siliconflow-free/BAAI/bge-m3', input: ['a'] });
  await gateway.call('rerank', { model: 'siliconflow-free/BAAI/bge-reranker-v2-m3', query: 'a', documents: ['b'] });
  assert.deepEqual(calls, [
    [sources.cloudflare[0] + '/embeddings', '@cf/baai/bge-m3'],
    [sources['siliconflow-free'][0] + '/embeddings', 'BAAI/bge-m3'],
    [sources['siliconflow-free'][0] + '/rerank', 'BAAI/bge-reranker-v2-m3'],
  ]);
});
