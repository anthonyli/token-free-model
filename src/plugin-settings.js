import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizePlugin } from './config.js';
import { readPrivateSettings, save } from './desktop-settings.js';
import { PluginHost, pluginLoginOperation } from './plugin-host.js';
import { installPackage, listPackages, removePackage, resolvePackage, resolvePluginSpec, validatePackage } from './plugin-packages.js';
import { bundledPlugins, discoverPlugins, searchPackages } from './plugin-catalog.js';
import { GatewayError } from './errors.js';
import { community } from './presets.js';

const file = 'plugins.local.json';
const presets = new Map(community.map(([id, prefix, pkg, entry]) =>
  [id, { prefix, package: pkg, provider: id, export: entry }]));

function fail(message) {
  throw Object.assign(new Error(message), { safeMessage: message });
}

// A preset belongs to the original package, entry point and account. A
// community package cannot claim its ID or inherit another channel's key.
function validate(id, item) {
  const invalid = () => fail('插件配置无效，请检查来源 ID、插件名称和入口');
  if (!item || typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(id) ||
      typeof item.enabled !== 'boolean' || typeof item.export !== 'string' ||
      item.export.length > 128 || !item.export ||
      (item.key !== undefined && (typeof item.key !== 'string' || !/^[!-~]{1,4096}$/.test(item.key) || item.anonymous)) ||
      Object.keys(item).some(k => !['package', 'provider', 'export', 'enabled', 'anonymous', 'key'].includes(k))) invalid();
  try { normalizePlugin({ ...item, mode: 'chat' }); }
  catch { invalid(); }
  const fixed = presets.get(id);
  if (fixed) {
    if (!sameEntry(fixed, item)) invalid();
  } else if (id !== 'plugin-' + item.provider.toLowerCase() ||
      presets.has(item.provider.toLowerCase()) || /^(?:tfm|token-free-model|open-free-llm|doubao-work(?:-.*)?)$/i.test(item.provider) ||
      item.package.split('/').at(-1) === 'token-free-model-plugin') invalid();
}

function sameEntry(a, b) {
  return a.package === b.package && a.provider === b.provider && a.export === b.export;
}

function read(dir) {
  let entries;
  try { entries = readPrivateSettings(dir, file); }
  catch { fail('无法读取 plugins.local.json，请检查文件格式和权限（0600）'); }
  for (const [id, item] of Object.entries(entries)) validate(id, item);
  return entries;
}

function external(env, id) {
  const prefix = presets.get(id)?.prefix ?? id.toUpperCase().replace(/[.-]/g, '_');
  return Object.keys(env).some(k => k.startsWith(prefix + '_') && env[k] &&
    !(id === 'workbuddy' && k.startsWith('WORKBUDDY_AI_')));
}

function provider(id, item) {
  return {
    id, kind: 'opencode', free: true, priority: 45, apiKey: item.key,
    plugin: { package: item.package, provider: item.provider, export: item.export,
      mode: 'chat', anonymous: !!item.anonymous, settings: { free_only: true } },
  };
}

export function applyPluginSettings(env, dir) {
  return Object.entries(read(dir)).filter(([id, item]) => item.enabled && !external(env, id))
    .map(([id, item]) => provider(id, item));
}

// The CLI can authorize a saved channel before it is admitted to routing.
export function findManagedPlugin(id, env, dir) {
  const entries = read(dir);
  if (Object.hasOwn(entries, id) && !external(env, id)) return provider(id, entries[id]);
}

function accountDirectory(root, id) {
  const accounts = join(root, 'accounts');
  const folder = join(accounts, id);
  for (const path of [root, accounts, folder]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) fail('插件授权目录无效');
  }
  return folder;
}

function authorized(root, id, item) {
  try {
    const saved = readPrivateSettings(accountDirectory(root, id), 'auth.json');
    return saved.package === item.package && saved.provider === item.provider &&
      (saved.auth?.type === 'oauth' ? !!saved.auth.access : saved.auth?.type === 'api' && !!saved.auth.key);
  } catch { return false; }
}

function describe(entries, env, root) {
  const ids = new Set(Object.keys(entries));
  for (const id of presets.keys()) if (external(env, id)) ids.add(id);
  return Array.from(ids, id => {
    const locked = external(env, id);
    const fixed = locked && presets.get(id);
    const item = fixed || entries[id];
    return { id, package: item.package, provider: item.provider, export: item.export,
      enabled: locked ? !!fixed && env[fixed.prefix + '_PLUGIN'] === '1' : item.enabled,
      hasKey: locked ? !!fixed && !!env[fixed.prefix + '_API_KEY'] : !!item.key,
      authorized: !!root && authorized(root, id, item), anonymous: !!item.anonymous, external: locked };
  });
}

function update(request, old) {
  const next = { ...old, enabled: request.enabled };
  for (const field of ['package', 'provider', 'export', 'anonymous']) {
    if (request[field] !== undefined) next[field] = request[field];
  }
  if (old && !sameEntry(next, old)) fail('该来源 ID 已绑定其他插件入口，请先删除旧配置');
  if (request.key !== undefined && typeof request.key !== 'string') fail('插件 Key 格式无效');
  if (request.key?.trim()) next.key = request.key.trim();
  else if (next.anonymous) delete next.key;
  validate(request.id, next);
  return next;
}

function validURL(raw) {
  if (typeof raw !== 'string' || raw.length > 16384) return false;
  const url = URL.parse(raw);
  return url && !url.username && !url.password && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
}

// An immediate reload rejection must not accidentally leave the new key
// enabled on the next launch. Preserve any intervening edits by the CLI.
function commit(dir, entries, id, old, apply) {
  if (Buffer.byteLength(JSON.stringify(entries)) > 1024 * 1024) fail('插件配置过大');
  save(file, entries, dir);
  if (!old?.enabled && !entries[id]?.enabled) return;
  try { apply(id); }
  catch {
    const current = read(dir);
    if (!isDeepStrictEqual(current[id], entries[id])) fail('插件配置已变更，请重新查看');
    if (old) current[id] = old;
    else delete current[id];
    save(file, current, dir);
    fail('网关未能应用插件设置，已恢复原配置');
  }
}

// Desktop IPC and local administration only. No provider keys or login
// credentials in public state, command lines or diagnostics.
export function createPluginController({ dir, settings, apply }) {
  let login, inspector, busy = false, closed = false;
  let catalog;
  function metadata(pkg) {
    catalog ??= bundledPlugins();
    const id = pkg.spec?.startsWith('github:') ? pkg.spec.split('#')[0] : pkg.name;
    const item = catalog.find(row => row.name.toLowerCase() === id.toLowerCase());
    return item ? { ...pkg, kind: item.kind, displayName: item.displayName } : pkg;
  }
  function stop(session = login) {
    if (!session) return;
    if (session === login) login = undefined;
    clearTimeout(session.timer);
    session.host.close();
  }

  async function run(request) {
    const { op, id } = request ?? {};
    if (closed) fail('网关已关闭');
    if (op === 'cancel') {
      if (login?.id === id) stop();
      return {};
    }
    const exclusive = !['list', 'search', 'discover', 'resolve'].includes(op);
    if (exclusive) {
      if (busy) fail('正在处理其他插件操作，请稍后重试');
      busy = true;
    }
    try {
      const current = settings();
      if (current.path || current.dir !== dir) {
        if (op === 'list') return { readOnly: true, packages: [], providers: [] };
        fail('当前使用自定义配置，请在配置文件中管理插件');
      }
      const { env } = current;
      const root = env.GATEWAY_PLUGIN_DIR || join(dir, 'plugins');
      const entries = read(dir);
      if (op === 'list') return { readOnly: false, packages: listPackages(root).map(metadata), providers: describe(entries, env, root) };
      if (login && op !== 'finish') fail('请先完成或取消当前插件授权');
      if (op === 'discover') {
        if (request.offline) return { packages: catalog ??= bundledPlugins(), warnings: [] };
        const result = await discoverPlugins();
        catalog = result.packages;
        return result;
      }
      if (op === 'resolve') return metadata(await resolvePluginSpec(request.spec));
      if (op === 'search') return await searchPackages(request.query);
      if (op === 'install' || op === 'remove') {
        const github = op === 'install' && request.spec?.startsWith('github:');
        const name = validatePackage(op === 'remove' ? request.package :
          github ? request.name : request.spec.slice(0, request.spec.lastIndexOf('@')));
        const active = describe(entries, env).filter(s => s.package === name && s.enabled);
        if (active.length && (op === 'remove' || listPackages(root).some(p => p.name === name))) {
          fail('请先停用正在使用此插件的所有来源');
        }
        if (op === 'install') {
          if (request.name && request.name !== name) fail('插件与确认的包名不一致');
          await installPackage(root, request.spec, { name, originalName: request.originalName, version: request.version });
          for (const source of active) apply(source.id);
        } else await removePackage(root, name);
        return {};
      }
      if (op === 'inspect') {
        inspector = new PluginHost(root, { id: '_inspect', plugin: { package: validatePackage(request.package) } });
        try {
          const manifest = await inspector.start(AbortSignal.timeout(20_000), true);
          if (!manifest.length) fail('未发现兼容的 OpenCode 供应商入口');
          return manifest;
        } finally { inspector.close(); inspector = undefined; }
      }
      if (typeof id !== 'string') fail('缺少插件来源 ID');
      if (external(env, id)) fail('该插件由环境配置管理，请在原处修改');
      const old = Object.hasOwn(entries, id) ? entries[id] : undefined;
      if (op !== 'save' && !old) fail('请先保存插件来源');
      if (op === 'begin' || op === 'authorize') {
        if (old.key || old.anonymous) fail('请先停用现有 Key 或匿名访问');
        accountDirectory(root, id);
        const host = new PluginHost(root, provider(id, old));
        const session = login = { host, id, root, item: old };
        session.timer = setTimeout(() => stop(session), 300_000);
        session.timer.unref?.();
        try {
          const signal = AbortSignal.timeout(op === 'authorize' ? 60_000 : 20_000);
          const manifest = await host.start(signal);
          const method = request.method;
          const selected = manifest[0]?.methods[method];
          if (!Number.isSafeInteger(method) || pluginLoginOperation(selected) !== op) fail('请选择插件支持的免填表授权方式');
          if (op === 'authorize') {
            await host.call('authorize', { method }, signal);
            if (old.enabled) apply(id);
            stop(session);
            return {};
          }
          const result = await host.call('begin', { method }, signal);
          if (!validURL(result.url)) fail('插件返回的授权地址无效');
          session.method = result.method;
          return { url: result.url, method: result.method, instructions: result.instructions,
            ...(result.manual ? { manual: true } : {}) };
        } catch (error) { stop(session); throw error; }
      }
      if (op === 'finish') {
        const session = login;
        if (!session || session.id !== id) fail('授权已取消或过期，请重新登录');
        try {
          if (session.root !== root || !sameEntry(old, session.item) || old.key || old.anonymous) fail('插件配置已改变，请重新登录');
          const code = request.code?.trim();
          if (session.method === 'code' && !code) fail('请输入授权码');
          await session.host.call('finish', { code }, AbortSignal.timeout(300_000));
          if (old.enabled) apply(id);
          return {};
        } finally { stop(session); }
      }
      let revoke;
      if (op === 'save') {
        const next = update(request, old);
        if (next.enabled || !old) resolvePackage(root, next.package);
        if (next.enabled && !next.key && !next.anonymous && !authorized(root, id, next)) fail('请先按插件支持的方式完成授权');
        entries[id] = next;
      } else if (op === 'delete') {
        delete entries[id];
      } else if (op === 'logout') {
        const folder = accountDirectory(root, id);
        const auth = readPrivateSettings(folder, 'auth.json');
        if (auth.package === old.package && auth.provider === old.provider) revoke = join(folder, 'auth.json');
        entries[id] = { ...old, enabled: false, anonymous: false };
        delete entries[id].key;
      } else fail('未知插件操作');
      commit(dir, entries, id, old, apply);
      if (revoke) {
        try { rmSync(revoke, { force: true }); }
        catch { fail('渠道已停用，无法清除本机授权，请检查文件权限'); }
      }
      return {};
    } catch (error) {
      if (op === 'finish' && login?.id === id) stop();
      if (error?.safeMessage) throw error;
      if (['resolve', 'install'].includes(op) && error instanceof GatewayError) fail(error.message);
      if (op === 'resolve') fail('无法确认插件版本，请检查包名、仓库和网络');
      if (op === 'install' || op === 'remove') fail('插件操作失败，请检查 npm、包名、精确版本和网络');
      if (op === 'search' || op === 'discover') fail('读取插件目录失败，请检查网络后重试');
      if (op === 'inspect') fail('无法检查插件，请确认插件已安装且支持 OpenCode 供应商接口');
      if (op === 'authorize') fail('插件未能完成授权，请确认已在本机登录后重试，或选择其他授权方式。');
      if (op === 'begin' || op === 'finish') fail('插件授权失败或已取消，请重新登录');
      fail('插件操作失败，请检查安装状态、配置和文件权限');
    } finally { if (exclusive) busy = false; }
  }
  return { run, close() { closed = true; stop(); inspector?.close(); } };
}
