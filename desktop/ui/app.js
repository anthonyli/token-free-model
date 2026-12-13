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
  openrouter: {name:'OpenRouter',mark:'openrouter-color',text:'自动筛选免费聊天模型',
    hint:'填入 OpenRouter 的 API Key，自动同步标记免费且价格为零的聊天模型。'},
  kilo: {name:'Kilo',mark:'kilocode',text:'免 Key 试用，仅本次运行有效',mono:true,
    hint:'启用后，自动路由可能把对话发给 Kilo。部分模型会保留输入和输出，请勿发送敏感内容。'},
  nvidia: {name:'NVIDIA Build',mark:'nvidia-color',text:'试用额度，仅限测试和评估',
    hint:'将从 NVIDIA 目录中匹配内置试用模型。试用额度以账号为准。',
    consent:'我仅用于内部测试和评估，不会提交个人信息或机密数据。'},
  agnes: {name:'Agnes AI',mark:'agnesai',text:'自动匹配账号可用的预设模型',mono:true,
    hint:'使用 Agnes 平台的密钥。网关会匹配预设模型，价格和免费额度请在平台确认。'},
  gemini: {name:'Gemini',mark:'gemini-color',text:'Google AI Studio 免费层',
    hint:'只填写当前账号享有免费额度的聊天模型。免费层的输入输出可能用于改进产品。'},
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
const lookup = id => Object.hasOwn(channels,id) ? channels[id] : { name:id };
const local = s => ['local','ollama','lmstudio'].includes(s.kind);
const time = ms => new Date(ms).toLocaleTimeString('zh-CN',{hour12:false});
const pages = {
  cloud: ['免费渠道','添加多个渠道后，额度用完会自动切换。'],
  local: ['本地模型','启动本地服务并加载模型后，点击「同步模型」即可接入。'],
  models: ['模型目录','按输出类型浏览。标为「仅目录」的模型只供查看，不会参与自动切换。'],
  connect: ['应用接入','在支持 OpenAI 兼容接口的应用中填写以下地址和模型名。'],
};
function mark(id) {
  const {mark:asset,mono} = lookup(id);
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
let toastTimer, refreshStart, refreshTimeout, latestPoll=0;
const ready = () => state.status==='ready';
const sources = () => state.sources ?? [];
const findSource = id => sources().find(s=>s.provider===id);
const info = id => settings?.providers?.[id] ?? {};
function notify(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(()=>$('toast').hidden=true,3200);
}

// MyGo changes the app appearance, so the title bar, media queries and
// wordmark all follow the same setting. Serialize rapid keyboard selections.
const themes = document.querySelectorAll('input[name=theme]');
let selectedTheme = 'system';
let requestedTheme;
let themeChange = call('Theme').then(mode=>{
  const current = Array.from(themes).find(input=>input.value===mode);
  if (current) {
    selectedTheme = mode;
    if (!requestedTheme) current.checked = true;
  }
}).catch(()=>notify('无法读取主题设置'));
for (const input of themes) {
  input.addEventListener('change',()=>{
    const mode = input.value;
    requestedTheme = mode;
    themeChange = themeChange.then(async()=>{
      try {
        await call('SetTheme',mode);
        selectedTheme = mode;
      } catch {
        notify('主题切换失败，请检查本机配置目录权限');
      }
      if (requestedTheme === mode) {
        for (const choice of themes) choice.checked = choice.value===selectedTheme;
      }
    });
  });
}

function problem(s) {
  if (s.refreshError) return local(s)?'未连接':'同步失败';
  if (s.catalogOnly) return '未启用';
  if (s.quota && !s.quota.allowed) return ({expired:'已过期',unavailable:'计数不可用'})[s.quota.reason] || '额度已用完';
  if (s.cooldownUntil>Date.now()) return '冷却至 '+time(s.cooldownUntil);
  if (!s.enabledModels.length) return '暂无聊天模型';
  return '';
}
function budget(s) {
  const labels={dailyRequests:'今日',monthlyRequests:'本月',totalRequests:'累计'};
  const parts=Object.entries(s?.quota?.remaining||{}).map(([k,v])=>labels[k]+'剩余 '+v+' 次');
  if(s?.quota?.expiresAt) parts.push('到期 '+new Date(s.quota.expiresAt).toLocaleString('zh-CN'));
  return parts.join(' · ');
}
function go(target) {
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
  $('sync').hidden = page==='connect';
  $('main').scrollTop = 0;
  render();
}
for (const btn of document.querySelectorAll('nav button')) btn.onclick=()=>{
  if (btn.dataset.page==='models') viewModels('');
  else go(btn.dataset.page);
};
$('state').onclick=()=>go('connect');
function group(container,title,sub,ids) {
  if (!ids.length) return;
  const header=element('div','','groupTitle');
  header.append(element('h2',title));
  if (sub) header.append(element('small',sub));
  const panel=element('div','','panel');
  for(const id of ids) panel.append(providerRow(id));
  container.append(header,panel);
}
const retries=new Map();
async function retryProvider(s) {
  const id=s.provider;
  if (retries.has(id) || !ready()) return;
  const retry={count:s.retryCount};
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
  const pending=retries.has(s.provider);
  const btn=button(pending?'同步中…':problem(s),'avail warn retry',()=>retryProvider(s));
  btn.prepend(element('i','','dot bad'));
  btn.append(icon('refresh'));
  if (!pending) btn.append('重试');
  btn.disabled=pending;
  btn.setAttribute('aria-busy',String(pending));
  btn.setAttribute('aria-label',(pending?'正在同步':'重试同步 ')+lookup(s.provider).name);
  btn.title=pending?'正在同步模型':s.refreshError;
  return btn;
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
  if (configured && s && !s.catalogOnly) {
    const status=problem(s);
    if (s.refreshError) desc.append(retryButton(s));
    else {
      const label=element('span','','avail'+(status?' warn':''));
      const text=status || (local(s)?'已连接':'已启用');
      label.append(element('i','','dot '+(status?'bad':'on')),text);
      desc.append(label);
    }
    if (!detail && s.modelTypes?.length) {
      const link=button(s.enabledModels.length+' 个模型','modelLink',()=>viewModels(id),'right');
      link.setAttribute('aria-label','查看 '+provider.name+' 的模型');
      actions.append(link);
    }
    const note=budget(s) || (detail? s.refreshError : '');
    if (note) desc.append(element('span',note,'secondary'));
    if (detail && s.enabledModels.length) desc.append(' · '+s.enabledModels.length+' 个已启用');
  } else {
    desc.textContent = account.managed ? (state.status==='starting'?'正在同步…':'已保存，等待同步') : provider.text || '未启用';
    if (account.external && !account.enabled && !configured) desc.textContent='外部配置未完整启用';
  }
  if (id==='kilo' && state.sessionKilo && !settings?.custom) {
    actions.append(button(configured?'停用':'本次启用','button'+(configured?'':' get'),()=>openEditor(id)));
  } else if (editable(id) && !locked) {
    if (!account.managed) {
      const apply=button('申请 Key','external',()=>applyKey(id),'open');
      apply.setAttribute('aria-label','申请 '+provider.name+' Key');
      actions.append(apply);
    }
    const edit=button(account.managed?'管理':capped.includes(id)?'配置':'填入 Key','button'+(account.managed?'':' get'),()=>openEditor(id));
    edit.setAttribute('aria-label',provider.name+' '+edit.textContent);
    edit.disabled=!settings;
    actions.append(edit);
  } else if (s && local(s)) {
    if (!detail && !s.modelTypes?.length) actions.append(element('small','等待服务启动'));
  } else if (locked && account.managed) {
    actions.append(button('移除桌面配置','button',()=>openEditor(id,true)));
  } else {
    const configuredBy=locked || s?.plugin || id==='kilo' && s && !s.catalogOnly;
    const status=element('small',configuredBy?'外部配置':'未开放');
    status.title=settings?.custom?'请修改 GATEWAY_CONFIG 指定的文件':'请在 .env 或环境变量中修改该渠道，重启后生效';
    actions.append(status);
  }
  if (s?.refreshError && !s.catalogOnly) row.title=s.refreshError;
  if (!detail && locked && s?.catalogOnly && s.modelTypes?.length) {
    actions.prepend(button('查看目录','modelLink',()=>viewModels(id),'right'));
  }
  return row;
}
function renderProviders() {
  const panel=$(page+'Page');
  panel.replaceChildren();
  if (page==='local') {
    const found=sources().filter(local).map(s=>s.provider);
    group(panel,'本机推理服务','',found);
    if(!found.length) panel.append(element('p',ready()?'当前没有启用本地来源。':'等待网关启动…','empty'));
    const help=element('div','','panel inset');
    help.append(element('p','Ollama 默认探测 11434 端口，LM Studio 默认探测 1234 端口。其他兼容服务可在 .env 中设置 LOCAL_BASE_URL。'));
    panel.append(element('h2','如何连接','localHelp'),help);
    return;
  }
  if (settings?.custom) {
    const ids=sources().filter(s=>!local(s)).map(s=>s.provider);
    group(panel,'自定义配置','由 GATEWAY_CONFIG 管理',ids);
    const unused=Object.keys(settings.providers).filter(id=>info(id).managed && !ids.includes(id));
    group(panel,'已保存的桌面配置','当前未使用',unused);
    return;
  }
  const first = quick.filter(id=>id!=='kilo'||!ready()||findSource('kilo'));
  group(panel,'快速接入','',first);
  group(panel,'平台免费额度','需指定模型和每日请求上限',capped);
  const extra=sources().filter(s=>!local(s)&&!quick.includes(s.provider)&&!capped.includes(s.provider));
  group(panel,'其他来源','',extra.map(s=>s.provider));
}
const outputs={text:'文本',image:'图片',video:'视频',audio:'音频',embedding:'向量',rerank:'重排',unknown:'未分类'};
const inputs={image:'可识图',video:'视频输入',audio:'音频输入'};
let outputFilter='', providerFilter='', modelLimit=60;
function viewModels(id) {
  providerFilter=id;
  outputFilter='';
  modelLimit=60;
  $('query').value='';
  $('onlyEnabled').checked=false;
  go('models');
}
function modelRows(source){
  const enabled=new Set(source.enabledModels),candidates=new Set(source.catalogModels);
  const info=new Map((source.modelTypes??[]).map(m=>[m.id,m]));
  return Array.from(new Set([...enabled,...candidates,...info.keys()]),id=>{
    const m=info.get(id);
    const types=Object.keys(outputs).filter(key=>m?.outputs?.includes(key));
    if(!types.length)types.push('unknown');
    const features=Object.keys(inputs).filter(key=>m?.inputs?.includes(key)).map(key=>inputs[key]);
    const chat=types.includes('text')||types.includes('unknown');
    const active=chat&&!source.catalogOnly&&enabled.has(id);
    return {source,id,types,features,active,candidate:!active&&chat&&candidates.has(id)};
  });
}

function renderModels() {
  const picker=$('provider');
  const choices=[new Option('全部渠道',''),...sources().map(s=>new Option(lookup(s.provider).name,s.provider))];
  if (!choices.some(item=>item.value===providerFilter)) providerFilter='';
  picker.replaceChildren(...choices);
  picker.value=providerFilter;
  const source=findSource(providerFilter);
  $('channelDetail').replaceChildren(...(source?[providerRow(providerFilter,true)]:[]));
  const models=(source?[source]:sources()).flatMap(modelRows);
  const types=Object.keys(outputs).filter(key=>models.some(m=>m.types.includes(key)));
  if (!types.includes(outputFilter)) outputFilter='';
  const filters=$('filters');
  filters.replaceChildren();
  for (const key of ['',...types]) {
    const btn=button(outputs[key]||'全部','',()=>{outputFilter=key;modelLimit=60;renderModels()});
    btn.setAttribute('aria-pressed',String(key===outputFilter));
    filters.append(btn);
  }
  const phrase=$('query').value.toLowerCase().trim();
  const matches=models.filter(m=>{
    if (outputFilter && !m.types.includes(outputFilter)) return false;
    if ($('onlyEnabled').checked && !m.active) return false;
    return (m.source.provider+'/'+m.id+' '+lookup(m.source.provider).name).toLowerCase().includes(phrase);
  });
  const rows=$('rows');
  const available=matches.filter(m=>m.active && !problem(m.source)).length;
  const head=element('div','','groupTitle');
  head.append(element('h2',matches.length+' 个模型'),element('small',available+' 个已启用且未受限'));
  rows.replaceChildren(head);
  if (!matches.length) {
    rows.append(element('p',models.length?'没有匹配的模型，请更换筛选条件。':'暂无模型，先接入可用渠道或启动本地服务。','empty'));
    return;
  }
  const list=element('div','','panel');
  matches.sort((a,b)=>Number(b.active)-Number(a.active)||Number(b.candidate)-Number(a.candidate));
  for (const m of matches.slice(0,modelLimit)) {
    const row=element('div','','model');
    const {provider}=m.source;
    const labels=[m.types.map(k=>outputs[k]).join(' / '),...m.features];
    const reason=problem(m.source);
    row.append(mark(provider),element('code',provider+'/'+m.id),element('small',labels.join(' · ')));
    if (m.candidate && editable(provider) && settings && !settings.custom && !info(provider).external) {
      row.append(button('填入 Key','modelLink',()=>openEditor(provider),'right'));
    } else if (m.candidate && provider==='kilo' && state.sessionKilo) {
      row.append(button('本次启用','modelLink',()=>openEditor(provider),'right'));
    } else {
      row.append(m.active && m.source.refreshError ? retryButton(m.source) :
        element('span',m.active?(reason||'已启用'):m.candidate?'未启用':'仅目录',m.active?(reason?'warn':'avail'):'secondary'));
    }
    list.append(row);
  }
  rows.append(list);
  if (matches.length>modelLimit) {
    rows.append(button('显示更多（还有 '+(matches.length-modelLimit)+' 个）','more',()=>{
      modelLimit+=60;
      renderModels();
    }));
  }
}
$('query').oninput=$('onlyEnabled').onchange=()=>{modelLimit=60;renderModels()};
$('provider').onchange=()=>{providerFilter=$('provider').value;outputFilter='';modelLimit=60;renderModels()};

const editor=$('editor');
let editing='', removing=false, saving=false;
async function applyKey(id) {
  try { await call('OpenProvider',id); }
  catch {
    if (editor.open) formError('无法打开申请页面，请检查默认浏览器。');
    else notify('无法打开申请页面，请检查默认浏览器。');
  }
}
function formError(message='') {
  $('formError').hidden=!message;
  $('formError').textContent=message;
}
function openEditor(id,remove=false) {
  if (saving) return;
  editing=id;
  removing=remove;
  const acc=info(id), channel=lookup(id), kilo=id==='kilo';
  const stopKilo=kilo && !findSource(id)?.catalogOnly;
  const readOnly=settings?.custom || acc.external;
  const fields=!kilo && !remove && !readOnly;
  const limited=fields && capped.includes(id);
  $('editorForm').reset();
  $('toast').hidden=true;
  formError();
  $('editTitle').textContent=(remove?'移除 ':'')+channel.name+(remove?' 的配置？':'');
  $('editMark').replaceChildren(mark(id));
  $('editHint').textContent=remove?'只移除桌面端保存的配置，不会撤销平台密钥或清除额度记录。外部配置不受影响。':
    stopKilo?'停用后，本次运行将不再向 Kilo 转发请求。':channel.hint;
  $('fields').hidden=!fields;
  $('allowance').hidden=!limited;
  $('secret').required=fields && !acc.managed;
  $('secret').placeholder=acc.managed?'留空保留已保存的 Key':'粘贴平台提供的 API Key';
  for(const field of ['modelsInput','daily']) $(field).required=limited;
  $('modelsInput').value=limited?acc.models||'':'';
  $('daily').value=limited?acc.daily||'':'';
  $('confirmLabel').hidden=!fields || !channel.consent;
  $('confirmUse').required=!$('confirmLabel').hidden;
  $('confirmText').textContent=channel.consent||'';
  $('storage').hidden=!fields;
  $('storage').textContent='密钥以明文保存在本机，仅供桌面端使用。保存后网关会短暂重启。';
  $('save').textContent=remove?'确认移除':kilo?(stopKilo?'停用 Kilo':'本次启用'):acc.managed?'保存更改':'保存并启用';
  $('save').className='button '+(remove?'danger':'primary');
  $('remove').hidden=remove || !acc.managed;
  if (!editor.open) editor.showModal();
  if (fields) $('secret').focus();
  else $('cancel').focus();
}
$('remove').onclick=()=>openEditor(editing,true);
$('getKey').onclick=()=>applyKey(editing);
$('dismiss').onclick=$('cancel').onclick=()=>editor.close();
editor.oncancel=e=>{ if (saving) e.preventDefault(); };
editor.onclose=()=>{
  $('editorForm').reset();
  editing='';
};
$('editorForm').onsubmit=async e=>{
  e.preventDefault();
  if (!editing || saving) return;
  const id=editing, kilo=id==='kilo', key=$('secret').value.trim();
  const models=$('modelsInput').value.trim(), daily=$('daily').value;
  const enableKilo=findSource('kilo')?.catalogOnly===true;
  if (!removing && !kilo) {
    if ((!key && !info(id).managed) || /[^!-~]/.test(key)) return formError('请填写不含空格或换行的 API Key。');
    if (capped.includes(id)) {
      const ids=models.split(/[,，]/).map(s=>s.trim());
      if (ids.some(m=>!m||m.length>512||/\s/.test(m)||m===key) || new Set(ids).size!==ids.length) {
        return formError('请检查模型 ID，多个模型用逗号分隔，不可重复。');
      }
      if (!/^[0-9]+$/.test(daily) || !Number.isSafeInteger(Number(daily)) || Number(daily)<1) return formError('每日上限应为正整数。');
    }
  }
  formError();
  saving=true;
  const label=$('save').textContent;
  $('save').textContent='处理中…';
  for (const node of $('editorForm').elements) node.disabled=true;
  try {
    if (kilo) await call('SetKilo',enableKilo);
    else if (removing) await call('RemoveProvider',id);
    else await call('SaveProvider',id,key,models,daily);
    $('secret').value='';
    editor.close();
    if (!kilo) await readSettings();
    await poll();
    notify(kilo?(enableKilo?'本次已启用 Kilo':'已停用 Kilo'):
      removing?'已移除桌面配置':'已保存 '+lookup(id).name+'，正在同步模型');
  } catch {
    $('secret').value='';
    formError(kilo?'未能切换 Kilo，请检查网关状态。':'无法保存更改，请确认该渠道未由 .env 管理，并检查本地配置权限。');
  } finally {
    saving=false;
    for (const node of $('editorForm').elements) node.disabled=false;
    $('save').textContent=label;
  }
};

function render() {
  const online=ready(), error=state.status==='error';
  $('state').firstElementChild.className='dot'+(online?' on':error?' bad':'');
  $('state').lastElementChild.textContent=online?'网关运行中':error?'网关已停止':'网关启动中';
  $('shortURL').textContent=online?state.baseURL.replace(/^https?:\/\//,'').replace(/\/v1\/?$/,''):'';
  for (const id of ['shortCopy','copy','magpie','localMode']) $(id).disabled=!online;
  $('sync').disabled=!online || refreshStart!==undefined;
  $('sync').title=state.refreshedAt?'上次同步 '+time(state.refreshedAt):'';
  const message=error?state.message||'网关未能启动。':settings===null?'无法读取桌面配置，请检查 .env、运行环境和文件权限。':
    settings?.custom && page==='cloud'?'当前使用自定义配置，请在 GATEWAY_CONFIG 指定的文件中管理渠道。':'';
  $('notice').hidden=!message;
  $('notice').textContent=message;
  if (page==='cloud'||page==='local') renderProviders();
  if (page==='models') renderModels();
  if (page==='connect') {
    $('url').textContent=online?state.baseURL:'等待网关启动';
    $('localMode').hidden=state.canToggleLocalNoKey!==true;
    $('localMode').setAttribute('aria-checked',String(state.localNoKey===true));
    $('authMode').textContent=!online?'暂不可用':state.localNoKey?'本机免 Key':'需要网关 Key';
    $('connectNote').textContent=!online?'':state.localNoKey?'同机应用可直接访问。客户端若要求 Key，可填 local。请勿转发免密端口。':'使用已配置的网关 Key，导入 Magpie 后需手动填写。';
    const event=state.lastEvent;
    const action={attempt:'请求中',attempt_failed:'尝试失败',completed:'已完成',quota_skipped:'跳过受限来源',stream_failed:'流式中断'};
    $('event').textContent=event?[time(event.at),action[event.type]||event.type,event.model||event.provider].join(' · '):'等待应用请求';
  }
}
$('copy').onclick=$('shortCopy').onclick=async()=>{
  try { await call('CopyBaseURL'); notify('已复制'); }
  catch { notify('复制失败，请检查网关状态'); }
};
$('magpie').onclick=async()=>{
  try { await call('AddToMagpie'); }
  catch { notify('无法打开 Magpie，请确认已安装或复制地址手动添加'); }
};
$('localMode').onclick=async()=>{
  $('localMode').disabled=true;
  try { await call('SetLocalNoKey',!state.localNoKey); }
  catch { notify('未能切换本机访问方式'); }
  finally { $('localMode').disabled=false; }
};
function finishRefresh() {
  clearTimeout(refreshTimeout);
  refreshStart=undefined;
  $('sync').removeAttribute('aria-busy');
  $('sync').lastElementChild.textContent='同步模型';
  $('sync').disabled=!ready();
}
$('sync').onclick=async()=>{
  refreshStart=state.refreshedAt;
  $('sync').setAttribute('aria-busy','true');
  $('sync').lastElementChild.textContent='同步中…';
  $('sync').disabled=true;
  refreshTimeout=setTimeout(()=>{finishRefresh();notify('同步耗时较长，稍后可重新尝试')},30000);
  try {await call('Refresh');} catch {finishRefresh();notify('无法发起同步');}
};
async function readSettings() {
  try {settings=await call('ProviderSettings');}
  catch {settings=null;}
  render();
}
let last='';
async function poll() {
  const seq=++latestPoll;
  try {
    const data=await call('Snapshot');
    if(seq!==latestPoll) return;
    for (const [id,retry] of retries) {
      const s=data.sources?.find(source=>source.provider===id);
      if (s?.refreshError && s.retryCount===retry.count) continue;
      clearTimeout(retry.timeout);
      retries.delete(id);
      if (s) notify(lookup(id).name+' '+(s.refreshError || '同步成功'));
    }
    if (refreshStart!==undefined && data.refreshedAt!==refreshStart) finishRefresh();
    const key=JSON.stringify(data);
    if(key!==last) {last=key;state=data;render();}
  } catch {
    last='';
    $('notice').hidden=false;
    $('notice').textContent='连接本地网关失败，正在重试…';
  }
}
render();
readSettings();
poll();
setInterval(poll,1000);
