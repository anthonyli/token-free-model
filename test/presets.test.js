import test from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, defaultConfig } from '../src/index.js';
import { normalizeConfig } from '../src/config.js';

const chat = (model = 'auto') => ({ model, messages: [{ role: 'user', content: 'hello' }] });
const json = (data) => Response.json({ data });
const answer = (text) => Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
const off = { OLLAMA_BASE_URL: 'off', LMSTUDIO_BASE_URL: 'off' };
const nv = 'nvidia/nemotron-3.5-lightning-30b-a3b';

test('未授权的公开目录只展示，Kilo 开关仅控制自己的模型且可撤销', async (t) => {
  const calls = [];
  const gateway = await createGateway(defaultConfig({ ...off, NVIDIA_API_KEY: 'unused' }, { catalog: true }), {
    env: {}, fetch: async (url, opt) => {
      assert.equal(opt.headers.Authorization, undefined);
      if (opt.method === 'POST') { calls.push(url); return answer('ok'); }
      const pricing = { prompt: '0', completion: '0' };
      if (url.includes('nvidia.com')) return json([{ id: nv, free: true }, { id: 'nvidia/embedding' }]);
      if (url.includes('kilo.ai')) return json([{ id: 'kilo-auto/free', pricing, isFree: true }]);
      return json([{ id: 'test:free', pricing }]);
    },
  });
  t.after(() => gateway.close());
  const online = new Set(['openrouter','kilo','nvidia']);
  assert.deepEqual(gateway.sources().filter(p => online.has(p.provider)).map(p => p.catalogModels.length), [1, 1, 1]);
  assert.equal(gateway.sources().find(p => p.provider === 'agnes-cn').catalogModels.length, 5);
  for (const p of gateway.sources()) assert.ok(p.catalogOnly && (p.catalogModels.length > 0 || p.priceStatus?.disabled.length));
  assert.deepEqual(gateway.models().data.map((m) => m.id), ['auto']);
  await assert.rejects(gateway.chatCompletions(chat()), { code: 'no_available_model' });
  await assert.rejects(gateway.chatCompletions(chat('nvidia/' + nv)), { code: 'model_not_found' });
  gateway.setCatalogOnly('kilo', false);
  await gateway.chatCompletions(chat());
  gateway.setCatalogOnly('kilo', true);
  await gateway.refreshModels();
  await assert.rejects(gateway.chatCompletions(chat()), { code: 'no_available_model' });
  assert.deepEqual(calls, ['https://ai-gateway.kilo.ai/api/v1/chat/completions']);
});

test('NVIDIA 显式启用后按官方目录缩减名单，达到额度就切到独立账号', async (t) => {
  const env = { ...off, NVIDIA_API_KEY: 'nv-test', NVIDIA_TRIAL: '1', NVIDIA_DAILY: '1' };
  const config = defaultConfig(env);
  config.providers.push({ id: 'backup', free: true, models: ['m'], baseURL: 'https://example.test/v1' });
  const calls = [];
  const gateway = await createGateway(config, { env, fetch: async (url, options) => {
    calls.push([url, options.headers.Authorization]);
    if (url === 'https://example.test/v1/models') return json([{ id: 'm', free: true }]);
    if (url.endsWith('/models')) return json([{ id: nv, free: true }, { id: 'nvidia/nemotron-3.5-embed-1b' }]);
    return answer(JSON.parse(options.body).model);
  } });
  t.after(() => gateway.close());
  assert.deepEqual(gateway.sources()[0].enabledModels, [nv]);
  assert.equal((await gateway.chatCompletions(chat())).choices[0].message.content, nv);
  assert.equal((await gateway.chatCompletions(chat())).choices[0].message.content, 'm');
  assert.deepEqual(calls, [
    ['https://integrate.api.nvidia.com/v1/models', 'Bearer nv-test'],
    ['https://example.test/v1/models', undefined],
    ['https://integrate.api.nvidia.com/v1/chat/completions', 'Bearer nv-test'],
    ['https://example.test/v1/chat/completions', undefined],
  ]);
});

test('本地优先独立于目录响应顺序，auto-local 不向云端降级', async (t) => {
  const calls = [];
  const gateway = await createGateway({ providers: [
    { id: 'remote', baseURL: 'https://example.test/v1', models: ['chat'], free: true },
    { id: 'local', kind: 'local', baseURL: 'http://127.0.0.1:8000/v1' },
  ] }, { fetch: async (url) => {
    if (url.endsWith('/models')) return json([{ id: url.startsWith('http:') ? 'local-chat' : 'chat', free: true }]);
    calls.push(url);
    return url.startsWith('http:') ? new Response('', { status: 429 }) : answer('remote');
  } });
  t.after(() => gateway.close());
  await assert.rejects(gateway.chatCompletions(chat('auto-local')), { code: 'quota_exhausted' });
  assert.equal(calls.length, 1);
  await gateway.refreshModels();
  assert.equal((await gateway.chatCompletions(chat())).choices[0].message.content, 'remote');
  assert.deepEqual(calls, ['http://127.0.0.1:8000/v1/chat/completions', 'https://example.test/v1/chat/completions']);
});

test('显式预算来源缺少模型或限额不会被默认启用，本地服务限制回环地址', () => {
  assert.deepEqual(defaultConfig({ ...off, GROQ_API_KEY: 'fake', NVIDIA_API_KEY: 'fake' }).providers, []);
  assert.throws(() => defaultConfig({ ...off, GROQ_API_KEY: 'fake', GROQ_MODELS: 'a,b' }), { code: 'invalid_config' });
  const env = { ...off, GEMINI_API_KEY: 'fake', GEMINI_MODELS: 'a, b', GEMINI_MONTHLY: '10' };
  const [account] = normalizeConfig(defaultConfig(env), env).providers;
  assert.deepEqual(account.quota, { timeZone: 'America/Los_Angeles', monthlyRequests: 10 });
  assert.deepEqual(account.models.map((m) => m.id), ['a', 'b']);
  for (const kind of ['ollama', 'lmstudio', 'local']) {
    assert.throws(() => normalizeConfig({ providers: [{ id: kind, kind, baseURL: 'https://external.test/v1' }] }), { code: 'invalid_config' });
  }
});

test('插件默认关闭，显式开启后与其他来源合并，按账号隔离配置', () => {
  const secrets = { ...off, WORKBUDDY_API_KEY: 'test-cn', CLINE_API_KEY: 'test-cline' };
  assert.deepEqual(defaultConfig(secrets).providers, []);
  const env = { ...secrets, KILO_FREE: '1', WORKBUDDY_PLUGIN: '1', WORKBUDDY_AI_PLUGIN: '1', CLINE_PLUGIN: '1' };
  const [kilo, wb, ai, cline] = normalizeConfig(defaultConfig(env), env).providers;
  assert.deepEqual([kilo.id, wb.id, ai.id, cline.id], ['kilo', 'workbuddy', 'workbuddy-ai', 'cline']);
  assert.equal(wb.apiKey, 'test-cn');
  assert.equal(wb.plugin.settings.free_only, true);
  assert.equal(ai.apiKey, undefined);
  assert.equal(ai.plugin.export, 'WorkBuddyAIAuthPlugin');
  assert.equal(cline.apiKey, 'test-cline');
  env.WORKBUDDY_USE_ALLOWANCE = '1';
  assert.throws(() => normalizeConfig(defaultConfig(env), env), /quota/);
  env.WORKBUDDY_MODELS = 'a,b';
  env.WORKBUDDY_DAILY = '3';
  const [, trial] = normalizeConfig(defaultConfig(env), env).providers;
  assert.deepEqual(trial.models.map((m) => m.id), ['a', 'b']);
  assert.equal(trial.plugin.settings.free_only, true);
  assert.equal(trial.quota.dailyRequests, 3);
});

test('豆包需明确开启方舟来源，有预算和模型名单才启用，安心体验上限按额度切换', async (t) => {
  const env = { ...off, ARK_API_KEY: 'test-only', ARK_MODELS: 'one,two' };
  assert.deepEqual(defaultConfig(env).providers, []);
  env.ARK_TRIAL = '1';
  assert.throws(() => defaultConfig(env), { code: 'invalid_config' });
  env.ARK_DAILY = '5';
  const config = defaultConfig(env);
  config.maxAttempts = 1;
  config.providers.push({ id: 'backup', free: true, models: ['b'], baseURL: 'https://backup.invalid/v1' });
  const calls = [];
  const events = [];
  const g = await createGateway(config, { env, onEvent: (event) => events.push(event), fetch: async (url, options) => {
    if (url.endsWith('/models')) return json((url.startsWith('https://ark.') ? ['one', 'two'] : ['b']).map(id => ({ id, free: true })));
    calls.push([url, options.headers.Authorization, JSON.parse(options.body).model]);
    if (url.startsWith('https://ark.')) {
      return Response.json({ error: { code: 'SetLimitExceeded', type: 'TooManyRequests', message: 'test-account' } }, { status: 429 });
    }
    return answer('backup');
  } });
  t.after(() => g.close());
  assert.equal((await g.chatCompletions(chat())).choices[0].message.content, 'backup');
  assert.ok(events.some((e) => e.code === 'upstream_quota_exhausted'));
  assert.deepEqual(calls, [
    ['https://ark.cn-beijing.volces.com/api/v3/chat/completions', 'Bearer test-only', 'one'],
    ['https://backup.invalid/v1/chat/completions', undefined, 'b'],
  ]);
});
