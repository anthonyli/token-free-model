import { execFileSync } from 'node:child_process';
import { isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { workspaceSettings } from './workspace.js';
import { createGateway } from './gateway.js';
import { serverAddress } from './server.js';

export function systemProxy(output) {
  const fields = Object.fromEntries(output.split('\n').map(line => line.trim().split(' : ')));
  const host = fields.HTTPSProxy?.replace(/^\[|\]$/g, '');
  const port = Number(fields.HTTPSPort);
  if (fields.HTTPSEnable !== '1' || !Number.isInteger(port) || port < 1 || port > 65535 || !host) return;
  if (isIP(host) === 6) return 'http://[' + host + ']:' + port;
  if (/^[a-zA-Z0-9.-]+$/.test(host)) return 'http://' + host + ':' + port;
}

// Only the standalone CLI owns its process. Match the Mac app's HTTPS
// proxy without changing networking for applications embedding the SDK.
export function useSystemProxy() {
  const env = process.env;
  if (process.platform !== 'darwin' || env.NODE_USE_ENV_PROXY !== undefined) return;
  if (!process.versions.bun && (!process.execve || !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'))) return;
  let proxy = env.https_proxy || env.HTTPS_PROXY;
  if (!proxy) {
    try {
      proxy = systemProxy(execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 1000 }));
    } catch { return; }
  }
  if (!proxy) return;
  const skip = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(',');
  const network = { HTTPS_PROXY: proxy, NO_PROXY: skip, no_proxy: skip, NODE_USE_ENV_PROXY: '1' };
  if (process.versions.bun) return Object.assign(env, network);
  // Node reads NODE_USE_ENV_PROXY at startup. Keep the same PID and streams,
  // and only pass the launch environment, never resolved workspace keys.
  process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], { ...env, ...network });
}

export async function initCLI() {
  const { dir, envFile } = workspaceSettings();
  if (envFile) return console.log(envFile + ' 已存在，保留原文件。');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, '.env');
  const label = basename(dir) + '/.env';
  const sample = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  const key = randomBytes(32).toString('hex');
  const contents = sample
    .replace(/^#?[ \t]*GATEWAY_LOCAL_NO_KEY=.*$/m, 'GATEWAY_LOCAL_NO_KEY=0')
    .replace(/^#?[ \t]*GATEWAY_API_KEY=.*$/m, 'GATEWAY_API_KEY=' + key);
  if (!contents.includes('GATEWAY_API_KEY=' + key) || !/^GATEWAY_LOCAL_NO_KEY=0$/m.test(contents)) {
    throw new Error('.env.example 缺少网关鉴权设置');
  }
  try {
    await writeFile(file, contents, { flag: 'wx', mode: 0o600 });
    console.log('已创建 ' + label + ' 并生成网关访问密钥。按需配置模型来源后执行 tfm start。');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    console.log(label + ' 已存在，保留原文件。');
  }
}

export async function showStatus(config, env) {
  const { host, port } = serverAddress(config, env);
  const local = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  if (!['127.0.0.1', '::1'].includes(local)) throw new Error('status 仅检查本机回环地址');
  if (!port) throw new Error('请通过 PORT 指定网关启动时分配的实际端口');
  const origin = `http://${local === '::1' ? '[::1]' : local}:${port}`;
  // /healthz is public. Never attach a gateway key, follow a redirect, or contact a model.
  try {
    const response = await fetch(origin + '/healthz', { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (response.ok && (await response.json()).status === 'ok') {
      console.log(JSON.stringify({ status: 'ok', baseURL: origin + '/v1' }));
      return;
    }
  } catch { /* Avoid printing arbitrary data from another service on this port. */ }
  throw new Error(`本机网关未就绪，请确认已运行 tfm start 并检查端口 ${port}`);
}

// Keep raw discovery data in the SDK for diagnostics. Only display models
// approved by the free-model checks in the CLI and the desktop WebView.
export function visibleSources(gateway) {
  return gateway.sources().map(({ discoveredModels, modelTypes, modelDetails, ...source }) => {
    const visible = new Set([...source.enabledModels, ...source.mediaModels, ...(source.catalogModels ?? [])]);
    return {
      ...source,
      ...(source.directOnly && { directOnly: source.directOnly.filter(id => visible.has(id)) }),
      modelTypes: modelTypes.filter(m => visible.has(m.id)),
      modelDetails: modelDetails.filter(m => visible.has(m.id)),
    };
  });
}

export async function showModels(config, env, catalog) {
  const gateway = await createGateway(config, { env });
  try {
    const sources = visibleSources(gateway);
    const output = catalog ? sources.map((source) => ({
      provider: source.provider, configured: !source.catalogOnly,
      ...(source.priceStatus && { priceStatus: source.priceStatus }),
      ...(source.freeQuota && { freeQuota: source.freeQuota }),
      ...(source.allowance && { allowance: true }), ...(source.directOnly && { directOnly: source.directOnly }),
      models: source.catalogModels ?? [...new Set([...source.enabledModels, ...source.mediaModels])],
      modelTypes: source.modelTypes, modelDetails: source.modelDetails, error: source.refreshError,
    })) : { models: gateway.models(), sources };
    console.log(JSON.stringify(output, null, 2));
  } finally {
    gateway.close();
  }
}
