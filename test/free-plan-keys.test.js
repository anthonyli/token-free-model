import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../src/config.js';
import { freeKeyController } from '../src/free-keys.js';
import { createGateway } from '../src/gateway.js';
import { pageSources } from '../src/official-pages.js';
import { loadWorkspace } from '../src/workspace.js';

const cli = fileURLToPath(new URL('../bin/server.js', import.meta.url));
const channels = ['rime', 'elevenlabs', 'scaledown', 'cloudflare', 'unisound'];
// Deliberately identical strings across sites to test provider isolation.
const key = 'test-only-free-plan-key';
const account = 'a'.repeat(32);
const otherAccount = 'b'.repeat(32);

function workspace(t, enabled = channels) {
  const root = mkdtempSync(join(tmpdir(), 'tfm-free-plans-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, '.tfm');
  mkdirSync(dir);
  const file = join(dir, 'free-keys.local.json');
  const env = { TFM_HOME: root };
  function configure(overrides = {}) {
    const values = { PUBLIC_CATALOG: '0', KILO_FREE: '0', CLOUDFLARE_ACCOUNT_ID: account };
    for (const id of enabled) {
      values[id.toUpperCase() + '_API_KEY'] = key;
      values[id.toUpperCase() + '_TRIAL'] = '1';
    }
    const lines = Object.entries({ ...values, ...overrides }).map(([k, v]) => k + '=' + v);
    writeFileSync(join(dir, '.env'), lines.join('\n'));
  }
  configure();
  function run(id, action, ok = true) {
    const result = spawnSync(process.execPath, [cli, 'free-key', id, action],
      { cwd: root, env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.ok(!result.stdout.includes(key) && !result.stderr.includes(key));
    assert.equal(result.status === 0, ok, result.stdout + result.stderr);
    if (!ok) assert.match(result.stderr, /未接入|无效/);
  }
  const load = (catalog = false) => loadWorkspace({ env, desktop: true, catalog });
  function confirmed() {
    const { config, env } = load();
    return normalizeConfig(config, env).providers.filter(p => p.freeKeyConfirmed).map(p => p.id).sort();
  }
  return { configure, run, load, confirmed, dir, file };
}

function mockPages(t) {
  const changed = new Set(), unexpected = [];
  const pages = new Map(channels.map(id => [pageSources[id].url, id]));
  t.after(() => assert.deepEqual(unexpected, []));
  async function fetch(url, init) {
    const id = pages.get(url);
    if (id && init.method === 'GET') {
      if (JSON.stringify(init.headers).includes(key)) unexpected.push('官网请求携带了密钥');
      const proof = pageSources[id].proof;
      return new Response((changed.has(id) ? proof.slice(1) : proof).join('\n'));
    }
    if (url === 'https://api.cloudflare.com/client/v4/graphql' && init.method === 'POST') {
      const usage = { aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 200 } }] };
      return Response.json({ data: { viewer: { accounts: [usage] } } });
    }
    if (url === 'https://api.elevenlabs.io/v1/user/subscription' && init.method === 'GET') {
      return Response.json({ tier: 'free', status: 'free', character_count: 10, character_limit: 10000,
        max_credit_limit_extension: 0 });
    }
    unexpected.push([url, init.method]);
    throw new Error('unexpected request');
  }
  return { fetch, changed };
}

test('五个赠额渠道通过 CLI 逐一确认和撤销，换密钥再换回也不会恢复确认', t => {
  const w = workspace(t);
  assert.deepEqual(w.confirmed(), []);
  for (const id of channels) w.run(id, 'confirm');
  assert.deepEqual(w.confirmed(), [...channels].sort());
  assert.ok(!readFileSync(w.file, 'utf8').includes(key));
  for (const id of channels) {
    w.run(id, 'revoke');
    assert.deepEqual(w.confirmed(), channels.filter(c => c !== id).sort());
    w.run(id, 'confirm');
  }
  w.configure(Object.fromEntries(channels.map(id => [id.toUpperCase() + '_API_KEY', 'replacement-key'])));
  assert.deepEqual(w.confirmed(), []);
  w.configure();
  assert.deepEqual(w.confirmed(), []);
});

test('跨渠道复制确认无效，目录预览不可确认，重新接入后须重新核实', t => {
  const w = workspace(t, ['rime', 'elevenlabs']);
  w.run('rime', 'confirm');
  const saved = JSON.parse(readFileSync(w.file, 'utf8'));
  writeFileSync(w.file, JSON.stringify({ ...saved, elevenlabs: saved.rime }));
  assert.deepEqual(w.confirmed(), ['rime']);
  w.configure({ RIME_TRIAL: '0', PUBLIC_CATALOG: '1' });
  w.run('rime', 'confirm', false);
  const { config, env } = w.load(true);
  const preview = normalizeConfig(config, env).providers.find(p => p.id === 'rime');
  assert.equal(preview.catalogOnly, true);
  assert.equal(preview.freeKeyConfirmed, undefined);
  w.configure();
  assert.deepEqual(w.confirmed(), []);
});

test('Cloudflare 同一令牌切换账户后旧确认失效，旧对话框无法确认新账户', async t => {
  const w = workspace(t, ['cloudflare']);
  const { config, env } = w.load();
  const { fetch } = mockPages(t);
  const gateway = await createGateway(config, { env, fetch });
  t.after(() => gateway.close());
  const change = () => {
    const { config, env } = w.load();
    return { providers: config.providers, env };
  };
  const id = 'cloudflare';
  const editor = freeKeyController(gateway, w.dir, change);
  const revision = editor.details(id).freeKeyRevision;
  w.configure({ CLOUDFLARE_ACCOUNT_ID: otherAccount });
  assert.throws(() => editor.set(id, true, revision), /更换/);
  await gateway.replaceProvider(id, change());
  assert.throws(() => editor.set(id, true, revision), /状态已变更/);
  assert.deepEqual(w.confirmed(), []);
  w.run(id, 'confirm');
  assert.deepEqual(w.confirmed(), [id]);
  w.configure();
  assert.deepEqual(w.confirmed(), []);
  w.configure({ CLOUDFLARE_ACCOUNT_ID: otherAccount });
  assert.deepEqual(w.confirmed(), []);
});

test('五个渠道仍须通过官网核价，条款缺失立即停用，重新核实后恢复', async t => {
  // Exercise the dated ScaleDown grant inside its published term.
  t.mock.method(Date, 'now', () => Date.parse('2026-12-15T03:00:00Z'));
  const w = workspace(t);
  const { fetch, changed } = mockPages(t);
  const { config, env } = w.load();
  const gateway = await createGateway(config, { env, fetch });
  t.after(() => gateway.close());
  const models = id => {
    const s = gateway.sources().find(p => p.provider === id);
    return [...s.enabledModels, ...s.mediaModels];
  };
  for (const id of channels) {
    assert.deepEqual(models(id), []);
    w.run(id, 'confirm');
  }
  const confirmed = w.load();
  for (const id of channels) {
    await gateway.replaceProvider(id, { providers: confirmed.config.providers, env: confirmed.env });
    assert.ok(models(id).length, id + ' 未启用');
    changed.add(id);
  }
  assert.ok(models('cloudflare').includes('@cf/meta/llama-3.2-1b-instruct'));
  await gateway.refreshModels();
  for (const id of channels) {
    assert.deepEqual(models(id), []);
    const status = gateway.sources().find(p => p.provider === id).priceStatus;
    assert.match(status.reason || status.disabled[0].reason, /官网|价格|条款/);
  }
  changed.clear();
  await gateway.refreshModels();
  for (const id of channels) assert.ok(models(id).length, id + ' 未恢复');
  assert.ok(!JSON.stringify(gateway.sources()).includes(key));
});
