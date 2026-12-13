#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { dataDirectory } from '../src/data-directory.js';
import { createGateway, createGatewayServer, defaultConfig } from '../src/index.js';

const args = process.argv.slice(2);
const desktop = args.includes('--desktop');
const print = (data) => console.log(JSON.stringify(data));

async function main() {
  if (args[0] === 'plugin') {
    const { pluginCommand } = await import('../src/plugin-cli.js');
    const rest = args.slice(1);
    const index = rest.indexOf('--config');
    if (index >= 0 && !rest[index + 1]) throw new Error('--config 需要指定配置文件');
    const config = index >= 0 ? rest.splice(index, 2)[1] : process.env.GATEWAY_CONFIG;
    return pluginCommand(rest, config);
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：tfm [--config 配置文件] [--models | --catalog]\n--models 查看来源、分类与预算，--catalog 查询可发现的目录。仅在回环地址上可免 Key，其他地址必须配置 GATEWAY_API_KEY。\n使用 tfm plugin --help 管理独立供应商插件。');
    return;
  }
  let path = process.env.GATEWAY_CONFIG;
  const catalog = args.includes('--catalog');
  const list = catalog || args.includes('--models');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config' && args[i + 1] && !args[i + 1].startsWith('--')) path = args[++i];
    else if (!['--catalog', '--models', '--desktop'].includes(args[i])) throw new Error('未知参数，使用 --help 查看用法');
  }
  let config;
  if (path) {
    try { config = JSON.parse(await readFile(path, 'utf8')); } catch { throw new Error('无法读取或解析网关配置文件'); }
  } else config = defaultConfig(process.env, { catalog: catalog || (desktop && process.env.PUBLIC_CATALOG !== '0') });
  config.quotaFile ??= process.env.GATEWAY_QUOTA_FILE || join(dataDirectory(), 'quotas.sqlite');
  const apiKeyEnv = config.server?.apiKeyEnv ?? 'GATEWAY_API_KEY';
  const apiKey = process.env[apiKeyEnv];
  const host = desktop ? '127.0.0.1' : process.env.HOST ?? config.server?.host ?? '127.0.0.1';
  const boundLocal = ['127.0.0.1', '::1', 'localhost'].includes(host);
  const policy = process.env.GATEWAY_LOCAL_NO_KEY;
  if (policy !== undefined && !['0', '1'].includes(policy)) throw new Error('GATEWAY_LOCAL_NO_KEY 只能为 0 或 1');
  const canToggleLocalNoKey = desktop && !!apiKey && policy === undefined;
  let localNoKey = boundLocal && (policy === '1' || (policy === undefined && !apiKey && !config.server?.apiKeyEnv));
  if (!list && !apiKey && !localNoKey) throw new Error(`当前监听地址或配置要求访问密钥，请设置 ${apiKeyEnv}`);
  let report;
  const gateway = await createGateway(config, {
    onEvent(event) {
      if (!desktop && !list && process.env.GATEWAY_LOG_REQUESTS === '1') print(event);
      if (desktop) report?.(event);
    },
  });
  if (list) {
    const sources = gateway.sources();
    if (catalog) {
      console.log(JSON.stringify(sources.map((source) => ({
        provider: source.provider, configured: !source.catalogOnly,
        models: source.catalogModels ?? source.enabledModels, modelTypes: source.modelTypes, error: source.refreshError,
      })), null, 2));
    } else console.log(JSON.stringify({ models: gateway.models(), sources }, null, 2));
    gateway.close();
    return;
  }
  const port = Number(process.env.PORT ?? config.server?.port ?? 3426);
  if (!Number.isInteger(port) || port < 0 || port > 65535) { gateway.close(); throw new Error('PORT 必须是 0 到 65535 的整数'); }
  let server;
  try {
    server = createGatewayServer(gateway, {
      apiKey,
      localNoKey: () => localNoKey,
      allowedOrigins: config.server?.allowedOrigins ?? [],
      maxBodyBytes: config.server?.maxBodyBytes ?? 2 * 1024 * 1024,
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host === 'localhost' ? '127.0.0.1' : host, resolve);
    });
  } catch (error) { gateway.close(); throw error; }
  const address = host.includes(':') ? `[${host}]` : host;
  const baseURL = `http://${address}:${server.address().port}/v1`;
  let stopping = false;
  let input;
  let timer;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    input?.close();
    process.stdin.pause();
    await server.shutdown();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (desktop) {
    const sessionKilo = !path && !process.env.KILO_FREE && gateway.config.providers.some((p) => p.id === 'kilo');
    let lastEvent;
    let refreshedAt = Date.now();
    const retries = new Map();
    report = (event) => {
      if (stopping) return;
      if (event?.type === 'refreshed') {
        if (event.provider) retries.set(event.provider, (retries.get(event.provider) ?? 0) + 1);
        else refreshedAt = Date.now();
      } else if (event) lastEvent = { type: event.type, provider: event.provider, model: event.model, at: Date.now() };
      const sources = gateway.sources().map(({ discoveredModels, ...source }) => ({
        ...source, retryCount: retries.get(source.provider) ?? 0,
      }));
      print({ status: 'ready', baseURL, sources, lastEvent, refreshedAt, sessionKilo, localNoKey, canToggleLocalNoKey });
    };
    report();
    timer = setInterval(report, 15_000);
    input = createInterface({ input: process.stdin, terminal: false });
    input.on('line', (line) => {
      if (!stopping && canToggleLocalNoKey && ['local-no-key-on', 'local-no-key-off'].includes(line)) {
        localNoKey = line === 'local-no-key-on';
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
    if (localNoKey) console.log('本机直连免 Key，所有本机进程都能使用已配置的模型。请勿通过反向代理转发此端口。');
    for (const s of gateway.sources()) console.log(`${s.provider}  ${s.refreshError ?? `已启用 ${s.enabledModels.length} 个模型`}`);
  }
}

main().catch((error) => {
  const message = error.code === 'EADDRINUSE' ? '网关端口被占用，请修改 PORT 或关闭同端口服务' : error.message;
  if (desktop) print({ status: 'error', message });
  else console.error(message);
  process.exitCode = 1;
});
