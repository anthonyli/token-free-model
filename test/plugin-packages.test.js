import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dataDirectory } from '../src/data-directory.js';
import { installPackage, listPackages, pluginRoot, removePackage, resolvePackage, resolvePluginSpec,
  searchPackages, validatePackage } from '../src/plugin-packages.js';

const invalid = { code: 'invalid_config' };

// Isolate the npm supplement from bundled entries and the two public indexes.
async function searchNpm(query, npm) {
  const packages = await searchPackages(query, url => {
    if (new URL(url).hostname === 'registry.npmjs.org') return npm(url);
    return Response.json({ plugins: [{ package:'test-anchor', spec:'test-anchor', repo:'sample/test-anchor' }] });
  });
  return packages.filter(p => p.name !== 'test-anchor').map(({ kind, source, isFree, ...meta }) => {
    assert.equal(kind, 'provider');
    assert.equal(source, 'npm');
    assert.equal(typeof isFree, 'boolean');
    return meta;
  });
}

test('发现社区供应商只查询公开元数据，排除相似包名、路径和浮动版本', async () => {
  const pkg = { name: '@magpie-community/opencode-workbuddy-auth', version: '0.2.70' };
  const fetchMock = async (url) => {
    assert.equal(new URL(url).hostname, 'registry.npmjs.org');
    assert.ok(!url.includes('workbuddy'));
    return Response.json({ objects: [pkg, { ...pkg, name: '@other/opencode-workbuddy-auth' },
      { ...pkg, name: '@magpie-community/opencode-../workbuddy-auth' }, { ...pkg, version: 'latest' },
      { ...pkg, name: '@magpie-community/opencode-abc-auth' }].map((p) => ({ package: p })) });
  };
  assert.deepEqual(await searchNpm('WorkBuddy', fetchMock), [pkg]);
  await assert.rejects(searchPackages('', async () => new Response('', { status: 500 })), { code: 'plugin_catalog_error' });
});

test('社区插件按包名、简介和标签组合搜索，free 和免费互通', async () => {
  const pkg = (id) => ({ name: '@magpie-community/opencode-' + id + '-auth', version: '1.0.0' });
  const named = pkg('gptfree');
  const described = { ...pkg('zen'), description: '接入免费模型', keywords: ['GLM', 'Kilo'] };
  const tagged = { ...pkg('kiro'), description: 'Pro plan', keywords: ['FreeTier'] };
  const other = { ...pkg('paid'), keywords: ['GLM'] };
  const fetchMock = async (url) => {
    assert.equal(url, 'https://registry.npmjs.org/-/v1/search?text=%40magpie-community%2Fopencode-&size=250');
    return Response.json({ objects: [tagged, named, other, described].map((p) => ({ package: p })) });
  };
  assert.deepEqual(await searchNpm('  ', fetchMock), [named, tagged, other, described]);
  for (const word of ['FrEE', '免费']) {
    assert.deepEqual(await searchNpm(word, fetchMock), [named, tagged, described]);
    assert.deepEqual(await searchNpm('  glm\t' + word + '  ZEN ', fetchMock), [described]);
    assert.deepEqual(await searchNpm(word + ' pro', fetchMock), [tagged]);
  }
  assert.deepEqual(await searchNpm('freeTier', fetchMock), [tagged]);
  assert.deepEqual(await searchNpm('#GLM free', fetchMock), [described]);
  assert.deepEqual(await searchNpm('#zen', fetchMock), []);
  assert.deepEqual(await searchNpm('免费 paid', fetchMock), []);
});

test('社区目录限制返回的文本长度和标签数，忽略无效字段及非字符串包名和版本', async () => {
  const pkg = { name: '@magpie-community/opencode-alpha-auth', version: '1.0.0' };
  const other = { ...pkg, name: '@magpie-community/opencode-beta-auth' };
  const fetchMock = async () => Response.json({ objects: [
    null, { package: { ...pkg, name: [pkg.name] } }, { package: { ...pkg, version: [pkg.version] } },
    { package: { ...pkg, keywords: 'free', description: ['免费'] } },
    { package: { ...other, description: 'a'.repeat(600), keywords: [
      1, null, {}, ['free'], ' ', '  Alpha\nBeta  ', ...Array(30).fill('b'.repeat(80)),
    ] } },
  ] });
  const [first, second] = await searchNpm('', fetchMock);
  assert.deepEqual(first, pkg);
  assert.equal(second.description, 'a'.repeat(512));
  assert.equal(second.keywords[0], 'Alpha Beta');
  assert.equal(second.keywords[1], 'b'.repeat(64));
  assert.ok(second.keywords.length <= 24);
  assert.deepEqual(await searchNpm('free', fetchMock), []);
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

test('解析 npm 插件时只向官方目录查询未指定版本的包，校验返回的包名和版本', async () => {
  const name = '@example/chat', version = '1.2.3', spec = name + '@' + version;
  const request = async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/%40example%2Fchat/latest');
    assert.equal(options.redirect, 'error');
    return Response.json({ name, version, dist: { tarball: 'https://untrusted.invalid/' } });
  };
  assert.deepEqual(await resolvePluginSpec(name, request), { name, version, spec });
  assert.deepEqual(await resolvePluginSpec(spec, assert.fail), { name, version, spec });
  for (const version of ['2026.12.13-8864.g86e92ed', '0.0.0-bootstrap.0', '26.12.2-1']) {
    const spec = name + '@' + version;
    assert.deepEqual(await resolvePluginSpec(spec, assert.fail), { name, version, spec });
    assert.deepEqual(await resolvePluginSpec(name, () => Response.json({ name, version })), { name, version, spec });
  }
  for (const version of ['0.1', '1.2.x', '1.0.0+build', '1.2.3-01', '1.2.3-rc..1', '1.2.3-', '^1.2.3-rc.1']) {
    await assert.rejects(resolvePluginSpec(name + '@' + version, assert.fail), invalid);
    await assert.rejects(resolvePluginSpec(name, () => Response.json({ name, version })), invalid);
  }
  for (const result of [{ name:'other', version }, { name, version:'latest' }, { name, version:[version] }]) {
    await assert.rejects(resolvePluginSpec(name, () => Response.json(result)), invalid);
  }
});

test('GitHub 先固定提交再读取 package.json，生成独立且跨版本稳定的安装名', async t => {
  const { root } = fixture(t);
  const sha = 'ab'.repeat(20), source = 'github:Example/plugin', spec = source + '#' + sha;
  const pkg = { name:'chat', version:'1.0.0' };
  const request = async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === 'https://api.github.com/repos/Example/plugin/commits/HEAD') return Response.json({ sha });
    assert.equal(url, 'https://api.github.com/repos/Example/plugin/contents/package.json?ref=' + sha);
    assert.equal(options.headers.Accept, 'application/vnd.github.raw+json');
    return Response.json(pkg);
  };
  const resolved = await resolvePluginSpec(source, request);
  assert.match(resolved.name, /^@tfm-github\/example\.plugin-[a-f0-9]{24}$/);
  assert.deepEqual(resolved, { name:resolved.name, originalName:pkg.name, version:pkg.version, spec });
  assert.deepEqual(await resolvePluginSpec(spec, request), resolved);
  const preview = { ...pkg, version:'0.3.2-windows.4+build.07' };
  const update = 'github:example/Plugin#' + 'b'.repeat(40);
  assert.deepEqual(await resolvePluginSpec(update, () => Response.json(preview)),
    { ...resolved, version:preview.version, spec:update });
  await assert.rejects(resolvePluginSpec(pkg.name + '@' + preview.version, assert.fail), invalid);
  await assert.rejects(resolvePluginSpec(spec, () => new Response(null, { status:404 })), /缺少 package.json/);
  await assert.rejects(resolvePluginSpec(source, () => Response.json({ sha:'main' })), invalid);
  for (const value of ['https://github.com/org/p', 'git+ssh://repo', 'github:org/..', 'github:org/../p',
    'github:org/r%2Fs', 'github:org/p#main', source + '#123', 'pkg@latest', spec + ' --force', null]) {
    await assert.rejects(resolvePluginSpec(value, assert.fail), invalid);
  }
  for (const name of ['@magpie-community/opencode-cline-auth', '@magpie-community/opencode-workbuddy-auth',
    '@magpie-community/page-chat']) {
    const scoped = await resolvePluginSpec(spec, () => Response.json({ ...pkg, name }));
    assert.equal(scoped.originalName, name);
    assert.match(scoped.name, /^@tfm-github\//);
    assert.notEqual(scoped.name, resolved.name);
  }
  for (const item of [{ ...pkg, name:'../bad' }, { ...pkg, name:resolved.name }, { ...pkg, version:'0.1-beta' },
    { ...pkg, version:'next' }, { ...pkg, version:'0.1.0-02' }, { name:pkg.name }]) {
    await assert.rejects(resolvePluginSpec(spec, () => Response.json(item)), invalid);
  }
  t.mock.method(globalThis, 'fetch', assert.fail);
  await assert.rejects(resolvePluginSpec(resolved.name), /保留作用域/);
  await assert.rejects(installPackage(root, resolved.name + '@1.2.3'), /保留作用域/);
  await assert.rejects(installPackage(root, source), /提交哈希/);
  assert.ok(!existsSync(root));
});

test('按 GitHub 别名安装，同名 npm 和其他仓库不共享身份，来源或包名变化时拒绝加载', { skip: process.platform === 'win32' }, async t => {
  const { tmp, root, add } = fixture(t);
  const sha = 'a'.repeat(40), spec = 'github:Org/plugin#' + sha;
  const pkg = { name:'@magpie-community/opencode-workbuddy-auth', version:'1.2.3' };
  const archive = 'https://codeload.github.com/Org/plugin/tar.gz/' + sha;
  const short = { ...pkg, version:'0.1' };
  let manifest = short;
  t.mock.method(globalThis, 'fetch', () => Response.json(manifest));
  const target = await resolvePluginSpec(spec);
  const alias = target.name;
  assert.equal(target.originalName, pkg.name);
  assert.equal(target.version, '0.1');
  const other = await resolvePluginSpec('github:other/plugin#' + sha);
  assert.notEqual(other.name, alias);
  const path = process.env.PATH;
  process.env.PATH = tmp;
  t.after(() => { process.env.PATH = path; });
  writeFileSync(join(tmp, 'npm'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'install' || !args.includes('--ignore-scripts') || !args.includes('--git=' + process.cwd()) ||
    args.at(-2) !== '--' || args.at(-1) !== '${alias}@${archive}') process.exit(2);
const root = JSON.parse(fs.readFileSync('package.json'));
root.dependencies['${alias}'] = '${archive}';
fs.writeFileSync('package.json', JSON.stringify(root));
fs.mkdirSync('node_modules/${alias}', { recursive: true });
const pkg = ${JSON.stringify(short)};
if (fs.existsSync('wrong-package')) pkg.name = 'other';
fs.writeFileSync('node_modules/${alias}/package.json', JSON.stringify(pkg));
fs.writeFileSync('node_modules/${alias}/index.js', '');
`, { mode:0o700 });
  await assert.rejects(installPackage(root, spec, { ...target, version:'1.0.0' }), /与确认时不匹配/);
  await assert.rejects(installPackage(root, spec, { ...target, originalName:'other' }), /与确认时不匹配/);
  await assert.rejects(installPackage(root, spec, other), /与确认时不匹配/);
  assert.ok(!existsSync(root));
  const npmDir = add(pkg.name);
  const file = join(root, 'package.json');
  writeFileSync(file, JSON.stringify({ dependencies: { [pkg.name]:pkg.version } }));
  assert.deepEqual(await installPackage(root, spec, target), target);
  assert.deepEqual(listPackages(root), [pkg, target]);
  assert.equal(resolvePackage(root, pkg.name), join(npmDir, 'index.js'));
  assert.equal(resolvePackage(root, alias), join(root, 'node_modules', alias, 'index.js'));
  manifest = { ...pkg, name:'renamed' };
  await assert.rejects(installPackage(root, spec), /名称已变更/);
  manifest = short;
  for (const value of [pkg.version, archive.replace('/Org/', '/other/'), archive.replace('codeload.github.com', 'invalid.test')]) {
    writeFileSync(file, JSON.stringify({ dependencies: { [pkg.name]:pkg.version, [alias]:value } }));
    assert.deepEqual(listPackages(root), [pkg]);
    assert.throws(() => resolvePackage(root, alias), invalid);
    await assert.rejects(installPackage(root, spec), /其他来源/);
  }
  writeFileSync(file, JSON.stringify({ dependencies: { [pkg.name]:pkg.version, [alias]:archive } }));
  assert.deepEqual(await installPackage(root, spec), target);
  writeFileSync(join(root, 'wrong-package'), '');
  await assert.rejects(installPackage(root, spec), /安装后的名称/);
  assert.deepEqual(listPackages(root), [pkg]);
  assert.throws(() => resolvePackage(root, alias), invalid);
});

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
const version = args.at(-1) === 'fake@1.2.4-rc.1' ? '1.2.4-rc.1' : '1.2.3';
fs.writeFileSync('package.json', JSON.stringify({ dependencies: install ? { fake: version } : {} }));
if (install) {
  fs.mkdirSync('node_modules/fake', { recursive: true });
  fs.writeFileSync('node_modules/fake/package.json', JSON.stringify({ name:'fake', version }));
}
`, { mode: 0o700 });
  await assert.rejects(installPackage(root, 'fail@1.0.0'), (e) => e.code === 'plugin_package_error' && !e.message.includes('private-error-text'));
  assert.deepEqual(await installPackage(root, 'fake@1.2.3'), { name: 'fake', version: '1.2.3' });
  assert.deepEqual(await installPackage(root, 'fake@1.2.4-rc.1'), { name: 'fake', version: '1.2.4-rc.1' });
  writeFileSync(join(root, 'auth.json'), 'untouched');
  await removePackage(root, 'fake');
  assert.deepEqual(listPackages(root), []);
  assert.equal(readFileSync(join(root, 'auth.json'), 'utf8'), 'untouched');
});
