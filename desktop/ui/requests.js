'use strict';

const renderRequests = (() => {
  const toggle = $('toggleSummary');
  const dialog = $('clearRequestsDialog');
  const confirm = $('confirmClearRequests');
  const cancel = $('cancelClearRequests');
  $('clearRequests').onclick = ()=>{
    motion.message($('clearRequestsError'),'');
    motion.open(dialog);
  };
  cancel.onclick = ()=>motion.close(dialog);
  dialog.oncancel = event=>{
    event.preventDefault();
    if (!confirm.disabled) motion.close(dialog);
  };
  confirm.onclick = async()=>{
    if (confirm.disabled) return;
    confirm.disabled = cancel.disabled = true;
    try {
      await call('ClearRequests');
      motion.close(dialog);
      await poll();
      notify('已清空请求记录');
    } catch (error) {
      motion.message($('clearRequestsError'),error?.message || '无法确认记录是否已清空，请检查网关状态后重试。');
    } finally {
      confirm.disabled = cancel.disabled = false;
    }
  };
  const limit = 5;
  let expanded = false;
  const labels = {pending:'请求中',completed:'已完成',failed:'失败',stream_failed:'流式中断',cancelled:'已取消'};
  const duration = ms => ms == null ? '—' : ms < 1000 ? Math.round(ms)+' ms' : (ms/1000).toFixed(2)+' s';
  const numbers = new Intl.NumberFormat('zh-CN');
  const tokens = value => value == null ? '—' : numbers.format(value);
  function addUsage(total, record) {
    for (const key of ['inputTokens','outputTokens']) {
      if (record[key] != null) total[key] = (total[key] ?? 0) + record[key];
    }
  }
  function tokenCells(row, record) {
    row.append(element('td',tokens(record.inputTokens)),element('td',tokens(record.outputTokens)));
  }
  const date = new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit'});
  const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});

  const range = $('requestRange');
  let days = 1, current = 1, data, key, seq = 0;
  function bounds(now) {
    if (!days) return [0,8640000000000000];
    const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
    return [+new Date(y,m,d-days+1), +new Date(y,m,d+1)];
  }
  function draw({ requests, groups, count, pages }) {
    const filtered = !count && state.hasRequests && days;
    $('requestsEmpty').hidden = !!count;
    $('requestReport').hidden = !count;
    $('requestsEmptyTitle').textContent = filtered?'所选时段暂无请求':'暂无请求记录';
    $('requestsEmptyHint').hidden = !!filtered;
    $('showAllRequests').hidden = !filtered;
    $('requestsConnect').hidden = !!filtered;
    const totals = {};
    for (const group of groups) addUsage(totals,group);
    const rows = [];
    for (const record of requests) {
      const {model,requestedModel,status,at,attempts,durationMs} = record;
      const row = element('tr');
      const timestamp = element('td',clock.format(at));
      const year = new Date(at).getFullYear();
      timestamp.prepend(element('small',(year===new Date().getFullYear()?'':year+'/')+date.format(at)));
      const result = element('td',labels[status],status);
      if (attempts>1) result.append(element('small',attempts+' 次尝试'));
      row.append(timestamp,element('td',requestedModel || '—'),element('td',model || (status==='pending'?'等待路由':'未路由')),
        result,element('td',duration(durationMs)));
      tokenCells(row,record);
      rows.push(row);
    }
    toggle.hidden = groups.length<=limit;
    if (toggle.hidden) expanded = false;
    toggle.setAttribute('aria-expanded',String(expanded));
    toggle.textContent = expanded?'收起':'展开全部';
    $('summaryCount').textContent = (groups.filter(group=>group.model).length)+' 个模型 · 输入 '+
      tokens(totals.inputTokens)+' Token · 输出 '+tokens(totals.outputTokens)+' Token';
    $('detailCount').textContent = numbers.format(count)+' 条';
    $('requestPager').hidden = pages<=1;
    $('requestPageNumber').textContent = current+' / '+pages;
    $('firstRequests').disabled = $('prevRequests').disabled = current===1;
    $('lastRequests').disabled = $('nextRequests').disabled = current===pages;
    $('requestSummary').replaceChildren(...groups.slice(0,expanded?groups.length:limit).map(group=>{
      const {model,count,ended,success,ms} = group;
      const row = element('tr');
      row.append(element('td',model || '未路由'),element('td',count),
        element('td',ended?Number((success*100/ended).toFixed(1))+'%':'—'),
        element('td',ended?duration(ms/ended):'—'));
      tokenCells(row,group);
      return row;
    }));
    $('requestDetails').replaceChildren(...rows);
  }
  async function render() {
    const [from,until] = bounds(new Date());
    const next = [state.requestRevision,state.hasRequests,state.status,from,until,current].join('/');
    if (key===next) return;
    motion.select(range,false);
    key = next;
    const ticket = ++seq;
    motion.message($('requestHistoryWarning'),state.requestHistoryWarning || '');
    if (!ready() || !state.hasRequests) {
      current = 1;
      data = {requests:[],groups:[],count:0,pages:1};
      draw(data);
      return;
    }
    try {
      const result = await call('RequestHistory',from,until,current);
      if (seq!==ticket) return;
      current = result.page;
      data = result;
      draw(data);
    } catch {
      if (seq!==ticket) return;
      key = undefined;
      $('requestsEmpty').hidden = $('requestReport').hidden = true;
      motion.message($('requestHistoryWarning'),'无法读取请求记录，正在重试…');
    }
  }
  function selectRange(value) {
    if (days===value) return;
    days = value;
    current = 1;
    expanded = false;
    for (const item of range.querySelectorAll('button')) item.setAttribute('aria-pressed',String(+item.dataset.days===days));
    motion.select(range);
    render();
  }
  for (const item of range.querySelectorAll('button')) item.onclick = ()=>selectRange(+item.dataset.days);
  function turn(number) {
    current = Math.min(data.pages,Math.max(1,number));
    render();
  }
  $('firstRequests').onclick = ()=>turn(1);
  $('prevRequests').onclick = ()=>turn(current-1);
  $('nextRequests').onclick = ()=>turn(current+1);
  $('lastRequests').onclick = ()=>turn(data.pages);
  toggle.onclick = ()=>{ expanded = !expanded; draw(data); };
  $('showAllRequests').onclick = ()=>selectRange(0);
  $('requestsConnect').onclick = ()=>go('connect');
  return render;
})();
