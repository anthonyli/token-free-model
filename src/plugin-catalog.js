import { GatewayError } from './errors.js';
import { registrySnapshot, taggedSnapshot } from './plugin-registry.js';

const npmProviders = 'https://registry.npmjs.org/-/v1/search?text=%40magpie-community%2Fopencode-&size=250';
const npmName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const repository = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_][a-z0-9_.-]{0,99}$/i;
const exactVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const communityProvider = /^@magpie-community\/opencode-[a-z0-9._-]+-auth$/;
const kinds = new Set(['provider', 'agent', 'tools', 'middleware', 'page']);

// Discovery hints for these specific packages, never a model entitlement.
// https://docs.aws.amazon.com/quick/latest/userguide/standalone-plans.html
const quickRepos = new Map([
  ['magpie-aws-quick', 'httpdone/magpie-aws-quick'],
  ['magpie-aws-quick-native', 'lingion/magpie-aws-quick-native'],
]);

function text(value, limit = 512) {
  if (typeof value !== 'string') return '';
  return value.slice(0, limit).toWellFormed().replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

function tags(values) {
  return Array.isArray(values) ? values.slice(0, 24).map(tag => text(tag, 64)).filter(Boolean) : [];
}

function validName(name) {
  return typeof name === 'string' && name.length <= 214 && npmName.test(name) &&
    !['node_modules', 'favicon.ico'].includes(name.split('/').at(-1));
}

function validVersion(value) {
  return typeof value === 'string' && value.length <= 64 && exactVersion.test(value);
}

function repoFromLink(value) {
  const link = typeof value === 'string' ? value : value?.url;
  if (typeof link !== 'string') return;
  const repo = link.match(/^(?:(?:git\+)?(?:https?|git|ssh):\/\/(?:git@)?github\.com\/|git@github\.com:)([^?#]+?)\/?(?:[?#].*)?$/i)?.[1]?.replace(/\.git$/i, '');
  if (repo && repository.test(repo)) return repo;
}

function searchable(pkg, includeOwner = true) {
  // An owner's username can contain "free" even when their plugin does not.
  const name = includeOwner ? pkg.name : pkg.name.split('/').at(-1);
  return [name, pkg.displayName, pkg.description, pkg.searchText, pkg.trial, includeOwner ? pkg.repo : '',
    ...(pkg.keywords ?? []).map(tag => '#' + tag)].join(' ').toLowerCase();
}

// Registry entries own localized names, plugin kinds and community status.
// Additional indexes can supply an exact version and extra searchable text.
function merge(catalog, item) {
  const key = item.name.toLowerCase();
  const pkg = catalog.get(key) ?? { name: item.name, source: item.source, kind: 'unknown' };
  if (pkg.kind === 'unknown' && kinds.has(item.kind)) pkg.kind = item.kind;
  if (validVersion(item.version)) pkg.version = item.version;
  if (Number.isSafeInteger(item.stars) && item.stars >= 0) pkg.stars = item.stars;
  if (item.displayName) pkg.displayName ??= item.displayName;
  const descriptions = new Set([pkg.description, pkg.searchText, item.description, item.english].filter(Boolean));
  if (descriptions.size) {
    const [first, ...others] = descriptions;
    pkg.description = first;
    if (others.length) pkg.searchText = text(others.join(' '), 1024);
  }
  const keywords = [...new Set([...(pkg.keywords ?? []), ...item.keywords])];
  if (keywords.length) pkg.keywords = keywords.slice(0, 48);
  if (quickRepos.has(pkg.name)) {
    pkg.repo = quickRepos.get(pkg.name);
    pkg.trial = '新账号 Plus 试用 30 天';
  } else if (item.repo) pkg.repo ??= item.repo;
  pkg.isFree = /free|免费|trial|试用|限时体验/.test(searchable(pkg, false));
  catalog.set(key, pkg);
}

function taggedSpec(entry) {
  if (typeof entry?.repo !== 'string' || !repository.test(entry.repo)) return false;
  return entry.spec === 'github:' + entry.repo ||
    (validName(entry.package) && entry.spec === entry.package);
}

// Some tagged repositories omit kind even though the description explicitly
// names a page, tool or middleware. Never override an explicit registry kind.
function taggedKind(entry) {
  if (entry.kind) return entry.kind === 'hooks' ? 'middleware' : entry.kind;
  const summary = [entry.description, entry.summary?.zh, entry.summary?.en].map(s => text(s)).join(' ');
  if (/页面插件|\bpage plug-?in\b|\bmagpie page:/i.test(summary)) return 'page';
  if (/工具插件|\btools? plug-?in\b/i.test(summary)) return 'tools';
  if (/中间件插件|\bmiddleware plug-?in\b/i.test(summary)) return 'middleware';
  if (/\bagent\s*(插件|plug-?in\b)/i.test(summary)) return 'agent';
  return 'provider';
}

function collect(entries, tagged = [], npm = []) {
  const catalog = new Map();
  for (const entry of entries) {
    if (!validName(entry?.package)) continue;
    const providers = tags(entry.providers);
    merge(catalog, {
      name: entry.package, displayName: text(entry.name, 128),
      source: entry.community === true ? 'community' : 'npm',
      kind: entry.kind ?? (providers.length ? 'provider' : 'unknown'),
      description: text(entry.summary?.zh || entry.description || entry.summary),
      english: text(entry.summary?.en), keywords: [...providers, ...tags(entry.keywords)],
    });
  }
  // Magpie's tagged index already checks the repository's manifest. A GitHub
  // spec retains the owner, even if its package name matches a published fork.
  for (const entry of tagged) {
    if (!taggedSpec(entry)) continue;
    const repo = entry.repo;
    const github = entry.spec === 'github:' + repo;
    const kind = taggedKind(entry);
    merge(catalog, {
      name: entry.spec, repo, kind, source: github ? 'github' : 'npm',
      displayName: text(entry.name || entry.package || repo.split('/')[1], 128),
      description: text(entry.summary?.zh || entry.description), english: text(entry.summary?.en),
      version: entry.version, stars: entry.stars, keywords: [...tags(entry.providers), ...tags(entry.keywords)],
    });
  }
  for (const row of npm) {
    const pkg = row?.package;
    if (!validName(pkg?.name) || !validVersion(pkg.version)) continue;
    const provider = communityProvider.test(pkg.name);
    if (!provider && !catalog.has(pkg.name)) continue;
    merge(catalog, {
      name: pkg.name, source: 'npm', kind: provider ? 'provider' : 'unknown', version: pkg.version,
      description: text(pkg.description), repo: repoFromLink(pkg.links?.repository ?? pkg.repository),
      keywords: tags(pkg.keywords),
    });
  }
  return [...catalog.values()];
}

export function bundledPlugins() {
  return collect(registrySnapshot, taggedSnapshot);
}

// Search terms stay local. Fetch only metadata, with time for one mirror
// within the desktop's 30 s request deadline.
async function read(request, url) {
  const response = await request(url, {
    redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { Accept: url.startsWith('https://api.github.com/') ? 'application/vnd.github.raw+json' : 'application/json' },
  });
  if (!response.ok) throw new Error('catalog unavailable');
  return response.json();
}

async function index(request, file, ref) {
  const sources = [
    'https://api.github.com/repos/magpie-community/plugins/contents/' + file + (ref === 'main' ? '' : '?ref=' + ref),
    'https://cdn.jsdelivr.net/gh/magpie-community/plugins@' + ref + '/' + file,
  ];
  for (const url of sources) {
    try {
      const data = await read(request, url);
      if (!Array.isArray(data?.plugins)) continue;
      const valid = ref === 'main' ? entry => validName(entry?.package) : taggedSpec;
      if (data.plugins.some(valid)) return data.plugins;
    } catch { /* Try the alternate host for this index. */ }
  }
  return null;
}

export async function discoverPlugins(request = fetch) {
  const [registry, tagged, npm] = await Promise.all([
    index(request, 'registry.json', 'main'),
    index(request, 'tagged.json', 'dist'),
    read(request, npmProviders).then(data => Array.isArray(data?.objects) ? data.objects : null).catch(() => null),
  ]);
  if (!registry && !tagged && !npm) {
    throw new GatewayError('无法读取插件目录，请检查网络后重试', { code: 'plugin_catalog_error' });
  }
  const warnings = [];
  if (!registry) warnings.push('社区登记表暂时无法读取，已使用内置版本。');
  if (!tagged) warnings.push('GitHub 第三方插件目录暂时无法读取，已使用内置版本。');
  if (!npm) warnings.push('npm 供应商目录暂时无法读取。');
  const packages = collect(registry ?? registrySnapshot, tagged ?? taggedSnapshot, npm ?? []);
  // Reserve headroom below the desktop IPC line limit.
  let bytes = 0;
  for (const [i, pkg] of packages.entries()) {
    bytes += Buffer.byteLength(JSON.stringify(pkg)) + 1;
    if (bytes > 7 * 1024 * 1024) {
      packages.length = i;
      warnings.push('目录超出显示上限，已省略部分结果。');
      break;
    }
  }
  return { packages, warnings };
}

export function filterPlugins(packages, query = '') {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return packages.filter(pkg => {
    const content = searchable(pkg);
    return terms.every(term => term === 'free' || term === '免费' ? pkg.isFree : content.includes(term));
  }).sort((a, b) => a.name.localeCompare(b.name));
}

export async function searchPackages(query = '', request = fetch) {
  return filterPlugins((await discoverPlugins(request)).packages, query);
}
