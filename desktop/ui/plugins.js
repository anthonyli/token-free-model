'use strict';

const pluginPage=(()=>{
  const community='@magpie-community/opencode-';
  const common=[
    {name:community+'workbuddy-auth',version:'0.2.70',browserLogin:true,channels:[
      ['workbuddy','WorkBuddyAuthPlugin'],['workbuddy-ai','WorkBuddyAIAuthPlugin'],
    ]},
    {name:community+'cline-auth',version:'0.1.18',channels:[['cline','ClinePlugin']]},
  ];
  // Suggestions use the same package resolution and review step as discovery.
  // Opening management alone does not make any network requests.
  const picks=[
    {...common[0],displayName:'WorkBuddy',description:'分别管理国内版和国际版账号。',topics:['国内版','国际版']},
    {...common[1],displayName:'Cline',description:'使用 ClinePass 和账号下的免费模型。',topics:['设备登录','API Key']},
    {name:community+'kiro-auth',displayName:'Kiro',description:'可沿用本机 Kiro CLI 的登录状态。',topics:['CLI','API Key']},
    {name:community+'gemini-decision-auth',displayName:'Gemini Decision',description:'用独立项目管理决策模型的额度。',topics:['多模态','多密钥']},
    {name:community+'minimax-auth',displayName:'MiniMax Code',description:'查看积分余额和 M Plan 用量。',topics:['设备登录','用量']},
    {name:community+'trae-auth',displayName:'Trae',description:'使用国内版或国际版账号下的模型。',topics:['浏览器登录','实验性']},
  ].map(pkg=>({...pkg,kind:'provider',source:'community'}));
  for(const name of ['kiro','gemini','githubcopilot','cloudflare','minimax','cline','kimi','trae','qwen','workbuddy','openai','mistral']) {
    $('featureLogos').append(pluginIdentity.logo({name}));
  }
  const preset=name=>common.find(pkg=>pkg.name===name);
  const title=name=>preset(name)?.channels.map(([id])=>lookup(id).name).join(' · ') ||
    (name.startsWith(community)?name.slice(community.length).replace(/-auth$/,''):name);
  const installed=name=>data?.packages.find(item=>item.name===name);
  const saved=id=>data?.providers.find(item=>item.id===id);
  const inspectCache=new Map();
  const dialog=$('pluginDialog'),form=$('pluginForm'),body=$('pluginBody'),actions=$('pluginActions');
  const trust='第三方插件可以访问本机文件和网络，处理你的账号授权和请求内容。请只运行可信插件。';
  const status=$('pluginStatus'), add=$('addPlugin');
  const query=$('pluginQuery'), free=$('pluginFree'), refresh=$('pluginRefresh');
  const results=$('pluginResults'), catalogView=$('pluginCatalog'), library=$('pluginLibrary');
  const kind=$('pluginKind'), origin=$('pluginOrigin'), more=$('pluginMore'), warnings=$('pluginWarnings');
  const kinds={provider:'供应商',agent:'Agent',tools:'工具',page:'页面',middleware:'中间件',unknown:'类型待确认'};
  const origins={community:'Magpie 社区',npm:'第三方 npm',github:'GitHub · 未审核'};
  const pageSize=48;
  const searchIndex=new WeakMap(), cards=new Map();
  let catalog, fetching=false, catalogError='', limit=pageSize;
  let data, loading, lastView, lastSuggestions, loadError='', busy=false, login, generation=0, viewRevision=0;

  async function request(op,options={}) {
    return JSON.parse(await call('PluginAction',JSON.stringify({op,...options})));
  }
  const reason=err=>typeof err==='string' && err || err?.message || '操作失败，请重试。';

  // Loading a list must never install, import or run third-party code.
  function load() {
    ++viewRevision;
    if(loading) return loading;
    if(!ready()) return;
    loadError='';
    loading=request('list').then(value=>{
      for(const pkg of data?.packages??[]) {
        if(!value.packages.some(p=>p.name===pkg.name && p.version===pkg.version && p.spec===pkg.spec)) inspectCache.delete(pkg.name);
      }
      data=value;
    }).catch(error=>{loadError=reason(error);}).finally(()=>{
      loading=null;
      render();
    });
    render();
    return loading;
  }

  function entries(name) {
    const list=new Map();
    for(const [id,entry] of preset(name)?.channels??[]) {
      list.set(id,{id,package:name,provider:id,export:entry});
    }
    for(const info of inspectCache.get(name)??[]) {
      const base=list.get(info.provider);
      const id=base?.id || 'plugin-'+info.provider.toLowerCase();
      list.set(id,{id,package:name,provider:info.provider,export:info.export,info});
    }
    for(const account of data.providers.filter(p=>p.package===name)) {
      list.set(account.id,{...list.get(account.id),...account});
    }
    return [...list.values()];
  }

  function providerLine(account) {
    const {id,enabled,external}=account;
    const s=findSource(id), label=preset(account.package)?lookup(id).name:account.info?.name || account.provider;
    const row=element('div','','source');
    const head=element('div','','identity'), desc=element('div','','sourceDetail'), tools=element('div','','sourceActions');
    head.append(pluginIdentity.logo({name:account.provider||id,kind:'provider'}),element('strong',label));
    const active=enabled && s && !s.catalogOnly;
    const issue=active && problem(s,account.authorized?'已授权，暂无可用免费模型':undefined);
    if (active && s.refreshError) desc.append(retryButton(s));
    else if (active && !issue) {
      const text=element('span','','avail');
      text.append(element('i','','dot on'),'已启用');
      desc.append(text);
    } else {
      desc.textContent=issue || (enabled?'等待同步':saved(id)?'已停用':'未接入');
    }
    if(account.info && !active) desc.append(element('small',account.info.dynamic?'授权后同步模型':'启用后筛选免费模型','secondary'));
    const count=active && enabledModels(s).size;
    if(count) tools.append(button(count+' 个模型','modelLink',()=>viewModels(id),'right'));
    if(saved(id) && saved(id).package!==account.package) desc.textContent='此渠道 ID 已绑定其他插件';
    else if(external) desc.append(element('small','请在环境变量或 '+(envFile()||'.tfm/.env')+' 中管理','secondary'));
    else {
      const managed=saved(id);
      const edit=button(managed?'管理':'接入',managed?'button':'button primary',()=>configure(account));
      edit.setAttribute('aria-label',edit.textContent+' '+label);
      edit.disabled=providerBusy(id);
      tools.append(edit);
    }
    row.append(head,desc,tools);
    return row;
  }

  function unsupported(pkg) {
    return pkg.kind && pkg.kind!=='provider' && pkg.kind!=='unknown';
  }
  function packagePanel(pkg) {
    const panel=element('div','','panel pluginPackage'), line=element('div','','packageLine');
    const identity=element('div','','pluginName');
    const name=element('strong',pkg.displayName || title(pkg.name));
    const caption=element('div','','pluginHeading');
    caption.append(name,badge(kinds[pkg.kind]||kinds.unknown,pkg.kind));
    identity.append(caption,element('code',pkg.spec || pkg.name+'@'+pkg.version));
    line.append(pluginIdentity.logo(pkg),identity);
    if(!unsupported(pkg)) line.append(button('查看供应商','external',()=>inspect(pkg)));
    line.append(button('卸载','external',()=>uninstall(pkg)));
    panel.append(line);
    if(unsupported(pkg)) panel.append(element('p',(pkg.displayName || pkg.name)+' · '+kinds[pkg.kind]+'插件已安装，TF 暂不支持运行。','inset'));
    panel.dataset.package=pkg.name;
    panel.dataset.key=JSON.stringify(pkg);
    return panel;
  }

  // Preserve the other channels and keyboard focus while a single catalog syncs.
  function updatePackage(panel,name) {
    const providers=entries(name);
    const rows=new Map(Array.from(panel.querySelectorAll('.source'),row=>[row.dataset.id,row]));
    for(const [id,row] of rows) if(!providers.some(p=>p.id===id)) row.remove();
    if(!providers.length) {
      if(!panel.querySelector('p')) panel.append(element('p','点击「查看供应商」读取插件提供的渠道。','inset'));
      return;
    }
    panel.querySelector('p')?.remove();
    providers.forEach((account,index)=>{
      const {id}=account;
      const key=JSON.stringify([account,saved(id),providerKey(id)]);
      let row=rows.get(id);
      if(!row || rowKeys.get(row)!==key) {
        const next=providerLine(account);
        next.dataset.id=id;
        rowKeys.set(next,key);
        const focus=row?.contains(document.activeElement) && document.activeElement.classList[0];
        row?.replaceWith(next);
        if(focus) next.querySelector('button.'+focus+':enabled')?.focus({preventScroll:true});
        if(row) motion.change(next.querySelector('.sourceDetail'));
        row=next;
      }
      const existing=panel.children[index+1];
      if(row!==existing) panel.insertBefore(row,existing??null);
    });
  }

  function installState(pkg) {
    const current=pkg.source==='github'
      ? data.packages.find(p=>p.spec?.split('#')[0].toLowerCase()===pkg.name.toLowerCase())
      : installed(pkg.name);
    const same=current && (!pkg.version || current.version===pkg.version);
    return {label:same?'已安装':current?'更换版本':'安装',disabled:!!same};
  }
  function installButton(pkg) {
    const {label,disabled}=installState(pkg);
    const install=button(label,'button',()=>prepareInstall(pkg));
    if(label==='更换版本') install.classList.add('replaceVersion');
    install.type='button';
    install.disabled=disabled;
    install.setAttribute('aria-label',label+' '+(pkg.displayName || title(pkg.name)));
    return install;
  }

  function badge(text,tone='') {
    return element('span',text,'pluginTag '+tone);
  }
  function pluginTags(pkg,compact=false) {
    const tags=element('div','','pluginTags');
    if (!compact) tags.append(badge(kinds[pkg.kind]||kinds.unknown,pkg.kind));
    if(unsupported(pkg)) tags.append(badge('暂不支持运行','unsupported'));
    else if(pkg.kind==='unknown') tags.append(badge('兼容性待确认','unsupported'));
    if(pkg.trial) tags.append(badge(pkg.trial,'trial'));
    else if(pkg.isFree) tags.append(badge('免费 / 试用','trial'));
    const labels=compact?pkg.topics:pluginIdentity.labels(pkg);
    for (const label of labels) {
      if(tags.childElementCount>=(compact?2:3)) break;
      if(!pkg.displayName?.toLowerCase().includes(label.toLowerCase())) tags.append(badge(label));
    }
    return tags;
  }

  function installLine(pkg) {
    const row=element('article','','pluginPick');
    const text=element('div','','pluginName');
    const label=element('strong',pkg.displayName);
    label.title=pkg.name+(pkg.version?'@'+pkg.version:'');
    text.append(label,element('p',pkg.description),pluginTags(pkg,true));
    row.append(pluginIdentity.logo(pkg),text,installButton(pkg));
    return row;
  }

  function catalogCard(pkg,highlight) {
    function field(tag,text) {
      if(!highlight) return element(tag,text);
      const node=element(tag);
      text.split(highlight).forEach((part,i)=>node.append(i%2?element('mark',part):part));
      return node;
    }
    const card=element('article','','pluginCard');
    const details=element('details'), summary=element('summary');
    const name=pkg.displayName || title(pkg.name);
    const label=field('strong',name);
    label.title=pkg.name;
    const line=element('span','','pluginHeading');
    line.append(label,icon('right'));
    const source=element('span','','pluginByline');
    // Always expose the actual source, including the unreviewed GitHub warning.
    source.append(element('span',origins[pkg.source]));
    if(pkg.repo && pkg.source!=='community') source.append(field('span',pkg.repo.split('/')[0]));
    if(pkg.version) source.append(element('span','v'+pkg.version));
    summary.append(line,source);
    const desc=field('span',pkg.description || pkg.name);
    desc.className='pluginDescription';
    summary.append(desc);
    const meta=element('div','','pluginMeta');
    meta.append(element('code',pkg.name));
    if(pkg.repo && !pkg.name.endsWith(pkg.repo)) meta.append(element('small',pkg.repo));
    const keywords=(pkg.keywords??[]).map(k=>'#'+k).join(' ');
    if(keywords) meta.append(field('small',keywords));
    details.append(summary,meta);
    details.ontoggle=()=>{if(details.open) motion.change(meta);};
    const copy=element('div','','pluginName');
    copy.append(details,pluginTags(pkg));
    card.append(pluginIdentity.logo(pkg),copy,installButton(pkg));
    return card;
  }

  // Keep previously displayed cards and their focus across pagination and refreshes.
  function focusCard(card,preventScroll=false,previous) {
    const target=previous?.matches('button') && card.querySelector('button:enabled') || card.querySelector('summary');
    target.focus({preventScroll});
  }
  function updateCards(items,highlight) {
    const visible=new Set(items.map(pkg=>pkg.name));
    const active=document.activeElement, activeCard=active?.closest('.pluginCard');
    let focused;
    for(const [name,card] of cards) {
      if(card===activeCard) focused=name;
      if(visible.has(name)) continue;
      card.remove();
      cards.delete(name);
    }
    items.forEach((pkg,index)=>{
      const key=JSON.stringify([pkg,highlight?.source,installState(pkg)]);
      let card=cards.get(pkg.name);
      if(!card || rowKeys.get(card)!==key) {
        const next=catalogCard(pkg,highlight);
        if(card?.querySelector('details').open) next.querySelector('details').open=true;
        card?.replaceWith(next);
        cards.set(pkg.name,next);
        rowKeys.set(next,key);
        card=next;
      }
      const existing=results.children[index];
      if(existing!==card) results.insertBefore(card,existing??null);
    });
    if(focused && document.activeElement!==active) {
      if(cards.has(focused)) focusCard(cards.get(focused),true,active);
      else refresh.focus({preventScroll:true});
    }
  }

  function renderCatalog() {
    if(catalogView.hidden) return;
    refresh.disabled=fetching;
    refresh.setAttribute('aria-busy',String(fetching));
    const count=$('pluginCount');
    if(!catalog) {
      motion.text(count,fetching?'正在读取插件目录…':'');
      more.hidden=true;
    } else {
      const words=query.value.toLowerCase().split(/\s+/).filter(Boolean);
      const freeOnly=free.getAttribute('aria-pressed')==='true' || words.includes('free') || words.includes('免费');
      const terms=words.filter(word=>word!=='free' && word!=='免费');
      const matches=catalog.filter(pkg=>{
        if(kind.value && kind.value!==pkg.kind || origin.value && origin.value!==pkg.source) return false;
        if(freeOnly && !pkg.isFree) return false;
        if(!terms.length) return true;
        if(!searchIndex.has(pkg)) {
          const tags=(pkg.keywords??[]).map(k=>'#'+k);
          searchIndex.set(pkg,[title(pkg.name),pkg.name,pkg.displayName,pkg.description,pkg.searchText,pkg.trial,pkg.repo,kinds[pkg.kind],...pluginIdentity.labels(pkg),...tags].join(' ').toLowerCase());
        }
        return terms.every(term=>searchIndex.get(pkg).includes(term));
      });
      // Only compatible providers can run in TF. Keep the registry's order
      // within each group and retain every category in the results.
      if(!kind.value) matches.sort((a,b)=>Number(b.kind==='provider')-Number(a.kind==='provider'));
      motion.text(count,matches.length.toLocaleString('zh-CN')+' 个插件'+(fetching?' · 刷新中…':'')+(freeOnly?' · 含试用，费用以账号为准':''));
      const highlights=terms;
      const escaped=highlights.map(word=>word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
      const highlight=escaped.length?new RegExp('('+escaped.join('|')+')','i'):null;
      const empty=results.firstElementChild?.classList.contains('empty') && results.firstElementChild;
      const filtered=!!(highlight || freeOnly || kind.value || origin.value);
      if(empty && (matches.length || filtered!==!!empty.querySelector('button'))) empty.remove();
      updateCards(matches.slice(0,limit),highlight);
      more.hidden=matches.length<=limit;
      if(!more.hidden) motion.text(more,'显示更多（还有 '+(matches.length-limit)+' 个）');
      if(!matches.length && !results.firstChild) {
        const message=element('div','','empty');
        message.append(element('p',filtered?'没有匹配的插件':'暂未找到插件'));
        if(filtered) message.append(button('清除筛选','external',()=>{clearFilters();renderCatalog();query.focus();}));
        results.append(message);
        motion.change(message);
      }
    }
    if((warnings.firstElementChild?.textContent??'')!==catalogError) {
      warnings.hidden=!catalogError;
      warnings.replaceChildren();
      if(catalogError) {
        warnings.append(element('span',catalogError),' ',button('重试','external',fetchCatalog));
      }
    }
  }

  // Show the packaged directory before refreshing. Search terms never leave this page.
  async function fetchCatalog() {
    if(fetching) return;
    const restore=refresh===document.activeElement || warnings.contains(document.activeElement);
    fetching=true;
    catalogError='';
    renderCatalog();
    try {
      if(!catalog) {
        catalog=(await request('discover',{offline:true})).packages;
        renderCatalog();
      }
      const result=await request('discover');
      catalog=result.packages;
      catalogError=result.warnings.join(' ');
    }
    catch(error) { catalogError=reason(error)+(catalog?' 正在显示上次读取的目录。':''); }
    finally {
      fetching=false;
      renderCatalog();
      if(restore && document.activeElement===document.body && page==='plugins' && !catalogView.hidden) refresh.focus({preventScroll:true});
    }
  }
  function clearFilters() {
    query.value='';
    kind.value=origin.value='';
    limit=pageSize;
    free.setAttribute('aria-pressed','false');
  }
  function browse(discover) {
    ++viewRevision;
    const switching=catalogView.hidden===discover;
    limit=pageSize;
    library.hidden=discover;
    catalogView.hidden=!discover;
    $('myPlugins').setAttribute('aria-pressed',String(!discover));
    $('discoverPlugins').setAttribute('aria-pressed',String(discover));
    if(!discover) clearFilters();
    else if(!catalog && !catalogError && !fetching) fetchCatalog();
    else renderCatalog();
    if(switching) {
      motion.select($('pluginTools').querySelector('.filters'));
      motion.change(discover?catalogView:library);
    }
  }
  function discover(freeOnly=false) {
    clearFilters();
    if(freeOnly) {
      kind.value='provider';
      free.setAttribute('aria-pressed','true');
    }
    browse(true);
    $('main').scrollTop=0;
    $('discoverPlugins').focus({preventScroll:true});
  }
  $('exploreFree').onclick=()=>discover(true);
  $('myPlugins').onclick=()=>browse(false);
  $('discoverPlugins').onclick=()=>{if(catalogView.hidden) browse(true);};
  refresh.onclick=fetchCatalog;
  more.onclick=event=>{
    const first=limit;
    const keyboard=!event.detail && document.activeElement===more;
    limit+=pageSize;
    renderCatalog();
    if(keyboard) focusCard(results.children[first]);
  };
  kind.onchange=origin.onchange=()=>browse(true);
  query.addEventListener('compositionend',()=>browse(true));
  query.oninput=event=>{if(!event.isComposing) browse(true);};
  free.onclick=()=>{
    free.setAttribute('aria-pressed',String(free.getAttribute('aria-pressed')!=='true'));
    browse(true);
  };

  function render() {
    if(page!=='plugins') return;
    if(ready() && !data && !loading && !loadError) return load();
    const configured=sources().filter(s=>s.plugin).map(s=>providerKey(s.provider));
    const key=JSON.stringify([ready(),settings?.custom,loadError,!!loading,data,configured]);
    if(key===lastView) return;
    lastView=key;
    const current=$('installedPlugins'),suggested=$('suggestedPlugins');
    const locked=data?.readOnly || settings?.custom;
    add.disabled=!!loading || !!loadError || !data || locked || !ready();
    const browser=$('pluginBrowser');
    const wasHidden=browser.hidden;
    browser.hidden=!!loadError || !data || locked || !ready();
    browser.setAttribute('aria-busy',String(!!loading));
    status.replaceChildren();
    if(locked) status.append(element('p','插件由 '+configLocation()+' 管理，请在该文件中修改并重启 TF。','note'));
    else if(loadError) status.append(element('p',loadError,'warn'),button('重试','button',load,'refresh'));
    else if(!ready() || !data) status.append(element('p',ready()?'正在读取插件…':state.status==='error'?'网关已停止，暂时无法管理插件。':'等待网关启动…'));
    if(add.disabled) {
      if(!loading || locked) { current.replaceChildren(); suggested.replaceChildren(); lastSuggestions=null; }
      return;
    }
    if(wasHidden) motion.change(browser);
    $('installedCount').hidden=!data.packages.length;
    motion.text($('installedCount'),data.packages.length);
    $('pluginFeature').hidden=!!data.packages.length || !!data.providers.length;
    if(!data.packages.length) current.replaceChildren();
    else {
      if(!current.firstChild) current.append(element('h2','已安装'));
      const panels=new Map();
      for(const panel of current.querySelectorAll('.pluginPackage')) {
        const name=panel.dataset.package;
        if(JSON.stringify(installed(name))===panel.dataset.key) panels.set(name,panel);
        else panel.remove();
      }
      data.packages.forEach((pkg,index)=>{
        const panel=panels.get(pkg.name)??packagePanel(pkg);
        if(!unsupported(pkg)) updatePackage(panel,pkg.name);
        const existing=current.children[index+1];
        if(panel!==existing) current.insertBefore(panel,existing??null);
      });
    }
    renderCatalog();
    const options=picks.filter(pkg=>!installed(pkg.name));
    const missing=data.providers.filter(p=>!installed(p.package) && !p.external);
    const suggestions=JSON.stringify([options,missing,missing.map(p=>providerKey(p.id))]);
    if(suggestions===lastSuggestions) return;
    lastSuggestions=suggestions;
    suggested.replaceChildren();
    if(options.length) {
      const heading=element('div','','groupTitle');
      heading.append(element('h2','常用供应商'),button('浏览全部插件','modelLink',()=>discover(),'right'));
      const panel=element('div','','pluginPicks');
      panel.append(...options.map(installLine));
      suggested.append(heading,panel);
    }
    if(missing.length) {
      const panel=element('div','','panel');
      panel.append(...missing.map(providerLine));
      suggested.append(element('h2','未安装的插件配置'),panel);
    }

  }

  async function manage(source) {
    browse(false);
    go('plugins');
    const revision=viewRevision, current=generation;
    await loading;
    if(revision!==viewRevision || current!==generation || page!=='plugins' || add.disabled || document.querySelector('dialog[open]')) return;
    const account=saved(source.provider);
    if(account && !account.external) configure(account);
  }

  function showError(message='') {
    motion.message($('pluginError'),message);
  }
  function control(text,fn,style='button') {
    const btn=button(text,style,fn);
    btn.type='button';
    return btn;
  }
  function show(name,submit,fn,style='primary') {
    ++generation;
    busy=false;
    showError();
    $('pluginTitle').textContent=name;
    $('pluginClose').disabled=false;
    body.replaceChildren();
    actions.replaceChildren(control('取消',dismiss));
    form.onsubmit=e=>{e.preventDefault();if(submit && fn) run(fn);};
    if(submit) actions.append(Object.assign(element('button',submit,'button '+style),{type:'submit'}));
    motion.open(dialog);
    $('pluginTitle').focus();
  }
  function dismiss() {
    if(busy && !login) return;
    ++generation;
    if(login) request('cancel',{id:login}).catch(()=>notify('未能取消授权，请稍后重试。'));
    login=null;
    busy=false;
    // Keep the geometry during the exit, but release secrets and handlers now.
    for(const input of body.querySelectorAll('input')) input.value='';
    for(const node of form.elements) {
      if(node!==$('pluginClose')) node.onclick=node.oninput=node.onchange=null;
    }
    form.onsubmit=null;
    motion.close(dialog);
  }
  $('pluginClose').onclick=dismiss;
  dialog.oncancel=e=>{e.preventDefault();dismiss();};
  async function run(task,trigger=actions.lastElementChild,pending=login?'等待授权…':'处理中…') {
    if(busy) return;
    const current=generation;
    busy=true;
    showError();
    const focus=document.activeElement;
    const controls=Array.from(form.elements).filter(n=>!n.disabled);
    for(const node of controls) node.disabled=true;
    const label=trigger.textContent;
    if(login) {
      $('pluginClose').disabled=false;
      actions.firstElementChild.disabled=false;
    }
    trigger.setAttribute('aria-busy','true');
    motion.text(trigger,pending);
    try { await task(); }
    catch(error) { if(current===generation) showError(reason(error)); }
    finally {
      if(current===generation) {
        busy=false;
        trigger.removeAttribute('aria-busy');
        motion.text(trigger,label);
        for(const node of controls) node.disabled=false;
        if(form.contains(focus) && !form.contains(document.activeElement)) focus.focus({preventScroll:true});
      }
    }
  }
  async function changed(message) {
    busy=false;
    dismiss();
    notify(message);
    if(loading) await loading;
    await Promise.all([poll(),load()]);
  }
  async function prepareInstall(pkg) {
    const spec=pkg.source==='github' || !pkg.version ? pkg.name : pkg.name+'@'+pkg.version;
    show('确认插件来源');
    const current=generation;
    body.append(element('code',spec),element('p','正在确认插件版本和来源…'));
    try {
      const target=await request('resolve',{spec});
      if(current!==generation) return;
      confirmInstall({...pkg,...target});
    } catch(error) {
      if(current!==generation) return;
      body.lastElementChild.remove();
      showError(reason(error));
      actions.append(control('重试',()=>prepareInstall(pkg)));
    }
  }
  function confirmInstall(pkg) {
    const {spec,name,version}=pkg;
    show('安装插件','确认安装',async()=>{
      await request('install',{spec,name,version,originalName:pkg.originalName});
      inspectCache.delete(name);
      await changed(unsupported(pkg)?'已安装，TF 暂不支持运行此类型':'已安装，可在「插件管理」中查看');
    });
    const github=spec.startsWith('github:');
    const identity=element('div','','pluginReview');
    const info=element('div','','pluginName');
    info.append(element('strong',pkg.displayName||title(pkg.name)),element('code',spec));
    identity.append(pluginIdentity.logo(pkg),info);
    body.append(identity);
    if(github) body.append(element('p','GitHub 未审核仓库 · '+(pkg.originalName || name)+'@'+version));
    else if(pkg.repo) body.append(element('p','npm · '+pkg.repo));
    if(unsupported(pkg)) body.append(element('p',kinds[pkg.kind]+'插件仅可安装和卸载，TF 暂不支持运行。','note'));
    else if(pkg.kind==='provider') body.append(element('p','安装后可检查供应商接口，兼容性需单独确认。'));
    else body.append(element('p','插件类型待确认，TF 仅能运行兼容的供应商。'));
    if(pkg.trial) body.append(element('p','Quick 个人'+pkg.trial+'。官方 API 仅限企业账号。第三方插件能否使用试用额度取决于实际授权。'));
    body.append(element('p',trust));
  }
  function uninstall(pkg) {
    show('卸载插件','确认卸载',async()=>{
      await request('remove',{package:pkg.name});
      inspectCache.delete(pkg.name);
      await changed('已卸载插件');
    },'danger');
    body.append(element('code',pkg.spec || pkg.name),element('p','请先停用使用该插件的渠道。卸载后仍保留本地配置和账号授权。'));
  }
  function inspect(pkg) {
    show('查看供应商','加载插件',async()=>{
      const providers=await request('inspect',{package:pkg.name});
      inspectCache.set(pkg.name,providers);
      busy=false;
      dismiss();
      lastView='';
      render();
      if(!providers.length) notify('未找到兼容的供应商');
    });
    body.append(element('code',pkg.name),element('p','将运行插件以读取供应商和授权方式。'+trust));
  }
  add.onclick=()=>{
    const input=element('input');
    input.type='search';
    input.placeholder='插件名、npm 包或 GitHub 仓库';
    input.setAttribute('aria-label',input.placeholder);
    input.maxLength=260;
    input.spellcheck=false;
    const direct=()=>input.value.trim().startsWith('github:') || input.value.trim().lastIndexOf('@')>0;
    show('添加插件','搜索',()=>{
      const keyword=input.value.trim();
      if(direct()) return prepareInstall({name:keyword});
      busy=false;
      dismiss();
      query.value=keyword;
      browse(true);
      query.focus();
    });
    input.oninput=()=>{
      motion.text(actions.lastElementChild,direct()?'下一步':'搜索');
      showError();
    };
    const hint=element('p');
    hint.id='pluginSpecHint';
    hint.append('支持 ',element('code','包名@版本'),' 和 ',element('code','github:作者/仓库'),'。安装前可核对版本或提交。');
    input.setAttribute('aria-describedby',hint.id);
    body.append(input,hint);
    input.focus();
  };

  function removeAccount({id},logout) {
    show(logout?'退出授权并停用？':'删除插件配置？',logout?'退出授权':'确认删除',async()=>{
      await request(logout?'logout':'delete',{id});
      await changed(logout?'已退出授权并停用':'已删除本地配置');
    },'danger');
    body.append(element('code',id),element('p',logout?
      '停用此渠道，清除 TF 保存的密钥和授权。插件自己的会话及平台授权需另行管理。':
      '停用此渠道，删除本地配置和 Key。插件登录授权会保留，如需清除请先退出授权。'));
  }
  function field(label,input) {
    const wrap=element('label');
    wrap.append(element('span',label,'fieldTitle'),input);
    return wrap;
  }
  function secretInput() {
    const input=element('input');
    input.type='password';
    input.autocomplete='new-password';
    input.autocapitalize='off';
    input.spellcheck=false;
    input.maxLength=4096;
    return input;
  }
  function showLogin(account,method,auth) {
    const {id}=account;
    const local=auth.method==='keyless', auto=local || auth.method==='auto', code=secretInput();
    login=id;
    async function finish() {
      const value=code.value.trim();
      code.value='';
      if(!auto && !value) throw Error(auth.manualURL?'请粘贴登录完成后的地址或授权码。':'请填写授权码。');
      const current=generation;
      try {
        if(local) await request('authorize',{id,method});
        else await request('finish',auto?{id}:{id,code:value});
      } catch(error) {
        if(current!==generation) return;
        login=null;
        if(local) {
          configure(account,reason(error));
          return;
        }
        show('授权未完成','重新授权',async()=>{
          showLogin(account,method,await request('begin',{id,method}));
        });
        body.append(element('p',reason(error)));
        return;
      }
      if(current!==generation) return;
      login=null;
      $('pluginClose').disabled=actions.firstElementChild.disabled=true;
      motion.text(actions.lastElementChild,'正在启用…');
      async function enable() {
        await request('save',{id,enabled:true});
        await changed('已授权并启用');
      }
      try { await enable(); }
      catch(error) {
        show('已授权，未能启用','重试启用',enable);
        body.append(element('p',reason(error)));
        load();
      }
    }
    show(local?'插件授权':'浏览器授权',auto?'等待授权…':'完成并启用',finish);
    if(local) body.append(element('p','正在通过插件验证登录状态，成功后将自动启用。'));
    else if(auth.manualURL) {
      const link=element('input');
      code.maxLength=16384;
      link.readOnly=true;
      link.value=auth.manualURL;
      link.onclick=()=>link.select();
      body.append(field('登录地址（点击全选，请勿转发）',link));
    } else body.append(element('p',auto?'请在浏览器完成授权，成功后将自动启用。':'请完成浏览器授权，将获得的授权码粘贴到下方。'));
    if(auth.instructions) body.append(element('p',auth.instructions));
    if(auto) run(finish);
    else {
      body.append(field(auth.manualURL?'登录完成后的地址或授权码':'授权码',code));
      if(!auth.manualURL) code.focus();
    }
  }
  function configure(account,loginError='') {
    const {id,provider,package:name,enabled,anonymous,authorized,hasKey}=account;
    const pkg=installed(name);
    const info=inspectCache.get(name)?.find(item=>item.provider===provider);
    const mode=element('select'), fields=element('div'), key=secretInput();
    const definition={id,provider,package:name,export:account.export};
    const label=preset(name)?lookup(id).name:info?.name || pkg?.displayName || provider;
    const methods=info?.methods??[];
    // WorkBuddy exposes both browser and desktop sign-in as OAuth. Only the
    // browser method works with the encrypted desktop profiles in 5.6+.
    const browserLogin=preset(name)?.browserLogin;
    const supportsOAuth=m=>m.type==='oauth' && !m.requiresInput && (!browserLogin || /\bbrowser\b/i.test(m.label));
    const direct=methods.filter(m=>m.type==='api' && m.keyless && !m.requiresInput);
    const oauth=methods.filter(supportsOAuth);
    const manualKey=methods.some(m=>m.type==='api' && !m.keyless);
    const anonymousAccess=methods.some(m=>m.type==='anonymous');
    const selected=()=>methods.find(m=>String(m.index)===mode.value);
    const quick=name==='magpie-aws-quick' && provider==='aws-quick';
    const update=()=>{
      fields.replaceChildren();
      const submit=actions.lastElementChild;
      submit.disabled=false;
      let label='保存并启用';
      if(!mode.value) {
        submit.disabled=true;
        fields.append(element('p','该插件的授权方式需要额外表单，TF 暂不支持。','warn'));
      } else if(mode.value==='key') {
        key.placeholder=hasKey?'已保存，留空沿用原值':'粘贴此渠道的 API Key';
        fields.append(field('API Key',key),element('p','Key 以明文保存在当前工作目录的 .tfm 下。','caption'));
      } else if(mode.value==='inspect') {
        label='读取授权方式';
        fields.append(element('p','运行插件，查看它支持的登录方式。'));
      } else if(mode.value==='browser' || selected()) {
        label='授权并启用';
        if(selected()?.keyless) fields.append(element('p',quick?
          '插件将使用 AWS Quick 桌面端已登录的账号。':
          '由插件完成登录，无需手动填写密钥。'));
        else if(browserLogin) fields.append(element('p','在浏览器中确认登录即可，无需填写 API Key。WorkBuddy 5.6 及以上版本的桌面登录状态无法直接复用。'));
        else fields.append(element('p','请按插件提示在浏览器中完成登录。'));
        if(enabled) fields.append(element('p','重新授权期间会暂停此渠道。','caption'));
      } else if(mode.value==='anonymous') {
        fields.append(element('p','仅限明确支持匿名请求的插件。使用前请确认平台条款和免费额度。','warn'));
      }
      motion.text(submit,label);
      showError();
    };
    show(label,pkg?'保存并启用':null,async()=>{
      if(!mode.value) return;
      let method=selected();
      if(mode.value==='inspect' || mode.value==='browser') {
        const providers=await request('inspect',{package:name});
        inspectCache.set(name,providers);
        const found=providers.find(p=>p.provider===provider && p.export===account.export);
        if(!found) throw Error('当前插件版本未提供该供应商。');
        if(mode.value==='inspect') return configure(account);
        // Don't load the plugin before confirmation or assume a method index.
        method=found.methods.find(supportsOAuth);
        if(!method) throw Error('当前插件版本未提供兼容的浏览器登录方式。');
      }
      if(method) {
        await request('save',{...definition,enabled:false,anonymous:false});
        await Promise.all([poll(),load()]);
        const auth=method.keyless?{method:'keyless'}:await request('begin',{id,method:method.index});
        showLogin(saved(id)??account,method.index,auth);
        return;
      }
      const value=mode.value==='key'?key.value.trim():'';
      if(mode.value==='key' && !hasKey && !value) throw Error('请填写 API Key。');
      key.value='';
      await request('save',{...definition,enabled:true,anonymous:mode.value==='anonymous',key:value});
      await changed('已启用 '+label);
    });
    body.append(element('code',name));
    if(pkg) {
      if(authorized && !hasKey && !anonymous) mode.add(new Option('使用已保存的登录','saved'));
      if(!hasKey) {
        if(!info) mode.add(browserLogin?new Option('浏览器 OAuth','browser'):new Option('查看插件支持的登录方式','inspect'));
        for(const m of [...direct,...oauth]) {
          const text=browserLogin && m.type==='oauth'?'浏览器 OAuth':
            quick && m.keyless?'使用本机 AWS Quick 登录':m.label || (m.keyless?'插件授权':'浏览器 OAuth');
          mode.add(new Option(text,m.index));
        }
      }
      if(hasKey || manualKey || (!methods.length && (info || preset(name)))) {
        mode.add(new Option('API Key','key'));
      }
      if(!hasKey && (anonymous || anonymousAccess || (info && !methods.length))) {
        mode.add(new Option('匿名使用','anonymous'));
      }
      if(anonymous) mode.value='anonymous';
      mode.onchange=()=>{key.value='';update();motion.change(fields);};
      if(mode.length) body.append(field('授权方式',mode));
      body.append(fields);
      update();
      if(loginError) {
        showError(loginError);
        if(oauth.length) fields.append(control('切换到浏览器 OAuth',()=>{
          mode.value=String(oauth[0].index);
          mode.onchange();
          mode.focus();
        },'button'));
      }
      if(quick) body.append(element('p',pkg.version==='0.1.21'?
        '此版本未将 Quick 的四种模式标为免费。授权后，免费路由暂时无法使用它们。':
        'Quick 试用资格由 AWS 决定。TF 只会启用插件明确标为免费的模型。','caption'));
      if(hasKey) body.append(element('p','切换登录方式前，请先退出当前授权。','caption'));
      body.append(element('p',trust,'caption'));
    } else body.append(element('p','插件尚未安装，重新安装后可启用。'));
    if(saved(id) && !loginError) {
      const more=element('div','','pluginAccountActions');
      if(enabled) more.append(control('停用渠道',event=>run(async()=>{
        await request('save',{id,enabled:false});
        await changed('已停用 '+label);
      },event.currentTarget,'停用中…'),'external'));
      if(hasKey || authorized) more.append(control('退出授权',()=>removeAccount(account,true),'external'));
      more.append(control('删除配置',()=>removeAccount(account,false),'remove'));
      body.append(more);
    }
  }

  return {render,load,manage};
})();
