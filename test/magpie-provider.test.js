import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createGateway, createGatewayServer } from '../src/index.js';
import { TokenFreeModelPlugin } from '../plugins/token-free-model-plugin/index.mjs';
import { bodyOf, provider, reply, streamReply, upstream } from './helpers.js';

test('项目、命令行和 Magpie 供应商共用名称，短命令 tfm 可用', async () => {
  const gateway = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(gateway.name, 'token-free-model');
  assert.ok(!gateway.private, '主包应允许发布到 npm');
  assert.equal(gateway.bin.tfm, 'bin/server.js');
  assert.equal(gateway.bin[gateway.name], gateway.bin.tfm);
  const manifest = new URL('../plugins/token-free-model-plugin/package.json', import.meta.url);
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.equal(pkg.name, gateway.name + '-plugin');
  assert.equal(pkg.magpie.name, gateway.name);
  assert.equal(pkg.exports['.'], pkg.main);
  assert.equal(pkg.exports['./server'], pkg.main);
  const { TokenFreeModelPlugin: plugin } = await import(new URL(pkg.main, manifest).href);
  const hooks = await plugin();
  const config = {};
  hooks.config(config);
  assert.equal(hooks.provider.id, 'token-free-model');
  assert.equal(hooks.auth.provider, hooks.provider.id);
  assert.equal(config.provider[hooks.provider.id].name, pkg.magpie.name);
});

async function open(t, baseURL, options = { localNoKey: true }) {
  const gateway = await createGateway({
    providers: [provider('mock', baseURL, {
      models: [{ id: 'group/m', capabilities: { vision: true, tools: false } }, 'writer'],
    })],
    groups: { '写作': ['mock/writer'] },
  });
  const server = createGatewayServer(gateway, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.shutdown({ timeoutMs: 250 }));
  return 'http://127.0.0.1:' + server.address().port + '/v1';
}

test('Magpie 插件可在自动路由、内置组、自定义组和具体模型间切换，JSON 和 SSE 通过真实网关', async (t) => {
  const bodies = [];
  const target = await upstream(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer mock-upstream-secret');
    assert.equal(req.headers['x-tfm-session-id'], undefined);
    const body = await bodyOf(req);
    bodies.push(body.model);
    body.stream ? streamReply(res, 'answer') : reply(res, 'answer');
  });
  const baseURL = await open(t, target);
  const hooks = await TokenFreeModelPlugin();
  const config = {};
  await hooks.config(config);
  assert.equal(hooks.auth.provider, 'token-free-model');
  assert.ok(hooks.auth.methods.every((m) => m.keyless));
  const result = await hooks.auth.methods[1].authorize({ baseURL });
  assert.equal(result.type, 'success');
  const auth = { ...result, type: 'api' };
  const models = await hooks.provider.models(config.provider[hooks.auth.provider], { auth });
  assert.deepEqual(Object.keys(models), ['auto', 'group/chat', 'group/vision', 'group/写作', 'mock/group/m', 'mock/writer']);
  assert.equal(models['group/vision'].capabilities.input.image, true);
  const m = models['mock/group/m'];
  assert.equal(m.capabilities.input.image, true);
  assert.equal(m.capabilities.toolcall, false);
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal(loader.baseURL, baseURL);
  for (const [id, stream] of [['auto', false], ['group/vision', false], ['group/写作', true], ['mock/group/m', true]]) {
    assert.equal(models[id].api.id, id);
    const headers = { 'Content-Type': 'application/json' };
    await hooks['chat.headers']({ model: { providerID: hooks.provider.id }, sessionID: 'same-chat' }, { headers });
    const res = await loader.fetch(loader.baseURL + '/chat/completions', {
      method: 'POST', headers,
      body: JSON.stringify({ model: models[id].api.id, stream, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /answer/);
    if (stream) assert.match(text, /\[DONE\]/);
  }
  assert.deepEqual(bodies, ['group/m', 'group/m', 'writer', 'group/m']);
  await assert.rejects(loader.fetch('https://elsewhere.invalid/v1/chat/completions', { method: 'POST' }), /网关/);
});

test('免 Key 插件拒绝远程 URL、非网关接口和需要密钥的网关', async (t) => {
  const hooks = await TokenFreeModelPlugin();
  const connect = hooks.auth.methods[1];
  const field = connect.prompts[0];
  assert.equal(field.validate('http://[::1]:3426/v1/'), undefined);
  for (const baseURL of ['https://server.example/v1', 'http://127.0.0.1.attacker.invalid/v1', 'http://192.168.1.10/v1',
    'http://user@localhost/v1', 'http://localhost/v1?key=test', 'file:///v1', 'http://localhost:3426/other']) {
    assert.ok(field.validate(baseURL));
    assert.equal((await connect.authorize({ baseURL })).type, 'failed');
  }
  const stranger = await upstream(t, (_, res) => res.end('{"data":[{"id":"auto"}]}'));
  const secured = await open(t, stranger, { apiKey: 'test-only-12345' });
  for (const baseURL of [stranger, secured]) {
    assert.equal((await connect.authorize({ baseURL })).type, 'failed');
  }
});

test('只有 TF 收到 Magpie 会话 ID，不能直接写入请求头的会话使用稳定摘要', async (t) => {
  const hooks = await TokenFreeModelPlugin();
  const model = { providerID: hooks.provider.id };
  const seen = [];
  const baseURL = await upstream(t, (req, res) => {
    seen.push(req.headers['x-tfm-session-id']);
    reply(res);
  });
  const loader = await hooks.auth.loader(async () => ({ type: 'api', metadata: { baseURL } }));
  const other = {};
  await hooks['chat.headers']({ model: { providerID: 'other' }, sessionID: 'another-chat' }, { headers: other });
  assert.deepEqual(other, {});
  for (const sessionID of ['ses_abc-123', '中文会话, 1', '中文会话, 1', 'x'.repeat(257), 'bad\nheader', undefined]) {
    const headers = {};
    await hooks['chat.headers']({ model, sessionID }, { headers });
    const response = await loader.fetch(baseURL + '/chat/completions', { method: 'POST', headers, body: '{}' });
    await response.json();
  }
  assert.equal(seen[0], 'ses_abc-123');
  for (const digest of seen.slice(1, 5)) assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(seen[1], seen[2]);
  assert.notEqual(seen[2], seen[3]);
  assert.equal(seen[5], undefined);
});

test('插件不透传宿主密钥和任意自定义头，拒绝跨地址重定向', async (t) => {
  const hooks = await TokenFreeModelPlugin();
  let redirected = false;
  const target = await upstream(t, (_, res) => { redirected = true; res.end(); });
  let headers;
  const baseURL = await upstream(t, (req, res) => {
    headers = req.headers;
    res.writeHead(307, { location: target });
    res.end();
  });
  const loader = await hooks.auth.loader(async () => ({ type: 'api', key: 'local', metadata: { baseURL } }));
  await assert.rejects(loader.fetch(baseURL + '/chat/completions', {
    method: 'POST', headers: {
      Authorization: 'Bearer example', Cookie: 'test', 'X-Api-Key': 'example', 'Proxy-Authorization': 'secret',
      'X-Private-Data': 'secret', 'X-Magpie-Caller-Agent': 'private-agent', 'X-TFM-Session-Id': 'invalid, pair',
      Accept: 'text/event-stream, secret',
    },
  }));
  assert.equal(headers.authorization, undefined);
  assert.equal(headers.cookie, undefined);
  assert.equal(headers['x-api-key'], undefined);
  assert.equal(headers['proxy-authorization'], undefined);
  assert.equal(headers['x-private-data'], undefined);
  assert.equal(headers['x-magpie-caller-agent'], undefined);
  assert.equal(headers['x-tfm-session-id'], undefined);
  assert.equal(headers.accept, 'text/event-stream');
  assert.equal(redirected, false);
});
