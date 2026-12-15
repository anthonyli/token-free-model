import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createPageOnConversation, transformPageOnSlide } from '../examples/pageon.js';
import { startGatewayServer } from '../src/index.js';
import { bodyOf, provider, reply, reviewed, upstream } from './helpers.js';

const outline = '第一页 城市出行\n第二页 骑行与公交';
const revision = '骑行到站，换乘公交。';
const env = { PAGEON_KEY: 'mock-pageon-key', OTHER_KEY: 'mock-other-key' };
const source = id => reviewed(provider(id, `https://${id}.invalid/v1`));

test('独立 HTTP 网关用两把 Key 生成大纲和改写，验证切换、会话及用量隔离', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tf-pageon-'));
  const calls = [], catalogs = [];
  let running;
  t.after(async () => {
    await running?.shutdown({ timeoutMs: 100 });
    await rm(dir, { recursive: true, force: true });
  });
  running = await startGatewayServer({
    providers: ['a', 'b', 'c'].map(source),
    quotaFile: join(dir, 'quota.sqlite'), cooldownMs: 1,
    routing: { waitMs: 0, maxTotalAttempts: 3 },
    server: {
      port: 0, apiKeyEnvs: ['PAGEON_KEY', 'OTHER_KEY'],
      products: {
        PAGEON_KEY: { models: ['a/m', 'b/m'], maxConcurrency: 2, quota: { totalRequests: 2 } },
        OTHER_KEY: { models: ['a/m', 'b/m', 'c/m'] },
      },
    },
  }, {
    env, fetch: async (url, init) => {
      const id = new URL(url).hostname.split('.')[0];
      if (init.method === 'GET') {
        assert.equal(url, `https://${id}.invalid/v1/models`);
        assert.equal(init.body, undefined);
        catalogs.push(id);
        return Response.json({ data: [{ id: 'm', free: true }] });
      }
      const { messages } = JSON.parse(init.body);
      const headers = new Headers(init.headers);
      calls.push({ id, messages, auth: headers.get('authorization'), session: headers.get('x-tfm-session-id') });
      if (calls.length === 1) return Response.json({ error: { message: 'quota exhausted' } }, {
        status: 402, headers: { 'Retry-After': '0.001' },
      });
      const content = messages.length === 2 ? outline : revision;
      return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    },
  });
  const { baseURL } = running;
  assert.deepEqual(catalogs.sort(), ['a', 'b', 'c']);
  const sessionId = 'same-random-id';
  const ask = createPageOnConversation({ baseURL, apiKey: env.PAGEON_KEY, sessionId });
  const other = createPageOnConversation({ baseURL, apiKey: env.OTHER_KEY, sessionId });
  const prompt = '生成两页城市出行演示文稿大纲';
  const edit = '请将第二页改写成一句行动建议';
  assert.equal(await ask(prompt), outline);
  await delay(10); // A 已恢复，但这段对话应继续用 B。
  const slide = await ask(edit);
  assert.equal(slide, revision);
  assert.deepEqual(calls[0].messages, calls[1].messages);
  assert.deepEqual(calls[2].messages.slice(1), [
    { role: 'user', content: prompt }, { role: 'assistant', content: outline }, { role: 'user', content: edit },
  ]);
  await assert.rejects(ask('超出本产品预算'), /HTTP 429/);
  assert.equal(await other('其他产品的新任务'), outline);
  assert.deepEqual(calls.map(c => c.id), ['a', 'b', 'b', 'a']);
  assert.equal(calls[3].messages.length, 2);
  for (const call of calls) {
    assert.equal(call.auth, 'Bearer ' + call.id + '-upstream-secret');
    assert.equal(call.session, null);
  }
  async function usage(key) {
    const response = await fetch(baseURL + '/usage', { headers: { authorization: 'Bearer ' + key } });
    assert.equal(response.status, 200);
    const { requests, attempts, switches, succeeded, rejected } = await response.json();
    return { requests, attempts, switches, succeeded, rejected };
  }
  assert.deepEqual(await usage(env.PAGEON_KEY), { requests: 2, attempts: 3, switches: 1, succeeded: 2, rejected: 1 });
  assert.deepEqual(await usage(env.OTHER_KEY), { requests: 1, attempts: 1, switches: 0, succeeded: 1, rejected: 0 });
});

test('PageOn 转换只传纯文本构造的 HTML，不携带产品凭据', async () => {
  const POST = async request => {
    assert.equal(request.headers.get('authorization'), null);
    const form = await request.formData();
    const html = await form.get('file').text();
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(html.includes('A &amp; B'));
    assert.ok(!html.includes('<script>'));
    return Response.json({ ok: true });
  };
  const result = await transformPageOnSlide(POST, { title: 'A & B', content: '<script>test</script>' });
  assert.equal(result.ok, true);
});

test('PageOn 每次新建任务生成独立会话，截断的回复不进入历史', async t => {
  const sent = [];
  const baseURL = await upstream(t, async (req, res) => {
    const body = await bodyOf(req);
    sent.push({ session: req.headers['x-tfm-session-id'], ...body });
    if (sent.length === 1) {
      res.end(JSON.stringify({ choices: [{ message: { content: '未完成稿' }, finish_reason: 'length' }] }));
    } else reply(res, revision);
  });
  const options = { baseURL, apiKey: env.PAGEON_KEY };
  const ask = createPageOnConversation(options);
  await assert.rejects(ask('不要保留本轮'), /未返回完整内容/);
  assert.equal(await ask('重新生成'), revision);
  assert.equal(await createPageOnConversation(options)('另一个任务'), revision);
  assert.ok(sent[0].session);
  assert.equal(sent[0].session, sent[1].session);
  assert.notEqual(sent[1].session, sent[2].session);
  assert.equal(sent[1].model, 'auto');
  assert.deepEqual(sent[1].messages.slice(1), [{ role: 'user', content: '重新生成' }]);
});
