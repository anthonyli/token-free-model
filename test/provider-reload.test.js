import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bodyOf, deferred, reply, upstream } from './helpers.js';

const bin = fileURLToPath(new URL('../bin/server.js', import.meta.url));
const catalog = new URL('./fixtures/workspace-catalog.mjs', import.meta.url);
const groups = { writing: ['groq/org/first', 'local/m'] };
const groq = { key: 'private-test-groq', models: 'org/first', daily: '7' };
const gemini = { key: 'private-test-gemini', models: 'stable', daily: '9' };
const source = (state, id) => state.sources.find(s => s.provider === id);

async function fixture(t, providers) {
  const started = deferred(), release = deferred(), calls = [];
  const local = await upstream(t, async (req, res) => {
    calls.push(req.method + ' ' + req.url);
    if (req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ data: [{ id: 'm' }] }));
    }
    started.resolve(await bodyOf(req));
    await release.promise;
    reply(res, 'local result');
  });
  const cwd = await mkdtemp(join(tmpdir(), 'tfm-provider-reload-'));
  const dir = join(cwd, '.tfm');
  const path = join(dir, 'providers.local.json');
  const write = entries => entries === null ? rm(path) :
    writeFile(path, typeof entries === 'string' ? entries : JSON.stringify(entries), { mode: 0o600 });
  await mkdir(dir, { mode: 0o700 });
  await write(providers);
  await writeFile(join(dir, 'groups.local.json'), JSON.stringify(groups));
  const args = process.versions.bun ? ['--no-env-file', '--preload', fileURLToPath(catalog)] : ['--import', catalog.href];
  args.push(bin, '--desktop');
  const child = spawn(process.execPath, args, { cwd, env: {
    HOME: cwd, TMPDIR: cwd, PORT: '0', PUBLIC_CATALOG: '0', GATEWAY_API_KEY: 'private-test-gateway',
    OLLAMA_BASE_URL: 'off', LMSTUDIO_BASE_URL: 'off', LOCAL_BASE_URL: local,
  } });
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  t.after(async () => {
    release.resolve();
    child.stdin.end();
    const exit = await closed;
    clearTimeout(timer);
    await rm(cwd, { recursive: true, force: true });
    assert.doesNotMatch(output, /private-test-/);
    assert.deepEqual(exit, [0, null]);
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next(command) {
    if (command) child.stdin.write(command + '\n');
    const { value, done } = await lines.next();
    assert.equal(done, false, '网关未返回渠道更新结果');
    return JSON.parse(value);
  }
  const initial = await next();
  assert.equal(initial.status, 'ready');
  async function reload(requestID) {
    let state;
    let msg = await next('provider:' + requestID + ':groq');
    // An active inference can emit additional ready snapshots before the save.
    while (msg.status === 'ready') {
      state = msg;
      msg = await next();
    }
    assert.equal(msg.status, 'provider-saved');
    assert.equal(msg.requestID, requestID);
    assert.ok(state, '保存确认前应该先收到新快照');
    // Saving acknowledges the new account before its price check completes.
    while (state.syncingProviders.includes('groq')) {
      assert.deepEqual(state.syncingProviders, ['groq']);
      assert.deepEqual(source(state, 'groq').enabledModels, []);
      state = await next();
      assert.equal(state.status, 'ready');
    }
    assert.equal(state.baseURL, initial.baseURL);
    assert.deepEqual(state.syncingProviders, []);
    assert.deepEqual(state.groups, groups);
    return state;
  }
  async function models() {
    const res = await fetch(initial.baseURL + '/models');
    assert.equal(res.status, 200);
    return (await res.json()).data.map(m => m.id).sort();
  }
  return { initial, next, write, reload, models, calls, started, release };
}

test('桌面增改删 Groq 只重载该渠道，端口、分组、本机免密和在途本地请求保持不变', async t => {
  const { initial, next, write, reload, models, calls, started, release } = await fixture(t, { gemini });
  assert.equal(initial.localNoKey, false);
  assert.deepEqual(source(initial, 'gemini').enabledModels, ['stable']);
  assert.equal(source(initial, 'groq'), undefined);
  assert.equal((await next('local-no-key-on')).localNoKey, true);
  const original = await models();
  const pending = fetch(initial.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'local/m', messages: [{ role: 'user', content: 'hello' }] }),
  }).then(res => res.json());
  // Even if another entry has changed on disk, this command only targets Groq.
  const sibling = { gemini: { ...gemini, models: 'unrelated' } };
  try {
    assert.equal((await Promise.race([started.promise, pending])).model, 'm');
    for (const [id, entry] of [
      ['101', groq],
      ['102', { key: 'private-test-new', models: 'org/new,org/second', daily: '4' }],
      ['103', null],
    ]) {
      await write(entry ? { ...sibling, groq: entry } : sibling);
      const state = await reload(id);
      assert.equal(state.busy, true);
      assert.equal(state.localNoKey, true);
      assert.equal(state.refreshedAt, initial.refreshedAt);
      for (const name of ['gemini', 'local']) assert.deepEqual(source(state, name), source(initial, name));
      const added = source(state, 'groq');
      if (entry) {
        const ids = entry.models.split(',');
        assert.deepEqual(added.enabledModels, ids);
        assert.equal(added.quota.remaining.dailyRequests, Number(entry.daily));
        assert.deepEqual(await models(), [...original, ...ids.map(m => 'groq/' + m)].sort());
      } else {
        assert.equal(added, undefined);
        assert.deepEqual(await models(), original);
      }
    }
  } finally {
    release.resolve();
  }
  assert.equal((await pending).choices[0].message.content, 'local result');
  assert.deepEqual(calls, ['GET /v1/models', 'POST /v1/chat/completions']);
});

test('配置损坏和未知渠道返回对应 ID 的错误，旧配置保持可用，删除最后一个来源后可继续同步', async t => {
  const { initial, next, write, reload, models, calls } = await fixture(t, { groq });
  for (const [id, channel, data] of [
    ['201', 'groq', '{"groq":{"key":"private-test-corrupt"'],
    ['202', 'groq', { groq: { ...groq, daily: '0' } }],
    ['203', 'unknown', { groq: { ...groq, models: 'unauthorized' } }],
  ]) {
    await write(data);
    const error = await next('provider:' + id + ':' + channel);
    assert.equal(error.status, 'provider-error');
    assert.equal(error.requestID, id);
    assert.ok(error.message);
    const state = await next('local-no-key-on');
    assert.deepEqual(state.sources, initial.sources);
    assert.deepEqual(state.groups, groups);
    assert.deepEqual(state.syncingProviders, []);
    assert.ok((await models()).includes('groq/org/first'));
  }
  await write(null);
  assert.equal(source(await reload('204'), 'groq'), undefined);
  assert.ok(!(await models()).includes('groq/org/first'));
  assert.deepEqual(calls, ['GET /v1/models']);
});
