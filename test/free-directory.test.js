import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { freeDirectory } from '../src/free-directory.js';
import { accountSources, envPrefix } from '../src/channel-presets.js';
import { freeSources } from '../src/free-sources.js';
import { offers } from '../src/offers.js';
import { defaultConfig } from '../src/presets.js';
import { createGateway } from '../src/gateway.js';
import { visibleSources } from '../src/cli.js';

const at = Date.parse('2026-12-15T10:00:00+08:00');
test('完整资源目录区分 API、插件、产品内权益、协议限制与过期活动', () => {
  const d = freeDirectory(at);
  for (const event of offers) {
    const o = d.offers.find(o => o.id === event.id && o.offer === event.offer);
    assert.ok(o && (o.provider || o.reason), event.offer);
    if (o.type === 'app') assert.ok(!o.provider && !o.plugin);
    if (o.provider && Object.hasOwn(accountSources,o.provider)) assert.equal(o.credit, true);
    if (o.provider && Object.hasOwn(freeSources,o.provider)) assert.equal(!!o.credit, !!freeSources[o.provider].credit);
    if (o.unavailable) {
      assert.ok(o.unavailable.reason);
      for (const [kind, names] of Object.entries(event.models)) {
        assert.deepEqual([...(o.models[kind]??[]), ...(o.unavailable.models[kind]??[])].sort(), [...names].sort());
      }
    }
  }
  for (const provider of [...Object.keys(freeSources),...Object.keys(accountSources)]) {
    assert.ok(d.offers.some(o => o.provider === provider), provider);
    assert.ok(d.providers[provider].hint);
  }
  const sites = d.offers.filter(o => ['agnes','agnes-cn'].includes(o.provider));
  assert.equal(sites.length, 2);
  assert.notEqual(sites[0].url, sites[1].url);
  assert.deepEqual(sites[0].models, sites[1].models);
  assert.ok(!d.offers.find(o => o.id==='moss' && o.models.audio).provider);
  assert.ok(d.offers.find(o => o.id==='moss' && !o.models.audio).provider);
  const moss = d.offers.find(o => o.provider==='moss');
  assert.deepEqual(moss.models.text,['MOSS-VL-1.0']);
  assert.deepEqual(moss.unavailable.models.text,['MOSS-VL-Realtime-1.0']);
  const tokenhub = d.offers.find(o => o.provider==='tokenhub');
  assert.ok(tokenhub.unavailable.models.video && !tokenhub.models.video);
  const after = freeDirectory(Date.parse('2026-12-17T12:00:00+08:00'));
  assert.ok(!after.offers.some(o => o.models.text?.includes('Kuka-T')));
  assert.ok(!after.providers['siliconflow-free'].models.some(m => m.id.includes('Xing4')));
  assert.ok(after.offers.some(o => o.models.image?.includes('Kolors')));
});

test('免费目录与网关对赠额渠道的标记一致，试用名单内也要剔除明确收费的型号', async t => {
  const directory=freeDirectory();
  const g=await createGateway(defaultConfig({},{catalog:true,probeLocal:false}),{env:{},fetch:async url=>{
    if (!url.includes('nvidia.com')) return Response.json({data:[]});
    return Response.json({data:[
      {id:'nvidia/nemotron-3.5-lightning-30b-a3b',free:true,is_paid:true},
      {id:'nvidia/nemotron-3.5-super-vl-120b-a12b',free:true,price_per_request:0.01},
      {id:'nvidia/nemotron-3-ultra-550b-a55b',free:true},
      {id:'nvidia/nemotron-3.5-bolt-e4b'},
    ]});
  }});
  t.after(()=>g.close());
  for (const source of visibleSources(g)) {
    const item=directory.offers.find(o=>o.provider===source.provider);
    assert.equal(!!item.credit,!!source.allowance,source.provider);
    if (source.provider==='nvidia') {
      assert.deepEqual(source.catalogModels,['nvidia/nemotron-3-ultra-550b-a55b']);
      assert.deepEqual(source.modelTypes.map(m=>m.outputs),[['text']]);
    }
  }
});

test('tfm offers 能离线独立运行，不读取网关配置，也不导出账户信息', () => {
  const cli = fileURLToPath(new URL('../bin/server.js',import.meta.url));
  const data = execFileSync(process.execPath,[...(process.versions.bun?['--no-env-file']:[]),cli,'offers'], {
    encoding:'utf8', env:{ GATEWAY_CONFIG: 'missing.json', AGNES_API_KEY: 'must-not-export' }
  });
  assert.doesNotMatch(data,/must-not-export/);
  assert.ok(JSON.parse(data).providers['agnes-cn']);
});

for (const [id, source] of Object.entries(accountSources)) {
  test(id + ' 的赠额需要显式确认、名单和预算，禁止自动路由或组外回退', async t => {
    const p = envPrefix(id);
    const env = { [p+'_API_KEY']: 'example', [p+'_MODELS']: 'account-grant' };
    const config = () => defaultConfig(env, { probeLocal:false });
    assert.deepEqual(config().providers, []);
    env[p+'_TRIAL']='1';
    assert.throws(config,{code:'invalid_config'});
    env[p+'_DAILY']='1';
    const model = id + '/account-grant', calls=[];
    const g=await createGateway({ ...config(), groups:{ mixed:[model] } },{env,fetch:async(url,req)=>{
      if (url === source.baseURL+'/models' && req.method === 'GET') {
        return Response.json({ data: [{ id: 'account-grant', free: true }] });
      }
      calls.push([url,req.headers.Authorization,JSON.parse(req.body).model]);
      return Response.json({choices:[{message:{role:'assistant',content:'ok'}}]});
    }});
    t.after(()=>g.close());
    const ask = model => g.chatCompletions({ model, messages:[{role:'user',content:'hello'}] });
    assert.equal(visibleSources(g)[0].allowance,true);
    assert.deepEqual(visibleSources(g)[0].directOnly,['account-grant']);
    for (const route of ['auto','group/mixed']) await assert.rejects(ask(route),{code:'no_available_model'});
    await ask(model);
    await assert.rejects(ask(model), {code:'quota_exhausted'});
    assert.deepEqual(calls,[[source.baseURL+'/chat/completions','Bearer example','account-grant']]);
  });
}

test('硅基流动 Kolors 将请求和图片响应转换为网关协议',async t=>{
  const env={SILICONFLOW_FREE_TRIAL:'1',SILICONFLOW_FREE_API_KEY:'test'};
  const calls=[];
  const g=await createGateway(defaultConfig(env,{probeLocal:false}), {env,fetch:async(url,req)=>{
    if (url.endsWith('/models')) return Response.json({data:[{id:'Kwai-Kolors/Kolors',free:true},{id:'Pro/Kwai-Kolors/Kolors',free:true}]});
    calls.push([url,JSON.parse(req.body)]);
    return Response.json({images:[{url:'https://example.test/image'}]});
  }});
  t.after(()=>g.close());
  assert.deepEqual(visibleSources(g)[0].mediaModels,['Kwai-Kolors/Kolors']);
  const result=await g.call('image',{model:'auto',prompt:'海',size:'1024x1024',n:1});
  assert.deepEqual(result.data,[{url:'https://example.test/image'}]);
  assert.deepEqual(calls,[['https://api.siliconflow.cn/v1/images/generations',
    {model:'Kwai-Kolors/Kolors',prompt:'海',image_size:'1024x1024',batch_size:1}]]);
});
