import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGatewayServer } from '../src/index.js';
import { bodyOf, deferred, provider, reply, upstream } from './helpers.js';

const key = 'test-gateway-key';
const signed = { Authorization: `Bearer ${key}` };
const placeholder = { Authorization: 'Bearer local' };
const origin = 'https://client.example';

// Use node:http so a direct request has no browser headers added by fetch.
function call(baseURL, headers = {}, body) {
  const path = body ? '/chat/completions' : '/models';
  const options = { agent: false, headers, method: body ? 'POST' : 'GET' };
  return new Promise((resolve, reject) => {
    const req = request(baseURL + path, options, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('gateway timeout')));
    if (body) req.setHeader('Content-Type', 'application/json');
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

async function listen(t, host, options) {
  const server = createGatewayServer({ models: () => ({ data: [] }), close() {} }, options);
  server.listen(0, host);
  await once(server, 'listening');
  t.after(() => server.shutdown({ timeoutMs: 100 }));
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test('SDK 默认需要密钥，明确开启后只对本机直连放行', async (t) => {
  assert.throws(() => createGatewayServer({}), { code: 'invalid_config' });
  assert.throws(() => createGatewayServer({}, { localNoKey: 'true' }), { code: 'invalid_config' });
  const url = await listen(t, '127.0.0.1', { localNoKey: true, apiKey: key, allowedOrigins: [origin] });
  assert.equal((await call(url)).status, 200);
  assert.equal((await call(url, placeholder)).status, 200);
  assert.equal((await fetch(url + '/models')).status, 200);
  assert.equal((await call(url, { 'Sec-Fetch-Mode': 'cors' })).status, 200);
  const { port } = new URL(url);
  assert.equal((await call(url, { Host: `localhost:${port}` })).status, 200);
  for (const headers of [
    { Host: `other.example:${port}` }, { Host: '127.0.0.1:1' }, { Origin: origin },
    { Referer: origin }, { 'Sec-Fetch-Site': 'same-origin' }, { 'Sec-Fetch-Mode': 'navigate' },
    { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site' },
    { Forwarded: 'for=127.0.0.1' }, { 'X-Forwarded-For': '127.0.0.1' }, { 'X-Forwarded-Host': 'localhost' },
    { 'X-Real-IP': '127.0.0.1' }, { Via: '1.1 proxy' }, { 'CF-Connecting-IP': '127.0.0.1' },
  ]) {
    assert.equal((await call(url, { ...placeholder, ...headers })).status, 401, JSON.stringify(headers));
  }
  assert.equal((await call(url, { ...signed, Origin: origin })).status, 200);
  assert.equal((await call(url, { ...signed, Origin: 'https://other.example' })).status, 403);
  assert.equal((await call(url, { 'X-API-Key': key, Via: '1.1 proxy' })).status, 200);
});

test('监听所有网卡时，即使请求来自本机也必须鉴权', async (t) => {
  const url = await listen(t, '0.0.0.0', { localNoKey: true, apiKey: key });
  assert.equal((await call(url)).status, 401);
  assert.equal((await call(url, placeholder)).status, 401);
  assert.equal((await call(url, signed)).status, 200);
});

async function launch(t, { desktop = false, env = {}, server = {}, beforeReply } = {}) {
  const baseURL = await upstream(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fake-upstream-secret');
    assert.equal((await bodyOf(req)).model, 'm');
    await beforeReply;
    reply(res, 'local reply');
  });
  const cwd = await mkdtemp(join(tmpdir(), 'tfm-local-'));
  const config = join(cwd, 'config.json');
  await writeFile(config, JSON.stringify({ server, providers: [provider('fake', baseURL)] }));
  const args = [fileURLToPath(new URL('../bin/server.js', import.meta.url)), '--config', config];
  if (desktop) args.push('--desktop');
  if (process.versions.bun) args.unshift('--no-env-file');
  const child = spawn(process.execPath, args, {
    cwd, env: { HOME: cwd, TMPDIR: cwd, PORT: '0', ...env },
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    clearTimeout(timer);
    await rm(cwd, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next(command) {
    if (command) child.stdin.write(command + '\n');
    const { value, done } = await lines.next();
    if (done) {
      const [code] = await closed;
      assert.equal(code, 1, stderr);
      return { error: stderr };
    }
    if (desktop) return JSON.parse(value);
    return { baseURL: value.match(/http:\/\/[^ ]+\/v1/)?.[0] };
  }
  return { next, closed, ...await next() };
}

test('CLI 新安装默认仅限本机免密，Magpie 占位值不会发往上游', async (t) => {
  const { baseURL } = await launch(t);
  assert.equal(new URL(baseURL).hostname, '127.0.0.1');
  assert.equal((await call(baseURL)).status, 200);
  const chat = await call(baseURL, placeholder, { model: 'auto', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(chat.status, 200);
  assert.equal(JSON.parse(chat.text).choices[0].message.content, 'local reply');
});

test('CLI 保留已有密钥的鉴权，显式配置才能开启免密', async (t) => {
  const env = { GATEWAY_API_KEY: key };
  const locked = await launch(t, { env });
  assert.equal((await call(locked.baseURL, placeholder)).status, 401);
  assert.equal((await call(locked.baseURL, signed)).status, 200);
  const local = await launch(t, { env: { ...env, GATEWAY_LOCAL_NO_KEY: '1' } });
  assert.equal((await call(local.baseURL)).status, 200);
});

test('CLI 非回环监听、显式要求密钥或无效开关都不会退回免密模式', async (t) => {
  for (const env of [{ HOST: '0.0.0.0' }, { HOST: '0.0.0.0', GATEWAY_LOCAL_NO_KEY: '1' }, { GATEWAY_LOCAL_NO_KEY: '0' }]) {
    assert.match((await launch(t, { env })).error, /GATEWAY_API_KEY/);
  }
  assert.match((await launch(t, { server: { apiKeyEnv: 'CUSTOM_KEY' } })).error, /CUSTOM_KEY/);
  assert.match((await launch(t, { env: { GATEWAY_LOCAL_NO_KEY: 'yes' } })).error, /GATEWAY_LOCAL_NO_KEY/);
});

test('桌面入口按指令即时切换本机免密，保留已有密钥', async (t) => {
  const app = await launch(t, { desktop: true, env: { GATEWAY_API_KEY: key, HOST: '0.0.0.0' } });
  assert.equal(app.status, 'ready');
  assert.equal(new URL(app.baseURL).hostname, '127.0.0.1');
  assert.equal(app.localNoKey, false);
  assert.equal(app.canToggleLocalNoKey, true);
  assert.equal((await call(app.baseURL)).status, 401);
  assert.equal((await app.next('local-no-key-on')).localNoKey, true);
  assert.equal((await call(app.baseURL, placeholder)).status, 200);
  assert.equal((await app.next('local-no-key-off')).localNoKey, false);
  assert.equal((await call(app.baseURL, placeholder)).status, 401);
  assert.equal((await call(app.baseURL, signed)).status, 200);
});

test('桌面入口无密钥或已有显式策略时不提供切换', async (t) => {
  const first = await launch(t, { desktop: true });
  assert.equal(first.localNoKey, true);
  assert.equal(first.canToggleLocalNoKey, false);
  const locked = await launch(t, { desktop: true, env: { GATEWAY_API_KEY: key, GATEWAY_LOCAL_NO_KEY: '0' } });
  assert.equal(locked.localNoKey, false);
  assert.equal(locked.canToggleLocalNoKey, false);
  assert.equal((await call(locked.baseURL)).status, 401);
});

test('桌面端单独重试一个渠道，不把它当成全量同步', async (t) => {
  const app = await launch(t, { desktop: true });
  const retry = await app.next('refresh:fake');
  assert.equal(retry.sources[0].provider, 'fake');
  assert.equal(retry.sources[0].retryCount, 1);
  assert.equal(retry.refreshedAt, app.refreshedAt);
  assert.equal((await app.next('refresh')).sources[0].retryCount, 1);
});

test('桌面端有模型请求时拒绝更新，请求完成后允许更新并正常退出', async (t) => {
  const release = deferred();
  const app = await launch(t, { desktop: true, beforeReply: release.promise });
  assert.equal(app.busy, false);
  const chat = call(app.baseURL, placeholder, { model: 'auto', messages: [{ role: 'user', content: 'hello' }] });
  try {
    assert.equal((await app.next()).busy, true);
    let result = await app.next('prepare-update');
    while (result.status === 'ready') result = await app.next();
    assert.equal(result.status, 'update-busy');
  } finally {
    release.resolve();
  }
  assert.equal((await chat).status, 200);
  let state = await app.next();
  while (state.busy) state = await app.next();
  assert.equal(state.busy, false);
  assert.equal((await app.next('prepare-update')).status, 'update-ready');
  assert.deepEqual(await app.closed, [0, null]);
});
