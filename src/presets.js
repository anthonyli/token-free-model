import agnes from '../examples/agnes.config.json' with { type: 'json' };
import { GatewayError } from './errors.js';

const cloud = {
  openrouter: { kind: 'openrouter', baseURL: 'https://openrouter.ai/api/v1' },
  kilo: { kind: 'kilo', baseURL: 'https://ai-gateway.kilo.ai/api/v1' },
};

// The NVIDIA catalog includes embeddings and guard models with no price
// field. Only include chat endpoints listed as free trials on build.nvidia.com.
const nvidiaTrials = [
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'nvidia/nemotron-3.5-bolt-e4b',
];

function limits(env, prefix, zone) {
  const quota = { timeZone: env[prefix + '_TIME_ZONE'] || zone };
  for (const [suffix, field] of [['DAILY', 'dailyRequests'], ['MONTHLY', 'monthlyRequests'], ['TOTAL', 'totalRequests']]) {
    if (env[prefix + '_' + suffix]) quota[field] = Number(env[prefix + '_' + suffix]);
  }
  if (env[prefix + '_EXPIRES_AT']) quota.expiresAt = env[prefix + '_EXPIRES_AT'];
  return Object.keys(quota).length > 1 ? quota : undefined;
}

const accounts = [
  ['ark', 'https://ark.cn-beijing.volces.com/api/v3', 'Asia/Shanghai'],
  ['groq', 'https://api.groq.com/openai/v1', 'UTC'],
  ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'America/Los_Angeles'],
  ['siliconflow', 'https://api.siliconflow.cn/v1', 'Asia/Shanghai'],
  ['modelscope', 'https://api-inference.modelscope.cn/v1', 'Asia/Shanghai'],
  ['trial', null, 'UTC'],
];

// Explicit opt-in. No package downloads or account imports at startup.
export const community = [
  ['workbuddy', 'WORKBUDDY', '@magpie-community/opencode-workbuddy-auth', 'WorkBuddyAuthPlugin'],
  ['workbuddy-ai', 'WORKBUDDY_AI', '@magpie-community/opencode-workbuddy-auth', 'WorkBuddyAIAuthPlugin'],
  ['cline', 'CLINE', '@magpie-community/opencode-cline-auth', 'ClinePlugin'],
];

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
  local('ollama', env.OLLAMA_BASE_URL || (probeLocal && 'http://127.0.0.1:11434/v1'));
  local('lmstudio', env.LMSTUDIO_BASE_URL || (probeLocal && 'http://127.0.0.1:1234/v1'));

  if (env.AGNES_API_KEY) providers.push({ ...agnes.providers[0], priority: 20 });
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
      plugin: { package: pkg, provider: id, export: entry, mode: 'chat', useAllowance, settings: { free_only: !useAllowance } },
    });
  }
  const nvidia = env.NVIDIA_TRIAL === '1' && env.NVIDIA_API_KEY;
  if (nvidia || catalog) {
    const models = env.NVIDIA_MODELS?.split(',').map((m) => m.trim()).filter(Boolean);
    providers.push({
      id: 'nvidia', baseURL: 'https://integrate.api.nvidia.com/v1',
      apiKeyEnv: nvidia ? 'NVIDIA_API_KEY' : undefined, catalogOnly: !nvidia, priority: 60,
      models: models?.length ? models : nvidiaTrials, free: true, discover: true,
      quota: limits(env, 'NVIDIA', 'UTC'),
    });
  }

  // Some platforms expose paid and free tiers through the same endpoint.
  // Require an explicit account-specific model list and a budget.
  for (const [id, url, zone] of accounts) {
    const prefix = id.toUpperCase();
    // The Ark API key alone says nothing about free-only mode on the account.
    if (id === 'ark' && env.ARK_TRIAL !== '1') continue;
    const apiKeyEnv = prefix + '_API_KEY';
    if (!env[apiKeyEnv]) continue;
    const models = env[prefix + '_MODELS']?.split(',').map((m) => m.trim()).filter(Boolean);
    if (!models?.length) continue;
    const quota = limits(env, prefix, zone);
    if (!quota) {
      throw new GatewayError(`请为 ${id} 配置 ${prefix}_DAILY、_MONTHLY、_TOTAL 或 _EXPIRES_AT`, { code: 'invalid_config' });
    }
    providers.push({ id, kind: 'allowance', baseURL: url || env.TRIAL_BASE_URL, apiKeyEnv, models, quota, priority: 50 });
  }
  const routing = {};
  if (env.TFM_AFFINITY) routing.affinity = env.TFM_AFFINITY;
  for (const [name, key] of [
    ['TFM_SESSION_TTL_MS', 'sessionTtlMs'], ['TFM_MAX_SESSIONS', 'maxSessions'],
    ['TFM_ROUTE_WAIT_MS', 'waitMs'], ['TFM_MAX_TOTAL_ATTEMPTS', 'maxTotalAttempts'],
  ]) {
    if (env[name]) routing[key] = Number(env[name]);
  }
  return { providers, routing, refreshIntervalMs: 600_000, server: { host: '127.0.0.1', port: 3426 } };
}
