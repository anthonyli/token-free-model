import assert from 'node:assert/strict';
import test from 'node:test';
import { createGateway } from '../src/index.js';
import { deferred } from './helpers.js';

async function fixture(t, {
  initial = [], cloudModels = ['chat'], groups = { saved: ['local/fresh-coder'] }, maxTotalAttempts = 2,
} = {}) {
  const reads = [], sends = [];
  const local = { models: initial };
  const providers = [{ id: 'local', kind: 'local', baseURL: 'http://127.0.0.1:8000/v1' }];
  if (cloudModels) providers.push({
    id: 'cloud', baseURL: 'https://cloud.invalid/v1', free: true, discover: true, models: cloudModels,
  });
  const gateway = await createGateway({
    providers,
    groups,
    routing: { maxTotalAttempts },
  }, {
    fetch: async (url, request) => {
      const source = new URL(url).hostname === '127.0.0.1' ? 'local' : 'cloud';
      if (url.endsWith('/models')) {
        reads.push(source);
        if (source === 'local' && local.pause) await local.pause();
        const ids = source === 'local' ? local.models : cloudModels;
        return Response.json({ data: ids.map(id => source === 'cloud' ? { id, free: true } : { id }) });
      }
      const { model } = JSON.parse(request.body);
      sends.push(source + '/' + model);
      if (model === 'old-coder') {
        if (source === 'local' && local.pauseFailure) await local.pauseFailure();
        return Response.json({ error: {} }, { status: 503 });
      }
      if (model === 'limited-coder') return Response.json({ error: {} }, { status: 429 });
      return Response.json({ choices: [{ message: { role: 'assistant', content: model }, finish_reason: 'stop' }] });
    },
  });
  t.after(() => gateway.close());
  reads.length = 0; // Ignore initial discovery.
  const ask = (model, options) => gateway.chatCompletions({ model, messages: [{ role: 'user', content: 'hi' }] }, options);
  return { local, reads, sends, ask };
}

test('内置编程组按需发现新模型，之后直接复用目录', async t => {
  const { local, reads, sends, ask } = await fixture(t);
  local.models = ['fresh-coder'];
  await ask('group/code');
  assert.ok(reads.includes('local'));
  reads.length = 0;
  await ask('group/code');
  assert.deepEqual(reads, []);
  assert.deepEqual(sends, ['local/fresh-coder', 'local/fresh-coder']);
});

test('找不到编程模型时不向普通聊天模型发送内容', async t => {
  const { reads, sends, ask } = await fixture(t);
  await assert.rejects(ask('group/code'), { code: 'no_available_model' });
  assert.ok(reads.includes('local'));
  reads.length = 0;
  await assert.rejects(ask('group/code'), { code: 'no_available_model' });
  assert.deepEqual(reads, []);
  assert.deepEqual(sends, []);
});

test('auto-local 探查和推理都不接触云端', async t => {
  const { reads, sends, ask } = await fixture(t);
  await assert.rejects(ask('auto-local'), { code: 'no_available_model' });
  assert.deepEqual(reads, ['local']);
  assert.deepEqual(sends, []);
});

test('未授权分组、未知分组和固定模型不会触发探查', async t => {
  const { local, reads, sends, ask } = await fixture(t);
  local.models = ['fresh-coder'];
  await assert.rejects(ask('group/code', { allowedGroups: ['saved'] }), { code: 'model_not_enabled' });
  await assert.rejects(ask('group/unknown'), { code: 'model_not_found' });
  await assert.rejects(ask('local/fresh-coder'), { code: 'model_not_found' });
  assert.deepEqual(reads, []);
  assert.deepEqual(sends, []);
});

for (const recover of [true, false]) {
  test('自定义组先刷新缺失成员，' + (recover ? '恢复后优先于组外模型' : '仍无可用成员再回退'), async t => {
    const { local, reads, sends, ask } = await fixture(t, { maxTotalAttempts: 1 });
    if (recover) local.models = ['fresh-coder'];
    await ask('group/saved', { sessionId: 'new-session' });
    assert.ok(reads.includes('local'));
    assert.deepEqual(sends, [recover ? 'local/fresh-coder' : 'cloud/chat']);
  });
}

test('所有目录为空时，当前组探查成功就不再查询其他组的渠道', async t => {
  const { local, reads, sends, ask } = await fixture(t, {
    groups: { saved: ['local/fresh-coder'], backup: ['cloud/chat'] },
    cloudModels: [],
  });
  local.models = ['fresh-coder'];
  await ask('group/saved');
  assert.deepEqual(reads, ['local']);
  assert.deepEqual(sends, ['local/fresh-coder']);
});

test('当前组缺少成员，其他自定义组的模型优先于排在前面的未分组模型', async t => {
  const { sends, ask } = await fixture(t, {
    groups: { saved: ['cloud/missing'], backup: ['cloud/chat'] },
    initial: ['ungrouped'],
    maxTotalAttempts: 1,
  });
  await ask('group/saved');
  assert.deepEqual(sends, ['cloud/chat']);
});

test('当前组失败后，其他自定义组新恢复的成员优先于已有的未分组模型', async t => {
  const { local, reads, sends, ask } = await fixture(t, {
    groups: { saved: ['cloud/old-coder'], backup: ['local/fresh-coder'] },
    cloudModels: ['old-coder', 'chat'],
  });
  local.models = ['fresh-coder'];
  await ask('group/saved', { sessionId: 'other-group-recovery' });
  assert.deepEqual(reads, ['cloud', 'local']);
  assert.deepEqual(sends, ['cloud/old-coder', 'local/fresh-coder']);
});

test('当前组缺少成员，其他自定义组也失败后，仍能发现新的未分组模型', async t => {
  const { local, reads, sends, ask } = await fixture(t, {
    groups: { saved: ['cloud/missing'], backup: ['cloud/old-coder'] },
    cloudModels: ['old-coder'],
  });
  local.models = ['fresh-coder'];
  await ask('group/saved');
  assert.ok(reads.includes('local'));
  assert.deepEqual(sends, ['cloud/old-coder', 'local/fresh-coder']);
});

test('并发请求共享探查，取消一方不影响另一方，也不会额外发送推理', async t => {
  const { local, reads, sends, ask } = await fixture(t);
  const started = deferred(), release = deferred();
  local.pause = () => { started.resolve(); return release.promise; };
  local.models = ['fresh-coder'];
  const controller = new AbortController();
  const first = ask('group/code', { signal: controller.signal });
  const second = ask('group/code');
  try {
    await Promise.race([started.promise, first, second]);
    controller.abort();
    await assert.rejects(first, { code: 'request_cancelled' });
    assert.deepEqual(sends, []);
  } finally {
    release.resolve();
  }
  await second;
  assert.equal(reads.filter(id => id === 'local').length, 1);
  assert.deepEqual(sends, ['local/fresh-coder']);
});

test('旧模型返回 503 时，能复用并发请求已发现的新模型且不重复刷新', async t => {
  const { local, reads, sends, ask } = await fixture(t, {
    initial: ['old-coder'], cloudModels: null,
  });
  const started = deferred(), release = deferred();
  local.pauseFailure = () => { started.resolve(); return release.promise; };
  const first = ask('group/code');
  try {
    await Promise.race([started.promise, first]);
    local.models = ['old-coder', 'fresh-coder'];
    await ask('group/saved');
    assert.deepEqual(sends, ['local/old-coder', 'local/fresh-coder']);
  } finally {
    release.resolve();
  }
  await first;
  assert.deepEqual(reads, ['local']);
  assert.deepEqual(sends, ['local/old-coder', 'local/fresh-coder', 'local/fresh-coder']);
});

test('原模型失败后发现新成员，探查不会重置请求的发送预算', async t => {
  for (const maxTotalAttempts of [1, 2]) {
    const { local, sends, ask } = await fixture(t, { initial: ['old-coder'], maxTotalAttempts });
    local.models = ['old-coder', 'fresh-coder'];
    if (maxTotalAttempts === 1) await assert.rejects(ask('group/code'), { attempts: 1 });
    else await ask('group/code');
    assert.deepEqual(sends, ['local/old-coder', 'local/fresh-coder'].slice(0, maxTotalAttempts));
  }
});

test('额度受限时不反复探查同一来源', async t => {
  const { local, reads, sends, ask } = await fixture(t, { initial: ['limited-coder'] });
  local.models = ['fresh-coder'];
  await assert.rejects(ask('group/code'), { code: 'quota_exhausted' });
  assert.ok(!reads.includes('local'));
  assert.deepEqual(sends, ['local/limited-coder']);
});
