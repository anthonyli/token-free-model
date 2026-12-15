'use strict';

// Keep price decisions separate from historical test results. The gateway
// enforces eligibility. Also hide expired entries between gateway snapshots.
const priceBlocks=new Map();
let priceTimer;
function applyPriceStatus(snapshot,now) {
  clearTimeout(priceTimer);
  priceBlocks.clear();
  let next=Infinity;
  for (const source of snapshot.sources??[]) {
    if (source.freeQuota?.blocked) {
      source.priceStatus??={};
      source.priceStatus.reason ||= source.freeQuota.summary || '免费额度不可用，请核实后重新确认。';
    }
    const price=source.priceStatus;
    if (!price) continue;
    const disabled=new Map((price.disabled??[]).map(m=>[m.id,m]));
    if (Number.isFinite(price.expiresAt)) {
      if (price.expiresAt>now) next=Math.min(next,price.expiresAt);
      else price.reason ||= '核价结果已过期，等待重新确认免费资格。';
    }
    if (!price.reason && !disabled.size) continue;
    const types=new Map(source.modelTypes?.map(m=>[m.id,m.outputs]));
    for (const key of ['enabledModels','mediaModels','catalogModels']) {
      if (!source[key]) continue;
      source[key]=source[key].filter(id=>{
        if (price.reason && !disabled.has(id)) {
          disabled.set(id,{id,reason:price.reason,outputs:types.get(id)??[]});
        }
        return !disabled.has(id);
      });
    }
    price.disabled=[...disabled.values()];
    for (const model of disabled.values()) {
      priceBlocks.set(source.provider+'/'+model.id,model.reason||price.reason||'无法确认免费资格。');
    }
  }
  for (const group of snapshot.builtinGroups??[]) {
    if (priceBlocks.size) group.members=group.members.filter(name=>!priceBlocks.has(name));
  }
  const dialog=$('modelDetails');
  if (dialog.open && priceBlocks.has(dialog.dataset.model)) {
    $('modelInfo').replaceChildren(element('code',dialog.dataset.model),
      element('p','已停用 · '+priceBlocks.get(dialog.dataset.model),'warn'));
  }
  // Expire a stale view even when the native pipe has stopped responding.
  if (Number.isFinite(next)) priceTimer=setTimeout(()=>{
    if (state!==snapshot) return;
    applyPriceStatus(snapshot,Date.now());
    render();
  },Math.min(86400000,Math.max(1,next-now)));
}

function priceStamp(ms) {
  if (!Number.isFinite(ms)) return '尚未完成核价';
  return '最近核价 '+new Date(ms).toLocaleString('zh-CN',{
    month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false
  });
}

// A collapsed disclosure never exposes unavailable IDs as selectable models.
function priceNotice(list) {
  const reviewed=list.filter(s=>s?.priceStatus);
  if (!reviewed.length) return;
  const single=reviewed.length===1;
  const count=reviewed.reduce((n,s)=>n+(s.priceStatus.disabled?.length??0),0);
  const latest=Math.max(...reviewed.map(s=>s.priceStatus.checkedAt??-Infinity));
  const issues=reviewed.filter(s=>s.priceStatus.reason);
  // A channel may have a common eligibility issue on every row, including
  // before a key has been added. Surface it without requiring expansion.
  const blocked=single && count?reviewed[0].priceStatus.disabled:[];
  const common=blocked.length && blocked.every(m=>m.reason===blocked[0].reason)?blocked[0].reason:'';
  const label=single && reviewed[0].catalogOnly?' 个型号未通过核价':' 个型号已停用';
  const preview=single && !count && !issues.length && reviewed[0].catalogOnly && reviewed[0].catalogModels?.length;
  const message=[count?count+label:preview?'核价通过，待接入':'',single?issues[0]?.priceStatus.reason || common:
    issues.length?issues.length+' 个渠道未通过核价':'',priceStamp(latest)].filter(Boolean).join(' · ');
  const detail=!single || count>0;
  const panel=element(detail?'details':'p','','priceNotice');
  panel.dataset.price=single?reviewed[0].provider:'*';
  const header=element(detail?'summary':'span',message,count||issues.length?'warn':'');
  panel.append(header);
  if (!detail) return panel;
  for (const s of reviewed) {
    const price=s.priceStatus;
    if (!single) {
      const name=element('p');
      name.append(element('strong',lookup(s.provider).name),' · '+priceStamp(price.checkedAt));
      if (price.reason) name.append(element('span',' · '+price.reason,'warn'));
      const quota=freeQuotaText(s);
      if (quota && !price.reason?.includes(s.freeQuota?.summary)) name.append(element('span',quota,'freeQuota'+(s.freeQuota?.blocked?' warn':'')));
      panel.append(name);
    }
    for (const m of price.disabled??[]) {
      const row=element('div','','disabledPrice');
      const types=(m.outputs??[]).map(t=>outputs[t]).filter(Boolean).join(' / ');
      row.append(element('code',s.provider+'/'+m.id),
        element('span',[types,m.reason||price.reason||'无法确认免费资格。'].filter(Boolean).join(' · ')));
      panel.append(row);
    }
  }
  return panel;
}

let lastPriceView;
function renderPriceNotice(list) {
  const target=$('modelPrices');
  const key=JSON.stringify(list.map(s=>[s.provider,s.catalogOnly,s.catalogModels?.length,s.priceStatus,s.freeQuota]));
  if (lastPriceView===key) return;
  lastPriceView=key;
  const panel=priceNotice(list);
  const old=target.firstElementChild;
  const focus=target.contains(document.activeElement);
  if (panel && old?.open && panel.dataset.price===old.dataset.price) panel.open=true;
  target.replaceChildren(...(panel?[panel]:[]));
  if (focus) (target.querySelector('summary')??$('provider')).focus({preventScroll:true});
}
