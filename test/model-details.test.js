import assert from 'node:assert/strict';
import test from 'node:test';
import { modelDetail } from '../src/model-details.js';
import { createGateway } from '../src/gateway.js';

test('模型信息只提取展示字段，区分开发者和渠道，不会静默导出敏感字段', () => {
  const row = {
    developer: 'Team', owned_by: 'Publisher', context_length: 128000,
    top_provider: { max_completion_tokens: 64000, token: 'sensitive' },
    supported_parameters: ['tools', 'reasoning', 'structured_outputs'],
    license: 'MIT', name: 'Model', api_key: 'sensitive', local_path: '/sensitive/location',
  };
  assert.deepEqual(modelDetail(row, 'model'), {
    id: 'model', name: 'Model', developer: 'Team', publisher: 'Publisher', context: 128000, maxOutput: 64000,
    tools: true, json: true, reasoning: true, license: 'MIT',
  });
  assert.deepEqual(modelDetail({ name: 'm', description: {}, context_length: -1, capabilities: { tools: false } }, 'm'),
    { id: 'm', tools: false });
  assert.equal(modelDetail({ description: 'a'.repeat(9000) }, 'm').description.length, 480);
});

test('模型信息随同步替换，展示端不能修改网关目录', async t => {
  let data = [{ id: 'a', name: 'Alpha', developer: 'Team' }];
  const g = await createGateway({ providers: [{ id: 'mock', baseURL: 'http://localhost/v1', free: true }] },
    { fetch: async () => Response.json({ data }) });
  t.after(() => g.close());
  const view = () => g.sources()[0].modelDetails;
  view()[0].developer = 'Mutated';
  assert.equal(view()[0].developer, 'Team');
  data = [{ id: 'b' }];
  await g.refreshModels();
  assert.deepEqual(view(), [{ id: 'b' }]);
});
