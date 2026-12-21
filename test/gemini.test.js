import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
    if (url.startsWith(api + '/')) assert.equal(key, 'Bearer ' + env.GEMINI_API_KEY);
    else assert.equal(key, undefined);
    if (url === api + '/models') return Response.json({ data: mock.rows });
    if (url === 'https://backup.test/v1/models') return Response.json({ data: [{ id: 'other', free: true }] });
    const { model, stream } = JSON.parse(init.body);
    calls.push(model);
    if (url === api + '/chat/completions' && mock.error) return Response.json({ error: mock.error }, { status: 429 });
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
  return { env, calls, mock, confirm, start };
}

test('Gemini defaults, prefixed catalog and key-bound free tier approval', async t => {
  const entry = freeDirectory().providers.gemini;
  assert.equal(entry.defaultModel, id);
  assert.equal(entry.daily, 20);
  assert.match(entry.freeKeyConsent, /免费层级/);
  const w = workspace(t);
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
  const w = workspace(t);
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
  const w = workspace(t);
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
  const w = workspace(t);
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
  const w = workspace(t);
  w.confirm();
  const g = await w.start();
  for (let i = 0; i < 6; i++) await g.chatCompletions(chat);
  assert.deepEqual(w.calls, [...Array(5).fill(id), 'other']);
  assert.equal(g.sources()[0].quota.remaining.dailyRequests, 15);
});
