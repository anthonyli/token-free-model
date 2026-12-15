import assert from 'node:assert/strict';
import test from 'node:test';
import { Gateway, createGateway } from '../src/index.js';
import { deferred, provider } from './helpers.js';

const url = 'https://mock.invalid/v1';
const chat = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };
const session = { sessionId: 'continuing' };
const answer = text => Response.json({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
const catalog = id => Response.json({ group: 'default', data: [{ id, outputs: ['text'], pricing: { prompt: '0', completion: '0' } }] });
const discovery = apiKey => ({ id: 'agnes', apiKey, discover: true, free: true, baseURL: url });

test('连续换 Key、移除或重试时，慢返回的旧目录既不能覆盖新目录，也不能结束新一轮同步', async t => {
  const calls = [];
  const events = [];
  const gateway = new Gateway({ providers: [discovery('first'), provider('other', 'http://localhost:4321/v1')] }, {
    onEvent: e => events.push(e),
    fetch: async (_, { headers }) => {
      if (headers.Authorization === 'Bearer other-upstream-secret') return catalog('m');
      const request = deferred();
      calls.push({ ...request, key: headers.Authorization });
      return request.promise;
    },
  });
  t.after(() => gateway.close());
  const change = key => gateway.replaceProvider('agnes', { providers: key ? [discovery(key)] : [] });
  const first = gateway.refreshModels('agnes');
  const second = change('second');
  calls[0].resolve(catalog('stale'));
  await first;
  assert.deepEqual(gateway.sources().find(s => s.provider === 'agnes').enabledModels, []);
  assert.equal(second, gateway.refreshModels('agnes'));
  assert.deepEqual(events, []);
  calls[1].resolve(catalog('now'));
  await second;
  assert.deepEqual(calls.map(c => c.key), ['Bearer first', 'Bearer second']);
  assert.deepEqual(events, [{ type: 'refreshed', provider: 'agnes' }]);
  assert.ok(gateway.models().data.some(m => m.id === 'agnes/now'));
  assert.equal(change('second'), undefined);
  assert.equal(calls.length, 2);
  const old = gateway.refreshModels();
  const current = change('third');
  calls[3].resolve(catalog('latest'));
  await current;
  calls[2].resolve(new Response(null, { status: 401 }));
  await old;
  const source = gateway.sources().find(s => s.provider === 'agnes');
  assert.deepEqual(source.enabledModels, ['latest']);
  assert.equal(source.refreshError, null);
  const pending = change('fourth');
  change(null);
  calls[4].resolve(catalog('removed'));
  await pending;
  assert.deepEqual(gateway.sources().map(s => s.provider), ['other']);
  assert.deepEqual(gateway.models().data.map(m => m.id), ['auto', 'group/chat', 'other/m']);
  assert.deepEqual(gateway.builtinGroups().find(g => g.id === 'group/chat').members, ['other/m']);
});

test('换密钥时等待空位的请求使用新密钥，已发送的请求能完成，旧失败不冻结新密钥', async t => {
  const initial = provider('groq', url, { maxConcurrency: 1 });
  const keys = [];
  const blocked = deferred();
  const g = await createGateway({ providers: [initial] }, { fetch: async (_, { headers, method }) => {
    if (method === 'GET') return catalog('m');
    keys.push(headers.Authorization);
    if (keys.length === 2) return blocked.promise;
    return answer('ok');
  } });
  t.after(() => g.close());
  await g.chatCompletions(chat, session);
  const active = g.chatCompletions({ ...chat, model: 'groq/m' });
  const waiting = g.chatCompletions(chat, session);
  assert.equal(keys.length, 2);
  g.replaceProvider('groq', { providers: [{ ...initial, apiKey: 'updated' }] });
  assert.equal(g.states.get('groq').active, 1);
  blocked.resolve(new Response(null, { status: 401 }));
  await assert.rejects(active);
  assert.equal((await waiting).choices[0].message.content, 'ok');
  assert.deepEqual(keys, ['Bearer groq-upstream-secret', 'Bearer groq-upstream-secret', 'Bearer updated']);
  assert.equal(g.states.get('groq').active, 0);
  assert.equal(g.cooldowns.size, 0);
});

test('刷新其他渠道不改变会话路由、预算消耗和冷却状态，失败仅影响正在更新的来源', async t => {
  const b = provider('b', url, { quota: { dailyRequests: 4 } });
  const g = await createGateway({ providers: [b] }, { fetch: async (_, { method, headers }) =>
    method === 'GET' ? (headers.Authorization === 'Bearer test' ? new Response(null, { status: 503 }) : catalog('m')) : answer(headers.Authorization) });
  t.after(() => g.close());
  await g.chatCompletions(chat, session);
  g.cooldowns.set('another', 123);
  const a = provider('a', url, { priority: 1 });
  await g.replaceProvider('a', { providers: [a, b] });
  await g.replaceProvider('agnes', { providers: [discovery('test')] });
  assert.match(g.sources().find(s => s.provider === 'agnes').refreshError, /503/);
  assert.equal(g.cooldowns.get('another'), 123);
  assert.equal((await g.chatCompletions(chat, session)).choices[0].message.content, 'Bearer b-upstream-secret');
  assert.equal((await g.chatCompletions(chat)).choices[0].message.content, 'Bearer a-upstream-secret');
  assert.equal(g.sources().find(s => s.provider === 'b').quota.remaining.dailyRequests, 2);
});

test('更新无关渠道不影响视频查询，原渠道更换密钥后不把任务号交给新账号', async t => {
  const original = provider('a', url, { models: [{ id: 'vid', outputs: ['video'] }] });
  let calls = 0;
  const g = await createGateway({ providers: [original] }, { fetch: async endpoint => {
    if (endpoint.endsWith('/models')) return Response.json({ data: [{ id: 'vid', free: true, outputs: ['video'] }] });
    calls++;
    return Response.json({ id: 'upstream-job' });
  } });
  t.after(() => g.close());
  const { data } = await g.request('video', { model: 'auto', prompt: 'lake' });
  g.replaceProvider('b', { providers: [provider('b', url)] });
  await g.videoResult(data.id);
  g.replaceProvider('a', { providers: [{ ...original, apiKey: 'other-account' }] });
  await assert.rejects(g.videoResult(data.id), { code: 'video_not_found' });
  assert.equal(calls, 2);
});
