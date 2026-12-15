import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { loadWorkspace } from '../src/workspace.js';

const kilo = state => state.sources.find(s => s.provider === 'kilo');
const probe = `
globalThis.fetch = async () => Response.json({ data: [{
  id: 'org/demo:free', isFree: true, pricing: { prompt: '0', completion: '0' }, outputs: ['text'],
}] });
await import(${JSON.stringify(new URL('../bin/server.js', import.meta.url).href)});
`;

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'tfm-kilo-'));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  const dir = join(cwd, '.tfm');
  await mkdir(dir, { mode: 0o700 });
  await writeFile(join(cwd, 'probe.mjs'), probe);
  const file = join(dir, 'kilo.local.json');
  const env = {
    HOME: cwd, TMPDIR: cwd, PORT: '0', GATEWAY_API_KEY: 'test-gateway',
    OLLAMA_BASE_URL: 'off', LMSTUDIO_BASE_URL: 'off',
    GROQ_API_KEY: 'test-groq', GROQ_MODELS: 'stable', GROQ_DAILY: '7',
  };
  async function run(command = '', overrides = {}, onReady) {
    const args = ['probe.mjs', '--desktop'];
    if (process.versions.bun) args.unshift('--no-env-file');
    const child = spawn(process.execPath, args, { cwd, env: { ...env, ...overrides } });
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
    const rows = [];
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        rows.push(JSON.parse(line));
        if (rows.length === 1) {
          await onReady?.();
          child.stdin.end(command + '\n');
        }
      }
      assert.deepEqual(await closed, [0, null]);
      assert.equal(rows[0]?.status, 'ready');
      return rows;
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill();
    }
  }
  function stored() {
    const { config } = loadWorkspace({ env: { TOKEN_FREE_MODEL_HOME: cwd } });
    return config.providers.some(p => p.id === 'kilo' && !p.catalogOnly);
  }
  return { run, stored, dir, file };
}

test('Kilo 开关只更新本渠道，先刷新再确认，重启和非桌面入口沿用上次选择', async t => {
  const { run, stored, file } = await fixture(t);
  for (const [op, enabled] of [['on', true], ['off', false]]) {
    const [before, after, ack] = await run('kilo:41:' + op);
    assert.equal(before.canToggleKilo, true);
    assert.equal(before.kiloSource, '');
    assert.equal(kilo(before).catalogOnly, enabled);
    assert.equal(after.status, 'ready');
    assert.equal(after.baseURL, before.baseURL);
    assert.deepEqual(after.sources.filter(s => s.provider !== 'kilo'), before.sources.filter(s => s.provider !== 'kilo'));
    assert.deepEqual(kilo(after).enabledModels, enabled ? ['org/demo:free'] : []);
    assert.deepEqual(ack, { status: 'kilo-saved', requestID: '41' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { enabled });
    assert.equal(stored(), enabled);
  }
  assert.equal(kilo((await run())[0]).catalogOnly, true);
});

test('关闭公共目录且没有其他渠道时仍可启用 Kilo，停用并重启后保持关闭', async t => {
  const { run } = await fixture(t);
  const options = { PUBLIC_CATALOG: '0', GROQ_API_KEY: '' };
  const [empty, added, saved] = await run('kilo:1:on', options);
  assert.deepEqual(empty.sources, []);
  assert.equal(empty.canToggleKilo, true);
  assert.equal(kilo(added).catalogOnly, false);
  assert.equal(saved.status, 'kilo-saved');
  const [active, removed, stopped] = await run('kilo:2:off', options);
  assert.deepEqual(kilo(active).enabledModels, ['org/demo:free']);
  assert.deepEqual(removed.sources, []);
  assert.equal(stopped.status, 'kilo-saved');
  const [restarted] = await run('', options);
  assert.deepEqual(restarted.sources, []);
  assert.equal(restarted.canToggleKilo, true);
});

test('显式配置优先于 Kilo 开关且不能被桌面指令覆盖', async t => {
  const { run, dir, file } = await fixture(t);
  await writeFile(file, '{"enabled":true}');
  await writeFile(join(dir, '.env'), 'KILO_FREE=0\n');
  for (const source of ['env', 'process', 'config']) {
    if (source === 'config') await writeFile(join(dir, 'config.json'), JSON.stringify({
      providers: [{ id: 'custom', baseURL: 'https://mock.invalid/v1', free: true, models: ['m'] }],
    }));
    const [state, error] = await run('kilo:7:off', source === 'process' ? { KILO_FREE: '1' } : {});
    assert.equal(state.kiloSource, source);
    assert.equal(state.canToggleKilo, false);
    assert.equal(kilo(state)?.catalogOnly, source === 'config' ? undefined : source === 'env');
    assert.equal(error.status, 'kilo-error');
    assert.equal(error.requestID, '7');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { enabled: true });
  }
});

test('Kilo 设置写入失败时返回对应错误并保留当前状态', async t => {
  const { run, file } = await fixture(t);
  await mkdir(file);
  const [before, error, after] = await run('kilo:53:on\nlocal-no-key-on');
  assert.equal(error.status, 'kilo-error');
  assert.equal(error.requestID, '53');
  assert.ok(error.message);
  assert.equal(after.status, 'ready');
  assert.deepEqual(kilo(after), kilo(before));
});

test('损坏的开关不会启用 Kilo，运行中手动配置 KILO_FREE 后桌面不能再改写', async t => {
  const { run, dir, file, stored } = await fixture(t);
  for (const invalid of ['{"enabled":"true"}', '{"enabled":1}', '{"enabled":true']) {
    await writeFile(file, invalid);
    assert.equal(stored(), false);
  }
  const [state, error] = await run('kilo:54:on', {}, () => writeFile(join(dir, '.env'), 'KILO_FREE=0\n'));
  assert.equal(state.canToggleKilo, true);
  assert.equal(kilo(state).catalogOnly, true);
  assert.equal(error.status, 'kilo-error');
  assert.equal(error.requestID, '54');
  assert.equal(await readFile(file, 'utf8'), '{"enabled":true');
});
