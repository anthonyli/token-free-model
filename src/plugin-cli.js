import { rmSync } from 'node:fs';
import { readConfig } from './workspace.js';
import { resolve, join, dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { installPackage, listPackages, pluginRoot, removePackage, resolvePluginSpec, validatePackage } from './plugin-packages.js';
import { bundledPlugins, discoverPlugins, filterPlugins } from './plugin-catalog.js';
import { PluginHost, pluginLoginOperation } from './plugin-host.js';
import { normalizeConfig } from './config.js';
import { community, defaultConfig } from './presets.js';
import { createPluginController, findManagedPlugin } from './plugin-settings.js';

const print = (value) => console.log(JSON.stringify(value, null, 2));
const usage = `tfm plugin [--config 文件] <命令>
  search [关键词]             搜索各类插件，free 包含限时试用
  resolve 包名或github:作者/仓库  查询精确版本或提交，不安装或执行
  list                       列出已安装包，不执行插件
  install 包名@精确版本       安装受信插件，禁用 npm 生命周期脚本
  install github:作者/仓库#提交  安装指定完整提交，仅兼容的供应商可运行
  remove 包名                 卸载插件，保留独立账号授权
  inspect 包名 [node|bun]    在独立进程加载插件，查看供应商、模型和登录方式
  add 包名 供应商ID           读取已安装的可信插件，保存独立来源，默认停用
  sources                    查看本地来源、开关和授权状态，不输出密钥
  enable 来源ID              启用已授权来源，供下次启动使用
  disable 来源ID             停用本地来源，保留授权
  login 来源ID 方法序号       使用插件免密钥授权或浏览器 OAuth
  logout 来源ID              清除本机保存的该来源授权
  usage 来源ID               查看插件报告的用量`;

export async function pluginCommand(argv, path, env = process.env, dir) {
  const [cmd, name, param] = argv;
  if (!cmd || ['--help', '-h', 'help'].includes(cmd)) return console.log(usage);
  if (cmd === 'search') {
    let result;
    try { result = await discoverPlugins(); }
    catch (error) {
      if (error.code !== 'plugin_catalog_error') throw error;
      result = { packages: bundledPlugins(), warnings: ['无法连接在线目录，已使用内置目录。'] };
    }
    for (const warning of result.warnings) console.error(warning);
    return print(filterPlugins(result.packages, argv.slice(1).join(' ')));
  }
  if (argv.length > 3 || (!['login', 'inspect', 'add'].includes(cmd) && param) ||
      (['list', 'sources'].includes(cmd) && name)) throw new Error(usage);
  if (cmd === 'resolve') return print(await resolvePluginSpec(name));
  const config = path ? readConfig(path, dir && dirname(dir)) : {};
  const root = config.pluginDir ? resolve(config.pluginDir) : pluginRoot(env);
  if (['add', 'sources', 'enable', 'disable'].includes(cmd) ||
      (cmd === 'logout' && !path && dir && findManagedPlugin(name, env, dir))) {
    if (path || !dir) throw new Error('请在完整网关配置文件中管理插件来源');
    const control = createPluginController({ dir, settings: () => ({ dir, env }), apply() {} });
    try {
      const { providers } = await control.run({ op: 'list' });
      if (cmd === 'sources') return print(providers);
      let id = name;
      if (cmd === 'add') {
        if (!name || !param) throw new Error(usage);
        const manifest = await control.run({ op: 'inspect', package: name });
        const item = manifest.find(m => m.provider === param);
        if (!item) throw new Error('未找到指定供应商，请运行 plugin inspect 检查入口');
        id = community.some(([key]) => key === param) ? param : 'plugin-' + param.toLowerCase();
        if (providers.some(p => p.id === id)) throw new Error('来源已存在，请使用 plugin sources 查看');
        await control.run({ op: 'save', id, package: name, provider: param, export: item.export, enabled: false });
      } else {
        if (!id || !providers.some(p => p.id === id)) throw new Error('未找到保存的插件来源');
        if (cmd === 'logout') await control.run({ op: 'logout', id });
        else await control.run({ op: 'save', id, enabled: cmd === 'enable' });
      }
      return print({ id, enabled: cmd === 'enable' });
    } finally { control.close(); }
  }
  if (cmd === 'list') return print(listPackages(root));
  if (cmd === 'install') return print(await installPackage(root, name));
  if (cmd === 'remove') { await removePackage(root, name); return console.log('插件已卸载'); }

  const inspect = cmd === 'inspect';
  let provider;
  if (inspect) {
    if (param !== undefined && !['node', 'bun'].includes(param)) throw new Error(usage);
    provider = { id: '_inspect', plugin: { package: validatePackage(name), runtime: param } };
  } else {
    if (!['login', 'logout', 'usage'].includes(cmd)) throw new Error(usage);
    const entry = (path ? config : defaultConfig(env)).providers?.find((p) => p.id === name && p.kind === 'opencode')
      ?? (!path && dir && findManagedPlugin(name, env, dir));
    if (!entry) throw new Error('请在环境变量中开启对应的插件，或用 --config 指向含该插件来源的配置文件');
    [provider] = normalizeConfig({ providers: [entry] }, env).providers;
    if (cmd === 'logout') {
      rmSync(join(root, 'accounts', provider.id, 'auth.json'), { force: true });
      return console.log('已清除本机授权，重启网关以停用内存中的会话。平台侧授权需另行撤销。');
    }
  }
  const host = new PluginHost(root, provider);
  try {
    const manifest = await host.start(AbortSignal.timeout(20_000), inspect);
    if (!manifest.length) throw new Error('未找到兼容的 OpenCode 供应商导出');
    if (inspect) return print(manifest);
    if (cmd === 'usage') return print(await host.call('usage', null, AbortSignal.timeout(20_000)));
    if (provider.apiKey || provider.plugin.anonymous) throw new Error('已配置 API Key 或匿名使用，无需额外授权');
    const method = manifest[0].methods[Number(param)];
    const op = pluginLoginOperation(method);
    if (!/^\d+$/.test(param) || !op) {
      throw new Error('请用 plugin inspect 查看授权方式，指定无需额外表单的 keyless 或 OAuth 方法序号');
    }
    if (op === 'authorize') {
      await host.call(op, { method: Number(param) }, AbortSignal.timeout(60_000));
      return console.log('已保存该来源的独立授权。启动或重启网关后生效。');
    }
    const signal = AbortSignal.timeout(300_000);
    const login = await host.call('begin', { method: Number(param) }, signal);
    console.log('请使用自己的账号打开以下授权链接，勿转发链接或验证码。');
    console.log(login.url);
    if (login.instructions) console.log(login.instructions);
    let code;
    if (login.method === 'code') {
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try { code = (await prompt.question('输入平台提供的一次性授权码 > ', { signal })).trim(); }
      finally { prompt.close(); }
    }
    await host.call('finish', { code }, signal);
    console.log('已保存该来源的独立授权。启动或重启网关后生效。');
  } finally { host.close(); }
}
