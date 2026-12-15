// OpenCode provider hooks run only in the provider child process. The host
// deliberately has no access to Magpie's files, accounts, or gateway.
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { modelDetail } from './model-details.js';
import { classifyModel, isChatModel, isMediaModel } from './modalities.js';
import { operations } from './media.js';
import { noConflictingCharges } from './entitlements.js';
import { pricing } from './pricing.js';

const valid = (id) => typeof id === 'string' && id.length > 0 && id.length <= 512 && id === id.trim() && !/[\x00-\x1f\x7f]/.test(id);
const clean = (s) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 300) : '';
const chatSDKs = new Set(['@ai-sdk/openai-compatible', '@ai-sdk/groq', '@ai-sdk/deepseek', '@ai-sdk/xai', 'groq', 'deepseek', 'xai']);
const keyless = m => m?.type === 'api' && m.keyless === true;

const markedFree = (model, flag) => Object.hasOwn(model, flag) && model[flag] === true;
const hasCharges = model => ('priced' in model && model.priced !== false) || !noConflictingCharges(model);
const upstreamId = (model, key) => model.api?.id ?? model.id ?? key;

function modelInfo(key, m, provider, flag) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return;
  const npm = m.api?.npm ?? m.provider?.npm ?? provider.npm ?? '@ai-sdk/openai-compatible';
  if (!valid(key) || !valid(upstreamId(m, key)) || m.disabled || m.status === 'deprecated') return;
  const inputs = m.capabilities?.input;
  const capabilities = {};
  const caps = { tools: m.capabilities?.toolcall ?? m.tool_call,
    vision: inputs?.image ?? m.modalities?.input?.includes?.('image') ?? m.attachment,
    json: m.capabilities?.json };
  for (const [feature, enabled] of Object.entries(caps)) if (typeof enabled === 'boolean') capabilities[feature] = enabled;
  const hints = { id: key, chat: chatSDKs.has(npm), vision: capabilities.vision };
  const types = classifyModel(m, hints);
  const chat = hints.chat && isChatModel(m, types, hints);
  const media = npm === '@ai-sdk/openai-compatible' && isMediaModel(types);
  const free = markedFree(m, flag);
  const priced = hasCharges(m);
  return { id: key, detail: modelDetail(m, key), capabilities, ...types, chat, media,
    productEligible: free && !priced, free, priced };
}

function save(file, data) {
  const tmp = file + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}

export async function openAdapter(options) {
  const { entry, provider: id, package: pkg, directory, apiKey, anonymous, inspect } = options;
  const { pricePolicy = { ...pricing.profiles[pricing.defaults.opencode], maxAgeMs: pricing.maxAgeMs } } = options;
  const settings = { ...options.settings, free_only: true };
  const authFile = join(directory, 'auth.json');
  const config = { provider: Object.create(null) };
  let auth, loader, refreshing, revision, lock = Promise.resolve();
  function account() {
    const saved = JSON.parse(readFileSync(authFile, 'utf8'));
    if (saved.package !== pkg || saved.provider !== id) throw new Error('account mismatch');
    return saved;
  }
  function assertCurrent() {
    if (inspect || apiKey || anonymous) return;
    if (!auth || account().revision !== revision) throw new Error('account changed');
  }
  if (!inspect) {
    if (apiKey) auth = { type: 'api', key: apiKey };
    else if (!anonymous) {
      try {
        const saved = account();
        revision = saved.revision;
        auth = saved.auth;
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  function setAuth(body, interactive = false) {
    if (inspect || anonymous || apiKey || !body || !['api', 'oauth'].includes(body.type)) throw new Error('read-only auth');
    // A separate CLI process may have logged this account out or replaced
    // its credentials while a token refresh was in flight.
    if (!interactive) assertCurrent();
    const nextRevision = randomUUID();
    save(authFile, { package: pkg, provider: id, revision: nextRevision, auth: body });
    revision = nextRevision;
    auth = body;
    loader = null;
  }
  const getAuth = async () => { if (auth) assertCurrent(); return auth; };
  const client = {
    auth: {
      async set({ body }) { setAuth(body); return { data: true }; },
      async remove() {
        if (auth && !inspect && !apiKey && !anonymous) {
          assertCurrent();
          rmSync(authFile, { force: true });
          loader = null;
          auth = undefined;
        }
        return { data: true };
      },
      lock(_, fn) {
        const pending = lock.then(() => fn(auth));
        lock = pending.catch(() => {});
        return pending;
      },
    },
    config: { get: async () => ({ data: config }) },
    app: { log: async () => ({}) }, tui: { showToast: async () => ({}) },
  };
  const input = { client, worktree: directory, directory, project: { id: 'token-free-model', worktree: directory },
    serverUrl: new URL('http://localhost'), $: globalThis.Bun?.$,
    magpie: { option: (...args) => settings[args.at(-1)], options: () => ({ ...settings }), load() {}, tag() {} } };
  const module = await import(pathToFileURL(entry).href);
  const plugins = new Map();
  const seen = new Set();
  for (const [name, exported] of Object.entries(module)) {
    if (options.export && options.export !== name) continue;
    const init = exported?.server ?? exported;
    if (typeof init !== 'function' || seen.has(init)) continue;
    seen.add(init);
    const hooks = await init(input);
    const providerID = hooks?.auth?.provider ?? hooks?.provider?.id;
    if (!valid(providerID)) continue;
    if (!inspect && providerID !== id) continue;
    await hooks.config?.(config);
    if (!plugins.has(providerID)) plugins.set(providerID, { name, hooks });
  }
  const manifest = [...plugins].map(([provider, plugin]) => {
    const info = config.provider?.[provider] ?? {};
    const methods = plugin.hooks.auth?.methods ?? [];
    return { provider, export: plugin.name, name: clean(info.name), sdk: clean(info.npm),
      methods: methods.map((m, index) => ({ index, type: clean(m.type), label: clean(m.label),
        keyless: keyless(m), requiresInput: !!m.prompts?.length })),
      dynamic: typeof plugin.hooks.provider?.models === 'function', models: Object.keys(info.models ?? {}).filter(valid) };
  });
  if (inspect) return { manifest };
  if (!plugins.has(id)) throw new Error('unknown provider');
  const { hooks } = plugins.get(id);
  const provider = { id, models: {}, ...config.provider?.[id] };
  let snapshot;
  let login;
  function completeLogin(result) {
    if (result?.type !== 'success') throw new Error('login rejected');
    const { type, ...fields } = result;
    if (typeof fields.access === 'string' && fields.access) setAuth({ ...fields, type: 'oauth' }, true);
    else if (typeof fields.key === 'string' && fields.key) setAuth({ ...fields, type: 'api' }, true);
    else throw new Error('missing authorization');
    return true;
  }
  async function prepare() {
    if (!auth && !anonymous) throw new Error('sign in first');
    assertCurrent();
    if (!refreshing) {
      refreshing = (async () => {
        if (auth?.type === 'oauth' && hooks.auth?.refresh && auth.expires > 0 &&
            auth.expires <= Date.now() + (hooks.auth.refreshLead ?? 300_000)) {
          const next = await hooks.auth.refresh(auth, provider);
          if (next) setAuth({ ...auth, ...next });
        }
        if (!loader) loader = await hooks.auth?.loader?.(getAuth, provider) ?? {};
      })().finally(() => { refreshing = null; });
    }
    return refreshing;
  }
  return {
    manifest,
    async authorize({ method }) {
      // A keyless API method supplies its own auth result, without a browser callback.
      const selected = hooks.auth?.methods?.[method];
      if (apiKey || anonymous || !Number.isSafeInteger(method) || !keyless(selected) ||
          selected.prompts?.length || typeof selected.authorize !== 'function') throw new Error('unsupported login method');
      return completeLogin(await selected.authorize({}));
    },
    async begin({ method }) {
      const selected = hooks.auth?.methods?.[method];
      if (apiKey || anonymous || selected?.type !== 'oauth' || selected.prompts?.length) throw new Error('unsupported login method');
      login = await selected.authorize({});
      if (!['auto', 'code'].includes(login.method) || !/^https?:\/\//.test(login.url)) throw new Error('unsupported login');
      return { url: new URL(login.url).href, instructions: clean(login.instructions), method: login.method,
        manual: login.method === 'code' && login.opened === true };
    },
    async finish({ code }) {
      const result = await login.callback(code);
      login = null;
      return completeLogin(result);
    },
    async catalog(data) {
      // Invalidate before touching auth or the plugin. Only the newest
      // successful load can publish a complete snapshot.
      const current = snapshot = {};
      const { source, flag, maxAgeMs } = pricePolicy ?? {};
      const checkedAt = data?.checkedAt ?? Date.now();
      const expiresAt = checkedAt + maxAgeMs;
      if (source !== 'plugin' || !['free', 'isFree', 'is_free'].includes(flag) ||
          !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0 || !Number.isSafeInteger(expiresAt) ||
          !Number.isSafeInteger(checkedAt) || checkedAt > Date.now()) throw new Error('invalid price policy');
      await prepare();
      const rows = hooks.provider?.models ? await hooks.provider.models(provider, { auth }) : provider.models;
      if (!rows || typeof rows !== 'object' || Array.isArray(rows) || rows[Symbol.for('magpie.fellBack')]) {
        throw new Error('invalid or stale model list');
      }
      const next = new Map();
      const result = [];
      for (const [key, row] of Object.entries(rows)) {
        const info = modelInfo(key, row, provider, flag);
        if (!info) continue;
        if ((info.chat || info.media) && info.free && !info.priced) {
          next.set(key, { model: row, info, target: upstreamId(row, key) });
        }
        result.push(info);
      }
      assertCurrent();
      const now = Date.now();
      if (snapshot !== current || now < checkedAt || now >= expiresAt) throw new Error('stale catalog');
      Object.assign(current, { models: next, flag, checkedAt, expiresAt });
      return result;
    },
    async usage() {
      await prepare();
      if (!hooks.auth?.usage) return null;
      const usage = await hooks.auth.usage(getAuth, provider);
      if (!Array.isArray(usage?.windows) || usage.error) throw new Error('usage unavailable');
      return usage.windows.slice(0, 30).map((w) => ({
        name: clean(w.name), unit: clean(w.unit),
        ...Object.fromEntries(['used', 'limit', 'balance', 'resetsAt'].filter((key) => Number.isFinite(w[key])).map((key) => [key, w[key]])),
      }));
    },
    async request({ body, requestID, sessionID, type = 'text', video, product, deadline = Infinity }, signal) {
      const current = snapshot;
      const { model, info, target } = current?.models?.get(body.model) ?? {};
      if (!model || !(type === 'text' ? info.chat : info.media && operations.has(type) && info.outputs.includes(type))) {
        throw new Error('unavailable model');
      }
      function checkPrice(hookModel) {
        signal?.throwIfAborted();
        assertCurrent();
        const now = Date.now();
        if (snapshot !== current || !current.models.has(body.model) || now < current.checkedAt ||
            now >= current.expiresAt || !(now < deadline) || (product && !info.productEligible)) {
          throw new Error('unverified price');
        }
        if (!markedFree(model, current.flag) || hasCharges(model) || upstreamId(model, body.model) !== target ||
            (hookModel && (!markedFree(hookModel, current.flag) || hasCharges(hookModel)))) {
          current.models.delete(body.model);
          throw new Error('price changed');
        }
      }
      await prepare();
      checkPrice();
      const base = loader.baseURL || model.api?.url || model.provider?.api || provider.api || provider.options?.baseURL;
      const url = new URL(base);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid endpoint');
      url.pathname = url.pathname.replace(/\/+$/, '') + (operations.get(type) ?? '/chat/completions');
      if (video) {
        if (type !== 'video' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(video.id)) throw new Error('invalid job');
        url.pathname += '/' + encodeURIComponent(video.id) + (video.content ? '/content' : '');
        if (video.index != null) url.searchParams.set('index', video.index);
      }
      const key = loader.apiKey ?? (auth?.type === 'api' ? auth.key : undefined);
      const headers = new Headers(key ? { Authorization: 'Bearer ' + key } : {});
      for (const extra of [provider.options?.headers, model.headers, loader.headers]) {
        if (extra) new Headers(extra).forEach((v, k) => headers.set(k, v));
      }
      headers.set('content-type', 'application/json');
      headers.set('accept', body.stream ? 'text/event-stream' : video?.content ? 'video/*, application/octet-stream'
        : type === 'audio' ? 'audio/*, application/octet-stream, application/json' : 'application/json');
      const output = { headers: Object.fromEntries(headers) };
      const hookModel = { ...model, providerID: id, id: body.model };
      await hooks['chat.headers']?.({ sessionID: sessionID || requestID, provider, model: hookModel }, output);
      const payload = video ? undefined : JSON.stringify({ ...body, model: target });
      checkPrice(hookModel);
      return (loader.fetch ?? fetch)(url.href, { method: video ? 'GET' : 'POST', headers: output.headers, body: payload, signal, redirect: 'error' });
    },
  };
}
