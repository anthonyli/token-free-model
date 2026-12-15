'use strict';
const updateButton=$('update'), autoDownload=$('autoDownload');
const updateIcon=updateButton.querySelector('use');
let updateState, failedUpdate, installing=false, changingDownload=false, latestUpdatePoll=0;

function renderUpdate() {
  const {available,version,source,preparing,percent,busy}=updateState;
  const pending=installing || preparing;
  const downloading=percent>=0;
  const inProgress=pending || downloading;
  const release=[source,version].filter(Boolean).join(' · ');
  if (!available || failedUpdate?.source!==source || failedUpdate?.version!==version) failedUpdate=undefined;
  const progress=downloading?'下载 '+percent+'%':'准备更新…';
  const label=inProgress?progress:failedUpdate?'重试并重启':'更新并重启';
  updateButton.hidden=!available && !inProgress;
  updateButton.disabled=inProgress || busy || changingDownload;
  updateButton.setAttribute('aria-busy',String(inProgress));
  const action=busy && !inProgress?'请求结束后可更新并重启':label;
  updateButton.title=release?action+'（'+release+'）':action;
  updateButton.setAttribute('aria-label',updateButton.title);
  const symbol=downloading?'#downloadProgress':pending || failedUpdate?'#refresh':'#up';
  if (downloading) updateIcon.style.setProperty('--remaining',100-percent);
  if (updateIcon.getAttribute('href')!==symbol) {
    updateIcon.setAttribute('href',symbol);
    motion.change(updateIcon.parentNode);
  }
  motion.text(updateButton.lastElementChild,label);

  autoDownload.disabled=pending || changingDownload;
  autoDownload.setAttribute('aria-busy',String(changingDownload));
  autoDownload.setAttribute('aria-checked',String(updateState.autoDownload));
  let hint=updateState.autoDownload?'后台下载，点击「更新并重启」后安装。':'点击「更新并重启」后才会下载并安装。';
  if (updateState.autoDownload && downloading && !pending) hint='正在后台下载 '+release+'，已完成 '+percent+'%。';
  motion.text($('updateHint'),hint);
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
    updateButton.hidden=true;
    updateButton.disabled=autoDownload.disabled=true;
    updateButton.removeAttribute('aria-busy');
    autoDownload.removeAttribute('aria-busy');
    motion.text($('updateHint'),'暂时无法获取更新状态，正在重试…');
  }
}
updateButton.onclick=async()=>{
  const target=updateState;
  installing=true;
  renderUpdate();
  try { await call('InstallUpdate'); }
  catch (error) {
    installing=false;
    failedUpdate=target;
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
