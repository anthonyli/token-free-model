import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGateway } from '../src/gateway.js';
import { normalizeConfig } from '../src/config.js';
import { loadWorkspace } from '../src/workspace.js';
import { agnesProvider } from '../src/agnes.js';
import { agnesPriceFixture } from './agnes-price-fixture.js';
import { defaultConfig } from '../src/presets.js';
import { pageSources } from '../src/official-pages.js';
import { agnesSources } from '../src/agnes-prices.js';
import { freeKeyHash, freeKeyController } from '../src/free-keys.js';
import { pricing } from '../src/pricing.js';
import { deferred } from './helpers.js';

const env = { AGNES_API_KEY: 'unconfirmed-test-key' };
const tag = 'agnes-3.0-flash';
const agnes = agnesProvider('agnes');
const rows = agnes.models.map(({id}) => ({ id }));
const messages = [{ role:'user', content:'test' }];
const tmp = t => {
  const root = mkdtempSync(join(tmpdir(),'tfm-page-prices-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const dir = join(root, '.tfm');
  mkdirSync(dir);
  return { root, dir };
};
const all = g => g.sources().flatMap(s => [...s.enabledModels, ...s.mediaModels]);

test('官网价格和密钥确认求交集，改价、冲突、下架、过期均能阻止已确认的指定调用', async t => {
  const { dir } = tmp(t);
  let body = { data:rows }, page = agnesPriceFixture(), key = env.AGNES_API_KEY, now = Date.now();
  t.mock.method(Date,'now',()=>now);
  const calls = [];
  const change = () => ({ env:{AGNES_API_KEY:key}, providers:[agnesProvider('agnes')] });
  const gateway = await createGateway({providers:[agnes]}, {env, fetch: async (url, options) => {
    calls.push([url,options.method,options.headers.Authorization]);
    if(url === agnesSources.agnes.url) return new Response(page);
    return Response.json(body);
  }});
  t.after(()=>gateway.close());
  assert.deepEqual(all(gateway),[]);
  assert.match(gateway.sources()[0].priceStatus.reason,/确认当前密钥/);
  const ctl = freeKeyController(gateway,dir,change);
  const revision = ctl.details('agnes').freeKeyRevision;
  ctl.set('agnes',true,revision);
  await gateway.refreshModels('agnes');
  assert.equal(all(gateway).length,5);
  assert.throws(()=>ctl.set('agnes',false,revision));
  assert.equal(ctl.details('agnes').freeKeyConfirmed,true);
  body = { data: rows, group:'agent-plan' };
  await gateway.refreshModels();
  assert.deepEqual(all(gateway),[]);
  assert.match(gateway.sources()[0].priceStatus.reason,/分组/);
  body = { data:[...rows,{id:tag,price:1}] };
  await gateway.refreshModels();
  assert.equal(all(gateway).length,4);
  assert.ok(!all(gateway).includes(tag));
  body = { data:rows };
  page = agnesPriceFixture().replaceAll('$0 / M','$1 / M');
  await gateway.refreshModels();
  assert.equal(all(gateway).length,4);
  await assert.rejects(gateway.chatCompletions({model:'agnes/'+tag,messages}),/已停用/);
  page = agnesPriceFixture();
  body = { data:rows.slice(1) };
  await gateway.refreshModels();
  assert.equal(all(gateway).length,4);
  assert.match(gateway.sources()[0].priceStatus.disabled[0].reason,/未列出/);
  body = { data:rows };
  await gateway.refreshModels();
  assert.equal(all(gateway).length,5);
  now += pricing.maxAgeMs;
  assert.deepEqual(all(gateway),[]);
  key = 'new-key';
  assert.throws(()=>ctl.set('agnes',false,ctl.details('agnes').freeKeyRevision));
  await gateway.replaceProvider('agnes',change());
  assert.equal(ctl.details('agnes').freeKeyConfirmed,false);
  assert.deepEqual(all(gateway),[]);
  assert.ok(calls.every(([url,method,secret])=>method==='GET' && (url===agnesSources.agnes.url ?
    secret===undefined : url===agnes.baseURL+'/models' && !!secret)));
  assert.doesNotMatch(JSON.stringify(gateway.sources()),/unconfirmed-test-key|new-key|freeKeyHash/);
});

test('CLI 仅在当前工作目录绑定站点和已生效密钥，撤销或轮换后须重新确认', t => {
  const {root,dir} = tmp(t);
  const keyFile=join(dir,'free-keys.local.json');
  const envFile=join(dir,'.env');
  const key='workspace-confirm-example';
  const run=action=>execFileSync(process.execPath,[fileURLToPath(new URL('../bin/server.js',import.meta.url)),
    'free-key','agnes',action],{cwd:root,env:{TFM_HOME:root},encoding:'utf8'});
  const status=()=>{
    const {config,env}=loadWorkspace({env:{TFM_HOME:root}});
    return normalizeConfig(config,env).providers.filter(p=>p.kind==='agnes').map(p=>p.freeKeyConfirmed);
  };
  writeFileSync(envFile,'AGNES_API_KEY='+key+'\nAGNES_CN_API_KEY='+key);
  assert.deepEqual(status(),[false,false]);
  assert.ok(!run('confirm').includes(key));
  assert.deepEqual(status(),[true,false]);
  assert.ok(!readFileSync(keyFile,'utf8').includes(key));
  if(process.platform!=='win32') assert.equal(statSync(keyFile).mode & 0o777,0o600);
  run('revoke');
  assert.deepEqual(status(),[false,false]);
  run('confirm');
  writeFileSync(envFile,'AGNES_API_KEY=new-key');
  assert.deepEqual(status(),[false]);
  writeFileSync(envFile,'AGNES_API_KEY='+key);
  assert.deepEqual(status(),[false]);
  const fp=freeKeyHash('agnes',key);
  for(const p of [{...agnes, apiKey:'changed'}, {...agnesProvider('agnes-cn'),apiKey:key}]) {
    assert.equal(normalizeConfig({providers:[{...p,freeKeyHash:fp,freeKeyConfirmed:true}]}).providers[0].freeKeyConfirmed,false);
  }
});

test('换密钥时忽略迟到的官网响应，旧确认不会恢复旧路由', async t => {
  const wait = deferred();
  let slow = false;
  const p = {...agnes,freeKeyHash:freeKeyHash('agnes',env.AGNES_API_KEY)};
  const gateway=await createGateway({providers:[p]},{env,fetch: async url=>{
    if(url===agnesSources.agnes.url) {
      if(slow) await wait.promise;
      return new Response(agnesPriceFixture());
    }
    return Response.json({data:rows});
  }});
  t.after(()=>gateway.close());
  assert.equal(all(gateway).length,5);
  slow=true;
  const old=gateway.refreshModels('agnes');
  slow=false;
  await gateway.replaceProvider('agnes',{providers:[p],env:{AGNES_API_KEY:'changed'}});
  wait.resolve();
  await old;
  assert.deepEqual(all(gateway),[]);
  assert.match(gateway.sources()[0].priceStatus.reason,/确认当前密钥/);
});

test('官网只读且不带密钥，定时检查到收费即停、恢复免费后重新启用', {timeout:8000}, async t=>{
  const env={MOSS_API_KEY:'test-only-moss',MOSS_TRIAL:'1'};
  const policy={...pricing,intervalMs:1000,maxAgeMs:3000};
  const page=pageSources.moss.proof.join(' ');
  const log=[], ticks=[deferred(),deferred(),deferred()];
  let index=0;
  const gateway=await createGateway({...defaultConfig(env,{probeLocal:false}),pricing:policy},{env,
    fetch:async(url,init)=>{
      log.push([url,init.method,init.credentials,init.redirect,init.cache,Object.keys(init.headers)]);
      if(log.length>3) return new Response(null,{status:302,headers:{Location:'https://bad.invalid'}});
      return new Response(log.length===2?page.replace('0 积分','1 积分'):page);
    },
    onEvent(e){if(e.type==='refreshed') ticks[index++]?.resolve();}
  });
  t.after(()=>gateway.close());
  const keep=setTimeout(()=>{},7000);
  t.after(()=>clearTimeout(keep));
  assert.deepEqual(all(gateway),['moss-vl-1.0']);
  await ticks[1].promise;
  assert.deepEqual(all(gateway),[]);
  assert.ok(gateway.sources()[0].priceStatus.reason);
  await ticks[2].promise;
  assert.deepEqual(all(gateway),['moss-vl-1.0']);
  await gateway.refreshModels();
  assert.deepEqual(all(gateway),[]);
  assert.match(gateway.sources()[0].priceStatus.reason,/下载失败/);
  assert.deepEqual(log,Array(4).fill([pageSources.moss.url,'GET','omit','error','no-store',['Accept']]));
});
