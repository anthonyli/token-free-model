import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startGatewayServer } from '../src/index.js';
import { bodyOf, productFixture, provider, reviewed, upstream } from './helpers.js';

const tasks = {
  image: { id: 'pic', path: '/images/generations', input: { prompt: '海边', size: '512x512' },
    reply: { data: [{ b64_json: 'YWJj' }] } },
  video: { id: 'clip', path: '/videos', input: { prompt: '海浪', seconds: '4' },
    reply: { id: 'video-test', status: 'queued' } },
  audio: { id: 'voice', path: '/audio/speech', input: { input: '你好', voice: 'demo' },
    reply: Buffer.from([0x49, 0x44, 0x33, 0, 0xff, 0x80]) },
  embedding: { id: 'vec', path: '/embeddings', input: { input: ['甲', '乙'] },
    reply: { data: [{ index: 0, embedding: [0.1, -0.2] }, { index: 1, embedding: [0.2, 0.4] }] } },
  rerank: { id: 'rank', path: '/rerank', input: { query: '海', documents: ['天空', '海浪'] },
    reply: { results: [{ index: 1, relevance_score: 0.9 }] } },
};
const models = Object.entries(tasks).map(([type, task]) => ({ id: task.id, outputs: [type] }));
const reader = { id: 'reader', inputs: ['text', 'image'], outputs: ['text'] };
const env = { APP_KEY: 'app-media-key', FULL_KEY: 'full-media-key' };

async function fixture(t, { inside = models, outside = models, router = false } = {}) {
  const calls = [];
  const failures = [];
  const url = await upstream(t, async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/router/models') {
      return res.end(JSON.stringify({ data: [{
        id: 'org/paint:free', outputs: ['image'], pricing: { prompt: '0', completion: '0', image: '0' },
      }] }));
    }
    const body = await bodyOf(req);
    calls.push({ path: req.url, method: req.method, body, auth: req.headers.authorization, session: req.headers['x-tfm-session-id'] });
    if (failures.length) {
      res.writeHead(failures.shift());
      return res.end('{"error":{}}');
    }
    const path = req.url.replace(/^\/v1\/[^/]+/, '');
    const task = path === '/images' ? tasks.image : Object.values(tasks).find(item => item.path === path);
    if (!task) { res.writeHead(400); return res.end('{}'); }
    if (task === tasks.audio) {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      return res.end(task.reply);
    }
    res.writeHead(task === tasks.video ? 202 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(task.reply));
  });
  const source = (id, models, options) => provider(id, url + '/' + id, { models, ...options });
  const providers = router ? [reviewed(source('router', undefined, { kind: 'openrouter' }), ['org/paint:free'])] : [
    source('paid', models, { free: false }), source('off', models, { catalogOnly: true }),
    source('outside', outside), source('inside', [reader, ...inside]),
  ];
  const groups = {
    mixed: ['inside/reader', 'paid/pic', 'off/pic', ...inside.map(m => 'inside/' + m.id)],
    private: ['outside/pic'],
  };
  const running = await startGatewayServer(productFixture(t, {
    providers, groups, cooldownMs: 1, routing: { waitMs: 0 },
    server: { port: 0, apiKeyEnvs: ['APP_KEY', 'FULL_KEY'], keyGroups: { APP_KEY: ['mixed'] } },
  }), { env });
  t.after(() => running.shutdown({ timeoutMs: 100 }));
  const post = (task, model, key = env.APP_KEY, session, input = task.input) => {
    const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    if (session) headers['X-TFM-Session-Id'] = session;
    return fetch(running.baseURL + task.path, { method: 'POST', headers, body: JSON.stringify({ model, ...input }) });
  };
  async function list(type, key) {
    const res = await fetch(running.baseURL + '/models?type=' + type, { headers: { Authorization: 'Bearer ' + key } });
    assert.equal(res.status, 200);
    return (await res.json()).data.map(row => row.id).sort();
  }
  return { post, list, calls, failures };
}

async function checkResult(response, task) {
  assert.ok(response.ok, String(response.status));
  if (task === tasks.audio) {
    assert.equal(response.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), task.reply);
  } else if (task === tasks.video) {
    const job = await response.json();
    assert.ok(typeof job.id === 'string' && job.id.length > 0);
    assert.equal(job.status, 'queued');
  } else assert.deepEqual(await response.json(), task.reply);
}

function sent(source, task, model = task.id, path = task.path) {
  return { path: '/v1/' + source + path, method: 'POST', body: { ...task.input, model },
    auth: 'Bearer ' + source + '-upstream-secret', session: undefined };
}

for (const [type, task] of Object.entries(tasks)) {
  test(`${task.path} 按输出类型选免费模型，组内失败后只走同类组外来源`, async t => {
    const { post, list, calls, failures } = await fixture(t);
    assert.deepEqual(await list(type, env.FULL_KEY), [
      'auto', ...(type === 'image' ? ['group/image'] : []), 'group/mixed', 'group/private', 'inside/' + task.id, 'outside/' + task.id,
    ]);
    assert.deepEqual(await list(type, env.APP_KEY), ['auto', 'group/mixed']);
    await checkResult(await post(task, 'auto', env.FULL_KEY), task);
    await checkResult(await post(task, 'group/mixed', env.FULL_KEY), task);
    failures.push(503);
    await checkResult(await post(task, 'auto', env.APP_KEY, 'thread-a'), task);
    assert.deepEqual(calls, [sent('outside', task), sent('inside', task), sent('inside', task), sent('outside', task)]);
    for (const model of ['inside/' + task.id, 'group/private']) {
      const res = await post(task, model);
      assert.equal(res.status, 403);
      await res.text();
    }
    assert.equal(calls.length, 4);
  });
}

test('内置生图组只用于图片接口，不会和图片理解或其他媒体混用', async t => {
  const { post, list, calls } = await fixture(t);
  const names = await list('text', env.FULL_KEY);
  assert.ok(names.includes('group/vision') && !names.includes('group/image'));
  await checkResult(await post(tasks.image, 'group/image', env.FULL_KEY), tasks.image);
  for (const [task, group] of [[tasks.image, 'vision'], [tasks.audio, 'image']]) {
    const res = await post(task, 'group/' + group, env.FULL_KEY);
    assert.equal(res.status, 503);
    await res.text();
  }
  assert.deepEqual(calls, [sent('outside', tasks.image)]);
});

test('同一会话中生图切换到组外，不改变语音路由，两种任务各自保留成功模型', async t => {
  const both = [{ id: 'multi', outputs: ['image', 'audio'] }];
  const { post, calls, failures } = await fixture(t, { inside: both, outside: both });
  failures.push(429);
  const ask = async (task, session = 'thread-a') => checkResult(await post(task, 'auto', env.APP_KEY, session), task);
  await ask(tasks.image);
  await delay(5);
  await ask(tasks.audio);
  await ask(tasks.image);
  await ask(tasks.audio);
  await ask(tasks.image, 'thread-b');
  assert.deepEqual(calls, [
    sent('inside', tasks.image, 'multi'), sent('outside', tasks.image, 'multi'),
    sent('inside', tasks.audio, 'multi'), sent('outside', tasks.image, 'multi'),
    sent('inside', tasks.audio, 'multi'), sent('inside', tasks.image, 'multi'),
  ]);
});

test('没有可用图片模型时不调用看图、付费或仅目录来源，参数不完整也不触发请求', async t => {
  const { post, calls } = await fixture(t, { inside: [], outside: [reader] });
  const res = await post(tasks.image, 'auto');
  assert.equal(res.status, 503);
  await res.text();
  for (const task of Object.values(tasks)) {
    const invalid = await post(task, 'group/mixed', env.APP_KEY, undefined, {});
    assert.equal(invalid.status, 400);
    await invalid.text();
  }
  assert.deepEqual(calls, []);
});

test('OpenRouter 生图使用 /images 并保留完整上游模型 ID', async t => {
  const { post, calls } = await fixture(t, { router: true });
  await checkResult(await post(tasks.image, 'auto', env.FULL_KEY), tasks.image);
  assert.deepEqual(calls, [sent('router', tasks.image, 'org/paint:free', '/images')]);
});

test('视频任务使用原 Key、渠道和任务号查询，忽略第三方轮询地址，不会重复提交', async t => {
  const calls = [];
  const url = await upstream(t, async (req, res) => {
    calls.push([req.method, req.url, req.headers.authorization]);
    if (req.method === 'POST') {
      await bodyOf(req);
      return res.end(JSON.stringify({ id: 'job-7', status: 'queued', polling_url: 'https://other.invalid' }));
    }
    if (req.url.endsWith('/content?index=0')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.end(Buffer.from([1, 2, 3]));
    }
    res.end(JSON.stringify({ id: 'job-7', status: 'completed', unsigned_urls: ['https://other.invalid/content'] }));
  });
  const running = await startGatewayServer(productFixture(t, {
    providers: [provider('studio', url, { models: [{ id: 'clip', outputs: ['video'] }] })],
    groups: { 设计: ['studio/clip'] },
    server: { port: 0, apiKeyEnvs: Object.keys(env), keyGroups: { APP_KEY: ['设计'] } },
  }), { env });
  t.after(() => running.shutdown({ timeoutMs: 100 }));
  const auth = key => ({ Authorization: 'Bearer ' + key });
  const created = await fetch(running.baseURL + '/videos', {
    method: 'POST', headers: { ...auth(env.APP_KEY), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'auto', prompt: '海浪' }),
  });
  const job = await created.json();
  assert.equal(job.polling_url, '/v1/videos/' + job.id);
  const get = (path, key = env.APP_KEY) => fetch(new URL(path, running.baseURL), { headers: auth(key) });
  assert.equal((await get(job.polling_url, env.FULL_KEY)).status, 404);
  const result = await (await get(job.polling_url)).json();
  assert.equal(result.id, job.id);
  assert.deepEqual(result.unsigned_urls, [job.polling_url + '/content?index=0']);
  const content = await get(result.unsigned_urls[0]);
  assert.equal(content.headers.get('content-type'), 'video/mp4');
  assert.deepEqual([...new Uint8Array(await content.arrayBuffer())], [1, 2, 3]);
  assert.deepEqual(calls, [
    ['POST', '/v1/videos', 'Bearer studio-upstream-secret'],
    ['GET', '/v1/videos/job-7', 'Bearer studio-upstream-secret'],
    ['GET', '/v1/videos/job-7/content?index=0', 'Bearer studio-upstream-secret'],
  ]);
});
