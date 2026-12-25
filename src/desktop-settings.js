import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ccSwitchApps } from './cc-switch.js';
import { dataDirectory } from './data-directory.js';
import { builtinRoutes, normalizeGroups } from './groups.js';
import { GatewayError } from './errors.js';

const groupFile = 'groups.local.json';
const ccSwitchFile = 'cc-switch.local.json';
const ccSwitchIds = new Set(ccSwitchApps.map(app => app.id));
const kiloFile = 'kilo.local.json';
const maxBytes = 256 * 1024;

export function readPrivateSettings(dir, filename = 'providers.local.json') {
  const path = join(dir, filename);
  let fd;
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return {};
    if (!info.isFile() || info.size > 1024 * 1024 || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error();
    fd = openSync(path, 'r');
    const opened = fstatSync(fd);
    if (info.dev !== opened.dev || info.ino !== opened.ino || info.size !== opened.size) throw new Error();
    const entries = JSON.parse(readFileSync(fd, 'utf8'));
    if (entries && typeof entries === 'object' && !Array.isArray(entries)) return entries;
  } catch { /* Never echo the contents of a secret file or a JSON parse error. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  const permissions = process.platform === 'win32' ? '文件访问权限' : '文件权限（0600）';
  throw new Error(`无法读取 ${filename}，请检查格式和${permissions}`);
}

function filePath(name, dir = dataDirectory()) {
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (folder && !folder.isDirectory()) throw new Error('无效的 TF 配置目录');
  const file = join(dir, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > (name === 'plugins.local.json' ? 1024 * 1024 : maxBytes))) throw new Error(`无效的 ${name} 文件`);
  return { dir, file, stat };
}

// Called from the desktop control pipe only. A small atomic write keeps saves
// ordered, and the gateway cannot observe a change that failed to reach disk.
export function save(name, value, directory) {
  const { dir, file } = filePath(name, directory);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readDesktopGroups(directory) {
  const { file, stat } = filePath(groupFile, directory);
  if (!stat) return {};
  try {
    return normalizeGroups(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    throw new Error('无法读取 groups.local.json，请检查分组配置');
  }
}

export function readCCSwitchRoutes(directory) {
  try {
    const routes = readPrivateSettings(directory, ccSwitchFile);
    for (const [app, model] of Object.entries(routes)) {
      if (!ccSwitchIds.has(app) || (model !== null && (typeof model !== 'string' ||
        model.length > 1024 || /[\x00-\x1f]/.test(model) || !/^(?:auto(?:-local)?|[a-z0-9._-]+\/.+)$/.test(model)))) return null;
    }
    return routes;
  } catch {
    // An unreadable selection must not prevent other clients from starting
    // or turn a local-only selection into an automatic cloud route.
    return null;
  }
}

export function saveCCSwitchRoute(gateway, raw, directory) {
  if (!gateway.ccSwitchRoutes || Buffer.byteLength(raw) > 8192) throw new Error();
  const { app, model } = JSON.parse(raw);
  if (!ccSwitchIds.has(app) || typeof model !== 'string' || model.length > 1024 ||
      /[\x00-\x1f]/.test(model) || !gateway.models().data.some(entry => entry.id === model)) {
    throw new GatewayError('分组或模型已不可用，请重新选择', { code: 'invalid_config' });
  }
  const routes = { ...gateway.ccSwitchRoutes, [app]: model };
  save(ccSwitchFile, routes, directory);
  gateway.ccSwitchRoutes = routes;
}

// The desktop editor saves one group at a time. Only an unambiguous rename
// follows the new ID. A deletion pauses that app until the user chooses again.
function changedCCSwitchRoutes(gateway, groups) {
  const routes = gateway.ccSwitchRoutes;
  if (!routes || !Object.keys(routes).length) return routes;
  const before = gateway.config.groups;
  const removed = Object.keys(before).filter(id => !Object.hasOwn(groups, id));
  const added = Object.keys(groups).filter(id => !Object.hasOwn(before, id));
  const renamed = removed.length === 1 && added.length === 1;
  let next = routes;
  for (const [app, model] of Object.entries(routes)) {
    if (removed.some(id => model === 'group/' + id)) {
      next = { ...next, [app]: renamed ? 'group/' + added[0] : null };
    }
  }
  return next;
}

export function saveDesktopGroups(gateway, raw, directory) {
  if (Buffer.byteLength(raw) > maxBytes) throw new Error('路由分组配置过大');
  const groups = normalizeGroups(JSON.parse(raw));
  for (const { id } of builtinRoutes(gateway.config)) {
    if (Object.hasOwn(groups, id.slice(6))) {
      throw new GatewayError('此名称已用于内置分组，请换一个名称', { code: 'invalid_config' });
    }
  }
  const routes = changedCCSwitchRoutes(gateway, groups);
  const changed = routes !== gateway.ccSwitchRoutes;
  if (changed) save(ccSwitchFile, routes, directory);
  try {
    save(groupFile, groups, directory);
  } catch (error) {
    if (changed) save(ccSwitchFile, gateway.ccSwitchRoutes, directory);
    throw error;
  }
  if (changed) gateway.ccSwitchRoutes = routes;
  gateway.config.groups = groups;
}

export function readDesktopKilo(directory) {
  try {
    const { file, stat } = filePath(kiloFile, directory);
    return !!stat && JSON.parse(readFileSync(file, 'utf8'))?.enabled === true;
  } catch {
    // A missing or damaged opt-in must never enable cloud requests.
    return false;
  }
}

export function saveDesktopKilo(enabled, directory) {
  if (typeof enabled !== 'boolean') throw new Error('无效的 Kilo 开关状态');
  save(kiloFile, { enabled }, directory);
}
