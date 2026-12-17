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
import { bodyOf, deferred, event, provider, reply, upstream } from './helpers.js';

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

async function desktopSave({ next }, command, data, expected = 'saved') {
  let frame = await next(command + ':123:' + JSON.stringify(data)), snapshot;
  // Previous HTTP requests also publish ready frames. Check the last one before the ack.
  while (frame.status === 'ready') {
    snapshot = frame;
    frame = await next();
  }
  assert.equal(frame.requestID, '123');
  assert.equal(frame.status, command + '-' + expected);
  if (expected === 'saved') assert.ok(snapshot);
  return snapshot;
}

async function follow({ initial }, app, headers, reject = false) {
  const model = 'tf-ccswitch-' + app;
  const path = ['claude', 'claude-desktop'].includes(app) ? '/messages'
    : ['codex', 'grokbuild'].includes(app) ? '/responses' : '/chat/completions';
  const body = path === '/responses' ? { model, input: 'hi' } : { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 };
  const res = await fetch(initial.baseURL + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
  const result = await res.json();
  if (reject) return assert.ok(res.status >= 400 && res.status < 500, String(res.status));
  assert.equal(res.status, 200);
  assert.equal(result.model, model);
}

const codexHeader = { Authorization: 'Bearer tf-cc' }, claudeHeader = { 'x-api-key': 'tf-cc' };

test('CC Switch 4.0.55 应用顺序和名称与上游一致，新增跟随卡独立保存并在重启后恢复', async t => {
  // appSpecs.ts order and AppGlyph.tsx labels, limited to supported protocols.
  const expected = [
    ['claude', 'Claude Code'], ['claude-desktop', 'Claude Desktop'], ['codex', 'Codex'],
    ['grokbuild', 'Grok Build'], ['opencode', 'OpenCode'], ['openclaw', 'OpenClaw'],
    ['hermes', 'Hermes'], ['pi', 'Pi'], ['mcode', 'MiniMax Code'], ['kimi', 'Kimi Code'],
    ['dsh', 'DeepSeek Harness'], ['agy', 'Antigravity'], ['omp', 'Oh My Pi'],
    ['copilot', 'Copilot CLI'], ['workbuddy', 'WorkBuddy'], ['zcode', 'ZCode'],
  ];
  const added = expected.map(([id]) => id).filter(id => !['claude', 'claude-desktop', 'codex', 'opencode'].includes(id));
  const models = added.map(id => 'model-' + id);
  const { start, sent } = await fixture(t, models);
  const server = await start();
  assert.deepEqual(server.initial.ccSwitchApps.map(({ id, name }) => [id, name]), expected);
  assert.deepEqual(server.initial.ccSwitchApps.filter(app => app.additive).map(app => app.id), [
    'opencode', 'openclaw', 'hermes', 'pi', 'mcode', 'kimi', 'dsh', 'omp', 'copilot', 'workbuddy', 'zcode',
  ]);
  const routes = Object.fromEntries(added.map((id, i) => [id, 'local/' + models[i]]));
  for (const app of added) {
    await desktopSave(server, 'ccswitch', { app, model: routes[app] });
    await follow(server, app, codexHeader);
  }
  for (const app of ['gemini', 'codebuddy', 'qoder']) {
    await desktopSave(server, 'ccswitch', { app, model: routes.pi }, 'error');
  }
  const restarted = await start();
  assert.deepEqual(restarted.initial.ccSwitchRoutes, routes);
  for (const app of added) await follow(restarted, app, codexHeader);
  assert.deepEqual(sent, [...models, ...models]);
});

test('CC Switch 按应用跟随分组或模型，切换即时生效，重启和分组改名后仍跟随，删除后停止', async t => {
  const { cwd, start, sent } = await fixture(t, ['m', 'n']);
  const file = join(cwd, '.tfm', 'cc-switch.local.json');
  const app = await start();
  await desktopSave(app, 'groups', { 写作: ['local/n'], other: ['local/m'] });
  const route = { app: 'codex', model: 'group/写作' };
  assert.deepEqual((await desktopSave(app, 'ccswitch', route)).ccSwitchRoutes, { codex: route.model });
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  await follow(app, 'codex', codexHeader);
  await follow(app, 'claude', claudeHeader, true);
  await desktopSave(app, 'ccswitch', { app: 'claude', model: 'local/n' });
  await desktopSave(app, 'ccswitch', { app: 'codex', model: 'local/m' });
  await follow(app, 'codex', codexHeader);
  await follow(app, 'claude', claudeHeader);
  assert.deepEqual(sent, ['n', 'm', 'n']);
  await desktopSave(app, 'ccswitch', route);
  const renamed = await desktopSave(app, 'groups', { 创作: ['local/n'], other: ['local/m'] });
  assert.deepEqual(renamed.ccSwitchRoutes, { codex: 'group/创作', claude: 'local/n' });
  const restarted = await start();
  assert.deepEqual(restarted.initial.ccSwitchRoutes, renamed.ccSwitchRoutes);
  const { data } = await (await fetch(restarted.initial.baseURL + '/models', { headers: codexHeader })).json();
  assert.ok(data.some(row => row.id === 'group/创作'));
  assert.ok(data.every(row => !row.id.startsWith('tf-ccswitch-')));
  await follow(restarted, 'codex', codexHeader);
  const deleted = await desktopSave(restarted, 'groups', { other: ['local/m'] });
  assert.deepEqual(deleted.ccSwitchRoutes, { codex: null, claude: 'local/n' });
  await follow(restarted, 'codex', codexHeader, true);
  const restored = await start();
  assert.deepEqual(restored.initial.ccSwitchRoutes, deleted.ccSwitchRoutes);
  await follow(restored, 'codex', codexHeader, true);
  await follow(restored, 'claude', claudeHeader);
  assert.deepEqual(sent, ['n', 'm', 'n', 'n', 'n']);
});

test('CC Switch 拒绝非法选择，跟随卡必须同时满足本机免 Key 和专用标识', async t => {
  const { cwd, start, sent } = await fixture(t);
  const app = await start();
  await desktopSave(app, 'ccswitch', { app: 'codex', model: 'local/m' });
  for (const [name, model] of [['unknown', 'local/m'], ['codex', 'local/missing'], ['codex', 'group/missing'], ['codex', 'tf-ccswitch-claude']]) {
    await desktopSave(app, 'ccswitch', { app: name, model }, 'error');
  }
  await follow(app, 'codex', {}, true);
  await follow(app, 'codex', { Authorization: 'Bearer other' }, true);
  await follow(app, 'codex', { ...codexHeader, Via: '1.1 proxy' }, true);
  await follow(app, 'codex', codexHeader);
  await writeFile(join(cwd, '.tfm', '.env'), 'GATEWAY_API_KEY=fixture-only\n');
  const locked = await start();
  assert.equal(locked.initial.localNoKey, false);
  assert.deepEqual(locked.initial.ccSwitchRoutes, { codex: 'local/m' });
  await desktopSave(locked, 'ccswitch', { app: 'claude', model: 'local/m' }, 'error');
  await follow(locked, 'codex', codexHeader, true);
  await follow(locked, 'codex', { Authorization: 'Bearer fixture-only' }, true);
  assert.deepEqual(sent, ['m']);
});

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
  // Former free candidates may appear only in the price diagnostics.
  function checkCatalog({ priceStatus, ...source }) {
    assert.doesNotMatch(JSON.stringify(source), /paid:free|no:free|unknown:free|hidden|other/);
    assert.deepEqual(priceStatus.disabled.map(m => m.id).sort(), ['no:free', 'paid:free', 'unknown:free']);
    assert.ok(priceStatus.disabled.every(m => m.reason && Array.isArray(m.outputs)));
    assert.doesNotMatch(JSON.stringify(priceStatus), /hidden|other/);
  }
  for (const name of ['models', 'catalog']) {
    const args = [bin, name, '--config', config];
    if (process.versions.bun) args.unshift('--no-env-file');
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd, env: { HOME: cwd, TMPDIR: cwd } });
    const output = JSON.parse(stdout);
    const rows = name === 'models' ? output.sources : output;
    if (name === 'models') assert.doesNotMatch(JSON.stringify(output.models), /paid:free|no:free|unknown:free|hidden|other/);
    rows.forEach(checkCatalog);
    assert.deepEqual(rows.map(s => s.modelDetails), sources.map(s => s.modelDetails));
  }
  assert.deepEqual(sources[0].enabledModels, ['m:free']);
  assert.deepEqual(sources[0].mediaModels, ['pic:free']);
  assert.deepEqual(sources[1].catalogModels, ['m:free', 'pic:free']);
  for (const source of sources) {
    assert.deepEqual(source.modelDetails.map(m => m.id), ['m:free', 'pic:free']);
    assert.deepEqual(source.modelTypes.map(m => m.id), ['m:free', 'pic:free']);
    checkCatalog(source);
  }
});

async function historyPage(next, page = 1, from = 0, until = 8640000000000000) {
  let frame = await next('history:81:'+from+':'+until+':'+page);
  while (frame.status==='ready') frame = await next();
  assert.equal(frame.status,'history-result');
  assert.equal(frame.requestID,'81');
  return frame.result;
}

test('请求记录按调用合并重试，并发流中断和未路由失败各自结算，重启恢复，手动清空', async t => {
  const { start, cwd, local } = await fixture(t);
  const endStream = deferred();
  const first = await upstream(t, (_, res) => {
    res.writeHead(503);
    res.end(JSON.stringify({usage:{prompt_tokens:99,completion_tokens:88}}));
  });
  const stream = await upstream(t, async (_, res) => {
    res.setHeader('Content-Type','text/event-stream');
    event(res, { content:'private-reply' });
    res.write('data: {"choices":[],"usage":{"input_tokens":15,"output_tokens":0}}\n\n');
    await endStream.promise;
    res.end('data: {"error":{"message":"private-failure"}}\n\n');
  });
  const config = join(cwd, 'requests.json');
  await writeFile(config, JSON.stringify({ providers: [
    provider('first', first), provider('second', local), provider('stream', stream),
  ] }));
  const { initial, next } = await start(config);
  assert.equal(initial.hasRequests, false);
  const call = (model, stream = false) => fetch(initial.baseURL + '/chat/completions', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({ model, stream, messages:[{ role:'user', content:'private-prompt' }] }),
  });
  async function until(check) {
    for (let i=0; i<30; i++) {
      const { requests } = await historyPage(next);
      assert.doesNotMatch(JSON.stringify(requests), /private-|secret/);
      if (check(requests)) return requests;
    }
    assert.fail('未收到预期的请求记录');
  }
  assert.equal((await call('auto')).status, 200);
  const [auto] = await until(rows=>rows[0]?.status==='completed');
  assert.equal(auto.requestedModel, 'auto');
  assert.equal(auto.model, 'second/m');
  assert.equal(auto.attempts, 2);
  assert.deepEqual([auto.inputTokens, auto.outputTokens], [3, 2]);
  assert.ok(auto.at>0 && auto.durationMs>=0);
  const streaming = await call('stream/m', true);
  assert.equal(streaming.status, 200);
  assert.ok((await call('missing/m')).status>=400);
  const rows = await until(rows=>rows[0]?.status==='failed');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].attempts, 0);
  assert.equal(rows[0].model, undefined);
  assert.equal(rows[1].status, 'pending');
  endStream.resolve();
  await streaming.text();
  const final = await until(rows=>rows[1]?.status==='stream_failed');
  assert.equal(final[1].model, 'stream/m');
  assert.deepEqual([final[1].inputTokens, final[1].outputTokens], [15, 0]);
  assert.equal(final[0].inputTokens, undefined);
  assert.equal(final[0].outputTokens, undefined);
  assert.ok(final[1].durationMs>=0);
  assert.deepEqual(final[2], auto);
  const file = join(cwd, '.tfm', 'requests.sqlite');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = await readFile(file, 'utf8');
  assert.doesNotMatch(saved, /private-|secret/);
  assert.deepEqual((await historyPage(next)).requests, final);
  const restored = await start(config);
  assert.deepEqual((await historyPage(restored.next)).requests, final);
  const cleared = await restored.next('requests:42:clear');
  assert.equal(cleared.hasRequests, false);
  assert.deepEqual(await restored.next(), {status:'requests-saved',requestID:'42'});
  assert.equal((await historyPage(restored.next)).count, 0);
  assert.equal((await start(config)).initial.hasRequests, false);
});

test('请求记录超过 100 条可跨页查询，重启后仍可访问，查询模型不占用记录', async t => {
  const { start } = await fixture(t);
  const { initial, next } = await start();
  for (let i=0; i<=100; i++) {
    const model = 'missing/'+i;
    const result = await fetch(initial.baseURL + '/chat/completions', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({ model, messages:[{ role:'user', content:'hi' }] }),
    });
    await result.text();
    if (i===50) await (await fetch(initial.baseURL+'/models')).text();
  }
  const summary = await historyPage(next);
  assert.equal(summary.count,101);
  assert.equal(summary.groups[0].count,101);
  assert.equal(summary.requests.length,50);
  assert.equal(summary.pages,3);
  const restored = await start();
  assert.equal(restored.initial.requests,undefined);
  const last = await historyPage(restored.next,3);
  assert.equal(last.count,101);
  assert.equal(last.requests.length,1);
  assert.equal(last.requests[0].requestedModel, 'missing/0');
  assert.equal((await historyPage(restored.next,1,0,last.requests[0].at)).count,0);
});

test('流式请求合并分段上报的 Token，重复上报不累加，重启后可读', async t => {
  const { start, cwd } = await fixture(t);
  const url = await upstream(t, (_, res) => {
    res.setHeader('Content-Type','text/event-stream');
    const report = usage => res.write('data: '+JSON.stringify({choices:[],usage})+'\n\n');
    report({prompt_tokens:1234});
    event(res, {content:'answer'});
    report({completion_tokens:3});
    event(res, {}, 'stop');
    report({completion_tokens:8});
    report({completion_tokens:8});
    res.end('data: [DONE]\n\n');
  });
  const config = join(cwd, 'stream-usage.json');
  await writeFile(config, JSON.stringify({providers:[provider('tokens', url)]}));
  const {initial,next} = await start(config);
  const result = await fetch(initial.baseURL+'/responses', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({model:'tokens/m',stream:true,input:'test'}),
  });
  assert.equal(result.status,200);
  await result.text();
  let record;
  do { record = (await historyPage(next)).requests[0]; } while (!record || record.status==='pending');
  assert.equal(record.status,'completed');
  assert.equal(record.inputTokens,1234);
  assert.equal(record.outputTokens,8);
  assert.deepEqual((await historyPage((await start(config)).next)).requests,[record]);
});
