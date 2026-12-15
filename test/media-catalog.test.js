import assert from 'node:assert/strict';
import test from 'node:test';
import { discoverModels } from '../src/catalog.js';
import { normalizeConfig } from '../src/config.js';

const zero = { prompt: '0', completion: 0, image: '0.00' };
const paid = { ...zero, image: '0.01' };
const ids = (models) => models.map((m) => m.id);

function discover(data, options = {}) {
  const provider = { id: 'source', kind: 'openai', baseURL: 'https://catalog.invalid/v1', free: true,
    discover: true, ...options };
  const { providers } = normalizeConfig({ providers: [provider] }, {});
  return discoverModels(providers[0], async () => ({ data, models: data.map((m) => ({ ...m, key: m.id })) }));
}

test('多输出模型可同时参与聊天和生成，输入能力不代表输出能力，详情只返回展示字段', async () => {
  const rows = [
    { id: 'mix:free', architecture: { modality: 'text+image->text+image+video+audio' }, supported_parameters: ['tools'] },
    { id: 'pic:free', outputs: ['image'], developer: 'ACME', owned_by: 'Example', apiKey: 'omitted' },
    { id: 'vec:free', type: 'embedding' }, { id: 'rank:free', task: 'rerank' },
    { id: 'reader:free', inputs: ['text', 'image'], outputs: ['text'] },
    { id: 'clip:free', task: 'image-to-video' }, { id: 'listen:free', task: 'transcription' },
    { id: 'classified:free', task: 'moderation' }, { id: 'paid', task: 'tts' },
  ];
  const catalog = await discover([...rows, rows[0]].map((m) => ({ ...m, pricing: zero })), { kind: 'openrouter' });
  assert.deepEqual(catalog.ids, ids(rows));
  assert.deepEqual(ids(catalog.modelDetails), ids(rows));
  assert.deepEqual(catalog.modelDetails[1], { id: 'pic:free', developer: 'ACME', publisher: 'Example' });
  assert.deepEqual(catalog.modelTypes[0].outputs, ['text', 'image', 'video', 'audio']);
  assert.deepEqual(ids(catalog.models), ['mix:free', 'reader:free']);
  assert.deepEqual(ids(catalog.mediaModels), ['mix:free', 'pic:free', 'vec:free', 'rank:free']);
  assert.deepEqual(catalog.mediaModels[0], { id: 'mix:free', free: true, capabilities: { vision: true, tools: true, json: false } });
});

test('非聊天目录不放行付费、价格不明、免费标记不符或同 ID 声明矛盾的模型', async () => {
  const pic = (id, pricing = zero, isFree = true) => ({ id, pricing, isFree, task: 'text-to-image' });
  const rows = [
    pic('good:free'), pic('a:free'), pic('a:free', paid), pic('b:free', paid), pic('b:free'),
    pic('c:free', null), pic('d:free', zero, false), { id: 'e:free', task: 'tts' },
    pic('f:free'), { ...pic('f:free'), task: 'tts' }, { id: 'g:free', task: 'tts', pricing: zero },
    pic('h:free', zero, 'false'), { ...pic('i:free'), free: false },
  ];
  const kilo = await discover(rows, { kind: 'kilo' });
  assert.deepEqual(ids(kilo.mediaModels), ['good:free']);
  assert.deepEqual(ids((await discover(rows)).mediaModels), ['good:free', 'g:free']);
  assert.deepEqual((await discover(rows, { free: false })).mediaModels, []);
  const models = ['e:free', 'a:free', { id: 'g:free', free: false }];
  assert.deepEqual(ids((await discover(rows, { models })).mediaModels), []);
  const allowance = await discover([pic('x', paid), pic('y', paid)],
    { kind: 'allowance', models: ['y'], quota: { totalRequests: 5 } });
  assert.deepEqual(ids(allowance.mediaModels), []);
});

test('显式模型配置只补充缺失的方向，不能把已有不兼容声明改成可聊天', async () => {
  const rows = [
    { id: 'draw' }, { id: 'voice', inputs: ['text'] }, { id: 'vec', type: 'embedding' },
    { id: 'listen', task: 'transcription' }, { id: 'other', output_modalities: ['mesh'] },
    { id: 'asr', inputs: ['audio'] }, { id: 'silent' },
  ];
  const models = [
    { id: 'voice', outputs: ['audio'], capabilities: { tools: false } },
    { id: 'draw', outputs: ['image'] }, { id: 'silent', inputs: ['audio'] },
    ...rows.slice(2, 6).map(({ id }) => ({ id, inputs: ['text'], outputs: ['text'] })),
  ];
  for (const options of [{}, { kind: 'local', baseURL: 'http://localhost/v1' }]) {
    const result = await discover(rows.map(row => ({ ...row, pricing: zero })), { ...options, models, capabilities: { tools: true } });
    assert.deepEqual(result.models, []);
    assert.deepEqual(ids(result.mediaModels), ['voice', 'draw', 'vec']);
    assert.equal(result.mediaModels[0].capabilities.tools, false);
    assert.equal(result.mediaModels[1].capabilities.tools, true);
    assert.deepEqual(result.modelTypes[3], { id: 'listen', inputs: ['audio'], outputs: ['text'] });
  }
});

test('通用本地端点可提供多种任务，LM Studio 只新增向量，云端别名和价格冲突均排除', async () => {
  const rows = [
    { id: 'talk', type: 'llm' }, { id: 'vec', type: 'embedding', publisher: 'Example', max_context_length: 2048 },
    { id: 'voice', task: 'tts' }, { id: 'movie', outputs: ['video'] },
    { id: 'special', inputs: ['image'], outputs: ['embedding'], type: 'embedding' },
    { id: 'alias', type: 'embedding' }, { id: 'alias', details: { remote_host: 'elsewhere' } },
    { id: 'proxy', type: 'embedding', source: { type: 'cloud' } },
    { id: 'x', type: 'embedding', pricing: paid }, { id: 'x', type: 'embedding' },
    { id: 'y', type: 'embedding' }, { id: 'y', type: 'embedding', pricing: paid },
  ];
  for (const kind of ['local', 'lmstudio']) {
    const catalog = await discover(rows, { kind, baseURL: 'http://localhost/v1' });
    assert.deepEqual(catalog.ids, ['talk']);
    assert.deepEqual(ids(catalog.models), ['talk']);
    assert.deepEqual(ids(catalog.mediaModels), kind === 'local' ? ['vec', 'voice', 'movie'] : ['vec']);
    assert.deepEqual(ids(catalog.modelDetails), ['talk', 'vec', 'voice', 'movie', 'special', 'x', 'y']);
    assert.deepEqual(catalog.modelDetails[1], { id: 'vec', publisher: 'Example', context: 2048 });
  }
});

test('Ollama 复用本地标签和详情，只把明确支持 embedding 的本地模型加入向量池', async () => {
  const provider = { kind: 'ollama', local: true, baseURL: 'http://localhost:11434/v1', models: [], free: true };
  const calls = [];
  const catalog = await discoverModels(provider, async (url, body) => {
    if (!body) return { models: [
      { name: 'vec', details: { parameter_size: '1B' } }, { name: 'talk' }, { name: 'alias' },
      { name: 'org/bge' }, { name: 'audio-generation' }, { name: 'x:cloud' }, { name: 'bad', pricing: paid },
    ] };
    calls.push(body.model);
    if (body.model === 'talk') return { capabilities: ['completion'] };
    if (body.model === 'alias') return { capabilities: ['embedding'], remote_model: 'abc' };
    if (body.model === 'org/bge') return {};
    if (body.model === 'audio-generation') return { capabilities: ['tts'] };
    return { capabilities: ['embedding'], details: { quantization_level: 'Q8' },
      model_info: { 'general.architecture': 'bert', 'bert.context_length': 512 } };
  });
  assert.deepEqual(calls, ['vec', 'talk', 'alias', 'org/bge', 'audio-generation', 'bad']);
  assert.deepEqual(ids(catalog.models), ['talk']);
  assert.deepEqual(ids(catalog.mediaModels), ['vec']);
  assert.deepEqual(catalog.modelDetails[0], { id: 'vec', context: 512, parameters: '1B', quantization: 'Q8' });
});
