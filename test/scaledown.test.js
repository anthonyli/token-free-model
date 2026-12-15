import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../src/index.js';
import { createPricedGateway as createGateway } from './helpers.js';
import { normalizeConfig } from '../src/config.js';
import { scaledownRequest, scaledownResponse } from '../src/scaledown.js';
import { offers } from '../src/offers.js';

const env = { SCALEDOWN_API_KEY: 'test-only', SCALEDOWN_TRIAL: '1' };
const config = values => defaultConfig(values, { probeLocal: false });
const tasks = ['summarize', 'extract', 'classify', 'compress'];
const messages = [{ role: 'user', content: '订单送错了。' }];
const system = { role: 'system', content: '这是需要压缩的背景信息。' };
const questions = { complaint: { type: 'noul', instructions: '是否在投诉？' } };
const format = {
  type: 'json_schema',
  json_schema: { name: 'topic', schema: { type: 'object', properties: { topic: { type: 'string' } } } },
};
const deadline = Date.parse('2027-01-01T00:00:00+08:00');

test('ScaleDown 只按定价页明示的四项赠额接入，不能修改域名、添加工具模型或取消时限', () => {
  assert.equal(offers.find(o => o.id === 'scaledown').credit, true);
  assert.deepEqual(config({ SCALEDOWN_API_KEY: 'trial' }).providers, []);
  assert.deepEqual(config({ SCALEDOWN_TRIAL: '1' }).providers, []);
  const [p] = config({ ...env, SCALEDOWN_EXPIRES_AT: '2028-01-01T00:00:00Z' }).providers;
  assert.ok(Date.parse(p.quota.expiresAt) <= deadline);
  assert.deepEqual(p.models.map(m => m.id), tasks);
  assert.ok(p.models.every(m => m.directOnly && Date.parse(m.expiresAt) === deadline));
  for (const edit of [
    { baseURL: 'https://example.org/v1' },
    { models: [{ ...p.models[0], expiresAt: undefined }] },
    { models: [{ ...p.models[0], directOnly: false }] },
    { models: [{ ...p.models[0], id: 'toolcall' }] },
  ]) assert.throws(() => normalizeConfig({ providers: [{ ...p, ...edit }] }, env), { code: 'invalid_config' });
});

test('ScaleDown 支持四项非流式指定调用，校验专用参数与返回值，跨限免日期立即停用', async t => {
  let now = Date.parse('2026-12-15T10:00:00+08:00');
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const answers = { complaint: { type: 'noul', noul: 0.85 } };
  const gateway = await createGateway(config(env), { env, fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    calls.push({ url, body, headers });
    if (body.model === 'classify') {
      return Response.json({ answers, usage: { input_tokens: 8, output_tokens: 1 } });
    }
    if (body.scaledown) {
      return Response.json({ successful: true, input_tokens: 12,
        results: { success: true, compressed_prompt: '背景', compressed_prompt_tokens: 2 } });
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: '{"result":"ok"}' }, finish_reason: 'stop' }] });
  } });
  t.after(() => gateway.close());
  const call = (id, extra) => gateway.chatCompletions({ model: 'scaledown/' + id, messages, ...extra });
  assert.deepEqual(gateway.sources()[0].directOnly, tasks);
  await assert.rejects(gateway.chatCompletions({ model: 'auto', messages }), { code: 'no_available_model' });
  await assert.rejects(call('toolcall'), { code: 'model_not_found' });
  for (const [id, extra] of [
    ['summarize', { stream: true }], ['extract'], ['classify', { questions: {} }], ['compress'],
    ['compress', { messages: [system, ...messages], scaledown: { rate: 2 } }],
  ]) await assert.rejects(call(id, extra), { code: 'invalid_request' });
  assert.deepEqual(calls, []);
  await call('summarize', { max_completion_tokens: 125 });
  await call('extract', { response_format: format });
  const classification = await call('classify', { questions });
  assert.deepEqual(JSON.parse(classification.choices[0].message.content), answers);
  assert.equal(classification.usage.total_tokens, 9);
  const compressed = await call('compress', { messages: [system, ...messages] });
  assert.equal(compressed.choices[0].message.content, '背景');
  assert.equal(compressed.usage.completion_tokens, 2);
  assert.deepEqual(calls.map(c => c.url), [
    'https://api.scaledown.ai/v1/chat/completions', 'https://api.scaledown.ai/v1/chat/completions',
    'https://api.scaledown.ai/v1/scaledown', 'https://api.scaledown.ai/compress/raw/',
  ]);
  for (const { headers } of calls) {
    assert.equal(headers.get('x-api-key'), 'test-only');
    assert.equal(headers.has('authorization'), false);
  }
  assert.deepEqual(calls.map(c => c.body), [
    { model: 'summarize', messages, max_tokens: 125 }, { model: 'extract', messages, response_format: format },
    { model: 'classify', state: messages[0].content, questions },
    { context: system.content, prompt: messages[0].content, scaledown: { rate: 'auto' } },
  ]);
  now = deadline;
  assert.deepEqual(gateway.sources()[0].enabledModels, []);
  assert.ok(!gateway.models().data.some(item => item.id.startsWith('scaledown/')));
  await assert.rejects(call('summarize'), /限免活动已结束/);
  assert.equal(calls.length, 4);
});

test('ScaleDown 不转发未核实型号，也不把空结果或失败任务当作成功', () => {
  assert.throws(() => scaledownRequest({ model: 'toolcall', messages }), { code: 'invalid_request' });
  for (const model of ['classify', 'compress']) {
    assert.throws(() => scaledownResponse(model, { answers: {}, successful: false }), { code: 'invalid_upstream_response' });
  }
});
