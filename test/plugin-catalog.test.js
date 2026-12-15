import assert from 'node:assert/strict';
import test from 'node:test';
import { bundledPlugins, discoverPlugins, filterPlugins, searchPackages } from '../src/plugin-catalog.js';

const name = '@magpie-community/opencode-example-auth';
const registry = [
  { package: name, name: 'Example', summary: { zh: '示例插件', en: 'A 14-day trial' }, providers: ['demo-cn'], community: true },
  { package: 'example-tools', kind: 'tools', name: '工具箱', summary: { zh: '限时体验' } },
  { package: 'example-agent', kind: 'agent', summary: { zh: '登录后试用' } },
  { package: 'magpie-aws-quick', name: 'Amazon Quick', providers: ['aws-quick'] },
];
const tagged = [
  { spec: 'example-tools', package: 'example-tools', repo: 'owner/tools', version: '0.2.1', stars: 42, icon: 'binary' },
  { spec: 'github:owner/hello', package: 'hello', repo: 'owner/hello', kind: 'page', description: 'Free tier' },
  { spec: 'github:other/hello', package: 'hello', repo: 'other/hello', kind: 'hooks', description: '其他版本' },
  { spec: 'github:freeuser/quick', package: 'magpie-aws-quick', repo: 'freeuser/quick', description: '另一个仓库' },
];
const npm = [
  { name, keywords: ['Chat'], description: 'Example API', version: '1.2.3', links: { repository: 'git+https://github.com/owner/example.git' } },
  { name: '@magpie-community/opencode-other-auth', version: '0.0.1', description: '免费模型' },
  { name: '@other/opencode-other-auth', version: '0.0.1' },
];
const names = packages => packages.map(pkg => pkg.name);

function fixture(calls, overrides = {}) {
  return async (url, options) => {
    calls.push({ url, ...options });
    const source = url.includes('registry.json') ? 'registry' : url.includes('tagged.json') ? 'tagged' : 'npm';
    if (overrides[source]) return overrides[source](url);
    if (source === 'npm') return Response.json({ objects: npm.map(pkg => ({ package: pkg })) });
    return Response.json({ plugins: source === 'registry' ? registry : tagged });
  };
}

test('目录只请求三个固定索引，保留社区中文、英文、供应商、npm 标签以及插件类型', async () => {
  const calls = [];
  const { packages, warnings } = await discoverPlugins(fixture(calls));
  assert.deepEqual(warnings, []);
  assert.equal(packages.length, 8);
  assert.deepEqual(calls.map(call => call.url).sort(), [
    'https://api.github.com/repos/magpie-community/plugins/contents/registry.json',
    'https://api.github.com/repos/magpie-community/plugins/contents/tagged.json?ref=dist',
    'https://registry.npmjs.org/-/v1/search?text=%40magpie-community%2Fopencode-&size=250',
  ]);
  for (const call of calls) {
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
    if (call.url.includes('api.github.com')) assert.equal(call.headers.Accept, 'application/vnd.github.raw+json');
  }
  const [example, tools, agent, quick, page, middleware, fork] = packages;
  assert.equal(example.description, '示例插件');
  assert.equal(example.displayName, 'Example');
  assert.equal(example.kind, 'provider');
  assert.equal(example.version, '1.2.3');
  assert.equal(example.repo, 'owner/example');
  assert.equal(example.source, 'community');
  assert.deepEqual(example.keywords, ['demo-cn', 'Chat']);
  assert.deepEqual(filterPlugins(packages, 'fReE  14-day \t#CHAT demo-cn 示例 API'), [example]);
  assert.deepEqual([tools.kind, agent.kind, page.kind, middleware.kind], ['tools', 'agent', 'page', 'middleware']);
  assert.equal(tools.source, 'npm');
  assert.equal(tools.stars, 42);
  assert.equal(tools.version, '0.2.1');
  assert.equal(tools.icon, undefined);
  assert.deepEqual(names(filterPlugins(packages, '免费')), names(filterPlugins(packages, 'Free')));
  assert.equal(filterPlugins(packages, 'free').length, 6);
  assert.deepEqual(filterPlugins(packages, 'free amazon 30 天'), [quick]);
  assert.equal(quick.repo, 'httpdone/magpie-aws-quick');
  assert.equal(fork.isFree, false);
  assert.equal(fork.trial, undefined);
  assert.deepEqual(filterPlugins(packages, 'freeuser'), [fork]);
  assert.equal(page.source, 'github');
  assert.deepEqual(names(filterPlugins(packages, 'hello')).sort(), ['github:other/hello', 'github:owner/hello']);
  assert.ok(!names(packages).includes('@other/opencode-other-auth'));
});

test('检索词不离开本机，跳过路径、错误归属和未验证的安装标识', async () => {
  const calls = [];
  const request = fixture(calls, {
    registry: () => Response.json({ plugins: [null, { package: '../bad' }, ...registry] }),
    tagged: () => Response.json({ plugins: [
      ...tagged, { ...tagged[1], repo: 'OWNER/HELLO', spec: 'github:OWNER/HELLO' },
      { package: 'hello', spec: 'github:wrong/hello', repo: 'another/hello' },
      { package: 'hello', spec: 'https://bad.invalid', repo: 'owner/test' },
      { package: 'hello', spec: 'github:owner/..', repo: 'owner/..' },
    ] }),
  });
  assert.deepEqual(await searchPackages('secret-keyword', request), []);
  assert.ok(calls.every(({ url }) => !url.includes('secret-keyword')));
  const all = await searchPackages('', request);
  assert.equal(all.length, 8);
  assert.equal(all.filter(pkg => pkg.source === 'github').length, 3);
});

test('GitHub 失败时读取镜像，单源失败只回退该源，全部失败报错', async () => {
  const calls = [];
  const down = () => new Response('', { status: 429 });
  const mirror = url => url.includes('api.github.com') ? down() : Response.json({ plugins: tagged });
  const result = await discoverPlugins(fixture(calls, { tagged: mirror }));
  assert.equal(result.packages.length, 8);
  assert.deepEqual(result.warnings, []);
  assert.ok(calls.some(call => call.url === 'https://cdn.jsdelivr.net/gh/magpie-community/plugins@dist/tagged.json'));
  const fallback = await discoverPlugins(fixture([], { registry: () => Response.json({ plugins: [] }) }));
  assert.equal(fallback.warnings.length, 1);
  assert.match(fallback.warnings[0], /内置/);
  assert.ok(names(fallback.packages).includes('github:owner/hello'));
  assert.ok(names(fallback.packages).includes('magpie-aws-quick-native'));
  const partial = await discoverPlugins(fixture([], { tagged: down, npm: down }));
  assert.equal(partial.warnings.length, 2);
  assert.ok(names(partial.packages).includes('example-agent'));
  assert.ok(partial.packages.some(p => p.source === 'github'));
  await assert.rejects(discoverPlugins(down), { code: 'plugin_catalog_error' });
});

test('内置目录离线包含两种 Amazon Quick 试用和所有登记类别，同名 GitHub 分支不继承试用', () => {
  const packages = bundledPlugins();
  assert.ok(Buffer.byteLength(JSON.stringify(packages)) < 7 * 1024 * 1024);
  assert.equal(new Set(names(packages)).size, packages.length);
  for (const kind of ['provider', 'agent', 'tools', 'middleware', 'page']) {
    assert.ok(packages.some(pkg => pkg.kind === kind));
  }
  const quick = filterPlugins(packages, '免费 aws-quick Plus 试用');
  for (const name of ['magpie-aws-quick', 'magpie-aws-quick-native']) {
    assert.equal(quick.find(pkg => pkg.name === name)?.trial, '新账号 Plus 试用 30 天');
  }
  assert.ok(packages.every(pkg => pkg.source !== 'github' || !pkg.trial));
});

test('未标类型的第三方页面和工具不当成供应商，显式类型优先', async () => {
  const descriptions = ['magpie 页面插件', 'Magpie tools plugin', '中间件插件', 'Agent 插件', '页面插件'];
  const items = descriptions.map((description, i) => ({
    description, repo:'user/plugin-' + i, spec:'github:user/plugin-' + i,
    kind:i === 4 ? 'provider' : undefined,
  }));
  const { packages } = await discoverPlugins(fixture([], { tagged: () => Response.json({ plugins:items }) }));
  assert.deepEqual(packages.filter(p => p.source === 'github').map(p => p.kind),
    ['page', 'tools', 'middleware', 'agent', 'provider']);
});
