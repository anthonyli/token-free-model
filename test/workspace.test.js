import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../bin/server.js', import.meta.url));
const sdk = fileURLToPath(new URL('../src/index.js', import.meta.url));
const catalog = new URL('./fixtures/workspace-catalog.mjs', import.meta.url);
const flags = process.versions.bun ? ['--no-env-file', '--preload', fileURLToPath(catalog)] : ['--import', catalog.href];
const exec = promisify(execFile);
const groups = { pageon: ['groq/org/demo'] };
const ids = result => result.models.data.map(row => row.id).sort();
const expected = ['auto', 'groq/org/demo', 'group/chat', 'group/pageon'];
const secret = /workspace-secret|saved-secret/;

// Run the public API in its own working directory. No process.chdir or inherited account settings.
const probe = `
import { createGateway, startGatewayServer } from ${JSON.stringify(sdk)};
const [mode, config] = process.argv.slice(2);
const args = config ? [JSON.parse(config)] : [];
const localFetch = globalThis.fetch;
globalThis.fetch = async (url, request) => {
  if (request.method === 'GET') return localFetch(url, request);
  if (request.headers.Authorization !== 'Bearer saved-secret' || JSON.parse(request.body).model !== 'org/demo') {
    throw new Error('unexpected provider request');
  }
  return Response.json({ choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] });
};
const running = mode === 'server' ? await startGatewayServer(...args) : null;
const gateway = running?.gateway ?? await createGateway(...args);
try {
  if (mode === 'consume') {
    await gateway.chatCompletions({ model: 'group/pageon', messages: [{ role: 'user', content: 'test' }] });
  }
  const models = running ? await (await localFetch(running.baseURL + '/models', {
    headers: { Authorization: 'Bearer workspace-secret' },
  })).json() : gateway.models();
  console.log(JSON.stringify({ models, sources: gateway.sources() }));
} finally {
  if (running) await running.shutdown();
  else gateway.close();
}
`;

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'tfm-workspace-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await mkdir(join(cwd, '.tfm'), { mode: 0o700 });
  const write = (name, data) => writeFile(join(cwd, name), typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
  await write('probe.mjs', probe);
  await write('.tfm/providers.local.json', { groq: { key: 'saved-secret', models: 'org/demo', daily: '7' } });
  await write('.tfm/groups.local.json', groups);
  await write('.tfm/.env', 'GATEWAY_API_KEY=workspace-secret\n');
  await write('.env', 'GATEWAY_CONFIG=should-not-load.json\n');
  const env = {
    HOME: cwd, TMPDIR: cwd, PORT: '0', PUBLIC_CATALOG: '0', OLLAMA_BASE_URL: 'off', LMSTUDIO_BASE_URL: 'off',
  };
  async function run(args, overrides) {
    const result = await exec(process.execPath, [...flags, ...args], {
      cwd, env: { ...env, ...overrides }, timeout: 6000,
    });
    assert.doesNotMatch(result.stdout + result.stderr, secret);
    return JSON.parse(result.stdout);
  }
  const models = (overrides, file) => run([cli, 'models', ...(file ? ['--config', file] : [])], overrides);
  const api = (mode, config, overrides) => run(['probe.mjs', mode, ...(config ? [JSON.stringify(config)] : [])], overrides);
  async function serve(command, overrides) {
    const child = spawn(process.execPath, [...flags, cli, command], { cwd, env: { ...env, ...overrides } });
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let result;
    try {
      const { value } = await lines.next();
      assert.ok(value);
      assert.doesNotMatch(value, secret);
      const state = command === '--desktop' ? JSON.parse(value) : { baseURL: value.match(/http:\/\/127\.0\.0\.1:\d+\/v1/)?.[0] };
      assert.ok(state.baseURL, value);
      const url = state.baseURL + '/models';
      const anonymous = await fetch(url);
      assert.equal(anonymous.status, 401);
      await anonymous.text();
      const res = await fetch(url, { headers: { Authorization: 'Bearer workspace-secret' } });
      assert.equal(res.status, 200);
      result = { ...state, models: await res.json() };
    } finally {
      if (command === '--desktop') child.stdin.end();
      else child.kill('SIGTERM');
      await closed;
      clearTimeout(timer);
    }
    assert.deepEqual(await closed, [0, null]);
    return result;
  }
  return { cwd, write, models, api, serve };
}

test('同一目录的 SDK、CLI、桌面和 HTTP 读取相同的桌面来源、分组与剩余额度', async t => {
  const { cwd, api, models, serve } = await workspace(t);
  const sdk = await api('consume');
  assert.ok((await stat(join(cwd, '.tfm/quotas.sqlite'))).isFile());
  const desktop = await serve('--desktop');
  assert.deepEqual(desktop.groups, groups);
  assert.equal(desktop.groupsReadOnly, false);
  for (const result of [sdk, await models(), desktop, await api('server')]) {
    assert.deepEqual(ids(result), expected);
    assert.equal(result.sources.find(source => source.provider === 'groq').quota.remaining.dailyRequests, 6);
  }
  assert.deepEqual(ids(await serve('start')), expected);
});

test('桌面启动和在线修改渠道只保留显式配置的本机地址，其他入口沿用默认探测', async t => {
  const { cwd, write } = await workspace(t);
  const modulePath = fileURLToPath(new URL('../src/workspace.js', import.meta.url));
  // Inspect the selected providers before discovery so the test never contacts a real local server.
  await write('local.mjs', `
    import { loadWorkspace, loadProviderChange } from ${JSON.stringify(modulePath)};
    const desktop = loadWorkspace({ desktop: true });
    const local = ({ providers }) => Object.fromEntries(providers
      .filter(p => ['local', 'ollama', 'lmstudio'].includes(p.kind)).map(p => [p.id, p.baseURL]));
    console.log(JSON.stringify({
      desktop: local(desktop.config),
      reload: desktop.path ? null : local(loadProviderChange('groq', desktop.dir)),
      normal: local(loadWorkspace().config),
    }));
  `);
  const inspect = async (extra = {}) => {
    const env = { HOME: cwd, PUBLIC_CATALOG: '0', ...extra };
    const { stdout } = await exec(process.execPath, [...flags, 'local.mjs'], { cwd, env, timeout: 6000 });
    return JSON.parse(stdout);
  };
  const defaults = { ollama: 'http://127.0.0.1:11434/v1', lmstudio: 'http://127.0.0.1:1234/v1' };
  assert.deepEqual(await inspect(), { desktop: {}, reload: {}, normal: defaults });
  assert.deepEqual(await inspect({ PUBLIC_CATALOG: '1' }), { desktop: {}, reload: {}, normal: defaults });
  const urls = { ollama: 'http://localhost:7011/v1', lmstudio: 'http://localhost:7012/v1', local: 'http://localhost:7013/v1' };
  await write('.tfm/.env', 'OLLAMA_BASE_URL=' + urls.ollama + '\nLMSTUDIO_BASE_URL=' + urls.lmstudio);
  assert.deepEqual(await inspect({ LOCAL_BASE_URL: urls.local }), { desktop: urls, reload: urls, normal: urls });
  await write('.tfm/config.json', { providers: [{ id: 'manual', kind: 'local', baseURL: urls.local }] });
  assert.deepEqual((await inspect()).desktop, { manual: urls.local });
});

test('仅在缺少 .tfm/.env 时读取根 .env，进程环境覆盖文件与保存的来源', async t => {
  const { cwd, write, api, models } = await workspace(t);
  const values = id => ({ GROQ_API_KEY: id + '-test-key', GROQ_MODELS: id, GROQ_DAILY: '9' });
  await write('.env', Object.entries(values('root')).map(([k, v]) => k + '=' + v).join('\n'));
  assert.deepEqual(ids(await models()), expected);
  await rm(join(cwd, '.tfm/.env'));
  assert.ok(ids(await models()).includes('groq/root'));
  assert.ok(ids(await api('gateway')).includes('groq/root'));
  assert.ok(ids(await models(values('shell'))).includes('groq/shell'));
  assert.ok(ids(await api('gateway', undefined, values('shell'))).includes('groq/shell'));
});

function custom(id) {
  return { providers: [{ id, baseURL: 'http://127.0.0.1:1/v1', free: true, models: ['m'] }], groups: { managed: [id + '/m'] } };
}

test('显式对象或 --config 优先于 GATEWAY_CONFIG 和 .tfm/config.json，接管后跳过本地来源与分组', async t => {
  const { write, models, api, serve } = await workspace(t);
  await write('.tfm/config.json', custom('workspace'));
  await write('env.json', custom('env'));
  await write('custom.json', custom('explicit'));
  await write('.tfm/providers.local.json', '{');
  await write('.tfm/groups.local.json', '{');
  const overrides = { GATEWAY_CONFIG: 'env.json' };
  const check = (result, id) => assert.deepEqual(ids(result), ['auto', 'group/chat', 'group/managed', id + '/m'].sort());
  const desktop = await serve('--desktop');
  assert.equal(desktop.groupsReadOnly, true);
  for (const value of [desktop, await models(), await api('gateway'), await api('server')]) check(value, 'workspace');
  for (const value of [await models(overrides), await api('gateway', undefined, overrides)]) check(value, 'env');
  check(await models(overrides, 'custom.json'), 'explicit');
  for (const mode of ['gateway', 'server']) check(await api(mode, custom('explicit'), overrides), 'explicit');
});

test('桌面保存的密钥不能被自定义配置通过 apiKeyEnv 取走', async t => {
  const { cwd, write, models, api } = await workspace(t);
  await rm(join(cwd, '.env'));
  const config = custom('isolated');
  config.providers[0].apiKeyEnv = 'GROQ_API_KEY';
  await write('.tfm/config.json', config);
  for (const run of [models, env => api('gateway', config, env), env => api('server', config, env)]) {
    await assert.rejects(run(), error => {
      assert.equal(error.code, 1);
      assert.doesNotMatch(error.stdout + error.stderr, secret);
      return true;
    });
    assert.ok(ids(await run({ GROQ_API_KEY: 'explicit-test-key' })).includes('isolated/m'));
  }
});

test('默认加载拒绝权限过宽的桌面供应商文件', { skip: process.platform === 'win32' }, async t => {
  const { cwd, models } = await workspace(t);
  await rm(join(cwd, '.env'));
  const external = { GEMINI_API_KEY: 'another-test-key', GEMINI_MODELS: 'm', GEMINI_DAILY: '5' };
  assert.ok(ids(await models(external)).includes('gemini/m'));
  await chmod(join(cwd, '.tfm/providers.local.json'), 0o644);
  await assert.rejects(models(external), { code: 1 });
});

test('从其他目录指定工作目录时，渠道、分组、额度和插件都跟随选中的工作目录', async t => {
  const first = await workspace(t);
  const selected = await workspace(t);
  const env = { TOKEN_FREE_MODEL_HOME: selected.cwd };
  await first.write('.tfm/providers.local.json', '{');
  await first.write('.tfm/groups.local.json', '{');
  const use = await first.api('consume', undefined, env);
  assert.deepEqual(ids(use), expected);
  assert.ok((await stat(join(selected.cwd, '.tfm/quotas.sqlite'))).isFile());
  await assert.rejects(stat(join(first.cwd, '.tfm/quotas.sqlite')), { code: 'ENOENT' });
  for (const result of [await first.models(env), await first.serve('--desktop', env), await first.api('server', undefined, env)]) {
    assert.deepEqual(ids(result), expected);
    assert.equal(result.sources.find(s => s.provider === 'groq').quota.remaining.dailyRequests, 6);
  }
  const script = [
    "import { createGateway } from " + JSON.stringify(sdk),
    "const gateway = await createGateway()",
    "console.log(gateway.config.pluginDir)",
    "gateway.close()",
  ].join(';');
  const result = await exec(process.execPath, [...flags, '--input-type=module', '-e', script], {
    cwd: first.cwd, env: { ...env, HOME: first.cwd, OLLAMA_BASE_URL: 'off', LMSTUDIO_BASE_URL: 'off' },
  });
  assert.equal(result.stdout.trim(), join(selected.cwd, '.tfm/plugins'));
});

test('配置来源探测仅显示布尔标记，不返回存档 Key，格式异常时不在报错中输出密钥', async t => {
  const { cwd, write, models } = await workspace(t);
  const check = async () => exec(process.execPath, [...flags, cli, '--settings-flags'], {
    cwd, env: { HOME: cwd, AGNES_API_KEY: 'workspace-secret' },
  });
  const { stdout } = await check();
  const flagsOnly = JSON.parse(stdout);
  assert.equal(flagsOnly['.tfm/.env'], true);
  assert.equal(flagsOnly.AGNES_API_KEY_PROCESS, true);
  assert.ok(!flagsOnly.GROQ_API_KEY);
  assert.ok(Object.values(flagsOnly).every(v => typeof v === 'boolean'));
  for (const invalid of ['{"groq":{"key":"saved-secret"', { groq: { key: 'saved-secret', models: 'saved-secret', daily: '7' } },
    { other: { key: 'saved-secret' } }, { groq: { key: 'saved-secret', models: 'demo', daily: '-2' } }]) {
    await write('.tfm/providers.local.json', invalid);
    await assert.rejects(models(), err => {
      assert.match(err.stderr, /providers\.local\.json/);
      assert.doesNotMatch(err.stdout + err.stderr, secret);
      return true;
    });
  }
});
