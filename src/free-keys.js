import { createHash, randomBytes } from 'node:crypto';
import { readPrivateSettings, save } from './desktop-settings.js';
import { isGeminiAccount, providerPresets } from './channel-presets.js';

const file = 'free-keys.local.json';
const directories = new WeakMap();
const allowed = p => !p.catalogOnly && Object.hasOwn(providerPresets.freeKeyConsent, p.id) &&
  (p.id === 'gemini' ? isGeminiAccount(p) : p.kind === (Object.hasOwn(providerPresets.agnes.sites, p.id) ? 'agnes' : 'curated'));

export function freeKeyHash(id, key, baseURL) {
  const hash = createHash('sha256').update(id).update('\0').update(key);
  // One Workers token can access several accounts with different plans.
  if (providerPresets.curated[id]?.accountLabel) hash.update('\0').update(baseURL);
  return hash.digest('hex');
}

// Use the resolved key after environment overrides. A changed or removed
// key invalidates the old decision, even if that key is later re-added.
export function attachFreeKeys(providers, env, dir) {
  const entries = readPrivateSettings(dir, file);
  let changed = false;
  for (const [id, entry] of Object.entries(entries)) {
    const p = providers.find(p => p.id === id && allowed(p));
    const key = p && env[p.apiKeyEnv];
    const digest = key && freeKeyHash(id, key, p.baseURL);
    if (digest && (entry === digest || entry?.hash === digest)) {
      directories.set(p, dir);
      if (entry === digest) p.freeKeyHash = digest;
      else if (entry.stop === 'daily' && Number.isSafeInteger(entry.until)) {
        p.freeKeyHash = digest;
        if (entry.until > Date.now()) p.freeKeyStop = { stop: entry.stop, until: entry.until };
      } else p.freeKeyStop = { stop: entry.stop === 'quota' ? 'quota' : 'inactive' };
    } else {
      delete entries[id];
      changed = true;
    }
  }
  if (changed) save(file, entries, dir);
}

export function configureFreeKey(provider, raw) {
  if (!allowed(provider)) return;
  const { id, apiKey, baseURL } = provider;
  provider.freeKeyConfirmed = !!apiKey && raw.freeKeyHash === freeKeyHash(id, apiKey, baseURL);
  if (directories.has(raw)) {
    directories.set(provider, directories.get(raw));
    if (raw.freeKeyStop) provider.freeKeyStop = raw.freeKeyStop;
  }
}

// Never let an in-flight response invalidate a new credential. The directory
// comes from a trusted workspace load, never from JSON or a model response.
export function suspendFreeKey(provider, stop, until) {
  provider.freeKeyStop = { stop, until };
  if (!until) provider.freeKeyConfirmed = false;
  const dir = directories.get(provider);
  if (!dir) return;
  const { id, apiKey, baseURL } = provider;
  const hash = freeKeyHash(id, apiKey, baseURL);
  const entries = readPrivateSettings(dir, file);
  if (entries[id] !== hash && entries[id]?.hash !== hash) return;
  entries[id] = { hash, stop, until };
  save(file, entries, dir);
}

export function saveFreeKey(id, confirmed, change, dir, current) {
  const p = change.providers.find(p => p.id === id && allowed(p));
  if (!p || typeof confirmed !== 'boolean') throw new Error('无效的免费密钥确认或渠道未接入');
  const key = change.env[p.apiKeyEnv];
  if (!key || (current && (current.apiKey !== key || current.id !== id || current.baseURL !== p.baseURL ||
      current.freeKeyConfirmed !== !!p.freeKeyHash))) throw new Error('密钥已更换或未接入，请重新核实');
  if (confirmed && p.freeKeyStop?.until > Date.now()) throw new Error('请等待免费额度重置');
  const entries = readPrivateSettings(dir, file);
  if (confirmed) entries[id] = freeKeyHash(id, key, p.baseURL);
  else delete entries[id];
  save(file, entries, dir);
  directories.set(p, dir);
  delete p.freeKeyStop;
  if (confirmed) p.freeKeyHash = entries[id];
  else delete p.freeKeyHash;
}

// Display a random editor revision, never a secret or a key fingerprint.
// A stale dialog cannot confirm a replacement key or restore a revocation.
export function freeKeyController(gateway, dir, load) {
  const revisions = new WeakMap();
  const details = id => {
    const provider = gateway.states.get(id)?.provider;
    if (provider?.freeKeyConfirmed === undefined) return;
    if (revisions.get(provider)?.freeKeyConfirmed !== provider.freeKeyConfirmed) {
      revisions.set(provider, { freeKeyConfirmed: provider.freeKeyConfirmed, freeKeyRevision: randomBytes(16).toString('hex') });
    }
    return { ...revisions.get(provider) };
  };
  function set(id, confirmed, revision) {
    if (!revision || details(id)?.freeKeyRevision !== revision) throw new Error('密钥确认状态已变更');
    const current = gateway.states.get(id).provider;
    const change = load(id, dir);
    saveFreeKey(id, confirmed, change, dir, current);
    revisions.delete(current);
    // replaceProvider invalidates old routes and pending refreshes synchronously.
    gateway.replaceProvider(id, change)?.catch(() => {});
  }
  return { details, set };
}
