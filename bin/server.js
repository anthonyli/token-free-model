#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { initCLI, cliEnv, showModels, showStatus } from '../src/cli.js';
import { loadServerConfig, startGatewayServer } from '../src/server.js';

const args = process.argv.slice(2);
const desktop = args.includes('--desktop');
const print = (data) => console.log(JSON.stringify(data));

async function main() {
  if (args[0] === 'plugin') {
    const { pluginCommand } = await import('../src/plugin-cli.js');
    const rest = args.slice(1);
    const index = rest.indexOf('--config');
    if (index >= 0 && !rest[index + 1]) throw new Error('--config 需要指定配置文件');
    const env = await cliEnv();
    const config = index >= 0 ? rest.splice(index, 2)[1] : env.GATEWAY_CONFIG;
    return pluginCommand(rest, config, env);
  }
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log(`用法：tfm [命令] [--config 配置文件]
  init      在当前目录创建 .env，已有文件保持不变
  start     前台启动网关，默认仅监听本机
  status    查看本机网关是否就绪，不调用模型
  models    查看来源、模型与预算（兼容 --models）
  catalog   查询可发现的模型目录（兼容 --catalog）
  plugin    使用 tfm plugin --help 查看插件命令
不带命令时启动网关。非回环地址必须配置网关访问密钥。`);
    return;
  }
  if (args[0] === 'init' && args.length === 1) return initCLI();
  const command = ['start', 'status', 'models', 'catalog'].includes(args[0]) ? args.shift() : null;
  const catalog = command === 'catalog' || args.includes('--catalog');
  const list = catalog || command === 'models' || args.includes('--models');
  let path;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config') {
      path = args[++i];
      if (!path || path.startsWith('--')) throw new Error('--config 需要指定配置文件');
    } else if (command || !['--catalog', '--models', '--desktop'].includes(args[i])) throw new Error('未知参数，使用 --help 查看用法');
  }
  const env = desktop ? process.env : await cliEnv();
  path ??= env.GATEWAY_CONFIG;
  const config = await loadServerConfig({ env, path, catalog: catalog || (desktop && env.PUBLIC_CATALOG !== '0') });
  if (command === 'status') return showStatus(config, env);
  if (list) return showModels(config, env, catalog);

  let report;
  const running = await startGatewayServer(config, {
    desktop, env,
    onEvent(event) {
      if (desktop) report?.(event);
      else if (env.GATEWAY_LOG_REQUESTS === '1') print(event);
    },
  });
  const { server, gateway, baseURL, canToggleLocalNoKey } = running;
  let stopping = false;
  let input;
  let timer;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    input?.close();
    process.stdin.pause();
    await running.shutdown();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (desktop) {
    const sessionKilo = !path && !process.env.KILO_FREE && gateway.config.providers.some((p) => p.id === 'kilo');
    let lastEvent;
    let refreshedAt = Date.now();
    const retries = new Map();
    let pending = 0;
    server.on('request', (request, response) => {
      if (request.method !== 'POST') return;
      if (++pending === 1) report();
      response.once('close', () => { if (--pending === 0) report(); });
    });
    report = (event) => {
      if (stopping) return;
      if (event?.type === 'refreshed') {
        if (event.provider) retries.set(event.provider, (retries.get(event.provider) ?? 0) + 1);
        else refreshedAt = Date.now();
      } else if (event) lastEvent = { type: event.type, provider: event.provider, model: event.model, at: Date.now() };
      const sources = gateway.sources().map(({ discoveredModels, ...source }) => ({
        ...source, retryCount: retries.get(source.provider) ?? 0,
      }));
      print({ status: 'ready', baseURL, sources, lastEvent, refreshedAt, sessionKilo, localNoKey: running.localNoKey, canToggleLocalNoKey, busy: pending > 0 });
    };
    report();
    timer = setInterval(report, 15_000);
    input = createInterface({ input: process.stdin, terminal: false });
    input.on('line', (line) => {
      // Check and close the listener in the same turn, after the app has verified the update.
      if (!stopping && line === 'prepare-update') {
        if (pending) return print({ status: 'update-busy' });
        print({ status: 'update-ready' });
        process.stdin.unref?.();
        return void stop();
      }
      if (!stopping && canToggleLocalNoKey && ['local-no-key-on', 'local-no-key-off'].includes(line)) {
        running.setLocalNoKey(line === 'local-no-key-on');
        report();
      }
      if (line === 'refresh' && !stopping) gateway.refreshModels().catch(() => {});
      if (!stopping && line.startsWith('refresh:')) gateway.refreshModels(line.slice(8)).catch(() => {});
      if (sessionKilo && !stopping && ['kilo-on', 'kilo-off'].includes(line)) {
        gateway.setCatalogOnly('kilo', line === 'kilo-off');
        report();
      }
    });
    input.on('close', stop);
  } else {
    console.log(`模型网关已启动 ${baseURL}`);
    if (running.localNoKey) console.log('本机直连免 Key，所有本机进程都能使用已配置的模型。请勿通过反向代理转发此端口。');
    for (const s of gateway.sources()) console.log(`${s.provider}  ${s.refreshError ?? `已启用 ${s.enabledModels.length} 个模型`}`);
  }
}

main().catch((error) => {
  const message = error.code === 'EADDRINUSE' ? '网关端口被占用，请修改 PORT 或关闭同端口服务' : error.message;
  if (desktop) print({ status: 'error', message });
  else console.error(message);
  process.exitCode = 1;
});
