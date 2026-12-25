'use strict';
const updateButton=$('update'), autoDownload=$('autoDownload');
const checkUpdates=$('checkUpdates');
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

  const {currentVersion,onlineVersion,onlineCheck}=updateState;
  const manual=onlineCheck==='manual';
  autoDownload.hidden=manual;
  motion.text(checkUpdates,manual?'前往 GitHub':'检查更新');
  const checking=onlineCheck==='checking';
  const unavailable=onlineCheck==='unavailable';
  motion.text($('currentVersion'),currentVersion?'TF v'+currentVersion:'开发版');
  const checkHint={
    manual:'Windows 版请从 GitHub 下载最新安装包或免安装版。',
    checking:'正在检查 GitHub 正式版…',
    checked:onlineVersion?'GitHub 有新版本 v'+onlineVersion:'GitHub 暂无可用更新',
    failed:'未能完成 GitHub 更新检查，请重试。',
    offline:'已关闭 GitHub 检查，仅检查本机更新。',
    unavailable:'请使用打包后的 TF 检查更新。',
  }[onlineCheck];
  motion.text($('checkHint'),checkHint || '从 GitHub 检查正式版');
  checkUpdates.disabled=pending || checking || unavailable || onlineCheck==='offline';
  checkUpdates.setAttribute('aria-busy',String(checking));
  autoDownload.disabled=unavailable || pending || changingDownload;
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
    updateButton.disabled=autoDownload.disabled=checkUpdates.disabled=true;
    checkUpdates.removeAttribute('aria-busy');
    motion.text($('checkHint'),'暂时无法获取更新状态，正在重试…');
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
checkUpdates.onclick=async()=>{
  checkUpdates.disabled=true;
  try { await call('CheckForUpdates'); }
  catch { notify(updateState?.onlineCheck==='manual'?'无法打开 GitHub，请检查默认浏览器':'无法检查 GitHub 更新，请重试'); }
  finally { await pollUpdates(); }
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
