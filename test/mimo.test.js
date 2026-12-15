import assert from 'node:assert/strict';
import test from 'node:test';
import { createGateway } from '../src/gateway.js';
import { createGatewayServer } from '../src/http.js';
import { normalizeConfig } from '../src/config.js';
import { mimoModels } from '../src/mimo.js';
import { defaultConfig } from '../src/presets.js';

const baseURL = 'https://api.xiaomimimo.com/v1';
const [preset, design, clone] = ['mimo-v2.5-tts', 'mimo-v2.5-tts-voicedesign', 'mimo-v2.5-tts-voiceclone'];
const provider = {
  id: 'mimo', kind: 'curated', free: true, baseURL, models: mimoModels, apiKey: 'test-only', discover: true,
};
const sample = 'data:audio/wav;base64,UklGRg==';
const input = '早上好';
const message = { role: 'assistant', content: input };
const instructions = '语气轻快，节奏舒缓';
const style = { role: 'user', content: instructions };

test('MiMo 预设允许离线预览，只有 Key 和试用确认同时存在才启用', () => {
  const source = env => defaultConfig(env, { catalog: true, probeLocal: false }).providers.find(p => p.id === 'mimo');
  for (const env of [{}, { MIMO_API_KEY: 'test' }, { MIMO_TRIAL: '1' }]) {
    const preview = source(env);
    assert.equal(preview.catalogOnly, true);
    assert.equal(preview.discover, false);
    assert.equal(preview.apiKeyEnv, undefined);
    assert.deepEqual(preview.models, mimoModels);
  }
  const active = source({ MIMO_API_KEY: 'test', MIMO_TRIAL: '1' });
  assert.equal(active.catalogOnly, false);
  assert.equal(active.discover, true);
  assert.equal(active.apiKeyEnv, 'MIMO_API_KEY');
  assert.equal(active.baseURL, baseURL);
});

const fixture = async t => {
  const calls = [];
  const data = [preset, design, clone, 'mimo-v2.5-asr', 'mimo-v2.6-pro', 'mimo-v2.6-tts'].map(id => ({ id, free: true }));
  const audio = { data: 'AQID' };
  const gateway = await createGateway({ providers: [provider], groups: { voice: ['mimo/' + preset] } }, {
    env: {}, fetch: async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, body: init.body && JSON.parse(init.body) });
      if (url.endsWith('/models')) return Response.json({ data });
      return Response.json({ choices: [{ message: { role: 'assistant', audio } }] });
    },
  });
  t.after(() => gateway.close());
  return { gateway, calls, audio, data };
};

test('MiMo 只允许三个语音合成型号按名调用，自动路由、分组和文本均不可用', async t => {
  const { gateway, calls, data } = await fixture(t);
  const models = () => gateway.models(undefined, 'audio').data.filter(m => m.owned_by === 'mimo');
  assert.deepEqual(models().map(m => m.id), [preset, design, clone].map(id => 'mimo/' + id));
  assert.deepEqual(models().find(m => m.id.endsWith(clone)).input_modalities, ['text', 'audio']);
  assert.deepEqual(gateway.sources()[0].directOnly, [preset, design, clone]);
  assert.deepEqual(gateway.sources()[0].enabledModels, []);
  for (const model of ['auto', 'group/voice']) {
    await assert.rejects(gateway.call('audio', { model, input }), { code: 'no_available_model' });
  }
  for (const model of ['mimo-v2.5-asr', 'mimo-v2.6-pro', 'mimo-v2.6-tts']) {
    await assert.rejects(gateway.call('audio', { model: 'mimo/' + model, input }), { code: 'model_not_found' });
  }
  await assert.rejects(gateway.chatCompletions({ model: 'mimo/' + preset, messages: [style] }), { code: 'model_not_found' });
  assert.deepEqual(calls, [{ url: baseURL + '/models', auth: 'Bearer test-only', body: undefined }]);
  data.push({ id: clone, cost: { input: 1 } });
  await gateway.refreshModels();
  assert.deepEqual(models().map(m => m.id), [preset, design].map(id => 'mimo/' + id));
  delete data[0].free;
  await gateway.refreshModels();
  assert.deepEqual(models().map(m => m.id), ['mimo/' + design]);
});

test('MiMo 预设拒绝禁用目录核验、改变授权站点、添加收费模型或混入自动路由', () => {
  for (const change of [
    { baseURL: 'https://other.invalid/v1' }, { discover: false }, { apiKey: undefined },
    { models: [{ id: 'mimo-v2.5-asr', outputs: ['audio'], directOnly: true }] },
    { models: [{ id: preset, outputs: ['text'], directOnly: true }] },
    { models: [{ id: preset, outputs: ['audio'] }] },
  ]) {
    assert.throws(() => normalizeConfig({ providers: [{ ...provider, ...change }] }, {}), { code: 'invalid_config' });
  }
});

test('HTTP /v1/audio/speech 转成 MiMo 对话请求，预置、设计、复刻均返回对应音频字节', async t => {
  const { gateway, calls } = await fixture(t);
  const server = createGatewayServer(gateway, { localNoKey: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.shutdown({ timeoutMs: 100 }));
  const url = 'http://127.0.0.1:' + server.address().port + '/v1/audio/speech';
  for (const [model, options, mime, audio, messages] of [
    [preset, {}, 'audio/mpeg', { format: 'mp3', voice: 'mimo_default' }, [message]],
    [preset, { instructions, voice: '茉莉', response_format: 'wav' }, 'audio/wav', { format: 'wav', voice: '茉莉' }, [style, message]],
    [design, { instructions, response_format: 'pcm' }, 'audio/pcm', { format: 'pcm16' }, [style, message]],
    [clone, { voice: sample, instructions }, 'audio/mpeg', { format: 'mp3', voice: sample }, [style, message]],
  ]) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mimo/' + model, input, ...options }) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([1, 2, 3]));
    assert.deepEqual(calls.at(-1), { url: baseURL + '/chat/completions', auth: 'Bearer test-only',
      body: { model, messages, audio } });
  }
});

test('MiMo 不转发无效的音色、格式或样本，不接受无效 Base64 输出', async t => {
  const { gateway, calls, audio } = await fixture(t);
  for (const [model, options] of [
    [preset, { voice: sample }], [preset, { response_format: 'flac' }], [design, {}],
    [design, { instructions, voice: 'Mia' }], [clone, {}], [clone, { voice: 'https://example.invalid/test.wav' }],
    [clone, { voice: 'data:audio/mp3;base64,####' }], [clone, { voice: 'data:audio/ogg;base64,YWJj' }],
  ]) {
    await assert.rejects(gateway.call('audio', { model: 'mimo/' + model, input, ...options }), { code: 'invalid_request' });
  }
  assert.equal(calls.length, 1);
  audio.data = '!!!';
  await assert.rejects(gateway.call('audio', { model: 'mimo/' + preset, input }), { code: 'invalid_upstream_response' });
});
