import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { googleModels } from '../src/channel-presets.js';
import { createGateway } from '../src/gateway.js';
import { loadWorkspace } from '../src/workspace.js';
import { saveFreeKey } from '../src/free-keys.js';
import { freeDirectory } from '../src/free-directory.js';
import { nextDailyReset } from '../src/quota.js';

const id = 'gemini-helium';
const api = 'https://generativelanguage.googleapis.com/v1beta/openai';
const prices = 'https://aistudio.google.com/docs/pricing.md';
const chat = { model: 'auto', messages: [{ role: 'user', content: 'ping' }] };
const html = [
  '## Gemini Helium {#gemini-helium}', '*[`gemini-helium`](/docs/models/gemini-helium)*',
  'Standard', '<table>', '<tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr>',
  '<tr><th>Input price</th><th>Free of charge</th><th>$1.50</th></tr>',
  '<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$7.50</td></tr>',
  '</table>',
].join('\n');
function workspace(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tfm-helium-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { TFM_HOME: root, GEMINI_API_KEY: 'test-key', PUBLIC_CATALOG: '0', ...overrides };
  const load = () => loadWorkspace({ env, desktop: true });
  const confirm = () => {
    const { config, dir, env } = load();
    saveFreeKey('gemini', true, { providers: config.providers, env }, dir);
  };
  const calls = [];
  const mock = { html, rows: [{ id: 'models/' + id }, { id: 'models/gemini-4-helium' }] };
  async function fetch(url, init) {
    const key = init.headers.Authorization;
    if (url === prices) {
      assert.equal(key, undefined);
      assert.equal(init.redirect, 'error');
      return new Response(mock.html);
    }
    if (url.startsWith(api + '/')) assert.equal(key, 'Bearer ' + (env.GEMINI_API_KEY ?? 'test-key'));
    else assert.equal(key, undefined);
    if (url === api + '/models') return Response.json({ data: mock.rows });
    if (url === 'https://backup.test/v1/models') return Response.json({ data: [{ id: 'other', free: true }] });
    const { model, stream } = JSON.parse(init.body);
    calls.push(model);
    if (url === api + '/chat/completions' && mock.error && (!mock.fail || model === mock.fail)) {
      return Response.json(mock.wrap ? [{ error: mock.error }] : { error: mock.error }, { status: mock.error.code ?? 429 });
    }
    if (stream) {
      const chunk = { choices: [{ index: 0, delta: { content: model }, finish_reason: 'stop' }] };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return Response.json({ choices: [{ message: { role: 'assistant', content: model }, finish_reason: 'stop' }] });
  }
  async function start() {
    const { config, env } = load();
    config.providers.push({ id: 'backup', baseURL: 'https://backup.test/v1', free: true, priority: 20, models: ['other'] });
    const g = await createGateway(config, { env, fetch });
    t.after(() => g.close());
    return g;
  }
  return { env, calls, mock, confirm, start, load, root };
}

test('Gemini defaults, prefixed catalog and key-bound free tier approval', async t => {
  const entry = freeDirectory().providers.gemini;
  const offer = freeDirectory().offers.find(offer => offer.provider === 'gemini');
  assert.deepEqual(offer.models.text, [...googleModels.keys()]);
  assert.match(entry.freeKeyConsent, /免费层级/);
  const w = workspace(t, { GEMINI_MODELS: id });
  const first = await w.start();
  assert.match(first.sources()[0].priceStatus.reason, /确认此密钥/);
  w.confirm();
  const g = await w.start();
  assert.deepEqual(g.sources()[0].enabledModels, [id]);
  assert.equal(g.sources()[0].quota.remaining.dailyRequests, 20);
  assert.equal(g.config.providers[0].requestsPerMinute, 5);
  w.env.GEMINI_API_KEY = 'replacement';
  assert.deepEqual((await w.start()).sources()[0].enabledModels, []);
});

test('Helium fails closed on missing or contradictory free-tier evidence', async t => {
  const w = workspace(t, { GEMINI_MODELS: id });
  w.confirm();
  const g = await w.start();
  for (const bad of [html.replace('Free Tier', 'Paid Tier'), html.replace('Free of charge', '$1'),
    html.replace('Free of charge</td>', 'Not available</td>'), html.replace('Standard', 'Batch'),
    html.replace('## Gemini Helium', '## Other'), html + '\n' + html, '<!--\n' + html + '\n-->']) {
    w.mock.html = bad + '\n## Another model\n' + html.slice(html.indexOf('Standard'));
    await g.refreshModels();
    assert.deepEqual(g.sources()[0].enabledModels, []);
  }
  w.mock.html = html;
  w.mock.rows.push({ id, paid: true });
  await g.refreshModels();
  assert.deepEqual(g.sources()[0].enabledModels, []);
  w.mock.rows = [{ id: 'models/gemini-4-helium' }];
  await g.refreshModels();
  assert.deepEqual(g.sources()[0].enabledModels, []);
  assert.deepEqual(w.calls, []);
});

test('auto falls back after local Helium budget, including after restart', async t => {
  const w = workspace(t, { GEMINI_MODELS: 'models/gemini-helium', GEMINI_DAILY: '1' });
  w.confirm();
  const g = await w.start();
  await g.chatCompletions(chat);
  await g.chatCompletions(chat);
  await (await w.start()).chatCompletions(chat);
  assert.deepEqual(w.calls, [id, 'other', 'other']);
});

test('Google daily 429 falls back on the same request and persists until Pacific midnight', async t => {
  const w = workspace(t, { GEMINI_MODELS: id });
  w.confirm();
  w.mock.error = { code: 429, status: 'RESOURCE_EXHAUSTED', details: [
    { violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
  ] };
  const g = await w.start();
  await g.chatCompletions(chat);
  const next = await w.start();
  assert.equal(next.sources()[0].freeQuota.resetsAt, nextDailyReset('America/Los_Angeles'));
  await next.chatCompletions(chat);
  assert.deepEqual(w.calls, [id, 'other', 'other']);
  assert.equal(nextDailyReset('America/Los_Angeles', Date.parse('2026-03-08T08:00Z')), Date.parse('2026-03-09T07:00Z'));
});

test('Google minute throttling switches without suspending the free key all day', async t => {
  const w = workspace(t, { GEMINI_MODELS: id });
  w.confirm();
  w.mock.error = { status: 'RESOURCE_EXHAUSTED', message: 'Requests per minute' };
  const g = await w.start();
  const chunks = [];
  for await (const chunk of await g.chatCompletions({ ...chat, stream: true })) chunks.push(chunk);
  assert.equal(chunks[0].choices[0].delta.content, 'other');
  assert.deepEqual(w.calls, [id, 'other']);
  assert.ok(!g.sources()[0].freeQuota.blocked);
  assert.ok(g.sources()[0].cooldownUntil > Date.now());
});

test('sixth request switches before sending to Google and leaves its daily budget intact', async t => {
  const w = workspace(t, { GEMINI_MODELS: id });
  w.confirm();
  const g = await w.start();
  for (let i = 0; i < 6; i++) await g.chatCompletions(chat);
  assert.deepEqual(w.calls, [...Array(5).fill(id), 'other']);
  assert.equal(g.sources()[0].quota.remaining.dailyRequests, 15);
});

const lite = 'gemini-3.5-flash-lite';
function allGoogle(t, env) {
  const w = workspace(t, env);
  w.mock.rows = [...googleModels.keys()].map(id => ({ id: 'models/' + id }));
  w.mock.html = [...googleModels.values()].filter(m => !m.id.startsWith('gemma-')).map(m =>
    html.replace('Gemini Helium', m.title).replaceAll(id, m.id)
      .replace('Input price', m.id === 'gemini-2.5-flash-lite' ? 'Input price (text, image, video)' : 'Input price')
  ).concat('## [Gemma 4](https://gemma.ai/models/gemma-4/model-card/) {#gemma-4}\n' +
    html.slice(html.indexOf('<table>')).replace(' (including thinking tokens)', '')).join('\n');
  return w;
}

test('one Google key enables ten vetted chat models with independent daily limits', async t => {
  const w = allGoogle(t);
  w.mock.rows.push({ id: 'models/gemini-4-neon', free: true });
  assert.deepEqual((await w.start()).sources()[0].enabledModels, []);
  w.confirm();
  const g = await w.start();
  const s = g.sources()[0];
  assert.equal(s.enabledModels.length, 10);
  assert.deepEqual(s.enabledModels, [...googleModels.keys()]);
  assert.equal(s.modelQuotas[id].daily, 20);
  assert.equal(s.modelQuotas['gemini-3.5-flash-lite'].daily, 500);
  assert.equal(s.modelQuotas['gemma-4-31b-it'].daily, 14400);
  assert.equal(s.modelQuotas['gemma-4-26b-a4b-it'].rpm, 30);
  assert.ok(!s.quota);
  w.mock.html = w.mock.html.replace('Free of charge', 'Paid').replace('Gemma 4]', 'New Gemma]');
  await g.refreshModels();
  assert.deepEqual(g.sources()[0].enabledModels, s.enabledModels.filter(m => m !== id && !m.startsWith('gemma-')));
  w.env.GEMINI_API_KEY = 'changed';
  assert.deepEqual((await w.start()).sources()[0].enabledModels, []);
});

test('desktop preserves saved Helium limits, key-only records share previous usage', async t => {
  const w = allGoogle(t);
  const dir = join(w.root, '.tfm');
  mkdirSync(dir);
  const key = w.env.GEMINI_API_KEY;
  delete w.env.GEMINI_API_KEY;
  const save = extra => writeFileSync(join(dir, 'providers.local.json'),
    JSON.stringify({ gemini: { key, ...extra } }), { mode: 0o600 });
  save({ models: 'models/' + id, daily: '20' });
  w.confirm();
  const g = await w.start();
  assert.deepEqual(g.sources()[0].enabledModels, [id]);
  assert.equal(g.sources()[0].quota.remaining.dailyRequests, 20);
  await g.chatCompletions(chat);
  save({ models: id, daily: '20' });
  const saved = (await w.start()).sources()[0];
  assert.deepEqual(saved.enabledModels, [id]);
  assert.equal(saved.quota.remaining.dailyRequests, 19);
  save({});
  const defaults = (await w.start()).sources()[0];
  assert.deepEqual(defaults.enabledModels, [...googleModels.keys()]);
  assert.equal(defaults.modelQuotas[id].remaining.dailyRequests, 19);
  save({ models: id, daily: '2' });
  const single = (await w.start()).sources()[0];
  assert.deepEqual(single.enabledModels, [id]);
  assert.equal(single.quota.remaining.dailyRequests, 1);
  Object.assign(w.env, { GEMINI_API_KEY: key, GEMINI_MODELS: id, GEMINI_DAILY: '20' });
  const external = (await w.start()).sources()[0];
  assert.deepEqual(external.enabledModels, [id]);
  assert.equal(external.quota.remaining.dailyRequests, 19);
});

test('a daily denial persists for just that Google model, minute limits advance within Google', async t => {
  const w = allGoogle(t);
  w.confirm();
  w.mock.fail = id;
  w.mock.wrap = true;
  w.mock.error = { code: 429, status: 'RESOURCE_EXHAUSTED', details: [
    { violations: [{ quotaMetric: 'generate_content_free_tier_requests_per_day' }] },
  ] };
  const g = await w.start();
  await g.chatCompletions(chat);
  assert.deepEqual(w.calls, [id, lite]);
  assert.equal(g.sources()[0].modelQuotas[id].remaining.dailyRequests, 0);
  assert.ok(!g.sources()[0].freeQuota.blocked);
  const next = await w.start();
  w.mock.fail = lite;
  w.mock.error = { code: 429, message: 'RequestsPerMinute' };
  await next.chatCompletions(chat);
  assert.deepEqual(w.calls, [id, lite, lite, 'gemini-3.1-flash-lite']);
  const status = next.sources()[0].modelQuotas;
  assert.equal(status[lite].remaining.dailyRequests, 498);
  assert.ok(status[lite].cooldownUntil > Date.now());
  assert.equal(status[id].remaining.dailyRequests, 0);
  assert.equal(status['gemini-3.1-flash-lite'].remaining.dailyRequests, 499);
});

test('local RPM and daily limits advance to another Google model, then a separate channel', async t => {
  const w = allGoogle(t);
  w.confirm();
  const g = await w.start();
  for (let i = 0; i < 6; i++) await g.chatCompletions(chat);
  assert.deepEqual(w.calls, [...Array(5).fill(id), lite]);
  for (const budget of g.config.providers[0].modelBudgets.values()) {
    g.quotas.exhaustDaily(budget.quotaGroup, budget.quota);
  }
  await g.chatCompletions(chat);
  assert.equal(w.calls.at(-1), 'other');
});

test('explicit Google account cap and pinned model are respected', async t => {
  const w = allGoogle(t, { GEMINI_DAILY: '1' });
  w.confirm();
  const g = await w.start();
  await g.chatCompletions({ ...chat, model: 'gemini/' + lite });
  await g.chatCompletions(chat);
  assert.deepEqual(w.calls, [lite, 'other']);
});

test('a catalog model denied to this project cools down without disabling the other models', async t => {
  const w = allGoogle(t);
  w.confirm();
  w.mock.fail = id;
  w.mock.error = { code: 404, status: 'NOT_FOUND' };
  const g = await w.start();
  await g.chatCompletions(chat);
  await g.chatCompletions(chat);
  assert.deepEqual(w.calls, [id, lite, lite]);
  assert.ok(g.sources()[0].modelQuotas[id].cooldownUntil > Date.now() + 3_500_000);
});
