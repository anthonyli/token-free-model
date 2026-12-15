import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGateway } from '../src/index.js';
import { normalizeConfig } from '../src/config.js';
import { PluginHost, pluginModel } from '../src/plugin-host.js';
import { openAdapter } from '../src/plugin-adapter.js';
import { pluginCommand } from '../src/plugin-cli.js';
import { upstream, bodyOf, reply, event, streamReply, deferred, provider } from './helpers.js';

const fixture = `
export async function Other() { return { auth: { provider: 'other' } }; }
export async function Example({ magpie, client, directory }) {
  if (process.env.TFM_PRIVATE_SENTINEL || process.env.HOME !== directory) throw Error('env leaked');
  return {
    config(config) {
      config.provider.example = { name: 'Example', npm: '@ai-sdk/openai-compatible', models: { stale: {} } };
    },
    auth: {
      provider: 'example',
      methods: [{ type: 'oauth', label: 'Test', authorize: async () => ({
        method: 'code', url: 'https://example.invalid/login',
        callback: async (code) => code === 'ok' ? { type: 'success', access: 'old', refresh: 'mock', expires: 1 } : { type: 'failed' }
      }) }],
      refresh: async (auth) => client.auth.lock('example', () => ({...auth, access: 'fresh', expires: Date.now() + 600000})),
      async loader(getAuth) {
        const auth = await getAuth();
        return { baseURL: magpie.option('example', 'url'), apiKey: auth?.key ?? auth?.access,
          fetch(url, init) {
            const text = JSON.parse(init.body).messages[0].content;
            if (text === 'crash') process.exit(2);
            if (text === 'freeze') return new Promise(() => {});
            if (text === 'throw') throw Error('private failure');
            return fetch(url, init);
          }
        };
      },
      usage: async (getAuth) => ({windows: [{ name: 'Daily', used: 1, limit: 5, private: (await getAuth()).access }]})
    },
    provider: { id: 'example', models: async (p, {auth}) => {
      if (!magpie.option('example', 'free_only')) throw Error('settings missing');
      if (auth?.type === 'oauth' && auth.access !== 'fresh') throw Error('refresh missing');
      return {
        chat: { free: true, api: {id: 'alias'}, rate: 'x0.0' },
        paid: { free: true, cost: { output: 1 } },
        perToken: { free: true, input_cost_per_token: 0.05 },
        conflict: { free: true, is_free: false },
        unknown: { cost: { input: 0, output: 0 } },
        marked: { free: false },
        billed: { free: true, rate: 'x1.0' },
        speech: { free: true, modalities: {output: ['audio']} },
        'test-tts': { free: true },
        different: { free: true, api: {npm: '@ai-sdk/anthropic'} },
      };
    }},
    'chat.headers': async ({model, sessionID}, output) => {
      output.headers['x-model'] = model.id;
      output.headers['x-plugin-session'] = sessionID;
    },
  };
}
`;
function install(t, name = 'example-plugin', code = fixture) {
  const root = mkdtempSync(join(tmpdir(), 'tfm-host-'));
  const dir = join(root, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.mjs' }));
  writeFileSync(join(dir, 'index.mjs'), code);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function source(url, options = {}) {
  return { id: 'account', kind: 'opencode', priority: 1, free: true, apiKey: 'test-only',
    plugin: { package: 'example-plugin', provider: 'example', mode: 'chat', settings: { url, free_only: true }, ...options } };
}
const input = (model = 'auto', content = 'hi', stream = false) => ({ model, stream, messages: [{ role: 'user', content }] });
async function create(t, providers, options = {}) {
  const g = await createGateway({ pluginDir: install(t), providers, ...options });
  t.after(() => g.close());
  return g;
}
const text = (result) => result.choices[0].message.content;

test('独立进程加载指定导出，映射模型和请求头，只选明确免费的聊天模型', async (t) => {
  const url = await upstream(t, async (req, res) => {
    const body = await bodyOf(req);
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer test-only');
    assert.equal(req.headers['x-model'], 'chat');
    assert.equal(body.model, 'alias');
    body.stream ? streamReply(res, '流式回答') : reply(res);
  });
  process.env.TFM_PRIVATE_SENTINEL = 'hidden';
  let g;
  try { g = await create(t, [source(url, { export: 'Example' })]); }
  finally { delete process.env.TFM_PRIVATE_SENTINEL; }
  assert.deepEqual(g.sources()[0].enabledModels, ['chat']);
  assert.doesNotMatch(JSON.stringify(g.sources()), /test-only|free_only/);
  assert.equal(text(await g.chatCompletions(input())), 'OK');
  await assert.rejects(g.chatCompletions(input('account/paid')), { code: 'model_not_enabled' });
  await assert.rejects(g.chatCompletions({ ...input(), plugin: { package: 'another' } }), { code: 'invalid_request' });
  const events = await g.chatCompletions(input('auto', 'hi', true));
  let message = '';
  for await (const e of events) message += e.choices[0]?.delta?.content ?? '';
  assert.equal(message, '流式回答');
});

test('WorkBuddy 流的空结束原因按未结束处理，仍拒绝未知原因、缺少终止和其他插件的空串', async t => {
  const url = await upstream(t, async (req, res) => {
    const mode = (await bodyOf(req)).messages[0].content;
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { role: 'assistant' }, '');
    event(res, { content: 'OK' }, '');
    if (mode !== 'missing') event(res, {}, mode);
    res.end('data: [DONE]\n\n');
  });
  const name = '@magpie-community/opencode-workbuddy-auth';
  const pluginDir = install(t, name, fixture.replaceAll('example', 'workbuddy'));
  const g = await create(t, [source(url, { package: name, provider: 'workbuddy' })], { pluginDir });
  const read = async (gateway, mode) => Array.fromAsync(await gateway.chatCompletions(input('account/chat', mode, true)));
  const chunks = await read(g, 'stop');
  assert.equal(chunks[1].choices[0].delta.content, 'OK');
  assert.deepEqual(chunks.map(c => c.choices[0].finish_reason), [null, null, 'stop']);
  const responses = await Array.fromAsync(await g.responses({ model: 'account/chat', input: 'stop', stream: true }));
  assert.equal(responses.at(-1).response.output_text, 'OK');
  await assert.rejects(read(g, 'surprise'), { code: 'invalid_upstream_response' });
  await assert.rejects(read(g, 'missing'), { code: 'upstream_stream_incomplete' });
  const other = await create(t, [source(url)]);
  await assert.rejects(read(other, 'stop'), { code: 'invalid_upstream_response' });
});

test('多轮对话给插件稳定的会话别名，来源和请求分别隔离，无会话时回退到请求 ID', async (t) => {
  const sessions = [];
  const url = await upstream(t, async (req, res) => {
    sessions.push(req.headers['x-plugin-session']);
    assert.equal(req.headers['x-tfm-session-id'], undefined);
    assert.doesNotMatch(JSON.stringify(await bodyOf(req)), /private-session/);
    reply(res);
  });
  const g = await create(t, [source(url), { ...source(url), id: 'second' }]);
  const options = { sessionId: 'private-session', clientId: 'first-app' };
  const first = await g.request('chat', input('account/chat'), options);
  const second = await g.request('chat', input('account/chat', 'again'), options);
  await g.chatCompletions(input('second/chat'), options);
  await g.chatCompletions(input('account/chat'), { ...options, sessionId: 'different-session' });
  await g.chatCompletions(input('account/chat'), { ...options, clientId: 'another-app' });
  const unscoped = await g.request('chat', input('account/chat'));
  assert.notEqual(first.requestID, second.requestID);
  assert.ok(sessions[0]);
  assert.doesNotMatch(sessions[0], /private-session/);
  assert.equal(sessions[0], sessions[1]);
  assert.equal(new Set(sessions.slice(1, 5)).size, 4);
  assert.equal(sessions[5], unscoped.requestID);
});

test('插件额度拒绝后立即跳到另一组，并应用 Retry-After', async (t) => {
  let calls = 0;
  const first = await upstream(t, (_, res) => {
    calls++;
    res.writeHead(429, { 'Retry-After': '60' });
    res.end(JSON.stringify({ error: { message: 'private failure' } }));
  });
  const second = await upstream(t, (_, res) => reply(res, 'backup'));
  const g = await create(t, [source(first), provider('backup', second)], { maxAttempts: 1 });
  for (let i = 0; i < 2; i++) assert.equal(text(await g.chatCompletions(input())), 'backup');
  assert.equal(calls, 1);
  assert.ok(g.sources()[0].cooldownUntil > Date.now() + 50_000);
});

test('试用额度、白名单和请求预算都不能放行未标价或付费模型', async (t) => {
  let calls = 0;
  const url = await upstream(t, (_, res) => { calls++; reply(res, 'trial'); });
  const trial = { ...source(url), models: ['unknown', 'billed'], quota: { totalRequests: 1 } };
  const strict = await create(t, [trial]);
  assert.deepEqual(strict.sources()[0].enabledModels, []);
  trial.plugin.useAllowance = true;
  trial.plugin.settings.free_only = false;
  assert.throws(() => normalizeConfig({providers: [{ ...trial, quota: undefined }]}), /quota/);
  assert.throws(() => normalizeConfig({providers: [{ ...trial, models: undefined }]}), /models/);
  const backup = await upstream(t, (_, res) => reply(res, 'backup'));
  const g = await create(t, [trial, provider('backup', backup)]);
  assert.deepEqual(g.sources()[0].enabledModels, []);
  for (const id of trial.models) await assert.rejects(g.chatCompletions(input('account/' + id)));
  assert.equal(text(await g.chatCompletions(input())), 'backup');
  assert.equal(calls, 0);
});

test('进程只认可配置指定的布尔免费标记，错误价格、缺少标记和过期目录均停用', async t => {
  let calls = 0;
  const url = await upstream(t, (_, res) => { calls++; reply(res); });
  const root = install(t, 'example-plugin', fixture.replace('chat: { free: true', `
    missing: { free: true }, wrong: { is_free: 'true' }, bad: { is_free: true, priced: true },
    chat: { is_free: true`));
  const pricePolicy = { source: 'plugin', flag: 'is_free', maxAgeMs: 60_000 };
  const p = { ...source(url, { useAllowance: true, settings: { url, free_only: false } }), models: [], pricePolicy };
  const host = new PluginHost(root, p);
  t.after(() => host.close());
  const signal = AbortSignal.timeout(5000);
  const rows = await host.catalog(signal);
  assert.deepEqual(rows.filter(row => row.free && row.priced === false).map(row => row.id), ['chat']);
  const row = rows.find(row => row.id === 'chat');
  for (const invalid of [{ priced: undefined }, { priced: 0 }, { free: 'true' }]) {
    assert.equal(pluginModel(p, { ...row, ...invalid }).free, false);
  }
  const request = id => host.request(input(id), 'r', signal);
  assert.equal(text(await (await request('chat')).json()), 'OK');
  for (const id of ['missing', 'wrong', 'bad']) {
    await assert.rejects(request(id));
    await assert.rejects(host.call('request', { body: input(id) }, signal));
  }
  t.mock.method(Date, 'now', () => host.priceExpiresAt);
  await assert.rejects(request('chat'));
  assert.equal(calls, 1);
});

async function priceAdapter(t, settings) {
  const directory = install(t, 'example-plugin', `
    export function Example({magpie}) {
      const { rows, headers, send } = magpie.options();
      return {
        provider: { id: 'example', models: rows },
        auth: { provider: 'example', loader: () => ({ baseURL: 'https://example.invalid', fetch: send }) },
        'chat.headers': headers
      };
    }`);
  return openAdapter({
    directory, entry: join(directory, 'node_modules', 'example-plugin', 'index.mjs'), provider: 'example',
    anonymous: true, settings, pricePolicy: { source: 'plugin', flag: 'isFree', maxAgeMs: 1000 },
  });
}

test('个人和媒体请求在异步钩子之后遇到涨价、撤销免费或价格到期时不发出', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let change, row, calls = 0;
  const adapter = await priceAdapter(t, {
    rows: () => ({ m: row }),
    headers: ({ model }) => change(model),
    send: () => { calls++; },
  });
  for (const type of ['text', 'image', 'video', 'audio']) {
    for (change of [() => { row.rate = 'x1'; }, model => { model.isFree = false; }, () => { now += 1000; }]) {
      row = { isFree: true, modalities: { output: [type] } };
      await adapter.catalog();
      await assert.rejects(adapter.request({ body: input('m'), type }), /unverified price|price changed/);
    }
  }
  assert.equal(calls, 0);
});

test('目录刷新异常立即撤销旧价格，在途请求和迟到的旧目录都不能继续使用', async t => {
  const started = deferred(), resume = deferred(), old = deferred();
  let calls = 0;
  let rows = { m: { isFree: true } };
  const adapter = await priceAdapter(t, {
    rows: () => rows,
    headers: () => { started.resolve(); return resume.promise; },
    send: () => { calls++; },
  });
  const request = () => adapter.request({ body: input('m') });
  await adapter.catalog();
  const pending = request();
  await started.promise;
  rows = old.promise;
  const earlier = adapter.catalog();
  await new Promise(resolve => setImmediate(resolve));
  rows = { m: { isFree: true }, [Symbol.for('magpie.fellBack')]: true };
  await assert.rejects(adapter.catalog(), /invalid or stale/);
  resume.resolve();
  await assert.rejects(pending, /unverified price/);
  old.resolve({ m: { isFree: true } });
  await assert.rejects(earlier, /stale catalog/);
  await assert.rejects(request(), /unavailable model/);
  assert.equal(calls, 0);
  rows = { m: { isFree: true } };
  await adapter.catalog();
  await request();
  assert.equal(calls, 1);
});

test('任务插件仅允许手动完整模型 ID，禁止自动重试和并发', async (t) => {
  let calls = 0;
  const url = await upstream(t, (_, res) => { calls++; res.writeHead(503); res.end(); });
  const task = source(url, { mode: 'task' });
  assert.throws(() => normalizeConfig({ providers: [{ ...task, maxConcurrency: 2 }] }), /maxConcurrency/);
  const g = await create(t, [task]);
  assert.ok(g.builtinGroups().every(group => !group.members.length));
  await assert.rejects(g.chatCompletions(input('group/chat')), { code: 'no_available_model' });
  await assert.rejects(g.chatCompletions(input()), { code: 'no_available_model' });
  await assert.rejects(g.chatCompletions(input('chat')), { code: 'invalid_request' });
  await assert.rejects(g.chatCompletions(input('account/chat')), { code: 'upstream_error' });
  assert.equal(calls, 1);
});

test('授权独立保存、刷新、绑定来源并可登出，usage 只导出用量', async (t) => {
  const root = install(t);
  const p = { ...source('http://127.0.0.1:1/v1'), apiKey: undefined, models: [] };
  const signal = AbortSignal.timeout(5000);
  const inspect = new PluginHost(root, { id: '_inspect', plugin: { package: p.plugin.package } });
  t.after(() => inspect.close());
  assert.deepEqual((await inspect.start(signal, true)).map((x) => x.provider), ['example', 'other']);
  inspect.close();
  const host = new PluginHost(root, p);
  t.after(() => host.close());
  await host.start(signal);
  await assert.rejects(host.catalog(signal), { code: 'plugin_login_required' });
  const login = await host.call('begin', { method: 0 }, signal);
  assert.equal(login.method, 'code');
  await host.call('finish', { code: 'ok' }, signal);
  host.close();
  const file = join(root, 'accounts', 'account', 'auth.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const second = new PluginHost(root, p);
  t.after(() => second.close());
  assert.ok((await second.catalog(signal)).length);
  assert.deepEqual(await second.call('usage', null, signal), [{ name: 'Daily', unit: '', used: 1, limit: 5 }]);
  const wrong = new PluginHost(root, { ...p, plugin: { ...p.plugin, provider: 'other' } });
  t.after(() => wrong.close());
  await assert.rejects(wrong.start(signal), { code: 'plugin_unavailable' });
  const path = join(root, 'config.json');
  writeFileSync(path, JSON.stringify({ providers: [p], pluginDir: root }));
  await pluginCommand(['logout', 'account'], path);
  await assert.rejects(second.catalog(signal), { code: 'plugin_login_required' });
  assert.equal(existsSync(file), false);
});

test('插件崩溃、超时、内部错误均不泄露错误内容，可重启并重新加载目录', async (t) => {
  const url = await upstream(t, (_, res) => reply(res));
  const host = new PluginHost(install(t), { ...source(url), models: [] });
  t.after(() => host.close());
  const request = (msg, ms = 3000) => host.request(input('chat', msg), 'test', AbortSignal.timeout(ms));
  await assert.rejects(request('throw'), (e) => e.code === 'plugin_unavailable' && !e.message.includes('private'));
  await assert.rejects(request('crash'), { code: 'plugin_unavailable' });
  const responses = await Promise.all([request('recover'), request('also')]);
  for (const response of responses) assert.equal(text(await response.json()), 'OK');
  await assert.rejects(request('freeze', 80), { name: 'TimeoutError' });
  assert.equal(text(await (await request('last')).json()), 'OK');
});

test('同会话内取消一个请求不会中断同进程中暂未读取的另一条流', async (t) => {
  const proceed = deferred();
  const url = await upstream(t, async (req, res) => {
    assert.equal(req.headers['x-plugin-session'], 'same-session');
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { content: 'first' });
    await proceed.promise;
    event(res, { content: 'last' });
    res.end('data: [DONE]\n\n');
  });
  const host = new PluginHost(install(t), { ...source(url), models: [] });
  t.after(() => host.close());
  const response = await host.request(input('chat', 'hi', true), 'a', AbortSignal.timeout(5000), 'same-session');
  await assert.rejects(host.request(input('chat', 'freeze'), 'b', AbortSignal.timeout(80), 'same-session'), { name: 'TimeoutError' });
  proceed.resolve();
  assert.match(await response.text(), /last/);
});

test('没有安装的插件暂停使用，其余来源继续运行', async (t) => {
  const url = await upstream(t, (_, res) => reply(res, 'backup'));
  const g = await create(t, [source(url, {package: 'not-installed'}), provider('backup', url)]);
  assert.match(g.sources()[0].refreshError, /插件/);
  assert.equal(text(await g.chatCompletions(input())), 'backup');
});

test('后台刷新未结束时，每个请求仍按自己的超时切换备用来源', async (t) => {
  const url = await upstream(t, (_, res) => reply(res, 'backup'));
  const g = await create(t, [source(url), provider('backup', url)], { attemptTimeoutMs: 100, requestTimeoutMs: 1500 });
  const host = g.plugins.get('account');
  const pause = deferred();
  const call = host.call.bind(host);
  host.call = async (op, ...args) => {
    if (op === 'catalog') await pause.promise;
    return call(op, ...args);
  };
  const sync = g.refreshModels();
  try {
    assert.equal(text(await g.chatCompletions(input())), 'backup');
    assert.ok(host.listing);
  } finally { pause.resolve(); }
  assert.ok((await sync)[0].ok);
});

test('在线停用插件立即停止新路由，已开始的流仍能读完，再启用会换用新进程', async t => {
  const proceed = deferred();
  t.after(() => proceed.resolve());
  const url = await upstream(t, async (req, res) => {
    if (!(await bodyOf(req)).stream) return reply(res);
    res.setHeader('Content-Type', 'text/event-stream');
    event(res, { content: 'first' });
    await proceed.promise;
    event(res, { content: 'last' });
    event(res, {}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  const p = source(url);
  const g = await create(t, [p]);
  const stream = await g.chatCompletions(input('account/chat', 'hello', true));
  try {
    g.replaceProvider(p.id, { pluginChange: true, providers: [] });
    assert.equal(g.sources().length, 0);
    await assert.rejects(g.chatCompletions(input('account/chat')), { code: 'model_not_found' });
    await g.replaceProvider(p.id, { pluginChange: true, providers: [p] });
    assert.equal(text(await g.chatCompletions(input('account/chat'))), 'OK');
  } finally { proceed.resolve(); }
  let message = '';
  for await (const e of stream) message += e.choices[0]?.delta?.content ?? '';
  assert.equal(message, 'firstlast');
});
