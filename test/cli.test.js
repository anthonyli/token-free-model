import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startGatewayServer } from '../src/index.js';
import { systemProxy } from '../src/cli.js';
import { deferred, productFixture, provider, reply, upstream } from './helpers.js';

const launch = promisify(execFile);
const bin = fileURLToPath(new URL('../bin/server.js', import.meta.url));
const cli = process.versions.bun ? ['--no-env-file', bin] : [bin];
const providers = [provider('fake', 'http://127.0.0.1:1/v1')];

async function directory(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'tfm-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const options = { cwd, env: { HOME: cwd, TMPDIR: cwd } };
  const run = (args, env) => launch(process.execPath, [...cli, ...args], {
    ...options, env: { ...options.env, ...env }, timeout: 5000,
  });
  return { options, run, envFile: join(cwd, '.env'), config: join(cwd, 'settings.json') };
}

test('tfm init 独占创建配置并生成独立密钥，重跑保留现有配置和密钥', async t => {
  const { run, options, config } = await directory(t);
  const envFile = join(options.cwd, '.tfm', '.env');
  await writeFile(config, 'existing');
  const { stdout, stderr } = await run(['init'], { GATEWAY_CONFIG: config, GATEWAY_API_KEY: 'keep-private' });
  if (process.platform !== 'win32') assert.equal((await stat(envFile)).mode & 0o777, 0o600);
  const sample = await readFile(envFile, 'utf8');
  const key = sample.match(/^GATEWAY_API_KEY=([a-f0-9]{64})$/m)?.[1];
  assert.ok(key);
  assert.match(sample, /^GATEWAY_LOCAL_NO_KEY=0$/m);
  assert.ok(!(stdout + stderr).includes(key));
  assert.doesNotMatch(sample, /keep-private/);
  const other = await directory(t);
  await other.run(['init']);
  assert.ok(!(await readFile(join(other.options.cwd, '.tfm', '.env'), 'utf8')).includes(key));
  const original = 'GATEWAY_API_KEY=keep-private\n';
  await writeFile(envFile, original);
  assert.doesNotMatch((await run(['init'])).stdout, /keep-private/);
  assert.equal(await readFile(envFile, 'utf8'), original);
  assert.equal(await readFile(config, 'utf8'), 'existing');
});

test('tfm models 和 catalog 兼容旧参数，命令行配置覆盖 .env', async t => {
  const { run, config, envFile } = await directory(t);
  await writeFile(config, JSON.stringify({ providers }));
  await writeFile(envFile, 'GATEWAY_CONFIG=settings.json\n');
  for (const command of ['models', 'catalog']) {
    const { stdout } = await run([command]);
    assert.match(stdout, /fake/);
    assert.doesNotMatch(stdout, /upstream-secret/);
    const legacy = await run(['--' + command, '--config', config]);
    assert.deepEqual(JSON.parse(stdout), JSON.parse(legacy.stdout));
    const explicit = await run([command, '--config', config], { GATEWAY_CONFIG: 'missing' });
    assert.deepEqual(JSON.parse(stdout), JSON.parse(explicit.stdout));
  }
});

test('tfm start 读取 .env，环境变量优先，支持多个产品 Key 和 SIGTERM', async t => {
  const { run, config, options, envFile } = await directory(t);
  await writeFile(config, JSON.stringify(productFixture(t, { server: { apiKeyEnvs: ['APP_A', 'APP_B'] }, providers })));
  await writeFile(envFile, 'GATEWAY_CONFIG=settings.json\nAPP_A=old-app-key\nAPP_B="app-b-key"\nPORT=invalid\n');
  const child = spawn(process.execPath, [...cli, 'start'], {
    ...options, env: { ...options.env, APP_A: 'app-a-key', PORT: '0' },
  });
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    clearTimeout(timer);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const { value } = await lines.next();
  const baseURL = value?.match(/http:\/\/127\.0\.0\.1:\d+\/v1/)?.[0];
  assert.ok(baseURL, value);
  for (const [key, status] of [['app-a-key', 200], ['app-b-key', 200], ['old-app-key', 401], ['', 401]]) {
    const headers = key ? { Authorization: 'Bearer ' + key } : {};
    const res = await fetch(baseURL + '/models', { headers });
    assert.equal(res.status, status);
    await res.text();
  }
  const result = await run(['status'], { PORT: new URL(baseURL).port });
  assert.deepEqual(JSON.parse(result.stdout), { status: 'ok', baseURL });
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
});

test('status 只请求本机健康检查，不携密钥、不跟随跳转、不访问模型', async t => {
  const { run, envFile } = await directory(t);
  const calls = [];
  const server = await upstream(t, (req, res) => {
    calls.push([req.method, req.url, req.headers.authorization, req.headers['x-api-key']]);
    res.writeHead(302, { Location: '/v1/models' });
    res.end();
  });
  await writeFile(envFile, `PORT=${new URL(server).port}\nGATEWAY_API_KEY=my-secret-key\n`);
  await assert.rejects(run(['status']), { code: 1, stderr: /未就绪/ });
  await assert.rejects(run(['status'], { HOST: 'example.invalid' }), { code: 1, stderr: /回环/ });
  assert.deepEqual(calls, [['GET', '/healthz', undefined, undefined]]);
});

test('多 Key 配置缺项时拒绝启动，不会退回本机免密或读取链接的配置', async t => {
  const { run, config, envFile } = await directory(t);
  const env = { APP_A: 'sample-key', GATEWAY_LOCAL_NO_KEY: '1', PORT: '0' };
  for (const apiKeyEnvs of [['APP_A', 'MISSING'], [], 'APP_A', [null]]) {
    await assert.rejects(startGatewayServer({ server: { apiKeyEnvs }, providers }, { env }), /MISSING|apiKeyEnv/);
  }
  for (const server of [null, [], { apiKeys: ['sample-key'] }, { apiKey: 'sample-key' }]) {
    await assert.rejects(startGatewayServer({ server, providers }, { env }), /server/);
  }
  await writeFile(config, 'GATEWAY_API_KEY=private-key\n');
  await symlink(config, envFile);
  await assert.rejects(run(['status']), { code: 1, stderr: /普通文件/ });
});

test('不同产品或主 Key 和产品 Key 重复时拒绝启动，错误不含密钥', async t => {
  const { run, config } = await directory(t);
  const env = { APP_A: 'duplicate-secret', APP_B: 'duplicate-secret', GATEWAY_API_KEY: 'duplicate-secret', PORT: '0' };
  for (const apiKeyEnvs of [['APP_A', 'APP_B'], ['APP_A', 'APP_A'], ['APP_A']]) {
    await writeFile(config, JSON.stringify({ server: { apiKeyEnvs }, providers }));
    await assert.rejects(run(['start', '--config', config], {
      ...env, GATEWAY_API_KEY: apiKeyEnvs.length === 1 ? env.GATEWAY_API_KEY : '',
    }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /不能重复/);
      assert.doesNotMatch(error.stderr + error.stdout, /duplicate-secret/);
      return true;
    });
  }
});

test('程序化启动复用网关，主 Key 和额外 Key 同时可用，关闭等待在途请求', async t => {
  const { options: { cwd } } = await directory(t);
  const started = deferred();
  const finish = deferred();
  const target = await upstream(t, async (req, res) => {
    started.resolve(req.headers.authorization);
    await finish.promise;
    reply(res);
  });
  const options = productFixture(t, { quotaFile: join(cwd, 'quotas.sqlite'),
    server: { port: 0, apiKeyEnvs: ['GATEWAY_API_KEY', 'PRODUCT_KEY'] }, providers: [provider('fake', target)] });
  const running = await startGatewayServer(options, { env: { GATEWAY_API_KEY: 'primary-key', PRODUCT_KEY: 'product-key' } });
  t.after(() => { finish.resolve(); return running.shutdown(); });
  const models = await fetch(running.baseURL + '/models', { headers: { Authorization: 'Bearer primary-key' } });
  assert.deepEqual(await models.json(), running.gateway.models());
  const request = fetch(running.baseURL + '/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer product-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'test' }] }),
  });
  assert.equal(await Promise.race([started.promise, request]), 'Bearer fake-upstream-secret');
  const closing = running.shutdown({ timeoutMs: 3000 });
  assert.equal(running.gateway.closed, false);
  finish.resolve();
  assert.equal((await (await request).json()).choices[0].message.content, 'OK');
  await closing;
  assert.equal(running.gateway.closed, true);
});

test('init 在指定工作目录创建配置，保留旧 .env，不在调用目录落密钥', async t => {
  const first = await directory(t);
  const other = await directory(t);
  const env = { TOKEN_FREE_MODEL_HOME: other.options.cwd };
  await writeFile(other.envFile, 'GATEWAY_API_KEY=legacy-test-only\n');
  assert.doesNotMatch((await first.run(['init'], env)).stdout, /legacy-test-only/);
  assert.equal(await readFile(other.envFile, 'utf8'), 'GATEWAY_API_KEY=legacy-test-only\n');
  await assert.rejects(stat(join(other.options.cwd, '.tfm/.env')), { code: 'ENOENT' });
  await rm(other.envFile);
  await first.run(['init'], env);
  assert.ok((await stat(join(other.options.cwd, '.tfm/.env'))).isFile());
  await assert.rejects(stat(join(first.options.cwd, '.tfm/.env')), { code: 'ENOENT' });
  await assert.rejects(stat(first.envFile), { code: 'ENOENT' });
});

test('macOS 命令行只采用已启用且地址有效的 HTTPS 代理', () => {
  const proxy = (host, port, on = 1) => systemProxy('  HTTPSEnable : ' + on + '\n  HTTPSProxy : ' + host + '\n  HTTPSPort : ' + port + '\n');
  assert.equal(proxy('127.0.0.1', 7897), 'http://127.0.0.1:7897');
  assert.equal(proxy('[::1]', 8080), 'http://[::1]:8080');
  assert.equal(proxy('127.0.0.1', 7897, 0), undefined);
  assert.equal(proxy('name@host', 8080), undefined);
  assert.equal(proxy('localhost', 65536), undefined);
});
