import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { dataDirectory } from './data-directory.js';
import { channelConfig } from './channel-config.js';
import { readDesktopGroups, readDesktopKilo, readPrivateSettings } from './desktop-settings.js';
import { applyPluginSettings } from './plugin-settings.js';
import { defaultConfig } from './presets.js';
import { freeSources } from './free-sources.js';
import { attachFreeKeys } from './free-keys.js';
import { accountSources, envPrefix, isCloudAccount } from './channel-presets.js';

const preset = new Set(['openrouter', 'agnes', 'agnes-cn', 'nvidia', ...Object.keys(freeSources)]);
const managed = [...preset, 'ark', 'groq', 'gemini', 'siliconflow', 'modelscope', ...Object.keys(accountSources)];
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function workspaceDirectory(env) {
  const dir = dataDirectory(env.TOKEN_FREE_MODEL_HOME || env.TFM_HOME || env.OPEN_FREE_LLM_HOME || process.cwd());
  const info = stat(dir);
  if (info && !info.isDirectory()) throw new Error('无效的 TF 配置目录');
  return dir;
}

// The project .env is a legacy fallback, never an overlay on .tfm/.env.
// Avoid executing shell syntax or mutating the environment of an SDK host.
export function workspaceSettings({ env = process.env, path } = {}) {
  const dir = workspaceDirectory(env);
  const root = dirname(dir);
  const local = join(dir, '.env');
  const file = stat(local) ? local : join(root, '.env');
  const info = stat(file);
  if (info && !info.isFile()) throw new Error('.env 必须是普通文件');
  let values;
  try {
    values = info ? parseEnv(readFileSync(file, 'utf8')) : {};
  } catch {
    throw new Error('无法读取或解析 .env');
  }
  env = { ...values, ...env };
  // Relative paths in an existing workspace keep their meaning when a
  // different project embeds the SDK or runs tfm from another directory.
  if (env.GATEWAY_PLUGIN_DIR) env.GATEWAY_PLUGIN_DIR = resolve(root, env.GATEWAY_PLUGIN_DIR);
  else env.GATEWAY_PLUGIN_DIR = join(dir, 'plugins');
  if (env.GATEWAY_QUOTA_FILE?.trim() && env.GATEWAY_QUOTA_FILE !== ':memory:') {
    env.GATEWAY_QUOTA_FILE = resolve(root, env.GATEWAY_QUOTA_FILE);
  }
  path ||= env.GATEWAY_CONFIG;
  if (path) path = resolve(root, path);
  const automatic = join(dir, 'config.json');
  const configFile = !path && stat(automatic) ? basename(dir) + '/config.json' : '';
  const envFile = info ? (file === local ? basename(dir) + '/.env' : '.env') : '';
  return { dir, env, path: path || (configFile ? automatic : undefined), envFile, configFile };
}

// The desktop editor only receives a whitelist of boolean presence flags.
// Never load managed secrets just to decide which fields are editable.
export function settingsFlags() {
  const { env, path, envFile, configFile } = workspaceSettings();
  const flags = {};
  if (envFile) flags['.env'] = flags[envFile] = true;
  if (path) flags.GATEWAY_CONFIG = true;
  if (configFile) flags[configFile] = true;
  for (const id of managed) {
    for (const suffix of ['API_KEY', 'MODELS', 'DAILY', 'MONTHLY', 'TOTAL', 'EXPIRES_AT', 'TRIAL', 'ACCOUNT_ID', 'FREE']) {
      const name = envPrefix(id) + '_' + suffix;
      if (!env[name]) continue;
      flags[name] = true;
      if (process.env[name]) flags[name + '_PROCESS'] = true;
      if ((suffix === 'TRIAL' || suffix === 'FREE') && env[name] === '1') flags[name + '_ON'] = true;
    }
  }
  return flags;
}

export function readConfig(path, root = process.cwd()) {
  try {
    if (!stat(path)?.isFile()) throw new Error();
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (config && typeof config === 'object' && !Array.isArray(config)) {
      for (const key of ['pluginDir', 'quotaFile']) {
        const value = config[key];
        if (typeof value === 'string' && value.trim() && value !== ':memory:') config[key] = resolve(root, value);
      }
      return config;
    }
  } catch { /* Do not include private JSON fragments in diagnostics. */ }
  throw new Error('无法读取或解析网关配置文件');
}

// Only predefined channels can receive stored keys. Keep the editor's
// per-channel precedence: an external definition supersedes the whole entry.
function applyProviders(env, entries) {
  const invalid = () => { throw new Error('providers.local.json 中的渠道配置无效'); };
  for (const [id, entry] of Object.entries(entries)) {
    if (!managed.includes(id) || !entry || typeof entry !== 'object' ||
        Object.keys(entry).some(k => !['key', 'models', 'daily', 'accountId'].includes(k) || typeof entry[k] !== 'string')) invalid();
    if (freeSources[id]?.anonymous) {
      if (entry.key !== '' || Object.keys(entry).length !== 1) invalid();
      env[envPrefix(id) + '_FREE'] ||= '1';
      continue;
    }
    const key = entry.key?.trim();
    const models = entry.models?.trim();
    const capped = !preset.has(id);
    const account = !!freeSources[id]?.accountLabel;
    if (account ? !isCloudAccount(entry.accountId) || entry.accountId === key : entry.accountId !== undefined) invalid();
    if (!key || !/^[!-~]{1,4096}$/.test(key)) invalid();
    let ids;
    // v0.0.5 prefilled the single Helium model and 20 requests per day.
    // Upgrade only that desktop default. Explicit environment limits stay intact.
    const googleDefault = id === 'gemini' && ((!models && !entry.daily) ||
      (['gemini-helium', 'models/gemini-helium'].includes(models) && entry.daily === '20'));
    if (capped && !googleDefault) {
      if (!models || Buffer.byteLength(models) > 16384 || !/^\d+$/.test(entry.daily) ||
          !Number.isSafeInteger(Number(entry.daily)) || Number(entry.daily) < 1) invalid();
      ids = models.split(/[,，\r\n]+/).map(m => m.trim());
      if (ids.some(m => !m || m === key || Buffer.byteLength(m) > 512 || /[\s\p{Cc}]/u.test(m)) ||
          new Set(ids).size !== ids.length) invalid();
    } else if (!googleDefault && (models || entry.daily)) invalid();
    const prefix = envPrefix(id) + '_';
    const trial = id === 'ark' || id === 'nvidia' || id.startsWith('agnes') || Object.hasOwn(freeSources, id) || Object.hasOwn(accountSources, id);
    if (env[prefix + 'API_KEY'] || (account && env[prefix + 'ACCOUNT_ID']) || (capped && (env[prefix + 'MODELS'] || env[prefix + 'DAILY'])) ||
        (trial && env[prefix + 'TRIAL'] && env[prefix + 'TRIAL'] !== '1')) continue;
    env[prefix + 'API_KEY'] = key;
    if (trial) env[prefix + 'TRIAL'] = '1';
    if (account) env[prefix + 'ACCOUNT_ID'] = entry.accountId;
    if (capped && !googleDefault) {
      env[prefix + 'MODELS'] = ids.join(',');
      env[prefix + 'DAILY'] = entry.daily;
    }
  }
}

export function withQuotaFile(config, env, dir) {
  const quotaFile = config.quotaFile ?? (env.GATEWAY_QUOTA_FILE || join(dir ?? dataDirectory(), 'quotas.sqlite'));
  return { ...config, quotaFile };
}

function workspacePresets(env, dir, { desktop, catalog = false }) {
  applyProviders(env, readPrivateSettings(dir));
  const kilo = env.KILO_FREE ? env.KILO_FREE === '1' : readDesktopKilo(dir);
  const config = defaultConfig(env, {
    catalog: catalog || (desktop && env.PUBLIC_CATALOG !== '0'),
    kilo, probeLocal: !desktop,
  });
  attachFreeKeys(config.providers, env, dir);
  config.providers.push(...applyPluginSettings(env, dir));
  return config;
}

export function loadWorkspace({ catalog = false, desktop = false, ...options } = {}) {
  const { env, path, dir } = workspaceSettings(options);
  let config;
  if (path) {
    // Never make credentials from providers.local.json available to arbitrary
    // URLs or plugins declared by a replacement configuration.
    config = readConfig(path, dirname(dir));
  } else {
    config = workspacePresets(env, dir, { catalog, desktop });
    config.groups = readDesktopGroups(dir);
  }
  const file = env.TFM_PRICING_FILE ? resolve(dirname(dir), env.TFM_PRICING_FILE) : join(dir, 'pricing.json');
  if (config.pricing === undefined && (env.TFM_PRICING_FILE || stat(file))) {
    config.pricing = channelConfig('pricing.json', file);
    if (!path) config.refreshIntervalMs = config.pricing.intervalMs;
  }
  return { env, path, dir, config: withQuotaFile(config, env, dir) };
}

// A desktop edit can only reload a preset from this workspace. Do not
// re-read groups, replace server settings, or accept credentials over IPC.
export function loadProviderChange(id, directory) {
  if (!managed.includes(id)) throw new Error('未知渠道');
  const { env, path, dir } = workspaceSettings();
  if (path || dir !== directory) throw new Error('配置来源已更改，请重启网关');
  const { providers } = workspacePresets(env, dir, { desktop: true });
  return { providers, env };
}
