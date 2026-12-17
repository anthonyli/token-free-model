import { once } from 'node:events';
import { loadWorkspace, withQuotaFile } from './workspace.js';
import { createGateway } from './gateway.js';
import { createGatewayServer } from './http.js';

export function serverAddress(config, env, desktop = false) {
  const host = desktop ? '127.0.0.1' : env.HOST ?? config.server?.host ?? '127.0.0.1';
  const port = Number(env.PORT ?? config.server?.port ?? 3426);
  if (typeof host !== 'string' || !host.trim()) throw new Error('HOST 必须是有效的监听地址');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 必须是 0 到 65535 的整数');
  return { host: host === 'localhost' ? '127.0.0.1' : host, port };
}

function access({ apiKeyEnv, apiKeyEnvs, products }, env, host, desktop) {
  const policy = env.GATEWAY_LOCAL_NO_KEY;
  if (policy !== undefined && !['0', '1'].includes(policy)) throw new Error('GATEWAY_LOCAL_NO_KEY 只能为 0 或 1');
  if (apiKeyEnvs !== undefined && (!Array.isArray(apiKeyEnvs) || !apiKeyEnvs.length)) {
    throw new Error('server.apiKeyEnvs 必须是非空的环境变量名数组');
  }
  const primary = apiKeyEnv === undefined ? 'GATEWAY_API_KEY' : apiKeyEnv;
  // Product deployments never pick up an unrestricted key left over by tfm init.
  const required = [...(apiKeyEnvs ?? Object.keys(products ?? {}))];
  if ((apiKeyEnv !== undefined || (products === undefined && env[primary])) && !required.includes(primary)) required.push(primary);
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
  const productKeys = new Map();
  if (apiKeyEnvs || products !== undefined) {
    if (!products || !required.length || required.length !== Object.keys(products).length ||
        required.some(name => !Object.hasOwn(products, name))) {
      throw new Error('请在 server.products 中为每把产品 Key 配置允许的 models，名单须与网关密钥变量一致');
    }
    required.forEach((name, i) => productKeys.set(apiKeys[i], name));
    if (policy === '1') throw new Error('使用产品授权时不能开启本机免 Key');
  }
  const boundLocal = host === '127.0.0.1' || host === '::1';
  const canToggleLocalNoKey = desktop && apiKeys.length > 0 && !productKeys.size && policy === undefined;
  let localNoKey = boundLocal && (policy === '1' || (policy === undefined && !apiKeys.length));
  if (!localNoKey && !apiKeys.length) throw new Error(`当前监听地址或配置要求访问密钥，请设置 ${primary}`);
  return {
    apiKeys, productKeys, canToggleLocalNoKey,
    localNoKey: () => localNoKey,
    setLocalNoKey(enabled) { if (canToggleLocalNoKey) localNoKey = enabled === true; },
  };
}

// Programmatic servers share the CLI's defaults without installing process signal handlers.
export async function startGatewayServer(config, { env = process.env, desktop = false, fetch, onEvent, onRequest } = {}) {
  if (config === undefined) ({ config, env } = loadWorkspace({ env, desktop }));
  else config = withQuotaFile(config, env);
  const { host, port } = serverAddress(config, env, desktop);
  const { server: settings = {} } = config;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('server 必须是配置对象');
  if ('apiKey' in settings || 'apiKeys' in settings) throw new Error('请用 server.apiKeyEnv 或 server.apiKeyEnvs 引用环境变量');
  const auth = access(settings, env, host, desktop);
  // The desktop editor must still start after the last channel is turned off.
  const gateway = await createGateway(config, { env, fetch, onEvent, allowEmptyProviders: desktop });
  try {
    const server = createGatewayServer(gateway, {
      apiKeys: auth.apiKeys, productKeys: auth.productKeys, localNoKey: auth.localNoKey,
      allowedOrigins: settings.allowedOrigins, maxBodyBytes: settings.maxBodyBytes, onRequest,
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
