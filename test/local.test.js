import assert from 'node:assert/strict';
import test from 'node:test';
import { listLocalModels } from '../src/local.js';
import { discoverModels } from '../src/catalog.js';

const root = 'http://127.0.0.1:11434/internal';
const provider = (kind) => ({ kind, baseURL: `${root}/v1` });

test('Ollama 只查询本地候选的详情，剔除云端别名、非生成模型及无法确认的模型', async () => {
  const calls = [];
  const result = await listLocalModels(provider('ollama'), async (url, body) => {
    calls.push([url, body]);
    if (!body) return { models: [
      { name: 'a:latest' }, { model: 'b' }, { name: 'b' },
      { name: 'x:cloud' }, { model: 'x:20b-cloud' }, { name: 'x', model: 'x:cloud' },
      { name: 'alias1', remote_host: 'https://example.test' }, { name: 'alias2', remote_model: 'abc' },
      { name: 'alias3' }, { name: 'alias4' }, { name: 'vectors' }, { name: 'unknown' }, { name: 'broken' },
    ] };
    switch (body.model) {
      case 'a:latest': return { capabilities: ['completion', 'vision', 'tools'] };
      case 'alias3': return { remote_model: 'external', capabilities: ['completion'] };
      case 'alias4': return { remote_host: 'https://example.test', capabilities: ['completion'] };
      case 'vectors': return { capabilities: ['embedding'] };
      case 'unknown': return {};
      case 'broken': throw new Error('removed');
      default: return { capabilities: ['completion'] };
    }
  });
  assert.deepEqual(calls, [
    [`${root}/api/tags`, undefined],
    ...['a:latest', 'b', 'alias3', 'alias4', 'vectors', 'unknown', 'broken'].map((model) => [`${root}/api/show`, { model }]),
  ]);
  assert.deepEqual(result, [
    { id: 'a:latest', capabilities: { tools: true, vision: true } },
    { id: 'b', capabilities: { tools: false, vision: false } },
  ]);
});

test('Ollama 详情请求最多并发四个且按目录顺序返回', async () => {
  const models = Array.from({ length: 15 }, (_, i) => ({ name: String(i) }));
  let active = 0;
  let peak = 0;
  const result = await listLocalModels(provider('ollama'), async (url, body) => {
    if (!body) return { models };
    peak = Math.max(peak, ++active);
    if (body.model === '0') await new Promise((resolve) => setImmediate(resolve));
    active--;
    return { capabilities: ['completion'] };
  });
  assert.ok(peak <= 4);
  assert.deepEqual(result.map((m) => m.id), models.map((m) => m.name));
});

test('LM Studio 按本地 llm 的 key 同步，读取声明的能力', async () => {
  const result = await listLocalModels(provider('lmstudio'), async (url, body) => {
    assert.equal(url, `${root}/api/v1/models`);
    assert.equal(body, undefined);
    return { models: [
      { type: 'llm', key: 'user/gemma', loaded_instances: [], capabilities: { vision: true, trained_for_tool_use: false } },
      { type: 'llm', key: 'mini' },
      { type: 'llm', key: 'elsewhere', is_remote: true }, { type: 'llm', key: 'backup', location: 'remote' },
      { type: 'embedding', key: 'vec' }, { type: 'decision', key: 'class' }, { key: 'unknown' },
    ] };
  });
  assert.deepEqual(result, [
    { id: 'user/gemma', capabilities: { tools: false, vision: true } },
    { id: 'mini', capabilities: {} },
  ]);
});

test('通用本地目录剔除显式非聊天、云端、无效及重复模型', async () => {
  const result = await listLocalModels(provider('local'), async (url, body) => {
    assert.equal(url, `${root}/v1/models`);
    assert.equal(body, undefined);
    return { data: [
      { id: 'a', capabilities: { tools: false, vision: true, json: false } }, { id: 'a' }, { id: 'b' },
      { id: 'v', type: 'embedding' }, { id: 'qwen3-embedding-8b' }, { id: 'org/reranker' }, { id: 'whisper-large' },
      { id: 'v2', model_type: 'image' }, { id: 'v3', mode: 'text_to_speech' }, { id: 'v4', source: { type: 'remote' } },
      { id: 'nomic-embed-text' }, { id: 'z', capabilities: ['embedding'] }, { id: 'p', capabilities: { chat: false } },
      { id: 'x:cloud' }, { id: 'alias', remote_model: 'q' }, { id: 'proxy', source: 'cloud' },
      { id: 'ambiguous' }, { id: 'ambiguous', is_cloud: true }, { id: 'ambiguous' },
      null, { id: ' ' }, { id: 'x\ny' }, { id: 'z'.repeat(513) }, { id: 12 },
    ] };
  });
  assert.deepEqual(result, [
    { id: 'a', capabilities: { tools: false, vision: true, json: false } },
    { id: 'b', capabilities: {} },
  ]);
});

test('无效目录和详情全失败抛错，空目录正常返回', async () => {
  for (const kind of ['ollama', 'lmstudio', 'local']) {
    await assert.rejects(listLocalModels(provider(kind), async () => ({})), /列表/);
    assert.deepEqual(await listLocalModels(provider(kind), async () => ({ models: [], data: [] })), []);
  }
  await assert.rejects(listLocalModels(provider('ollama'), async (url, body) => {
    if (!body) return { models: [{ name: 'a' }] };
    throw new Error('unavailable');
  }), /详情/);
});

test('Ollama 目录复用一轮本地详情查询，保留向量模型并排除云端别名', async () => {
  let calls = 0;
  const local = { ...provider('ollama'), local: true, models: [], free: true };
  const { ids, models, modelTypes } = await discoverModels(local, async (_, body) => {
    calls++;
    if (!body) return { models: ['pic', 'vec', 'cloud-alias', 'alias', 'opaque'].map((name) => ({ name })) };
    if (body.model === 'pic') return { capabilities: ['completion', 'vision'] };
    if (body.model === 'vec') return { capabilities: ['embedding'] };
    if (body.model === 'alias') return { capabilities: ['completion'], remote_model: 'elsewhere' };
    return {};
  });
  assert.equal(calls, 5);
  assert.deepEqual(ids, ['pic']);
  assert.deepEqual(models.map((m) => m.id), ['pic']);
  assert.deepEqual(modelTypes, [
    { id: 'pic', inputs: ['text', 'image'], outputs: ['text'] },
    { id: 'vec', inputs: ['text'], outputs: ['embedding'] },
    { id: 'opaque', inputs: ['unknown'], outputs: ['unknown'] },
  ]);
});

test('LM Studio 和通用本地目录保留非聊天模型类型，显式输出和远端标记仍能阻止路由', async () => {
  for (const kind of ['lmstudio', 'local']) {
    const local = { ...provider(kind), local: true, models: [], free: true };
    const data = [
      { id: 'pic', type: 'llm', capabilities: { vision: true } },
      { id: 'clip', type: 'llm', modalities: { input: ['image'], output: ['video'] } },
      { id: 'vec', type: 'embedding' }, { id: 'alias', type: 'llm', is_remote: true },
      { id: 'voice', task: 'text-to-speech' }, { id: 'rank', type: 'reranker' },
    ];
    const { models, modelTypes } = await discoverModels(local, async () => ({
      data, models: data.map(({ id, ...m }) => ({ key: id, ...m })),
    }));
    assert.deepEqual(models.map((m) => m.id), ['pic']);
    assert.deepEqual(modelTypes, [
      { id: 'pic', inputs: ['text', 'image'], outputs: ['text'] },
      { id: 'clip', inputs: ['image'], outputs: ['video'] },
      { id: 'vec', inputs: ['text'], outputs: ['embedding'] },
      { id: 'voice', inputs: ['text'], outputs: ['audio'] },
      { id: 'rank', inputs: ['text'], outputs: ['rerank'] },
    ]);
  }
});
