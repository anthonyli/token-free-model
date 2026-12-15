import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyPluginSettings, createPluginController, findManagedPlugin } from '../src/plugin-settings.js';
import { createGateway } from '../src/index.js';

const pkg = '@example/chat';
const account = { id: 'plugin-sample', package: pkg, provider: 'sample', export: 'Sample' };
const id = account.id;
const preset = { id: 'workbuddy', package: '@magpie-community/opencode-workbuddy-auth',
  provider: 'workbuddy', export: 'WorkBuddyAuthPlugin' };
const code = `
export async function Sample() {
  const method = (method, url) => ({ type:'oauth', label:'Test', async authorize() {
    return { method, url, callback: async code => {
      if (method === 'auto') return new Promise(() => {});
      if (code !== 'test-code') throw Error('private failure ' + code);
      return { type:'success', access:'sample-access', refresh:'sample-refresh' };
    }};
  }});
  return {
    auth:{ provider:'sample', methods:[method('code','https://mock.invalid/authorize'),
      method('auto','http://127.0.0.1:7777/authorize'), method('auto','http://mock.invalid/insecure')] },
    provider:{ id:'sample', models:async (provider, {auth}) => {
      if (auth?.access !== 'sample-access' && auth?.key !== 'sample-key') throw Error();
      return { 'chat':{free:true}, paid:{free:true,cost:{input:2}}, unknown:{} };
    }}
  };
}
`;

function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tfm-plugin-user-')));
  const dir = join(cwd, '.tfm'), root = join(dir, 'plugins');
  const file = join(dir, 'plugins.local.json');
  const current = { dir, env: { GATEWAY_PLUGIN_DIR: root } };
  const applied = [];
  const settings = () => current;
  const apply = name => applied.push(name);
  const controller = createPluginController({ dir, settings, apply });
  t.after(() => { controller.close(); rmSync(cwd, { force: true, recursive: true }); });
  function add(name = pkg, source = code) {
    const folder = join(root, 'node_modules', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ name, version:'1.2.3', main:'index.mjs' }));
    writeFileSync(join(folder, 'index.mjs'), source);
  }
  const run = (op, fields) => controller.run({ op, ...fields });
  const active = () => applyPluginSettings(current.env, dir);
  return { cwd, dir, file, root, current, run, active, applied, add, controller };
}

test('桌面管理独立插件，保存、启停、重启与删除只影响自己的来源，不返回密钥', async t => {
  const { dir, file, current, run, add, active, applied } = fixture(t);
  assert.deepEqual(await run('list'), { readOnly:false, providers:[], packages:[] });
  assert.ok(!existsSync(file));
  add();
  const [info] = await run('inspect', { package:pkg });
  assert.equal(info.provider, 'sample');
  assert.equal(info.export, 'Sample');
  assert.equal(info.methods[0].type, 'oauth');
  await run('save', { ...account, enabled:true, key:'sample-key' });
  const list = await run('list');
  assert.equal(list.providers[0].hasKey, true);
  assert.doesNotMatch(JSON.stringify(list), /sample-key/);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  const [saved] = active();
  assert.equal(saved.apiKey, 'sample-key');
  assert.equal(saved.plugin.settings.free_only, true);
  const before = readFileSync(file, 'utf8');
  await assert.rejects(run('save', { ...account, package:'replaced', enabled:true }), /已绑定/);
  await assert.rejects(run('remove', { package:pkg }), /停用/);
  assert.equal(readFileSync(file, 'utf8'), before);
  await run('save', { id, enabled:false });
  assert.deepEqual(active(), []);
  assert.equal(findManagedPlugin(id, current.env, dir).apiKey, 'sample-key');
  await run('save', { id, enabled:true, key:'' });
  assert.equal(active()[0].apiKey, 'sample-key');
  await run('logout', { id });
  assert.deepEqual(active(), []);
  assert.equal((await run('list')).providers[0].hasKey, false);
  await run('save', { id, enabled:true, anonymous:true });
  assert.equal(active()[0].plugin.anonymous, true);
  await run('delete', { id });
  assert.deepEqual(active(), []);
  assert.deepEqual(applied, Array(6).fill(id));
});

test('搜索社区目录期间可管理本地插件，搜索返回不释放其他操作的锁', async t => {
  const { run, add } = fixture(t);
  const pending = Promise.withResolvers();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = url => url.includes('registry.npmjs.org') ? pending.promise :
    Response.json({ plugins: [{package:'example-agent',spec:'example-agent',repo:'sample/test',kind:'agent'}] });
  const search = run('search', { query:'free' });
  add();
  await run('save', { ...account, enabled:false });
  assert.equal((await run('list')).providers[0].id, id);

  await run('begin', { id, method:1 });
  await assert.rejects(run('search'), /请先完成或取消当前插件授权/);
  const finishing = assert.rejects(run('finish', { id }), /授权失败|取消/);
  const result = { name:preset.package, version:'1.2.3', description:'免费模型', keywords:['chat'] };
  pending.resolve(Response.json({ objects:[{ package:result }] }));
  assert.deepEqual(await search, [{...result,kind:'provider',source:'npm',isFree:true}]);
  await assert.rejects(run('delete', { id }), /正在处理其他插件操作/);
  await run('cancel', { id });
  await finishing;
});

test('桌面离线发现、解析和分类只读公开元数据，不导入插件或修改用户配置', async t => {
  const { run, add, file, current, applied } = fixture(t);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = () => assert.fail('离线列表不应联网');
  const { packages } = await run('discover', {offline:true});
  const page = packages.find(p => p.kind === 'page' && p.source === 'community');
  assert.ok(page);
  const spec = page.name + '@1.2.3';
  const target = await run('resolve', {spec});
  assert.equal(target.kind, 'page');
  assert.equal(target.spec, spec);
  add(page.name);
  const list = await run('list');
  assert.equal(list.packages[0].kind, 'page');
  assert.deepEqual(list.providers, []);
  assert.deepEqual(applied, []);
  assert.equal(existsSync(file), false);
  await assert.rejects(run('install', {spec, name: 'different-name'}), /不一致/);
  current.path = '/custom/config.json';
  await assert.rejects(run('resolve', {spec}), /自定义配置/);
  await assert.rejects(run('discover', {offline:true}), /自定义配置/);
});

test('预设与其他插件的 ID、环境配置和完整配置互相隔离', async t => {
  const { current, file, run, active, add } = fixture(t);
  add(preset.package);
  const record = { ...preset, enabled:true, key:'sample-key' };
  for (const fields of [{ id:'kilo' }, { provider:'doubao-work', id:'plugin-doubao-work' },
    { id:'plugin-tfm', provider:'tfm' }, { id:'../secret' }, { id:'plugin-workbuddy' },
    { package:'replacement' }, { export:'wrong' }, { key:'sample-key\nprivate' }]) {
    await assert.rejects(run('save', { ...record, ...fields }), err => !!err.safeMessage && !err.message.includes('sample-key'));
  }
  assert.ok(!existsSync(file));
  current.env.WORKBUDDY_AI_PLUGIN = '1';
  await run('save', record);
  assert.equal(active()[0].id, 'workbuddy');
  let { providers } = await run('list');
  assert.equal(providers.find(p => p.id === 'workbuddy-ai').external, true);
  const before = readFileSync(file, 'utf8');
  current.env.WORKBUDDY_PLUGIN = '0';
  assert.deepEqual(active(), []);
  await assert.rejects(run('delete', { id:'workbuddy' }), /环境配置/);
  current.path = 'custom.json';
  assert.equal((await run('list')).readOnly, true);
  await assert.rejects(run('save', record), /自定义配置/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('插件 OAuth 支持手动授权码和回调取消，登录后才可启用，网关只加入免费模型', async t => {
  const { root, run, active, add, controller } = fixture(t);
  add();
  await run('save', { ...account, enabled:false });
  await assert.rejects(run('save', { id, enabled:true }), /完成授权/);
  await assert.rejects(run('begin', { id, method:2 }), /授权地址/);
  await run('begin', { id, method:1 });
  const finishing = run('finish', { id });
  assert.equal((await run('list')).providers[0].authorized, false);
  await run('cancel', { id });
  await assert.rejects(finishing, /授权失败|取消/);
  await run('begin', { id, method:0 });
  await assert.rejects(run('finish', { id, code:'sensitive-code' }),
    err => !!err.safeMessage && !err.message.includes('sensitive-code'));
  const begin = await run('begin', { id, method:0 });
  assert.equal(begin.method, 'code');
  assert.equal(begin.url, 'https://mock.invalid/authorize');
  await run('finish', { id, code:'test-code' });
  const list = await run('list');
  assert.equal(list.providers[0].authorized, true);
  assert.doesNotMatch(JSON.stringify(list), /sample-access|sample-refresh/);
  assert.deepEqual(active(), []);
  await run('save', { id, enabled:true });
  const gateway = await createGateway({ providers:active(), pluginDir:root });
  try { assert.deepEqual(gateway.sources()[0].enabledModels, ['chat']); }
  finally { gateway.close(); }
  await run('logout', { id });
  assert.equal((await run('list')).providers[0].authorized, false);
  assert.deepEqual(active(), []);
  controller.close();
  await assert.rejects(run('begin', { id, method:0 }), /网关已关闭/);
});

// Model Quick's one-step local sign-in without accessing any actual account.
// A file in the temporary package lets us count calls across worker processes.
function quickFixture(t) {
  const state = fixture(t);
  const trace = join(state.root, 'node_modules', pkg, 'calls.txt');
  const authFile = join(state.root, 'accounts', id, 'auth.json');
  state.add(pkg, `
    import { appendFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const record = step => appendFileSync(new URL('./calls.txt', import.meta.url), step);
    export async function Sample() {
      const local = { type:'api', keyless:true, label:'Local sign-in', async authorize(input) {
        record('L');
        assert.deepEqual(input, {});
        return {type:'success', key:'fixture-only', metadata:{mode:'local'}};
      }};
      return {
        auth:{provider:'sample', methods:[
          {type:'oauth', label:'Browser', async authorize() {
            record('O');
            return {method:'code', opened:true, url:'https://mock.invalid/login',
              callback:async () => ({type:'success', access:'fixture-oauth'})};
          }},
          {type:'api', label:'API key', authorize:local.authorize},
          local,
          {...local, prompts:[{type:'text', key:'account', message:'Account'}]},
          {...local, async authorize() { record('F'); return {type:'failed', key:'fixture-failed'}; }},
          {...local, async authorize() { record('E'); throw Error('fixture-private-error'); }},
          {...local, async authorize() { record('M'); return {type:'success', metadata:{mode:'local'}}; }},
          {...local, async authorize() { return new Promise(() => {}); }},
        ]},
        provider:{id:'sample', models:async (_, {auth}) => {
          if (auth.type !== 'api' || auth.key !== 'fixture-only' || auth.metadata?.mode !== 'local') throw Error();
          return {quick:{free:true}};
        }}
      };
    }
  `);
  return { ...state, authFile, calls: () => existsSync(trace) ? readFileSync(trace, 'utf8') : '' };
}

test('免填密钥登录只在明确授权后执行，凭据和元数据仅保存在账号文件，退出即撤销', async t => {
  const { run, active, calls, authFile, file, root } = quickFixture(t);
  const [info] = await run('inspect', { package:pkg });
  const method = info.methods[2];
  assert.equal(method.index, 2);
  assert.equal(method.type, 'api');
  assert.equal(method.keyless, true);
  assert.equal(method.requiresInput, false);
  assert.notEqual(info.methods[1].keyless, true);
  assert.equal(info.methods[3].requiresInput, true);
  await run('save', { ...account, enabled:false });
  assert.equal((await run('list')).providers[0].authorized, false);
  assert.equal(calls(), '');
  assert.equal(existsSync(authFile), false);
  assert.deepEqual(await run('authorize', { id, method:2 }), {});
  const list = await run('list');
  assert.equal(list.providers[0].authorized, true);
  assert.equal(list.providers[0].hasKey, false);
  assert.deepEqual(active(), []);
  assert.doesNotMatch(JSON.stringify(list) + readFileSync(file, 'utf8'), /fixture-only|"metadata"/);
  if (process.platform !== 'win32') assert.equal(statSync(authFile).mode & 0o777, 0o600);
  const { auth } = JSON.parse(readFileSync(authFile, 'utf8'));
  assert.equal(auth.type, 'api');
  assert.equal(auth.key, 'fixture-only');
  assert.deepEqual(auth.metadata, { mode:'local' });
  await run('save', { id, enabled:true });
  const gateway = await createGateway({ providers:active(), pluginDir:root });
  try { assert.deepEqual(gateway.sources()[0].enabledModels, ['quick']); }
  finally { gateway.close(); }
  assert.equal(calls(), 'L');
  await run('logout', { id });
  assert.equal(existsSync(authFile), false);
  assert.equal((await run('list')).providers[0].authorized, false);
  assert.deepEqual(active(), []);
  await assert.rejects(run('save', { id, enabled:true }));
});

test('免填密钥登录拒绝错误序号、普通 Key、表单、OAuth 及已有匿名或手填 Key 配置', async t => {
  const { run, calls, authFile } = quickFixture(t);
  await run('save', { ...account, enabled:false });
  for (const method of [undefined, -1, 99, 2.5, '2', 0, 1, 3]) {
    await assert.rejects(run('authorize', { id, method }));
  }
  await assert.rejects(run('begin', { id, method:2 }));
  for (const fields of [{ anonymous:true }, { anonymous:false, key:'manual-key' }]) {
    await run('save', { id, enabled:false, ...fields });
    await assert.rejects(run('authorize', { id, method:2 }));
  }
  assert.equal(calls(), '');
  assert.equal(existsSync(authFile), false);
});

test('免填密钥登录失败不落盘、不泄露错误详情，仍可切换浏览器 OAuth', async t => {
  const { run, calls, authFile, file } = quickFixture(t);
  await run('save', { ...account, enabled:false });
  const before = readFileSync(file, 'utf8');
  for (const method of [4, 5, 6]) {
    await assert.rejects(run('authorize', { id, method }), error => {
      assert.doesNotMatch(error.message + JSON.stringify(error), /fixture-failed|fixture-private-error/);
      return true;
    });
    assert.equal(existsSync(authFile), false);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal((await run('list')).providers[0].authorized, false);
  }
  assert.equal(calls(), 'FEM');
  await run('authorize', { id, method:2 });
  const login = await run('begin', { id, method:0 });
  assert.equal(login.method, 'code');
  assert.equal(login.manual, true);
  await run('finish', { id, code:'test-code' });
  const { auth } = JSON.parse(readFileSync(authFile, 'utf8'));
  assert.equal(auth.type, 'oauth');
  assert.equal(auth.access, 'fixture-oauth');
  assert.equal(auth.key, undefined);
  assert.doesNotMatch(JSON.stringify(await run('list')), /fixture-only|fixture-oauth/);
  assert.equal(calls(), 'FEMLO');
});

test('取消免填密钥登录会关闭等待中的插件，允许立即重试', async t => {
  const { run, authFile } = quickFixture(t);
  await run('save', { ...account, enabled:false });
  const cancelled = assert.rejects(run('authorize', { id, method:7 }));
  await run('cancel', { id });
  await cancelled;
  assert.equal(existsSync(authFile), false);
  await run('authorize', { id, method:2 });
  assert.equal((await run('list')).providers[0].authorized, true);
});

test('拒绝不安全文件权限、符号链接和无效安装请求，报错不泄漏内容', { skip:process.platform === 'win32' }, async t => {
  const { cwd, file, run, add, active } = fixture(t);
  add();
  await assert.rejects(run('install', { spec:'some-package@latest' }), /精确版本/);
  writeFileSync(file, '{}');
  chmodSync(file, 0o644);
  assert.throws(active, /0600/);
  rmSync(file);
  const other = join(cwd, 'other');
  writeFileSync(other, '{"private-value":1}', { mode:0o600 });
  symlinkSync(other, file);
  await assert.rejects(run('save', { ...account, key:'test-key', enabled:true }), /0600/);
  assert.equal(readFileSync(other, 'utf8'), '{"private-value":1}');
  rmSync(file);
  writeFileSync(file, '{"private-value"', { mode:0o600 });
  await assert.rejects(run('list'), error => !error.message.includes('private-value'));
});

test('缺失的预设包可以补装，安装后自动同步，停用后才能卸载', { skip:process.platform === 'win32' }, async t => {
  const { cwd, run, applied, current } = fixture(t);
  const name = preset.package;
  const spec = name + '@1.2.3';
  current.env.WORKBUDDY_PLUGIN = '1';
  // Only our stand-in is reachable. Do not invoke a real package manager.
  writeFileSync(join(cwd, 'npm'), `#!/bin/sh
set -eu
if [ "$1" = install ]; then
  /bin/mkdir -p node_modules/${name}
  echo '{"name":"${name}","version":"1.2.3"}' >node_modules/${name}/package.json
  echo '{"dependencies":{"${name}":"1.2.3"}}' >package.json
else
  echo '{"dependencies":{}}' >package.json
fi
`, { mode:0o700 });
  const path = process.env.PATH;
  process.env.PATH = cwd;
  try {
    await run('install', { spec });
    assert.deepEqual(applied, ['workbuddy']);
    assert.deepEqual((await run('list')).packages, [{ name, version:'1.2.3', kind:'provider', displayName:'WorkBuddy' }]);
    await assert.rejects(run('remove', { package:name }), /停用/);
    current.env.WORKBUDDY_PLUGIN = '0';
    await run('remove', { package:name });
    assert.deepEqual((await run('list')).packages, []);
  } finally { process.env.PATH = path; }
});

test('局部载入失败后恢复先前的 Key，不覆盖同时编辑的其他记录', async t => {
  const { dir, current, file, run, add, active } = fixture(t);
  add();
  await run('save', { ...account, enabled:true, key:'sample-key' });
  const failed = createPluginController({ dir, settings: () => current, apply() {
    const changed = JSON.parse(readFileSync(file, 'utf8'));
    const { id: other, ...entry } = preset;
    changed[other] = { ...entry, enabled:false };
    writeFileSync(file, JSON.stringify(changed));
    throw Error('test-rejection');
  } });
  t.after(() => failed.close());
  await assert.rejects(failed.run({ op:'save', id, key:'new-key', enabled:true }), /已恢复原配置/);
  assert.equal(active()[0].apiKey, 'sample-key');
  assert.equal((await run('list')).providers.length, 2);
});
