'use strict';
const updateButton=$('update'), autoDownload=$('autoDownload');
let updateState, installing=false, changingDownload=false, latestUpdatePoll=0;

function renderUpdate() {
  const {available,version,source,preparing,percent,busy}=updateState;
  const pending=installing || preparing;
  const release=[source,version].filter(Boolean).join(' · ');
  const progress=percent>=0?'下载 '+percent+'%':'准备重启…';
  const label=pending?progress:'更新';
  updateButton.hidden=!available && !pending;
  updateButton.disabled=pending || busy || changingDownload;
  updateButton.setAttribute('aria-busy',String(pending));
  const action=pending?label:busy?'任务结束后可更新并重启':'更新并重启';
  updateButton.title=release?action+'（'+release+'）':action;
  updateButton.setAttribute('aria-label',updateButton.title);
  if (updateButton.lastElementChild.textContent!==label) updateButton.lastElementChild.textContent=label;

  autoDownload.disabled=pending || changingDownload;
  autoDownload.setAttribute('aria-checked',String(updateState.autoDownload));
  let hint=updateState.autoDownload?'后台下载，点击「更新」后安装并重启。':'点击「更新」后才下载、安装并重启。';
  if (updateState.autoDownload && percent>=0 && !pending) hint='正在后台下载 '+release+'，已完成 '+percent+'%。';
  $('updateHint').textContent=hint;
}

async function pollUpdates() {
  const seq=++latestUpdatePoll;
  try {
    const status=await call('UpdateStatus');
    if (seq!==latestUpdatePoll) return;
    updateState=status;
    renderUpdate();
  } catch {
    if (seq!==latestUpdatePoll) return;
    updateButton.disabled=autoDownload.disabled=true;
    $('updateHint').textContent='暂时无法获取更新状态，正在重试…';
  }
}
updateButton.onclick=async()=>{
  installing=true;
  renderUpdate();
  try { await call('InstallUpdate'); }
  catch (error) {
    installing=false;
    notify(error?.message || (typeof error==='string' && error) || '更新失败，请重试');
    await pollUpdates();
  }
};
autoDownload.onclick=async()=>{
  changingDownload=true;
  renderUpdate();
  try { await call('SetAutoDownload',!updateState.autoDownload); }
  catch { notify('无法保存自动下载设置，请重试'); }
  finally { changingDownload=false; await pollUpdates(); }
};
pollUpdates();
setInterval(pollUpdates,2000);
