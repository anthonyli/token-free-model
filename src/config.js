import { GatewayError } from './errors.js';
import { builtinRoutes, normalizeGroups } from './groups.js';
import { isDeepStrictEqual } from 'node:util';
import { normalizeQuota } from './quota.js';
import { normalizeEntitlements, noConflictingCharges } from './entitlements.js';
import { freeSources, validateFreeSource } from './free-sources.js';
import { configureFreeKey } from './free-keys.js';
import { googleModels, isGeminiAccount, providerPresets } from './channel-presets.js';
import { normalizePricing, pricePolicy, pricing } from './pricing.js';
import { pluginRoot, validatePackage } from './plugin-packages.js';
import { resolve } from 'node:path';

const localKinds = new Set(['ollama', 'lmstudio', 'local']);

export function normalizePlugin(value) {
  if (!value || typeof value !== 'object') bad('opencode 来源必须提供 plugin');
  validatePackage(value.package);
  if (typeof value.provider !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(value.provider)) bad('plugin.provider 无效');
  if (value.export !== undefined && (typeof value.export !== 'string' || !/^[\w$]+$/.test(value.export))) bad('plugin.export 无效');
  if (value.runtime !== undefined && !['node', 'bun'].includes(value.runtime)) bad('plugin.runtime 应为 node 或 bun');
  if (value.anonymous !== undefined && typeof value.anonymous !== 'boolean') bad('plugin.anonymous 必须是布尔值');
  if (value.useAllowance !== undefined && typeof value.useAllowance !== 'boolean') bad('plugin.useAllowance 必须是布尔值');
  if (!['chat', 'task'].includes(value.mode)) bad('请明确设置 plugin.mode 为 chat 或 task');
  if (value.mode === 'chat' && /^doubao-work(?:-|$)/.test(value.provider)) bad('豆包工作需使用 task 模式');
  if (value.settings !== undefined && (!value.settings || typeof value.settings !== 'object' || Array.isArray(value.settings))) bad('plugin.settings 必须是对象');
  return { package: value.package, provider: value.provider, mode: value.mode, runtime: value.runtime,
    export: value.export, anonymous: value.anonymous === true, useAllowance: value.useAllowance === true, settings: value.settings };
}

function bad(message) {
  throw new GatewayError(message, { status: 500, code: 'invalid_config' });
}

function integer(value, fallback, name, min = 1, max = 3_600_000) {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < min || n > max) bad(`${name} 的值无效`);
  return n;
}

function routingOptions(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('routing 必须是对象');
  const fields = ['affinity', 'sessionTtlMs', 'maxSessions', 'maxTotalAttempts', 'waitMs'];
  if (Object.keys(value).some((key) => !fields.includes(key))) bad('routing 存在未知设置');
  const affinity = value.affinity ?? 'session';
  if (!['session', 'turn', 'off'].includes(affinity)) bad('routing.affinity 应为 session、turn 或 off');
  return {
    affinity,
    sessionTtlMs: integer(value.sessionTtlMs, 3_600_000, 'routing.sessionTtlMs', 1, 86_400_000),
    maxSessions: integer(value.maxSessions, 4096, 'routing.maxSessions', 1, 100_000),
    waitMs: integer(value.waitMs, 1200, 'routing.waitMs', 0, 30_000),
    // Unidentified callers keep the legacy failover budget unless explicitly capped.
    maxTotalAttempts: value.maxTotalAttempts === undefined ? undefined
      : integer(value.maxTotalAttempts, undefined, 'routing.maxTotalAttempts', 1, 100),
  };
}

function capabilities(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('capabilities 必须是对象');
  for (const key of ['tools', 'vision', 'json']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') bad(`capabilities.${key} 必须是布尔值`);
  }
  return { ...value };
}

// Product policies are indexed by environment variable name, never by the
// secret. A model may be temporarily absent from a dynamic catalog.
function normalizeProducts(server, providers, groups) {
  const { products: value, keyGroups = {}, apiKeyEnvs } = server ?? {};
  const products = new Map();
  if (!keyGroups || typeof keyGroups !== 'object' || Array.isArray(keyGroups)) bad('server.keyGroups 必须是对象');
  if ((apiKeyEnvs || Object.keys(keyGroups).length) && value === undefined) bad('请为每把产品 Key 配置 server.products');
  if (value === undefined) return products;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length) {
    bad('server.products 必须是非空产品配置');
  }
  const providerIDs = new Set(providers.map(p => p.id));
  const groupIDs = new Set(Object.keys(groups));
  for (const route of builtinRoutes({ providers, groups })) {
    groupIDs.add(route.id.slice(6));
    groupIDs.add(route.alternate.slice(6));
  }
  for (const [name, names] of Object.entries(keyGroups)) {
    if (!Object.hasOwn(value, name) || !Array.isArray(names) || !names.length || names.some(id => !groupIDs.has(id))) {
      bad('server.keyGroups 需要已配置的产品和有效的分组名');
    }
  }
  for (const [id, options] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id) || !options || typeof options !== 'object' ||
        Object.keys(options).some(k => !['models', 'quota', 'maxConcurrency'].includes(k))) {
      bad('server.products 的密钥变量名或配置字段无效');
    }
    const { models, quota, maxConcurrency } = options;
    if (!Array.isArray(models) || !models.length) bad('产品必须指定允许的完整 渠道/模型ID');
    const allowed = new Map();
    for (const model of models) {
      if (typeof model !== 'string' || !/^[a-z0-9._-]+\/[^\r\n*]{1,512}$/.test(model) || model.trim() !== model) {
        bad('产品 models 只接受完整 渠道/模型ID，不支持通配符');
      }
      const name = model.split('/', 1)[0];
      if (!providerIDs.has(name) || name === 'group') bad('产品 models 只能引用已配置的实际渠道');
      if (!allowed.has(name)) allowed.set(name, new Set());
      allowed.get(name).add(model.slice(name.length + 1));
    }
    const names = Object.hasOwn(keyGroups, id) ? [...new Set(keyGroups[id])] : undefined;
    products.set(id, { id, allowed, groups: names, quota: normalizeQuota(quota),
      maxConcurrency: maxConcurrency === undefined ? undefined : integer(maxConcurrency, 0, '产品 maxConcurrency', 1, 10_000) });
  }
  return products;
}

export function normalizeConfig(input, env = process.env, { allowEmptyProviders = false } = {}) {
  if (!input || !Array.isArray(input.providers) || (!allowEmptyProviders && !input.providers.length)) bad('至少需要一个 providers 配置');
  const seen = new Set();
  const prices = normalizePricing(input.pricing === undefined ? pricing : input.pricing);
  const quotas = new Map();
  if (input.pluginDir !== undefined && (typeof input.pluginDir !== 'string' || !input.pluginDir.trim())) bad('pluginDir 无效');
  const providers = input.providers.map((p) => {
    if (!p || typeof p.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(p.id) || seen.has(p.id)) {
      bad('服务商 id 必须唯一，并使用小写字母、数字、点、横线或下划线');
    }
    seen.add(p.id);
    const kind = p.kind ?? 'openai';
    const plugin = kind === 'opencode' ? normalizePlugin(p.plugin) : undefined;
    if (p.plugin && !plugin) bad('插件需要设置 kind 为 opencode');
    if (plugin && (p.baseURL !== undefined || p.baseURLEnv !== undefined || p.discover === false)) bad('插件自行提供 API 地址和模型目录');
    if (plugin?.anonymous && (p.apiKey || p.apiKeyEnv)) bad('匿名插件不能配置密钥');
    const local = localKinds.has(kind);
    const priced = ['openrouter', 'kilo'].includes(kind);
    const curated = kind === 'agnes' || kind === 'curated';
    if (!plugin && !local && !priced && !curated && !['openai', 'allowance'].includes(kind)) bad(`服务商 ${p.id} 的 kind 无效`);
    let base;
    try { if (!plugin) base = new URL(p.baseURL ?? env[p.baseURLEnv]); } catch { bad(`服务商 ${p.id} 缺少有效的 baseURL`); }
    if (base && (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)) {
      bad(`服务商 ${p.id} 的 baseURL 必须是无凭据、查询参数和片段的 HTTP(S) 地址`);
    }
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base?.hostname);
    if (local && !loopback) bad(`本地服务 ${p.id} 只能使用回环地址`);
    if (local && !/\/v1\/?$/.test(base.pathname)) bad(`本地服务 ${p.id} 的地址需以 /v1 结尾`);
    if ((local || priced) && p.discover === false) bad(`${kind} 需要启用模型发现`);
    const apiKey = p.apiKey ?? (p.apiKeyEnv ? env[p.apiKeyEnv] : undefined);
    if (p.apiKeyEnv && !apiKey) bad(`服务商 ${p.id} 所需的环境变量 ${p.apiKeyEnv} 未设置`);
    if (apiKey !== undefined && (typeof apiKey !== 'string' || /[\r\n]/.test(apiKey))) bad(`服务商 ${p.id} 的密钥格式无效`);
    if (p.free !== undefined && typeof p.free !== 'boolean') bad(`服务商 ${p.id} 的 free 必须是布尔值`);
    if (p.discover !== undefined && typeof p.discover !== 'boolean') bad(`服务商 ${p.id} 的 discover 必须是布尔值`);
    if (p.catalogOnly !== undefined && typeof p.catalogOnly !== 'boolean') bad(`服务商 ${p.id} 的 catalogOnly 必须是布尔值`);
    if (p.quotaGroup !== undefined && (typeof p.quotaGroup !== 'string' || !p.quotaGroup || p.quotaGroup.length > 128)) bad(`服务商 ${p.id} 的 quotaGroup 无效`);
    if (p.models !== undefined && !Array.isArray(p.models)) bad(`服务商 ${p.id} 的 models 必须是数组`);
    if (curated && !p.models?.length) bad(`服务商 ${p.id} 需要明确的模型名单`);
    if (curated && (p.free !== true || !noConflictingCharges(p))) bad(`服务商 ${p.id} 需明确免费且无收费冲突`);
    const quotaGroup = p.quotaGroup ?? p.id;
    const quota = normalizeQuota(p.quota);
    if (quota) {
      const previous = quotas.get(quotaGroup);
      if (previous && !isDeepStrictEqual(previous, quota)) bad(`额度组 ${quotaGroup} 不能配置不同的额度`);
      quotas.set(quotaGroup, quota);
    }
    const google = isGeminiAccount(p) && p.models?.length > 1 &&
      p.models.every(m => googleModels.has(m?.id ?? m));
    if (kind === 'allowance' && (!p.models?.length || (!quota && !google))) bad(`额度来源 ${p.id} 需要指定模型和额度限制`);
    if (plugin?.useAllowance && (!p.models?.length || !quota || !(quota.totalRequests || quota.monthlyRequests || quota.dailyRequests))) {
      bad('使用插件账号额度必须明确指定 models 和 quota 请求次数上限');
    }
    const free = p.free ?? (local || priced || kind === 'allowance');
    const inherited = capabilities(p.capabilities);
    const modelIDs = new Set();
    const models = (p.models ?? []).map((value) => {
      const m = typeof value === 'string' ? { id: value } : value;
      if (!m || typeof m.id !== 'string' || !m.id.trim() || m.id.length > 512 || /[\r\n]/.test(m.id) || modelIDs.has(m.id)) {
        bad(`服务商 ${p.id} 的模型 id 无效或重复`);
      }
      modelIDs.add(m.id);
      if (m.free !== undefined && typeof m.free !== 'boolean') bad(`服务商 ${p.id} 的模型 free 必须是布尔值`);
      if (m.directOnly !== undefined && typeof m.directOnly !== 'boolean') bad('directOnly 必须是布尔值');
      const modalities = m.directOnly ? { directOnly: true } : {};
      if (curated && m.expiresAt !== undefined) modalities.expiresAt = m.expiresAt;
      for (const field of ['inputs', 'outputs']) {
        if (m[field] === undefined) continue;
        if (!Array.isArray(m[field]) || !m[field].length || m[field].some(v =>
          !['text', 'image', 'video', 'audio', 'embedding', 'rerank'].includes(v))) bad(`模型 ${field} 无效`);
        modalities[field] = [...new Set(m[field])];
      }
      if (curated && (!modalities.outputs || !noConflictingCharges(m))) bad(`服务商 ${p.id} 的名单需指定输出类型且不含计费项`);
      return { id: m.id, free: m.free ?? free, capabilities: { ...inherited, ...capabilities(m.capabilities) }, ...modalities,
        ...(p.entitlements && !noConflictingCharges(m) && { productEligible: false }) };
    });
    const provider = {
      id: p.id,
      kind,
      plugin,
      catalogOnly: p.catalogOnly === true,
      local,
      loopback,
      baseURL: base?.href.replace(/\/+$/, ''),
      apiKey,
      free,
      capabilities: inherited,
      models,
      discover: p.discover,
      priority: integer(p.priority, local ? 10 : 100, `${p.id}.priority`, 0, 100_000),
      maxConcurrency: integer(p.maxConcurrency, plugin?.mode === 'task' ? 1 : 2, `${p.id}.maxConcurrency`, 1, plugin?.mode === 'task' ? 1 : 1000),
      requestsPerMinute: integer(p.requestsPerMinute, 0, `${p.id}.requestsPerMinute`, 0, 100_000),
      quotaGroup,
    };
    if (curated) provider.discover = validateFreeSource(provider);
    else provider.discover ??= local || priced || !!plugin || p.models === undefined;
    // Public page previews work without a credential. A preview can never
    // send a request to the generation endpoint or be promoted in-place.
    if (!provider.catalogOnly || provider.discover || kind === 'curated') {
      const policy = pricePolicy(provider, prices);
      if (policy && (!provider.catalogOnly || provider.discover || policy.source === 'page')) {
        provider.pricePolicy = policy;
        provider.discover = policy.source !== 'unavailable';
        // An extra price feed cannot replace the account's own plan check.
        if (kind === 'curated' && freeSources[p.id].credit && policy.source !== 'unavailable') policy.requirePlan = true;
        if (isGeminiAccount(provider) && policy.source === 'catalog') {
          const reviewed = models.filter(m => googleModels.has(m.id));
          if (reviewed.length) {
            policy.requirePlan = true;
            policy.planModels = new Set(reviewed.map(m => m.id));
            if (models.length > 1) {
              provider.modelBudgets = new Map(reviewed.map(({ id }) => {
                const { daily, rpm } = googleModels.get(id);
                // Reuse the original Helium bucket after upgrading a desktop workspace.
                const group = id === 'gemini-helium' && !quota ? quotaGroup : quotaGroup + '/' + id;
                return [id, { quotaGroup: group, requestsPerMinute: rpm,
                  quota: { dailyRequests: daily, timeZone: providerPresets.accounts.gemini.timeZone } }];
              }));
            }
          }
        }
        if (policy.evidence === 'agnesPage' || policy.requirePlan || isGeminiAccount(provider)) configureFreeKey(provider, p);
      }
    }
    provider.entitlements = normalizeEntitlements(p.entitlements, provider);
    return provider;
  });
  for (const provider of providers) provider.quota = quotas.get(provider.quotaGroup);
  if (input.quotaFile !== undefined && (typeof input.quotaFile !== 'string' || !input.quotaFile.trim() || input.quotaFile === ':memory:')) {
    bad('quotaFile 必须是磁盘上的文件路径');
  }
  if (input.auto !== undefined && (!Array.isArray(input.auto) || input.auto.some((x) => typeof x !== 'string' || !x || x === 'auto'))) {
    bad('auto 必须是具体模型 id 的数组');
  }
  const groups = normalizeGroups(input.groups);
  if (seen.has('group') && Object.keys(groups).length) bad('使用分组时请将名为 group 的渠道改名');
  return {
    providers: providers.sort((a, b) => a.priority - b.priority),
    products: normalizeProducts(input.server, providers, groups),
    groups,
    routing: routingOptions(input.routing),
    quotaFile: input.quotaFile,
    pluginDir: input.pluginDir ? resolve(input.pluginDir) : pluginRoot(env),
    auto: input.auto ? [...new Set(input.auto)] : undefined,
    requestTimeoutMs: integer(input.requestTimeoutMs, 180_000, 'requestTimeoutMs'),
    attemptTimeoutMs: integer(input.attemptTimeoutMs, 60_000, 'attemptTimeoutMs'),
    firstTokenTimeoutMs: integer(input.firstTokenTimeoutMs, 30_000, 'firstTokenTimeoutMs'),
    modelListTimeoutMs: integer(input.modelListTimeoutMs, 10_000, 'modelListTimeoutMs'),
    cooldownMs: integer(input.cooldownMs, 30_000, 'cooldownMs'),
    maxAttempts: integer(input.maxAttempts, 3, 'maxAttempts', 1, 100),
    maxConcurrency: integer(input.maxConcurrency, 20, 'maxConcurrency', 1, 10_000),
    maxResponseBytes: integer(input.maxResponseBytes, 8 * 1024 * 1024, 'maxResponseBytes', 1024, 64 * 1024 * 1024),
    pricing: prices,
    refreshIntervalMs: Math.min(integer(input.refreshIntervalMs, 0, 'refreshIntervalMs', 0) || prices.intervalMs, prices.intervalMs),
    server: input.server ?? {},
  };
}
