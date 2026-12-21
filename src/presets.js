import { pricing } from './pricing.js';
import { agnesProvider, agnesSites } from './agnes.js';
import { freeSources } from './free-sources.js';
import { accountSources, envPrefix, googleModels, isCloudAccount, providerPresets } from './channel-presets.js';
import { GatewayError } from './errors.js';

const { cloud, accounts, local: localURLs, community } = providerPresets;
const nvidiaTrials = cloud.nvidia.models;
export { community };

function limits(env, prefix, zone) {
  const quota = { timeZone: env[prefix + '_TIME_ZONE'] || zone };
  for (const [suffix, field] of [['DAILY', 'dailyRequests'], ['MONTHLY', 'monthlyRequests'], ['TOTAL', 'totalRequests']]) {
    if (env[prefix + '_' + suffix]) quota[field] = Number(env[prefix + '_' + suffix]);
  }
  if (env[prefix + '_EXPIRES_AT']) quota.expiresAt = env[prefix + '_EXPIRES_AT'];
  return Object.keys(quota).length > 1 ? quota : undefined;
}

// Generic trial is last for compatibility with the existing routing order.
const { trial, ...namedAccounts } = accounts;
const allowances = { ...namedAccounts, ...accountSources, trial };

export function kiloProvider(catalogOnly = false) {
  return { id: 'kilo', ...cloud.kilo, catalogOnly, priority: 40 };
}

export function defaultConfig(env = process.env, { catalog = false, kilo = env.KILO_FREE === '1', probeLocal = true } = {}) {
  const providers = [];
  function local(kind, url) {
    if (!url || url === 'off') return;
    const key = kind.toUpperCase() + '_API_KEY';
    providers.push({ id: kind, kind, baseURL: url, apiKeyEnv: env[key] ? key : undefined, maxConcurrency: 1 });
  }
  local('local', env.LOCAL_BASE_URL);
  local('ollama', env.OLLAMA_BASE_URL || (probeLocal && localURLs.ollama));
  local('lmstudio', env.LMSTUDIO_BASE_URL || (probeLocal && localURLs.lmstudio));

  for (const [id, site] of Object.entries(agnesSites)) {
    const prefix = envPrefix(id);
    const on = !!env[site.apiKeyEnv] && env[prefix + '_TRIAL'] !== '0';
    if (on || catalog) providers.push({ ...agnesProvider(id, !on), priority: 20 });
  }
  for (const [id, source] of Object.entries(freeSources)) {
    const prefix = envPrefix(id), apiKeyEnv = prefix + '_API_KEY';
    const on = source.anonymous ? env[prefix + '_FREE'] === '1' : env[prefix + '_TRIAL'] === '1' && !!env[apiKeyEnv];
    if (!on && !catalog) continue;
    const account = env[prefix + '_ACCOUNT_ID'];
    if (on && source.accountLabel && !isCloudAccount(account)) {
      throw new GatewayError('请配置有效的 ' + prefix + '_ACCOUNT_ID', { code: 'invalid_config' });
    }
    const quota = limits(env, prefix, 'Asia/Shanghai') ?? {};
    if (source.until) {
      const deadline = source.until + 'T23:59:59.999+08:00';
      if (!quota.expiresAt || Date.parse(quota.expiresAt) > Date.parse(deadline)) quota.expiresAt = deadline;
      if (!on && Date.now() >= Date.parse(deadline)) continue;
    }
    providers.push({
      id, kind: 'curated', free: true, catalogOnly: !on, priority: 35,
      baseURL: source.baseURL.replace('{accountId}', on ? account : 'preview'),
      apiKeyEnv: on && !source.anonymous ? apiKeyEnv : undefined, discover: !!(on && source.discover),
      models: structuredClone(source.models), requestsPerMinute: source.requestsPerMinute,
      quota: on && Object.keys(quota).length ? quota : undefined,
    });
  }
  if (env.OPENROUTER_API_KEY || catalog) {
    providers.push({ id: 'openrouter', ...cloud.openrouter, catalogOnly: !env.OPENROUTER_API_KEY, apiKeyEnv: env.OPENROUTER_API_KEY ? 'OPENROUTER_API_KEY' : undefined, priority: 30 });
  }
  if (kilo || catalog) providers.push(kiloProvider(!kilo));
  for (const [id, prefix, pkg, entry] of community) {
    if (env[prefix + '_PLUGIN'] !== '1') continue;
    const key = prefix + '_API_KEY';
    const useAllowance = env[prefix + '_USE_ALLOWANCE'] === '1';
    const models = env[prefix + '_MODELS']?.split(',').map((s) => s.trim()).filter(Boolean);
    providers.push({
      id, kind: 'opencode', free: true, priority: 45, apiKeyEnv: env[key] ? key : undefined,
      models, quota: limits(env, prefix, 'UTC'),
      plugin: { package: pkg, provider: id, export: entry, mode: 'chat', useAllowance, settings: { free_only: true } },
    });
  }
  const nvidia = env.NVIDIA_TRIAL === '1' && env.NVIDIA_API_KEY;
  if (nvidia || catalog) {
    const models = env.NVIDIA_MODELS?.split(',').map((m) => m.trim()).filter(Boolean);
    providers.push({
      id: 'nvidia', baseURL: cloud.nvidia.baseURL,
      apiKeyEnv: nvidia ? 'NVIDIA_API_KEY' : undefined, catalogOnly: !nvidia, priority: 60,
      // The public feed often returns IDs only. Only supply an output
      // direction for the reviewed chat trials, not arbitrary user IDs.
      models: (models?.length ? models : nvidiaTrials).map(id =>
        nvidiaTrials.includes(id) ? { id, outputs: ['text'] } : id),
      free: true, discover: true,
      quota: limits(env, 'NVIDIA', cloud.nvidia.timeZone),
    });
  }

  // Some platforms expose paid and free tiers through the same endpoint.
  // Require an explicit account-specific model list and a budget.
  for (const [id, source] of Object.entries(allowances)) {
    const prefix = envPrefix(id);
    // The Ark API key alone says nothing about free-only mode on the account.
    if ((source.requiresTrial || Object.hasOwn(accountSources, id)) && env[prefix + '_TRIAL'] !== '1') continue;
    const apiKeyEnv = prefix + '_API_KEY';
    if (!env[apiKeyEnv]) continue;
    let models = env[prefix + '_MODELS']?.split(',').map((m) => m.trim()).filter(Boolean);
    if (id === 'gemini') {
      models = models?.length ? [...new Set(models.map(name => {
        const bare = name.replace(/^models\//, '');
        return googleModels.has(bare) ? bare : name;
      }))] : [...googleModels.keys()];
    }
    if (!models?.length) continue;
    const google = id === 'gemini' && models.every(name => googleModels.has(name));
    const single = google && models.length === 1 && googleModels.get(models[0]);
    let quota = limits(env, prefix, source.timeZone ?? 'Asia/Shanghai');
    if (single) {
      quota ??= { timeZone: source.timeZone };
      quota.dailyRequests ??= single.daily;
    }
    if (!quota && !google) {
      throw new GatewayError(`请为 ${id} 配置 ${prefix}_DAILY、_MONTHLY、_TOTAL 或 _EXPIRES_AT`, { code: 'invalid_config' });
    }
    if (id === 'gemini') models = models.map(name => {
      if (!googleModels.has(name)) return name;
      const gemma = name.startsWith('gemma-');
      return { id: name, inputs: gemma ? ['text'] : ['text', 'image'], outputs: ['text'],
        capabilities: gemma ? { tools: false, json: false } :
          { tools: true, json: true, code: !name.includes('lite'), reasoning: true } };
    });
    providers.push({ id, kind: 'allowance', baseURL: source.baseURL || env.TRIAL_BASE_URL, apiKeyEnv, quota,
      priority: google ? 15 : 50, requestsPerMinute: single?.rpm,
      // A grant covers metered models on one account only. Never silently
      // spend these new grants on auto or on another group's fallback.
      models: Object.hasOwn(accountSources, id) ? models.map(id => ({ id, directOnly: true, outputs: ['text'] })) : models });
  }
  const routing = {};
  if (env.TFM_AFFINITY) routing.affinity = env.TFM_AFFINITY;
  for (const [name, key] of [
    ['TFM_SESSION_TTL_MS', 'sessionTtlMs'], ['TFM_MAX_SESSIONS', 'maxSessions'],
    ['TFM_ROUTE_WAIT_MS', 'waitMs'], ['TFM_MAX_TOTAL_ATTEMPTS', 'maxTotalAttempts'],
  ]) {
    if (env[name]) routing[key] = Number(env[name]);
  }
  return { providers, routing, refreshIntervalMs: pricing.intervalMs, server: { host: '127.0.0.1', port: 3426 } };
}
