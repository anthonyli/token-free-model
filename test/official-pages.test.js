import test from 'node:test';
import assert from 'node:assert/strict';
import { pageSources, readOfficialPage } from '../src/official-pages.js';

const billing = '<h2>计费</h2><p>限时免费。</p><p>0 积分 <a>查看完整计费标准</a></p>';
const moss = [
  '<title>MOSS-VL-1.0 - MOSS API</title>',
  '<aside>其他型号限时免费</aside>',
  '<span>ENDPOINT</span> <code>POST /v1/responses</code> 当前调用路径',
  '<p>默认使用稳定模型 ID moss-vl-1.0；</p>', billing,
].join('\n');
const bilibili = [
  '官方免费 API 现已开放！直接免费调用 **Index-Translate-35B-A3B** 旗舰翻译模型。',
  'Base URL: `https://index-translate.bilibili.com/v1`',
  '#### 方式一：免费公网 API 快速调用（无需本地 GPU）',
  '你可以直接免费调用公网 35B-A3B 模型接口',
].join('\n');
const shell = '<script type="module" src="/platform/assets/index-4aB_c.js"></script>';
const entry = '()=>import("./ApiDocsPage-Qs62_a.js")';
const docs = [
  'https://note3-prev-api.askdiandian.com/v1/chat/completions',
  '{model:"dots3-note-prev",input:"$0.14",output:"$0.28"}',
  '{"data-testid":"free-trial-note-zh"}',
  '" 当前免费体验，暂不收费。恢复收费前将通过官网及 API 页面提前告知。 "',
  '{"data-testid":"free-trial-note-en"}',
  'The service is currently available free of charge. Announcement before billing resumes.',
].join('\n');

function check(id, ...responses) {
  return readOfficialPage(id, pageSources[id], async () => responses.shift());
}

test('MOSS requires the exact endpoint, stable ID and zero-price billing section', async () => {
  assert.deepEqual((await check('moss', moss)).ids, ['moss-vl-1.0']);
  for (const page of [
    moss.replace('0 积分', '10 积分'),
    moss.replace('moss-vl-1.0；', 'moss-vl-2.0；'),
    moss.replace('/v1/responses', '/v1/chat/completions'),
    moss.replace(billing, '<script>' + billing + '</script>'),
    moss.replace(billing, '<del>' + billing + '</del>'),
    moss + '<aside>2027 年起恢复计费</aside>',
    moss + ' 每张 ¥0.25',
  ]) assert.deepEqual((await check('moss', page)).ids, []);
});

test('Bilibili requires a current public API statement with the exact model and origin', async () => {
  assert.deepEqual((await check('bilibili', bilibili)).ids, ['Index-Translate-35B-A3B']);
  for (const page of [
    '<!--' + bilibili + '-->',
    bilibili.replace('直接免费调用 **', '调用 **'),
    bilibili.replace('35B-A3B**', '9B**'),
    bilibili.replace('.bilibili.com', '.example.com'),
    bilibili.replace('免费公网 API', '测试公网 API'),
    '免费活动已结束\n' + bilibili,
  ]) assert.deepEqual((await check('bilibili', page)).ids, []);
});

test('A new billing or expiry announcement overrides earlier free statements', async () => {
  for (const warning of ['即将开始收费', '限免截止 2027-01-01', '免费活动截至本周', '开始收 费', 'Paid starting Friday']) {
    for (const checkResult of [
      await check('bilibili', bilibili + warning),
      await check('moss', '<aside>' + warning + '</aside>' + moss),
      await check('dots', shell, entry, docs + warning),
    ]) {
      assert.deepEqual(checkResult.ids, []);
      assert.match(checkResult.reason, /冲突/);
    }
  }
});

test('Dots checks the price table and current trial note in the same official module', async () => {
  const paths = [];
  const files = [shell, entry, docs];
  const status = await readOfficialPage('dots', pageSources.dots, async url => {
    paths.push(url);
    return files.shift();
  });
  assert.deepEqual(status.ids, ['dots3-note-prev']);
  assert.deepEqual(paths, [
    'https://dots.ai/platform/docs',
    'https://dots.ai/platform/assets/index-4aB_c.js',
    'https://dots.ai/platform/assets/ApiDocsPage-Qs62_a.js',
  ]);
  for (const page of [
    docs.replace('暂不收费', '开始收费'),
    docs.replace('free-trial-note-zh', 'archived'),
    docs.replace('dots3-note-prev', 'another-model'),
    docs.replace('0.14', '2.50'),
    docs + ' 停止免费体验',
    'See our pricing',
  ]) assert.deepEqual((await check('dots', shell, entry, page)).ids, []);
  assert.deepEqual((await check('dots', shell + ' 恢复收费公告', entry, docs)).ids, []);
  assert.deepEqual((await check('dots', shell + docs, entry, 'empty')).ids, []);
});

test('Dynamic page discovery refuses off-site, ambiguous or traversing resources before fetching', async () => {
  for (const [html, script, count] of [
    [shell.replace('/platform', 'https://example.invalid/platform'), entry, 1],
    [shell + shell, entry, 1],
    [shell.replace('4aB_c', '/../../secret'), entry, 1],
    [shell, entry.replace('./ApiDocs', '//example.invalid/ApiDocs'), 2],
    [shell, entry.replace('Qs62_a', '../entry'), 2],
    [shell, entry + entry, 2],
  ]) {
    const files = [html, script, docs];
    const status = await readOfficialPage('dots', pageSources.dots, async () => files.shift());
    assert.equal(3 - files.length, count);
    assert.deepEqual(status.ids, []);
    assert.match(status.reason, /动态文档/);
  }
});

test('Quota pages explain outstanding account checks and never authorize a paid fallback', async () => {
  for (const [id, reason] of Object.entries({
    cloudflare: /Workers Free/, rime: /未绑卡/, elevenlabs: /按量扣费/,
    scaledown: /剩余赠额/, unisound: /专属密钥/,
  })) {
    const source = pageSources[id];
    const body = source.proof.join('\n');
    const status = await check(id, body);
    assert.deepEqual(status.ids, []);
    assert.match(status.reason, reason);
    const changed = await check(id, body.replace(source.proof.at(-1), ''));
    assert.deepEqual(changed.ids, []);
    assert.match(changed.reason, /免费依据/);
  }
});

test('Page failures are redacted and an unrelated page or source cannot substitute for a channel', async () => {
  for (const [id, source] of Object.entries(pageSources)) {
    const status = await readOfficialPage(id, source, async () => { throw Error('sensitive response'); });
    assert.deepEqual(status.ids, []);
    assert.match(status.reason, /下载失败/);
    assert.doesNotMatch(status.reason, /sensitive/);
    assert.deepEqual((await check(id, ' ')).ids, []);
  }
  let called = false;
  const status = await readOfficialPage('bilibili', pageSources.moss, async () => {
    called = true;
    return moss;
  });
  assert.equal(called, false);
  assert.deepEqual(status.ids, []);
});
