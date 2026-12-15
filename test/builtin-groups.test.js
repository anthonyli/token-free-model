import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinGroups, matchesBuiltinGroup } from '../src/builtin-groups.js';
import { modelDetail } from '../src/model-details.js';
import { createGateway } from '../src/gateway.js';

const chat = {
  id: 'ordinary', chat: true, media: false,
  types: { inputs: ['text'], outputs: ['text'] }, capabilities: {},
};
const matches = (id, changes) => matchesBuiltinGroup('group/' + id, { ...chat, ...changes });

test('目录同步自动更新内置成员，保留已保存的副本和 auto 的配置顺序', async t => {
  let rows = [{ id: 'first', supported_parameters: ['reasoning'] }, { id: 'second', capabilities: { code: true } }];
  const gateway = await createGateway({
    providers: [{ id: 'local', kind: 'local', baseURL: 'http://127.0.0.1:9999/v1' },
      { id: 'cloud', baseURL: 'https://example.invalid/v1', free: true, models: ['m'] }],
    auto: ['cloud/m', 'local/second'], groups: { saved: ['local/second'] },
  }, { fetch: async url => Response.json({ data: new URL(url).hostname === 'example.invalid'
    ? [{ id: 'm', free: true }] : rows }) });
  t.after(() => gateway.close());
  const members = id => gateway.builtinGroups().find(route => route.id === id).members;
  assert.deepEqual(members('auto'), ['cloud/m','local/second']);
  assert.deepEqual(members('auto-local'), ['local/second']);
  assert.deepEqual(members('group/code'), ['local/second']);
  assert.deepEqual(members('group/reasoning'), ['local/first']);
  const snapshot = members('group/code');
  snapshot.length = 0;
  assert.deepEqual(members('group/code'), ['local/second']);
  rows = [{ id: 'first', capabilities: { reasoning: false } }, { id: 'next-coder' }];
  await gateway.refreshModels();
  assert.deepEqual(members('auto'), ['cloud/m']);
  assert.deepEqual(members('auto-local'), []);
  assert.deepEqual(members('group/code'), ['local/next-coder']);
  assert.deepEqual(members('group/reasoning'), []);
  assert.deepEqual(gateway.config.groups, { saved: ['local/second'] });
  assert.throws(() => gateway.candidates({model:'auto-local',messages:[]}), { code: 'no_available_model' });
});

test('内置分组只有图片生成使用图片接口，通用对话模型不自动归入专用组', () => {
  assert.deepEqual(Object.fromEntries(builtinGroups.map(group => [group.id, group.type])), {
    'group/chat': 'text', 'group/code': 'text', 'group/reasoning': 'text',
    'group/image': 'image', 'group/vision': 'text',
  });
  const ordinary = { ...chat, capabilities: { tools: true, json: true } };
  assert.deepEqual(builtinGroups.filter(g => matchesBuiltinGroup(g.id, ordinary)).map(g => g.id), ['group/chat']);
  assert.equal(matches('unknown'), false);
});

test('视觉理解需要对话和图片输入，生成图片需要实际图片输出', () => {
  const reader = { types: { inputs: ['text', 'image'], outputs: ['text'] } };
  const writer = { chat: false, media: true, types: { inputs: ['text'], outputs: ['image'] } };
  assert.equal(matches('vision', reader), true);
  assert.equal(matches('vision', { ...reader, capabilities: { vision: false } }), false);
  assert.equal(matches('vision', { capabilities: { vision: true } }), true);
  assert.equal(matches('vision', { id: 'generic-vision' }), false);
  assert.equal(matches('image', reader), false);
  assert.equal(matches('image', writer), true);
  assert.equal(matches('image', { ...writer, media: false }), false);
  assert.equal(matches('image', { ...writer, types: { inputs: ['text'], outputs: ['audio'] } }), false);
  for (const id of ['chat', 'vision', 'reasoning', 'code']) {
    assert.equal(matches(id, { ...writer, capabilities: { vision: true, reasoning: true, code: true } }), false);
  }
});

test('编程分组匹配专用模型，排除厂商名称、说明文字和相似子串', () => {
  for (const id of ['qwen/Qwen3-Coder:free', 'gpt-5-codex', 'deepseek_coder_v2', 'codestral-2501']) {
    assert.equal(matches('code', { id }), true, id);
  }
  for (const id of ['coder/ordinary', 'opencode/chat', 'decoder', 'codec', 'codebuddy-chat']) {
    assert.equal(matches('code', { id, details: { description: 'a code model' } }), false, id);
  }
  assert.equal(matches('code', { details: { name: 'Qwen Coder' } }), true);
  assert.equal(matches('code', { details: { code: true } }), true);
  assert.equal(matches('code', { capabilities: { code: true } }), true);
  assert.equal(matches('code', { id: 'coder', details: { code: true }, capabilities: { code: false } }), false);
});

test('推理分组采用目录声明和独立标记，明确禁用时不按名称猜测', () => {
  const details = modelDetail({ supported_parameters: ['reasoning'] }, chat.id);
  assert.equal(matches('reasoning', { details }), true);
  assert.equal(matches('reasoning', { details, capabilities: { reasoning: false } }), false);
  assert.equal(matches('reasoning', { id: 'reasoner', details: { reasoning: false } }), false);
  for (const id of ['deepseek/DeepSeek-R1-Distill', 'model-thinking', 'vendor/o3-mini', 'nvidia/nano-reasoning']) {
    assert.equal(matches('reasoning', { id }), true, id);
  }
  for (const id of ['non-thinking', 'model-no-reasoning', 'model_non_thinking_v1', 'deepseek-r12', 'reasoning/chat', 'overthinking']) {
    assert.equal(matches('reasoning', { id }), false, id);
  }
});
