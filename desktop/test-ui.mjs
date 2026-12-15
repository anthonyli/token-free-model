// Standalone browser check. Run "node desktop/test-ui.mjs" with Playwright
// and its Chromium browser installed. No gateway, accounts or network needed.
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { bundledPlugins } from '../src/plugin-catalog.js';
import { ccSwitchApps } from '../src/cc-switch.js';
import { Gateway } from '../src/gateway.js';
const { chromium }=createRequire(import.meta.url)('playwright');
const url=new URL('./ui/index.html',import.meta.url).href;
const catalog=bundledPlugins();

function mockGateway({plugins=[],apps=[]}={}) {
  window.discoveryRequests=0;
  window.updateStatus={available:true,autoDownload:true,percent:-1,source:'本机',version:'1.0'};
  const models=Array.from({length:1500},(_,i)=>'qwen/'+(i%2?'chat':'vision')+'-'+i);
  const source={provider:'openrouter',enabledModels:models,modelTypes:models.map((id,i)=>({
    id,inputs:['image','text'],outputs:[i%2?'text':'image']
  }))};
  window.snapshot={status:'ready',baseURL:'http://127.0.0.1:3426/v1',canToggleLocalNoKey:true,
    sources:[source],groups:{demo:['openrouter/'+models[0]]},refreshedAt:1,ccSwitchApps:apps};
  window.mygo={call:async(op,data,...args)=>{
    switch(op) {
      case 'Gateway.Theme':return 'system';
      case 'Gateway.SetTheme':window.lastTheme=data;return;
      case 'Gateway.UpdateStatus':return structuredClone(window.updateStatus);
      case 'Gateway.InstallUpdate':throw Error('更新包校验失败');
      case 'Gateway.ProviderSettings':return {providers:{openrouter:{managed:true}}};
      case 'Gateway.Snapshot':return structuredClone(window.snapshot);
      case 'Gateway.ReadDocument':return '## 隐私政策\n正文\n'.repeat(100);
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
        if(JSON.parse(data).op==='list') return '{"providers":[],"packages":[]}';
        if(JSON.parse(data).op==='discover') {
          window.discoveryRequests++;
          return JSON.stringify({warnings:[],packages:plugins});
        }
      }
    }
    throw Error('Unexpected call '+op);
  }};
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
      'main,aside,.windowBar,.brand,#update,.windowTools,.barPanel,.gateway,nav,nav button,header,.actions,.source,.model,.groupTitle,.panel,dialog[open],#toast,#event,'+
      '.pluginCard,.pluginPick,.pluginName,.pluginTags,.packageLine,#pluginTools,.routeHead,.routeName,.routeMembers,#magpieGroupError'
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
    await page.addInitScript(mockGateway,{plugins:catalog,apps:ccSwitchApps});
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
    await page.waitForSelector('.pluginPick');
    assert.equal(await page.evaluate(()=>window.discoveryRequests),0);
    assert.equal(await page.locator('.pluginPick:not(:has(.pluginLogo img)),.pluginPick:not(:has(.pluginTag))').count(),0);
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
    await nav('connect');
    assert.ok(await page.isDisabled('#ccSwitch'));
    assert.ok(await page.isVisible('#ccAccess'));
    await click('#localMode');
    assert.equal(await page.isDisabled('#localMode'),true);
    await page.evaluate(async()=>{
      window.snapshot.localNoKey=true;
      window.snapshot.lastEvent={type:'completed',at:1,model:'test/'.repeat(100)};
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
    await page.selectOption('#ccApp','dsh');
    assert.equal(await page.locator('#ccApp option:checked').innerText(),'DeepSeek Harness');
    await check();
    await page.selectOption('#ccApp','workbuddy');
    assert.match(await page.innerText('#ccHint'),/WorkBuddy/);
    await page.selectOption('#ccApp','codex');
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

async function checkRouteGroups(page,click,check) {
  const gateway=new Gateway({providers:[{id:'openrouter',baseURL:'https://example.invalid/v1',free:true,
    models:Array.from({length:1500},(_,i)=>({id:'qwen/'+(i%2?'chat':'vision')+'-'+i,
      inputs:['text','image'],outputs:[i%2?'text':'image'],capabilities:{code:i===1 || i===3}}))}]});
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
        window.snapshot.lastEvent={at:i,type:'completed'};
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
  await pluginLogin(browser,false);
  await pluginLogin(browser,true);
  await workBuddyLogin(browser);
  await scenario(browser,320,'dark','no-preference');
  await scenario(browser,760,'light','reduce');
  await scenario(browser,1440,'light','no-preference');
  await benchmark(browser);
} finally { await browser.close(); }
