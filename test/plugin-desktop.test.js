import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGateway } from '../src/index.js';

const bin = fileURLToPath(new URL('../bin/server.js', import.meta.url));
const feed = new URL('./fixtures/workspace-catalog.mjs', import.meta.url);
const args = process.versions.bun ? ['--no-env-file', '--preload', fileURLToPath(feed), bin] : ['--import', feed.href, bin];
const id = 'plugin-independent';
const pkg = 'independent-test-plugin';
// No external service or login. The worker processes the request through the
// same OpenCode API used by separately installed provider packages.
const plugin = `
export async function Example() {
  const free = output => ({ free:true, inputs:['text'], outputs:[output] });
  return {
    auth: { provider:'independent', methods:[
      {type:'api', keyless:true, authorize:async () => ({type:'success', key:'mock-local-key', metadata:{mode:'local'}})}
    ], loader:async () => ({
      baseURL:'https://fixture.invalid/v1',
      async fetch(url,request) {
        const path = new URL(url).pathname;
        if (request.method === 'GET' && path === '/v1/videos/test-job') return Response.json({id:'test-job',status:'complete'});
        if (request.method === 'GET' && path === '/v1/videos/test-job/content') return new Response('mp4',{headers:{'Content-Type':'video/mp4'}});
        const body = JSON.parse(request.body);
        if (path === '/v1/chat/completions' && body.model === 'chat') return Response.json({choices:[{message:{role:'assistant',content:'ok'}}]});
        if (path === '/v1/images/generations' && body.model === 'image') return Response.json({data:[{b64_json:'b2s='}]});
        if (path === '/v1/audio/speech' && body.model === 'audio') return new Response('mp3',{headers:{'Content-Type':'audio/mpeg'}});
        if (path === '/v1/videos' && body.model === 'video') return Response.json({id:'test-job',status:'queued'});
        if (path === '/v1/embeddings' && body.model === 'vec') return Response.json({data:[{embedding:[1,2]}]});
        if (path === '/v1/rerank' && body.model === 'rank') return Response.json({results:[{index:1}]});
        throw Error('wrong operation');
      },
    })},
    provider:{ id:'independent', models:async()=>({
      chat:free('text'), image:free('image'), audio:free('audio'), video:free('video'), vec:free('embedding'), rank:free('rerank'),
      paid:{...free('image'),pricing:{image:1}}, unknown:{}, mixed:{...free('text'),cost:{cache:{write:1}}},
      tagged:{...free('video'),isFree:false}, other:{...free('audio'),api:{npm:'@ai-sdk/anthropic'}}
    }) }
  };
}`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'tfm-standalone-'));
  const folder = join(cwd, '.tfm/plugins/node_modules', pkg);
  mkdirSync(folder, { recursive:true });
  writeFileSync(join(folder, 'package.json'), JSON.stringify({name:pkg,version:'1.0.0',main:'index.mjs'}));
  writeFileSync(join(folder, 'index.mjs'), plugin);
  const env = { TOKEN_FREE_MODEL_HOME:cwd, HOME:cwd, TMPDIR:cwd, PORT:'0', PUBLIC_CATALOG:'0',
    LMSTUDIO_BASE_URL:'off', OLLAMA_BASE_URL:'off', GROQ_API_KEY:'unused-test', GROQ_MODELS:'stay', GROQ_DAILY:'5' };
  t.after(() => rmSync(cwd, { force:true, recursive:true }));
  const cli = async (...command) => {
    const { stdout } = await promisify(execFile)(process.execPath, [...args,...command], {cwd,env,timeout:7500});
    return JSON.parse(stdout);
  };
  return {cwd,env,cli};
}

test('CLI 可通过插件声明的 keyless 方法登录，跨进程启用后仍只开放免费模型', async t => {
  const {cwd,env,cli} = fixture(t);
  await cli('plugin','add',pkg,'independent');
  const {stdout,stderr} = await promisify(execFile)(process.execPath,[...args,'plugin','login',id,'0'],{cwd,env,timeout:7500});
  assert.doesNotMatch(stdout+stderr,/mock-local-key|https?:/);
  const [account] = await cli('plugin','sources');
  assert.ok(account.authorized && !account.hasKey && !account.enabled);
  await cli('plugin','enable',id);
  const {sources} = await cli('models');
  assert.deepEqual(sources.find(p=>p.provider===id).enabledModels,['chat']);
  assert.doesNotMatch(JSON.stringify(sources),/mock-local-key/);
});

test('独立插件跨 CLI、桌面、SDK 共用，在线启停只更新本来源，不向状态或普通接口泄露授权', async t => {
  const {cwd,env,cli} = fixture(t);
  assert.deepEqual(await cli('plugin','add',pkg,'independent'), {id,enabled:false});
  assert.equal((await cli('plugin','sources'))[0].enabled,false);
  const child = spawn(process.execPath,[...args,'--desktop'],{cwd,env});
  const timer = setTimeout(()=>child.kill('SIGKILL'),10000);
  const closed = once(child,'close');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  async function next() {
    const {value,done} = await lines.next();
    assert.equal(done,false);
    assert.doesNotMatch(value,/mock-private-key/);
    return JSON.parse(value);
  }
  try {
    const before = await next();
    assert.equal(before.sources.length,1);
    child.stdin.write('plugin:1:'+JSON.stringify({op:'save',id,enabled:true,key:'mock-private-key'})+'\n');
    const pending = await next();
    assert.equal(pending.baseURL,before.baseURL);
    assert.deepEqual(pending.syncingProviders,[id]);
    assert.equal((await next()).status,'plugin-result');
    const ready = await next();
    assert.deepEqual(ready.sources.find(p=>p.provider==='groq'),before.sources[0]);
    const p = ready.sources.find(p=>p.provider===id);
    assert.deepEqual(p.enabledModels,['chat']);
    assert.deepEqual(p.mediaModels,['image','audio','video','vec','rank']);
    assert.deepEqual(p.modelDetails.map(m=>m.id),['chat',...p.mediaModels]);
    assert.equal((await fetch(ready.baseURL+'/plugins')).status,404);
    const result = await fetch(ready.baseURL+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:id+'/chat',messages:[{role:'user',content:'test'}]})});
    assert.equal((await result.json()).choices[0].message.content,'ok');
    child.stdin.write('plugin:2:'+JSON.stringify({op:'save',id,enabled:false})+'\n');
    let event, state;
    do {
      event = await next();
      if (event.status==='ready') state=event;
    } while(event.requestID!=='2');
    assert.equal(event.status,'plugin-result');
    assert.equal(state.baseURL,before.baseURL);
    assert.deepEqual(state.sources,before.sources);
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timer);
  }
  assert.deepEqual(await cli('plugin','enable',id), {id,enabled:true});
  const {sources} = await cli('models');
  assert.deepEqual(sources.find(p=>p.provider===id).enabledModels,['chat']);
  assert.doesNotMatch(JSON.stringify(sources),/mock-private-key/);
  const gateway = await createGateway(undefined, { env, fetch: async (url, init) => {
    assert.equal(new URL(url).hostname, 'api.groq.com');
    assert.equal(init.method, 'GET');
    return Response.json({ data: [{ id: 'stay', free: true }] });
  } });
  try { assert.ok(gateway.models().data.some(row=>row.id===id+'/chat')); }
  finally { gateway.close(); }
  assert.deepEqual(await cli('plugin','disable',id), {id,enabled:false});
  assert.equal((await cli('models')).sources.length,1);
  await cli('plugin','logout',id);
  assert.equal((await cli('plugin','sources'))[0].hasKey,false);
  await assert.rejects(cli('plugin','enable',id));
});

test('插件同类分组可调用免费生图、声音、视频、向量和重排，视频只能由原账号查询', async t => {
  const {cwd}=fixture(t);
  const entry={id,kind:'opencode',free:true,plugin:{package:pkg,provider:'independent',anonymous:true,mode:'chat'}};
  const gateway=await createGateway({pluginDir:join(cwd,'.tfm/plugins'),providers:[entry],
    groups:{media:['image','audio','video','vec','rank'].map(m=>id+'/'+m)}});
  t.after(()=>gateway.close());
  const ask=(type,input)=>gateway.request(type,{model:'group/media',...input},{clientId:'test'});
  assert.deepEqual((await ask('image',{prompt:'test'})).data.data,[{b64_json:'b2s='}]);
  assert.equal(Buffer.from((await ask('audio',{input:'test'})).bytes).toString(),'mp3');
  assert.deepEqual((await ask('embedding',{input:'test'})).data.data,[{embedding:[1,2]}]);
  assert.deepEqual((await ask('rerank',{query:'test',documents:['one','two']})).data.results,[{index:1}]);
  const job=(await ask('video',{prompt:'test'})).data.id;
  await assert.rejects(gateway.videoResult(job,{clientId:'other'}),{code:'video_not_found'});
  assert.equal((await gateway.videoResult(job,{clientId:'test'})).data.status,'complete');
  assert.equal(Buffer.from((await gateway.videoResult(job,{clientId:'test',content:true})).bytes).toString(),'mp4');
  await gateway.replaceProvider(id,{pluginChange:true,providers:[entry]});
  await assert.rejects(gateway.videoResult(job,{clientId:'test'}),{code:'video_not_found'});
});
