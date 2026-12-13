import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { dataDirectory } from './data-directory.js';
import { GatewayError } from './errors.js';

const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const exactVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function invalid(message) {
  throw new GatewayError(message, { code: 'invalid_config' });
}

export function pluginRoot(env = process.env) {
  return env.GATEWAY_PLUGIN_DIR ? resolve(env.GATEWAY_PLUGIN_DIR) : join(dataDirectory(), 'plugins');
}

export function validatePackage(name) {
  if (typeof name !== 'string' || name.length > 214 || !packageName.test(name) ||
      ['node_modules', 'favicon.ico'].includes(name.split('/').at(-1))) {
    invalid('插件必须使用不含路径、版本或 URL 的 npm 包名');
  }
  return name;
}

function manifest(dir) {
  const file = join(dir, 'package.json');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) invalid('缺少有效的插件 package.json');
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { invalid('无法解析插件 package.json'); }
}

// Resolve only the selected installation. Node's normal resolution also
// searches parent directories, which may contain an unrelated package.
function installed(root, name) {
  validatePackage(name);
  const dir = join(root, 'node_modules', name);
  if (!existsSync(dir) || realpathSync(dir) !== dir) invalid(`插件 ${name} 未安装或路径不安全`);
  const pkg = manifest(dir);
  if (pkg?.name !== name || typeof pkg.version !== 'string' || !pkg.version) invalid('安装的插件名称或版本无效');
  return { dir, pkg };
}

function directNames(root) {
  if (existsSync(join(root, 'package.json'))) return Object.keys(manifest(root)?.dependencies ?? {});
  // Manually provisioned plugin trees may have no root package manifest.
  const modules = join(root, 'node_modules');
  if (!lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return [];
  const folders = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  return folders(modules).flatMap((name) => name.startsWith('@')
    ? folders(join(modules, name)).map((child) => `${name}/${child}`) : [name]);
}

export function listPackages(root) {
  if (!existsSync(root)) return [];
  root = realpathSync(root);
  const result = [];
  for (const name of directNames(root).sort()) {
    try {
      const { pkg } = installed(root, name);
      result.push({ name, version: pkg.version });
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
    }
  }
  return result;
}

// Metadata only. Search keywords stay local and no package code is run.
export async function searchPackages(query = '', request = fetch) {
  const url = 'https://registry.npmjs.org/-/v1/search?text=%40magpie-community%2Fopencode-&size=250';
  try {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error();
    const { objects } = await response.json();
    const keyword = query.toLowerCase().trim();
    return objects.flatMap(({ package: pkg }) => {
      if (!/^@magpie-community\/opencode-[a-z0-9._-]+-auth$/.test(pkg?.name) ||
          !exactVersion.test(pkg.version) || !pkg.name.includes(keyword)) return [];
      return [{ name: pkg.name, version: pkg.version }];
    }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    throw new GatewayError('无法从 npm 读取社区插件目录，请检查网络', { code: 'plugin_catalog_error' });
  }
}

function importEntry(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return;
  const choices = Array.isArray(value) ? value : [value.import, value.node, value.default];
  for (const choice of choices) {
    const entry = importEntry(choice);
    if (entry) return entry;
  }
}

export function resolvePackage(root, name) {
  validatePackage(name);
  if (!existsSync(root)) invalid(`插件 ${name} 未安装`);
  root = realpathSync(root);
  if (!directNames(root).includes(name)) invalid(`插件 ${name} 未显式安装`);
  const { dir, pkg } = installed(root, name);
  // Dual-format community packages put the OpenCode v1 auth plugin in
  // main, while their exports field may point to a different v2 interface.
  const useExports = !pkg.main && pkg.exports !== undefined;
  const entry = useExports ? importEntry(pkg.exports && Object.hasOwn(pkg.exports, '.') ? pkg.exports['.'] : pkg.exports)
    : (pkg.main || './index.js');
  if (typeof entry !== 'string' || !entry || entry.includes('\0') || entry.includes('\\')) invalid('插件没有可导入的入口');
  const target = resolve(dir, entry);
  if (target !== dir && !target.startsWith(dir + sep)) invalid('插件入口超出安装目录');
  const files = useExports ? [target] : [target, target + '.js', join(target, 'index.js')];
  for (const file of files) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const actual = realpathSync(file);
    if (actual.startsWith(dir + sep)) return actual;
    invalid('插件入口超出安装目录');
  }
  invalid('找不到插件入口文件');
}

async function changePackage(root, operation, name, spec) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  root = realpathSync(root);
  const paths = ['package.json', 'package-lock.json', 'node_modules', 'node_modules/' + name];
  if (name.includes('/')) paths.push('node_modules/' + name.split('/')[0]);
  for (const path of paths) {
    if (lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink()) invalid('插件安装路径不能是符号链接');
  }
  const file = join(root, 'package.json');
  if (!existsSync(file)) writeFileSync(file, '{"private":true,"dependencies":{}}\n', { flag: 'wx', mode: 0o600 });
  const args = [operation, '--prefix', root, '--ignore-scripts', '--no-audit', '--no-fund',
    '--save-exact', '--package-lock=true', '--workspaces=false', '--', spec];
  const env = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY',
    'NO_PROXY', 'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_CACHE', 'NODE_EXTRA_CA_CERTS']) {
    for (const k of [key, key.toLowerCase()]) if (process.env[k]) env[k] = process.env[k];
  }
  await new Promise((done, reject) => {
    const child = spawn('npm', args, { cwd: root, env, stdio: 'ignore', shell: false });
    const fail = () => reject(new GatewayError('插件操作失败，请检查 npm、指定版本、安装目录及网络', { code: 'plugin_package_error' }));
    child.once('error', fail);
    child.once('close', (code) => code === 0 ? done() : fail());
  });
}

export async function installPackage(root, spec) {
  const at = typeof spec === 'string' ? spec.lastIndexOf('@') : -1;
  if (at <= 0 || !exactVersion.test(spec.slice(at + 1))) invalid('安装插件需要指定精确版本，例如 @scope/plugin@1.2.3');
  const name = validatePackage(spec.slice(0, at));
  const version = spec.slice(at + 1);
  await changePackage(root, 'install', name, spec);
  const pkg = listPackages(root).find((p) => p.name === name && p.version === version);
  if (!pkg) invalid('插件安装后的版本与请求不匹配');
  return pkg;
}

export async function removePackage(root, name) {
  validatePackage(name);
  if (!Object.hasOwn(manifest(root)?.dependencies ?? {}, name)) invalid('只能卸载显式安装的插件');
  await changePackage(root, 'uninstall', name, name);
}
