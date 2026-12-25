import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { dataDirectory } from './data-directory.js';
import { GatewayError } from './errors.js';

export { searchPackages } from './plugin-catalog.js';

const githubScope = '@tfm-github/';
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const exactVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const githubSpec = /^github:([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_][a-z0-9_.-]{0,99})(?:#([0-9a-f]{40}))?$/i;
const githubArchive = /^https:\/\/codeload\.github\.com\/([^/]+\/[^/]+)\/tar\.gz\/([0-9a-f]{40})$/;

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

function declaredName(name) {
  validatePackage(name);
  if (name.startsWith(githubScope)) invalid('@tfm-github 是 GitHub 插件安装的保留作用域');
  return name;
}

// Account bindings use the local dependency name. Keep it stable across
// updates, but distinct from npm, other repositories and renamed packages.
function githubAlias(repo, originalName) {
  const id = repo.toLowerCase();
  const hash = createHash('sha256').update(id + '\n' + originalName).digest('hex').slice(0, 24);
  return githubScope + id.replace('/', '.') + '-' + hash;
}

function manifest(dir) {
  const file = join(dir, 'package.json');
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) invalid('缺少有效的插件 package.json');
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { invalid('无法解析插件 package.json'); }
}

// Resolve only the selected installation. Node's normal resolution also
// searches parent directories, which may contain an unrelated package.
function installed(root, name, dependency) {
  validatePackage(name);
  const dir = join(root, 'node_modules', name);
  if (!existsSync(dir) || realpathSync(dir) !== dir) invalid(`插件 ${name} 未安装或路径不安全`);
  const pkg = manifest(dir);
  const github = githubDependency(dependency);
  if (github) {
    const originalName = declaredName(pkg?.name);
    if (name !== githubAlias(github.repo, originalName) || !validArchiveVersion(pkg.version)) {
      invalid('GitHub 插件的来源、包名或版本与安装记录不匹配');
    }
    return { dir, pkg, info: { name, originalName, version: pkg.version, spec: github.spec } };
  }
  if (name.startsWith(githubScope)) invalid('GitHub 插件缺少有效的仓库和提交记录');
  if (pkg?.name !== name || typeof pkg.version !== 'string' || !pkg.version) invalid('安装的插件名称或版本无效');
  return { dir, pkg, info: { name, version: pkg.version } };
}

function directDependencies(root) {
  if (existsSync(join(root, 'package.json'))) return manifest(root)?.dependencies ?? {};
  // Manually provisioned plugin trees may have no root package manifest.
  const modules = join(root, 'node_modules');
  if (!lstatSync(modules, { throwIfNoEntry: false })?.isDirectory()) return {};
  const folders = (dir) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const names = folders(modules).flatMap((name) => name.startsWith('@')
    ? folders(join(modules, name)).map((child) => `${name}/${child}`) : [name]);
  return Object.fromEntries(names.map((name) => [name, null]));
}

function githubDependency(value) {
  const match = typeof value === 'string' && githubArchive.exec(value);
  if (!match) return;
  const spec = 'github:' + match[1] + '#' + match[2];
  if (githubSpec.test(spec)) return { repo: match[1], spec };
}

export function listPackages(root) {
  if (!existsSync(root)) return [];
  root = realpathSync(root);
  const result = [];
  const dependencies = directDependencies(root);
  for (const name of Object.keys(dependencies).sort()) {
    try {
      result.push(installed(root, name, dependencies[name]).info);
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
    }
  }
  return result;
}

async function metadata(url, request, raw = false) {
  const headers = { Accept: raw ? 'application/vnd.github.raw+json' : 'application/json' };
  try {
    const response = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(12_000) });
    if (raw && response.status === 404) invalid('GitHub 仓库根目录缺少 package.json，无法安装');
    if (!response.ok) throw new Error();
    return await response.json();
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    if (raw && error instanceof SyntaxError) invalid('GitHub 仓库的 package.json 格式无效');
    throw new GatewayError('无法读取插件信息，请检查包名、仓库、提交和网络', { code: 'plugin_package_error' });
  }
}

function validSemver(version) {
  if (typeof version !== 'string' || version.length > 256) return false;
  const match = /^([\d.]+)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version);
  return !!match && exactVersion.test(match[1]) && match[1].split('.').every(n => Number.isSafeInteger(Number(n))) &&
    !match[2]?.split('.').some(part => /^0\d+$/.test(part));
}

function validNpmVersion(version) {
  return validSemver(version) && !version.includes('+');
}

function pinnedNpm(spec) {
  const at = typeof spec === 'string' ? spec.lastIndexOf('@') : -1;
  if (at <= 0 || !validNpmVersion(spec.slice(at + 1))) invalid('安装插件需要指定精确版本，例如 @scope/plugin@1.2.3');
  return { name: declaredName(spec.slice(0, at)), version: spec.slice(at + 1), spec };
}

// GitHub versions are display and identity metadata only. The SHA pins the
// archive, so even a two-part version is never passed to npm as a range.
function validArchiveVersion(version) {
  return validSemver(version) || (typeof version === 'string' && version.length <= 256 &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version));
}

// Resolve explicitly before confirmation. Installation only accepts pinned inputs.
export async function resolvePluginSpec(input, request = fetch) {
  if (typeof input !== 'string') invalid('无效的插件名称');
  if (input.startsWith('github:')) {
    const match = githubSpec.exec(input);
    if (!match) invalid('请填写 github:作者/仓库，或在末尾加 # 和完整的提交哈希');
    const repo = match[1];
    const base = 'https://api.github.com/repos/' + repo;
    const sha = match[2] || (await metadata(base + '/commits/HEAD', request))?.sha;
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) invalid('无法确认 GitHub 仓库的提交');
    const pkg = await metadata(base + '/contents/package.json?ref=' + sha.toLowerCase(), request, true);
    const originalName = declaredName(pkg?.name);
    const name = githubAlias(repo, originalName);
    if (!validArchiveVersion(pkg.version)) invalid('GitHub 仓库的 package.json 缺少有效版本号');
    return { name, originalName, version: pkg.version, spec: 'github:' + repo + '#' + sha.toLowerCase() };
  }
  if (input.lastIndexOf('@') > 0) return pinnedNpm(input);
  const name = declaredName(input);
  const pkg = await metadata('https://registry.npmjs.org/' + encodeURIComponent(name) + '/latest', request);
  if (pkg?.name !== name || !validNpmVersion(pkg.version)) {
    invalid('npm 返回的插件名称或版本无效');
  }
  return { name, version: pkg.version, spec: name + '@' + pkg.version };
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
  const dependencies = directDependencies(root);
  if (!Object.hasOwn(dependencies, name)) invalid(`插件 ${name} 未显式安装`);
  const { dir, pkg } = installed(root, name, dependencies[name]);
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
  // npm may invoke git for a transitive dependency even with --ignore-scripts.
  // Point the git executable at a directory so these resolutions fail closed.
  const args = [operation, '--prefix', root, '--ignore-scripts', '--git=' + root, '--no-audit', '--no-fund',
    '--save-exact', '--package-lock=true', '--workspaces=false', '--', spec];
  const env = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY',
    'NO_PROXY', 'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_CACHE', 'NODE_EXTRA_CA_CERTS']) {
    for (const k of [key, key.toLowerCase()]) if (process.env[k]) env[k] = process.env[k];
  }
  await new Promise((done, reject) => {
    // Windows npm.cmd requires a shell. Run the CLI shipped beside node.exe
    // directly instead so plugin names and paths stay separate arguments.
    const windows = process.platform === 'win32';
    if (windows) args.unshift(join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    const child = spawn(windows ? process.execPath : 'npm', args, {
      cwd: root, env, stdio: 'ignore', shell: false, windowsHide: true,
    });
    const fail = () => reject(new GatewayError('插件操作失败，请检查 npm、指定版本、安装目录及网络', { code: 'plugin_package_error' }));
    child.once('error', fail);
    child.once('close', (code) => code === 0 ? done() : fail());
  });
}

// Direct dependencies own local accounts. A new source must never inherit
// another source's identity just by claiming the same package name.
function checkSource(root, name, repo) {
  const source = repo?.toLowerCase();
  for (const [other, value] of Object.entries(directDependencies(root))) {
    const previous = githubDependency(value)?.repo.toLowerCase();
    if (other === name && previous !== source) invalid('同名插件来自其他来源，无法覆盖安装');
    if (source && previous === source && other !== name) invalid('该 GitHub 仓库的插件名称已变更，无法覆盖安装');
  }
}

export async function installPackage(root, spec, options = {}) {
  const github = typeof spec === 'string' && spec.startsWith('github:');
  const ref = github && githubSpec.exec(spec);
  if (github && !ref?.[2]) invalid('安装 GitHub 插件需要完整的提交哈希');
  const target = github ? await resolvePluginSpec(spec) : pinnedNpm(spec);
  const { name, originalName, version } = target;
  if ((options.name !== undefined && options.name !== name) ||
      (options.originalName !== undefined && options.originalName !== originalName) ||
      (options.version !== undefined && options.version !== version)) invalid('插件名称或版本与确认时不匹配');
  checkSource(root, name, github ? ref[1] : undefined);
  const source = github ? name + '@https://codeload.github.com/' + ref[1] + '/tar.gz/' + ref[2].toLowerCase() : spec;
  await changePackage(root, 'install', name, source);
  const pkg = listPackages(root).find((p) => p.name === name && p.version === version);
  if (!pkg || pkg.originalName !== originalName || pkg.spec !== (github ? target.spec : undefined)) {
    invalid('插件安装后的名称、版本或来源与请求不匹配');
  }
  return pkg;
}

export async function removePackage(root, name) {
  validatePackage(name);
  if (!Object.hasOwn(manifest(root)?.dependencies ?? {}, name)) invalid('只能卸载显式安装的插件');
  await changePackage(root, 'uninstall', name, name);
}
