import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/gateway.js';
import { pricing } from '../src/pricing.js';
import { pageSources } from '../src/official-pages.js';
import { freeKeyHash } from '../src/free-keys.js';

// Simulate a provider adding an authoritative zero-priced feed. This lets
// protocol tests exercise the real gate even for adapters without a feed.
export function createPricedGateway(config, options) {
  const rules = structuredClone(pricing);
  const feeds = new Map();
  for (const p of config.providers) {
    if (p.catalogOnly || rules.channels[p.id] !== 'officialPage') continue;
    rules.channels[p.id] = 'standard';
    feeds.set(p.baseURL + '/models', p.models.map(m => ({ id: m.id ?? m, free: true })));
  }
  const pages = new Map();
  const providers = config.providers.map(p => {
    const source = pageSources[p.id];
    if (p.catalogOnly || !source?.plan) return p;
    const rows = p.models.map(m => '| ' + m.id + ' |');
    pages.set(source.url, [...source.proof, ...rows].join('\n'));
    return { ...p, freeKeyHash: freeKeyHash(p.id, p.apiKey ?? options.env[p.apiKeyEnv], p.baseURL) };
  });
  return createGateway({ ...config, providers, pricing: rules }, { ...options, fetch: async (url, init) => {
    if (pages.has(url) && init.method === 'GET') return new Response(pages.get(url));
    if (url === 'https://api.elevenlabs.io/v1/user/subscription') {
      return Response.json({ tier: 'free', status: 'free', max_credit_limit_extension: 0, character_limit: 10000, character_count: 10 });
    }
    if (url === 'https://api.cloudflare.com/client/v4/graphql') return new Response(null, { status: 403 });
    if (feeds.has(url) && init.method === 'GET') return Response.json({ data: feeds.get(url) });
    return options.fetch(url, init);
  } });
}

// Static mock chat servers publish their declared fixture models at GET
// /models. Explicit discovery tests keep control of their own feed.
const mockCatalogs = new Map();
export async function upstream(t, handler) {
  const server = createServer((req, res) => {
    const feed = mockCatalogs.get('http://' + req.headers.host)?.get(req.url)?.get(req.headers.authorization);
    if (req.method === 'GET' && feed) return res.end(JSON.stringify({ data: feed }));
    Promise.resolve(handler(req, res)).catch(() => { if (!res.destroyed) { res.statusCode = 500; res.end(); } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  mockCatalogs.set(origin, new Map());
  t.after(() => mockCatalogs.delete(origin));
  return origin + '/v1';
}

export async function bodyOf(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function reply(res, text = 'OK') {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'native-model',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  }));
}

export function event(res, delta, finish = null) {
  res.write(`data: ${JSON.stringify({ id: 'chatcmpl-stream', object: 'chat.completion.chunk', created: 1, model: 'native-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
}

export function streamReply(res, text = 'OK') {
  res.setHeader('Content-Type', 'text/event-stream');
  event(res, { role: 'assistant' });
  event(res, { content: text });
  event(res, {}, 'stop');
  res.end('data: [DONE]\n\n');
}

export function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

export function provider(id, baseURL, extra = {}) {
  const p = { id, baseURL, apiKey: `${id}-upstream-secret`, free: true, models: ['m'], ...extra };
  if (baseURL && p.models && !p.discover && !p.kind) {
    const url = new URL(baseURL + '/models');
    const feeds = mockCatalogs.get(url.origin);
    if (feeds) {
      if (!feeds.has(url.pathname)) feeds.set(url.pathname, new Map());
      feeds.get(url.pathname).set('Bearer ' + p.apiKey, p.models.map(m => ({
        free: true, ...(typeof m === 'string' ? { id: m } : m),
      })));
    }
  }
  return p;
}

// Routing tests exercise the full mock pool. Product-policy tests declare
// smaller allowlists and incomplete reviews separately.
export function reviewed(provider, ids = provider.models.map(m => m.id ?? m)) {
  return { ...provider, entitlements: Object.fromEntries(ids.map(id => [id, {
    account: 'mock-' + provider.id, type: 'zero', usage: 'product', hardStop: true,
    verifiedAt: '2025-01-01T00:00:00Z', evidence: 'mock server',
  }])) };
}

export function productFixture(t, config) {
  const root = mkdtempSync(join(tmpdir(), 'tfm-products-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const providers = config.providers.map(p => p.entitlements ? p : reviewed(p));
  const models = providers.flatMap(p => Object.keys(p.entitlements).map(id => p.id + '/' + id));
  const products = Object.fromEntries(config.server.apiKeyEnvs.map(name => [name, { models }]));
  return { quotaFile: join(root, 'quota.sqlite'), ...config, providers, server: { products, ...config.server } };
}
