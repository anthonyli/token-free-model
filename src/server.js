import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDirectory } from './data-directory.js';
import { createGateway } from './gateway.js';
import { createGatewayServer } from './http.js';
import { defaultConfig } from './presets.js';
import { builtinRoutes } from './groups.js';

async function readConfig(path) {
  try {
    const config = JSON.parse(await readFile(path, 'utf8'));
    if (config && typeof config === 'object' && !Array.isArray(config)) return config;
  } catch { /* Do not echo a JSON parse error containing part of a secret. */ }
  throw new Error('无法读取或解析网关配置文件');
}

export async function loadServerConfig({ config, env = process.env, path = env.GATEWAY_CONFIG, catalog = false } = {}) {
  config ??= path ? await readConfig(path) : defaultConfig(env, { catalog });
  const quotaFile = config.quotaFile ?? (env.GATEWAY_QUOTA_FILE || join(dataDirectory(), 'quotas.sqlite'));
  return { ...config, quotaFile };
}

export function serverAddress(config, env, desktop = false) {
  const host = desktop ? '127.0.0.1' : env.HOST ?? config.server?.host ?? '127.0.0.1';
  const port = Number(env.PORT ?? config.server?.port ?? 3426);
  if (typeof host !== 'string' || !host.trim()) throw new Error('HOST 必须是有效的监听地址');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 必须是 0 到 65535 的整数');
  return { host: host === 'localhost' ? '127.0.0.1' : host, port };
}

function access({ apiKeyEnv, apiKeyEnvs, keyGroups = {} }, env, host, desktop, config) {
  const policy = env.GATEWAY_LOCAL_NO_KEY;
  if (policy !== undefined && !['0', '1'].includes(policy)) throw new Error('GATEWAY_LOCAL_NO_KEY 只能为 0 或 1');
  if (apiKeyEnvs !== undefined && (!Array.isArray(apiKeyEnvs) || !apiKeyEnvs.length)) {
    throw new Error('server.apiKeyEnvs 必须是非空的环境变量名数组');
  }
  const primary = apiKeyEnv === undefined ? 'GATEWAY_API_KEY' : apiKeyEnv;
  const required = [...(apiKeyEnvs ?? [])];
  if (apiKeyEnv !== undefined || (env[primary] && !required.includes(primary))) required.push(primary);
  const apiKeys = required.map((name) => {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error('server.apiKeyEnv 或 server.apiKeyEnvs 的环境变量名无效');
    }
    const key = Object.hasOwn(env, name) && env[name];
    if (typeof key !== 'string' || key.length < 8 || /\s/.test(key)) {
      throw new Error(`请设置 ${name}，网关访问密钥至少 8 字符且不能包含空白`);
    }
    return key;
  });
  // HTTP session affinity uses the key's digest as the client identity.
  if (new Set(apiKeys).size !== apiKeys.length) throw new Error('不同产品必须使用独立的网关访问密钥，不能重复');
  if (!keyGroups || typeof keyGroups !== 'object' || Array.isArray(keyGroups)) throw new Error('server.keyGroups 必须是对象');
  const grants = new Map();
  const groups = new Set(Object.keys(config.groups ?? {}));
  for (const route of builtinRoutes(config)) {
    groups.add(route.id.slice(6));
    groups.add(route.alternate.slice(6));
  }
  for (const [name, ids] of Object.entries(keyGroups)) {
    const index = required.indexOf(name);
    if (index < 0) throw new Error('server.keyGroups 引用了未配置的网关密钥');
    if (!Array.isArray(ids) || !ids.length || ids.some(id => !groups.has(id))) {
      throw new Error('server.keyGroups 需要至少一个已配置的分组名');
    }
    grants.set(apiKeys[index], [...new Set(ids)]);
  }
  if (grants.size && policy === '1') throw new Error('使用分组授权时不能开启本机免 Key');
  const boundLocal = host === '127.0.0.1' || host === '::1';
  const canToggleLocalNoKey = desktop && apiKeys.length > 0 && !grants.size && policy === undefined;
  let localNoKey = boundLocal && (policy === '1' || (policy === undefined && !apiKeys.length));
  if (!localNoKey && !apiKeys.length) throw new Error(`当前监听地址或配置要求访问密钥，请设置 ${primary}`);
  return {
    apiKeys, grants, canToggleLocalNoKey,
    localNoKey: () => localNoKey,
    setLocalNoKey(enabled) { if (canToggleLocalNoKey) localNoKey = enabled === true; },
  };
}

// Programmatic servers share the CLI's defaults without installing process signal handlers.
export async function startGatewayServer(config, { env = process.env, desktop = false, fetch, onEvent } = {}) {
  config = await loadServerConfig({ config, env, catalog: desktop && env.PUBLIC_CATALOG !== '0' });
  const { host, port } = serverAddress(config, env, desktop);
  const { server: settings = {} } = config;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('server 必须是配置对象');
  if ('apiKey' in settings || 'apiKeys' in settings) throw new Error('请用 server.apiKeyEnv 或 server.apiKeyEnvs 引用环境变量');
  const auth = access(settings, env, host, desktop, config);
  // The desktop editor must still start after the last channel is turned off.
  const gateway = await createGateway(config, { env, fetch, onEvent, allowEmptyProviders: desktop });
  try {
    const server = createGatewayServer(gateway, {
      apiKeys: auth.apiKeys, grants: auth.grants, localNoKey: auth.localNoKey,
      allowedOrigins: settings.allowedOrigins, maxBodyBytes: settings.maxBodyBytes,
    });
    server.listen(port, host);
    await once(server, 'listening');
    const address = host.includes(':') ? `[${host}]` : host;
    return {
      gateway, server, baseURL: `http://${address}:${server.address().port}/v1`, shutdown: server.shutdown,
      get localNoKey() { return auth.localNoKey(); },
      canToggleLocalNoKey: auth.canToggleLocalNoKey, setLocalNoKey: auth.setLocalNoKey,
    };
  } catch (error) {
    gateway.close();
    throw error;
  }
}
