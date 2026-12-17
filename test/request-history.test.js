import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequestHistory } from '../src/request-history.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tfm-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { file: join(dir, 'requests.local.json'), db:join(dir,'requests.sqlite'), open() {
    const h = createRequestHistory(dir, () => {});
    t.after(h.close);
    return h;
  }};
}

test('清空期间正在执行的请求不会重新出现，新请求正常保存', t => {
  const { open } = fixture(t);
  const history = open();
  const old = history.track('auto');
  old.attempt('a/m', 1);
  history.track('group/写作').finish('failed');
  assert.deepEqual(open().query().requests.map(r=>r.requestedModel), ['group/写作']);
  history.clear();
  const current = history.track('auto-local');
  current.attempt('local/m', 1);
  current.finish('completed');
  old.attempt('b/m', 2);
  old.finish('completed');
  assert.deepEqual(history.query().requests.map(r=>r.model), ['local/m']);
  assert.deepEqual(open().query().requests.map(r=>r.model), ['local/m']);
});

test('损坏的历史文件不阻塞网关，不覆盖原文件，可通过清空恢复', t => {
  const { file, open } = fixture(t);
  writeFileSync(file, '{"version":1,"requests":[{"status":"private-value"}]}', {mode:0o600});
  const history = open();
  assert.ok(history.snapshot().requestHistoryWarning);
  assert.doesNotMatch(JSON.stringify(history.snapshot()), /private-value/);
  history.track('auto').finish('failed');
  assert.match(readFileSync(file, 'utf8'), /private-value/);
  history.clear();
  assert.equal(history.snapshot().requestHistoryWarning, undefined);
  history.track('new').finish('cancelled');
  assert.equal(open().query().requests[0].requestedModel, 'new');
});

test('存储不可写时提示失败且保留当前记录', t => {
  const { db, open } = fixture(t);
  mkdirSync(db);
  const history = open();
  history.track('auto').finish('failed');
  assert.ok(history.snapshot().requestHistoryWarning);
  assert.throws(() => history.clear());
  assert.equal(history.query().requests.length, 1);
});

test('旧记录保留未知用量，重试清除上个模型的用量，单侧零值重启后仍可辨认', t => {
  const { open, file } = fixture(t);
  const old = {at:1,requestedModel:'auto',model:'a/m',attempts:1,status:'completed',durationMs:100};
  writeFileSync(file, JSON.stringify({version:1,requests:[old]}), {mode:0o600});
  const history = open();
  const next = history.track('auto');
  next.attempt('a/m',1);
  next.usage(11,22);
  next.attempt('b/m',2);
  next.usage(0,undefined);
  next.finish('completed');
  const [saved,previous] = open().query().requests;
  assert.deepEqual(previous, old);
  assert.equal(saved.inputTokens,0);
  assert.equal(saved.outputTokens,undefined);
});

test('从旧文件迁移后按发起时间筛选，起点含、终点不含，统计覆盖所有页', t => {
  const { file, open } = fixture(t);
  const requests = Array.from({length:152},(_,i)=>({at:152-i,requestedModel:'auto',model:'a/m',
    attempts:1,status:i===151?'failed':'completed',durationMs:10,inputTokens:2,outputTokens:0}));
  writeFileSync(file,JSON.stringify({version:1,requests}),{mode:0o600});
  const h = open();
  const result = h.query(2,152,3);
  assert.equal(result.count,150);
  assert.equal(result.requests[0].at,51);
  assert.equal(result.requests.at(-1).at,2);
  const [group] = result.groups;
  assert.deepEqual([group.count,group.success,group.ms,group.inputTokens,group.outputTokens],[150,150,1500,300,0]);
  assert.equal(h.query(153,154).count,0);
  assert.equal(open().query().count,152);
  assert.throws(()=>readFileSync(file),{code:'ENOENT'});
  h.clear();
  assert.equal(open().query().count,0);
});
