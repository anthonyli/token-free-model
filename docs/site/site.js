// Every link works without JavaScript. Enhance the desktop links with local dialogs.
for (const link of document.querySelectorAll('[data-dialog]')) {
  const dialog = document.getElementById(link.dataset.dialog);
  if (!dialog?.showModal) continue;
  link.setAttribute('aria-haspopup', 'dialog');
  const close = document.createElement('button');
  close.className = 'close';
  close.setAttribute('aria-label', '关闭');
  close.textContent = '×';
  close.onclick = () => dialog.close();
  dialog.prepend(close);
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right ||
        event.clientY < box.top || event.clientY > box.bottom) dialog.close();
  });
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    dialog.showModal();
    dialog.scrollTop = 0;
  });
}

const tabs = document.querySelector('.tabs');
if (tabs) {
  tabs.hidden = false;
  const buttons = [...tabs.querySelectorAll('button')];
  function showExample() {
    const current = buttons.find(b => '#' + b.getAttribute('aria-controls') === location.hash) || buttons[0];
    for (const button of buttons) {
      button.setAttribute('aria-pressed', String(button === current));
      document.getElementById(button.getAttribute('aria-controls')).hidden = button !== current;
    }
  }
  for (const button of buttons) {
    button.onclick = () => {
      history.replaceState(null, '', '#' + button.getAttribute('aria-controls'));
      showExample();
    };
  }
  showExample();
  window.addEventListener('hashchange', showExample);
}

for (const pre of document.querySelectorAll('pre')) {
  const button = document.createElement('button');
  button.textContent = '复制';
  button.onclick = async () => {
    const code = pre.querySelector('code');
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = '已复制';
    } catch {
      window.getSelection().selectAllChildren(code);
      button.textContent = '已选中，请手动复制';
    }
    setTimeout(() => { button.textContent = '复制'; }, 2000);
  };
  pre.prepend(button);
}

const repository = 'anthonyli/token-free-model';
const releases = 'https://github.com/' + repository + '/releases';

function renderHistory(items) {
  const history = document.querySelector('.history');
  if (!history) return;
  const articles = items.map(item => {
    const url = releases + '/tag/' + item.tag_name;
    const existing = [...history.children].find(row => row.querySelector('a').href === url);
    if (existing) return existing;
    const row = document.createElement('article');
    const link = document.createElement('a');
    link.href = url;
    link.textContent = item.tag_name + ' ↗';
    const date = document.createElement('time');
    date.dateTime = item.published_at.slice(0, 10);
    date.textContent = date.dateTime.replaceAll('-', '.');
    const text = document.createElement('p');
    // New releases follow .github/RELEASE_TEMPLATE.md. Never insert remote HTML.
    const body = item.body || '';
    const line = (body.split(/^## 本版变化.*$/m)[1] || body).split(/^## /m)[0].trim().split('\n')[0];
    const summary = line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*`]/g, '').replace(/^- /, '');
    text.textContent = summary ? summary.slice(0, 140) + (summary.length > 140 ? '…' : '') : '点击版本号，在 GitHub 查看完整更新说明。';
    row.append(link, date, text);
    return row;
  });
  history.replaceChildren(...articles);
}

// Only offer a release when the desktop installers, SDK and checksums are all present.
function packagesFor(tag) {
  const version = tag.slice(1);
  const files = { tgz: 'token-free-model-' + version + '.tgz', SHA256SUMS: 'SHA256SUMS' };
  for (const key of ['macos-arm64.dmg', 'macos-amd64.dmg', 'windows-amd64-setup.exe', 'windows-amd64.zip']) {
    files[key] = 'TFM-' + version + '-' + key;
  }
  return files;
}

async function refresh() {
  const response = await fetch('https://api.github.com/repos/' + repository + '/releases?per_page=6', {
    signal: AbortSignal.timeout(5500),
  });
  if (!response.ok) return;
  const items = (await response.json()).filter(item =>
    !item.draft && !item.prerelease && /^v\d+\.\d+\.\d+$/.test(item.tag_name) && item.published_at
  ).sort((a, b) => b.published_at.localeCompare(a.published_at));
  const latest = items.find(item => {
    const assets = new Set(item.assets.filter(a => a.state === 'uploaded').map(a => a.name));
    return Object.values(packagesFor(item.tag_name)).every(name => assets.has(name));
  });
  renderHistory(items.slice(0, 3));
  if (!latest || latest.tag_name === document.querySelector('[data-version]').textContent) return;
  const tag = latest.tag_name;
  const files = packagesFor(tag);
  const base = releases + '/download/' + tag + '/';
  document.querySelectorAll('[data-release]').forEach(a => { a.href = releases + '/tag/' + tag; });
  document.querySelectorAll('[data-version]').forEach(label => { label.textContent = tag; });
  document.querySelectorAll('[data-file]').forEach(a => { a.href = base + files[a.dataset.file]; });
  document.querySelectorAll('[data-package]').forEach(code => { code.textContent = base + files.tgz; });
  const date = document.querySelector('[data-date]');
  if (date) {
    date.dateTime = latest.published_at.slice(0, 10);
    date.textContent = date.dateTime.replaceAll('-', '.');
  }
}

refresh().catch(() => { /* Static links are already usable. */ });
