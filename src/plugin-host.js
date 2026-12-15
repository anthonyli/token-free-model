import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { GatewayError } from './errors.js';
import { resolvePackage } from './plugin-packages.js';
import { isVerified } from './entitlements.js';
import { pricing } from './pricing.js';

const worker = fileURLToPath(new URL('./plugin-worker.js', import.meta.url));
const failure = (code = 'plugin_unavailable') => new GatewayError(
  code === 'plugin_login_required' ? '请检查插件授权和账号配置' : '插件不可用，请检查插件版本、运行环境和授权',
  { code, status: 502, retryable: true },
);

// Only methods with no extra prompts can be driven by the desktop and CLI.
export function pluginLoginOperation(method) {
  if (!method || method.requiresInput) return;
  if (method.type === 'api' && method.keyless === true) return 'authorize';
  if (method.type === 'oauth') return 'begin';
}

// Each waiter keeps its own deadline. A background sync or the first call
// after a restart may have a much longer timeout than a new chat attempt.
async function waitFor(task, signal) {
  if (!signal) return task;
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([task, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

// Use a separate process per configured account. This is fault isolation,
// not a filesystem sandbox. Only explicitly installed trusted code may run.
export class PluginHost {
  constructor(root, provider) {
    this.directory = join(root, 'accounts', provider.id);
    this.root = root;
    this.provider = provider;
    this.pending = new Map();
    this.streams = new Set();
    this.seq = 0;
  }

  start(signal, inspect = false) {
    if (this.closed) throw failure();
    if (this.ready) return waitFor(this.ready, signal);
    const { plugin, apiKey } = this.provider;
    const entry = resolvePackage(this.root, plugin.package);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const env = { HOME: this.directory, USERPROFILE: this.directory };
    for (const key of ['PATH', 'SystemRoot', 'LANG', 'TZ', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    const runtime = plugin.runtime ?? (process.versions.bun ? 'bun' : 'node');
    const exe = runtime === (process.versions.bun ? 'bun' : 'node') ? process.execPath : runtime;
    const args = runtime === 'bun' ? ['--no-env-file', '--no-install', worker] : [worker];
    const child = spawn(exe, args, {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json', cwd: this.directory, env,
    });
    this.child = child;
    child.on('error', () => this.stop(child));
    child.on('exit', () => this.stop(child));
    child.on('disconnect', () => this.stop(child));
    child.on('message', (msg) => {
      if (this.child !== child) return;
      const p = this.pending.get(msg?.id);
      if (p) p.finish(msg.error ? failure(p.op === 'catalog' ? 'plugin_login_required' : undefined) : null, msg.result);
    });
    this.ready = this.call('init', { ...plugin, pricePolicy: this.provider.pricePolicy, entry, directory: this.directory, inspect,
      apiKey: inspect ? undefined : apiKey }, signal).catch((e) => { this.stop(child); throw e; });
    return this.ready;
  }

  call(op, data, signal, id = ++this.seq) {
    const child = this.child;
    return new Promise((resolve, reject) => {
      if (!child?.connected) return reject(failure());
      const finish = (error, result) => {
        signal?.removeEventListener('abort', abort);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => {
        finish(signal.reason);
        // A hung module can't be trusted to honor its signal indefinitely.
        if (!this.pending.size && !this.streams.size) this.stop(child);
      };
      this.pending.set(id, { op, finish });
      if (signal?.aborted) return abort();
      signal?.addEventListener('abort', abort, { once: true });
      child.send({ op, data, id }, (error) => { if (error) this.stop(child); });
    });
  }

  async catalog(signal, checkedAt = Date.now()) {
    if (this.listing) return waitFor(this.listing, signal);
    // Revoke the old snapshot before starting any asynchronous work. A
    // rejected refresh must not leave the previous prices available.
    this.available = new Map();
    const load = async () => {
      await this.start(signal);
      const child = this.child;
      const expiresAt = checkedAt + (this.provider.pricePolicy?.maxAgeMs ?? pricing.maxAgeMs);
      const items = await this.call('catalog', { checkedAt }, signal);
      const now = Date.now();
      if (this.child !== child || now < checkedAt || now >= expiresAt) throw failure();
      this.available = new Map(items.filter(m => pluginModel(this.provider, m)?.free)
        .map(m => [m.id, m.productEligible === true]));
      this.priceCheckedAt = checkedAt;
      this.priceExpiresAt = expiresAt;
      return items;
    };
    const listing = this.listing = load();
    try { return await listing; }
    finally { if (listing === this.listing) this.listing = null; }
  }

  async request(body, requestID, signal, sessionID, type = 'text', video, product) {
    // After a crash or a restart, re-check the catalog before any dispatch.
    if (!this.available || this.listing) await this.catalog(signal);
    signal.throwIfAborted();
    if (this.retired) throw failure();
    if (product && (!this.available?.get(body.model) || this.provider.plugin.mode !== 'chat' ||
        !isVerified(this.provider, body.model))) {
      throw failure('product_entitlement_unavailable');
    }
    const now = Date.now();
    if (!this.available?.has(body.model) || now < this.priceCheckedAt || now >= this.priceExpiresAt) throw failure();
    const id = ++this.seq;
    const child = this.child;
    this.streams.add(id);
    const stop = () => {
      this.streams.delete(id);
      signal.removeEventListener('abort', cancel);
      if (this.retired && !this.streams.size) this.close();
    };
    const cancel = () => {
      stop();
      if (child?.connected) child.send({ op: 'cancel', id }, () => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      // Never pass the product key, account label or review evidence to a plugin.
      const deadlines = [this.provider.quota?.expiresAt, product?.quota?.expiresAt,
        product && this.provider.entitlements[body.model].expiresAt].filter(Boolean).map(value => Date.parse(value));
      const deadline = Math.min(this.priceExpiresAt, ...deadlines);
      const meta = await this.call('request', { body, requestID, sessionID, type, video, product: !!product, deadline }, signal, id);
      const headers = new Headers();
      if (meta.type) headers.set('content-type', meta.type);
      if (meta.retry) headers.set('retry-after', meta.retry);
      if (!meta.body) stop();
      const stream = meta.body ? new ReadableStream({
        pull: async (controller) => {
          try {
            if (this.child !== child) throw failure();
            const chunk = await this.call('read', id, signal);
            if (chunk === null) { stop(); controller.close(); }
            else controller.enqueue(Buffer.from(chunk, 'base64'));
          } catch (error) { cancel(); controller.error(error); }
        },
        cancel,
      }, { highWaterMark: 0 }) : null;
      return new Response(stream, { status: meta.status, headers });
    } catch (error) { cancel(); throw error; }
  }

  stop(child = this.child) {
    if (!child || child !== this.child) return;
    this.child = this.ready = this.listing = this.available = null;
    this.streams.clear();
    for (const p of this.pending.values()) p.finish(failure());
    if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL');
  }

  retire() {
    this.retired = true;
    if (!this.streams.size) this.close();
  }

  close() { this.closed = true; this.stop(); }
}

// A quota limits usage. It cannot turn a metered or unpriced model into a free one.
export function pluginModel(provider, item) {
  const media = item.media === true && provider.plugin.mode === 'chat';
  if (item.chat !== true && !media) return;
  const selected = provider.models?.find((m) => m.id === item.id);
  if (provider.models?.length && !selected) return;
  const free = (selected?.free ?? provider.free) === true && item.free === true && item.priced === false;
  return { id: item.id, free, chat: item.chat === true, media,
    ...(provider.entitlements && { productEligible: free && item.productEligible === true && selected?.productEligible !== false }),
    capabilities: { ...item.capabilities, ...provider.capabilities, ...selected?.capabilities } };
}
