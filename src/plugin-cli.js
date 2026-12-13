import { readFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { installPackage, listPackages, pluginRoot, removePackage, searchPackages, validatePackage } from './plugin-packages.js';
import { PluginHost } from './plugin-host.js';
import { normalizeConfig } from './config.js';
import { defaultConfig } from './presets.js';

const print = (value) => console.log(JSON.stringify(value, null, 2));
const usage = `tfm plugin [--config 文件] <命令>
  search [关键词]             从 npm 查询社区插件候选，不安装或执行
  list                       列出已安装包，不执行插件
  install 包名@精确版本       安装受信插件，禁用 npm 生命周期脚本
  remove 包名                 卸载插件，保留独立账号授权
  inspect 包名 [node|bun]    在独立进程加载插件，查看供应商、模型和登录方式
  login 来源ID 方法序号       为指定来源发起浏览器授权
  logout 来源ID              清除本机保存的该来源授权
  usage 来源ID               查看插件报告的用量`;

export async function pluginCommand(argv, path, env = process.env) {
  const [cmd, name, param] = argv;
  if (!cmd || ['--help', '-h', 'help'].includes(cmd)) return console.log(usage);
  if (argv.length > 3 || (!['login', 'inspect'].includes(cmd) && param) || (cmd === 'list' && name)) throw new Error(usage);
  if (cmd === 'search') return print(await searchPackages(name));
  let config = {};
  if (path) {
    try { config = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('无法读取或解析网关配置文件'); }
  }
  const root = config.pluginDir ? resolve(config.pluginDir) : pluginRoot(env);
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
    const entry = (path ? config : defaultConfig(env)).providers?.find((p) => p.id === name && p.kind === 'opencode');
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
    if (provider.apiKey || provider.plugin.anonymous) throw new Error('已配置 API Key 或匿名使用，无需浏览器授权');
    if (!/^\d+$/.test(param) || manifest[0].methods[Number(param)]?.type !== 'oauth') {
      throw new Error('请先用 plugin inspect 查看授权方式，指定无额外表单的 OAuth 方法序号');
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
