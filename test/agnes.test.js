import assert from 'node:assert/strict';
import test from 'node:test';
import { createGateway } from '../src/gateway.js';
import { agnesPriceFixture } from './agnes-price-fixture.js';
import { agnesProvider } from '../src/agnes.js';
import { normalizeConfig } from '../src/config.js';
import example from '../examples/agnes.config.json' with { type: 'json' };

const env = { AGNES_API_KEY: 'intl-test', AGNES_CN_API_KEY: 'cn-test' };
const sites = [
  ['agnes', 'https://apihub.agnes-ai.com', env.AGNES_API_KEY],
  ['agnes-cn', 'https://api.agnes-ai.cn', env.AGNES_CN_API_KEY],
];
const chat = 'agnes-3.0-flash';
const pictures = ['agnes-image-2.5-flash', 'agnes-image-2.1-flash', 'agnes-image-2.0-flash'];
const video = 'agnes-video-2.5-flash';
const trials = [chat, ...pictures, video];
const excluded = ['agnes-2.5-pro-alpha', 'agnes-2.5-pro-beta', 'agnes-3.0-pro', 'agnes-2.5-flash',
  'agnes-sys1-1.0', 'agnes-video-2.5', 'agnes-video-3.0-preview', 'agnes-image-9.0-flash'];
const messages = [{ role: 'user', content: 'hello' }];

test('Agnes 两站未配置时仅本地预览试用目录，不能通过切换开关绕过接入', async t => {
  let calls = 0;
  const gateway = await createGateway({ providers: sites.map(([id]) => agnesProvider(id, true)) },
    { env, fetch: async () => { calls++; throw Error('unexpected'); } });
  t.after(() => gateway.close());
  for (const source of gateway.sources()) {
    assert.deepEqual(source.catalogModels, trials);
    assert.deepEqual(source.enabledModels, []);
    assert.deepEqual(source.mediaModels, []);
    assert.throws(() => gateway.setCatalogOnly(source.provider, false), { code: 'invalid_request' });
  }
  for (const type of ['text', 'image', 'video']) {
    assert.deepEqual(gateway.models(undefined, type).data.map(m => m.id), ['auto']);
  }
  await assert.rejects(gateway.call('image', { model: 'auto', prompt: '海' }), { code: 'no_available_model' });
  assert.equal(calls, 0);
});

test('Agnes 示例与预设清单一致，不能添入其他型号、改变输出类型或停用在线核对', () => {
  const [p] = normalizeConfig(example, env).providers;
  assert.deepEqual(p.models.map(m => m.id), trials);
  for (const change of [
    { discover: false }, { models: [] }, { models: [{ id: video, outputs: ['text'] }] },
    ...excluded.map(id => ({ models: [{ id, outputs: ['text'] }] })),
  ]) {
    assert.throws(() => normalizeConfig({ providers: [{ ...agnesProvider('agnes'), ...change }] }, env), { code: 'invalid_config' });
  }
});

test('Agnes 只接受在线交集，目录涨价、标记或类型冲突、下架时停止路由', async t => {
  let data = [...trials, ...excluded].map(id => ({ id, free: true }));
  let group = 'default';
  const gateway = await createGateway({ providers: [agnesProvider('agnes')] }, {
    env, fetch: async url => url.endsWith('/pricing.md') ? new Response(agnesPriceFixture()) : Response.json({ group, data }),
  });
  t.after(() => gateway.close());
  const enabled = () => {
    const [s] = gateway.sources();
    return [...s.enabledModels, ...s.mediaModels];
  };
  assert.deepEqual(enabled(), trials);
  for (group of ['agent-plan', undefined]) {
    await gateway.refreshModels();
    assert.deepEqual(enabled(), []);
  }
  group = 'default';
  data = trials.map(id => ({ id }));
  await gateway.refreshModels();
  assert.deepEqual(enabled(), trials);
  data = [
    { id: chat, rate: 'x1' }, { id: chat },
    { id: pictures[0] }, { id: pictures[0], isFree: false },
    { id: pictures[1], outputs: ['text'] }, { id: pictures[2], cost: { input: 1 } },
    { id: video, price: 0.01 },
  ].map(row => ({ ...row, free: true }));
  await gateway.refreshModels();
  assert.deepEqual(enabled(), []);
  data = [{ id: video, free: true }];
  await gateway.refreshModels();
  assert.deepEqual(enabled(), [video]);
});

for (const [id, origin, secret] of sites) {
  test(id + ' 按输出分流，一个站点的密钥不会发到另一个站点，视频查询使用 video_id', async t => {
    const calls = [];
    const gateway = await createGateway({ providers: [agnesProvider(id)] }, {
      env, fetch: async (url, init) => {
        if (url.endsWith('/pricing.md')) {
          assert.equal(init.headers.Authorization, undefined);
          return new Response(agnesPriceFixture(id));
        }
        const body = init.body && JSON.parse(init.body);
        calls.push([url, init.method ?? 'GET', init.headers.Authorization, body]);
        if (url.endsWith('/models')) return Response.json({ group: 'default', data: [...trials, ...excluded].map(id => ({ id, free: true })) });
        if (url.endsWith('/chat/completions')) return Response.json({ choices: [{ message: { role: 'assistant', content: 'hi' } }] });
        if (url.endsWith('/images/generations')) return Response.json({ data: [{ b64_json: 'YWJj' }] });
        if (url.endsWith('/videos')) return Response.json({
          id: 'task_3', task_id: 'task_3', video_id: 'video_5', status: 'queued', polling_url: 'https://wrong.invalid/',
        });
        return Response.json({ id: 'task_3', status: 'completed', url: 'https://example.invalid/clip.mp4' });
      },
    });
    t.after(() => gateway.close());
    const models = type => gateway.models(undefined, type).data.filter(m => m.owned_by === id);
    assert.deepEqual(models('text').map(m => m.id), [id + '/' + chat]);
    assert.deepEqual(models('text')[0].input_modalities, ['text', 'image', 'video']);
    assert.deepEqual(models('image').map(m => m.id), pictures.map(name => id + '/' + name));
    assert.deepEqual(models('video').map(m => m.id), [id + '/' + video]);
    await gateway.chatCompletions({ model: 'auto', messages });
    await gateway.call('image', { model: 'auto', prompt: '海', response_format: 'b64_json' });
    const job = await gateway.call('video', { model: 'auto', prompt: '潮', seconds: 4 });
    assert.deepEqual(job, { id: job.id, status: 'queued', polling_url: '/v1/videos/' + job.id });
    assert.notEqual(job.id, 'task_3');
    await assert.rejects(gateway.videoResult(job.id, { clientId: 'other' }), { code: 'video_not_found' });
    await assert.rejects(gateway.videoResult(job.id, { content: true }), { code: 'invalid_request' });
    assert.deepEqual((await gateway.videoResult(job.id)).data, {
      id: job.id, polling_url: job.polling_url, status: 'completed', url: 'https://example.invalid/clip.mp4',
    });
    await assert.rejects(gateway.call('video', { model: 'auto', prompt: '潮', size: '1080P' }), { code: 'invalid_request' });
    await assert.rejects(gateway.call('video', { model: 'auto', prompt: '潮', extra_body: { model: 'agnes-video-2.5' } }),
      { code: 'invalid_request' });
    assert.deepEqual(calls.map(([url, method, auth]) => [url, method, auth]), [
      [origin + '/v1/models', 'GET', 'Bearer ' + secret],
      [origin + '/v1/chat/completions', 'POST', 'Bearer ' + secret],
      [origin + '/v1/images/generations', 'POST', 'Bearer ' + secret],
      [origin + '/v1/videos', 'POST', 'Bearer ' + secret],
      [origin + '/agnesapi?video_id=video_5&model_name=' + video, 'GET', 'Bearer ' + secret],
    ]);
    assert.equal(calls[1][3].model, chat);
    assert.deepEqual(calls[2][3], { model: pictures[0], size: '1024x1024', prompt: '海',
      extra_body: { response_format: 'b64_json' }, return_base64: true });
    assert.deepEqual(calls[3][3], { model: video, size: '720P', prompt: '潮', mode: 'text', seconds: '4' });
  });
}
