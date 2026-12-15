import assert from 'node:assert/strict';
import test from 'node:test';
import { bilibiliRequest, bilibiliSource } from '../src/bilibili.js';
import { normalizeConfig } from '../src/config.js';
import { defaultConfig } from '../src/index.js';
import { createPricedGateway as createGateway } from './helpers.js';

const model = 'Index-Translate-35B-A3B';
const publicID = 'bilibili/' + model;
const messages = [{ role: 'user', content: '请将下文翻译成英文。\n你好' }];
const options = { probeLocal: false };
const env = { BILIBILI_FREE: '1' };

test('哔哩哔哩翻译必须主动启用，不能换地址、填密钥、改收费型号或加入自动调度', () => {
  assert.equal(bilibiliSource.anonymous, true);
  assert.deepEqual(defaultConfig({ BILIBILI_API_KEY: 'ignored', BILIBILI_TRIAL: '1' }, options).providers, []);
  const [source] = defaultConfig(env, options).providers;
  assert.equal(source.id, 'bilibili');
  assert.equal(source.apiKeyEnv, undefined);
  assert.deepEqual(source.models.map(item => item.id), [model]);
  assert.equal(source.models[0].directOnly, true);
  for (const change of [
    { apiKey: 'do-not-forward' }, { baseURL: 'https://example.com/v1' },
    { models: [{ ...source.models[0], directOnly: false }] },
    { models: [{ ...source.models[0], id: 'unlisted' }] },
  ]) assert.throws(() => normalizeConfig({ providers: [{ ...source, ...change }] }, {}), { code: 'invalid_config' });
});

test('翻译请求保留文本和图片，去掉用户信息和其他模型的推理过程', () => {
  const content = [
    { type: 'text', text: '把图中文字翻译成中文' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
  ];
  const input = {
    model, stream: true, temperature: 0.2, max_completion_tokens: 128, user: 'private',
    metadata: { user_id: 'private' }, messages: [
      { role: 'assistant', content: 'OK', reasoning_content: 'private' },
      { role: 'user', content, name: 'private' },
    ],
  };
  assert.deepEqual(bilibiliRequest(input), {
    model, stream: true, temperature: 0.2, max_tokens: 128, chat_template_kwargs: { enable_thinking: false },
    messages: [{ role: 'assistant', content: 'OK' }, { role: 'user', content }],
  });
  assert.equal(input.messages[1].name, 'private');
  for (const override of [
    { model: 'unlisted' }, { messages: [] }, { tools: [{}] }, { n: 2 },
    { chat_template_kwargs: { enable_thinking: true } }, { max_tokens: 1 },
  ]) assert.throws(() => bilibiliRequest({ ...input, ...override }), { code: 'invalid_request' });
});

test('网关仅在明确指定翻译型号时调用官方免密接口，支持翻译及图文流式输出', async t => {
  const config = defaultConfig({ ...env, BILIBILI_API_KEY: 'ignored' }, options);
  config.groups = { translation: [publicID] };
  const calls = [];
  const gateway = await createGateway(config, { env, fetch: async (url, init) => {
    const headers = new Headers(init.headers);
    const body = JSON.parse(init.body);
    calls.push({ url, headers, body });
    if (body.stream) {
      const chunk = { id: 'test', model, choices: [{ index: 0, delta: { content: '你好' }, finish_reason: 'stop' }] };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] });
  } });
  t.after(() => gateway.close());
  for (const route of ['auto', 'group/translation']) {
    await assert.rejects(gateway.chatCompletions({ model: route, messages }), { code: 'no_available_model' });
  }
  assert.deepEqual(calls, []);
  const reply = await gateway.chatCompletions({ model: publicID, messages });
  assert.equal(reply.choices[0].message.content, 'Hello');
  assert.equal(reply.model, publicID);
  const content = [{ type: 'text', text: '翻译成中文' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } }];
  const stream = await gateway.chatCompletions({ model: publicID, messages: [{ role: 'user', content }], stream: true });
  let translation = '';
  for await (const chunk of stream) translation += chunk.choices[0].delta.content;
  assert.equal(translation, '你好');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body.messages[0].content, content);
  for (const { url, headers, body } of calls) {
    assert.equal(url, 'https://index-translate.bilibili.com/v1/chat/completions');
    assert.equal(headers.has('authorization') || headers.has('api-key'), false);
    assert.equal(headers.get('user-agent'), 'Index-Translate-Client/1.0');
    assert.equal(body.model, model);
    assert.equal(body.temperature, 0);
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
  }
});
