import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultConfig } from '../src/index.js';
import { createPricedGateway as createGateway } from './helpers.js';
import { mossSource, mossRequest, mossResponse } from '../src/moss.js';
import { normalizeRequest, convertResponse } from '../src/protocols.js';

const model = 'moss-vl-1.0';
const url = 'https://images.example.com/photo.jpg?expires=123&signature=A%2FB';
const text = { type: 'text', text: '图中有什么？' };
const image = { type: 'image_url', image_url: { url } };
const request = (content = [text, image]) => ({ model, messages: [{ role: 'user', content }] });
const response = {
  id: 'resp_123', model, created_at: 1000, status: 'completed', error: null,
  output: [{
    role: 'assistant', type: 'message',
    content: [{ type: 'output_text', text: '一座' }, { type: 'output_text', text: '桥。' }],
  }],
  usage: {
    input_tokens: 120, output_tokens: 4, total_tokens: 124,
    input_tokens_details: { cached_tokens: 30 }, output_tokens_details: { reasoning_tokens: 0 },
  },
};

test('MOSS 只预设限免的非实时视觉理解型号，不能参与自动切换', () => {
  assert.equal(mossSource.baseURL, 'https://api.mosi.cn/v1');
  assert.equal(mossSource.discover, false);
  assert.deepEqual(mossSource.models.map(item => item.id), [model]);
  assert.equal(mossSource.models[0].directOnly, true);
  assert.deepEqual(mossSource.models[0].inputs, ['text', 'image']);
  assert.deepEqual(mossSource.models[0].outputs, ['text']);
});

test('MOSS 请求按原顺序转换为一条图文输入，保留签名 URL 与输出上限', () => {
  const body = normalizeRequest('chat', { ...request(), max_completion_tokens: 8192, stream: false });
  const copy = structuredClone(body);
  assert.deepEqual(mossRequest(body), {
    model, max_output_tokens: 8192,
    input: [{ role: 'user', content: [{ type: 'input_text', text: text.text }, { type: 'input_image', image_url: url }] }],
  });
  assert.deepEqual(body, copy);
  const many = mossRequest({ ...request([image, image, image, text, image, image]), max_tokens: 1 });
  assert.equal(many.max_output_tokens, 1);
  assert.equal(many.input[0].content.length, 6);
  assert.equal(many.input[0].content[3].text, text.text);
  const original = { model, input: many.input };
  assert.deepEqual(mossRequest(normalizeRequest('responses', original)), original);
});

test('MOSS 拒绝额外模型、实时、工具、多轮、无效图片和超限请求', () => {
  const body = request();
  for (const override of [
    { model: 'moss-vl-realtime-1.0' }, { model: 'moss-live-1.1' }, { model: 'auto' },
    { stream: true }, { tools: [] }, { temperature: 0.5 }, { n: 2 }, { max_tokens: 0 },
    { max_completion_tokens: 8193 }, { max_tokens: 1, max_completion_tokens: 1 },
    { messages: [] }, { messages: [...body.messages, ...body.messages] },
    { messages: [{ ...body.messages[0], role: 'system' }] },
    request('仅有文本'), request([image]), request([{ ...text, text: ' ' }, image]),
    request([text, ...Array(6).fill(image)]), request([text, image, { type: 'input_video' }]),
    request([text, { ...image, image_url: { url, detail: 'high' } }]),
    ...['data:image/png;base64,YQ==', 'file:///test.jpg', 'https://name:x@example.com/p.jpg', null]
      .map(url => request([text, { ...image, image_url: { url } }])),
  ]) {
    assert.throws(() => mossRequest({ ...body, ...override }), { status: 400, code: 'invalid_request' });
  }
});

test('MOSS 响应转换为 Chat Completion，保留截断原因及用量细节', () => {
  const completion = mossResponse(response);
  assert.deepEqual(completion, {
    id: 'resp_123', model, object: 'chat.completion', created: 1000,
    choices: [{ index: 0, message: { role: 'assistant', content: '一座桥。' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 120, completion_tokens: 4, total_tokens: 124,
      prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 0 },
    },
  });
  const limited = mossResponse({
    ...response, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: undefined,
  });
  assert.equal(limited.choices[0].finish_reason, 'length');
  assert.equal(limited.usage, undefined);
  assert.equal(convertResponse('messages', limited).stop_reason, 'max_tokens');
});

test('MOSS 非正常状态、空回答与非文本结果不能伪装成成功响应', () => {
  for (const item of [
    null, { ...response, status: 'failed' }, { ...response, status: 'incomplete' },
    { ...response, error: { message: 'upstream failure' } }, { ...response, output: [] },
    { ...response, output: [{ ...response.output[0], content: [{ type: 'output_text', text: '' }] }] },
    { ...response, output: [{ ...response.output[0], content: [{ type: 'tool_call' }] }] },
  ]) assert.throws(() => mossResponse(item), { status: 502, code: 'invalid_upstream_response' });
});

test('MOSS 网关需显式启用并指定型号，只向官方 Responses 接口发送有效图文请求', async t => {
  const env = { MOSS_API_KEY: 'moss-test-only', MOSS_TRIAL: '1', MOSS_DAILY: '1' };
  const options = { probeLocal: false };
  assert.deepEqual(defaultConfig({ MOSS_API_KEY: env.MOSS_API_KEY }, options).providers, []);
  assert.deepEqual(defaultConfig({ MOSS_TRIAL: '1' }, options).providers, []);
  const publicID = 'moss/' + model;
  const config = defaultConfig(env, options);
  config.groups = { images: [publicID] };
  const calls = [];
  const gateway = await createGateway(config, { env, fetch: async (endpoint, init) => {
    calls.push([endpoint, init.method, init.headers.Authorization, JSON.parse(init.body)]);
    return Response.json(response);
  } });
  t.after(() => gateway.close());
  assert.deepEqual(gateway.sources()[0].directOnly, [model]);
  const input = { ...request(), model: publicID, max_tokens: 1024 };
  for (const route of ['auto', 'group/images']) {
    await assert.rejects(gateway.chatCompletions({ ...input, model: route }), { code: 'no_available_model' });
  }
  await assert.rejects(gateway.chatCompletions({ ...input, stream: true }), { code: 'invalid_request' });
  await assert.rejects(gateway.chatCompletions({ ...request('只有文字'), model: publicID }), { code: 'invalid_request' });
  await assert.rejects(gateway.chatCompletions({ ...input, model: 'moss/moss-live-1.1' }), { code: 'model_not_found' });
  assert.deepEqual(calls, []);
  const result = await gateway.chatCompletions(input);
  assert.equal(result.model, publicID);
  assert.equal(result.choices[0].message.content, '一座桥。');
  assert.equal(result.usage.total_tokens, 124);
  await assert.rejects(gateway.chatCompletions(input), { code: 'quota_exhausted' });
  assert.deepEqual(calls, [[
    'https://api.mosi.cn/v1/responses', 'POST', 'Bearer moss-test-only', mossRequest({ ...input, model }),
  ]]);
});
