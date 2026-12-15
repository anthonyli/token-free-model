import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGateway } from '../src/gateway.js';
import { freeKeyController, freeKeyHash, saveFreeKey } from '../src/free-keys.js';
import { pricing } from '../src/pricing.js';
import { defaultConfig } from '../src/presets.js';
import { loadWorkspace } from '../src/workspace.js';
import { pageSources } from '../src/official-pages.js';
import { deferred } from './helpers.js';

const key = 'demo-quota-key', account = 'b'.repeat(32);
const day = Date.parse('2026-12-15T02:00:00Z');
const messages = [{ role: 'user', content: 'hi' }];
const cfModel = '@cf/meta/llama-3.2-1b-instruct';
const free = { tier: 'free', status: 'free', character_count: 9997, character_limit: 10000,
  max_credit_limit_extension: 0, current_overage: { amount: '0' } };
const analytics = used => ({ data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: used } }] }] } } });
const audio = input => ({ model: 'elevenlabs/eleven_v3', input, voice: 'demo' });

async function fixture(t, id, mock) {
  const root = mkdtempSync(join(tmpdir(), 'tf-quotas-'));
  const env = { TFM_HOME: root, PUBLIC_CATALOG: '0', KILO_FREE: '0', CLOUDFLARE_ACCOUNT_ID: account,
    [id.toUpperCase() + '_API_KEY']: key, [id.toUpperCase() + '_TRIAL']: '1' };
  const page = pageSources[id];
  const load = () => {
    const { config, dir, env: values } = loadWorkspace({ env, desktop: true });
    return { providers: config.providers, dir, env: values };
  };
  const { dir } = load();
  const requests = [];
  const fetch = async (url, init) => {
    requests.push({ url, ...init });
    if (url === page.url) return new Response((mock.page ?? page.proof.join('\n')));
    if (url.endsWith('/user/subscription') || url.endsWith('/graphql')) return mock.check();
    return mock.infer();
  };
  const start = async () => {
    const input = load();
    const g = await createGateway({ providers: input.providers }, { env: input.env, fetch });
    t.after(() => g.close());
    return { g, status: () => g.sources().find(s => s.provider === id), ctl: freeKeyController(g, dir, load) };
  };
  saveFreeKey(id, true, load(), dir);
  const running = await start();
  t.after(() => {
    for (const req of requests.filter(x => x.url === page.url)) {
      assert.equal(req.method, 'GET');
      assert.ok(!JSON.stringify(req.headers).includes(key));
    }
    assert.ok(!JSON.stringify(running.status()).includes(key));
    assert.ok(!readFileSync(join(dir, 'free-keys.local.json'), 'utf8').includes(key));
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { ...running, start, requests, load, env };
}

test('订阅同步、发音前后查询与剩余字符拦截，归零立即停用，到账重新核验', async t => {
  let data = free, sent = 0;
  const { g, status, requests } = await fixture(t, 'elevenlabs', {
    check: () => Response.json(data),
    infer() {
      sent++;
      data = { ...free, character_count: 10000 };
      return new Response('mp3', { headers: { 'Content-Type': 'audio/mpeg' } });
    },
  });
  assert.equal(status().freeQuota.remaining, 3);
  assert.equal(status().mediaModels.length, 5);
  await assert.rejects(g.call('audio', audio('test')), { code: 'insufficient_free_quota' });
  assert.equal(sent, 0);
  assert.equal((await g.call('audio', audio('abc'))).toString(), 'mp3');
  assert.equal(status().freeQuota.remaining, 0);
  assert.deepEqual(status().mediaModels, []);
  await assert.rejects(g.call('audio', audio('a')), /用尽/);
  assert.equal(sent, 1);
  const checks = requests.filter(r => r.url === 'https://api.elevenlabs.io/v1/user/subscription');
  assert.equal(checks.length, 4);
  assert.ok(checks.every(r => r.method === 'GET' && r.headers['xi-api-key'] === key && !r.body &&
    r.redirect === 'error' && r.credentials === 'omit' && r.cache === 'no-store'));
  data = free;
  await g.refreshModels();
  assert.equal(status().mediaModels.length, 5);
  data = { ...free, tier: 'creator' };
  await assert.rejects(g.call('audio', audio('abc')), /Free/);
  assert.equal(sent, 1);
  assert.deepEqual(status().mediaModels, []);
});

test('无法排除付费、无权限、过期或订阅返回异常均不放行，查询报错不泄露凭据', async t => {
  let result = () => Response.json(free);
  const { g, status, requests } = await fixture(t, 'elevenlabs', { check: () => result() });
  for (const fn of [
    ...[{ status: 'free_disabled' }, { tier: 'starter' }, { character_count: -1 }, { character_limit: '10000' },
      { character_count: undefined }, { max_credit_limit_extension: 'unlimited' }, { max_credit_limit_extension: undefined },
      { can_extend_character_limit: true }, { allowed_to_extend_character_limit: true },
      { current_overage: { amount: '2' } }, { character_limit: 12000 }]
      .map(changes => () => Response.json({ ...free, ...changes })),
    () => Response.json({ error: key }, { status: 403 }), () => { throw Error(key); },
    () => new Response(key, { status: 302 }), () => new Response('invalid'),
  ]) {
    result = fn;
    await g.refreshModels();
    assert.deepEqual(status().mediaModels, []);
    assert.ok(status().freeQuota.blocked);
    assert.ok(!JSON.stringify(status()).includes(key));
  }
  assert.ok(requests.every(r => r.method === 'GET'));
});

test('语音额度查询中更换密钥，旧余额不能启用或调用新账号', async t => {
  const wait = deferred(), started = deferred();
  let slow = false, sent = 0;
  const { g, status, env, load } = await fixture(t, 'elevenlabs', {
    check: async () => {
      if (slow) { started.resolve(); await wait.promise; }
      return Response.json(free);
    },
    infer() { sent++; },
  });
  slow = true;
  const call = g.call('audio', audio('abc'));
  await started.promise;
  await assert.rejects(g.call('audio', audio('ab')), { code: 'gateway_busy' });
  env.ELEVENLABS_API_KEY = 'new-key';
  await g.replaceProvider('elevenlabs', load());
  wait.resolve();
  await assert.rejects(call);
  assert.equal(status().freeQuota, undefined);
  assert.deepEqual(status().mediaModels, []);
  assert.equal(sent, 0);
});

test('Cloudflare 查询 UTC 当日用量，忽略付费专属型号和未列出的型号，达到上限后重启仍停用', async t => {
  let now = day, used = 250.5;
  t.mock.method(Date, 'now', () => now);
  const paid = '@cf/qwen/qwen3.8-27b';
  const page = pageSources.cloudflare.proof.join('\n').replace('## Pay with', ', `' + paid + '`. ## Pay with') + '\n| ' + paid + ' |';
  const { g, status, start, requests } = await fixture(t, 'cloudflare', { page, check: () => Response.json(analytics(used)) });
  assert.deepEqual(status().enabledModels, [cfModel]);
  assert.match(status().priceStatus.disabled.find(x => x.id === paid).reason, /付费/);
  assert.equal(status().freeQuota.estimated, true);
  assert.equal(status().freeQuota.remaining, 9749);
  assert.ok(!JSON.stringify(status()).includes(account));
  const req = requests[1];
  assert.equal(req.url, 'https://api.cloudflare.com/client/v4/graphql');
  assert.equal(req.method, 'POST');
  assert.equal(req.redirect, 'error');
  assert.equal(req.headers.Authorization, 'Bearer ' + key);
  const body = JSON.parse(req.body);
  assert.deepEqual(body.variables, { tag: account, day: '2026-12-15' });
  assert.match(body.query, /^query .*aiInferenceAdaptiveGroups.*totalNeurons/);
  used = 10000;
  await g.refreshModels();
  assert.deepEqual(status().enabledModels, []);
  assert.ok(status().freeQuota.blocked);
  used = 10;
  const next = await start();
  assert.ok(next.status().freeQuota.blocked);
  assert.equal(requests.filter(x => x.url.endsWith('/graphql')).length, 2);
  now += 86_400_000;
  await next.g.refreshModels();
  assert.equal(next.status().freeQuota.remaining, 9990);
  assert.deepEqual(next.status().enabledModels, [cfModel]);
});

test('Cloudflare 分析无权限或无结果不捏造余额，临时繁忙与 3036 的处理不同', async t => {
  let now = day, code = 3040, sent = 0, data = { errors: [{ message: key }] };
  t.mock.method(Date, 'now', () => now);
  const { g, status } = await fixture(t, 'cloudflare', {
    check: () => Response.json(data),
    infer() { sent++; return Response.json({ errors: [{ code }] }, { status: 429 }); },
  });
  const request = () => g.chatCompletions({ model: 'cloudflare/' + cfModel, messages });
  for (const invalid of [data, { ...analytics(3), ...data }, analytics(-1), analytics(null), analytics('10'), {}]) {
    data = invalid;
    await g.refreshModels();
    assert.equal(status().freeQuota.remaining, undefined);
    assert.match(status().freeQuota.summary, /无法确认/);
  }
  await assert.rejects(request(), { code: 'upstream_rate_limited' });
  assert.deepEqual(status().enabledModels, [cfModel]);
  now += 61_000;
  code = 3036;
  await assert.rejects(request(), { code: 'upstream_quota_exhausted' });
  await g.refreshModels();
  await assert.rejects(request(), /今日免费额度已用尽/);
  assert.equal(sent, 2);
});

for (const [id, statusCode, error] of [
  ['rime', 403, { error: { code: 'insufficient_credits' } }],
  ['scaledown', 402, {}],
  ['unisound', 401, { code: 220107 }],
  ['unisound', 200, { error: { code: '220109' } }],
]) test(id + ' 额度不足停用整个渠道，刷新和重启保持停用，须重新确认 ' + statusCode, async t => {
  t.mock.method(Date, 'now', () => day);
  let sent = 0;
  const { g, status, start, ctl } = await fixture(t, id, {
    infer() { sent++; return Response.json(error, { status: statusCode }); },
  });
  const revision = ctl.details(id).freeKeyRevision;
  const request = gateway => id === 'rime' ? gateway.call('audio', { input: 'hello', model: 'rime/coda' }) :
    gateway.chatCompletions({ messages, model: id === 'scaledown' ? 'scaledown/summarize' : 'unisound/u2-flash' });
  assert.equal(status().freeQuota.remaining, undefined);
  await assert.rejects(request(g), { code: 'upstream_quota_exhausted' });
  assert.equal(ctl.details(id).freeKeyConfirmed, false);
  assert.throws(() => ctl.set(id, true, revision));
  assert.ok(status().freeQuota.blocked);
  assert.deepEqual([...status().enabledModels, ...status().mediaModels], []);
  await g.refreshModels();
  await assert.rejects(request(g), /重新确认/);
  const next = await start();
  await assert.rejects(request(next.g), /重新确认/);
  assert.equal(sent, 1);
  next.ctl.set(id, true, next.ctl.details(id).freeKeyRevision);
  await next.g.refreshModels(id);
  assert.ok(next.status().mediaModels.length + next.status().enabledModels.length > 0);
});

test('流式请求收到非 SSE 的 JSON 额度错误时同样停用，不会在冷却后重试', async t => {
  const { g, status } = await fixture(t, 'unisound', {
    infer: () => Response.json({ error: { code: 220107 } }),
  });
  await assert.rejects(g.chatCompletions({ model: 'unisound/u2-flash', stream: true, messages }),
    { code: 'upstream_quota_exhausted' });
  assert.equal(status().freeQuota.blocked, true);
  assert.deepEqual(status().enabledModels, []);
});

test('切换自定义价格目录不能替代当前密钥确认，也不能覆盖官网自动扣费公告', async t => {
  const env = { RIME_API_KEY: key, RIME_TRIAL: '1' };
  const rules = structuredClone(pricing);
  rules.channels.rime = 'standard';
  const text = pageSources.rime.proof.join(' ');
  let page = text;
  const cfg = defaultConfig(env, { probeLocal: false });
  const g = await createGateway({ ...cfg, pricing: rules }, { env, fetch: async url => {
    if (url === pageSources.rime.url) return new Response(page);
    return Response.json({ data: [{ id: 'coda', free: true }] });
  } });
  t.after(() => g.close());
  const models = () => g.sources().find(s => s.provider === 'rime').mediaModels;
  assert.deepEqual(models(), []);
  cfg.providers.find(p => p.id === 'rime').freeKeyHash = freeKeyHash('rime', key);
  await g.replaceProvider('rime', { providers: cfg.providers, env });
  assert.deepEqual(models(), ['coda']);
  for (const note of ['免费额度用完后将自动扣费', 'All API usage will be billed automatically once credits run out.']) {
    page = text + ' ' + note;
    await g.refreshModels();
    assert.deepEqual(models(), []);
  }
});

test('额度不足响应在配置热更新后到达，只停用同一把密钥', async t => {
  for (const rotate of [false, true]) {
    const wait = deferred(), started = deferred();
    const { g, status, env, load, ctl } = await fixture(t, 'unisound', {
      async infer() {
        started.resolve();
        await wait.promise;
        return Response.json({ code: 220107 }, { status: 401 });
      },
    });
    const call = g.chatCompletions({ model: 'unisound/u2-flash', messages });
    await started.promise;
    if (rotate) env.UNISOUND_API_KEY = 'second-test-credential';
    const changed = load();
    changed.providers.find(p => p.id === 'unisound').requestsPerMinute = 12;
    await g.replaceProvider('unisound', changed);
    if (rotate) {
      ctl.set('unisound', true, ctl.details('unisound').freeKeyRevision);
      await g.refreshModels('unisound');
    }
    wait.resolve();
    await assert.rejects(call);
    assert.equal(!!status().freeQuota.blocked, !rotate);
    assert.equal(ctl.details('unisound').freeKeyConfirmed, rotate);
  }
});
