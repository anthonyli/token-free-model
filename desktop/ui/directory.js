'use strict';

function setupDirectory() {
  const query=$('offerSearch'), access=$('offerAccess'), cost=$('offerCost'), types=$('offerTypes');
  const panel=$('providerList'), status=$('directoryStatus');
  const kinds={text:'文本',image:'图片',video:'视频',audio:'音频',other:'其他'};
  const marks={gemini:'gemini-color',agnes:'agnesai',bilibili:'bilibili-color',elevenlabs:'elevenlabs','agnes-cn':'agnesai','siliconflow-free':'siliconcloud-color',cloudflare:'cloudflare-color',
    qiniu:'qiniu-color',tokenhub:'tencentcloud-color',dashscope:'alibaba-color',mimo:'xiaomimimo'};
  const consent='我已核对当前账号的免费资格、有效期和超额停用设置。';
  let directory, selected='', lastKey, expiryTimer, agnesSite='agnes-cn';
  for (const key of ['',...Object.keys(kinds)]) {
    const filter=button(kinds[key]||'全部','',()=>{
      if (selected===key) return;
      selected=key;
      draw();
    });
    filter.value=key;
    types.append(filter);
  }
  async function load() {
    status.hidden=true;
    try {
      directory=JSON.parse(await call('FreeDirectory'));
      for (const [id,entry] of Object.entries(directory.providers)) {
        channels[id]={...channels[id],...entry,mark:marks[id],mono:id.startsWith('agnes'),
          text:entry.capped?'需确认账号赠额':'仅启用指定免费型号',
          consent:entry.freeKeyConsent || consent};
        const list=entry.capped?capped:quick;
        if (!list.includes(id)) list.push(id);
      }
      $('directoryTools').hidden=$('directoryFooter').hidden=false;
      $('offerDate').textContent='资源更新于 '+directory.checked+'，实际权益以平台账号为准。';
      panel.replaceChildren();
      lastKey=undefined;
      render();
    } catch {
      directory=null;
      status.hidden=false;
      status.replaceChildren('资源目录加载失败，仍可管理已有渠道。',button('重试','modelLink',load));
    }
  }
  function visibleNow(item) {
    return offerEnd(item)>Date.now();
  }
  function offerEnd(item) {
    if (item.expiresAt) return Date.parse(item.expiresAt);
    return item.until?Date.parse(item.until+'T23:59:59.999+08:00')+1:Infinity;
  }
  function typesFor(models) {
    const grouped={};
    for (const m of models) {
      for (const type of m.outputs??[]) {
        const kind=Object.hasOwn(kinds,type)?type:'other';
        (grouped[kind]??=[]).push(m.id);
      }
    }
    return grouped;
  }
  function records() {
    const list=[];
    for (const item of directory.offers.filter(visibleNow)) {
      const {unavailable,...row}=item;
      list.push(row);
      if (unavailable) {
        const {id,name,type,offer,url,checked,credit,until,expiresAt}=row;
        list.push({id,name,type,offer,url,checked,credit,until,expiresAt,...unavailable});
      }
    }
    const known=new Map(list.filter(o=>o.provider).map(o=>[o.provider,o]));
    // Configured providers remain manageable even when their offer has ended.
    for (const id of new Set([...quick,...capped,...sources().map(s=>s.provider)])) {
      const source=findSource(id), label=lookup(id);
      if (id==='kilo' && ready() && !source && !state.kiloSource && !canToggleKilo()) continue;
      const configured=source && !source.catalogOnly;
      let row=known.get(id);
      if (!row) {
        if (!configured && !info(id).managed) continue;
        row={id,provider:id,name:label.name,access:'account',credit:true,models:{},
          offer:source?.plugin?'已配置的插件':local(source??{})?'本地推理':'自有账号配置',
          note:label.hint||'没有已核实的免费活动，请查看渠道配置。'};
        list.push(row);
      }
      if (source?.plugin || local(source??{})) row.credit=!!source.allowance;
      if (configured && source?.plugin) {
        row.access='plugin';
        row.note=source.allowance?'使用账号额度，按已确认的型号和预算调用。':
          enabledModels(source).size?'仅显示插件明确标记免费且无计费冲突的型号。':
          source.refreshError?'插件目录同步失败，请检查授权。':'插件未返回符合免费条件的型号。';
      }
      // Never copy a metered manual list into the public offer. A grant
      // describes its uses only. The separate model view shows account IDs.
      const runtime=source && (['openrouter','kilo','nvidia','gemini'].includes(id) || (!source.allowance && (source.plugin || local(source))));
      const ids=source?new Set([...enabledModels(source),...(source.catalogModels??[])]):new Set();
      if (runtime && ids.size) {
        const metadata=new Map(source.modelTypes?.map(m=>[m.id,m]));
        row.models=typesFor([...ids].map(id=>{
          const outputs=metadata.get(id)?.outputs;
          return {id,outputs:outputs?.length?outputs:['unknown']};
        }));
      } else if (label.models?.length && !id.startsWith('agnes') && id!=='siliconflow-free' && !['modelbest','moss'].includes(id)) {
        row.models=typesFor(label.models.filter(visibleNow));
      }
      // An actual account catalog supersedes the static preview. Do not
      // advertise a model that the upstream has removed or started billing.
      if ((configured || source?.priceStatus) && ['curated','agnes'].includes(source.kind)) {
        const current=label.models?.filter(m=>visibleNow(m) && ids.has(m.id))??[];
        const related=list.filter(o=>o.provider===id);
        for (const offer of related) {
          const rows=current.filter(m=>related.length===1 || Object.values(offer.models).flat().some(name=>
            m.id.toLowerCase().endsWith(name.toLowerCase())));
          offer.models=typesFor(rows);
          if (!rows.length) offer.detail=source.priceStatus?.reason || source.priceStatus?.disabled?.length?'':'当前账号没有匹配的免费型号。';
        }
      }
      if (source?.priceStatus && !ids.size && (source.priceStatus.reason || source.priceStatus.disabled?.length)) {
        for (const offer of list) if (offer.provider===id) offer.models={};
      }
    }
    return list;
  }
  function matches(o,phrase) {
    const source=o.provider && findSource(o.provider), on=source && !source.catalogOnly;
    const disabled=source?.priceStatus?.disabled??[];
    const relevant=selected?disabled.filter(m=>m.outputs?.some(type=>(kinds[type]?type:'other')===selected)):disabled;
    if (cost.value && cost.value!==(o.credit?'credit':'free')) return false;
    if (selected && !o.models[selected]?.length && !relevant.length) return false;
    if (access.value==='enabled' && !on) return false;
    if (access.value==='provider' && (!o.provider || o.access==='plugin' || settings?.custom)) return false;
    if (access.value==='plugin' && o.access!=='plugin') return false;
    if (access.value==='external' && (o.provider || o.plugin)) return false;
    if (!phrase) return true;
    const names=selected?o.models[selected]??[]:Object.values(o.models).flat();
    const aliases=(o.provider && channels[o.provider]?.models||[])
      .filter(m=>visibleNow(m) && names.some(n=>m.id.toLowerCase().endsWith(n.toLowerCase().replaceAll(' ','-'))))
      .map(m=>m.id);
    return [o.id,o.name,o.offer,o.note,o.detail,o.reason,o.provider,...names,...aliases,
      source?.priceStatus?.reason,source?.freeQuota?.summary,...relevant.flatMap(m=>[m.id,m.reason])].join('\n').toLowerCase().includes(phrase);
  }
  function offerModels(item, target) {
    for (const [key,label] of Object.entries(kinds)) {
      const names=item.models[key];
      if (!names?.length || (selected && selected!==key)) continue;
      const span=element('span','','offerModels');
      span.append(element('b',label));
      const text=element('span',names.slice(0,4).join('、'));
      span.append(text);
      if (names.length>4) {
        const expand=button('另 '+(names.length-4)+' 个','modelLink',()=>{
          if (item.provider && !['siliconflow-free','modelbest'].includes(item.provider) && findSource(item.provider)) {
            viewModels(item.provider,key==='other'?'':key);
          } else {
            text.textContent=names.join('、');
            expand.remove();
          }
        });
        span.append(expand);
      }
      target.append(span);
    }
  }
  async function openOfficial(item) {
    try { await call('OpenOffer',item.url); }
    catch { notify('无法打开活动链接，请确认活动仍有效。'); }
  }
  function buildRow(items,sites) {
    const o=items[0], id=o.provider;
    const article=element('article','','offer');
    article.dataset.platform=o.id;
    let head;
    if (id) {
      head=providerRow(id);
      const detail=head.querySelector('.sourceDetail');
      if (sites) {
        const identity=head.querySelector('.identity');
        identity.querySelector('strong').textContent='Agnes AI';
        const pick=element('select','','sitePicker');
        pick.setAttribute('aria-label','Agnes AI 站点');
        pick.add(new Option('中国站','agnes-cn'));
        pick.add(new Option('国际站','agnes'));
        pick.value=id;
        pick.onchange=()=>{
          agnesSite=pick.value; lastKey=undefined; draw();
          panel.querySelector('.sitePicker')?.focus({preventScroll:true});
        };
        identity.append(pick);
      }
      if (!info(id).managed && !info(id).external && !settings?.custom && !syncing(id) &&
          (!findSource(id) || findSource(id).catalogOnly)) detail.textContent=o.offer;
      if (!settings?.custom && findSource(id)?.catalogOnly && findSource(id).catalogModels?.length && !head.querySelector('.modelLink')) {
        const preview=button('查看型号','modelLink',()=>viewModels(id,selected==='other'?'':selected),'right');
        head.querySelector('.sourceActions').prepend(preview);
      }
    } else {
      head=element('div','','source');
      const identity=element('div','','identity'), actions=element('div','','sourceActions');
      identity.append(pluginIdentity.logo({name:o.id,displayName:o.name,kind:'provider'}),element('strong',o.name));
      head.append(identity,element('div',o.plugin?'需要供应商插件':o.type==='app'?'仅限产品内使用':'暂不可接入','sourceDetail'),actions);
      if (o.plugin) actions.append(button('查看插件','button',()=>{go('plugins');pluginPage.findProvider(o.plugin);}));
    }
    article.append(head);
    const prices=id && priceNotice([findSource(id)]);
    if (prices) article.append(prices);
    for (const item of items) {
      const detail=element('div','','offerInfo');
      const scope=element('div','','offerScope');
      if (item.url) {
        const link=button(item.credit?'赠额说明':'官方说明','external',()=>openOfficial(item),'open');
        link.setAttribute('aria-label',item.name+' · '+item.offer+' · 官方说明');
        link.title=item.url;
        scope.append(link);
      }
      const duplicate=head.querySelector('.sourceDetail').textContent===item.offer;
      if (!duplicate) scope.prepend(element('strong',item.offer));
      if (item.until) scope.append(element('span',item.until+(item.expiresAt?' '+item.expiresAt.slice(11,16):'')+' 截止','warn'));
      if (item.checked) scope.title='最近核对 '+item.checked;
      const summary=element('div','','offerSummary');
      offerModels(item,summary);
      const note=[item.note,item.type==='app'?null:item.reason,item.detail].filter(Boolean).join(' ');
      if (note) summary.append(element('p',note));
      detail.append(summary,scope);
      article.append(detail);
    }
    return article;
  }
  function draw() {
    if (!directory) return false;
    const phrase=query.value.trim().toLowerCase();
    const key=JSON.stringify([phrase,access.value,cost.value,selected,settings?.custom,!!settings,state.status,
      sources().map(s=>[providerKey(s.provider),s.catalogModels,s.enabledModels,s.mediaModels,s.modelTypes]),
      settings?.providers,canToggleKilo()]);
    if (lastKey===key) return true;
    lastKey=key;
    for (const b of types.children) b.setAttribute('aria-pressed',String(b.value===selected));
    motion.select(types);
    const grouped=new Map(), blocks=new Map();
    const hits=records().filter(o=>matches(o,phrase));
    const chooseSite=['agnes','agnes-cn'].every(id=>hits.some(o=>o.provider===id) &&
      !info(id).managed && !info(id).external && (!findSource(id) || findSource(id).catalogOnly));
    for (const o of hits) {
      if (chooseSite && ['agnes','agnes-cn'].includes(o.provider) && o.provider!==agnesSite) continue;
      const group=o.provider?'source/'+o.provider:o.plugin?'plugin/'+o.id:'external/'+o.id;
      if (!grouped.has(group)) grouped.set(group,[]);
      grouped.get(group).push(o);
    }
    const sections=['已接入 · 免费与限免','已接入 · 账号赠额与试用','免费与限免模型','账号赠额与试用','通过插件接入','已配置 · 暂无可用模型','暂不可接入','仅限产品内使用'];
    for (const items of grouped.values()) {
      const o=items[0], source=o.provider && findSource(o.provider);
      const active=source && !source.catalogOnly;
      let index=o.plugin ? 4 : o.type==='app' ? 7 : 6;
      if (o.provider) index=(active ? 0 : 2) + (o.credit ? 1 : 0);
      if (active && !enabledModels(source).size) index=5;
      if (!blocks.has(index)) blocks.set(index,[]);
      blocks.get(index).push(items);
    }
    const count=new Set([...grouped.values()].map(([o])=>o.id==='agnes-cn'?'agnes':o.id));
    $('offerCount').textContent=count.size+' 个平台';
    const fragment=document.createDocumentFragment();
    for (const [index,name] of sections.entries()) {
      const rows=blocks.get(index);
      if (!rows) continue;
      const heading=element('div','','groupTitle');
      heading.append(element('h2',name));
      const group=element('div','','panel offerList');
      for (const items of rows) group.append(buildRow(items,chooseSite && items[0].provider===agnesSite));
      fragment.append(heading,group);
    }
    if (!grouped.size) {
      const empty=element('div','','empty');
      empty.append(element('p','没有匹配的资源'),button('清除筛选','modelLink',()=>{
        query.value=selected=access.value=cost.value=''; draw(); query.focus();
      }));
      fragment.append(empty);
    }
    const focused=panel.contains(document.activeElement)?document.activeElement:null;
    const old=focused?.closest('article')?.dataset.platform;
    const expanded=new Set([...panel.querySelectorAll('details.priceNotice[open]')].map(n=>n.dataset.price));
    for (const item of fragment.querySelectorAll('details.priceNotice')) {
      if (expanded.has(item.dataset.price)) item.open=true;
    }
    panel.replaceChildren(fragment);
    if (focused) {
      const next=[...panel.querySelectorAll('button,summary')].find(b=>b.closest('article')?.dataset.platform===old && b.textContent===focused.textContent);
      (next??query).focus({preventScroll:true});
    }
    clearTimeout(expiryTimer);
    const until=Math.min(...directory.offers.filter(visibleNow).map(offerEnd));
    if (Number.isFinite(until)) expiryTimer=setTimeout(()=>{lastKey=undefined;draw();},Math.min(86400000,Math.max(1,until-Date.now()+1)));
    return true;
  }
  query.oninput=e=>{if (!e.isComposing) draw();};
  query.oncompositionend=access.onchange=cost.onchange=draw;
  $('offerPlugins').onclick=()=>{go('plugins');pluginPage.findProvider('');};
  load();
  return draw;
}
