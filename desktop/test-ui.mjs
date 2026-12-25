// Standalone browser check. Run "node desktop/test-ui.mjs" with Playwright
// and its Chromium browser installed. No gateway, accounts or network needed.
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { bundledPlugins } from '../src/plugin-catalog.js';
import { ccSwitchApps } from '../src/cc-switch.js';
import { createGateway } from '../src/gateway.js';
import { pricing } from '../src/pricing.js';
import { freeDirectory } from '../src/free-directory.js';
const { chromium }=createRequire(import.meta.url)('playwright');
const url=new URL('./ui/index.html',import.meta.url).href;
const catalog=bundledPlugins();

function mockGateway({plugins=[],apps=[],directory}={}) {
  window.discoveryRequests=0;
  window.updateStatus={available:true,autoDownload:true,percent:-1,source:'本机',version:'1.0',currentVersion:'0.0.3',onlineCheck:'checked'};
  const models=Array.from({length:1500},(_,i)=>'qwen/'+(i%2?'chat':'vision')+'-'+i);
  const source={provider:'openrouter',enabledModels:models,modelTypes:models.map((id,i)=>({
    id,inputs:['image','text'],outputs:[i%2?'text':'image']
  }))};
  window.snapshot={status:'ready',baseURL:'http://127.0.0.1:3426/v1',canToggleLocalNoKey:true,
    sources:[source],groups:{demo:['openrouter/'+models[0]]},refreshedAt:1,ccSwitchApps:apps};
  window.mygo={call:async(op,data,...args)=>{
    switch(op) {
      case 'Gateway.Theme':return 'system';
      case 'Gateway.FreeDirectory':return JSON.stringify(directory);
      case 'Gateway.ModelChecks':return JSON.stringify({version:1,checks:directory?[
        {model:'openrouter/qwen/chat-1',type:'text',status:'ok',ms:1250,checkedAt:'2026-12-15T08:41:00Z',reason:'返回有效文本'},
        {model:'openrouter/qwen/chat-1',type:'text',status:'failed',checkedAt:'2026-12-15T08:30:00Z',reason:'旧记录'},
        {model:'openrouter/qwen/vision-0',type:'image',status:'failed',checkedAt:'2026-12-15T08:42:00Z',reason:'请求限流（429）'},
        {model:'openrouter/qwen/chat-3',type:'text',status:'skipped',checkedAt:'2026-12-15T08:43:00Z',reason:'免费资格未确认'},
        {model:'openrouter/qwen/chat-5',type:'image',status:'ok',checkedAt:'2026-12-15T08:44:00Z'},
        {model:'other/qwen/chat-7',type:'text',status:'ok',checkedAt:'2026-12-15T08:44:00Z'}
      ]:[]});
      case 'Gateway.OpenOffer':window.lastOffer=data;return;
      case 'Gateway.SetTheme':window.lastTheme=data;return;
      case 'Gateway.UpdateStatus':return structuredClone(window.updateStatus);
      case 'Gateway.CheckForUpdates':window.updateStatus.onlineCheck='checking';return;
      case 'Gateway.InstallUpdate':throw Error('更新包校验失败');
      case 'Gateway.ProviderSettings':return {providers:{openrouter:{managed:true}}};
      case 'Gateway.Snapshot':return structuredClone(window.snapshot);
      case 'Gateway.ReadDocument':return '## 隐私政策\n正文\n'.repeat(100);
      case 'Gateway.RequestHistory': {
        const [until,page] = args;
        const rows = window.historyRows.filter(row=>row.at>=data && row.at<until);
        const groups = new Map();
        for (const row of rows) {
          const group=groups.get(row.model) || {model:row.model,count:0,ended:0,success:0,ms:0};
          groups.set(row.model,group);
          group.count++;
          if(row.status==='pending') continue;
          group.ended++;
          if(row.status==='completed') group.success++;
          group.ms+=row.durationMs;
          for(const k of ['inputTokens','outputTokens']) if(row[k]!=null) group[k]=(group[k]||0)+row[k];
        }
        return {groups:[...groups.values()].sort((a,b)=>b.count-a.count),count:rows.length,
          page,pages:Math.max(1,Math.ceil(rows.length/50)),requests:rows.slice((page-1)*50,page*50)};
      }
      case 'Gateway.ClearRequests':
        if (window.rejectClear) throw Error('未能清空本机请求记录');
        window.snapshot.hasRequests=false;
        window.snapshot.requestRevision++;
        window.historyRows=[];
        return;
      case 'Gateway.CopyBaseURL':return;
      case 'Gateway.AddToMagpie':return new Promise(resolve=>{window.finishImport=resolve;});
      case 'Gateway.CCSwitchApps':return window.ccTargets??apps.map(item=>item.id);
      case 'Gateway.CCSwitchModels':
        if (window.ccUnavailable) throw Error('offline');
        return ['auto','auto-local','group/写作','openrouter/'+'long-'.repeat(75)];
      case 'Gateway.SaveCCSwitchRoute':
        (snapshot.ccSwitchRoutes??={})[data]=args[0];
        return;
      case 'Gateway.AddToCCSwitch':
        window.ccRequest=[data,...args];
        window.ccImports=(window.ccImports??0)+1;
        return new Promise((resolve,reject)=>{window.finishCC=resolve;window.rejectCC=reject;});
      case 'Gateway.CopyGroupName':window.copiedRoute=data;return;
      case 'Gateway.SaveGroups':
        snapshot.groups=JSON.parse(data);
        snapshot.magpieGroupSync='syncing';
        return;
      case 'Gateway.RetryMagpieGroups':
        if (window.rejectRetry) throw Error('请先恢复原来的本机免 Key 网关');
        snapshot.magpieGroupSync='syncing';
        return;
      case 'Gateway.SetLocalNoKey':return; // Command acknowledged, snapshot still pending.
      case 'Gateway.Refresh':throw Error('offline');
      case 'Gateway.RevealProviderKey':return new Promise(resolve=>{window.completeReveal=resolve;});
      case 'Gateway.PluginAction': {
        if(JSON.parse(data).op==='list') return JSON.stringify(window.pluginList??{providers:[],packages:[]});
        if(JSON.parse(data).op==='discover') {
          window.discoveryRequests++;
          return JSON.stringify({warnings:[],packages:plugins});
        }
      }
    }
    throw Error('Unexpected call '+op);
  }};
}

async function checkModelLimits() {
  const ids=['qwen/chat-1','qwen/chat-3'];
  const source={provider:'openrouter',enabledModels:ids,catalogModels:['qwen/unused'],
    modelTypes:ids.map(id=>({id,outputs:['text']}))};
  snapshot.sources=[source];
  await poll();
  go('models',true);
  const results=[];
  for (const query of ['', 'qwen/chat-1']) {
    $('query').value=query;
    filterModels();
    for (const [quota,provider] of [
      [{},null],[{reason:'dailyRequests'},null],[{cooldownUntil:Date.now()+60000},null],
      [{cooldownUntil:Date.now()-1},null],[{},{allowed:false}],[{},null]
    ]) {
      source.modelQuotas={[ids[0]]:quota};
      source.quota=provider;
      await poll();
      const rows=[...$('modelList').children];
      results.push([rows.length,rows[0].children[3].textContent.split('至')[0],$('availableCount').textContent]);
    }
  }
  // A snapshot may be unchanged when the last model cooldown expires.
  const clock=Date.now;
  const deadline=clock()+60000;
  source.modelQuotas={[ids[0]]:{cooldownUntil:deadline}};
  await poll();
  try {
    Date.now=()=>deadline;
    await poll();
    const row=$('modelList').firstElementChild;
    results.push([row.children[3].textContent,$('availableCount').textContent]);
  } finally { Date.now=clock; }
  return results;
}

function checkGeminiEditor() {
  const result=[];
  for (const models of ['gemini-helium','models/gemini-helium','']) {
    settings.providers.gemini=models?{managed:true,models,daily:'20'}:{};
    openEditor('gemini');
    result.push([$('allowance').hidden,$('modelsInput').value,$('daily').value]);
    closeEditor();
  }
  return result;
}

async function modelLimits(browser) {
  const page=await browser.newPage({offline:true});
  await page.addInitScript(mockGateway,{directory:freeDirectory()});
  await page.goto(url);
  await page.waitForFunction(()=>!document.getElementById('checkScope').hidden);
  const results=await page.evaluate(checkModelLimits);
  const expected=[];
  for (const [size,active] of [[3,2],[1,1]]) {
    for (const [label,count] of [['已启用',active],['今日额度已用完',active-1],['冷却',active-1],
      ['已启用',active],['额度已用完',0],['已启用',active]]) {
      expected.push([size,label,count+' 个已启用且未受限 · 1 个上次实测可用']);
    }
  }
  expected.push(['已启用','1 个已启用且未受限 · 1 个上次实测可用']);
  assert.deepEqual(results,expected);
  assert.deepEqual(await page.evaluate(checkGeminiEditor),[
    [false,'gemini-helium','20'],[false,'models/gemini-helium','20'],[true,'',''],
  ]);
  await page.close();
}

async function scenario(browser,width,colorScheme,reducedMotion) {
  const page=await browser.newPage({viewport:{width,height:width<500?640:800},colorScheme,reducedMotion,
    hasTouch:width<500,offline:true});
  const errors=[];
  page.setDefaultTimeout(4000);
  page.on('pageerror',error=>errors.push(error.message));
  const click=selector=>width<500?page.tap(selector):page.click(selector);
  const nav=id=>click('nav [data-page="'+id+'"]');
  const checkFieldFocus=async selector=>{
    const style=await page.locator(selector).evaluate(el=>{
      const s=getComputedStyle(el);
      return [el.matches(':focus-within'),s.outlineStyle,s.borderTopWidth,s.backgroundImage,s.boxShadow];
    });
    assert.deepEqual(style.slice(0,3),[true,'none','1px'],selector);
    assert.match(style[3],/linear-gradient\(.*rgb\(255, 100, 40\)/,selector);
    assert.equal(style[4],'none',selector);
  };
  const check=async()=>{
    const overflow=await page.evaluate(()=>[...document.querySelectorAll(
      'main,aside,.windowBar,.brand,#update,.windowTools,.barPanel,.gateway,nav,nav button,header,.actions,.source,.model,.groupTitle,.panel,dialog[open],#toast,#requestReport,'+
      '.pluginCard,.pluginName,.pluginTags,.packageLine,#pluginTools,.routeHead,.routeName,.routeMembers,#magpieGroupError,'+
      '.offer,.offerModels,.offerInfo,.offerScope,#directoryTools,#offerTypes,.priceNotice,.disabledPrice'
    )].filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>n.id||n.className||n.tagName));
    assert.deepEqual(overflow,[]);
    assert.deepEqual(await page.evaluate(()=>innerWidth<=720?[]:
      [...document.querySelectorAll('button,input,select')].filter(el=>el.offsetWidth && getComputedStyle(el).fontSize!=='12px')
        .map(el=>el.id||el.className||el.tagName)),[]);
    assert.deepEqual(await page.evaluate(()=>{
      const height=innerWidth<=720?34:30;
      return [...document.querySelectorAll('.button')].filter(el=>{
        if(!el.offsetWidth) return false;
        const s=getComputedStyle(el);
        return el.offsetHeight!==height || parseFloat(s.borderRadius)!==height/2 || s.fontSize!==(innerWidth<=720?'13px':'12px') ||
          s.fontWeight!=='550' || s.borderTopWidth!=='0px' || s.boxShadow!=='none';
      }).map(el=>el.id||el.textContent);
    }),[]);
    assert.deepEqual(errors,[]);
  };
  try {
    await page.addInitScript(mockGateway,{plugins:catalog,apps:ccSwitchApps,directory:freeDirectory()});
    await page.goto(url);
    for(const id of ['sync','addPlugin','newGroup','pluginFree','exploreFree','copy','magpie','ccSwitch','ccImport','save','groupSave']) {
      assert.ok(await page.locator('#'+id).evaluate(el=>el.classList.contains('button')),id);
    }
    await page.waitForFunction(()=>document.getElementById('state').textContent.includes('运行中'));
    // MyGo reports the occupied native title bar area in CSS pixels.
    await page.evaluate(()=>{
      document.documentElement.style.setProperty('--mygo-titlebar-inset-left','74px');
      document.documentElement.style.setProperty('--mygo-titlebar-height','38px');
    });
    const update=page.locator('.windowBar #update');
    const brand=page.locator('.windowBar .brand');
    assert.equal(await page.title(),'TF');
    assert.equal(await brand.innerText(),await page.title());
    assert.ok((await brand.boundingBox()).x>74);
    const gateway=page.locator('.windowBar .gateway');
    const docs=page.locator('.windowBar #openDocs');
    const theme=page.locator('.windowBar #themeToggle');
    const gatewayBefore=await gateway.boundingBox();
    const docsBefore=await docs.boundingBox();
    const themeBefore=await theme.boundingBox();
    assert.equal(await page.locator('aside :is(.gateway,#openDocs,#themeToggle,#update)').count(),0);
    assert.ok(docsBefore.x+docsBefore.width<themeBefore.x && themeBefore.y<12);
    for(const selector of ['#state','#shortCopy','#update','#openDocs','#themeToggle']) {
      const region=await page.locator('.windowBar '+selector).evaluate(el=>getComputedStyle(el).getPropertyValue('--app-region').trim());
      assert.equal(region,'no-drag',selector);
    }
    const initial=await update.boundingBox();
    assert.ok(initial.x+initial.width<docsBefore.x);
    assert.ok(gatewayBefore.x>=(await brand.boundingBox()).x+(await brand.boundingBox()).width);
    assert.ok(gatewayBefore.y<12 && gatewayBefore.x+gatewayBefore.width<initial.x);
    assert.equal(await page.isVisible('#shortURL'),false);
    assert.equal(await page.isVisible('#themePanel'),false);
    assert.equal((await page.locator('.windowBar').boundingBox()).height,38);
    if(width>720) assert.ok(initial.width<=100 && initial.height<=26 && initial.x>width-210);
    const status=values=>page.evaluate(async values=>{
      Object.assign(window.updateStatus,values);
      await pollUpdates();
    },values);
    await status({available:false});
    assert.equal(await update.isVisible(),false);
    assert.deepEqual(await gateway.boundingBox(),gatewayBefore);
    assert.deepEqual(await docs.boundingBox(),docsBefore);
    assert.deepEqual(await theme.boundingBox(),themeBefore);
    await status({percent:37});
    assert.equal(await update.isDisabled(),true);
    assert.match(await update.getAttribute('aria-label'),/37%/);
    assert.equal(await update.locator('use').getAttribute('href'),'#downloadProgress');
    assert.deepEqual(await update.boundingBox(),initial);
    await status({available:true,preparing:true,percent:-1});
    assert.equal(await update.getAttribute('aria-busy'),'true');
    assert.equal(await update.isDisabled(),true);
    await status({preparing:false,busy:true});
    assert.equal(await update.isDisabled(),true);
    await status({busy:false});
    await click('#update');
    await page.waitForFunction(()=>document.querySelector('#update span').textContent.includes('重试'));
    assert.equal(await update.isEnabled(),true);
    await status({version:'1.1'});
    assert.equal((await update.textContent()).trim(),'更新并重启');
    assert.equal(await update.locator('use').getAttribute('href'),'#up');
    await click('#themeToggle');
    await click('#themePanel [value=dark]');
    await page.waitForFunction(()=>window.lastTheme==='dark');
    assert.equal(await theme.locator('use').getAttribute('href'),'#moon');
    assert.equal(await theme.getAttribute('aria-expanded'),'false');
    await page.emulateMedia({colorScheme:'dark'});
    await page.emulateMedia({colorScheme});
    await theme.focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(()=>document.activeElement.value),'dark');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>window.lastTheme==='system');
    assert.equal(await theme.locator('use').getAttribute('href'),'#machine');
    await click('#state');
    await click('#themeToggle');
    assert.equal(await page.getAttribute('#state','aria-expanded'),'false');
    assert.equal(await theme.getAttribute('aria-expanded'),'true');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'themeToggle');
    await click('#openDocs');
    await page.waitForSelector('#documents[open]');
    await page.keyboard.press('Escape');
    const sidebar=page.locator('aside');
    const expanded=(await sidebar.boundingBox()).width;
    if(width>720) {
      await click('#sidebarToggle');
      assert.equal(await page.getAttribute('#sidebarToggle','aria-expanded'),'false');
      assert.deepEqual(await update.boundingBox(),initial);
      assert.deepEqual(await gateway.boundingBox(),gatewayBefore);
      assert.deepEqual(await theme.boundingBox(),themeBefore);
      assert.ok((await sidebar.boundingBox()).width<expanded/2);
      assert.equal(await page.isVisible('nav [data-page=connect] span'),false);
    } else {
      assert.equal(await page.isVisible('#sidebarToggle'),false);
      assert.ok((await page.locator('aside').boundingBox()).height<100);
    }
    await click('#state');
    assert.equal(await page.isVisible('#cloudPage'),true);
    assert.equal(await page.getAttribute('#state','aria-expanded'),'true');
    assert.equal(await page.textContent('#shortURL'),'http://127.0.0.1:3426/v1');
    await click('#shortCopy');
    assert.equal(await page.getAttribute('#shortCopy use','href'),'#check');
    await click('#cloudPage .identity');
    assert.equal(await page.getAttribute('#state','aria-expanded'),'false');
    await click('#state');
    await click('#gatewayConnect');
    assert.equal(await page.isVisible('#connectPage'),true);
    assert.equal(await page.getAttribute('#state','aria-expanded'),'false');
    assert.equal(await page.textContent('#currentVersion'),'TF v0.0.3');
    assert.match(await page.textContent('#checkHint'),/暂无可用更新/);
    await click('#checkUpdates');
    await page.waitForSelector('#checkUpdates:disabled');
    assert.match(await page.textContent('#checkHint'),/正在检查/);
    await status({onlineCheck:'failed'});
    assert.equal(await page.isEnabled('#checkUpdates'),true);
    assert.match(await page.textContent('#checkHint'),/重试/);
    await status({onlineCheck:'offline'});
    assert.equal(await page.isDisabled('#checkUpdates'),true);
    await status({onlineCheck:'checked',onlineVersion:'0.0.4'});
    assert.match(await page.textContent('#checkHint'),/GitHub.*v0\.0\.4/);
    assert.equal(await page.textContent('#currentVersion'),'TF v0.0.3');
    await check();
    if(width>720) {
      await page.evaluate(()=>{
        const toggle=document.getElementById('sidebarToggle');
        for(let i=0;i<3;i++) toggle.click();
      });
      await page.waitForFunction(()=>getComputedStyle(document.querySelector('main')).transform==='none');
      assert.equal((await sidebar.boundingBox()).width,expanded);
      assert.equal(await page.getAttribute('#sidebarToggle','aria-expanded'),'true');
      assert.equal(await page.isVisible('nav [data-page=connect] span'),true);
    }
    await nav('cloud');
    await check();
    await click('#sync');
    await page.waitForFunction(()=>document.getElementById('toast').textContent.includes('无法发起同步'));
    await click('#cloudPage [data-id=openrouter] .sourceActions .button');
    await checkFieldFocus('#secret');
    await check();
    await click('#toggleKey');
    await page.keyboard.press('Escape');
    await page.evaluate(()=>window.completeReveal('test'));
    assert.deepEqual(await page.locator('#secret').evaluate(el=>[el.value,el.type]),['','password']);
    await page.fill('#offerSearch','AgNeS');
    assert.equal(await page.textContent('#offerCount'),'1 个平台');
    assert.equal(await page.inputValue('.sitePicker'),'agnes-cn');
    assert.deepEqual(await page.locator('.offerModels b').allTextContents(),['文本','图片','视频']);
    assert.deepEqual(await page.locator('.offerModels span').allTextContents(),[
      'Agnes 3.0 Flash','Image 2.0 Flash、Image 2.1 Flash、Image 2.5 Flash','Video 2.5 Flash'
    ]);
    await page.selectOption('.sitePicker','agnes');
    await click('.offerScope .external');
    assert.equal(await page.evaluate(()=>window.lastOffer),'https://wiki.agnes-ai.com/en/docs/pricing');
    await click('#providerList [data-id=agnes] .button');
    assert.match(await page.textContent('#editTitle'),/国际站/);
    assert.equal(await page.isVisible('#confirmUse'),true);
    await page.keyboard.press('Escape');
    await click('#offerTypes [value=image]');
    assert.deepEqual(await page.locator('.offerModels b').allTextContents(),['图片']);
    await click('#offerTypes [value=audio]');
    assert.equal(await page.locator('.offer').count(),0);
    await click('#providerList .empty button');
    await page.selectOption('#offerCost','free');
    assert.equal(await page.locator('[data-platform=cloudflare]').count(),0);
    await click('#providerList [data-id=bilibili] .button');
    assert.equal(await page.isVisible('#fields'),false);
    assert.equal(await page.textContent('#save'),'启用翻译');
    await page.keyboard.press('Escape');
    await page.selectOption('#offerCost','credit');
    assert.equal(await page.locator('.sitePicker').count(),0);
    await click('#providerList [data-id=cloudflare] .button');
    assert.equal(await page.isVisible('#accountId'),true);
    await page.keyboard.press('Escape');
    await page.selectOption('#offerCost','');
    await page.selectOption('#offerAccess','external');
    assert.equal(await page.locator('.offer .sourceActions button').count(),0);
    assert.match(await page.locator('[data-platform=trae] .sourceDetail').textContent(),/仅限产品内/);
    await page.selectOption('#offerAccess','provider');
    assert.equal(await page.locator('[data-platform=trae]').count(),0);
    await page.fill('#offerSearch','MOSS-VL-Realtime-1.0');
    assert.equal(await page.locator('.offer').count(),0);
    await page.selectOption('#offerAccess','external');
    assert.match(await page.locator('.offer').textContent(),/WebSocket/);
    await page.fill('#offerSearch','');
    await page.selectOption('#offerAccess','');
    await checkFreeKeys(page,click,check);
    await check();
    await page.evaluate(()=>{
      const docs=document.getElementById('openDocs');
      docs.click();
      document.querySelector('#documents button').click();
      docs.click();
    });
    await page.waitForFunction(()=>document.querySelector('#documents[open]:not([inert])')?.clientHeight);
    await check();
    await page.keyboard.press('Escape');
    await nav('plugins');
    await page.waitForSelector('#exploreFree');
    assert.equal(await page.evaluate(()=>window.discoveryRequests),0);
    const libraryHeadings=()=>page.locator('#pluginLibrary h2:visible').allTextContents();
    assert.deepEqual(await libraryHeadings(),['探索免费模型']);
    assert.equal(await page.locator('#pluginLibrary article').count(),0);
    await check();
    // A removed package may leave a saved account. Only this account belongs
    // in management until the package is reinstalled or the account removed.
    const library=async list=>page.evaluate(async list=>{
      window.pluginList=list;
      await pluginPage.load();
    },list);
    const saved={id:'cline',provider:'cline',package:'@magpie-community/opencode-cline-auth',enabled:false};
    await library({providers:[saved],packages:[]});
    assert.deepEqual(await libraryHeadings(),['未安装的插件配置']);
    await click('#missingPlugins .sourceActions .button');
    assert.match(await page.textContent('#pluginBody'),/插件尚未安装/);
    assert.ok(await page.isVisible('#pluginBody .remove'));
    await page.keyboard.press('Escape');
    await page.waitForSelector('#pluginDialog',{state:'hidden'});
    await library({providers:[saved],packages:[{name:saved.package,kind:'provider',version:'0.1.18'}]});
    assert.deepEqual(await libraryHeadings(),['已安装']);
    assert.equal(await page.locator('#installedPlugins .source[data-id=cline]').count(),1);
    assert.equal(await page.locator('#missingPlugins .source').count(),0);
    await check();
    await library({providers:[],packages:[]});
    await page.waitForSelector('#exploreFree');
    assert.equal(await page.evaluate(()=>window.discoveryRequests),0);
    await check();
    await click('#addPlugin');
    await checkFieldFocus('#pluginDialog input[type=search]');
    await check();
    await click('#pluginClose');
    await page.waitForSelector('#pluginDialog',{state:'hidden'});
    await click('#pluginQuery');
    await checkFieldFocus('#pluginTools .search');
    assert.equal(await page.locator('#pluginQuery').evaluate(el=>getComputedStyle(el).backgroundImage),'none');
    await click('#exploreFree');
    await page.waitForSelector('.pluginCard');
    assert.equal(await page.inputValue('#pluginKind'),'provider');
    assert.equal(await page.getAttribute('#pluginFree','aria-pressed'),'true');
    assert.equal(await page.locator('.pluginCard:not(:has(.pluginTag.trial))').count(),0);
    await check();
    await click('#myPlugins');
    await click('#discoverPlugins');
    await page.waitForSelector('.pluginCard');
    assert.equal(await page.inputValue('#pluginKind'),'');
    assert.equal(await page.getAttribute('#pluginFree','aria-pressed'),'false');
    await click('.pluginCard summary');
    await page.waitForSelector('.pluginCard details[open] .pluginMeta');
    await check();
    const first=await page.locator('.pluginCard').first().elementHandle();
    await click('#pluginMore');
    assert.equal(await first.evaluate(n=>n===document.querySelector('.pluginCard') && n.querySelector('details').open),true);
    assert.equal(await page.locator('.pluginCard:not(:has(.pluginTag))').count(),0);
    await check();
    await page.dispatchEvent('#pluginKind','pointerdown',{pointerType:'mouse'});
    await page.focus('#pluginKind');
    assert.doesNotMatch(await page.locator('#pluginKind').evaluate(el=>getComputedStyle(el).backgroundImage),/gradient/);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'pluginOrigin');
    await checkFieldFocus('#pluginOrigin');
    await page.selectOption('#pluginKind','page');
    await page.waitForSelector('.pluginCard .pluginTag.unsupported');
    await check();
    await page.selectOption('#pluginKind','provider');
    await page.fill('#pluginQuery','语音合成');
    await page.waitForSelector('.pluginCard');
    assert.ok((await page.textContent('#pluginResults')).includes('ElevenLabs'));
    if(width===1440) {
      const identities=await page.evaluate(async entries=>{
        const urls=new Set();
        for(const pkg of entries) {
          const mark=pluginIdentity.logo(pkg),img=mark.querySelector('img');
          if(img) urls.add(img.src);
          else if(!document.querySelector(mark.querySelector('use').getAttribute('href'))) throw Error(pkg.name);
        }
        await Promise.all([...urls].map(async url=>{
          if(!url.startsWith(new URL('./marks/',location.href).href)) throw Error(url);
          const img=new Image();
          img.src=url;
          await img.decode();
        }));
        return urls.size;
      },catalog);
      console.log('Checked',catalog.length,'plugin identities and',identities,'local logos');
    }
    await check();
    await nav('groups');
    await checkRouteGroups(page,click,check);
    await click('[data-group="demo"] .editRoute');
    await checkFieldFocus('.groupIdField');
    await check();
    await click('#groupChoices label:nth-child(2)');
    assert.equal(await page.textContent('#groupCount'),'2');
    assert.equal(await page.locator('#groupEditor').getByRole('button',{name:/删除/}).count(),0);
    assert.equal(await page.locator('#groupChoices input:checked').count(),2);
    await check();
    await page.keyboard.press('Escape');
    await nav('requests');
    assert.equal(await page.textContent('#heading'),'请求记录');
    assert.ok(await page.isVisible('#requestsEmpty'));
    assert.ok(await page.isHidden('#clearRequests'));
    assert.ok(await page.isHidden('#sync'));
    await click('#requestsConnect');
    assert.ok(await page.isVisible('#connectPage'));
    await page.evaluate(async()=>{
      const at=Date.now();
      window.snapshot.hasRequests=true;
      window.snapshot.requestRevision=1;
      const midnight = daysAgo=>{
        const date=new Date(at);
        date.setDate(date.getDate()-daysAgo);
        return date.setHours(0,0,0,0);
      };
      const old = {requestedModel:'auto',model:'a/m',attempts:1,status:'completed',durationMs:200,inputTokens:1,outputTokens:2};
      window.historyRows=[
        {at,requestedModel:'group/写作',model:'a/m',attempts:2,status:'completed',durationMs:1500,inputTokens:1200,outputTokens:23},
        {at,requestedModel:'auto',model:'a/m',attempts:1,status:'stream_failed',durationMs:500,inputTokens:50,outputTokens:0},
        {at,requestedModel:'auto',model:'a/m',attempts:1,status:'pending'},
        {at,requestedModel:'<img src=x>',attempts:0,status:'failed',durationMs:20},
        ...Array.from({length:4},(_,i)=>({at,requestedModel:'test/'.repeat(100),model:'long/'.repeat(100)+i,
          status:'completed',attempts:1,durationMs:10})),
        ...[6,7,29,30].map(i=>({...old,at:midnight(i)})),
        ...Array.from({length:50},()=>({...old,at:midnight(31)}))
      ];
      await poll();
    });
    await nav('requests');
    assert.deepEqual(await page.locator('#requestSummary tr:first-child td').allTextContents(),['a/m','3','50%','1.00 s','1,250','23']);
    assert.match(await page.textContent('#summaryCount'),/输入 1,250 Token · 输出 23 Token/);
    assert.deepEqual(await page.locator('#requestDetails tr:nth-child(2) td:nth-last-child(-n+2)').allTextContents(),['50','0']);
    assert.deepEqual(await page.locator('#requestDetails tr:nth-child(3) td:nth-last-child(-n+2)').allTextContents(),['—','—']);
    assert.deepEqual(await page.locator('#requestSummary tr:nth-child(2) td:nth-last-child(-n+2)').allTextContents(),['—','—']);
    assert.equal(await page.locator('#requestSummary tr').count(),5);
    assert.equal(await page.locator('#requestDetails tr').count(),8);
    assert.match(await page.locator('#requestDetails tr').first().textContent(),/group\/写作a\/m已完成2 次尝试1.50 s/);
    assert.equal(await page.locator('#requestDetails img').count(),0);
    await click('#toggleSummary');
    assert.equal(await page.locator('#requestSummary tr').count(),6);
    await check();
    for(const [days,count,total] of [[7,9,'1,251'],[30,11,'1,253'],[0,62,'1,304']]) {
      await click('#requestRange [data-days="'+days+'"]');
      assert.equal(await page.textContent('#detailCount'),count+' 条');
      assert.equal(await page.textContent('#requestSummary tr:first-child td:nth-child(5)'),total);
      assert.ok((await page.textContent('#summaryCount')).includes(total+' Token'));
    }
    assert.equal(await page.locator('#requestDetails tr').count(),50);
    await click('#nextRequests');
    assert.equal(await page.locator('#requestDetails tr').count(),12);
    assert.equal(await page.textContent('#requestPageNumber'),'2 / 2');
    assert.equal(await page.textContent('#requestSummary tr:first-child td:nth-child(5)'),'1,304');
    await check();
    await click('#requestRange [data-days="1"]');
    assert.equal(await page.locator('#requestDetails tr').count(),8);
    assert.ok(await page.isHidden('#requestPager'));
    await click('#clearRequests');
    await check();
    await click('#cancelClearRequests');
    assert.equal(await page.locator('#requestDetails tr').count(),8);
    await page.evaluate(()=>{ window.rejectClear=true; });
    await click('#clearRequests');
    await click('#confirmClearRequests');
    await page.waitForSelector('#clearRequestsError');
    assert.equal(await page.locator('#requestDetails tr').count(),8);
    await page.evaluate(()=>{ window.rejectClear=false; });
    await click('#confirmClearRequests');
    await page.waitForSelector('#requestsEmpty');
    assert.equal(await page.locator('#requestDetails tr,#requestSummary tr').count(),0);
    assert.ok(await page.isHidden('#clearRequests'));
    await nav('connect');
    assert.ok(await page.isDisabled('#ccSwitch'));
    assert.ok(await page.isVisible('#ccAccess'));
    await click('#localMode');
    assert.equal(await page.isDisabled('#localMode'),true);
    await page.evaluate(async()=>{
      window.snapshot.localNoKey=true;
      await poll();
    });
    assert.equal(await page.getAttribute('#localMode','aria-checked'),'true');
    await click('#magpie');
    await page.evaluate(()=>poll());
    assert.ok(await page.isDisabled('#magpie'));
    await page.evaluate(()=>window.finishImport());
    await page.waitForSelector('#magpie:enabled');
    await page.evaluate(()=>{window.ccUnavailable=true;});
    await click('#ccSwitch');
    await page.waitForSelector('#ccRetry');
    assert.ok(await page.isDisabled('#ccImport'));
    await check();
    await page.evaluate(()=>{window.ccUnavailable=false;});
    await click('#ccRetry');
    await page.waitForSelector('#ccModel:enabled');
    assert.deepEqual(await page.locator('#ccApp option').allTextContents(),ccSwitchApps.map(item=>item.name));
    await page.selectOption('#ccApp','opencode');
    assert.match(await page.innerText('#ccMode'),/默认添加到 OpenCode/);
    assert.match(await page.innerText('#ccHint'),/tf-ccswitch-opencode/);
    await click('#ccPin');
    assert.match(await page.innerText('#ccMode'),/默认添加到 OpenCode/);
    assert.ok(await page.isHidden('#ccHint'));
    await click('#ccPin');
    await page.selectOption('#ccApp','agy');
    assert.match(await page.innerText('#ccMode'),/默认不切换/);
    await page.selectOption('#ccApp','dsh');
    assert.equal(await page.locator('#ccApp option:checked').innerText(),'DeepSeek Harness');
    await check();
    await page.selectOption('#ccApp','workbuddy');
    assert.match(await page.innerText('#ccHint'),/WorkBuddy/);
    await page.selectOption('#ccApp','codex');
    assert.match(await page.innerText('#ccMode'),/默认不切换/);
    await page.selectOption('#ccModel',{index:3});
    await check();
    await page.selectOption('#ccModel','group/写作');
    await click('#ccImport');
    assert.deepEqual(await page.evaluate(()=>window.ccRequest),['codex','group/写作',true]);
    await page.evaluate(()=>poll(true));
    assert.ok(await page.isDisabled('#ccImport'));
    await page.evaluate(()=>window.rejectCC(Error('未能打开 CC Switch，请确认已安装')));
    await page.waitForSelector('#ccError');
    assert.match(await page.innerText('#ccError'),/TF 已保存选择/);
    await check();
    await click('#ccAgain');
    await page.evaluate(()=>window.finishCC());
    await page.waitForSelector('#ccDialog',{state:'hidden'});
    await click('#ccSwitch');
    await page.selectOption('#ccApp','claude-desktop');
    assert.match(await page.innerText('#ccHint'),/本地路由/);
    await click('#ccImport');
    await page.evaluate(()=>window.finishCC());
    await page.waitForSelector('#ccDialog',{state:'hidden'});
    await click('#ccSwitch');
    await page.selectOption('#ccApp','codex');
    assert.equal(await page.inputValue('#ccModel'),'group/写作');
    assert.ok(await page.isVisible('#ccAgain'));
    await page.selectOption('#ccModel','auto-local');
    await click('#ccImport');
    await page.waitForSelector('#ccDialog',{state:'hidden'});
    assert.equal(await page.evaluate(()=>snapshot.ccSwitchRoutes.codex),'auto-local');
    assert.equal(await page.evaluate(()=>window.ccImports),3);
    await click('#ccSwitch');
    await click('#ccPin');
    await page.selectOption('#ccModel','group/写作');
    await click('#ccImport');
    assert.deepEqual(await page.evaluate(()=>window.ccRequest),['codex','group/写作',false]);
    assert.equal(await page.evaluate(()=>snapshot.ccSwitchRoutes.codex),'auto-local');
    await page.evaluate(()=>window.finishCC());
    await page.waitForSelector('#ccDialog',{state:'hidden'});
    await page.evaluate(async()=>{snapshot.ccSwitchRoutes.codex=null;await poll()});
    await click('#ccSwitch');
    await page.waitForSelector('#ccModel:enabled');
    assert.equal(await page.inputValue('#ccModel'),'');
    assert.ok(await page.isDisabled('#ccImport'));
    await check();
    await page.keyboard.press('Escape');
    await page.waitForSelector('#ccDialog',{state:'hidden'});
    await page.evaluate(()=>{window.ccTargets=[];});
    await click('#ccSwitch');
    await page.waitForSelector('#ccRetry');
    assert.ok(await page.isDisabled('#ccImport'));
    assert.match(await page.innerText('#ccError'),/CC Switch 中显示/);
    await page.evaluate(()=>{window.ccTargets=['workbuddy','kimi','dsh'];});
    await click('#ccRetry');
    await page.waitForSelector('#ccModel:enabled');
    assert.deepEqual(await page.locator('#ccApp option').allTextContents(),['WorkBuddy','Kimi Code','DeepSeek Harness']);
    assert.equal(await page.inputValue('#ccApp'),'workbuddy');
    await click('#ccImport');
    assert.deepEqual(await page.evaluate(()=>window.ccRequest),['workbuddy','auto',true]);
    await page.evaluate(()=>window.finishCC());
    await page.waitForSelector('#ccDialog',{state:'hidden'});
    await click('#copy');
    assert.equal(await page.getAttribute('#copy use','href'),'#check');
    await check();

    await nav('models');
    await page.selectOption('#checkScope','ok');
    assert.equal(await page.locator('#modelList .model').count(),1);
    assert.match(await page.locator('#modelList .model').textContent(),/chat-1.*实测可用.*返回有效文本/);
    await click('#modelList .model .modelLink');
    await page.waitForSelector('#modelDetails[open]');
    await page.evaluate(async()=>{
      const s=snapshot.sources[0];
      // An obsolete test record and a stale enabled ID must lose to the latest price.
      s.priceStatus={checkedAt:Date.now(),expiresAt:Date.now()+60000,disabled:[
        {id:'qwen/chat-1',outputs:['text'],reason:'官方定价已变为收费'}
      ]};
      snapshot.groups.demo.push('openrouter/qwen/chat-1');
      await poll();
    });
    assert.doesNotMatch(await page.textContent('#modelInfo'),/实测可用/);
    assert.match(await page.textContent('#modelInfo'),/已停用.*官方定价已变为收费/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#modelList .model').count(),0);
    assert.match(await page.textContent('#modelPrices summary'),/1 个型号已停用.*最近核价/);
    await click('#modelPrices summary');
    assert.match(await page.locator('#modelPrices .disabledPrice').innerText(),/qwen\/chat-1[\s\S]*官方定价已变为收费/);
    await check();
    await nav('cloud');
    await page.fill('#offerSearch','qwen/chat-1');
    assert.doesNotMatch(await page.locator('[data-platform=openrouter] .offerSummary').innerText(),/qwen\/chat-1(?!\d)/);
    await click('[data-platform=openrouter] .priceNotice summary');
    assert.match(await page.locator('[data-platform=openrouter] .disabledPrice').innerText(),/官方定价已变为收费/);
    await check();
    await page.fill('#offerSearch','');
    await nav('groups');
    assert.match(await page.textContent('[data-group=demo] .routeInfo'),/1 个型号因核价停用/);
    await click('[data-group=demo] .routeToggle');
    assert.doesNotMatch(await page.textContent('[data-group=demo] .routeMembers'),/qwen\/chat-1/);
    await nav('models');
    await page.evaluate(async()=>{
      snapshot.sources[0].priceStatus={checkedAt:Date.now(),expiresAt:Date.now()+150,disabled:[]};
      await poll();
    });
    await page.waitForFunction(()=>document.getElementById('modelPrices').textContent.includes('核价结果已过期'));
    assert.equal(await page.locator('#modelList .model').count(),0);
    assert.match(await page.textContent('#modelPrices summary'),/核价结果已过期/);
    await page.evaluate(async()=>{
      delete snapshot.sources[0].priceStatus;
      snapshot.groups.demo.pop();
      await poll();
    });
    assert.equal(await page.locator('#modelPrices .priceNotice').count(),0);
    assert.equal(await page.locator('#modelList .model').count(),1);
    await page.selectOption('#checkScope','failed');
    assert.equal(await page.locator('#modelList .model').count(),1);
    assert.match(await page.locator('#modelList .model').textContent(),/vision-0.*实测失败.*429/);
    await page.selectOption('#checkScope','skipped');
    assert.match(await page.locator('#modelList .model').textContent(),/chat-3.*已跳过.*免费资格未确认/);
    await page.selectOption('#checkScope','none');
    assert.equal(await page.locator('#modelList .checkResult').count(),0);
    await page.selectOption('#checkScope','');
    await page.evaluate(async()=>{
      snapshot.sources.push({provider:'dashscope',allowance:true,kind:'allowance',enabledModels:['my-grant'],
        directOnly:['my-grant'],modelTypes:[{id:'my-grant',inputs:['text'],outputs:['text']}]});
      await poll();
    });
    assert.equal(await page.locator('#provider option[value=dashscope]').count(),0);
    await page.selectOption('#priceScope','credit');
    assert.equal(await page.locator('#modelList .model').count(),1);
    assert.match(await page.locator('#modelList .model').textContent(),/dashscope\/my-grant.*仅指定调用/);
    await page.selectOption('#priceScope','free');
    await click('#filters [value=text]');
    await page.fill('#query','chat');
    await check();
    await page.evaluate(()=>{
      document.getElementById('main').scrollTop=400;
      for(const name of ['groups','cloud','connect','models']) document.querySelector('[data-page='+name+']').click();
    });
    assert.equal(await page.inputValue('#query'),'chat');
    assert.equal(await page.locator('main').evaluate(el=>el.scrollTop),400);
    assert.equal(await page.getAttribute('#filters [value=text]','aria-pressed'),'true');
    if(reducedMotion==='reduce') assert.equal(await page.evaluate(()=>document.getAnimations().length),0);
    else {
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.waitForFunction(()=>document.getAnimations().length===0);
      await page.emulateMedia({reducedMotion});
    }
    await page.setViewportSize({width:width<720?900:375,height:680});
    await page.evaluate(()=>{
      document.documentElement.style.setProperty('--mygo-titlebar-inset-left','0px');
      document.documentElement.style.setProperty('--mygo-titlebar-height','0px');
    });
    assert.ok((await brand.boundingBox()).x<24);
    await page.waitForFunction(()=>[...document.querySelectorAll('.selection')].every(bar=>{
      if(!bar.offsetWidth) return true;
      const selected=bar.parentElement.querySelector('[aria-current],[aria-pressed=true],input:checked').closest('label,button');
      return bar.offsetLeft===selected.offsetLeft && bar.offsetTop===selected.offsetTop && bar.offsetWidth===selected.offsetWidth;
    }));
    await check();
    console.log('OK',width,colorScheme,reducedMotion);
  } finally { await page.close(); }
}

async function checkRouteAction(page,selector,previous,icon,tip,label) {
  const action=page.locator(selector);
  assert.equal(await action.locator('svg use').getAttribute('href'),'#'+icon);
  assert.equal(await action.textContent(),'');
  assert.equal(await action.getAttribute('aria-label'),label);
  assert.equal(await action.getAttribute('aria-haspopup'),'dialog');
  if(!await page.evaluate(()=>matchMedia('(hover:hover)').matches)) return;
  const waitForTip=opacity=>page.waitForFunction(({selector,tip,opacity})=>{
    const style=getComputedStyle(document.querySelector(selector),'::after');
    return style.content.includes(tip) && style.opacity===opacity;
  },{selector,tip,opacity});
  await page.focus(previous);
  await action.hover();
  await waitForTip('1');
  // A keyboard-focused sibling must not leave a second tooltip over this one.
  assert.deepEqual(await action.evaluate(btn=>Array.from(btn.parentNode.querySelectorAll('[data-tip]'))
    .filter(el=>getComputedStyle(el,'::after').opacity==='1').map(el=>el.dataset.tip)),[tip]);
  await page.mouse.move(1,1);
  await waitForTip('0');
  await page.keyboard.press('Tab');
  await waitForTip('1');
}

async function checkFreeKeys(page,click,check) {
  await page.evaluate(async()=>{
    const call=window.mygo.call;
    const settings=await call('Gateway.ProviderSettings');
    settings.providers.agnes={external:true,source:'env',externalField:'AGNES_API_KEY',enabled:true};
    window.keyChanges=[];
    let version=0;
    const revision=()=>(++version).toString(16).padStart(32,'0');
    const add=id=>{
      const agnes=id.startsWith('agnes');
      const s={provider:id,kind:agnes?'agnes':'curated',allowance:!agnes,enabledModels:[],freeKeyRevision:revision(),freeKeyConfirmed:false,
        priceStatus:{checkedAt:Date.now(),disabled:[
          {id:agnes?'agnes-3.0-flash':'sample',outputs:['text'],reason:'官网已确认限免，请确认当前密钥。'}
        ]}};
      snapshot.sources.push(s);
      return s;
    };
    add('agnes');
    for (const id of ['elevenlabs','scaledown','unisound']) {
      settings.providers[id]={external:true,source:'env',externalField:id.toUpperCase()+'_API_KEY',enabled:true};
      add(id);
    }
    snapshot.sources.push({provider:'rime',kind:'curated',catalogOnly:true,catalogModels:['coda'],
      priceStatus:{checkedAt:Date.now(),reason:'请核实账号套餐',disabled:[
        {id:'coda',outputs:['audio'],reason:'无法确认剩余赠额'}
      ]}});
    window.mygo.call=async(op,id,...args)=>{
      if (op==='Gateway.ProviderSettings') return settings;
      if (op==='Gateway.SaveCloudflare') {
        if ((!settings.providers.cloudflare && !id) || !/^[a-f0-9]{32}$/.test(args[0])) throw Error();
        settings.providers.cloudflare={managed:true,accountId:args[0]};
        snapshot.sources=snapshot.sources.filter(s=>s.provider!=='cloudflare');
        add('cloudflare');
        return;
      }
      if (op==='Gateway.SaveProvider') {
        if (!['agnes-cn','rime'].includes(id) || !args[0]) throw Error();
        settings.providers[id]={managed:true};
        snapshot.sources=snapshot.sources.filter(s=>s.provider!==id);
        add(id);
        return;
      }
      if (op==='Gateway.SetFreeKey') {
        const s=snapshot.sources.find(s=>s.provider===id);
        if (args[0]!==s.freeKeyRevision) throw Error();
        keyChanges.push([id,args[1]]);
        s.freeKeyConfirmed=args[1];
        s.freeKeyRevision=revision();
        if (s.allowance && args[1]) {
          s.freeQuota=id==='elevenlabs'?{summary:'剩余 833 个字符',checkedAt:Date.now()}:{summary:'未能查询实时余额，请在平台核实。'};
          s.priceStatus.disabled=[];
          s.enabledModels=['sample'];
        } else delete s.freeQuota;
        return;
      }
      return call(op,id,...args);
    };
    window.restoreFreeKeyTest=async()=>{
      window.mygo.call=call;
      snapshot.sources=snapshot.sources.filter(s=>s.provider==='openrouter');
      await poll(true);
    };
    await poll(true);
  });
  await page.fill('#offerSearch','Agnes');
  const open=id=>click('#providerList [data-id='+id+'] .button');
  const save=async()=>{
    await click('#save');
    await page.waitForSelector('#editor',{state:'hidden'});
  };
  assert.match(await page.innerText('[data-price=agnes] summary'),/请确认当前密钥/);
  await open('agnes');
  assert.equal(await page.isVisible('#fields'),false);
  assert.equal(await page.isChecked('#confirmUse'),false);
  assert.equal(await page.isDisabled('#save'),true);
  await click('#confirmUse');
  assert.equal(await page.textContent('#save'),'确认并核价');
  await check();
  await save();
  assert.match(await page.innerText('#providerList [data-id=agnes]'),/已确认免费密钥/);
  await open('agnes');
  assert.equal(await page.isChecked('#confirmUse'),true);
  await click('#confirmUse');
  assert.equal(await page.textContent('#save'),'撤销确认');
  await save();
  // A changed revision between opening and saving must not be accepted.
  await open('agnes');
  await click('#confirmUse');
  await page.evaluate(async()=>{
    snapshot.sources.find(s=>s.provider==='agnes').freeKeyRevision='c'.repeat(32);
    await poll();
  });
  assert.equal(await page.isChecked('#confirmUse'),false);
  assert.equal(await page.isDisabled('#save'),true);
  assert.match(await page.textContent('#keyTerms'),/确认状态已变化/);
  await page.keyboard.press('Escape');
  await open('agnes-cn');
  assert.equal(await page.isDisabled('#confirmUse'),true);
  await page.fill('#secret','example-first');
  await click('#confirmUse');
  await save();
  await open('agnes-cn');
  assert.equal(await page.isChecked('#confirmUse'),true);
  await page.fill('#secret','example-next');
  assert.equal(await page.isChecked('#confirmUse'),false);
  await click('#confirmUse');
  await page.fill('#secret','example-replaced');
  assert.equal(await page.isChecked('#confirmUse'),false);
  await save();
  assert.deepEqual(await page.evaluate(()=>window.keyChanges),[['agnes',true],['agnes',false],['agnes-cn',true]]);
  await page.fill('#offerSearch','Rime');
  assert.match(await page.innerText('[data-price=rime] summary'),/未通过核价.*请核实账号套餐/);
  await click('[data-price=rime] summary');
  assert.match(await page.innerText('[data-price=rime] .disabledPrice'),/无法确认剩余赠额/);
  assert.equal(await page.isEnabled('#providerList [data-id=rime] .button'),true);
  assert.equal(await page.locator('.offer:has([data-id=rime]) .offerModels').count(),0);
  await check();
  // Both a new key and an account-only Cloudflare change need fresh consent.
  await open('rime');
  assert.match(await page.textContent('#confirmText'),/Free/);
  await page.fill('#secret','sample-rime');
  assert.equal(await page.isChecked('#confirmUse'),false);
  await click('#confirmUse');
  await save();
  assert.match(await page.innerText('[data-id=rime] .freeQuota'),/未能查询/);
  await page.fill('#offerSearch','Cloudflare');
  await open('cloudflare');
  await page.fill('#secret','sample-cloud');
  assert.equal(await page.isDisabled('#confirmUse'),true);
  await page.fill('#accountId','a'.repeat(32));
  assert.match(await page.textContent('#confirmText'),/Workers Free/);
  assert.match(await page.textContent('#keyTerms'),/账户 ID/);
  await click('#confirmUse');
  await save();
  await open('cloudflare');
  assert.equal(await page.isChecked('#confirmUse'),true);
  await page.fill('#accountId','b'.repeat(32));
  assert.equal(await page.isChecked('#confirmUse'),false);
  await save();
  await open('cloudflare');
  assert.equal(await page.inputValue('#accountId'),'b'.repeat(32));
  assert.equal(await page.isChecked('#confirmUse'),false);
  await click('#confirmUse');
  await save();
  await open('cloudflare');
  await click('#confirmUse');
  await save();
  await page.fill('#offerSearch','');
  for (const id of ['elevenlabs','scaledown','unisound']) {
    await open(id);
    assert.equal(await page.isVisible('#fields'),false);
    assert.equal(await page.isChecked('#confirmUse'),false);
    assert.match(await page.textContent('#confirmText'),/额度|赠额/);
    await click('#confirmUse');
    await save();
    if (id==='elevenlabs') {
      const quota='[data-id=elevenlabs] .freeQuota';
      assert.match(await page.innerText(quota),/剩余 833 个字符.*查询/);
      await page.evaluate(async()=>{
        const s=snapshot.sources.find(s=>s.provider==='elevenlabs');
        s.freeQuota={summary:'免费额度已耗尽，暂停使用',blocked:true};
        await poll();
      });
      assert.match(await page.innerText(quota),/额度已耗尽/);
      assert.equal(await page.locator('[data-id=elevenlabs] .sourceActions .modelLink').count(),0);
    }
    await open(id);
    assert.equal(await page.isVisible('#editorQuota'),true);
    await click('#confirmUse');
    await save();
  }
  assert.deepEqual(await page.evaluate(()=>window.keyChanges.slice(3)),[
    ['rime',true],['cloudflare',true],['cloudflare',true],['cloudflare',false],
    ['elevenlabs',true],['elevenlabs',false],['scaledown',true],['scaledown',false],
    ['unisound',true],['unisound',false]
  ]);
  await check();
  await page.evaluate(()=>window.restoreFreeKeyTest());
  await page.fill('#offerSearch','');
}

async function checkRouteGroups(page,click,check) {
  const models=Array.from({length:1500},(_,i)=>({id:'qwen/'+(i%2?'chat':'vision')+'-'+i,
    inputs:['text','image'],outputs:[i%2?'text':'image'],capabilities:{code:i===1 || i===3}}));
  const rules=structuredClone(pricing);
  rules.channels.openrouter='standard';
  const gateway=await createGateway({pricing:rules,providers:[{id:'openrouter',baseURL:'https://example.invalid/v1',free:true,models}]},
    {fetch:async()=>Response.json({data:models.map(m=>({...m,free:true}))})});
  const groups=gateway.builtinGroups();
  gateway.close();
  await page.evaluate(async builtins=>{
    snapshot.builtinGroups=builtins;
    await poll();
  },groups);
  const row=id=>'[data-builtin="'+id+'"] ';
  const code=row('group/code'),chat=row('group/chat'),local=row('auto-local');
  assert.equal(await page.locator('#builtinList [data-builtin]').count(),7);
  assert.ok(await page.isHidden('#magpieGroupError'));
  assert.equal(await page.textContent('#myGroups small'),'本组 → 其他分组 → 未分组模型');
  const actions=page.locator('#builtinList .duplicateRoute.icon');
  assert.equal(await actions.count(),groups.length);
  assert.ok((await actions.allTextContents()).every(text=>!text.trim()));
  await checkRouteAction(page,code+'.duplicateRoute',code+'.routeToggle','folderPlus',
    '复制到我的分组','复制到我的分组 · '+groups.find(g=>g.id==='group/code').name);
  assert.ok(await page.isDisabled(local+'.copyRoute'));
  assert.equal(await page.locator('#groupsPage .model').count(),0);
  await check();
  await click(chat+'.routeToggle');
  assert.equal(await page.locator(chat+'.model').count(),5);
  await click(chat+'.more');
  assert.equal(await page.locator(chat+'.model').count(),65);
  await click(chat+'.routeToggle');
  await click(code+'.copyRoute');
  assert.equal(await page.evaluate(()=>window.copiedRoute),'group/code');
  await click(code+'.duplicateRoute');
  assert.equal(await page.inputValue('#groupId'),'code-copy');
  assert.equal(await page.textContent('#groupCount'),'2');
  await check();
  await page.fill('#groupId','code');
  await click('#groupSave');
  assert.ok((await page.textContent('#groupError')).includes('内置'));
  await page.fill('#groupId','code-copy');
  await click('#groupChoices label:first-child');
  await click('#groupSave');
  await page.waitForSelector('#groupEditor',{state:'hidden'});
  assert.deepEqual(await page.evaluate(()=>snapshot.groups),{
    demo:['openrouter/qwen/vision-0'],'code-copy':['openrouter/qwen/chat-3'],
  });
  assert.deepEqual(await page.evaluate(()=>snapshot.builtinGroups),groups);
  const head='[data-group="code-copy"] .routeHead ';
  const copy=head+'.copyRoute',edit=head+'.editRoute.icon',remove=head+'.deleteRoute.icon';
  assert.equal(await page.getAttribute(head+'.routeToggle','aria-expanded'),'false');
  assert.equal(await page.locator('#groupList .model').count(),0);
  await checkRouteAction(page,edit,head+'.routeToggle','pencil','编辑分组','编辑分组 code-copy');
  await checkRouteAction(page,remove,edit,'trash','删除分组','删除分组 code-copy');
  await click(copy);
  assert.equal(await page.evaluate(()=>window.copiedRoute),'group/code-copy');
  await click(code+'.duplicateRoute');
  assert.equal(await page.inputValue('#groupId'),'code-copy-2');
  await click('#groupCancel');
  await page.waitForSelector('#groupEditor',{state:'hidden'});
  await click(local+'.duplicateRoute');
  assert.match(await page.textContent('#groupCopyHint'),/云端/);
  assert.ok(await page.isDisabled('#groupSave'));
  await click('#groupCancel');
  await page.waitForSelector('#groupEditor',{state:'hidden'});
  const before=await page.evaluate(()=>snapshot.groups);
  const id='X'.repeat(48),custom='[data-group="'+id+'"] ',toggle=custom+'.routeToggle';
  const members=['openrouter/qwen/vision-2','openrouter/qwen/vision-0','openrouter/qwen/chat-1'];
  await page.evaluate(async({id,members})=>{snapshot.groups[id]=members;await poll()},{id,members});
  assert.equal(await page.innerText(toggle),'3 个模型');
  assert.equal(await page.getAttribute(toggle,'aria-controls'),await page.locator(custom+'.routeMembers').evaluate(el=>el.id));
  assert.equal(await page.locator('#groupList .model').count(),0);
  await page.locator('main').evaluate(main=>main.scrollTop=main.scrollHeight);
  await click(toggle);
  assert.equal(await page.getAttribute(toggle,'aria-expanded'),'true');
  assert.deepEqual(await page.locator(custom+'.model code').allTextContents(),members);
  await page.waitForFunction(selector=>document.querySelector(selector).getBoundingClientRect().bottom<=innerHeight,custom+'.model');
  await check();
  await page.evaluate(async()=>{
    snapshot.groupsReadOnly=true;
    snapshot.builtinGroups.find(g=>g.id==='group/code').members=[];
    await poll();
  });
  assert.equal(await page.locator('#builtinList .duplicateRoute:visible,#groupList :is(.editRoute,.deleteRoute):visible').count(),0);
  assert.ok(await page.isDisabled(code+'.copyRoute'));
  assert.deepEqual(await page.evaluate(()=>snapshot.groups['code-copy']),['openrouter/qwen/chat-3']);
  assert.equal(await page.getAttribute(toggle,'aria-expanded'),'true');
  assert.equal(await page.locator(custom+'.model:visible').count(),members.length);
  await click(toggle);
  assert.equal(await page.getAttribute(toggle,'aria-expanded'),'false');
  assert.equal(await page.locator('#groupList .model').count(),0);
  await check();
  await page.evaluate(async groups=>{snapshot.groups=groups;snapshot.groupsReadOnly=false;await poll()},before);
  await click(remove);
  assert.ok(await page.isHidden('#groupFields'));
  assert.match(await page.innerText('#groupDeleteHint'),/group\/code-copy/);
  assert.equal(await page.innerText('#groupSave'),'确认删除');
  assert.equal(await page.innerText('#groupCancel'),'取消');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'groupCancel');
  await check();
  await click('#groupCancel');
  await page.waitForSelector('#groupEditor',{state:'hidden'});
  assert.deepEqual(await page.evaluate(()=>snapshot.groups),before);
  await click(remove);
  await click('#groupSave');
  await page.waitForSelector('#groupEditor',{state:'hidden'});
  assert.deepEqual(await page.evaluate(()=>snapshot.groups),{demo:before.demo});
  assert.equal(await page.locator('[data-group="code-copy"]').count(),0);
  assert.equal(await page.locator('[data-group="demo"] .editRoute:focus').count(),1);

  // The local save is complete. A later Magpie result changes only the sync notice.
  const sync=async status=>page.evaluate(async value=>{snapshot.magpieGroupSync=value;await poll()},status);
  assert.ok(await page.isHidden('#magpieGroupError'));
  await sync('failed');
  assert.match(await page.innerText('#magpieGroupError'),/本机保存.*Magpie/);
  assert.ok(await page.isEnabled('#newGroup'));
  await check();
  await page.evaluate(()=>{window.rejectRetry=true});
  await click('#retryMagpieGroups');
  assert.match(await page.innerText('#toast'),/免 Key/);
  assert.ok(await page.isEnabled('#retryMagpieGroups'));
  await page.evaluate(()=>{window.rejectRetry=false});
  await click('#retryMagpieGroups');
  assert.equal(await page.evaluate(()=>snapshot.magpieGroupSync),'syncing');
  assert.ok(await page.isHidden('#magpieGroupError'));
  await sync('failed');
  await click('#retryMagpieGroups');
  await sync('');
  assert.ok(await page.isHidden('#magpieGroupError'));
  assert.deepEqual(await page.evaluate(()=>snapshot.groups),{demo:before.demo});
}

// Emulate the plugin's declared order. The local method comes after two OAuth methods.
async function pluginLogin(browser,failLocal) {
  const page=await browser.newPage({viewport:{width:failLocal?375:1100,height:720},offline:true,reducedMotion:'reduce'});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(4000);
  try {
    await page.addInitScript(mockGateway);
    await page.goto(url);
    await page.waitForFunction(()=>document.getElementById('state').textContent.includes('运行中'));
    await page.evaluate(fail=>{
      const call=window.mygo.call;
      const pkg={name:'magpie-aws-quick',kind:'provider',displayName:'Amazon Quick',version:'0.1.21'};
      const provider={provider:'aws-quick',name:'AWS Quick',export:'AwsQuickAuthPlugin',methods:[
        {index:0,type:'oauth',label:'账号登录（浏览器 OAuth）'},
        {index:1,type:'oauth',label:'复制登录地址（不自动打开浏览器）'},
        {index:2,type:'api',keyless:true,label:'本地凭据（Amazon Quick 桌面端登录态）'}
      ]};
      let account;
      window.authCalls=[];
      window.mygo.call=async(op,data)=>{
        if(op!=='Gateway.PluginAction') return call(op,data);
        const args=JSON.parse(data);
        if(args.op==='list') return JSON.stringify({packages:[pkg],providers:account?[account]:[]});
        if(args.op==='inspect') return JSON.stringify([provider]);
        window.authCalls.push(args);
        if(args.op==='save') {
          account={...account,...args};
          if(args.enabled) window.snapshot.sources.push({provider:args.id,plugin:true,enabledModels:[]});
        } else if(args.op==='authorize' || args.op==='finish') {
          if(args.op==='authorize' && fail) throw Error('本机登录未完成');
          account.authorized=true;
        } else if(args.op==='begin') return JSON.stringify(args.method===1?
          {method:'code',manualURL:'https://mock.invalid/manual'}:{method:'auto'});
        else if(args.op==='cancel') return '{}';
        else throw Error('Unexpected login action '+args.op);
        return '{}';
      };
    },failLocal);
    await page.click('nav [data-page=plugins]');
    await page.getByRole('button',{name:'查看供应商',exact:true}).click();
    const submit=page.locator('#pluginActions [type=submit]');
    await submit.click();
    await page.getByRole('button',{name:'接入 AWS Quick'}).click();
    const select=page.locator('#pluginBody select');
    assert.equal(await select.inputValue(),'2');
    assert.equal(await page.locator('#pluginBody input').count(),0);
    assert.doesNotMatch(await page.textContent('#pluginBody'),/API Key|匿名使用/);
    assert.deepEqual(await page.evaluate(()=>window.authCalls),[]);
    await submit.click();
    if(failLocal) {
      await page.getByRole('button',{name:'切换到浏览器 OAuth'}).click();
      assert.equal(await select.inputValue(),'0');
      assert.equal(await page.evaluate(()=>window.authCalls.some(c=>c.op==='begin')),false);
      await submit.click();
    }
    await page.getByText('已授权，暂无可用免费模型',{exact:true}).waitFor();
    const calls=await page.evaluate(()=>window.authCalls);
    assert.deepEqual(calls.map(c=>c.op),failLocal?['save','authorize','save','begin','finish','save']:['save','authorize','save']);
    assert.equal(calls[1].method,2);
    if(failLocal) assert.equal(calls[3].method,0);
    assert.ok(!calls[0].enabled && calls.at(-1).enabled && calls.every(c=>!('key' in c)));
    await page.getByRole('button',{name:'管理 AWS Quick'}).click();
    assert.equal(await select.inputValue(),'saved');
    if(failLocal) {
      await select.selectOption('1');
      await submit.click();
      const link=page.locator('#pluginBody input[readonly]');
      await link.waitFor();
      assert.equal(await link.inputValue(),'https://mock.invalid/manual');
      await page.keyboard.press('Escape');
      await page.waitForFunction(()=>window.authCalls.at(-1).op==='cancel');
      assert.equal(await page.evaluate(()=>[...document.querySelectorAll('#pluginBody input')].every(i=>!i.value)),true);
    }
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

// WorkBuddy exposes two accounts in one npm package. The preset can offer a
// browser login without executing the package until the user confirms.
async function workBuddyLogin(browser) {
  const page=await browser.newPage({viewport:{width:1100,height:720},offline:true,reducedMotion:'reduce'});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(4000);
  try {
    await page.addInitScript(mockGateway);
    await page.goto(url);
    await page.waitForFunction(()=>document.getElementById('state').textContent.includes('运行中'));
    const pkg='@magpie-community/opencode-workbuddy-auth';
    await page.evaluate(name=>{
      const call=window.mygo.call;
      const installed={name,kind:'provider',displayName:'WorkBuddy',version:'0.2.70'};
      const providers=['WorkBuddy','WorkBuddy AI'].map((label,i)=>({
        name:label,provider:i?'workbuddy-ai':'workbuddy',export:i?'WorkBuddyAIAuthPlugin':'WorkBuddyAuthPlugin',
        methods:[
          {type:'oauth',label:label+' account (browser)',index:0},
          {type:'oauth',label:label+" desktop's sign-in",index:1},
          {type:'api',label:label+' API key',index:2},
        ],
      }));
      const accounts=new Map();
      window.workBuddyCalls=[];
      window.mygo.call=async(op,data)=>{
        if(op!=='Gateway.PluginAction') return call(op,data);
        const args=JSON.parse(data);
        if(args.op==='list') return JSON.stringify({packages:[installed],providers:[...accounts.values()]});
        window.workBuddyCalls.push(args);
        if(args.op==='inspect') return JSON.stringify(providers);
        if(args.op==='save') {
          accounts.set(args.id,{...accounts.get(args.id),...args});
          if(args.enabled) window.snapshot.sources.push({provider:args.id,plugin:true,enabledModels:[]});
        } else if(args.op==='begin') return JSON.stringify({method:'auto'});
        else if(args.op==='finish') accounts.get(args.id).authorized=true;
        else throw Error('Unexpected WorkBuddy action '+args.op);
        return '{}';
      };
    },pkg);
    await page.click('nav [data-page=plugins]');
    const submit=page.locator('#pluginActions [type=submit]');
    const mode=page.locator('#pluginBody select');
    const calls=()=>page.evaluate(()=>window.workBuddyCalls);
    for(const [id,label] of [['workbuddy','WorkBuddy'],['workbuddy-ai','WorkBuddy AI']]) {
      const cached=id==='workbuddy-ai';
      if(cached) {
        await page.getByRole('button',{name:'查看供应商',exact:true}).click();
        await submit.click();
        await page.locator('#pluginDialog').waitFor({state:'hidden'});
      }
      await page.getByRole('button',{name:'接入 '+label,exact:true}).click();
      assert.equal(await mode.locator('option:checked').textContent(),'浏览器 OAuth');
      assert.deepEqual(await mode.locator('option').allTextContents(),['浏览器 OAuth','API Key']);
      assert.equal(await submit.textContent(),'授权并启用');
      assert.equal(await page.locator('#pluginBody input').count(),0);
      await mode.selectOption({label:'API Key'});
      await page.locator('#pluginBody input[type=password]').fill('unused-fixture-key');
      await mode.selectOption({label:'浏览器 OAuth'});
      assert.equal(await page.locator('#pluginBody input').count(),0);
      assert.deepEqual((await calls()).map(c=>c.op),cached?['inspect']:[]);
      await submit.click();
      await page.locator('#pluginDialog').waitFor({state:'hidden'});
      const actions=await calls();
      assert.deepEqual(actions.map(c=>c.op),['inspect','save','begin','finish','save']);
      assert.equal(actions[0].package,pkg);
      assert.equal(actions[1].package,pkg);
      assert.equal(actions[1].provider,id);
      assert.equal(actions[1].enabled,false);
      assert.equal(actions[2].method,0);
      assert.equal(actions[4].enabled,true);
      assert.ok(actions.slice(1).every(c=>c.id===id && !('key' in c)));
      await page.getByRole('button',{name:'管理 '+label,exact:true}).click();
      assert.equal(await mode.inputValue(),'saved');
      await page.keyboard.press('Escape');
      assert.deepEqual(await calls(),actions);
      await page.evaluate(()=>{window.workBuddyCalls=[];});
    }
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}

// Measure frame intervals, including twelve request updates while scrolling.
// Check DOM stability separately so a loaded CI runner cannot cause flaky tests.
async function benchmark(browser) {
  const page=await browser.newPage({viewport:{width:1120,height:780},offline:true});
  await page.addInitScript(mockGateway);
  await page.goto(url);
  await page.click('nav [data-page=models]');
  const result=await page.evaluate(async()=>{
    const root=document.getElementById('rows'),main=document.getElementById('main');
    for(let i=1;i<10;i++) root.querySelector('.more').click();
    const first=root.querySelector('.model'),button=first.querySelector('button');
    button.focus();
    await Promise.allSettled(document.getAnimations().map(animation=>animation.finished));
    const frames=[],times=[];
    let removed=0;
    const observer=new MutationObserver(records=>{
      for(const record of records) removed+=record.removedNodes.length;
    });
    observer.observe(root,{childList:true,subtree:true});
    for(let i=0;i<=120;i++) {
      frames.push(await new Promise(requestAnimationFrame));
      main.scrollTop=500+i*12;
      if(i%10===5) {
        const start=performance.now();
        window.snapshot.requestRevision=i;
        await poll();
        void root.offsetHeight;
        times.push(performance.now()-start);
      }
    }
    observer.disconnect();
    const gaps=frames.slice(1).map((t,i)=>t-frames[i]).sort((a,b)=>a-b);
    return {rows:root.querySelectorAll('.model').length,removed,focused:document.activeElement===button,
      fps:120000/(frames.at(-1)-frames[0]),p95ms:gaps[113],over25ms:gaps.filter(t=>t>25).length,
      meanUpdateMs:times.reduce((a,b)=>a+b)/times.length};
  });
  console.table(result);
  assert.equal(result.rows,600);
  assert.equal(result.removed,0);
  assert.equal(result.focused,true);
  await page.close();
}

const browser=await chromium.launch();
try {
  await modelLimits(browser);
  await pluginLogin(browser,false);
  await pluginLogin(browser,true);
  await workBuddyLogin(browser);
  await scenario(browser,320,'dark','no-preference');
  await scenario(browser,760,'light','reduce');
  await scenario(browser,1440,'light','no-preference');
  await benchmark(browser);
} finally { await browser.close(); }
