import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionRoutes } from './affinity.js';
import { RouteOutcome, reportedUsage } from './route-outcome.js';
import { normalizeConfig } from './config.js';
import { discoverModels } from './catalog.js';
import { classifyModel, isChatModel } from './modalities.js';
import { QuotaStore } from './quota.js';
import { PluginHost, pluginModel } from './plugin-host.js';
import { GatewayError, invalid } from './errors.js';
import { parseSSE } from './sse.js';
import { normalizeRequest, convertResponse, convertStream, hasPrivateHistory } from './protocols.js';

const transientStatuses = new Set([401, 402, 403, 404, 408, 429]);
const quotaCodes = new Set(['insufficient_quota', 'quota_exceeded', 'quota_exhausted', 'insufficient_balance', 'insufficient_credits', 'credit_exhausted', 'resource_exhausted', 'billing_hard_limit_reached', 'free_quota_exceeded', 'setlimitexceeded']);
const policyCodes = new Set(['content_filter', 'content_policy_violation', 'policy_violation', 'safety_violation']);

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

function auth(provider) {
  return provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {};
}

async function readJSON(response, limit) {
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
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof GatewayError || error.name === 'AbortError') throw error;
    throw new GatewayError('上游返回无效 JSON', { status: 502, code: 'invalid_upstream_response', retryable: true, cause: error });
  } finally {
    reader.releaseLock();
  }
}

function upstreamError(provider, status, payload, header, cooldownMs) {
  const info = payload?.error ?? {};
  const codes = [info.code, info.type, info.status].filter((c) => typeof c === 'string').map((c) => c.toLowerCase());
  const quota = status === 402 || info.code === 402 || codes.some((c) => quotaCodes.has(c));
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
  error.retryAfterProvided = retryAfter(header, 0) > 0;
  return error;
}

function quotaFailure(error) {
  return error.code === 'upstream_quota_exhausted' || error.code === 'upstream_rate_limited';
}

function automatic(model) {
  return model === 'auto' || model === 'auto-local';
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

async function* chatChunks(response, provider, config) {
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
    if (chunk.error) throw upstreamError(provider, errorStatus(chunk.error.status), chunk, response.headers.get('retry-after'), config.cooldownMs);
    if (!Array.isArray(chunk.choices)) {
      throw new GatewayError('上游流式响应缺少 choices', { status: 502, code: 'invalid_upstream_response', retryable: true });
    }
    if (chunk.choices.some((c) => c.finish_reason)) finished = true;
    yield chunk;
  }
  if (!finished) throw new GatewayError('上游流式回答意外中断', { status: 502, code: 'upstream_stream_interrupted', retryable: true });
}

export class Gateway {
  constructor(input, { fetch: fetchImpl = globalThis.fetch, env = process.env, onEvent } = {}) {
    this.config = normalizeConfig(input, env);
    this.routes = new SessionRoutes(this.config.routing);
    this.quotas = new QuotaStore(this.config.quotaFile);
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
    for (const p of this.config.providers) {
      if (p.plugin) this.plugins.set(p.id, new PluginHost(this.config.pluginDir, p));
      const state = { active: 0, requests: [], models: [], modelTypes: [], eligible: [], lastRefreshError: null };
      this.states.set(p.id, state);
      if (!p.discover) {
        state.modelTypes = p.models.map((m) => ({ id: m.id, ...classifyModel(m, { chat: true }) }));
        this.setModels(p, p.models.filter((m, i) => isChatModel(m, state.modelTypes[i], { chat: true })));
      }
    }
  }

  setModels(provider, models) {
    const state = this.states.get(provider.id);
    state.eligible = models;
    const types = new Map(state.modelTypes.map((m) => [m.id, m]));
    for (const [key, value] of this.entries) if (value.provider.id === provider.id) this.entries.delete(key);
    if (provider.catalogOnly) return;
    for (const model of models) {
      const entry = { ...model, types: types.get(model.id), provider, publicID: `${provider.id}/${model.id}` };
      this.entries.set(entry.publicID, entry);
    }
  }

  setCatalogOnly(providerID, catalogOnly) {
    const provider = this.config.providers.find((p) => p.id === providerID);
    if (!provider || typeof catalogOnly !== 'boolean') throw invalid('无效的来源或目录模式');
    provider.catalogOnly = catalogOnly;
    this.setModels(provider, this.states.get(providerID).eligible);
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
      if (!provider.discover) return { provider: provider.id, ok: true, count: provider.models.length };
      try {
        const signal = AbortSignal.timeout(this.config.modelListTimeoutMs);
        if (provider.plugin) {
          const rows = await this.plugins.get(provider.id).catalog(signal);
          state.models = rows.map((row) => row.id);
          state.modelTypes = rows.map(({ id, inputs, outputs }) => ({ id, inputs, outputs }));
          const byId = new Map(rows.map((row) => [row.id, row]));
          const ordered = provider.models.length ? provider.models.map((m) => byId.get(m.id)).filter(Boolean) : rows;
          const models = ordered.map((row) => pluginModel(provider, row)).filter(Boolean);
          this.setModels(provider, models);
          state.lastRefreshError = null;
          return { provider: provider.id, ok: true, count: rows.length };
        }
        const getJSON = async (url, body) => {
          const response = await this.fetch(url, {
            method: body ? 'POST' : 'GET',
            headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }), ...auth(provider) },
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
        const { ids, models, modelTypes } = await discoverModels(provider, getJSON);
        state.models = ids;
        state.modelTypes = modelTypes;
        state.lastRefreshError = null;
        this.setModels(provider, models);
        return { provider: provider.id, ok: true, count: ids.length };
      } catch (error) {
        const retain = provider.kind === 'openai' && provider.loopback;
        if (!retain) this.setModels(provider, []);
        const reason = /^HTTP \d{3}$/.test(error.message) ? error.message : error.name === 'TimeoutError' ? '超时'
          : provider.plugin ? '请检查插件安装、运行环境或授权' : '服务不可用';
        state.lastRefreshError = `模型目录刷新失败（${reason}），${retain ? '保留上次目录' : '暂停使用'}`;
        return { provider: provider.id, ok: false, count: state.models.length, error: state.lastRefreshError };
      }
    };
    // A retry and a full refresh share the provider's work, but finish independently.
    const pending = Promise.all(providers.map((provider) => {
      const state = this.states.get(provider.id);
      return state.refreshing ??= refresh(provider, state).finally(() => { state.refreshing = null; });
    })).finally(() => {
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

  models() {
    return {
      object: 'list',
      data: [
        { id: 'auto', object: 'model', created: 0, owned_by: 'gateway', input_modalities: ['text'], output_modalities: ['text'] },
        ...(this.config.providers.some((p) => p.local) ? [{ id: 'auto-local', object: 'model', created: 0, owned_by: 'gateway', input_modalities: ['text'], output_modalities: ['text'] }] : []),
        ...this.orderedEntries().filter((e) => e.free).map((e) => ({
          id: e.publicID, object: 'model', created: 0, owned_by: e.provider.id, capabilities: { ...e.capabilities },
          input_modalities: [...e.types.inputs], output_modalities: [...e.types.outputs],
        })),
      ],
    };
  }

  sources() {
    return this.config.providers.map((p) => ({
      provider: p.id,
      kind: p.kind,
      plugin: p.plugin && { package: p.plugin.package, provider: p.plugin.provider, mode: p.plugin.mode },
      catalogOnly: p.catalogOnly,
      catalogModels: p.catalogOnly ? this.states.get(p.id).eligible.filter((m) => m.free).map((m) => m.id) : undefined,
      enabledModels: p.catalogOnly ? [] : this.states.get(p.id).eligible.filter((m) => m.free).map((m) => m.id),
      quotaGroup: p.quotaGroup,
      quota: p.quota && this.quotas.status(p.quotaGroup, p.quota),
      discoveredModels: [...this.states.get(p.id).models],
      modelTypes: this.states.get(p.id).modelTypes.map(({ id, inputs, outputs }) => ({ id, inputs: [...inputs], outputs: [...outputs] })),
      refreshError: this.states.get(p.id).lastRefreshError,
      cooldownUntil: this.cooldowns.get(p.quotaGroup) ?? null,
    }));
  }

  candidates(body) {
    const asked = body.model;
    if (typeof asked !== 'string' || !asked.trim()) throw invalid('model 必须是 auto 或具体模型 id');
    let entries;
    if (automatic(asked)) {
      entries = this.config.auto
        ? this.config.auto.map((id) => this.entries.get(id)).filter(Boolean)
        : this.orderedEntries();
      if (asked === 'auto-local') entries = entries.filter((entry) => entry.provider.local);
      entries = entries.filter((entry) => entry.provider.plugin?.mode !== 'task');
    } else {
      let entry = this.entries.get(asked);
      if (!entry) {
        const matches = [...this.entries.values()].filter((e) => e.id === asked);
        if (matches.length > 1) throw invalid('模型名不唯一，请使用 服务商/模型ID');
        entry = matches[0];
      }
      if (!entry) throw new GatewayError('未找到指定模型，请从 /v1/models 选择', { status: 404, code: 'model_not_found' });
      if (entry.provider.plugin?.mode === 'task' && asked !== entry.publicID) throw invalid('任务插件必须明确指定 服务商/模型ID');
      if (!entry.free) throw new GatewayError('该模型未被配置为可使用的免费来源', { status: 403, code: 'model_not_enabled' });
      entries = [entry];
    }
    const needs = requirements(body);
    entries = entries.filter((e) => e.free && Object.entries(needs).every(([feature, required]) => !required || e.capabilities[feature] !== false));
    if (entries.length === 0) throw new GatewayError('没有满足本次请求能力要求的免费模型', { status: 503, code: 'no_available_model' });
    return entries;
  }

  acquire(entry) {
    const now = Date.now();
    const p = entry.provider;
    const state = this.states.get(p.id);
    const rest = Math.max(this.cooldowns.get(p.quotaGroup) ?? 0, this.modelCooldowns.get(entry.publicID) ?? 0) - now;
    if (rest > 0) return { retryAfterMs: rest };
    if (state.active >= p.maxConcurrency) return { busy: true, retryAfterMs: 1000 };
    state.requests = state.requests.filter((at) => at > now - 60_000);
    if (p.requestsPerMinute > 0 && state.requests.length >= p.requestsPerMinute) {
      return { retryAfterMs: Math.max(1, state.requests[0] + 60_000 - now) };
    }
    if (p.quota) {
      const budget = this.quotas.reserve(p.quotaGroup, p.quota, now);
      if (!budget.allowed) return { retryAfterMs: budget.retryAfterMs, reason: budget.reason };
    }
    state.active++;
    if (p.requestsPerMinute > 0) state.requests.push(now);
    let released = false;
    return { release() { if (!released) { released = true; state.active--; } } };
  }

  coolDown(provider, model, failure) {
    const group = provider.quotaGroup;
    const shared = [401, 402, 403, 429].includes(failure.upstreamStatus)
      || quotaFailure(failure) || failure.code === 'upstream_connection_error' || failure.code === 'plugin_unavailable';
    const store = shared ? this.cooldowns : this.modelCooldowns;
    const key = shared ? group : model;
    const now = Date.now();
    let rest = failure.retryAfterMs || this.config.cooldownMs;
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

  async request(protocol, input, { signal, sessionId, clientId } = {}) {
    if (this.closed) throw new GatewayError('网关已关闭', { status: 503, code: 'gateway_closed' });
    for (const field of ['models', 'fallbacks', 'provider', 'route', 'api_key', 'apiKey', 'base_url', 'baseURL', 'extra_body']) {
      if (input && Object.hasOwn(input, field)) throw invalid(`${field} 只能由宿主配置，不能在模型请求中覆盖`);
    }
    const body = normalizeRequest(protocol, input);
    try { JSON.stringify(body); } catch { throw invalid('请求必须能序列化为 JSON，不能包含循环引用或 BigInt'); }
    const entries = this.candidates(body);
    // An affinity hint cannot prove which concurrent turn produced a signature.
    if (automatic(body.model) && hasPrivateHistory(body.messages)) {
      throw invalid('签名或加密的历史不能自动换源，请指定原服务商和模型');
    }
    if (this.activeRequests.size >= this.config.maxConcurrency) {
      throw new GatewayError('网关当前并发已满', { status: 429, code: 'gateway_busy', retryAfterMs: 1000 });
    }
    const route = this.routes.begin(body, entries, sessionId, clientId);
    const { routing } = this.config;
    const maxSends = routing.maxTotalAttempts ?? (route ? 2 : Infinity);
    const root = new AbortController();
    const deadline = Date.now() + this.config.requestTimeoutMs;
    const requestID = randomUUID();
    const userAbort = () => root.abort(new GatewayError('请求已取消', { status: 499, code: 'request_cancelled' }));
    if (signal?.aborted) userAbort();
    else signal?.addEventListener('abort', userAbort, { once: true });
    const timeout = setTimeout(() => root.abort(new GatewayError('请求超过总时限', { status: 504, code: 'request_timeout' })), this.config.requestTimeoutMs);
    timeout.unref?.();
    this.activeRequests.add(root);
    let finalized = false;
    let currentRelease = null;
    const cleanup = () => {
      if (finalized) return;
      finalized = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', userAbort);
      this.activeRequests.delete(root);
      route?.release?.();
      currentRelease?.();
    };
    root.signal.addEventListener('abort', cleanup, { once: true });
    const checkAbort = () => { if (root.signal.aborted) throw root.signal.reason; };
    let attempts = 0;
    let failures = 0;
    let waitLeft = routing.waitMs;
    let retriedLimit = false;
    const exhausted = new Set();
    let earliest = Infinity;
    try {
      for (let i = 0; i < entries.length; i++) {
        checkAbort();
        if (failures >= this.config.maxAttempts || attempts >= maxSends) break;
        const entry = entries[i];
        const provider = entry.provider;
        if (exhausted.has(provider.quotaGroup)) continue;
        // Re-check catalog eligibility after a wait or a concurrent refresh.
        const current = this.entries.get(entry.publicID);
        if (!current?.free) continue;
        if (current !== entry && !this.candidates(body).includes(current)) continue;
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
            exhausted.add(provider.quotaGroup);
            this.emit({ type: 'quota_skipped', requestID, provider: provider.id, reason: lease.reason });
          }
          continue;
        }
        attempts++;
        currentRelease = lease.release;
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
        const meta = { requestID, provider: provider.id, model: entry.publicID, requestedModel: body.model, attempts };
        this.emit({ type: 'attempt', ...meta, attempt: attempts });
        const outcome = route?.commit ? new RouteOutcome() : undefined;
        let usage;
        const observe = (raw) => {
          outcome?.observe(raw);
          if (raw.usage) usage = reportedUsage(raw.usage) ?? usage;
        };
        const complete = () => {
          checkAbort();
          this.quotaFailures.delete(provider.quotaGroup);
          if (outcome?.complete()) route.commit(entry.publicID);
          this.emit({ type: 'completed', ...meta, usage });
        };
        try {
          const payload = { ...body, model: entry.id };
          const response = provider.plugin
            ? await this.plugins.get(provider.id).request(payload, requestID, attempt.signal, route?.pluginId(provider))
            : await this.fetch(`${provider.baseURL}/chat/completions`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Accept: body.stream ? 'text/event-stream' : 'application/json', ...auth(provider) },
              body: JSON.stringify(payload),
              redirect: 'error',
              signal: attempt.signal,
            });
          if (!response.ok) {
            let errorBody;
            try { errorBody = await readJSON(response, this.config.maxResponseBytes); } catch { checkAbort(); }
            usage = reportedUsage(errorBody?.usage);
            throw upstreamError(provider, response.status, errorBody, response.headers.get('retry-after'), this.config.cooldownMs);
          }
          if (!body.stream) {
            const reply = await readJSON(response, this.config.maxResponseBytes);
            usage = reportedUsage(reply?.usage);
            if (reply.error) throw upstreamError(provider, errorStatus(reply.error.status), reply, response.headers.get('retry-after'), this.config.cooldownMs);
            if (!Array.isArray(reply.choices) || !reply.choices[0]?.message) {
              throw new GatewayError('上游响应缺少有效回答', { status: 502, code: 'invalid_upstream_response', retryable: true });
            }
            checkAbort();
            dispose();
            const data = convertResponse(protocol, reply, { model: body.model });
            observe(reply);
            complete();
            cleanup();
            return { ...meta, data };
          }
          if (!response.headers.get('content-type')?.includes('text/event-stream')) {
            await response.body?.cancel();
            throw new GatewayError('上游未返回 SSE 响应', { status: 502, code: 'invalid_upstream_response', retryable: true });
          }
          const iterator = chatChunks(response, provider, this.config)[Symbol.asyncIterator]();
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
              for (const chunk of prefix) { observe(chunk); yield chunk; }
              for (;;) {
                const next = await iterator.next();
                if (next.done) break;
                observe(next.value);
                yield next.value;
              }
            } finally {
              attempt.abort();
              await iterator.return?.();
            }
          };
          const converted = convertStream(protocol, chunks(), { model: body.model });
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
          const events = cancelOnClose(this.finishStream(converted, { root, attempt, dispose, cleanup, meta, provider, complete }), cancel);
          return { ...meta, events, cancel, signal: root.signal };
        } catch (error) {
          attempt.abort();
          dispose();
          checkAbort();
          const failure = error instanceof GatewayError ? error : attempt.signal.reason instanceof GatewayError ? attempt.signal.reason
            : new GatewayError(`服务商 ${provider.id} 连接失败`, { status: 502, code: 'upstream_connection_error', retryable: true, cause: error });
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
          if (quotaFailure(failure)) exhausted.add(provider.quotaGroup);
          else failures++;
          earliest = Math.min(earliest, rest);
          if (!automatic(body.model)) throw failure;
        }
      }
      checkAbort();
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
      cleanup();
      if (error instanceof GatewayError) error.attempts = attempts;
      throw error;
    }
  }

  async *finishStream(converted, { root, attempt, dispose, cleanup, meta, provider, complete }) {
    try {
      for await (const event of converted) {
        if (root.signal.aborted) throw root.signal.reason;
        yield event;
      }
      complete();
    } catch (error) {
      this.emit({ type: 'stream_failed', ...meta, code: error.code ?? 'upstream_stream_interrupted' });
      if (root.signal.aborted) throw root.signal.reason;
      if (error.retryable || error.code === 'upstream_stream_incomplete' || !(error instanceof GatewayError)) {
        this.coolDown(provider, meta.model, error);
      }
      throw error;
    } finally {
      attempt.abort();
      dispose();
      cleanup();
    }
  }

  async call(protocol, body, options) {
    const result = await this.request(protocol, body, options);
    if (!result.events) return result.data;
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
    this.quotas.close();
    clearInterval(this.refreshTimer);
    for (const request of this.activeRequests) request.abort(new GatewayError('网关正在关闭', { status: 503, code: 'gateway_closed' }));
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
