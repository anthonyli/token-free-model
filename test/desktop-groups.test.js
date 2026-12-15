import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bodyOf, provider, reply, upstream } from './helpers.js';

const bin = fileURLToPath(new URL('../bin/server.js', import.meta.url));
const saved = { '写作-1': ['local/m', 'missing/future-model'], other: ['local/org/n:free'] };

async function fixture(t, models = ['m']) {
  const sent = [];
  const local = await upstream(t, async (req, res) => {
    if (req.method === 'POST') {
      sent.push((await bodyOf(req)).model);
      return reply(res);
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: models.map(id => ({ id })) }));
  });
  const cwd = await mkdtemp(join(tmpdir(), 'tfm-desktop-groups-'));
  const file = join(cwd, '.tfm', 'groups.local.json');
  let stop;
  t.after(async () => {
    await stop?.();
    await rm(cwd, { force: true, recursive: true });
  });
  async function start(config) {
    await stop?.();
    const args = [bin, '--desktop'];
    if (process.versions.bun) args.unshift('--no-env-file');
    const env = {
      HOME: cwd, TMPDIR: cwd, PORT: '0', PUBLIC_CATALOG: '0',
      LOCAL_BASE_URL: local, LMSTUDIO_BASE_URL: 'off', OLLAMA_BASE_URL: 'off',
    };
    if (config) env.GATEWAY_CONFIG = config;
    const child = spawn(process.execPath, args, { cwd, env });
    const closed = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
    stop = async () => {
      child.stdin.end();
      const result = await closed;
      clearTimeout(timer);
      assert.deepEqual(result, [0, null]);
    };
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function next(command) {
      if (command) child.stdin.write(command + '\n');
      const { value, done } = await lines.next();
      assert.equal(done, false, '桌面网关未返回预期的命令结果');
      return JSON.parse(value);
    }
    const initial = await next();
    assert.equal(initial.status, 'ready');
    return { initial, next };
  }
  return { cwd, file, local, start, sent, read: async () => JSON.parse(await readFile(file, 'utf8')) };
}

test('桌面分组先刷新快照再确认保存，非法输入不改变内存与文件，重启恢复', async t => {
  const { start, read } = await fixture(t);
  const { next, initial } = await start();
  assert.deepEqual(initial.groups, {});
  assert.equal(initial.groupsReadOnly, false);
  assert.deepEqual(initial.builtinGroups.map(group => group.id), [
    'auto', 'auto-local', 'group/chat', 'group/code', 'group/reasoning', 'group/image', 'group/vision',
  ]);
  for (const group of initial.builtinGroups) {
    assert.deepEqual(group.members, ['auto','auto-local','group/chat'].includes(group.id) ? ['local/m'] : []);
  }
  assert.equal((await next('groups:100:{"chat":["local/m"]}')).status, 'groups-error');
  const updated = await next('groups:101:' + JSON.stringify(saved));
  assert.equal(updated.status, 'ready');
  assert.deepEqual(updated.groups, saved);
  assert.deepEqual(updated.builtinGroups, initial.builtinGroups);
  const ack = await next();
  assert.equal(ack.status, 'groups-saved');
  assert.equal(ack.requestID, '101');
  assert.deepEqual(await read(), saved);
  // Queue both requests before consuming either response, as after a caller timeout.
  const first = await next('groups:102:{\ngroups:103:{"bad":[]}');
  for (const [requestID, error] of [['102', first], ['103', await next()]]) {
    assert.equal(error.status, 'groups-error');
    assert.equal(error.requestID, requestID);
    assert.ok(error.message);
  }
  const refreshed = await next('refresh');
  assert.equal(refreshed.status, 'ready');
  assert.deepEqual(refreshed.groups, saved);
  assert.deepEqual(await read(), saved);
  const restarted = await start();
  assert.deepEqual(restarted.initial.groups, saved);
  assert.equal(restarted.initial.groupsReadOnly, false);
});

test('已有同名分组保留原调用名和编辑权，副本独立保存，内置分组不会落盘', async t => {
  const { file, cwd, start, read } = await fixture(t);
  await mkdir(join(cwd, '.tfm'));
  await writeFile(file, JSON.stringify({ chat: ['user/m'] }));
  const { initial, next } = await start();
  const chat = initial.builtinGroups.find(g => g.id === 'group/builtin/chat');
  assert.deepEqual(chat.members, ['local/m']);
  assert.deepEqual(initial.groups.chat, ['user/m']);
  const edited = { chat: ['user/edited'], copy: chat.members };
  const updated = await next('groups:1:' + JSON.stringify(edited));
  assert.equal((await next()).status, 'groups-saved');
  assert.deepEqual(updated.builtinGroups, initial.builtinGroups);
  assert.deepEqual(await read(), edited);
  const renamed = await next('groups:2:' + JSON.stringify({ copy: ['archive/one'] }));
  assert.equal((await next()).status, 'groups-saved');
  assert.deepEqual(renamed.builtinGroups.find(g => g.id === 'group/chat').members, ['local/m']);
  assert.deepEqual(await read(), { copy: ['archive/one'] });
});

test('桌面使用 GATEWAY_CONFIG 时只读配置分组，拒绝写入且保留本地分组', async t => {
  const { start, read, cwd, local, file } = await fixture(t);
  await mkdir(join(cwd, '.tfm'));
  await writeFile(file, JSON.stringify(saved));
  const config = join(cwd, 'config.json');
  const groups = { managed: ['company/m'] };
  const original = JSON.stringify({ groups, providers: [provider('company', local)] });
  await writeFile(config, original);
  const { next, initial } = await start(config);
  assert.equal(initial.groupsReadOnly, true);
  assert.deepEqual(initial.groups, groups);
  const error = await next('groups:104:{}');
  assert.equal(error.status, 'groups-error');
  assert.equal(error.requestID, '104');
  assert.ok(error.message);
  assert.deepEqual((await next('refresh')).groups, groups);
  assert.equal(await readFile(config, 'utf8'), original);
  assert.deepEqual(await read(), saved);
});

test('桌面和 CLI 只展示可免费使用的模型和详情，未接入的免费候选也可以查看', async t => {
  const { start, cwd } = await fixture(t);
  const zero = { prompt: '0', completion: '0' };
  const baseURL = await upstream(t, (_req, res) => {
    res.end(JSON.stringify({ data: [
      { id: 'm:free', pricing: zero, developer: 'Team' },
      { id: 'pic:free', outputs: ['image'], pricing: zero },
      { id: 'paid:free', pricing: { ...zero, completion: 1 }, name: 'hidden price' },
      { id: 'unknown:free', name: 'hidden unknown' },
      { id: 'no:free', pricing: zero, free: false },
      { id: 'other', pricing: zero },
    ] }));
  });
  const config = join(cwd, 'catalog.json');
  const open = { kind: 'openrouter', baseURL, free: true };
  await writeFile(config, JSON.stringify({ providers: [
    { ...open, id: 'active' }, { ...open, id: 'preview', catalogOnly: true },
  ] }));
  const { initial: { sources } } = await start(config);
  for (const name of ['models', 'catalog']) {
    const args = [bin, name, '--config', config];
    if (process.versions.bun) args.unshift('--no-env-file');
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd, env: { HOME: cwd, TMPDIR: cwd } });
    assert.doesNotMatch(stdout, /paid:free|no:free|unknown:free|hidden|other/);
    const output = JSON.parse(stdout);
    const rows = name === 'models' ? output.sources : output;
    assert.deepEqual(rows.map(s => s.modelDetails), sources.map(s => s.modelDetails));
  }
  assert.deepEqual(sources[0].enabledModels, ['m:free']);
  assert.deepEqual(sources[0].mediaModels, ['pic:free']);
  assert.deepEqual(sources[1].catalogModels, ['m:free', 'pic:free']);
  for (const source of sources) {
    assert.deepEqual(source.modelDetails.map(m => m.id), ['m:free', 'pic:free']);
    assert.deepEqual(source.modelTypes.map(m => m.id), ['m:free', 'pic:free']);
    assert.doesNotMatch(JSON.stringify(source), /paid:free|no:free|unknown:free|hidden|other/);
  }
});
