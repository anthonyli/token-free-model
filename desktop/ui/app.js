'use strict';
const $ = id => document.getElementById(id);
const call = (op,...args) => window.mygo.call('Gateway.' + op,...args);
function element(tag,text='',cls='') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  return el;
}
function icon(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns,'svg');
  const use = document.createElementNS(ns,'use');
  use.setAttribute('href','#' + id);
  svg.setAttribute('aria-hidden','true');
  svg.append(use);
  return svg;
}
function button(label,cls,action,arrow) {
  const btn = element('button',label,cls);
  if (arrow) btn.append(icon(arrow));
  btn.onclick = action;
  return btn;
}
const channels = {
  openrouter: {name:'OpenRouter',mark:'openrouter-color',text:'自动筛选免费模型',
    hint:'填入 OpenRouter 的 API Key，自动同步标记免费且价格为零的模型。'},
  kilo: {name:'Kilo',mark:'kilocode',text:'免 Key 试用',mono:true,
    hint:'启用后，自动路由可能把对话发给 Kilo。部分模型会保留输入和输出，请勿发送敏感内容。'},
  nvidia: {name:'NVIDIA Build',mark:'nvidia-color',text:'试用额度，仅限测试和评估',
    hint:'将从 NVIDIA 目录中匹配内置试用模型。试用额度以账号为准。',
    consent:'我仅用于内部测试和评估，不会提交个人信息或机密数据。'},
  agnes: {name:'Agnes AI 国际站',mark:'agnesai',text:'仅限五款 Flash 试用模型',mono:true,
    hint:'使用 Agnes 国际站的默认用户试用密钥。Agent Plan 会扣除积分。'},
  gemini: {name:'Gemini',mark:'gemini-color',text:'Google AI Studio 免费层',
    hint:'只填写当前账号享有免费额度的模型。免费层的输入输出可能用于改进产品。'},
  groq: {name:'Groq',mark:'groq',text:'GroqCloud 免费层',
    hint:'在 GroqCloud 控制台确认免费套餐可用的模型和调用限制。'},
  siliconflow: {name:'硅基流动',mark:'siliconcloud-color',text:'在模型广场选择免费模型',
    hint:'请从硅基流动模型广场复制标为免费的模型 ID，注意区分同名的付费版本。'},
  modelscope: {name:'魔搭 ModelScope',mark:'modelscope-color',text:'模型推理试用额度',
    hint:'请使用魔搭社区的访问令牌，选择已开通 API 推理且有剩余额度的模型。'},
  ark: {name:'火山方舟',mark:'volcengine-color',text:'豆包等模型的试用额度',
    hint:'请先在火山方舟确认目标模型的免费额度，填写模型或推理接入点 ID。',
    consent:'我已在火山方舟为目标模型开启安心体验模式。'},
  ollama: {name:'Ollama',mark:'ollama',mono:true},
  lmstudio: {name:'LM Studio',mark:'lmstudio'},
  local: {name:'本地服务'}, trial: {name:'自定义试用'},
  workbuddy: {name:'WorkBuddy',mark:'workbuddy-color'},
  'workbuddy-ai': {name:'WorkBuddy AI',mark:'workbuddy-color'},
  cline: {name:'Cline',mark:'cline',mono:true},
};
const quick = ['openrouter','kilo','nvidia','agnes'];
const capped = ['gemini','groq','siliconflow','modelscope','ark'];
const editable = id => (quick.includes(id) && id!=='kilo') || capped.includes(id);
const isAgnes = id => id==='agnes' || id==='agnes-cn';
const lookup = id => Object.hasOwn(channels,id) ? channels[id] : { name:id };
const canConfirmKey = s => !!lookup(s?.provider).freeKeyConsent && !s.catalogOnly &&
  typeof s.freeKeyConfirmed==='boolean' && /^[a-f0-9]{32}$/.test(s.freeKeyRevision);
const confirmationType = id => isAgnes(id)?'免费密钥':'免费套餐';
const local = s => ['local','ollama','lmstudio'].includes(s.kind);
const time = ms => new Date(ms).toLocaleTimeString('zh-CN',{hour12:false});
const pages = {
  cloud: ['免费渠道','按输出类型查找模型。账号赠额单独列出，用完后可能收费。'],
  plugins: ['插件中心',''],
  models: ['模型目录','按渠道或输出类型筛选可用模型。'],
  groups: ['路由分组','点击调用名即可复制，粘贴到应用的模型栏。'],
  connect: ['应用接入','通过快捷接入连接应用，也可以复制本机 API 地址手动配置。'],
  requests: ['请求记录','按请求发起时间筛选。记录保存在本机，直到手动清空。'],
};
function mark(id) {
  const {mark:asset,mono} = lookup(id);
  if (!asset && (id.startsWith('plugin-') || findSource(id)?.plugin)) return pluginIdentity.logo({name:id,kind:'provider'});
  const tile = element('span','','mark');
  if (!asset) { tile.append(icon('box')); return tile; }
  tile.classList.add(id);
  if (mono) tile.classList.add('mono');
  const img = document.createElement('img');
  img.alt = '';
  img.src = 'marks/' + asset + '.svg';
  tile.append(img);
  return tile;
}
let page = 'cloud', state = {status:'starting'}, settings;
let toastTimer, refresh, localChange, latestPoll=0;
const retries=new Map();
const ready = () => state.status==='ready';
const sources = () => state.sources ?? [];
const findSource = id => sources().find(s=>s.provider===id);
const info = id => id==='kilo' && state.kiloSource
  ? {external:true,source:state.kiloSource,externalField:'KILO_FREE'}
  : settings?.providers?.[id] ?? {};
const canToggleKilo = () => state.canToggleKilo && !settings?.custom && !info('kilo').external;
const syncing = id => ready() && state.syncingProviders?.includes(id)===true;
const providerBusy = id => state.status==='starting' || syncing(id) || (ready() && retries.has(id));
function notify(message) {
  clearTimeout(toastTimer);
  const toast=$('toast');
  motion.text(toast,message);
  toast.hidden=false;
  toast.classList.add('present');
  toastTimer=setTimeout(()=>toast.classList.remove('present'),3200);
}

// WebKit can keep :focus-visible after the native picker closes by mouse.
document.addEventListener('pointerdown',event=>{
  if (event.target.matches?.('select:enabled')) event.target.classList.add('pointerFocus');
},true);
for (const type of ['keydown','focusout']) {
  document.addEventListener(type,event=>{
    if (event.target.matches?.('select.pointerFocus')) event.target.classList.remove('pointerFocus');
  },true);
}

// These disclosures stay outside the scrolling page. Inert takes effect
// immediately on close, even while the panel is fading out.
const gatewayToggle=$('state'), themeToggle=$('themeToggle');
const themes=[...$('themePanel').querySelectorAll('button')];
let openTrigger;
function showBarPanel(trigger,returnFocus=false) {
  const previous=openTrigger;
  if (previous) {
    previous.setAttribute('aria-expanded','false');
    $(previous.getAttribute('aria-controls')).inert=true;
  }
  openTrigger=trigger;
  if (!trigger) {
    if (returnFocus) previous?.focus({preventScroll:true});
    return;
  }
  const panel=$(trigger.getAttribute('aria-controls'));
  trigger.setAttribute('aria-expanded','true');
  panel.inert=false;
  if (trigger===themeToggle) panel.querySelector('[aria-checked=true]').focus({preventScroll:true});
}
for (const trigger of [gatewayToggle,themeToggle]) {
  trigger.onclick=()=>showBarPanel(openTrigger===trigger?null:trigger);
}
function dismissOutside(event) {
  if (!openTrigger || openTrigger.contains(event.target)) return;
  if (!$(openTrigger.getAttribute('aria-controls')).contains(event.target)) showBarPanel(null);
}
document.addEventListener('pointerdown',dismissOutside,true);
document.addEventListener('focusin',dismissOutside);
window.addEventListener('blur',()=>showBarPanel(null));
document.addEventListener('keydown',event=>{
  if (openTrigger && event.key==='Escape') {
    event.preventDefault();
    showBarPanel(null,true);
  }
});
themeToggle.onkeydown=event=>{
  if (event.key==='ArrowDown' || event.key==='ArrowUp') {
    event.preventDefault();
    showBarPanel(themeToggle);
  }
};
$('themePanel').onkeydown=event=>{
  if (event.key==='Tab') {
    showBarPanel(null,true);
    return;
  }
  const i=themes.indexOf(document.activeElement), n=themes.length;
  const next={ArrowDown:(i+1)%n,ArrowUp:(i+n-1)%n,Home:0,End:n-1}[event.key];
  if (next!==undefined) {
    event.preventDefault();
    themes[next].focus({preventScroll:true});
  }
};

// Keep a single visible icon in sync with the saved native preference.
function displayTheme(choice) {
  for (const item of themes) item.setAttribute('aria-checked',String(item===choice));
  const use=themeToggle.querySelector('use'), symbol=choice.querySelector('use').getAttribute('href');
  if (use.getAttribute('href')!==symbol) {
    use.setAttribute('href',symbol);
    motion.change(use.parentNode);
  }
  themeToggle.title='切换外观，当前为'+choice.textContent.trim();
  themeToggle.setAttribute('aria-label',themeToggle.title);
}
let selectedTheme=themes.find(item=>item.value==='system'), requestedTheme;
let themeChange=call('Theme').then(mode=>{
  selectedTheme=themes.find(item=>item.value===mode) || selectedTheme;
  if (!requestedTheme) displayTheme(selectedTheme);
}).catch(()=>notify('无法读取主题设置'));
for (const choice of themes) {
  choice.onclick=()=>{
    requestedTheme=choice;
    displayTheme(choice);
    showBarPanel(null,true);
    themeChange=themeChange.then(async()=>{
      if (choice!==requestedTheme || choice===selectedTheme) return;
      try {
        await call('SetTheme',choice.value);
        selectedTheme=choice;
      } catch {
        if (requestedTheme!==choice) return;
        displayTheme(selectedTheme);
        notify('主题切换失败，请检查本机配置目录权限');
      }
    });
  };
}

function enabledModels(s) {
  return new Set([...(s.enabledModels??[]),...(s.mediaModels??[])]);
}
function problem(s,noModels='暂无可用模型') {
  if (syncing(s.provider)) return '正在同步…';
  if (s.provider==='gemini' && s.freeQuota?.blocked && s.freeQuota.resetsAt>Date.now()) return '今日额度已用完';
  if (s.priceStatus?.reason || (s.priceStatus?.disabled?.length && !enabledModels(s).size)) return '核价停用';
  if (s.refreshError) return local(s)?'未连接':'同步失败';
  if (s.catalogOnly) return '未启用';
  if (s.quota && !s.quota.allowed) return ({expired:'已过期',unavailable:'计数不可用'})[s.quota.reason] || '额度已用完';
  if (s.cooldownUntil>Date.now()) return '冷却至 '+time(s.cooldownUntil);
  if (!s.enabledModels?.length && !s.mediaModels?.length) return noModels;
  return '';
}
function budget(s) {
  if (s?.provider==='gemini' && s.freeQuota?.blocked) return '';
  if (s?.modelQuotas && !s.quota) return '按型号计数，剩余额度见模型目录';
  const labels={dailyRequests:'今日',monthlyRequests:'本月',totalRequests:'累计'};
  const parts=Object.entries(s?.quota?.remaining||{}).map(([k,v])=>labels[k]+'剩余 '+v+' 次');
  if(s?.quota?.expiresAt) parts.push('到期 '+new Date(s.quota.expiresAt).toLocaleString('zh-CN'));
  return parts.join(' · ');
}
function freeQuotaText(s) {
  const quota=s?.freeQuota;
  if (!quota?.summary) return s?.freeKeyConfirmed && !isAgnes(s.provider)?'暂未查到剩余额度，请在平台核实。':'';
  if (!Number.isFinite(quota.checkedAt)) return quota.summary;
  const checked=new Date(quota.checkedAt).toLocaleString('zh-CN',{
    month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false
  });
  return quota.summary+' · '+checked+' 查询';
}
const navigation=document.querySelector('nav'), scrollPositions=new Map();
const sidebarToggle=$('sidebarToggle');
sidebarToggle.onclick=()=>{
  const main=$('main'),previousLeft=main.getBoundingClientRect().left;
  const compact=document.body.classList.toggle('rail');
  sidebarToggle.setAttribute('aria-expanded',String(!compact));
  sidebarToggle.title=compact?'展开侧边栏':'收起侧边栏';
  sidebarToggle.setAttribute('aria-label',sidebarToggle.title);
  for(const link of navigation.querySelectorAll('button')) {
    if(compact) link.title=link.getAttribute('aria-label');
    else link.removeAttribute('title');
  }
  motion.select(navigation,false);
  motion.shift(main,previousLeft);
};
function go(target,reset=false) {
  if (page===target && !reset) return;
  const main=$('main'), order=Object.keys(pages);
  const direction=Math.sign(order.indexOf(target)-order.indexOf(page));
  scrollPositions.set(page,main.scrollTop);
  page = target;
  for (const [id,[title,sub]] of Object.entries(pages)) {
    $(id+'Page').hidden = target!==id;
    if (id===target) {
      $('heading').textContent = title;
      $('hint').textContent = sub;
    }
  }
  for (const btn of document.querySelectorAll('nav button')) {
    if (btn.dataset.page===target) btn.setAttribute('aria-current','page');
    else btn.removeAttribute('aria-current');
  }
  $('sync').hidden = page!=='cloud' && page!=='models';
  $('addPlugin').hidden = page!=='plugins';
  $('newGroup').hidden = page!=='groups' || state.groupsReadOnly===true;
  render();
  main.scrollTop=reset?0:scrollPositions.get(page)??0;
  motion.select(navigation);
  motion.navigate(main,direction);
  if (page==='plugins') pluginPage.load();
}
for (const btn of navigation.querySelectorAll('button')) btn.onclick=()=>go(btn.dataset.page);
$('gatewayConnect').onclick=()=>{
  showBarPanel(null,true);
  go('connect');
};
// Request counters and catalog metadata change independently of the visible row.
const rowKeys=new WeakMap();
function providerKey(id) {
  const s=findSource(id), account=info(id);
  return JSON.stringify([
    !!settings,settings?.custom,settings?.envFile,settings?.configFile,account,
    state.status,id==='kilo' && canToggleKilo(),syncing(id),retries.has(id),
    s && [s.kind,s.catalogOnly,!!s.plugin,!!s.catalogModels?.length,!!s.modelTypes?.length,
      s.refreshError,s.retryCount,problem(s),budget(s),enabledModels(s).size,s.priceStatus,s.freeKeyConfirmed,s.freeKeyRevision,s.freeQuota],
  ]);
}
function group(container,title,sub,ids,plugins=false) {
  let header=Array.from(container.children).find(node=>node.dataset.section===title);
  if (!header) {
    header=element('div','','groupTitle');
    header.dataset.section=title;
    if (plugins) {
      const logos=element('span','','channelPreview');
      for(const name of ['workbuddy','cline','kiro']) logos.append(pluginIdentity.logo({name}));
      header.append(logos);
    }
    header.append(element('h2',title));
    if (sub) header.append(element('small',sub));
    if (plugins) header.append(button('管理插件','modelLink',()=>go('plugins'),'right'));
    container.append(header,element('div','','panel'));
  }
  const panel=header.nextElementSibling;
  const empty=ids.length===0;
  if (header.hidden!==(empty&&!plugins)) header.hidden=empty&&!plugins;
  if (panel.hidden!==empty) panel.hidden=empty;
  if (plugins && header.querySelector('small').hidden===empty) header.querySelector('small').hidden=!empty;
  const rows=new Map(Array.from(panel.children,row=>[row.dataset.id,row]));
  for (const [id,row] of rows) if (!ids.includes(id)) row.remove();
  ids.forEach((id,index)=>{
    const key=providerKey(id);
    let row=rows.get(id);
    if (!row || rowKeys.get(row)!==key) {
      const next=providerRow(id);
      if (row) updateSource(row,next);
      else row=next;
      rowKeys.set(row,key);
    }
    if (panel.children[index]!==row) panel.insertBefore(row,panel.children[index]??null);
  });
}
function updateSource(row,next) {
  const focused=row.contains(document.activeElement) && document.activeElement;
  row.title=next.title;
  if (next.hasAttribute('aria-busy')) row.setAttribute('aria-busy','true');
  else row.removeAttribute('aria-busy');
  // A quota tick does not invalidate the channel's actions or its logo.
  for (const part of ['.sourceDetail','.sourceActions']) {
    const old=row.querySelector(part), replacement=next.querySelector(part);
    if (old.isEqualNode(replacement)) continue;
    old.replaceWith(replacement);
    if (old.textContent!==replacement.textContent) motion.change(replacement);
  }
  if (focused && !focused.isConnected) {
    const match=[...row.querySelectorAll('button:enabled')].find(btn=>btn.className===focused.className);
    (match??row.querySelector('button:enabled'))?.focus({preventScroll:true});
  }
}
async function retryProvider(s) {
  const id=s.provider;
  if (providerBusy(id) || !ready()) return;
  const retry={count:findSource(id)?.retryCount};
  const fail=message=>{
    if (retries.get(id)!==retry) return;
    clearTimeout(retry.timeout);
    retries.delete(id);
    render();
    notify(lookup(id).name+' '+message);
  };
  retry.timeout=setTimeout(()=>fail('同步超时，请重试'),30000);
  retries.set(id,retry);
  render();
  try { await call('RefreshProvider',id); }
  catch { fail('无法发起同步，请重试'); }
}
function retryButton(s) {
  const pending=retries.has(s.provider) || syncing(s.provider);
  const btn=button(pending?'同步中…':problem(s),'avail warn retry',()=>retryProvider(s));
  btn.prepend(element('i','','dot bad'));
  btn.append(icon('refresh'));
  if (!pending) btn.append('重试');
  btn.disabled=pending || !ready();
  btn.setAttribute('aria-busy',String(pending));
  btn.setAttribute('aria-label',(pending?'正在同步':'重试同步 ')+lookup(s.provider).name);
  btn.title=pending?'正在同步模型':s.refreshError;
  return btn;
}
// Only the known workspace file names (never an environment value) belong in the UI.
function envFile() {
  return ['.env','.tfm/.env','.open-free-llm/.env'].includes(settings?.envFile) ? settings.envFile : '';
}
function configFile() {
  return ['.tfm/config.json','.open-free-llm/config.json'].includes(settings?.configFile) ? settings.configFile : '';
}
function configLocation() {
  return configFile() || (settings?.custom?'GATEWAY_CONFIG 指定的文件':'配置文件');
}
function configurationSource(account) {
  const from=settings?.custom?'config':account.source;
  const env=envFile() || '.env';
  const label=({env:'来自 '+env,process:'来自环境变量',config:'来自 '+(configFile()||'GATEWAY_CONFIG')})[from]||'由外部管理';
  const field=/^[A-Z][A-Z0-9_]*$/.test(account.externalField)?' '+account.externalField:'渠道设置';
  const location=from==='env'?env:from==='process'?'启动环境':env+' 或启动环境';
  const hint=from==='config'?'请修改 '+configLocation()+'，然后重启 TF。':
    '请在 '+location+' 中修改'+field+'，然后重启 TF。';
  const source=button(label,'external configSource',()=>notify(hint));
  source.title=hint;
  return source;
}
function providerRow(id,detail=false) {
  const s=findSource(id), account=info(id), provider=lookup(id);
  const configured=(s && !s.catalogOnly) || account.managed;
  const locked=settings?.custom || account.external;
  const row=element('div','','source');
  row.dataset.id=id;
  const identity=element('div','','identity');
  identity.append(mark(id),element('strong',provider.name));
  const desc=element('div','','sourceDetail'), actions=element('div','','sourceActions');
  row.append(identity,desc,actions);
  if (id==='kilo' && !ready()) {
    if (state.status==='starting') row.setAttribute('aria-busy','true');
    desc.textContent=state.status==='starting'?'正在读取配置…':'等待网关启动';
    return row;
  }
  const pending=syncing(id);
  if (pending) {
    row.setAttribute('aria-busy','true');
    desc.textContent='正在同步…';
  } else if (configured && s && !s.catalogOnly) {
    const status=problem(s);
    const count=enabledModels(s).size;
    if (s.refreshError) desc.append(retryButton(s));
    else {
      const label=element('span','','avail'+(status?' warn':''));
      const text=status || (local(s)?'已连接':'已启用');
      label.append(element('i','','dot '+(status?'bad':'on')),text);
      desc.append(label);
    }
    if (!detail && count) {
      const link=button(count+' 个模型','modelLink',()=>viewModels(id),'right');
      link.setAttribute('aria-label','查看 '+provider.name+' 的模型');
      actions.append(link);
    }
    const note=budget(s) || (detail? s.refreshError : '');
    if (note) desc.append(element('span',note,'secondary'));
    if (detail && count) desc.append(' · '+count+' 个已启用');
  } else {
    desc.textContent = account.managed ? (ready()?'已保存，等待同步':'已保存') : provider.text || '未启用';
    if (!settings?.custom && account.external && !account.enabled) {
      desc.textContent=id==='kilo'?'已停用（KILO_FREE=0）':'渠道配置不完整';
    }
    if (settings?.custom && account.managed && !s) desc.textContent='本机记录未启用';
  }
  if (s?.plugin && !settings?.custom) {
    const edit=button('管理插件','button',()=>pluginPage.manage(s));
    edit.setAttribute('aria-label','管理插件 '+provider.name);
    actions.append(edit);
  } else if (id==='kilo' && canToggleKilo()) {
    actions.append(button(configured?'停用':'启用',configured?'button':'button primary',()=>openEditor(id)));
  } else if (provider.anonymous && !locked) {
    actions.append(button(configured?'停用':'启用',configured?'button':'button primary',()=>openEditor(id,configured)));
  } else if (editable(id) && !locked) {
    if (!account.managed) {
      const apply=button('申请 Key','external',()=>applyKey(id),'open');
      apply.setAttribute('aria-label','申请 '+provider.name+' Key');
      actions.append(apply);
    }
    const edit=button(account.managed?'管理':capped.includes(id)?'配置':'填入 Key',account.managed?'button':'button primary',()=>openEditor(id));
    edit.setAttribute('aria-label',provider.name+' '+edit.textContent);
    actions.append(edit);
  } else if (s && local(s)) {
    if (!detail && !s.modelTypes?.length) actions.append(element('small','等待服务启动'));
  } else if (locked || (id==='kilo' && s && !s.catalogOnly)) {
    if (!settings?.custom || s) desc.append(configurationSource(account));
    if (canConfirmKey(s)) {
      const confirm=button(s.freeKeyConfirmed?'管理确认':'确认'+confirmationType(id),s.freeKeyConfirmed?'button':'button primary',()=>openEditor(id));
      confirm.setAttribute('aria-label',provider.name+' '+confirm.textContent);
      actions.append(confirm);
    }
    if (account.managed) actions.append(button('移除本机记录','button',()=>openEditor(id,true)));
  } else {
    actions.append(element('small','未开放'));
  }
  if (!pending && canConfirmKey(s)) {
    desc.append(element('span',(s.freeKeyConfirmed?'已确认':'尚未确认')+confirmationType(id),'secondary'));
    const remaining=freeQuotaText(s);
    if (remaining) desc.append(element('span',remaining,'freeQuota'+(s.freeQuota?.blocked?' warn':'')));
  }
  for (const edit of actions.querySelectorAll('.button')) edit.disabled=!settings || providerBusy(id);
  if (!pending && s?.refreshError && !s.catalogOnly) row.title=s.refreshError;
  if (!pending && !detail && locked && s?.catalogOnly && s.catalogModels?.length) {
    actions.prepend(button('查看目录','modelLink',()=>viewModels(id),'right'));
  }
  return row;
}
function renderProviders() {
  if (drawDirectory()) return;
  const panel=$('providerList');
  const layout=settings?.custom?'custom':'default';
  if (panel.dataset.layout!==layout) {
    panel.replaceChildren();
    panel.dataset.layout=layout;
  }
  if (settings?.custom) {
    const ids=sources().map(s=>s.provider);
    group(panel,'自定义配置','',ids);
    const unused=Object.keys(settings.providers).filter(id=>info(id).managed && !ids.includes(id));
    group(panel,'本机保存的渠道','',unused);
    return;
  }
  const first = quick.filter(id=>id!=='kilo'||!ready()||findSource('kilo')||state.kiloSource||canToggleKilo());
  group(panel,'快速接入','',first);
  group(panel,'插件来源','接入 WorkBuddy、Cline、Kiro 等渠道',sources().filter(s=>s.plugin).map(s=>s.provider),true);
  group(panel,'平台免费额度','Gemini 可只填 Key，其他渠道需指定模型和每日请求上限',capped);
  const extra=sources().filter(s=>!s.plugin&&!quick.includes(s.provider)&&!capped.includes(s.provider));
  group(panel,'其他来源','',extra.map(s=>s.provider));
}
const outputs={text:'文本',image:'图片',video:'视频',audio:'音频',embedding:'向量',rerank:'重排',unknown:'未分类'};
const inputs={image:'可识图',video:'视频输入',audio:'音频输入'};
let outputFilter='', providerFilter='', modelLimit=60;
function accountModels(s) {
  return !!(s?.allowance || s?.kind==='allowance');
}
function viewModels(id,type='') {
  $('priceScope').value=accountModels(findSource(id))?'credit':'free';
  providerFilter=id;
  outputFilter=type;
  modelLimit=60;
  $('query').value='';
  $('onlyEnabled').checked=false;
  $('checkScope').value='';
  viewKey=undefined;
  go('models',true);
}
const resultLabels={ok:'实测可用',failed:'实测失败',skipped:'已跳过',pending:'等待结果'};
let lastChecks='', checkRecords=new Map(), checkSequence=0;
// Results are dated observations. They don't grant access or affect routing.
async function readModelChecks() {
  const sequence=++checkSequence;
  let raw='', checks=[];
  try {
    raw=await call('ModelChecks');
    if (raw===lastChecks) return;
    const data=JSON.parse(raw);
    if (data.version===1 && Array.isArray(data.checks)) checks=data.checks;
  } catch { raw=''; }
  if (sequence!==checkSequence || raw===lastChecks) return;
  const records=new Map();
  for (const row of checks) {
    if (!Object.hasOwn(resultLabels,row.status) || !Number.isFinite(Date.parse(row.checkedAt))) continue;
    const key=row.type+'/'+row.model;
    const previous=records.get(key);
    if (!previous || Date.parse(previous.checkedAt)<Date.parse(row.checkedAt)) records.set(key,row);
  }
  lastChecks=raw;
  checkRecords=records;
  const filter=$('checkScope');
  filter.hidden=!records.size;
  if (filter.hidden) filter.value='';
  catalogKey=undefined;
  if (page==='models') renderModels();
}
function resultSummary(check) {
  const time=new Date(check.checkedAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
  return [time,check.ms>0?(check.ms/1000).toFixed(1)+' 秒':'',check.reason].filter(Boolean).join(' · ');
}
function modelRows(source){
  const enabled=source.catalogOnly?new Set():enabledModels(source), candidates=new Set(source.catalogModels);
  const info=new Map((source.modelTypes??[]).map(m=>[m.id,m]));
  const details=new Map((source.modelDetails??[]).map(m=>[m.id,m]));
  return Array.from(new Set([...enabled,...candidates]),id=>{
    const m=info.get(id);
    const types=Object.keys(outputs).filter(key=>m?.outputs?.includes(key));
    if(!types.length)types.push('unknown');
    const features=Object.keys(inputs).filter(key=>m?.inputs?.includes(key)).map(key=>inputs[key]);
    const active=enabled.has(id);
    const checks=active?types.map(type=>checkRecords.get(type+'/'+source.provider+'/'+id)).filter(Boolean):[];
    return {source,id,types,features,checks,active,candidate:!active,
      inputs:m?.inputs,detail:details.get(id)??{}};
  });
}

// A request log update must never recreate rows or dismiss a native picker.
// Keep the catalog, its filtered result and the volatile channel state separate.
let catalogKey,viewKey,detailKey,modelStatuses=new Map(),catalogModels=[],matches=[];
const modelList=$('modelList'), modelMore=$('modelMore'), filters=$('filters');
for (const type of ['',...Object.keys(outputs)]) {
  const chip=button(outputs[type]||'全部','',()=>{
    if (type===outputFilter) return;
    outputFilter=type;
    filterModels();
  });
  chip.value=type;
  filters.append(chip);
}
function modelProblem(q) {
  if (!q) return '';
  if (q.reason==='dailyRequests') return '今日额度已用完';
  if (q.cooldownUntil>Date.now()) return '冷却至 '+time(q.cooldownUntil);
  return q.reason || q.allowed===false?'额度不可用':'';
}
function modelAction(m) {
  const {provider}=m.source, source=findSource(provider);
  if (m.candidate && editable(provider) && settings && !settings.custom && !info(provider).external) {
    return button(lookup(provider).anonymous?'启用':'填入 Key','modelLink',()=>openEditor(provider),'right');
  }
  if (provider==='kilo' && source.catalogOnly && settings && canToggleKilo()) {
    return button('启用','modelLink',()=>openEditor(provider),'right');
  }
  if (m.active && source.refreshError) return retryButton(source);
  const reason=problem(source) || modelProblem(source.modelQuotas?.[m.id]);
  return element('span',m.active?(reason||'已启用'):'未启用',m.active?(reason?'warn':'avail'):'secondary');
}
function modelRow(m) {
  const row=element('div','','model'), {provider}=m.source;
  const labels=[m.types.map(k=>outputs[k]).join(' / '),...m.features];
  if (m.source.directOnly?.includes(m.id)) labels.push('仅指定调用');
  const name=element('div','','modelName'), vendor=modelVendor(m);
  name.append(element('code',provider+'/'+m.id));
  const quota=m.source.modelQuotas?.[m.id];
  if (quota?.remaining?.dailyRequests!=null) {
    name.append(element('span','今日剩余 '+quota.remaining.dailyRequests+' / '+quota.daily+' 次 · 每分钟 '+quota.rpm+' 次','secondary'));
  }
  if (vendor) name.append(element('span','厂商 · '+vendor,'secondary'));
  else if (m.detail.publisher) name.append(element('span','发布方 · '+m.detail.publisher,'secondary'));
  for (const check of m.checks) {
    const line=element('span','','checkResult '+check.status);
    const label=(m.types.length>1?outputs[check.type]+' · ':'')+resultLabels[check.status];
    line.append(element('b',label),' · '+resultSummary(check));
    line.title='本机历史记录，仅代表测试时的账号和网络状态。';
    name.append(line);
  }
  const details=button('详情','modelLink',()=>showModelDetails(m),'right');
  details.setAttribute('aria-label','查看 '+provider+'/'+m.id+' 详情');
  details.setAttribute('aria-haspopup','dialog');
  row.append(mark(provider),name,element('small',labels.join(' · ')),modelAction(m),details);
  return row;
}
function appendModels() {
  const fragment=document.createDocumentFragment();
  for (const model of matches.slice(modelList.childElementCount,modelLimit)) fragment.append(modelRow(model));
  modelList.append(fragment);
  modelMore.hidden=matches.length<=modelLimit;
  if (!modelMore.hidden) modelMore.textContent='显示更多（还有 '+(matches.length-modelLimit)+' 个）';
}
modelMore.onclick=event=>{
  const start=modelList.childElementCount;
  modelLimit+=60;
  appendModels();
  const first=modelList.children[start];
  if (first) {
    motion.change(first);
    if (!event.detail) first.lastElementChild.focus({preventScroll:true});
  }
};
function updateCounts() {
  const available=new Set(sources().filter(s=>!problem(s)).map(s=>s.provider));
  const count=matches.filter(m=>m.active && available.has(m.source.provider) && !modelProblem(m.source.modelQuotas?.[m.id])).length;
  motion.text($('modelCount'),matches.length+' 个模型');
  const passed=matches.filter(m=>m.checks.some(c=>c.status==='ok' && (!outputFilter || c.type===outputFilter))).length;
  motion.text($('availableCount'),count+' 个已启用且未受限'+(passed?' · '+passed+' 个上次实测可用':''));
}
function filterModels(reset=true) {
  if (reset) modelLimit=60;
  const phrase=$('query').value.toLowerCase().trim(), active=$('onlyEnabled').checked;
  const result=$('checkScope').value;
  const sourceModels=providerFilter?catalogModels.filter(m=>m.source.provider===providerFilter):catalogModels;
  const types=new Set(sourceModels.flatMap(m=>m.types));
  if (!types.has(outputFilter)) outputFilter='';
  for (const btn of filters.querySelectorAll('button')) {
    btn.hidden=!!btn.value && !types.has(btn.value);
    btn.setAttribute('aria-pressed',String(btn.value===outputFilter));
  }
  motion.select(filters);
  matches=sourceModels.filter(m=>
    (!result || (result==='none'
      ? !m.checks.some(c=>!outputFilter || c.type===outputFilter)
      : m.checks.some(c=>c.status===result && (!outputFilter || c.type===outputFilter)))) &&
    (!outputFilter || m.types.includes(outputFilter)) && (!active || m.active) && (!phrase || m.search.includes(phrase))
  );
  updateCounts();
  const empty=$('modelEmpty');
  empty.hidden=!!matches.length;
  if (!matches.length) motion.text(empty,sourceModels.length?'没有匹配的模型，请更换筛选条件。':
    $('modelPrices').querySelector('.warn')?'暂无通过核价的模型，请查看上方核价记录。':
    state.status==='starting'?'正在读取模型目录…':'暂无模型，请先接入渠道或启动本地服务。');
  const focused=modelList.contains(document.activeElement)?document.activeElement.getAttribute('aria-label'):null;
  modelList.hidden=!matches.length;
  modelList.replaceChildren();
  appendModels();
  if (focused) {
    const next=[...modelList.querySelectorAll('[aria-label]')].find(btn=>btn.getAttribute('aria-label')===focused);
    (next??$('query')).focus({preventScroll:true});
  }
  if (reset) motion.change(matches.length?modelList:empty);
}
function renderModels() {
  const visible=sources().filter(s=>accountModels(s)===($('priceScope').value==='credit'));
  const picker=$('provider'), providers=visible.map(s=>s.provider);
  if (!providers.includes(providerFilter)) providerFilter='';
  if (picker.options.length!==providers.length+1 || providers.some((id,i)=>picker.options[i+1].value!==id)) {
    picker.replaceChildren(new Option('全部渠道',''),...providers.map(id=>new Option(lookup(id).name,id)));
  }
  if (picker.value!==providerFilter) picker.value=providerFilter;
  renderPriceNotice(providerFilter?[findSource(providerFilter)]:visible);
  // Remaining requests belong to the single channel summary. Individual
  // model rows only care when the channel becomes limited or available.
  const statuses=new Map(sources().map(s=>[s.provider,JSON.stringify([
    problem(s),Object.values(s.modelQuotas??{}).map(modelProblem),s.refreshError,s.retryCount,retries.has(s.provider),ready(),!!settings,
    settings?.custom,info(s.provider).external,s.provider==='kilo' && canToggleKilo()
  ])]));
  const changed=new Set(providers.filter(id=>statuses.get(id)!==modelStatuses.get(id)));
  modelStatuses=statuses;
  const channel=$('channelDetail');
  const detail=providerFilter && providerKey(providerFilter);
  if (providerFilter!==(channel.firstElementChild?.dataset.id??'')) {
    channel.replaceChildren(...(providerFilter?[providerRow(providerFilter,true)]:[]));
    if (providerFilter) motion.change(channel);
  } else if (providerFilter && detail!==detailKey) {
    updateSource(channel.firstElementChild,providerRow(providerFilter,true));
  }
  detailKey=detail;
  const key=JSON.stringify([state.status,$('priceScope').value,visible.map(s=>[s.provider,s.catalogOnly,s.enabledModels,s.mediaModels,s.catalogModels,s.modelTypes,s.modelDetails,s.directOnly,s.modelQuotas])]);
  const rebuild=catalogKey!==key;
  if (rebuild) {
    catalogKey=key;
    catalogModels=visible.flatMap(modelRows).sort((a,b)=>Number(b.active)-Number(a.active));
    for (const m of catalogModels) {
      m.search=[m.source.provider+'/'+m.id,lookup(m.source.provider).name,m.detail.name,m.detail.publisher,modelVendor(m)].join('\n').toLowerCase();
    }
  }
  if (rebuild || providerFilter!==viewKey) {
    viewKey=providerFilter;
    filterModels(!rebuild);
  } else if (changed.size) {
    updateCounts();
    for (let i=0;i<modelList.childElementCount;i++) {
      const m=matches[i];
      if (!changed.has(m.source.provider)) continue;
      const old=modelList.children[i].children[3], next=modelAction(m);
      if (!old.isEqualNode(next)) old.replaceWith(next);
    }
  }
}
$('query').oninput=event=>{if (!event.isComposing) filterModels();};
$('query').oncompositionend=$('onlyEnabled').onchange=()=>filterModels();
$('checkScope').onchange=()=>filterModels();
$('priceScope').onchange=()=>{providerFilter=outputFilter='';modelLimit=60;renderModels();};
$('provider').onchange=()=>{providerFilter=$('provider').value;outputFilter='';modelLimit=60;renderModels()};

const editor=$('editor');
let editing='', removing=false, saving=false, enableKilo=false;
const secret=$('secret'), toggleKey=$('toggleKey');
let freeKeyEdit;
const confirmUse=$('confirmUse');
// The gateway binds a saved key to its account. A Cloudflare account
// change alone is enough to invalidate a pending confirmation.
function replacementInput() {
  if (!freeKeyEdit || freeKeyEdit.readOnly) return '';
  const key=showingStored?'':secret.value.trim();
  const account=$('accountId').value;
  if (editing==='gemini') {
    const models=$('modelsInput').value.trim(), daily=$('daily').value;
    if (key || models!==freeKeyEdit.models || daily!==freeKeyEdit.daily) return JSON.stringify([key,models,daily]);
  }
  return (key || account!==freeKeyEdit.accountId)?account+'\0'+key:'';
}
function staleFreeKeyEdit() {
  return ready() && freeKeyEdit?.revision && freeKeyEdit.revision!==findSource(editing)?.freeKeyRevision;
}
function updateFreeKeyEdit() {
  if (!freeKeyEdit || saving) return;
  if (staleFreeKeyEdit()) {
    freeKeyEdit.acceptedInput='';
    confirmUse.checked=false;
    confirmUse.disabled=$('save').disabled=$('editorQuota').hidden=true;
    $('keyTerms').textContent='密钥、账户或确认状态已变化，请重新打开渠道设置。';
    return;
  }
  const {confirmed,revision,readOnly}=freeKeyEdit;
  const replacement=!!replacementInput();
  const needsAccount=editing==='cloudflare' && !readOnly;
  const canEdit=ready() && (revision || replacement && (secret.value.trim() || info(editing).managed)) &&
    (!needsAccount || /^[a-f0-9]{32}$/i.test($('accountId').value));
  confirmUse.disabled=!canEdit;
  $('save').disabled=providerBusy(editing) || (!replacement && (!canEdit || confirmUse.checked===confirmed));
  $('save').textContent=confirmUse.checked?'确认并核价':!replacement && confirmed?'撤销确认':needsAccount?'保存配置':'保存密钥';
  const target=editing==='cloudflare'?'密钥或账户 ID':'密钥';
  $('keyTerms').textContent=(confirmed && !replacement?'取消勾选后可撤销确认。':'')+
    (readOnly?'仅保存确认记录，不修改外部配置。':'')+
    '更换'+target+'后需重新确认。'+(!ready()?'请在网关就绪后确认。':'');
  const source=findSource(editing);
  const quota=!replacement && revision===source?.freeKeyRevision && freeQuotaText(source);
  $('editorQuota').hidden=!quota;
  $('editorQuota').textContent=quota||'';
  $('editorQuota').classList.toggle('warn',!!source?.freeQuota?.blocked);
}
confirmUse.onchange=()=>{
  if (!freeKeyEdit) return;
  freeKeyEdit.acceptedInput=confirmUse.checked?replacementInput():'';
  updateFreeKeyEdit();
};
let revealRequest=0, showingStored=false;
function setKeyVisible(visible) {
  const changed=secret.type!==(visible?'text':'password');
  secret.type=visible?'text':'password';
  toggleKey.title=visible?'隐藏 API Key':'显示 API Key';
  toggleKey.setAttribute('aria-label',toggleKey.title);
  toggleKey.querySelector('use').setAttribute('href',visible?'#eyeOff':'#eye');
  if (changed && editor.open) motion.change(toggleKey.firstElementChild);
  toggleKey.removeAttribute('aria-busy');
}
function hideKey() {
  revealRequest++;
  if (showingStored) secret.value='';
  showingStored=false;
  setKeyVisible(false);
}
function resetConfirmation() {
  if (freeKeyEdit) {
    // Typing, pasting or filling a replacement never inherits a prior choice.
    freeKeyEdit.acceptedInput='';
    const budgetOnly=editing==='gemini' && !secret.value.trim() && $('modelsInput').value.trim()===freeKeyEdit.models;
    confirmUse.checked=(!replacementInput() || budgetOnly) && freeKeyEdit.confirmed;
    if (confirmUse.checked) freeKeyEdit.acceptedInput=replacementInput();
    updateFreeKeyEdit();
  }
}
$('accountId').oninput=resetConfirmation;
$('modelsInput').oninput=$('daily').oninput=resetConfirmation;
secret.oninput=()=>{
  showingStored=false;
  revealRequest++;
  toggleKey.removeAttribute('aria-busy');
  if (!secret.value) setKeyVisible(false);
  resetConfirmation();
};
toggleKey.onclick=async()=>{
  if (saving || removing || !editing || $('fields').hidden) return;
  if (secret.type==='text' || toggleKey.hasAttribute('aria-busy')) return hideKey();
  if (secret.value || !info(editing).managed) return setKeyVisible(true);
  const request=++revealRequest;
  toggleKey.setAttribute('aria-busy','true');
  try {
    const key=await call('RevealProviderKey',editing);
    if (request!==revealRequest || !editor.open || saving || document.hidden) return;
    if (!key || typeof key!=='string') throw Error();
    showingStored=true;
    secret.value=key;
    setKeyVisible(true);
  } catch {
    if (request===revealRequest) formError('无法读取已保存的 Key，请检查本机记录和当前配置来源。');
  } finally {
    if (request===revealRequest) toggleKey.removeAttribute('aria-busy');
  }
};
window.addEventListener('blur',hideKey);
document.addEventListener('visibilitychange',()=>{if(document.hidden) hideKey()});
async function applyKey(id) {
  try { await call('OpenProvider',id); }
  catch {
    if (editor.open) formError('无法打开申请页面，请检查默认浏览器。');
    else notify('无法打开申请页面，请检查默认浏览器。');
  }
}
function formError(message='') {
  motion.message($('formError'),message);
}
function openEditor(id,remove=false) {
  if (saving || providerBusy(id)) return;
  editing=id;
  removing=remove;
  const acc=info(id), channel=lookup(id), kilo=id==='kilo';
  const source=findSource(id);
  enableKilo=kilo && (!source || source.catalogOnly===true);
  const readOnly=settings?.custom || acc.external;
  const fields=!kilo && !channel.anonymous && !remove && !readOnly;
  const defaultGoogle=id==='gemini' && !acc.models && !acc.daily;
  const limited=fields && capped.includes(id) && !defaultGoogle;
  hideKey();
  $('editorForm').reset();
  formError();
  $('editTitle').textContent=remove?'移除 '+channel.name+' 的本机记录？':channel.name;
  $('editMark').replaceChildren(mark(id));
  $('editHint').textContent=remove?'将删除同一工作目录下桌面端、tfm 命令行和服务共用的记录。平台密钥、额度记录和外部配置不受影响。':
    kilo?(enableKilo?channel.hint:'停用后，网关将不再向 Kilo 转发请求。')+
      '同一工作目录下的桌面端、命令行和服务下次启动时都会沿用此设置。':channel.hint;
  $('fields').hidden=!fields;
  $('allowance').hidden=!limited;
  const accountField=fields && !!channel.accountLabel;
  $('cloudAccount').hidden=!accountField;
  $('accountId').required=accountField;
  $('accountId').value=accountField?acc.accountId||'':'';
  $('secret').required=fields && !acc.managed;
  secret.placeholder=acc.managed?'••••••••••••':'粘贴平台提供的 API Key';
  for(const field of ['modelsInput','daily']) $(field).required=limited;
  $('modelsInput').value=limited?acc.models||'':'';
  $('daily').value=limited?acc.daily||'':'';
  freeKeyEdit=!remove && channel.freeKeyConsent && (fields || canConfirmKey(source)) ? {
    revision:canConfirmKey(source)?source.freeKeyRevision:'',
    confirmed:canConfirmKey(source) && source.freeKeyConfirmed,readOnly,acceptedInput:'',accountId:$('accountId').value,
    models:$('modelsInput').value,daily:$('daily').value
  } : null;
  const consent=channel.consent || (limited?'我已核实剩余赠额，并确认用完即停。':'');
  $('confirmLabel').hidden=!freeKeyEdit && (!fields || !consent);
  confirmUse.required=!freeKeyEdit && !$('confirmLabel').hidden;
  confirmUse.disabled=false;
  confirmUse.checked=!!freeKeyEdit?.confirmed;
  $('confirmText').textContent=consent;
  $('editorQuota').hidden=true;
  $('keyTerms').hidden=!freeKeyEdit;
  $('storage').hidden=!fields;
  $('storage').textContent=(acc.managed?'留空保留已保存的 Key。':'')+'密钥以明文保存到 providers.local.json，供同一工作目录下的桌面端、tfm 命令行和服务共用。';
  $('save').textContent=channel.anonymous?(remove?'确认停用':'启用翻译'):remove?'确认移除':kilo?(enableKilo?'启用 Kilo':'停用 Kilo'):acc.managed?'保存更改':'保存并启用';
  $('save').className='button '+(remove?'danger':'primary');
  $('remove').hidden=remove || !acc.managed || readOnly;
  $('remove').disabled=$('save').disabled=false;
  updateFreeKeyEdit();
  motion.open(editor);
  if (fields) $('secret').focus();
  else if (freeKeyEdit) confirmUse.focus();
  else $('cancel').focus();
}
$('remove').onclick=()=>openEditor(editing,true);
$('getKey').onclick=()=>applyKey(editing);
function closeEditor() {
  const id=editing;
  hideKey();
  secret.value='';
  freeKeyEdit=null;
  editing='';
  motion.close(editor);
  if (document.activeElement===document.body) {
    const row=Array.from($(page+'Page').querySelectorAll('.source')).find(node=>node.dataset.id===id);
    row?.querySelector('.sourceActions .button:enabled')?.focus({preventScroll:true});
  }
}
$('dismiss').onclick=$('cancel').onclick=closeEditor;
editor.oncancel=e=>{
  e.preventDefault();
  if (!saving) closeEditor();
};
$('editorForm').onsubmit=async e=>{
  e.preventDefault();
  if (!editing || saving || providerBusy(editing) || staleFreeKeyEdit()) return;
  hideKey();
  const id=editing, kilo=id==='kilo', key=freeKeyEdit?.readOnly?'':secret.value.trim();
  const models=$('modelsInput').value.trim(), daily=$('daily').value;
  if (kilo && !canToggleKilo()) return formError('Kilo 配置来源已变更，请关闭后重新查看。');
  if (!removing && !kilo && !lookup(id).anonymous && !freeKeyEdit?.readOnly) {
    if ((!key && !info(id).managed) || /[^!-~]/.test(key)) return formError('请填写不含空格或换行的 API Key。');
    if (id==='cloudflare' && (!/^[a-f0-9]{32}$/i.test($('accountId').value) || $('accountId').value===key)) {
      return formError('请填写 32 位 Cloudflare 账户 ID，与 API 令牌分开。');
    }
    if (capped.includes(id) && !$('allowance').hidden) {
      const ids=models.split(/[,，]/).map(s=>s.trim());
      if (ids.some(m=>!m||m.length>512||/\s/.test(m)||m===key) || new Set(ids).size!==ids.length) {
        return formError('请检查模型 ID，多个模型用逗号分隔，不可重复。');
      }
      if (!/^[0-9]+$/.test(daily) || !Number.isSafeInteger(Number(daily)) || Number(daily)<1) return formError('每日上限应为正整数。');
    }
  }
  const replacement=replacementInput();
  if (freeKeyEdit && !replacement && (!freeKeyEdit.revision || freeKeyEdit.confirmed===confirmUse.checked)) return;
  // Some password managers can populate a field without an input event.
  if (freeKeyEdit && confirmUse.checked && freeKeyEdit.acceptedInput!==replacement) {
    confirmUse.checked=false;
    freeKeyEdit.acceptedInput='';
    updateFreeKeyEdit();
    return formError('密钥或账户已变更，请重新确认。');
  }
  formError();
  saving=true;
  const focus=document.activeElement;
  const label=$('save').textContent;
  $('save').setAttribute('aria-busy','true');
  motion.text($('save'),removing?'移除中…':kilo?'切换中…':'保存中…');
  for (const node of $('editorForm').elements) node.disabled=true;
  let keySaved=false;
  const saveProvider=()=>id==='cloudflare'?call('SaveCloudflare',key,$('accountId').value):call('SaveProvider',id,key,models,daily);
  try {
    if (kilo) await call('SetKilo',enableKilo);
    else if (removing) await call('RemoveProvider',id);
    else if (freeKeyEdit) {
      // An active key is represented by a one-time gateway revision. Keep
      // the revision from the dialog, even if an intervening poll changed it.
      let {revision,confirmed}=freeKeyEdit;
      const desired=confirmUse.checked;
      if (replacement) {
        await saveProvider();
        keySaved=true;
        const current=(await call('Snapshot')).sources?.find(s=>s.provider===id);
        if (canConfirmKey(current)) {
          revision=current.freeKeyRevision;
          confirmed=current.freeKeyConfirmed;
        } else if (desired) throw Error();
        else confirmed=false;
      }
      if (desired!==confirmed) await call('SetFreeKey',id,revision,desired);
    } else await saveProvider();
    await poll(!kilo);
    const keyMessage=freeKeyEdit && (confirmUse.checked?'已确认'+confirmationType(id)+'，仍须通过核价':
      keySaved?'配置已保存，尚未确认免费资格':'已撤销'+confirmationType(id)+'确认');
    closeEditor();
    notify(keyMessage || (kilo?(enableKilo?'已启用 Kilo':'已停用 Kilo'):
      removing?'已移除 '+lookup(id).name+' 的本机记录':'已保存 '+lookup(id).name));
  } catch (error) {
    $('secret').value='';
    const message=typeof error==='string'?error:error?.message;
    if (freeKeyEdit && (keySaved || !replacement)) {
      await poll(true);
      closeEditor();
      notify(keySaved?'配置已保存，免费确认未完成，请在管理中重新确认。':'无法更新确认状态，请重新打开渠道设置并核对密钥。');
    } else if (typeof message==='string' && message.startsWith('本地配置已写入，')) {
      await poll(true);
      closeEditor();
      notify('配置已写入本机，网关尚未确认生效，请检查渠道状态。');
    } else {
      resetConfirmation();
      formError(kilo?'未能切换 Kilo，请检查网关状态和配置文件权限。':'无法保存更改，请检查渠道配置来源和本机文件权限。');
    }
  } finally {
    saving=false;
    for (const node of $('editorForm').elements) node.disabled=false;
    $('save').removeAttribute('aria-busy');
    motion.text($('save'),label);
    updateFreeKeyEdit();
    if (editor.open && editor.contains(focus)) focus.focus({preventScroll:true});
  }
};

function render() {
  const online=ready(), error=state.status==='error';
  if (editing && !saving) {
    $('remove').disabled=$('save').disabled=providerBusy(editing);
    updateFreeKeyEdit();
  }
  const status=online?'运行中':error?'已停止':'启动中';
  gatewayToggle.firstElementChild.className='dot'+(online?' on':error?' bad':'');
  motion.text($('stateText'),status);
  gatewayToggle.setAttribute('aria-label','网关'+status+'，API 地址');
  motion.text($('shortURL'),online?state.baseURL:error?'网关已停止':'等待启动…');
  $('shortCopy').title=online?'复制完整 API 地址':'网关尚未就绪';
  for (const id of ['shortCopy','copy']) $(id).disabled=!online;
  $('magpie').disabled=!online || $('magpie').hasAttribute('aria-busy');
  $('ccAccess').hidden=!online || state.localNoKey===true;
  $('ccSwitch').disabled=!online || state.localNoKey!==true || !!localChange;
  if (page==='connect') ccSwitch.refresh();
  $('localMode').disabled=!online || !!localChange;
  $('sync').disabled=!online || !!refresh;
  $('sync').title=state.refreshedAt?'上次同步 '+time(state.refreshedAt):'';
  const message=error?state.message||'网关未能启动。':settings===null?'无法读取配置，请检查配置文件、环境变量和文件权限。':
    settings?.custom && page==='cloud'?'请在 '+configLocation()+' 中修改渠道，然后重启 TF。':'';
  motion.message($('notice'),message);
  if (page==='cloud') renderProviders();
  if (page==='plugins') pluginPage.render();
  if (page==='models') renderModels();
  if (page==='groups') renderGroups();
  $('clearRequests').hidden = page!=='requests' || !online || !(state.hasRequests || state.requestHistoryWarning);
  if (page==='requests') renderRequests();
  if (page==='connect') {
    $('localRoute').hidden=!sources().some(local);
    motion.text($('url'),online?state.baseURL:'等待网关启动');
    $('localMode').hidden=state.canToggleLocalNoKey!==true;
    $('localMode').setAttribute('aria-checked',String(state.localNoKey===true));
    motion.text($('authMode'),!online?'暂不可用':localChange?'切换中…':state.localNoKey?'本机免 Key':'需要网关 Key');
    motion.text($('connectNote'),!online?'':state.localNoKey?'同机应用可直接访问。客户端若要求 Key，可填 local。请勿转发免密端口。':'使用已配置的网关 Key，导入 Magpie 后需手动填写。');
  }
}
$('copy').onclick=$('shortCopy').onclick=async({currentTarget})=>{
  try { await call('CopyBaseURL'); motion.confirm(currentTarget); notify('已复制 API 地址'); }
  catch { notify('复制失败，请检查网关状态'); }
};
$('magpie').onclick=async({currentTarget:btn})=>{
  btn.disabled=true;
  btn.setAttribute('aria-busy','true');
  try { await call('AddToMagpie'); }
  catch (error) {
    const message=typeof error==='string'?error:error?.message;
    notify(message?.startsWith('无法读取本机模型目录')?message:'无法打开 Magpie，请确认已安装或复制地址手动添加');
  } finally {
    btn.removeAttribute('aria-busy');
    btn.disabled=!ready();
  }
};
// The bridge acknowledges the command before the gateway applies it.
function finishLocal(change,message) {
  if (change!==localChange) return;
  clearTimeout(change.timeout);
  localChange=null;
  $('localMode').removeAttribute('aria-busy');
  render();
  if (message) notify(message);
}
$('localMode').onclick=async()=>{
  if (localChange || !ready()) return;
  const change=localChange={target:!state.localNoKey};
  change.timeout=setTimeout(()=>finishLocal(change,'未能确认访问方式，请检查网关状态'),5000);
  $('localMode').setAttribute('aria-busy','true');
  render();
  try {
    await call('SetLocalNoKey',change.target);
    setTimeout(()=>{if (change===localChange) poll();},100);
  } catch { finishLocal(change,'未能切换本机访问方式'); }
};
function finishRefresh() {
  clearTimeout(refresh.timeout);
  refresh=null;
  $('sync').removeAttribute('aria-busy');
  motion.text($('sync').lastElementChild,'同步模型');
  $('sync').disabled=!ready();
}
$('sync').onclick=async()=>{
  if (refresh || !ready()) return;
  readModelChecks();
  const request=refresh={start:state.refreshedAt};
  $('sync').setAttribute('aria-busy','true');
  motion.text($('sync').lastElementChild,'同步中…');
  $('sync').disabled=true;
  request.timeout=setTimeout(()=>{finishRefresh();notify('同步耗时较长，稍后可重新尝试')},30000);
  try {await call('Refresh');}
  catch {if (refresh===request) {finishRefresh();notify('无法发起同步');}}
};
async function readSettings(redraw=true) {
  try {settings=await call('ProviderSettings');}
  catch {settings=null;}
  if (redraw) render();
}
let last='', readingSavedSettings=false, nextCooldown=Infinity;
async function poll(afterSave=false) {
  // A saved credential and its acknowledged gateway snapshot must render together.
  if (readingSavedSettings) return;
  readingSavedSettings=afterSave;
  const seq=++latestPoll;
  try {
    if (afterSave) await readSettings(false);
    const data=await call('Snapshot');
    if(seq!==latestPoll) return;
    for (const [id,retry] of retries) {
      const s=data.sources?.find(source=>source.provider===id);
      if (s?.refreshError && s.retryCount===retry.count) continue;
      clearTimeout(retry.timeout);
      retries.delete(id);
      if (s) notify(lookup(id).name+' '+(s.refreshError || '同步成功'));
    }
    if (refresh && (data.status!=='ready' || data.refreshedAt!==refresh.start)) {
      finishRefresh();
      const failed=data.sources?.filter(s=>s.refreshError).length;
      notify(data.status!=='ready'?'网关已断开，同步中断':failed?'同步完成，'+failed+' 个渠道未能刷新':'模型已同步');
    }
    const key=JSON.stringify(data);
    if(afterSave || key!==last || Date.now()>=nextCooldown) {
      last=key;
      const now=Date.now();
      applyPriceStatus(data,now);
      state=data;
      nextCooldown=Infinity;
      for (const s of sources()) {
        for (const entry of [s,...Object.values(s.modelQuotas??{})]) {
          if (entry.cooldownUntil>now) nextCooldown=Math.min(nextCooldown,entry.cooldownUntil);
        }
      }
      if (localChange && (!ready() || !state.canToggleLocalNoKey || !!state.localNoKey===localChange.target)) {
        finishLocal(localChange,ready() && state.canToggleLocalNoKey?'':'网关状态已变化，请确认访问方式');
      } else render();
    } else if (page==='requests') renderRequests(); // Refresh local calendar boundaries at midnight.
  } catch {
    if(seq!==latestPoll) return;
    last='';
    motion.message($('notice'),'连接本地网关失败，正在重试…');
  } finally {
    if (afterSave) readingSavedSettings=false;
  }
}
const drawDirectory=setupDirectory();
readModelChecks();
render();
readSettings();
poll();
setInterval(poll,1000);
