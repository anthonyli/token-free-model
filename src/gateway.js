import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionRoutes } from './affinity.js';
import { repeatedOpenCodeShell } from './cc-switch.js';
import { RouteOutcome, reportedUsage } from './route-outcome.js';
import { normalizeConfig } from './config.js';
import { loadWorkspace } from './workspace.js';
import { discoverModels } from './catalog.js';
import { checkPricePage } from './page-check.js';
import { freePlan, planFailure, stopFreePlan, syncFreeQuota } from './free-plans.js';
import { priceBlock, priceProblem, priceReport, recordPrices, expiredOffer } from './pricing.js';
import { agnesRequest, agnesVideoURL } from './agnes.js';
import { freeSources } from './free-sources.js';
import { bilibiliRequest } from './bilibili.js';
import { scaledownRequest, scaledownResponse } from './scaledown.js';
import { speechGrantRequest } from './speech-grants.js';
import { mossRequest, mossResponse } from './moss.js';
import { isMimo, mimoAudio, mimoRequest } from './mimo.js';
import { automatic, builtinRoutes, groupOrder } from './groups.js';
import { matchesBuiltinGroup } from './builtin-groups.js';
import { binaryType, invalidMedia, mediaRequest, mediaResponse, operationPath, operations, VideoJobs } from './media.js';
import { modelDetail } from './model-details.js';
import { classifyModel, isChatModel, isMediaModel } from './modalities.js';
import { nextDailyReset, QuotaStore } from './quota.js';
import { ProductUsage } from './product-usage.js';
import { SharedReservation } from './shared-budget.js';
import { isEntitled, isVerified } from './entitlements.js';
import { PluginHost, pluginModel } from './plugin-host.js';
import { GatewayError, invalid } from './errors.js';
import { parseSSE } from './sse.js';
import { normalizeRequest, convertResponse, convertStream, hasPrivateHistory } from './protocols.js';

const transientStatuses = new Set([401, 402, 403, 404, 408, 429]);
const quotaCodes = new Set(['insufficient_quota', 'quota_exceeded', 'quota_exhausted', 'insufficient_balance', 'insufficient_credits', 'credit_exhausted', 'resource_exhausted', 'billing_hard_limit_reached', 'free_quota_exceeded', 'setlimitexceeded']);
const policyCodes = new Set(['content_filter', 'content_policy_violation', 'policy_violation', 'safety_violation']);
const discoveryWaitMs = 1500;
const discoveryIntervalMs = 30_000;
// A serverless runtime may suspend background timers between requests.
const productCatalogMaxAgeMs = 60_000;

function noAvailableModel() {
  return new GatewayError('没有满足本次请求能力要求的免费模型', { status: 503, code: 'no_available_model' });
}

function capacityLimit(provider, state, now) {
  if (state.active >= provider.maxConcurrency) return { busy: true, retryAfterMs: 1000 };
  return minuteLimit(provider, state, now);
}

function minuteLimit(provider, state, now) {
  if (provider.requestsPerMinute > 0) {
    state.requests = state.requests.filter(at => at > now - 60_000);
    if (state.requests.length >= provider.requestsPerMinute) {
      return { retryAfterMs: Math.max(1, state.requests[0] + 60_000 - now) };
    }
  }
}

function errorStatus(value) {
  const status = Number(value);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502;
}

function retryAfter(header, fallback) {
  if (!header) return fallback;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 24 * 60 * 60 * 1000) : fallback;
}

function withinOffer(model) {
  return !model.expiresAt || Date.now() < Date.parse(model.expiresAt);
}

function auth(provider) {
  if (provider.id === 'scaledown' && provider.kind === 'curated' && provider.baseURL === freeSources.scaledown.baseURL) {
    return { 'x-api-key': provider.apiKey };
  }
  if (provider.id === 'bilibili' && provider.kind === 'curated') return { 'User-Agent': 'Index-Translate-Client/1.0' };
  // Dots uses an API-key header on its documented origin only.
  if (provider.id === 'dots' && provider.kind === 'curated' && provider.apiKey &&
      provider.baseURL === freeSources.dots?.baseURL) return { 'api-key': provider.apiKey };
  return provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {};
}

async function readBytes(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) throw new GatewayError('上游返回空响应', { status: 502, code: 'invalid_upstream_response', retryable: true });
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new GatewayError('上游响应超过大小限制', { status: 502, code: 'upstream_response_too_large', retryable: true });
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readJSON(response, limit) {
  const bytes = await readBytes(response, limit);
  try { return JSON.parse(bytes.toString('utf8')); }
  catch (cause) { throw new GatewayError('上游返回无效 JSON', { status: 502, code: 'invalid_upstream_response', retryable: true, cause }); }
}

function upstreamError(provider, status, payload, header, cooldownMs) {
  // Google's OpenAI endpoint may wrap an error (including quota details) in an array.
  if (provider.pricePolicy?.planModels && Array.isArray(payload) && payload.length === 1) payload = payload[0];
  const info = payload?.error ?? {};
  const codes = [info.code, info.type, info.status].filter((c) => typeof c === 'string').map((c) => c.toLowerCase());
  const plan = planFailure(provider, status, payload);
  const quota = plan === 'quota' || status === 402 || info.code === 402 || codes.some((c) => quotaCodes.has(c));
  const limited = status === 429 || info.code === 429 || codes.includes('rate_limit_exceeded');
  const policy = codes.some((c) => policyCodes.has(c));
  const retryable = !policy && (transientStatuses.has(status) || status >= 500 || quota || limited);
  let detail = !provider.plugin && !codes.includes('setlimitexceeded') && typeof info.message === 'string' ? info.message : '';
  if (provider.apiKey) detail = detail.replaceAll(provider.apiKey, '[已隐藏]');
  detail = detail.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[已隐藏]').replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]').slice(0, 300);
  const error = new GatewayError(`服务商 ${provider.id} 返回 HTTP ${status}${detail ? `：${detail}` : ''}`, {
    status: status === 401 || (status === 403 && !policy) ? 502 : status,
    code: quota ? 'upstream_quota_exhausted' : limited ? 'upstream_rate_limited' : 'upstream_error',
    retryable,
    retryAfterMs: retryable ? retryAfter(header, quota ? Math.max(cooldownMs, 60_000) : cooldownMs) : 0,
  });
  error.upstreamStatus = status;
  if (plan) error.planFailure = plan;
  error.retryAfterProvided = retryAfter(header, 0) > 0;
  return error;
}

function quotaFailure(error) {
  return error.code === 'upstream_quota_exhausted' || error.code === 'upstream_rate_limited';
}

function supports(entry, type) {
  if (type === 'text') return entry.chat;
  if (['lmstudio', 'ollama'].includes(entry.provider.kind) && type !== 'embedding') return false;
  return entry.media && entry.types.outputs.includes(type);
}

function requirements(body) {
  const parts = body.messages.flatMap((m) => Array.isArray(m.content) ? m.content : []);
  return {
    tools: Boolean(body.tools?.length || body.messages.some((m) => m.role === 'tool' || m.tool_calls?.length)),
    vision: parts.some((p) => p.type === 'image_url'),
    json: Boolean(body.response_format && body.response_format.type !== 'text'),
  };
}

function meaningful(chunk) {
  return chunk.choices?.some((choice) => {
    const d = choice.delta ?? {};
    return Boolean(d.content || d.reasoning_content || d.refusal || d.tool_calls?.length || choice.finish_reason);
  });
}

function cancelOnClose(iterator, cancel) {
  // 未启动的异步生成器执行 return() 不会进入 finally。
  return {
    next(value) { return iterator.next(value); },
    async return(value) { cancel(); return iterator.return ? iterator.return(value) : { value, done: true }; },
    async throw(error) { cancel(); if (iterator.throw) return iterator.throw(error); throw error; },
    cancel,
    [Symbol.asyncIterator]() { return this; },
  };
}

async function* chatChunks(response, provider, config, observeUsage) {
  const workBuddy = provider.plugin?.package === '@magpie-community/opencode-workbuddy-auth' &&
    ['workbuddy', 'workbuddy-ai'].includes(provider.plugin.provider);
  let finished = false;
  for await (const frame of parseSSE(response.body, { maxEventBytes: Math.min(config.maxResponseBytes, 1024 * 1024) })) {
    if (frame.data.trim() === '[DONE]') {
      finished = true;
      break;
    }
    let chunk;
    try { chunk = JSON.parse(frame.data); } catch {
      throw new GatewayError('上游返回无效的流式 JSON', { status: 502, code: 'invalid_upstream_response', retryable: true });
    }
    if (chunk?.usage) observeUsage(chunk.usage);
    if (chunk.error || planFailure(provider, 200, chunk)) {
      throw upstreamError(provider, errorStatus(chunk.error?.status), chunk, response.headers.get('retry-after'), config.cooldownMs);
    }
    if (!Array.isArray(chunk.choices)) {
      throw new GatewayError('上游流式响应缺少 choices', { status: 502, code: 'invalid_upstream_response', retryable: true });
    }
    // WorkBuddy sends "" on intermediate deltas. Keep requiring a real
    // terminal reason, and leave other providers' validation unchanged.
    if (workBuddy) {
      for (const choice of chunk.choices) {
        if (choice?.finish_reason === '') choice.finish_reason = null;
      }
    }
    if (chunk.choices.some((c) => c.finish_reason)) finished = true;
    yield chunk;
  }
  if (!finished) throw new GatewayError('上游流式回答意外中断', { status: 502, code: 'upstream_stream_interrupted', retryable: true });
}

export class Gateway {
  #builtinCache;

  constructor(input, { fetch: fetchImpl = globalThis.fetch, env = process.env, onEvent, allowEmptyProviders, sharedBudget } = {}) {
    if (input === undefined) ({ config: input, env } = loadWorkspace({ env }));
    this.config = normalizeConfig(input, env, { allowEmptyProviders });
    if (sharedBudget !== undefined && (!this.config.products.size || typeof sharedBudget?.reserve !== 'function' ||
        typeof sharedBudget?.release !== 'function')) {
      throw new GatewayError('sharedBudget 需要产品配置与 reserve、release 方法', { code: 'invalid_config' });
    }
    this.sharedBudget = sharedBudget;
    this.routes = new SessionRoutes(this.config.routing);
    this.videos = new VideoJobs();
    this.quotas = new QuotaStore(this.config.quotaFile);
    this.productUsage = new ProductUsage(this.config.quotaFile, !!sharedBudget);
    this.fetch = fetchImpl;
    this.onEvent = onEvent;
    this.entries = new Map();
    this.states = new Map();
    this.plugins = new Map();
    this.cooldowns = new Map();
    this.quotaFailures = new Map();
    this.modelCooldowns = new Map();
    this.activeRequests = new Set();
    this.refreshing = new Map();
    this.closed = false;
    for (const p of this.config.providers) this.initProvider(p);
  }

  initProvider(p) {
    if (p.plugin) this.plugins.set(p.id, new PluginHost(this.config.pluginDir, p));
    // Retain active leases across an edit. Their release callbacks still
    // belong to this channel, even if the credentials have changed.
    const state = this.states.get(p.id) ?? { active: 0, requests: [] };
    if (!state.provider || p.plugin || state.provider.apiKey !== p.apiKey || state.provider.baseURL !== p.baseURL) {
      state.account = Symbol(p.id);
      state.modelRequests = new Map();
    }
    Object.assign(state, { provider: p, refreshing: null, nextDiscovery: 0, models: [], modelTypes: [], modelDetails: [],
      freeQuota: undefined, freeQuotaCheck: undefined, checkingBalance: false,
      eligible: [], mediaModels: [], lastRefreshError: null, lastRefreshAt: undefined, priceStatus: undefined, authRejected: false });
    this.states.set(p.id, state);
    if (!p.discover) {
      state.modelTypes = p.models.map((m) => ({ id: m.id, ...classifyModel(m, { chat: true }) }));
      state.modelDetails = p.models.map(m => modelDetail(m, m.id));
      if (p.pricePolicy?.source === 'unavailable') {
        recordPrices(state, [], new Map(), undefined, p.pricePolicy.reason);
        return;
      }
      this.setModels(p, p.models.filter((m, i) => isChatModel(m, state.modelTypes[i], { chat: true })),
        p.models.filter((m, i) => m.free && isMediaModel(state.modelTypes[i])));
    }
  }

  replaceProvider(id, { providers, env, pluginChange = false }) {
    if (this.closed) throw invalid('网关已关闭');
    if (this.config.products.size) throw invalid('产品网关更换渠道或账号需要重新核实权益并重启');
    const previous = this.states.get(id)?.provider;
    const input = providers.find(p => p.id === id);
    const next = input && normalizeConfig({ providers: [input], pricing: this.config.pricing }, env).providers[0];
    for (const p of [previous, next]) {
      if (p && (p.local || !!p.plugin !== pluginChange || p.plugin?.mode === 'task')) throw invalid('该渠道不能在线修改');
    }
    // A renewed OAuth account can have identical provider settings. A new
    // worker must read that account, while the old one drains existing streams.
    if (!pluginChange && isDeepStrictEqual(previous, next)) return;
    if (previous?.plugin) {
      this.plugins.get(id).retire();
      this.plugins.delete(id);
    }

    // A new object invalidates late replies from any older discovery. Never
    // stop model requests that have already been sent, including streams.
    const updated = this.config.providers.filter(p => p.id !== id);
    if (next) {
      const order = providers.indexOf(input);
      const index = updated.findIndex(p => p.priority > next.priority ||
        (p.priority === next.priority && providers.findIndex(item => item.id === p.id) > order));
      updated.splice(index < 0 ? updated.length : index, 0, next);
    }
    this.config.providers = updated;
    this.#builtinCache = undefined;
    this.refreshing.delete(id);
    for (const [key, entry] of this.entries) {
      if (entry.provider.id === id) this.entries.delete(key);
    }
    if (!next || pluginChange || previous?.apiKey !== next.apiKey || previous?.baseURL !== next.baseURL ||
        previous?.freeKeyConfirmed !== next.freeKeyConfirmed) {
      this.cooldowns.delete(id);
      this.quotaFailures.delete(id);
      for (const key of this.quotaFailures.keys()) if (key.startsWith(id + '/')) this.quotaFailures.delete(key);
      for (const key of this.modelCooldowns.keys()) if (key.startsWith(id + '/')) this.modelCooldowns.delete(key);
    }
    if (!next) {
      this.states.delete(id);
      return;
    }
    this.initProvider(next);
    if (next.discover) return this.refreshModels(id);
  }

  setModels(provider, models, mediaModels = []) {
    this.#builtinCache = undefined;
    const state = this.states.get(provider.id);
    state.eligible = models;
    state.mediaModels = mediaModels;
    const types = new Map(state.modelTypes.map((m) => [m.id, m]));
    const details = new Map(state.modelDetails.map(m => [m.id, m]));
    for (const [key, value] of this.entries) if (value.provider.id === provider.id) this.entries.delete(key);
    if (provider.catalogOnly) return;
    const direct = new Set(provider.models.filter(m => m.directOnly).map(m => m.id));
    const chat = new Set(models.map(m => m.id));
    const media = new Set(mediaModels.map(m => m.id));
    for (const model of [...models, ...mediaModels]) {
      const { id } = model;
      const publicID = `${provider.id}/${id}`;
      this.entries.set(publicID, { ...model, budget: provider.modelBudgets?.get(id),
        directOnly: direct.has(id), types: types.get(id), details: details.get(id),
        provider, publicID, chat: chat.has(id), media: media.has(id) });
    }
  }

  setCatalogOnly(providerID, catalogOnly) {
    const provider = this.config.providers.find((p) => p.id === providerID);
    if (!provider || typeof catalogOnly !== 'boolean') throw invalid('无效的来源或目录模式');
    if (!catalogOnly && provider.catalogOnly && (!provider.discover || provider.kind === 'agnes' || provider.kind === 'curated')) {
      throw invalid('请先为该渠道配置账号并确认免费权益');
    }
    provider.catalogOnly = catalogOnly;
    const state = this.states.get(providerID);
    this.setModels(provider, state.eligible, state.mediaModels);
  }

  emit(event) {
    try { Promise.resolve(this.onEvent?.(event)).catch(() => {}); } catch {}
  }

  refreshModels(providerID) {
    if (this.closed) return Promise.reject(new GatewayError('网关已关闭', { status: 503, code: 'gateway_closed' }));
    if (this.refreshing.has(providerID)) return this.refreshing.get(providerID);
    const all = providerID === undefined;
    const providers = all ? this.config.providers : this.config.providers.filter((p) => p.id === providerID);
    if (!all && !providers.length) return Promise.reject(invalid('未知来源'));
    const refresh = async (provider, state) => {
      if (provider.pricePolicy?.source === 'unavailable') {
        return { provider: provider.id, ok: false, count: 0, error: provider.pricePolicy.reason };
      }
      if (!provider.discover) return { provider: provider.id, ok: true, count: provider.models.length };
      const checkedAt = Date.now();
      const problems = new Map();
      try {
        const signal = AbortSignal.timeout(this.config.modelListTimeoutMs);
        if (provider.plugin) {
          const rows = await this.plugins.get(provider.id).catalog(signal, checkedAt);
          if (this.states.get(provider.id)?.provider !== provider) return;
          state.models = rows.map((row) => row.id);
          state.modelDetails = rows.map(row => row.detail ?? modelDetail(row, row.id));
          state.modelTypes = rows.map(({ id, inputs, outputs }) => ({ id, inputs, outputs }));
          const byId = new Map(rows.map((row) => [row.id, row]));
          const ordered = provider.models.length ? provider.models.map((m) => byId.get(m.id)).filter(Boolean) : rows;
          const models = ordered.map(row => {
            const reason = priceProblem(provider.pricePolicy, row);
            if (reason) problems.set(row.id, { reason, outputs: row.outputs, candidate: row.free === true });
            const model = pluginModel(provider, row);
            if (model && reason) model.free = false;
            return model;
          }).filter(Boolean);
          recordPrices(state, models, problems, checkedAt);
          this.setModels(provider, models.filter(m => m.chat), models.filter(m => m.media && m.free));
          state.lastRefreshError = null;
          state.lastRefreshAt = Date.now();
          return { provider: provider.id, ok: true, count: rows.length };
        }
        const getJSON = async (url, body) => {
          const response = await this.fetch(url, {
            method: body ? 'POST' : 'GET',
            headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }), ...auth(provider) },
            ...((provider.pricePolicy || this.config.products.size) && { cache: 'no-store' }),
            body: body && JSON.stringify(body),
            redirect: 'error',
            signal,
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
          }
          return readJSON(response, this.config.maxResponseBytes);
        };
        let page;
        if (provider.pricePolicy?.source === 'page' || provider.pricePolicy?.evidence === 'agnesPage' || provider.pricePolicy?.requirePlan) {
          page = await checkPricePage(provider, this.fetch, signal, readBytes);
          if (this.states.get(provider.id)?.provider !== provider) return;
          if (freePlan(provider) && (page.ids.length || provider.freeKeyStop)) {
            if (!state.checkingBalance && (!state.active || !state.freeQuota)) await syncFreeQuota(state, this.fetch, signal, readJSON);
            if (this.states.get(provider.id)?.provider !== provider) return;
            if (state.freeQuota?.blocked) page = { ids: [], reason: state.freeQuota.summary };
          }
        }
        const { ids, models, mediaModels, modelTypes, modelDetails } = await discoverModels(provider, getJSON, problems, page);
        if (this.states.get(provider.id)?.provider !== provider) return;
        const reason = page && !models.length && !mediaModels.length && provider.models.length &&
          problems.get(provider.models[0].id)?.reason;
        const blocked = reason && provider.models.every(m => problems.get(m.id)?.reason === reason);
        recordPrices(state, [...models, ...mediaModels], problems, checkedAt, blocked ? reason : undefined);
        state.models = ids;
        state.modelTypes = modelTypes;
        state.modelDetails = modelDetails;
        state.lastRefreshError = null;
        state.lastRefreshAt = Date.now();
        this.setModels(provider, models, mediaModels);
        return { provider: provider.id, ok: true, count: ids.length };
      } catch (error) {
        if (this.states.get(provider.id)?.provider !== provider) return;
        const reason = /^HTTP \d{3}$/.test(error.message) ? error.message : error.name === 'TimeoutError' ? '超时'
          : provider.plugin ? '请检查插件安装、运行环境或授权' : '连接失败或返回格式异常';
        recordPrices(state, [], new Map(), undefined, '价格同步失败（' + reason + '），无法确认免费。');
        this.setModels(provider, []);
        state.lastRefreshError = `模型目录刷新失败（${reason}），暂停使用`;
        return { provider: provider.id, ok: false, count: state.models.length, error: state.lastRefreshError };
      }
    };
    // A retry and a full refresh share the provider's work, but finish independently.
    const pending = Promise.all(providers.map((provider) => {
      const state = this.states.get(provider.id);
      return state.refreshing ??= refresh(provider, state).finally(() => {
        if (state.provider === provider) state.refreshing = null;
      });
    })).finally(() => {
      if (this.refreshing.get(providerID) !== pending) return;
      this.refreshing.delete(providerID);
      this.emit(all ? { type: 'refreshed' } : { type: 'refreshed', provider: providerID });
    });
    this.refreshing.set(providerID, pending);
    return pending;
  }

  orderedEntries() {
    // Concurrent discovery may finish in any order. Preserve configured order
    // across refreshes, including providers with the same priority.
    const order = new Map(this.config.providers.map((p, i) => [p.id, i]));
    return [...this.entries.values()].sort((a, b) => order.get(a.provider.id) - order.get(b.provider.id));
  }

  // Discovery and provider edits invalidate this catalog. Quotas, concurrency
  // and cooldowns are checked per attempt, without changing group membership.
  #builtins() {
    const { groups, auto } = this.config;
    if (this.#builtinCache?.groups === groups && this.#builtinCache.auto === auto) return this.#builtinCache.routes;
    const eligible = entry => entry?.free && !entry.directOnly && entry.provider.plugin?.mode !== 'task' &&
      (entry.chat || entry.types.outputs.some(type => operations.has(type) && supports(entry, type)));
    const active = this.orderedEntries().filter(eligible);
    const pool = auto ? auto.map(id => this.entries.get(id)).filter(eligible) : active;
    const ids = entries => entries.map(entry => entry.publicID);
    const routes = [
      { id: 'auto', name: '智能路由', description: '按请求类型选择模型，失败时自动切换。', members: ids(pool) },
      { id: 'auto-local', name: '仅限本地', description: '只使用本地来源，不切换到云端。', members: ids(pool.filter(e => e.provider.local)) },
      ...builtinRoutes(this.config).map(route => ({
        ...route, members: ids(active.filter(e => supports(e, route.type) && matchesBuiltinGroup(route.match, e))),
      })),
    ];
    this.#builtinCache = { groups, auto, routes };
    return routes;
  }

  builtinGroups() {
    return this.#builtins().map(({ id, name, description, members }) =>
      ({ id, name, description, members: members.filter(key => this.#permitted(this.entries.get(key))) }));
  }

  #builtin(id) {
    return this.#builtins().find(route => route.id === id || route.alternate === id);
  }

  // HTTP resolves productId from the authenticated Key. Embedded SDK callers
  // supply it from trusted server-side configuration, never from the payload.
  #identity(productId, clientId = 'sdk') {
    if (!this.config.products.size && productId === undefined) return { clientId };
    const product = this.config.products.get(productId);
    if (!product) throw new GatewayError('请指定已配置的产品', { status: 403, code: 'product_required' });
    if (typeof clientId !== 'string' || !clientId || clientId.length > 256) throw invalid('clientId 无效');
    return { product, clientId: createHash('sha256').update(JSON.stringify([product.id, clientId])).digest('hex') };
  }

  #permitted(entry, product) {
    if (!entry || !withinOffer(entry) || priceBlock(this.states.get(entry.provider.id))) return false;
    if (!product) return true;
    if (!product.allowed.get(entry.provider.id)?.has(entry.id)) return false;
    const state = this.states.get(entry.provider.id);
    return state?.provider === entry.provider && !state.lastRefreshError && !state.authRejected && isEntitled(entry);
  }

  #stale(provider) {
    if (!provider.discover) return false;
    const age = Date.now() - this.states.get(provider.id).lastRefreshAt;
    return !(age >= 0 && age < productCatalogMaxAgeMs);
  }

  async #renewCatalog(provider, signal) {
    const cancel = new AbortController();
    try {
      await Promise.race([
        this.refreshModels(provider.id),
        delay(this.config.modelListTimeoutMs, undefined, { signal: AbortSignal.any([signal, cancel.signal]) }),
      ]);
    } finally {
      cancel.abort();
      signal.throwIfAborted();
    }
  }

  // An authorization failure invalidates the account's review for products
  // even when the server's public catalog still lists the model as free.
  #checkAuthFailure(provider, error, model) {
    const state = this.states.get(provider.id);
    if (error.planFailure === 'quota' && provider.modelBudgets && error.upstreamStatus !== 402) {
      const budget = this.entries.get(model)?.budget;
      if (budget && state?.provider.apiKey === provider.apiKey) {
        const until = nextDailyReset(budget.quota.timeZone);
        this.modelCooldowns.set(model, until);
        try {
          if (!this.sharedBudget) this.quotas.exhaustDaily(budget.quotaGroup, budget.quota);
        } catch {
          this.emit({ type: 'quota_persist_failed', provider: provider.id, model });
        }
      }
      return;
    }
    if (error.planFailure) {
      // A rate-limit edit can replace the provider while an old request
      // is running. An exhaustion signal still applies to that same account.
      if (state?.provider.apiKey === provider.apiKey && state.provider.baseURL === provider.baseURL) {
        stopFreePlan(state, error.planFailure);
      }
      return;
    }
    if (state?.provider !== provider) return;
    if (error.upstreamStatus !== 401 && !(error.upstreamStatus === 403 && error.retryable) &&
        error.code !== 'plugin_login_required') return;
    state.authRejected = true;
  }

  async productModels(product, type, signal = new AbortController().signal) {
    if (type !== 'text' && !operations.has(type)) throw invalid('未知的模型类型');
    const now = Date.now();
    const pending = [];
    for (const [id, models] of product.allowed) {
      const state = this.states.get(id);
      const p = state.provider;
      if (p.catalogOnly || state.authRejected || p.plugin?.mode === 'task' || !this.#stale(p) ||
          !Array.from(models).some(model => isVerified(p, model, now))) continue;
      if (!state.refreshing && state.nextDiscovery > now) continue;
      state.nextDiscovery = now + discoveryIntervalMs;
      pending.push(this.#renewCatalog(p, signal));
    }
    await Promise.all(pending);
    return this.models(product.groups, type, product);
  }

  models(allowedGroups, type = 'text', product) {
    if (type !== 'text' && !operations.has(type)) throw invalid('未知的模型类型');
    const alias = (id) => ({ id, object: 'model', created: 0, owned_by: 'gateway', input_modalities: ['text'], output_modalities: [type] });
    const data = [alias('auto')];
    const visible = id => {
      const entry = this.entries.get(id);
      return this.#permitted(entry, product) && (!product || !this.#stale(entry.provider));
    };
    if (!allowedGroups && (product ? this.#builtin('auto-local').members.some(visible) :
      this.config.providers.some(p => p.local))) data.push(alias('auto-local'));
    const names = allowedGroups?.map(id => 'group/' + id) ?? [
      ...this.#builtins().filter(route => route.type).map(route => route.id),
      ...Object.keys(this.config.groups).map(id => 'group/' + id),
    ];
    for (const name of names) {
      const route = this.#builtin(name);
      if (route && (route.type !== type || !route.members.some(visible))) continue;
      if (!route && product && !allowedGroups && !this.config.groups[name.slice(6)]?.some(visible)) continue;
      const item = alias(name);
      if (route?.match === 'group/vision') {
        item.input_modalities.push('image');
        item.capabilities = { vision: true };
      }
      data.push(item);
    }
    if (!allowedGroups) {
      for (const e of this.orderedEntries()) {
        if (!e.free || !supports(e, type) || !visible(e.publicID)) continue;
        data.push({
          id: e.publicID, object: 'model', created: 0, owned_by: e.provider.id, capabilities: { ...e.capabilities },
          input_modalities: [...e.types.inputs], output_modalities: [...e.types.outputs],
        });
      }
    }
    return { object: 'list', data };
  }

  sources() {
    return this.config.providers.map(p => {
      const state = this.states.get(p.id);
      const priceStatus = priceReport(state);
      const visible = m => m.free && withinOffer(m) && !priceStatus?.reason;
      return {
        provider: p.id,
        ...(priceStatus && { priceStatus }),
        ...(state.freeQuota && { freeQuota: { ...state.freeQuota } }),
        kind: p.kind,
        plugin: p.plugin && { package: p.plugin.package, provider: p.plugin.provider, mode: p.plugin.mode },
        catalogOnly: p.catalogOnly,
        ...((p.kind === 'allowance' || p.plugin?.useAllowance || p.id === 'nvidia' ||
          (p.kind === 'curated' && freeSources[p.id]?.credit)) && { allowance: true }),
        ...(p.models.some(m => m.directOnly) && { directOnly: p.models.filter(m => m.directOnly).map(m => m.id) }),
        catalogModels: p.catalogOnly ? [...new Set([...state.eligible, ...state.mediaModels]
          .filter(visible).map(m => m.id))] : undefined,
        enabledModels: p.catalogOnly ? [] : state.eligible.filter(visible).map((m) => m.id),
        mediaModels: p.catalogOnly ? [] : state.mediaModels.filter(visible).map(m => m.id),
        modelDetails: state.modelDetails.map(detail => ({ ...detail })),
        quotaGroup: p.quotaGroup,
        quota: p.quota && (this.sharedBudget ? { shared: true } : this.quotas.status(p.quotaGroup, p.quota)),
        ...(p.modelBudgets && { modelQuotas: Object.fromEntries([...p.modelBudgets].map(([id, budget]) => {
          const now = Date.now();
          const history = state.modelRequests.get(id);
          const limit = history && minuteLimit(budget, history, now);
          const until = Math.max(this.modelCooldowns.get(p.id + '/' + id) ?? 0, now + (limit?.retryAfterMs ?? 0));
          return [id, { daily: budget.quota.dailyRequests, rpm: budget.requestsPerMinute,
            ...(this.sharedBudget ? { shared: true } : this.quotas.status(budget.quotaGroup, budget.quota, now)),
            cooldownUntil: until > now ? until : null }];
        })) }),
        discoveredModels: [...state.models],
        modelTypes: state.modelTypes.map(({ id, inputs, outputs }) => ({ id, inputs: [...inputs], outputs: [...outputs] })),
        refreshError: state.lastRefreshError,
        cooldownUntil: this.cooldowns.get(p.quotaGroup) ?? null,
      };
    });
  }

  // Catalog reads are shared across requests. Aborting one waiter must not
  // cancel another caller's discovery or a manual refresh in the desktop.
  async #discoverRoute(model, type, members, exhausted, signal, discovery, product) {
    const builtin = this.#builtin(model);
    if (discovery.waitMs <= 0 || (builtin?.type && builtin.type !== type)) return;
    const scope = members ?? (model === 'auto' || model === 'auto-local' ? this.config.auto : undefined);
    const sources = scope && new Set(Array.from(scope, id => id.split('/', 1)[0]));
    const now = Date.now();
    const pending = [];
    for (const p of this.config.providers) {
      if (!p.discover || p.catalogOnly || p.plugin?.mode === 'task' || discovery.checked.has(p.id)) continue;
      if (p.models.length && p.models.every(m => m.directOnly)) continue;
      if (model === 'auto-local' && !p.local || sources && !sources.has(p.id)) continue;
      if (product && (this.states.get(p.id).authRejected ||
          !Array.from(product.allowed.get(p.id) ?? []).some(id => isVerified(p, id, now)))) continue;
      if (!p.free && !p.plugin && !p.models.some(m => m.free)) continue;
      if (exhausted.has(p.quotaGroup) || this.cooldowns.get(p.quotaGroup) > now) continue;
      if (!this.sharedBudget && p.quota && !this.quotas.status(p.quotaGroup, p.quota, now).allowed) continue;
      const state = this.states.get(p.id);
      if (capacityLimit(p, state, now)) continue;
      discovery.checked.add(p.id);
      if (state.refreshing) pending.push(state.refreshing);
      else if (state.nextDiscovery <= now) {
        state.nextDiscovery = now + discoveryIntervalMs;
        pending.push(this.refreshModels(p.id));
      }
    }
    if (!pending.length) return;
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled(pending),
        delay(discovery.waitMs, undefined, { signal: AbortSignal.any([signal, timer.signal]) }),
      ]);
    } finally {
      timer.abort();
      discovery.waitMs -= Date.now() - now;
      signal.throwIfAborted();
    }
  }

  candidates(body, type = 'text') {
    const { entries } = this.#selection(body, type);
    if (!entries.length) throw noAvailableModel();
    return entries;
  }

  #selection(body, type, product) {
    const asked = body.model;
    if (typeof asked !== 'string' || !asked.trim()) throw invalid('model 必须是 auto、group/分组名或具体模型 ID');
    const auto = automatic(asked) && !this.entries.has(asked);
    let entries, members, groupedIDs;
    if (auto) {
      const builtin = this.#builtin(asked);
      if (builtin) {
        // Never widen a capability-specific route into the general pool.
        if (asked.startsWith('group/')) members = builtin.members;
        entries = builtin.type && builtin.type !== type ? [] : builtin.members.map(id => this.entries.get(id));
      } else {
        const id = asked.slice(6);
        if (!Object.hasOwn(this.config.groups, id)) {
          throw new GatewayError('未找到指定路由分组', { status: 404, code: 'model_not_found' });
        }
        members = this.config.groups[id];
        groupedIDs = new Set(Object.values(this.config.groups).flat());
        entries = groupOrder(members, this.orderedEntries(), groupedIDs)
          .filter(entry => !entry.directOnly && entry.provider.plugin?.mode !== 'task');
      }
    } else {
      let entry = this.entries.get(asked);
      if (product && !this.#permitted(entry, product)) {
        throw new GatewayError('当前产品未获准使用该模型或免费权益已失效', { status: 403, code: 'model_not_enabled' });
      }
      const slash = asked.indexOf('/');
      const state = slash > 0 && this.states.get(asked.slice(0, slash));
      if (state && state.provider.pricePolicy && !state.provider.catalogOnly) {
        const reason = priceBlock(state) || state.priceStatus?.disabled.find(m => m.id === asked.slice(slash + 1))?.reason;
        if (reason) throw new GatewayError('模型已停用，' + reason, entry && !entry.free
          ? { status: 403, code: 'model_not_enabled' } : { status: 404, code: 'model_not_found' });
      }
      if (entry && !supports(entry, type)) throw new GatewayError('模型不支持此接口', { status: 404, code: 'model_not_found' });
      if (!entry) {
        const matches = [...this.entries.values()].filter((e) => e.id === asked && supports(e, type));
        if (matches.length > 1) throw invalid('模型名不唯一，请使用 服务商/模型ID');
        entry = matches[0];
      }
      if (!entry) throw new GatewayError('未找到指定模型，请从 /v1/models 选择', { status: 404, code: 'model_not_found' });
      const reason = priceBlock(this.states.get(entry.provider.id)) || (!withinOffer(entry) && expiredOffer);
      if (reason) throw new GatewayError('模型已停用，' + reason, { status: 404, code: 'model_not_found' });
      if (entry.provider.plugin?.mode === 'task' && asked !== entry.publicID) throw invalid('任务插件必须明确指定 服务商/模型ID');
      if (!entry.free) throw new GatewayError('该模型未被配置为可使用的免费来源', { status: 403, code: 'model_not_enabled' });
      entries = [entry];
    }
    const needs = type === 'text' ? requirements(body) : {};
    entries = entries.filter((e) => e.free && this.#permitted(e, product) && supports(e, type) &&
      Object.entries(needs).every(([feature, required]) => !required || e.capabilities[feature] !== false));
    return { entries, auto, members, groupedIDs };
  }

  acquire(entry) {
    const now = Date.now();
    const p = entry.provider;
    const state = this.states.get(p.id);
    const rest = Math.max(this.cooldowns.get(p.quotaGroup) ?? 0, this.modelCooldowns.get(entry.publicID) ?? 0) - now;
    if (rest > 0) return { retryAfterMs: rest };
    const limited = capacityLimit(p, state, now);
    if (limited) return limited;
    const budget = entry.budget;
    let history;
    if (budget) {
      history = state.modelRequests.get(entry.id) ?? { requests: [] };
      state.modelRequests.set(entry.id, history);
      const limit = minuteLimit(budget, history, now);
      if (limit) return limit;
      if (!this.sharedBudget) {
        if (p.quota) {
          const cap = this.quotas.status(p.quotaGroup, p.quota, now);
          if (!cap.allowed) return { retryAfterMs: cap.retryAfterMs, reason: cap.reason };
        }
        const usage = this.quotas.reserve(budget.quotaGroup, budget.quota, now);
        if (!usage.allowed) return { retryAfterMs: usage.retryAfterMs, reason: usage.reason, modelOnly: true };
      }
    }
    if (p.quota && !this.sharedBudget) {
      const budget = this.quotas.reserve(p.quotaGroup, p.quota, now);
      if (!budget.allowed) return { retryAfterMs: budget.retryAfterMs, reason: budget.reason };
    }
    state.active++;
    history?.requests.push(now);
    if (p.requestsPerMinute > 0) state.requests.push(now);
    let released = false;
    return { release() { if (!released) { released = true; state.active--; } } };
  }

  coolDown(provider, model, failure) {
    if (this.states.get(provider.id)?.provider !== provider) return 0;
    const perModel = this.entries.get(model)?.budget && quotaFailure(failure) && failure.upstreamStatus !== 402;
    const group = perModel ? model : provider.quotaGroup;
    const shared = !perModel && ([401, 402, 403, 429].includes(failure.upstreamStatus)
      || quotaFailure(failure) || failure.code === 'upstream_connection_error' || failure.code === 'plugin_unavailable');
    const store = shared ? this.cooldowns : this.modelCooldowns;
    const key = shared ? group : model;
    const now = Date.now();
    let rest = failure.retryAfterMs || this.config.cooldownMs;
    // A model in Google's catalog may be unavailable to this project.
    if (provider.modelBudgets && failure.upstreamStatus === 404) rest = Math.max(rest, 3_600_000);
    if (failure.code === 'upstream_quota_exhausted' && !failure.retryAfterProvided) {
      // Repeated quota refusals without a reset hint should not probe every minute.
      const streak = Math.min((this.quotaFailures.get(group) ?? 0) + 1, 7);
      this.quotaFailures.set(group, streak);
      rest = Math.min(3_600_000, rest * 2 ** (streak - 1));
    }
    const until = Math.max(store.get(key) ?? 0, now + rest);
    store.set(key, until);
    return until - now;
  }

  async request(protocol, input, { signal, sessionId, clientId: caller, allowedGroups, productId, ccSwitch = false, openCode = false, onAttempt, onUsage } = {}) {
    if (this.closed) throw new GatewayError('网关已关闭', { status: 503, code: 'gateway_closed' });
    const { product, clientId } = this.#identity(productId, caller);
    if (product?.groups) allowedGroups = product.groups;
    for (const field of ['models', 'fallbacks', 'provider', 'route', 'api_key', 'apiKey', 'base_url', 'baseURL', 'extra_body',
      'product', 'productId', 'entitlements', 'allowedGroups', 'clientId']) {
      if (input && Object.hasOwn(input, field)) throw invalid(`${field} 只能由宿主配置，不能在模型请求中覆盖`);
    }
    const type = operations.has(protocol) ? protocol : 'text';
    const toolNames = ccSwitch && protocol === 'responses' ? new Map() : undefined;
    const body = type === 'text' ? normalizeRequest(protocol, input, { ccSwitch, toolNames }) : mediaRequest(type, input);
    const requestedModel = body.model;
    // Keep the imported ID stable for replies, but use the live target for
    // selection, session affinity and discovery. Never silently fall back to auto.
    if (ccSwitch && !allowedGroups && type === 'text' && requestedModel.startsWith('tf-ccswitch-')) {
      const app = requestedModel.slice('tf-ccswitch-'.length);
      const target = this.ccSwitchRoutes?.[app];
      if (typeof target !== 'string' || (!automatic(target) && !this.entries.has(target))) {
        throw new GatewayError('请在 TF 的应用接入中为 CC Switch 重新选择分组或模型', { status: 404, code: 'model_not_found' });
      }
      body.model = target;
    }
    if (allowedGroups) {
      if (requestedModel === 'auto') body.model = 'group/' + allowedGroups[0];
      else if (!allowedGroups.some(id => 'group/' + id === requestedModel)) {
        throw new GatewayError('当前网关 Key 未授权此模型或分组', { status: 403, code: 'model_not_enabled' });
      }
    }
    try { JSON.stringify(body); } catch { throw invalid('请求必须能序列化为 JSON，不能包含循环引用或 BigInt'); }
    const selection = this.#selection(body, type, product);
    const { auto, members, groupedIDs } = selection;
    let { entries } = selection;
    if (!auto && !entries.length) throw noAvailableModel();
    // An affinity hint cannot prove which concurrent turn produced a signature.
    if (auto && type === 'text' && hasPrivateHistory(body.messages)) {
      throw invalid('签名或加密的历史不能自动换源，请指定原服务商和模型');
    }
    if (this.activeRequests.size >= this.config.maxConcurrency) {
      throw new GatewayError('网关当前并发已满', { status: 429, code: 'gateway_busy', retryAfterMs: 1000 });
    }
    const beginRoute = (candidates, ids) => this.routes.begin(body, candidates, sessionId, clientId,
      { automatic: auto, type, members: ids, groupedIDs });
    let route = beginRoute(entries, members);
    const { routing } = this.config;
    const maxSends = routing.maxTotalAttempts ?? (route ? 2 : Infinity);
    const root = new AbortController();
    const deadline = Date.now() + this.config.requestTimeoutMs;
    const requestID = randomUUID();
    const shared = this.sharedBudget && new SharedReservation(this.sharedBudget, product, requestID, this.config.requestTimeoutMs, root.signal);
    let usageLease, releasing;
    const userAbort = () => root.abort(new GatewayError('请求已取消', { status: 499, code: 'request_cancelled' }));
    if (signal?.aborted) userAbort();
    else signal?.addEventListener('abort', userAbort, { once: true });
    const timeout = setTimeout(() => root.abort(new GatewayError('请求超过总时限', { status: 504, code: 'request_timeout' })), this.config.requestTimeoutMs);
    timeout.unref?.();
    this.activeRequests.add(root);
    let finalized = false;
    let currentRelease = null;
    const cleanup = (error) => {
      if (finalized) return releasing;
      finalized = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', userAbort);
      this.activeRequests.delete(root);
      route?.release?.();
      currentRelease?.();
      usageLease?.finish(root.signal.reason ?? error);
      releasing = shared?.release();
      return releasing;
    };
    root.signal.addEventListener('abort', () => cleanup(root.signal.reason), { once: true });
    const checkAbort = () => { if (root.signal.aborted) throw root.signal.reason; };
    let attempts = 0;
    let failures = 0;
    let waitLeft = routing.waitMs;
    let retriedLimit = false;
    const discovery = { checked: new Set(), waitMs: discoveryWaitMs };
    // Each scope gets one chance to recover before leaving it. The last
    // scope covers all sources allowed by the route, including auto-local.
    const scopes = groupedIDs ? [new Set(members), groupedIDs, undefined] : [undefined];
    const exhausted = new Set();
    let earliest = Infinity;
    try {
      checkAbort();
      if (shared) await this.productUsage.reserveShared(product, shared);
      checkAbort();
      if (product) usageLease = this.productUsage.begin(product);
      for (let i = 0; ; i++) {
        checkAbort();
        if (failures >= this.config.maxAttempts || attempts >= maxSends) break;
        const entry = entries[i];
        const outside = entry && scopes[0] && entry !== route?.preferred && !scopes[0].has(entry.publicID);
        if (auto && scopes.length && (!entry || outside)) {
          await this.#discoverRoute(body.model, type, scopes.shift(), exhausted, root.signal, discovery, product);
          checkAbort();
          // A concurrent request may have finished refreshing the catalog
          // while this one was awaiting inference, even if we did no I/O.
          const fresh = this.#selection(body, type, product);
          if (!fresh.auto || !!groupedIDs !== !!fresh.groupedIDs) throw noAvailableModel();
          const visited = entries.slice(0, i);
          const seen = new Set(visited.map(e => e.publicID));
          const remaining = fresh.entries.filter(e => !seen.has(e.publicID));
          if (members && !isDeepStrictEqual(members, fresh.members)) {
            route?.release?.();
            route = beginRoute(remaining, fresh.members);
          } else {
            route?.reorder?.(remaining);
          }
          entries = visited.concat(remaining);
          // A missing group can skip multiple scopes. Reevaluate in order
          // even if this scope had no dynamic providers.
          i--;
          continue;
        }
        if (!entry) break;
        // Re-check catalog eligibility and use the current key after a
        // capacity wait, provider edit or concurrent refresh.
        if (product && this.#stale(entry.provider)) {
          discovery.checked.add(entry.provider.id);
          await this.#renewCatalog(entry.provider, root.signal);
          if (this.#stale(entry.provider)) continue;
        }
        const current = this.entries.get(entry.publicID);
        if (!current?.free || !this.#permitted(current, product)) continue;
        const provider = current.provider;
        if (exhausted.has(provider.quotaGroup) || exhausted.has(current.publicID)) continue;
        if (current !== entry && !this.#selection(body, type, product).entries.includes(current)) continue;
        if (ccSwitch && protocol === 'chat' && provider.kind === 'openrouter' &&
            (requestedModel === 'tf-ccswitch-opencode' || openCode) && repeatedOpenCodeShell(body)) {
          throw new GatewayError('TF 已停止本轮请求。OpenCode 连续 3 次执行相同的 Shell 命令且结果相同。请发送新消息说明下一步，或换个模型。', {
            status: 400, code: 'repeated_shell_call',
          });
        }
        const moss = provider.kind === 'curated' && provider.id === 'moss';
        const speechGrant = type === 'audio' && speechGrantRequest(provider, { ...body, model: current.id });
        const visualRequest = moss && mossRequest({ ...body, model: current.id });
        const translation = provider.kind === 'curated' && provider.id === 'bilibili' &&
          bilibiliRequest({ ...body, model: current.id });
        const scaledown = provider.kind === 'curated' && provider.id === 'scaledown'
          ? scaledownRequest({ ...body, model: current.id }) : undefined;
        const state = this.states.get(provider.id);
        const account = state.account;
        const subscription = freePlan(provider)?.lookup === 'subscription';
        if (subscription) {
          // Serialize this account's character checks, and reject oversized
          // requests before reserving any local budget or sending speech.
          if (state.active || state.checkingBalance) {
            throw new GatewayError('正在核对或使用免费字符额度，请稍后重试', { status: 429, code: 'gateway_busy' });
          }
          state.checkingBalance = true;
          let quota;
          try {
            const signal = AbortSignal.any([root.signal, AbortSignal.timeout(this.config.modelListTimeoutMs)]);
            quota = await syncFreeQuota(state, this.fetch, signal, readJSON);
          } finally {
            if (state.provider === provider) state.checkingBalance = false;
          }
          checkAbort();
          if (!quota || state.provider !== provider || !this.#permitted(current, product)) {
            throw new GatewayError(quota?.summary || '免费资格发生变化，已暂停', { status: 403, code: 'model_not_enabled' });
          }
          if (body.input.length > quota.remaining) {
            throw new GatewayError('本次文本长度超过剩余免费字符额度，请缩短文本', { status: 429, code: 'insufficient_free_quota' });
          }
        }
        usageLease?.assertActive();
        const lease = this.acquire(current);
        if (!lease.release) {
          if (entry === route?.preferred && !lease.reason && waitLeft > 0) {
            // Never reserve quota or occupy a provider slot while waiting.
            const ms = lease.busy ? Math.min(25, waitLeft) : Math.ceil(lease.retryAfterMs);
            if (ms > 0 && ms <= waitLeft && Date.now() + ms < deadline) {
              waitLeft -= ms;
              try { await delay(ms, undefined, { signal: root.signal }); }
              catch (error) { checkAbort(); throw error; }
              i--;
              continue;
            }
          }
          if (lease.retryAfterMs) earliest = Math.min(earliest, lease.retryAfterMs);
          if (lease.reason) {
            exhausted.add(lease.modelOnly ? current.publicID : provider.quotaGroup);
            this.emit({ type: 'quota_skipped', requestID, provider: provider.id, model: current.publicID, reason: lease.reason });
          }
          continue;
        }
        currentRelease = lease.release;
        if (shared && current.budget && !await shared.upstream(current.budget)) {
          exhausted.add(current.publicID);
          currentRelease();
          currentRelease = null;
          continue;
        }
        if (shared && provider.quota && !await shared.upstream(provider)) exhausted.add(provider.quotaGroup);
        const latest = this.entries.get(entry.publicID);
        if (exhausted.has(provider.quotaGroup) || !this.#permitted(latest, product) || (product && this.#stale(provider)) ||
            (latest !== current && (latest?.provider !== provider || !this.#selection(body, type, product).entries.includes(latest)))) {
          currentRelease();
          currentRelease = null;
          continue;
        }
        usageLease?.attempt(provider.id, current.id);
        attempts++;
        const attempt = new AbortController();
        const abortAttempt = () => attempt.abort(root.signal.reason);
        root.signal.addEventListener('abort', abortAttempt, { once: true });
        let firstTimer;
        const attemptTimer = setTimeout(() => attempt.abort(new GatewayError(`服务商 ${provider.id} 响应超时`, { status: 504, code: 'upstream_timeout', retryable: true })), this.config.attemptTimeoutMs);
        attemptTimer.unref?.();
        if (body.stream) {
          firstTimer = setTimeout(() => attempt.abort(new GatewayError(`服务商 ${provider.id} 首内容超时`, { status: 504, code: 'upstream_timeout', retryable: true })), this.config.firstTokenTimeoutMs);
          firstTimer.unref?.();
        }
        const dispose = () => {
          clearTimeout(firstTimer);
          clearTimeout(attemptTimer);
          root.signal.removeEventListener('abort', abortAttempt);
          lease.release();
          if (currentRelease === lease.release) currentRelease = null;
        };
        const meta = { requestID, provider: provider.id, model: entry.publicID, requestedModel, attempts };
        // Reporting must never interrupt a leased attempt.
        if (onAttempt) {
          try { Promise.resolve(onAttempt(meta.model, attempts)).catch(() => {}); } catch {}
        }
        this.emit({ type: 'attempt', ...meta, attempt: attempts });
        const outcome = route?.commit && type === 'text' ? new RouteOutcome() : undefined;
        let usage;
        // Stream frames may repeat cumulative counts or report each side separately.
        const observeUsage = (raw) => {
          const counters = reportedUsage(raw);
          if (!counters) return;
          usage = { ...usage, ...counters };
          if (onUsage) {
            try { Promise.resolve(onUsage(usage.inputTokens, usage.outputTokens)).catch(() => {}); } catch {}
          }
        };
        const complete = () => {
          checkAbort();
          if (this.states.get(provider.id)?.provider !== provider) return;
          this.quotaFailures.delete(provider.quotaGroup);
          if (current.budget) this.quotaFailures.delete(current.publicID);
          if (type !== 'text' || outcome?.complete()) route?.commit?.(entry.publicID);
          this.emit({ type: 'completed', ...meta, usage });
        };
        try {
          const outgoing = { ...body, model: entry.id };
          const speech = type === 'audio' && isMimo(provider);
          const kolors = provider.kind === 'curated' && provider.id === 'siliconflow-free' && type === 'image';
          let payload = outgoing;
          if (speechGrant) payload = speechGrant.body;
          else if (moss) payload = visualRequest;
          else if (translation) payload = translation;
          else if (scaledown) payload = scaledown.body;
          else if (speech) payload = mimoRequest(outgoing);
          else if (provider.kind === 'agnes') payload = agnesRequest(type, outgoing);
          else if (kolors) {
            const { size, n, ...params } = outgoing;
            payload = params;
            if (size != null) payload.image_size = size;
            if (n != null) payload.batch_size = n;
          }
          const path = moss ? '/responses' : operationPath(speech ? 'text' : type, provider);
          const response = provider.plugin
            ? await this.plugins.get(provider.id).request(payload, requestID, attempt.signal, route?.pluginId(provider), type, undefined, product)
            : await this.fetch(speechGrant?.url ?? scaledown?.url ?? provider.baseURL + path, {
              method: 'POST',
              headers: speechGrant ? speechGrant.headers : { 'Content-Type': 'application/json', Accept: body.stream ? 'text/event-stream' : type === 'audio' ? 'audio/*, application/octet-stream, application/json' : 'application/json', ...auth(provider) },
              body: JSON.stringify(payload),
              redirect: 'error',
              signal: attempt.signal,
            });
          if (!response.ok) {
            let errorBody;
            try { errorBody = await readJSON(response, this.config.maxResponseBytes); } catch { checkAbort(); }
            observeUsage(errorBody?.usage);
            throw upstreamError(provider, response.status, errorBody, response.headers.get('retry-after'), this.config.cooldownMs);
          }
          if (!body.stream) {
            const contentType = type === 'audio' && !speech && binaryType(response, 'audio');
            if (contentType) {
              const bytes = await readBytes(response, this.config.maxResponseBytes);
              if (!bytes.length) throw invalidMedia();
              if (subscription && state.provider === provider) {
                await syncFreeQuota(state, this.fetch, AbortSignal.timeout(this.config.modelListTimeoutMs), readJSON);
              }
              complete();
              dispose();
              await cleanup();
              return { ...meta, bytes, contentType };
            }
            let reply = await readJSON(response, this.config.maxResponseBytes);
            observeUsage(reply?.usage);
            if (reply?.error || planFailure(provider, 200, reply)) {
              throw upstreamError(provider, errorStatus(reply.error?.status), reply, response.headers.get('retry-after'), this.config.cooldownMs);
            }
            if (moss) reply = mossResponse(reply);
            if (scaledown) reply = scaledownResponse(current.id, reply);
            if (moss || scaledown) observeUsage(reply?.usage);
            if (kolors && Array.isArray(reply?.images)) reply = { ...reply, data: reply.images };
            if (type !== 'text') {
              if (!speech && !mediaResponse(type, reply)) throw invalidMedia();
              const data = type === 'video'
                ? this.videos.register(reply, provider.id, clientId, account, entry.id, provider.kind === 'agnes') : reply;
              const result = speech ? mimoAudio(reply, payload.audio.format) : { data };
              complete();
              dispose();
              await cleanup();
              return { ...meta, ...result };
            }
            if (!Array.isArray(reply?.choices) || !reply.choices[0]?.message) {
              throw new GatewayError('上游响应缺少有效回答', { status: 502, code: 'invalid_upstream_response', retryable: true });
            }
            checkAbort();
            dispose();
            const data = convertResponse(protocol, reply, { model: requestedModel, toolNames });
            outcome?.observe(reply);
            complete();
            await cleanup();
            return { ...meta, data };
          }
          if (!response.headers.get('content-type')?.includes('text/event-stream')) {
            // Some providers send a JSON quota denial with HTTP 200 instead
            // of opening a stream. Handle it before the generic SSE error.
            if (freePlan(provider)) {
              let reply;
              try { reply = await readJSON(response, Math.min(this.config.maxResponseBytes, 256 * 1024)); } catch { checkAbort(); }
              if (planFailure(provider, 200, reply)) {
                throw upstreamError(provider, errorStatus(reply.error?.status), reply, response.headers.get('retry-after'), this.config.cooldownMs);
              }
            } else await response.body?.cancel();
            throw new GatewayError('上游未返回 SSE 响应', { status: 502, code: 'invalid_upstream_response', retryable: true });
          }
          const iterator = chatChunks(response, provider, this.config, observeUsage)[Symbol.asyncIterator]();
          const prefix = [];
          let bytes = 0;
          for (;;) {
            const next = await iterator.next();
            if (next.done) throw new GatewayError('上游未返回任何有效内容', { status: 502, code: 'empty_upstream_response', retryable: true });
            prefix.push(next.value);
            bytes += Buffer.byteLength(JSON.stringify(next.value));
            if (meaningful(next.value)) break;
            if (prefix.length > 64 || bytes > 256 * 1024) {
              throw new GatewayError('上游连续返回无内容事件', { status: 502, code: 'invalid_upstream_response', retryable: true });
            }
          }
          clearTimeout(firstTimer);
          clearTimeout(attemptTimer);
          checkAbort();
          const chunks = async function* () {
            try {
              for (const chunk of prefix) { outcome?.observe(chunk); yield chunk; }
              for (;;) {
                const next = await iterator.next();
                if (next.done) break;
                outcome?.observe(next.value);
                yield next.value;
              }
            } finally {
              attempt.abort();
              await iterator.return?.();
            }
          };
          const converted = convertStream(protocol, chunks(), { model: requestedModel, toolNames });
          let cancelled = false;
          const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            if (!finalized) root.abort(new GatewayError('请求已取消', { status: 499, code: 'request_cancelled' }));
            attempt.abort();
            dispose();
            cleanup();
            Promise.resolve(iterator.return?.()).catch(() => {});
          };
          const events = cancelOnClose(this.finishStream(converted, { root, attempt, dispose, cleanup, meta, provider, complete, usageLease }), cancel);
          return { ...meta, events, cancel, signal: root.signal };
        } catch (error) {
          attempt.abort();
          dispose();
          const failure = error instanceof GatewayError ? error : attempt.signal.reason instanceof GatewayError ? attempt.signal.reason
            : new GatewayError(`服务商 ${provider.id} 连接失败`, { status: 502, code: 'upstream_connection_error', retryable: true, cause: error });
          this.#checkAuthFailure(provider, failure, entry.publicID);
          checkAbort();
          usageLease?.attemptFailed(failure);
          this.emit({ type: 'attempt_failed', ...meta, usage, code: failure.code, status: failure.status });
          if (!failure.retryable) throw failure;
          const rest = this.coolDown(provider, entry.publicID, failure);
          // Only a short, explicit throttle can retry a pinned route. A real
          // quota refusal skips the whole group, even with a short retry hint.
          if (entry === route?.preferred && !retriedLimit && attempts < maxSends &&
              failure.code === 'upstream_rate_limited' && failure.retryAfterProvided &&
              rest <= waitLeft && Date.now() + rest < deadline) {
            retriedLimit = true;
            i--;
            continue;
          }
          // An exhausted group should not consume the retry allowance of a
          // different account. Each group can be tried at most once for quota.
          if (quotaFailure(failure)) exhausted.add(current.budget && failure.upstreamStatus !== 402 ? current.publicID : provider.quotaGroup);
          else failures++;
          earliest = Math.min(earliest, rest);
          if (!auto) throw failure;
        }
      }
      checkAbort();
      if (!attempts && !exhausted.size && !Number.isFinite(earliest) &&
          (!entries.length || (product && entries.every(e => !this.#permitted(this.entries.get(e.publicID), product))))) {
        if (product) throw new GatewayError('该产品没有符合权限、免费权益和任务要求的可用模型', { status: 503, code: 'no_available_model' });
        throw noAvailableModel();
      }
      if (exhausted.size && !failures) {
        throw new GatewayError('当前免费额度已用尽、受限或不可用，暂无可切换的来源', {
          status: 429, code: 'quota_exhausted', retryAfterMs: Number.isFinite(earliest) ? earliest : 0,
        });
      }
      throw new GatewayError(attempts ? '所有候选免费模型均未成功回答' : '候选模型正在冷却、限流或处理其他请求', {
        status: attempts ? 503 : 429,
        code: attempts ? 'all_upstreams_unavailable' : 'all_upstreams_busy',
        retryAfterMs: Number.isFinite(earliest) ? earliest : 1000,
      });
    } catch (error) {
      await cleanup(error);
      if (error instanceof GatewayError) error.attempts = attempts;
      throw error;
    }
  }

  async *finishStream(converted, { root, attempt, dispose, cleanup, meta, provider, complete, usageLease }) {
    try {
      for await (const event of converted) {
        if (root.signal.aborted) throw root.signal.reason;
        yield event;
      }
      complete();
    } catch (error) {
      this.#checkAuthFailure(provider, error, meta.model);
      usageLease?.attemptFailed(root.signal.reason ?? error);
      await cleanup(error);
      this.emit({ type: 'stream_failed', ...meta, code: error.code ?? 'upstream_stream_interrupted' });
      if (root.signal.aborted) throw root.signal.reason;
      if (error.retryable || error.code === 'upstream_stream_incomplete' || !(error instanceof GatewayError)) {
        this.coolDown(provider, meta.model, error);
      }
      throw error;
    } finally {
      attempt.abort();
      dispose();
      await cleanup();
    }
  }

  async videoResult(id, { content = false, index, clientId: caller, signal, productId } = {}) {
    const { product, clientId } = this.#identity(productId, caller);
    const job = this.videos.lookup(id, clientId);
    const state = this.states.get(job.providerID);
    const provider = state?.provider;
    if (state?.account !== job.account) throw new GatewayError('视频任务不存在或已过期', { status: 404, code: 'video_not_found' });
    if (!provider || provider.catalogOnly || this.closed) throw new GatewayError('视频任务来源不可用', { status: 503, code: 'provider_unavailable' });
    let entry = this.entries.get(provider.id + '/' + job.modelID);
    if ((product || provider.pricePolicy) && (!this.#permitted(entry, product) || !supports(entry, 'video'))) {
      throw new GatewayError('视频任务来源授权或免费权益已失效', { status: 403, code: 'model_not_enabled' });
    }
    if (index != null && (!content || !/^\d{1,3}$/.test(index))) throw invalid('无效的视频序号');
    if (job.videoID && content) throw invalid('Agnes 视频完成后，请从任务查询结果的 url 获取视频');
    if (this.activeRequests.size >= this.config.maxConcurrency) {
      throw new GatewayError('网关当前并发已满', { status: 429, code: 'gateway_busy' });
    }
    let lease, failure, usageLease;
    const root = new AbortController();
    this.activeRequests.add(root);
    const stop = AbortSignal.any([root.signal, AbortSignal.timeout(this.config.attemptTimeoutMs), ...(signal ? [signal] : [])]);
    const shared = this.sharedBudget && new SharedReservation(this.sharedBudget, product, randomUUID(), this.config.attemptTimeoutMs, stop);
    try {
      stop.throwIfAborted();
      if (product && this.#stale(provider)) {
        await this.#renewCatalog(provider, stop);
        entry = this.entries.get(entry.publicID);
        if (this.#stale(provider) || !this.#permitted(entry, product) || !supports(entry, 'video')) {
          throw new GatewayError('视频任务来源授权或免费权益已失效', { status: 403, code: 'model_not_enabled' });
        }
      }
      if (shared) await this.productUsage.reserveShared(product, shared);
      stop.throwIfAborted();
      if (product) usageLease = this.productUsage.begin(product);
      if (usageLease) {
        usageLease.assertActive();
        lease = this.acquire(entry);
        if (!lease.release) throw new GatewayError('视频任务来源额度不足或繁忙', {
          status: 429, code: lease.reason ? 'quota_exhausted' : 'all_upstreams_busy', retryAfterMs: lease.retryAfterMs,
        });
        if (shared && provider.quota && !await shared.upstream(provider)) {
          throw new GatewayError('视频任务来源额度已耗尽', { status: 429, code: 'quota_exhausted' });
        }
        if (!this.#permitted(entry, product) || this.#stale(provider) || this.entries.get(entry.publicID) !== entry) {
          throw new GatewayError('视频任务来源已变更', { status: 403, code: 'model_not_enabled' });
        }
        usageLease.attempt(provider.id, entry.id);
      }
      const path = '/videos/' + encodeURIComponent(job.upstreamID) + (content ? '/content' : '') + (index != null ? '?index=' + index : '');
      const response = provider.plugin
        ? await this.plugins.get(provider.id).request({ model: job.modelID }, randomUUID(), stop, undefined, 'video',
          { id: job.upstreamID, content, index }, product)
        : await this.fetch(job.videoID ? agnesVideoURL(provider, job) : provider.baseURL + path,
          { headers: auth(provider), redirect: 'error', signal: stop });
      if (!response.ok) {
        await response.body?.cancel();
        throw upstreamError(provider, response.status, {}, response.headers.get('retry-after'), this.config.cooldownMs);
      }
      if (content) {
        const contentType = binaryType(response, 'video');
        if (!contentType) { await response.body?.cancel(); throw invalidMedia(); }
        return { bytes: await readBytes(response, this.config.maxResponseBytes), contentType };
      }
      const reply = await readJSON(response, this.config.maxResponseBytes);
      if (!reply || typeof reply !== 'object' || (reply.id && reply.id !== job.upstreamID)) throw invalidMedia();
      return { data: this.videos.present(id, reply) };
    } catch (error) {
      failure = error;
      if (lease?.release) usageLease.attemptFailed(error);
      this.#checkAuthFailure(provider, error);
      throw error;
    } finally {
      lease?.release?.();
      usageLease?.finish(failure);
      this.activeRequests.delete(root);
      await shared?.release();
    }
  }

  async call(protocol, body, options) {
    const result = await this.request(protocol, body, options);
    if (!result.events) return result.bytes ?? result.data;
    const iterator = async function* () {
      try {
        for await (const event of result.events) if (event.data !== '[DONE]') yield event.data;
      } finally { result.cancel(); }
    };
    return cancelOnClose(iterator(), result.cancel);
  }

  chatCompletions(body, options) { return this.call('chat', body, options); }
  responses(body, options) { return this.call('responses', body, options); }
  messages(body, options) { return this.call('messages', body, options); }

  close() {
    this.closed = true;
    this.routes.clear();
    this.videos.clear();
    this.quotas.close();
    clearInterval(this.refreshTimer);
    for (const request of this.activeRequests) request.abort(new GatewayError('网关正在关闭', { status: 503, code: 'gateway_closed' }));
    this.productUsage.close();
    for (const plugin of this.plugins.values()) plugin.close();
  }
}

export async function createGateway(config, options) {
  const gateway = new Gateway(config, options);
  await gateway.refreshModels();
  if (gateway.config.refreshIntervalMs > 0) {
    gateway.refreshTimer = setInterval(() => gateway.refreshModels().catch(() => {}), gateway.config.refreshIntervalMs);
    gateway.refreshTimer.unref();
  }
  return gateway;
}
