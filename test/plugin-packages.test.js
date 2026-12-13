import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataDirectory } from '../src/data-directory.js';
import { installPackage, listPackages, pluginRoot, removePackage, resolvePackage, searchPackages, validatePackage } from '../src/plugin-packages.js';

const invalid = { code: 'invalid_config' };
test('发现社区供应商只查询公开元数据，排除相似包名、路径和浮动版本', async () => {
  const pkg = { name: '@magpie-community/opencode-workbuddy-auth', version: '0.2.70' };
  const fetchMock = async (url) => {
    assert.equal(new URL(url).hostname, 'registry.npmjs.org');
    assert.ok(!url.includes('workbuddy'));
    return Response.json({ objects: [pkg, { ...pkg, name: '@other/opencode-workbuddy-auth' },
      { ...pkg, name: '@magpie-community/opencode-../workbuddy-auth' }, { ...pkg, version: 'latest' },
      { ...pkg, name: '@magpie-community/opencode-abc-auth' }].map((p) => ({ package: p })) });
  };
  assert.deepEqual(await searchPackages('WorkBuddy', fetchMock), [pkg]);
  await assert.rejects(searchPackages('', async () => new Response('', { status: 500 })), { code: 'plugin_catalog_error' });
});
function fixture(t) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tfm-plugins-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'plugins');
  const add = (name, fields = {}, entry = 'index.js') => {
    const dir = join(root, 'node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.2.3', ...fields }));
    writeFileSync(join(dir, entry), 'throw new Error("must not import while inspecting")');
    return dir;
  };
  return { tmp, root, add };
}

test('新安装使用 .tfm，升级沿用旧账号和预算目录，两个目录共存时优先使用 .tfm', (t) => {
  const { tmp } = fixture(t);
  const current = join(tmp, '.tfm');
  const legacy = join(tmp, '.open-free-llm');
  assert.equal(dataDirectory(tmp), current);
  mkdirSync(legacy);
  assert.equal(dataDirectory(tmp), legacy);
  assert.equal(existsSync(current), false);
  mkdirSync(current);
  assert.equal(dataDirectory(tmp), current);
});

test('插件目录独立于应用依赖，拒绝路径、URL、范围版本或额外 npm 参数', async (t) => {
  const { root } = fixture(t);
  assert.equal(pluginRoot({}), join(dataDirectory(), 'plugins'));
  assert.equal(pluginRoot({ GATEWAY_PLUGIN_DIR: root }), root);
  assert.equal(validatePackage('@scope/provider-js'), '@scope/provider-js');
  for (const name of ['../x', './local', '@scope/../x', '/tmp/x', 'https://example.test', 'foo@latest', '--global', 'foo bar', 'x;echo', 2]) {
    assert.throws(() => validatePackage(name), invalid);
  }
  for (const spec of ['name', '@org/p', 'test@latest', 'a@^1.2.3', 'foo@1.2', 'pkg@1.2.3 --global', '../x@1.0.0', '--global@1.2.3', null]) {
    await assert.rejects(installPackage(root, spec), invalid);
  }
  assert.deepEqual(listPackages(root), []);
  assert.ok(!existsSync(root));
});

test('仅列出和选择直接依赖，双入口优先使用 OpenCode v1 的 main', (t) => {
  const { root, add } = fixture(t);
  const name = '@community/work-auth';
  const dir = add(name, { main: './opencode.mjs', exports: './v2.mjs' }, 'opencode.mjs');
  writeFileSync(join(dir, 'v2.mjs'), '');
  add('transitive');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { [name]: '1.2.3' } }));
  assert.deepEqual(listPackages(root), [{ name, version: '1.2.3' }]);
  assert.equal(resolvePackage(root, name), join(dir, 'opencode.mjs'));
  assert.throws(() => resolvePackage(root, 'transitive'), invalid);
});

test('手工安装支持作用域包、条件导出及无 main 的默认入口', (t) => {
  const { root, add } = fixture(t);
  const dir = add('@org/chat', { exports: { '.': { require: './wrong.js', import: { default: './esm.mjs' } } } }, 'esm.mjs');
  const plain = add('plain');
  assert.equal(resolvePackage(root, '@org/chat'), join(dir, 'esm.mjs'));
  assert.equal(resolvePackage(root, 'plain'), join(plain, 'index.js'));
  assert.equal(listPackages(root).length, 2);
});

test('拒绝越界的 main、包目录或入口符号链接，绝不回退上级 node_modules', (t) => {
  const { root, tmp, add } = fixture(t);
  const other = join(tmp, 'node_modules', 'other');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'package.json'), '{"name":"other","version":"1.0.0"}');
  writeFileSync(join(other, 'index.js'), '');
  add('outside', { main: '../../../node_modules/other/index.js' });
  assert.throws(() => resolvePackage(root, 'outside'), invalid);
  assert.throws(() => resolvePackage(root, 'other'), invalid);
  if (process.platform === 'win32') return;
  symlinkSync(other, join(root, 'node_modules', 'other'));
  const alias = add('alias', { main: 'link.js' });
  symlinkSync(join(other, 'index.js'), join(alias, 'link.js'));
  assert.throws(() => resolvePackage(root, 'other'), invalid);
  assert.throws(() => resolvePackage(root, 'alias'), invalid);
});

test('npm 子进程隔离敏感环境并禁用生命周期脚本，卸载保留授权文件', { skip: process.platform === 'win32' }, async (t) => {
  const { tmp, root } = fixture(t);
  const original = process.env.PATH;
  process.env.PATH = tmp + ':' + original;
  process.env.MOCK_PLUGIN_SECRET = 'not-for-npm';
  t.after(() => {
    process.env.PATH = original;
    delete process.env.MOCK_PLUGIN_SECRET;
  });
  writeFileSync(join(tmp, 'npm'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.MOCK_PLUGIN_SECRET || !args.includes('--ignore-scripts') || !args.includes('--package-lock=true') || !args.includes('--save-exact')) process.exit(2);
if (args.at(-1) === 'fail@1.0.0') { console.error('private-error-text'); process.exit(1); }
const install = args[0] === 'install';
fs.writeFileSync('package.json', JSON.stringify({ dependencies: install ? { fake: '1.2.3' } : {} }));
if (install) {
  fs.mkdirSync('node_modules/fake', { recursive: true });
  fs.writeFileSync('node_modules/fake/package.json', '{"name":"fake","version":"1.2.3"}');
}
`, { mode: 0o700 });
  await assert.rejects(installPackage(root, 'fail@1.0.0'), (e) => e.code === 'plugin_package_error' && !e.message.includes('private-error-text'));
  assert.deepEqual(await installPackage(root, 'fake@1.2.3'), { name: 'fake', version: '1.2.3' });
  writeFileSync(join(root, 'auth.json'), 'untouched');
  await removePackage(root, 'fake');
  assert.deepEqual(listPackages(root), []);
  assert.equal(readFileSync(join(root, 'auth.json'), 'utf8'), 'untouched');
});
