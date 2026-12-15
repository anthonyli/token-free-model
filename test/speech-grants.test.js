import assert from 'node:assert/strict';
import test from 'node:test';
import { speechGrantRequest, speechSources } from '../src/speech-grants.js';
import { defaultConfig } from '../src/presets.js';
import { createPricedGateway as createGateway } from './helpers.js';
import { createGatewayServer } from '../src/http.js';

const identity = id => ({
  ...speechSources[id], id, kind: 'curated', apiKey: 'test-' + id, catalogOnly: false, free: true,
});
const rime = identity('rime');
const eleven = identity('elevenlabs');
const voice = 'testVoiceIdentifier1';
const input = 'Hello';

test('Rime 两款模型按官方固定域名发送，语速转换为时长比例', () => {
  assert.deepEqual(speechGrantRequest(rime, { model: 'coda', input }), {
    url: 'https://coda.api.rime.ai/',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg', Authorization: 'Bearer test-rime' },
    body: { text: input, speaker: 'astra', lang: 'en' },
  });
  assert.deepEqual(speechGrantRequest(rime, {
    model: 'mistv3', input, language: 'fr', voice: 'alois', response_format: 'wav', speed: 2,
  }), {
    url: 'https://mist.api.rime.ai/',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/wav', Authorization: 'Bearer test-rime' },
    body: { text: input, speaker: 'alois', lang: 'fr', timeScaleFactor: 0.5 },
  });
});

test('ElevenLabs v4 走单段对话，其他合成模型指定音色，音质限定在免费档', () => {
  assert.deepEqual(speechGrantRequest(eleven, { model: 'eleven_v4', input, voice }), {
    url: 'https://api.elevenlabs.io/v1/text-to-dialogue?output_format=mp3_44100_128',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/mpeg', 'xi-api-key': 'test-elevenlabs' },
    body: { model_id: 'eleven_v4', inputs: [{ text: input, voice_id: voice }] },
  });
  for (const model of ['eleven_v3', 'eleven_flash_v2', 'eleven_flash_v2_5', 'eleven_multilingual_v2']) {
    assert.deepEqual(speechGrantRequest(eleven, {
      model, input, voice, response_format: 'wav', speed: 0.9, output_format: 'mp3_44100_192', model_id: 'unknown',
    }), {
      url: 'https://api.elevenlabs.io/v1/text-to-speech/' + voice + '?output_format=wav_24000',
      headers: { 'Content-Type': 'application/json', Accept: 'audio/wav', 'xi-api-key': 'test-elevenlabs' },
      body: { model_id: model, text: input, voice_settings: { speed: 0.9 } },
    });
  }
});

test('未启用、授权地址不符、跨模型、付费质量、非语音及无效输入都无法生成请求', () => {
  assert.equal(speechGrantRequest({ id: 'other', kind: 'curated' }, {}), undefined);
  for (const [provider, changes] of [
    [{ ...rime, catalogOnly: true }, {}], [{ ...rime, apiKey: undefined }, {}], [{ ...rime, free: false }, {}],
    [{ ...eleven, baseURL: 'https://other.invalid' }, {}], [rime, { model: 'mistv2' }], [rime, { model: 'prism' }],
    [rime, { input: 'a'.repeat(1001) }], [rime, { language: 'zh' }], [rime, { model: 'mistv3', language: 'ja' }],
    [eleven, { voice: '../test' }], [eleven, { voice: 'id?output_format=wav_44100' }], [eleven, { voice: undefined }],
    [eleven, { response_format: 'mp3_44100_192' }], [eleven, { model: 'eleven_v4_turbo' }], [eleven, { model: 'scribe_v2' }],
  ]) {
    const model = provider.id === 'rime' ? 'coda' : 'eleven_flash_v2_5';
    assert.throws(() => speechGrantRequest(provider, { input, model, voice, ...changes }), { code: 'invalid_request' });
  }
});

test('免费档语音需要明确启用并指定模型，HTTP 二进制输出与账号授权互相隔离', async t => {
  const env = { RIME_API_KEY: 'test-rime', ELEVENLABS_API_KEY: 'test-elevenlabs' };
  const config = catalog => defaultConfig(env, { catalog, probeLocal: false });
  assert.deepEqual(config(false).providers, []);
  for (const id of ['rime', 'elevenlabs']) {
    const preview = config(true).providers.find(p => p.id === id);
    assert.equal(preview.catalogOnly, true);
    assert.equal(preview.apiKeyEnv, undefined);
    assert.equal(preview.discover, false);
    assert.ok(preview.models.every(m => m.directOnly && m.outputs.join() === 'audio'));
  }
  env.RIME_TRIAL = env.ELEVENLABS_TRIAL = '1';
  const calls = [];
  const gateway = await createGateway({ ...config(false), groups: { voices: ['elevenlabs/eleven_v4', 'rime/coda'] } }, {
    env, fetch: async (url, init) => {
      const headers = new Headers(init.headers);
      calls.push([url, headers.get('authorization'), headers.get('xi-api-key'), init.redirect]);
      return new Response(Buffer.from([1, 2, 3]), { headers: { 'Content-Type': headers.get('accept') } });
    },
  });
  t.after(() => gateway.close());
  assert.equal(gateway.sources().flatMap(p => p.mediaModels).length, 7);
  for (const model of ['auto', 'group/voices']) {
    await assert.rejects(gateway.call('audio', { input, model, voice }), { code: 'no_available_model' });
  }
  assert.deepEqual(calls, []);
  const server = createGatewayServer(gateway, { localNoKey: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.shutdown({ timeoutMs: 100 }));
  for (const [model, options, mime] of [
    ['rime/mistv3', {}, 'audio/mpeg'],
    ['elevenlabs/eleven_multilingual_v2', { voice, response_format: 'wav' }, 'audio/wav'],
  ]) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/v1/audio/speech', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, input, ...options }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), mime);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from([1, 2, 3]));
  }
  assert.deepEqual(calls, [
    ['https://mist.api.rime.ai/', 'Bearer test-rime', null, 'error'],
    ['https://api.elevenlabs.io/v1/text-to-speech/' + voice + '?output_format=wav_24000', null, 'test-elevenlabs', 'error'],
  ]);
});
