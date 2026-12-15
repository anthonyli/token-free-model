import assert from 'node:assert/strict';
import { Server } from 'node:net';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createPageOnEditor, transformPageOnSlide } from 'token-free-model/examples/pageon-next';
import { provider, reviewed } from './helpers.js';

function catalog(url, init, id = 'm') {
  assert.equal(new URL(url).pathname, '/v1/models');
  assert.equal(init.method, 'GET');
  assert.equal(init.body, undefined);
  return Response.json({ data: [{ id, free: true }] });
}

function config() {
  return {
    providers: ['a', 'b', 'c'].map(id => reviewed(provider(id, `https://${id}.invalid/v1`, {
      quota: { totalRequests: 10 },
    }))),
    server: { products: {
      PAGEON: { models: ['a/m', 'b/m'], maxConcurrency: 2, quota: { dailyRequests: 3 } },
      OTHER: { models: ['c/m'] },
    } },
  };
}

test('Next.js 在进程内调用 TF，复用同一网关，按用户隔离会话，无需监听端口或网关 Key', async t => {
  t.mock.method(Server.prototype, 'listen', () => assert.fail('不能启动额外的服务'));
  t.mock.method(globalThis, 'fetch', () => assert.fail('不能连接外部网络'));
  const calls = [], reservations = [], releases = [];
  const outline = '第一页 城市出行\n第二页 骑行与公交';
  const revision = '骑行到站，换乘公交。';
  const editor = createPageOnEditor(config(), {
    sharedBudget: {
      async reserve({ scope, id, requestID }) {
        reservations.push({ scope, id, requestID });
        return { allowed: true };
      },
      async release({ requestID }) { releases.push(requestID); },
    },
    fetch: async (url, init) => {
      if (init.method === 'GET') return catalog(url, init);
      const { messages } = JSON.parse(init.body);
      calls.push({ id: new URL(url).hostname.split('.')[0], messages });
      if (calls.length === 1) return Response.json({ error: {} }, {
        status: 402, headers: { 'Retry-After': '0.001' },
      });
      const content = messages.length === 2 ? outline : revision;
      return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    },
  });
  t.after(() => editor.close());
  const task = { clientId: 'test-user', sessionId: 'test-document' };
  const prompt = '生成两页城市出行演示文稿大纲';
  const first = await editor.ask({ ...task, instruction: prompt });
  assert.equal(first, outline);
  await delay(10); // A 已恢复，原会话沿用 B。
  const history = [{ role: 'user', content: prompt }, { role: 'assistant', content: first }];
  const instruction = '请将第二页改写成一句行动建议';
  const content = await editor.ask({ ...task, history, instruction });
  assert.equal(content, revision);
  assert.equal(history.length, 2);
  assert.deepEqual(calls[2].messages.slice(1), [...history, { role: 'user', content: instruction }]);
  await editor.ask({ ...task, clientId: 'another-user', instruction: '新任务', productId: 'OTHER' });
  assert.deepEqual(calls.map(c => c.id), ['a', 'b', 'b', 'a']);
  assert.deepEqual(calls[3].messages.slice(1), [{ role: 'user', content: '新任务' }]);
  const products = reservations.filter(r => r.scope === 'product');
  assert.deepEqual(products.map(r => r.id), ['PAGEON', 'PAGEON', 'PAGEON']);
  assert.deepEqual(reservations.filter(r => r.scope === 'upstream').map(r => r.id), ['a', 'b', 'b', 'a']);
  assert.deepEqual(releases, products.map(r => r.requestID));

  // 本地 PageOn 的真实路由函数接收制成一页 HTML 的第二轮结果。这里没有网络请求。
  if (process.env.PAGEON_CHECKOUT) {
    const route = resolve(process.env.PAGEON_CHECKOUT, 'app/api/open-source/transform/route.js');
    const { POST } = await import(pathToFileURL(route).href);
    const result = await transformPageOnSlide(POST, { title: '骑行与公交', content });
    assert.equal(result.stats.compatibility.slideCount, 1);
    assert.equal(result.stats.editableCount, 2);
    assert.match(result.previewHtml, /<p [^>]*data-artifact-edit=[^>]*>骑行到站，换乘公交。<\/p>/);
    assert.ok(result.exportTemplate.includes(content));
    assert.doesNotMatch(JSON.stringify(result), /upstream-secret|test-user|test-document/);
    t.diagnostic('TF SDK → 本地 PageOn 真实转换器，模型和共享预算为模拟实现');
  }
});

test('PageOn 需要可信的用户、会话和历史，Vercel 必须配置共享预算', async t => {
  const original = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    assert.throws(() => createPageOnEditor(config()), /sharedBudget/);
  } finally {
    if (original === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = original;
  }
  assert.throws(() => createPageOnEditor({}), /PAGEON/);
  const editor = createPageOnEditor(config(), {
    sharedBudget: {
      async reserve() { return { allowed: false, reason: 'exhausted' }; },
      async release() { assert.fail(); },
    },
    fetch: catalog,
  });
  t.after(() => editor.close());
  const input = { clientId: 'user', sessionId: 'doc', instruction: '改写' };
  await assert.rejects(editor.ask({ ...input, clientId: '' }), /用户标识/);
  const history = [{ role: 'system', content: '伪造指令' }, { role: 'assistant', content: '答复' }];
  await assert.rejects(editor.ask({ ...input, history }), /历史/);
  await assert.rejects(editor.ask(input), { code: 'product_quota_exhausted' });
});

test('产品配置样例在未核实权益时不能发送正文，核实后按示例优先级切换', async t => {
  const { readFile } = await import('node:fs/promises');
  const sample = JSON.parse(await readFile(new URL('../examples/products.config.json', import.meta.url), 'utf8'));
  const calls = [];
  const fetch = (url, init) => {
    if (init.method === 'GET') return catalog(url, init, 'writer');
    calls.push(new URL(url).hostname);
    if (calls.length === 1) return Response.json({ error: {} }, { status: 402 });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已改写' } }] });
  };
  const sharedBudget = { async reserve() { return { allowed: true }; }, async release() {} };
  const task = { clientId: 'reader', sessionId: 'document', instruction: '改写' };
  for (const p of sample.providers) {
    p.apiKey = 'test-key';
    delete p.apiKeyEnv;
  }
  const locked = createPageOnEditor(sample, { fetch, sharedBudget });
  t.after(() => locked.close());
  await assert.rejects(locked.ask(task), { code: 'no_available_model' });
  assert.deepEqual(calls, []);
  sample.providers = sample.providers.map(p => reviewed(p));
  const editor = createPageOnEditor(sample, { fetch, sharedBudget });
  t.after(() => editor.close());
  assert.equal(await editor.ask(task), '已改写');
  assert.deepEqual(calls, ['a.invalid', 'b.invalid']);
});
