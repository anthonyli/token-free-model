'use strict';

const ccSwitch=(()=>{
  const dialog=$('ccDialog'), app=$('ccApp'), model=$('ccModel'), submit=$('ccImport');
  const pin=$('ccPin'), again=$('ccAgain'), retry=$('ccRetry'), error=$('ccError');
  const intro=$('ccSummary').textContent;
  const notes={
    claude:'此配置关闭 Claude Code 的扩展思考和工具搜索。',
    'claude-desktop':'保留「立即切换」关闭。导入后在 CC Switch 开启本地路由，重启 Claude Desktop。',
    codex:'使用 HTTP Responses，关闭 Codex 内置网页搜索。',
    grokbuild:'Grok Build 使用 HTTP Responses 接入本机网关。',
    workbuddy:'WorkBuddy 不能同时启用两个相同的模型 ID。已有同名模型时，请先停用旧配置。',
    agy:'使用 OpenAI 兼容协议，Antigravity 会自动补全接口路径。'
  };
  const saved=()=>state.ccSwitchRoutes?.[app.value];
  const configured=()=>(state.ccSwitchApps??[]).filter(item=>Object.hasOwn(state.ccSwitchRoutes??{},item.id));
  const using=id=>configured().filter(item=>state.ccSwitchRoutes[item.id]===id).map(item=>item.name);
  let generation=0, loading=false, sending=false;

  function refresh() {
    const routes=state.ccSwitchRoutes;
    const apps=configured();
    const paused=apps.filter(item=>routes[item.id]===null).length;
    const choices=apps.map(item=>item.name+' · '+(routes[item.id]??'原分组已删除，请重新选择'));
    motion.text($('ccSummary'),apps.length>2?
      '已为 '+apps.length+' 个应用保存选择'+(paused?'，其中 '+paused+' 个需要重新选择分组。':'。'):
      choices.join('　/　') || intro);
    if (!dialog.open && !loading) return;
    const offline=$('ccSwitch').disabled, pending=offline || sending || loading;
    const first=saved()===undefined, unchanged=saved()===model.value;
    const fixed=pin.checked, importing=first || fixed;
    const target=state.ccSwitchApps?.find(item=>item.id===app.value);
    const activation=target?.additive===true?
      '确认导入后默认添加到 '+target.name+'，保留已有供应商。':
      '默认不切换当前供应商，需要时可在 CC Switch 中手动切换。';
    app.disabled=model.disabled=pin.disabled=pending || !app.value || !model.querySelector('optgroup');
    submit.disabled=model.disabled || !model.value || (!fixed && routes===null);
    again.hidden=fixed || !unchanged || loading;
    again.disabled=submit.disabled;
    retry.disabled=pending;
    $('ccClose').disabled=sending;
    submit.querySelector('svg').toggleAttribute('hidden',!importing);
    motion.text(submit.querySelector('span'),fixed?'单独导入':first?'保存并导入':unchanged?'完成':'保存选择');
    $('ccMode').hidden=!app.value;
    motion.text($('ccMode'),fixed?activation+'每次导入都会新增一项，改名或删除后需手动更新。':
      first?activation+'以后回到 TF 就能更换分组或模型。':
      unchanged?'已在 TF 保存。仅当 CC Switch 中没有 TF 时才需重新导入。':
      '保存后，下一条请求就会使用新的选择。无需重新导入。');
    const hint=app.value==='opencode' && !fixed?
      '在 OpenCode 的 /models 中搜索 tf-ccswitch-opencode。':notes[app.value];
    $('ccHint').hidden=!hint;
    motion.text($('ccHint'),hint??'');
    if (offline) motion.message(error,'本机免 Key 网关已断开，请检查访问方式后重试。');
    else if (!fixed && routes===null) motion.message(error,'无法读取 cc-switch.local.json，请检查格式和文件权限后重启 TF。');
  }

  function selectApp() {
    model.querySelector('option[value=""]')?.remove();
    model.value=saved()===undefined?'auto':saved()??'';
    if (!model.value) {
      const placeholder=new Option(saved()===null?'原分组已删除，请重新选择':'原选择暂不可用，请重新选择','');
      placeholder.disabled=true;
      model.prepend(placeholder);
      model.value='';
    }
    motion.message(error,'');
    refresh();
  }
  function options(ids) {
    const groups=new Map(), builtins=new Map(state.builtinGroups?.map(group=>[group.id,group.name]));
    const names={auto:'自动路由','auto-local':'仅用本地'};
    for (const id of ids) {
      const kind=Object.hasOwn(names,id)?'自动路由':builtins.has(id)?'内置分组':
        id.startsWith('group/')?'我的分组':'具体模型';
      if (!groups.has(kind)) {
        const group=element('optgroup');
        group.label=kind;
        groups.set(kind,group);
      }
      const name=names[id] || builtins.get(id);
      groups.get(kind).append(new Option(name?name+' · '+id:id,id));
    }
    model.replaceChildren(...groups.values());
    selectApp();
  }

  async function load() {
    const current=++generation;
    const previous=app.value;
    loading=true;
    retry.hidden=true;
    motion.message(error,'');
    app.replaceChildren(new Option('正在读取应用…',''));
    model.replaceChildren(new Option('正在读取本机模型…',''));
    refresh();
    try {
      const [targets,ids]=await Promise.all([call('CCSwitchApps'),call('CCSwitchModels')]);
      if (current!==generation) return;
      const names=new Map(state.ccSwitchApps.map(item=>[item.id,item.name]));
      const visible=targets.filter(id=>names.has(id));
      if (!visible.length) {
        app.replaceChildren(new Option('暂无可选应用',''));
        model.replaceChildren(new Option('请先选择应用',''));
        motion.message(error,'请在 CC Switch 中显示要接入的应用，然后重试。');
        retry.hidden=false;
        return;
      }
      app.replaceChildren(...visible.map(id=>new Option(names.get(id),id)));
      app.value=visible.includes(previous)?previous:
        visible.find(id=>Object.hasOwn(state.ccSwitchRoutes??{},id))??visible[0];
      options(ids);
    } catch {
      if (current!==generation) return;
      app.replaceChildren(new Option('应用列表暂不可用',''));
      model.replaceChildren(new Option('模型目录暂不可用',''));
      motion.message(error,'无法读取接入选项，请检查本机网关后重试。');
      retry.hidden=false;
    } finally {
      if (current===generation) { loading=false; refresh(); }
    }
  }
  function close() {
    if (sending) return;
    generation++;
    loading=false;
    motion.close(dialog);
  }
  $('ccSwitch').onclick=()=>{
    pin.checked=false;
    load();
    motion.open(dialog);
  };
  app.onchange=selectApp;
  pin.onchange=model.onchange=()=>{motion.message(error,'');refresh();};
  $('ccClose').onclick=close;
  dialog.oncancel=event=>{event.preventDefault();close();};
  retry.onclick=load;
  again.onclick=()=>save(true);
  $('ccForm').onsubmit=event=>{event.preventDefault();save(false);};

  async function save(reimport) {
    if (submit.disabled) return;
    const follow=!pin.checked;
    const importing=reimport || !follow || saved()===undefined;
    const changed=follow && saved()!==model.value;
    if (!changed && !importing) return close();
    const button=reimport?again:submit;
    sending=true;
    motion.message(error,'');
    button.setAttribute('aria-busy','true');
    refresh();
    let applied=false;
    try {
      if (changed) {
        await call('SaveCCSwitchRoute',app.value,model.value);
        applied=true;
      }
      if (importing) await call('AddToCCSwitch',app.value,model.value,follow);
      motion.close(dialog);
      notify(importing?'已打开 CC Switch，请确认导入':'已保存，下一条请求生效');
    } catch (failure) {
      const message=typeof failure==='string'?failure:failure?.message;
      const detail=message || '操作失败，请检查网关和 CC Switch 后重试。';
      motion.message(error,applied?'TF 已保存选择。'+detail:detail);
      retry.hidden=applied || reimport;
    } finally {
      if (changed) await poll();
      sending=false;
      button.removeAttribute('aria-busy');
      refresh();
    }
  }
  return {refresh,using};
})();
