'use strict';

const groupEditor=$('groupEditor'), groupForm=$('groupForm');
const groupChoices=$('groupChoices'), choiceBatch=60, firstChoices=24;
let groupId='', groupSaving=false, groupDeleting=false;
let groupModels=new Map(), groupSelection=new Set(), lastGroupsView;
let groupSeed=[], choiceNames=[], choiceOrder=new Map();

async function copyGroup(name,copy) {
  // Gateways without the built-in catalog expect a bare custom group ID.
  const value=Array.isArray(state.builtinGroups)?name:name.slice('group/'.length);
  try { await call('CopyGroupName',value); motion.confirm(copy); notify('已复制 '+name); }
  catch { notify('复制失败，请手动复制分组调用名。'); }
}

function routeAction(cls,glyph,tip,action) {
  const btn=button('','icon '+cls,action,glyph);
  btn.dataset.tip=tip;
  btn.setAttribute('aria-haspopup','dialog');
  return btn;
}

const builtinIcons={auto:'junction','auto-local':'machine',chat:'chat',code:'terminal',reasoning:'layers',image:'image',vision:'eye'};
function routeRow(kind,id) {
  const builtin=kind==='builtin';
  const panel=element('section','','routeGroup');
  panel.dataset[kind]=id;
  const key=id.split('/').pop();
  const currentBuiltin=()=>state.builtinGroups.find(group=>group.id===id);
  const currentMembers=()=>builtin?currentBuiltin().members:state.groups[id].filter(name=>!priceBlocks.has(name));
  const callName=builtin?id:'group/'+id;
  const title=element('div','','routeName');
  const copy=button('','copyRoute',()=>copyGroup(callName,copy),'duplicate');
  const code=element('code',builtin?id:'group/');
  if (builtin) title.append(element('strong'));
  else code.append(element('strong',id));
  copy.prepend(code);
  copy.setAttribute('aria-label','复制调用名 '+callName);
  title.append(copy);
  const info=element('div','','routeInfo');
  info.append(title,element('p'));
  const members=element('div','','routeMembers');
  members.id=kind+'-'+key;
  members.hidden=true;
  members.append(element('ol'),button('','more',()=>renderMembers(members,currentMembers(),true)));
  const toggle=button('','routeToggle',()=>{
    members.hidden=!members.hidden;
    toggle.setAttribute('aria-expanded',String(!members.hidden));
    if (members.hidden) members.querySelector('ol').replaceChildren();
    else {
      renderMembers(members,currentMembers());
      motion.change(members);
      motion.reveal(members.querySelector('.model'));
    }
  },'right');
  toggle.prepend(element('span'));
  toggle.setAttribute('aria-controls',members.id);
  toggle.setAttribute('aria-expanded','false');
  const actions=element('div','','routeActions');
  if (builtin) {
    actions.append(routeAction('duplicateRoute','folderPlus','复制到我的分组',()=>openGroup('',currentBuiltin())));
  } else {
    const edit=routeAction('editRoute','pencil','编辑分组',()=>openGroup(id));
    const remove=routeAction('deleteRoute','trash','删除分组',()=>confirmGroupDelete(id));
    edit.setAttribute('aria-label',edit.dataset.tip+' '+id);
    remove.setAttribute('aria-label',remove.dataset.tip+' '+id);
    actions.append(edit,remove);
  }
  const head=element('div','','routeHead');
  head.append(icon(builtin?(builtinIcons[key]??'routes'):'folder'),info,toggle,actions);
  panel.append(head,members);
  return panel;
}

function renderRoutes(list,kind,groups,readOnly) {
  const existing=new Map(Array.from(list.children,row=>[row.dataset[kind],row]));
  groups.forEach(({id,name,description,members},index)=>{
    const panel=existing.get(id)??routeRow(kind,id);
    existing.delete(id);
    if (list.children[index]!==panel) list.insertBefore(panel,list.children[index]??null);
    if (kind==='builtin') motion.text(panel.querySelector('strong'),name);
    motion.text(panel.querySelector('p'),description);
    const copy=panel.querySelector('.copyRoute');
    copy.disabled=!ready() || !members.length;
    copy.dataset.tip=members.length?'复制调用名':'暂无匹配模型';
    const actions=panel.querySelector('.routeActions');
    actions.hidden=readOnly;
    for (const action of actions.children) action.disabled=!ready();
    if (kind==='builtin') {
      const duplicate=actions.firstElementChild;
      duplicate.setAttribute('aria-label',duplicate.dataset.tip+' · '+name);
    }
    const toggle=panel.querySelector('.routeToggle'), body=panel.lastElementChild;
    toggle.disabled=!members.length;
    const count=members.length?members.length+' 个模型':'暂无匹配模型';
    toggle.setAttribute('aria-label',name+' · '+count);
    motion.text(toggle.firstElementChild,count);
    // Only mount model rows for open groups. Keep the disclosure and its
    // keyboard focus when the gateway refreshes the available models.
    if (!body.hidden) {
      if (members.length) renderMembers(body,members);
      else {
        body.hidden=true;
        body.querySelector('ol').replaceChildren();
        toggle.setAttribute('aria-expanded','false');
      }
    }
  });
  for (const panel of existing.values()) panel.remove();
}

function groupChannels(members) {
  const names=new Set();
  for (const model of members) {
    names.add(lookup(model.split('/',1)[0]).name);
    if (names.size>3) return [...names].slice(0,3).join(' · ')+' …';
  }
  return [...names].join(' · ');
}

function renderGroups() {
  const groups=state.groups??{}, builtins=state.builtinGroups??[], readOnly=state.groupsReadOnly===true;
  $('newGroup').hidden=readOnly;
  $('newGroup').disabled=!ready();
  motion.message($('groupReadOnly'),readOnly?'分组只读。请在 '+configLocation()+' 中修改，然后重启 TF。':'');
  const syncError=$('magpieGroupError');
  if (state.magpieGroupSync!=='failed') syncError.hidden=true;
  else if (syncError.hidden) {
    syncError.hidden=false;
    motion.change(syncError);
  }
  // Request counters change frequently. Skip the entire catalog pass for unrelated updates.
  const active=sources().filter(s=>!s.catalogOnly && s.plugin?.mode!=='task');
  const key=JSON.stringify([ready(),readOnly,groups,builtins,[...priceBlocks.keys()],active.map(s=>[
    s.provider,problem(s),s.enabledModels,s.mediaModels,s.modelTypes,s.directOnly
  ])]);
  if (key===lastGroupsView) return;
  lastGroupsView=key;
  const models=new Map();
  for (const source of active) {
    const status=problem(source);
    for (const model of modelRows(source)) {
      if (model.active && !source.directOnly?.includes(model.id)) models.set(source.provider+'/'+model.id,{status,types:model.types});
    }
  }
  groupModels=models;
  $('builtinGroups').hidden=$('myGroups').hidden=!builtins.length;
  renderRoutes($('builtinList'),'builtin',builtins,readOnly);
  const list=$('groupList');
  // Preserve saved membership, so a successful price check can restore it.
  const custom=Object.entries(groups).map(([id,saved])=>{
    const members=saved.filter(name=>!priceBlocks.has(name)), stopped=saved.length-members.length;
    const description=[groupChannels(members),stopped?stopped+' 个型号因核价停用':''].filter(Boolean).join(' · ');
    return {id,name:id,members,description};
  });
  list.classList.toggle('panel',custom.length>0);
  renderRoutes(list,'group',custom,readOnly);
  if (!custom.length) {
    const empty=element('div','','empty emptyRoutes');
    if(!ready() || readOnly) empty.append(element('p',ready()?'配置文件中暂无自定义分组。':'等待网关启动…'));
    else if (builtins.length) {
      empty.append(element('p','复制内置分组后可自行调整模型，也可以直接新建分组。'));
      if (!models.size) empty.append(button('前往免费渠道','button',()=>go('cloud')));
    } else {
      empty.append(icon('routes'),element('h2','还没有路由分组'));
      empty.append(element('p',models.size?'新建分组，为常用模型设置一个统一的调用名。':'先启用一个渠道，再选择要放进组里的模型。'));
      if(!models.size) empty.append(button('前往免费渠道','button',()=>go('cloud')));
    }
    list.append(empty);
  }
  if (groupEditor.open && !groupSaving) {
    if (groupDeleting) updateGroupSave();
    else renderGroupChoices(true);
  }
}

function renderMembers(panel,members,expand=false) {
  const ordered=panel.querySelector('ol'), more=panel.lastElementChild;
  const start=expand?ordered.childElementCount:0;
  const end=Math.min(members.length,expand?start+choiceBatch:Math.max(5,ordered.childElementCount));
  for (let index=start;index<end;index++) {
    const name=members[index], old=ordered.children[index];
    if (old?.querySelector('code').textContent===name) {
      groupModelStatus(name,old.lastElementChild);
      continue;
    }
    const row=element('li','','model');
    row.append(element('span',String(index+1),'order'),mark(name.split('/')[0]),element('code',name));
    row.append(groupModelStatus(name));
    if (old) old.replaceWith(row);
    else ordered.append(row);
  }
  while (ordered.childElementCount>end) ordered.lastElementChild.remove();
  more.hidden=end===members.length;
  if (!more.hidden) more.textContent='显示更多（还有 '+(members.length-end)+' 个）';
  if (expand) {
    const first=ordered.children[start];
    first.tabIndex=-1;
    first.focus({preventScroll:true});
    motion.reveal(first);
    motion.change(first);
  }
}

function groupModelStatus(name,el) {
  const model=groupModels.get(name);
  const warn=!model || !!model.status;
  const text=priceBlocks.has(name)?'核价停用':warn?model?.status || '已失效':model.types.map(t=>outputs[t]).join(' / ');
  if (!el) return element('small',text,warn?'warn':'');
  el.classList.toggle('warn',warn);
  if (el.textContent!==text) el.textContent=text;
}

function showGroupError(message='',invalidName=false) {
  motion.message($('groupError'),message);
  $('groupId').setAttribute('aria-invalid',String(invalidName));
  if (invalidName) $('groupId').focus();
}

function updateGroupSave() {
  $('groupSave').disabled=!ready() || state.groupsReadOnly ||
    (!groupDeleting && (!groupSelection.size || !$('groupId').value.trim()));
}

function updateGroupOrder() {
  choiceOrder=new Map(Array.from(groupSelection,(name,index)=>[name,index+1]));
  motion.text($('groupCount'),String(choiceOrder.size));
  for (const input of groupChoices.querySelectorAll('input:checked')) {
    const badge=input.parentElement.lastElementChild;
    const order=String(choiceOrder.get(input.value));
    if (badge.textContent!==order) badge.textContent=order;
  }
  updateGroupSave();
}

// Keep search and saved order independent of the number of mounted checkboxes.
function appendChoices(limit) {
  const fragment=document.createDocumentFragment();
  for (let index=groupChoices.childElementCount;index<Math.min(limit,choiceNames.length);index++) {
    const name=choiceNames[index], row=element('label','','model'), box=element('input');
    box.type='checkbox';
    box.value=name;
    box.checked=groupSelection.has(name);
    box.setAttribute('aria-label',name);
    row.append(box,mark(name.split('/')[0]),element('code',name));
    row.append(groupModelStatus(name),element('span',choiceOrder.get(name)??'','order'));
    fragment.append(row);
  }
  groupChoices.append(fragment);
}

function renderGroupChoices(refresh=false) {
  const filter=$('groupQuery').value.trim().toLowerCase(), picker=$('groupType');
  if (refresh || !groupEditor.open) {
    const type=picker.value, types=new Set([...groupModels.values()].flatMap(model=>model.types));
    const available=Object.keys(outputs).filter(t=>types.has(t));
    if (picker.options.length!==available.length+1 || available.some((t,i)=>picker.options[i+1].value!==t)) {
      picker.replaceChildren(new Option('全部类型',''),...available.map(t=>new Option(outputs[t],t)));
      if (types.has(type)) picker.value=type;
    }
  }
  const selectedOnly=$('groupSelectedOnly').checked;
  const names=selectedOnly?groupSelection:new Set([...groupSeed,...groupModels.keys(),...groupSelection]);
  const matches=[];
  for (const name of names) {
    if (!groupModels.has(name) && !groupSelection.has(name)) continue;
    if (picker.value && !groupModels.get(name)?.types.includes(picker.value)) continue;
    if (filter && !(name+' '+lookup(name.split('/')[0]).name).toLowerCase().includes(filter)) continue;
    matches.push(name);
  }
  // Sync can change availability without changing the results. Keep the
  // focused row (even far down the list) and the user's scroll position.
  if (refresh && matches.length && matches.length===choiceNames.length && matches.every((name,i)=>name===choiceNames[i])) {
    for (const row of groupChoices.children) groupModelStatus(row.firstElementChild.value,row.querySelector('small'));
    updateGroupSave();
    return;
  }
  const focus=groupChoices.contains(document.activeElement)?document.activeElement.value:null;
  const oldTop=refresh?groupChoices.scrollTop:0;
  const limit=refresh?Math.max(choiceBatch,groupChoices.childElementCount):choiceBatch;
  choiceNames=matches;
  groupChoices.replaceChildren();
  if (matches.length) appendChoices(groupEditor.open?limit:firstChoices);
  else {
    const text=filter||picker.value?'没有匹配的模型，请调整筛选条件。':selectedOnly?'尚未选择模型。取消「仅看已选」即可继续选择。':'请先启用免费渠道。';
    groupChoices.append(element('p',text,'empty'));
  }
  groupChoices.scrollTop=oldTop;
  if (focus) (groupChoices.children[matches.indexOf(focus)]?.firstElementChild ?? $('groupQuery')).focus();
  if (groupEditor.open && !refresh) motion.change(groupChoices);
  updateGroupSave();
}

function showGroupFields() {
  groupDeleting=false;
  groupEditor.removeAttribute('aria-describedby');
  $('groupTitle').textContent=groupId?'编辑分组':'新建分组';
  $('groupFields').hidden=false;
  $('groupDeleteHint').hidden=true;
  $('groupSave').className='button primary';
  $('groupSave').textContent='保存分组';
  showGroupError();
  updateGroupSave();
}

function builtinName(id) {
  return state.builtinGroups?.some(group=>group.id==='group/'+id);
}
function copyName(source) {
  const base=source.split('/').pop()+'-copy';
  let name=base;
  for (let i=2;Object.hasOwn(state.groups??{},name)||builtinName(name);i++) name=base+'-'+i;
  return name;
}
// An existing custom group may predate a built-in with the same name.
function restoredRoute() {
  return state.builtinGroups?.find(group=>group.id==='group/builtin/'+groupId);
}
function showRenameHint() {
  const route=groupId && $('groupId').value.trim()!==groupId && restoredRoute();
  motion.message($('groupNameHint'),route?'改名后，group/'+groupId+' 将改用内置分组「'+route.name+'」。':'');
}
function openGroup(id='',template) {
  if (state.groupsReadOnly || !ready() || groupSaving) return;
  groupId=id;
  // Freeze the member order at the time of copying. A catalog refresh can
  // update availability, but must not add or remove an in-progress selection.
  groupSeed=template?.members??(id?state.groups[id]:[]);
  groupSelection=new Set(groupSeed);
  groupForm.reset();
  $('groupId').value=template?copyName(template.id):id;
  showGroupFields();
  showRenameHint();
  const hint=$('groupCopyHint');
  hint.hidden=!template;
  hint.textContent='';
  if (template) {
    $('groupTitle').textContent='复制「'+template.name+'」';
    const local=template.id==='auto-local';
    hint.classList.toggle('warn',local);
    hint.textContent=local
      ?'副本可能将请求转到云端。仅用本地请继续使用 auto-local。'
      :(groupSeed.length?'副本保留当前模型和顺序，不再自动更新。':'暂无匹配模型，请手动选择。')+'本组不可用时，先尝试其他分组，最后尝试未分组模型。';
  }
  groupChoices.replaceChildren();
  updateGroupOrder();
  renderGroupChoices();
  motion.open(groupEditor);
  if (template) $('groupId').select();
  // Fill the rest of the first batch after opening. WebKit can otherwise
  // defer its first visible list update until the user is already scrolling.
  if (choiceNames.length>firstChoices) requestAnimationFrame(()=>{
    if (groupEditor.open && groupChoices.childElementCount===firstChoices) appendChoices(choiceBatch);
  });
}

$('newGroup').onclick=()=>openGroup();
$('retryMagpieGroups').onclick=async({currentTarget:btn})=>{
  btn.disabled=true;
  btn.setAttribute('aria-busy','true');
  try {
    await call('RetryMagpieGroups');
    await poll();
  } catch (error) {
    if (page==='groups') notify(error?.message || (typeof error==='string' && error) || '暂时无法同步到 Magpie，请稍后重试。');
  } finally {
    btn.removeAttribute('aria-busy');
    btn.disabled=false;
  }
};
$('groupId').oninput=()=>{ showGroupError(); showRenameHint(); updateGroupSave(); };
$('groupType').onchange=$('groupSelectedOnly').onchange=$('groupQuery').oninput=()=>renderGroupChoices();
$('groupQuery').onkeydown=e=>{ if (e.key==='Enter' && !e.isComposing) e.preventDefault(); };
// Keep about two viewports in reserve. Building another full initial page
// in one scroll event can stall the WebView while the list is moving.
function appendNextChoices() {
  appendChoices(groupChoices.childElementCount+12);
}
groupChoices.onscroll=()=>{
  if (groupChoices.childElementCount<choiceNames.length &&
      groupChoices.scrollHeight-groupChoices.scrollTop<3*groupChoices.clientHeight) appendNextChoices();
};
groupChoices.addEventListener('focusin',e=>{
  if (groupChoices.childElementCount<choiceNames.length && e.target.parentElement===groupChoices.lastElementChild) appendNextChoices();
});
groupChoices.onchange=({target:box})=>{
  if (box.checked) groupSelection.add(box.value);
  else groupSelection.delete(box.value);
  const row=box.parentElement;
  row.lastElementChild.textContent=box.checked?String(groupSelection.size):'';
  if (box.checked) motion.change(row.lastElementChild);
  if (!groupModels.has(box.value) || $('groupSelectedOnly').checked) {
    const index=choiceNames.indexOf(box.value);
    choiceNames.splice(index,1);
    row.remove();
    if (!choiceNames.length) renderGroupChoices();
    else if (groupChoices.childElementCount<choiceBatch) appendChoices(choiceBatch);
    const next=groupChoices.children[index]??groupChoices.lastElementChild;
    (next?.firstElementChild ?? $('groupSelectedOnly')).focus({preventScroll:true});
  }
  updateGroupOrder();
};
function confirmGroupDelete(id) {
  if (state.groupsReadOnly || !ready() || groupSaving || !Object.hasOwn(state.groups??{},id)) return;
  groupId=id;
  groupDeleting=true;
  groupEditor.setAttribute('aria-describedby','groupDeleteHint');
  $('groupTitle').textContent='删除分组？';
  const route=restoredRoute();
  $('groupDeleteHint').textContent=route
    ?'删除后，使用 group/'+groupId+' 的应用将改用内置分组「'+route.name+'」。渠道和模型会保留。'
    :'删除后，同一工作目录下的桌面端、tfm 命令行和服务都将无法再调用 group/'+groupId+'。渠道和模型会保留。';
  const apps=ccSwitch.using('group/'+groupId);
  if (apps.length) $('groupDeleteHint').textContent+=' '+apps.join('、')+' 正通过 CC Switch 跟随此分组。删除后需在「应用接入」中重新选择。';
  $('groupFields').hidden=true;
  $('groupDeleteHint').hidden=false;
  $('groupSave').className='button danger';
  $('groupSave').textContent='确认删除';
  updateGroupSave();
  showGroupError();
  motion.open(groupEditor);
  $('groupCancel').focus();
}
$('groupDismiss').onclick=$('groupCancel').onclick=()=>motion.close(groupEditor);
groupEditor.oncancel=e=>{
  e.preventDefault();
  if (!groupSaving) motion.close(groupEditor);
};
groupForm.onsubmit=async e=>{
  e.preventDefault();
  if (groupSaving) return;
  if (!ready() || state.groupsReadOnly) return showGroupError('网关暂时无法保存分组，请检查当前配置。');
  const groups={...state.groups};
  const id=groupDeleting?groupId:$('groupId').value.trim();
  if (groupId && (groupDeleting || id!==groupId)) delete groups[groupId];
  if (!groupDeleting) {
    if (!/^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9_-]{0,47}$/u.test(id)) {
      return showGroupError('分组名限 1–48 个字符。请以中文、英文字母或数字开头，后面还可用下划线和短横线。',true);
    }
    if (id!==groupId && Object.hasOwn(groups,id)) return showGroupError('该分组名已存在，请换一个名称。',true);
    if (id!==groupId && builtinName(id)) return showGroupError('该调用名由内置分组使用，请换一个名称。',true);
    if (!groupSelection.size) return showGroupError('请至少选择一个模型。');
    groups[id]=[...groupSelection];
  }
  groupSaving=true;
  showGroupError();
  $('groupFields').inert=true;
  for (const field of groupForm.querySelectorAll('button')) field.disabled=true;
  const label=$('groupSave').textContent;
  const previousIndex=Object.keys(state.groups??{}).indexOf(groupId);
  $('groupSave').setAttribute('aria-busy','true');
  motion.text($('groupSave'),groupDeleting?'删除中…':'保存中…');
  try {
    await call('SaveGroups',JSON.stringify(groups));
    await poll();
    motion.close(groupEditor);
    const list=$('groupList');
    if (groupDeleting) {
      const sibling=list.children[previousIndex]??list.lastElementChild;
      (sibling?.querySelector('.editRoute')??$('newGroup')).focus();
      if (sibling) motion.change(sibling);
    } else {
      const panel=Array.from(list.children).find(el=>el.dataset.group===id);
      if (panel) {
        panel.querySelector('.editRoute')?.focus();
        motion.change(panel);
      }
    }
    notify(groupDeleting?'已删除分组':'已保存分组');
  } catch (error) {
    showGroupError(error?.message || (typeof error==='string' && error) || '无法保存分组，请检查本地配置。');
  } finally {
    groupSaving=false;
    $('groupFields').inert=false;
    for (const field of groupForm.querySelectorAll('button')) field.disabled=false;
    $('groupSave').removeAttribute('aria-busy');
    motion.text($('groupSave'),label);
    updateGroupSave();
    if (groupEditor.open) $('groupSave').focus();
  }
};
