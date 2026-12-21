import { channelConfig } from './channel-config.js';
import { noConflictingCharges } from './entitlements.js';
import { GatewayError } from './errors.js';

const object = v => v && typeof v === 'object' && !Array.isArray(v);
const text = s => typeof s === 'string' && s.trim() === s && s.length > 0 && s.length <= 512 && !/[\x00-\x1f\x7f]/.test(s);
const list = v => Array.isArray(v) && v.length && v.every(text);
const flags = ['free', 'isFree', 'is_free'];
const only = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
const validName = k => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(k);
function invalid() {
  throw new GatewayError('价格同步配置无效，请检查 pricing.json 中的来源、路径、免费条件和同步周期', { code: 'invalid_config' });
}

// The policy language has no "trust", regex, scripts or arbitrary fetch.
// Authenticated paths are relative to the provider API root. Public pages
// use separately bundled URLs, never an address from a user-supplied rule.
export function normalizePricing(value) {
  if (!only(value, ['version', 'intervalMs', 'maxAgeMs', 'profiles', 'channels', 'defaults']) ||
      value.version !== 1 || !object(value.profiles) || !object(value.channels) || !object(value.defaults) ||
      !Number.isSafeInteger(value.intervalMs) || !Number.isSafeInteger(value.maxAgeMs) ||
      value.intervalMs < 1000 || value.intervalMs > 3_600_000 ||
      value.maxAgeMs <= value.intervalMs || value.maxAgeMs > 86_400_000) invalid();
  for (const [name, rule] of Object.entries(value.profiles)) {
    if (!validName(name) || !object(rule)) invalid();
    switch (rule.source) {
      case 'page':
        if (!only(rule, ['source'])) invalid();
        break;
      case 'unavailable':
        if (!only(rule, ['source', 'reason']) || !text(rule.reason)) invalid();
        break;
      case 'plugin':
        if (!only(rule, ['source', 'flag']) || !flags.includes(rule.flag)) invalid();
        break;
      case 'catalog':
        if (!only(rule, ['source','path','evidence','flag','suffix','aliases','accountField','accounts']) ||
            !text(rule.path) || !rule.path.split('/').every(segment => validName(segment)) ||
            !['zero', 'zeroOrFree', 'agnesPage'].includes(rule.evidence) ||
            ('flag' in rule && !flags.includes(rule.flag)) ||
            ('suffix' in rule && !text(rule.suffix)) || ('aliases' in rule && !list(rule.aliases)) ||
            (('accountField' in rule || 'accounts' in rule) &&
              (!text(rule.accountField) || !validName(rule.accountField) || !list(rule.accounts)))) invalid();
        break;
      default: invalid();
    }
  }
  for (const map of [value.channels, value.defaults]) {
    for (const [key, profile] of Object.entries(map)) {
      if (!validName(key) || !text(profile) || !Object.hasOwn(value.profiles, profile)) invalid();
    }
  }
  return structuredClone(value);
}

export const pricing = normalizePricing(channelConfig('pricing.json'));

export function pricePolicy(provider, config = pricing) {
  // Explicit local hosts never use a public price feed. An account grant,
  // a plugin and a cloud preset still require evidence even for a proxy.
  if (provider.local) return;
  const kind = provider.kind ?? 'openai';
  const name = Object.hasOwn(config.channels, provider.id) ? config.channels[provider.id] : config.defaults[kind];
  if (!name || !Object.hasOwn(config.profiles, name)) invalid();
  const rule = config.profiles[name];
  if (rule.source !== 'unavailable' && (rule.source === 'plugin') !== (kind === 'opencode')) invalid();
  if (rule.source === 'page' && kind !== 'curated') invalid();
  if (rule.evidence === 'agnesPage') {
    if (!rule.accountField) invalid();
    // A generic OpenAI-compatible endpoint can share a display ID. It
    // cannot inherit the official site's offer or a local key confirmation.
    if (kind !== 'agnes') return { ...rule, evidence: 'zeroOrFree', maxAgeMs: config.maxAgeMs };
  }
  return { ...rule, maxAgeMs: config.maxAgeMs };
}

export function candidateID(rule, id) {
  return (!rule.suffix && !rule.aliases) || !!rule.aliases?.includes(id) || (!!rule.suffix && id.endsWith(rule.suffix));
}

export function zeroPrice(pricing) {
  const zero = v => v === 0 || (typeof v === 'string' && /^0(?:\.0+)?$/.test(v));
  return object(pricing) && zero(pricing.prompt) && zero(pricing.completion) && Object.values(pricing).every(zero);
}

export const missingPrice = '最新官方目录未列出此型号，无法确认免费。';
export const stalePrice = '价格核验已过期，等待重新同步。';
export const expiredOffer = '限免活动已结束。';

// A positive amount, an incomplete price table or a contradictory flag
// always vetoes an otherwise valid free declaration.
export function priceProblem(rule, row, envelope, page, confirmed = false) {
  if (!rule) return;
  if (rule.source === 'unavailable') return rule.reason;
  if (rule.source === 'plugin') {
    if (row.priced !== false) return '插件返回收费或相互矛盾的价格信息。';
    if (row.free !== true) return '插件未明确标注免费。';
    return;
  }
  if (!noConflictingCharges(row)) return '官方返回非零价格、收费标记或冲突的计费信息。';
  if (!candidateID(rule, row.id)) return '型号不满足该渠道的免费 ID 规则。';
  const planModel = !!rule.planModel && rule.planModel === row.id;
  if (rule.source === 'page' || rule.evidence === 'agnesPage' || (rule.requirePlan && (!rule.planModel || planModel))) {
    if (!page?.ids.includes(row.id)) {
      return page?.disabled?.[row.id] || page?.reason || '官网未确认此型号的全部计费项免费。';
    }
    if (rule.source === 'page') return;
  }
  if (rule.accountField) {
    const values = [row, envelope].filter(x => x && Object.hasOwn(x, rule.accountField)).map(x => x[rule.accountField]);
    if (values.some(v => !rule.accounts.includes(v))) return '官方接口返回的密钥分组不符合免费条件。';
    if (!values.length && !(rule.evidence === 'agnesPage' && confirmed)) {
      return rule.evidence === 'agnesPage' ? '官网已确认限免，请在「免费渠道」确认当前密钥属于免费默认组。'
        : '官方接口未确认当前密钥属于免费账号组。';
    }
  }
  if (rule.flag && row[rule.flag] !== true) return '官方未返回要求的免费标记。';
  if ('pricing' in row || rule.evidence === 'zero') {
    if (!zeroPrice(row.pricing)) return '官方缺少完整的输入和输出零价信息。';
  } else if (!planModel && rule.evidence !== 'agnesPage' && !flags.some(key => row[key] === true)) {
    return '官方目录只提供型号，未确认免费价格。';
  }
}

// Record only the configured candidates and models that were or could be
// free. Never copy the entire upstream paid catalog to the desktop.
export function recordPrices(state, models, problems, checkedAt, failure) {
  const p = state.provider;
  if (!p.pricePolicy) return;
  const disabled = new Map();
  const active = new Set(models.filter(m => m.free).map(m => m.id));
  const types = new Map(state.modelTypes.map(m => [m.id, m.outputs]));
  const candidates = [...p.models, ...state.eligible, ...state.mediaModels, ...(state.priceStatus?.disabled ?? [])];
  for (const item of candidates) {
    const { id } = item;
    if (active.has(id) || item.free === false) continue;
    disabled.set(id, { id, outputs: item.outputs ?? types.get(id) ?? ['unknown'],
      reason: failure || problems.get(id)?.reason || missingPrice });
  }
  if (!p.models.length) {
    for (const [id, issue] of problems) {
      if (!active.has(id) && (p.pricePolicy.suffix || p.pricePolicy.aliases || issue.candidate)) {
        disabled.set(id, { id, reason: issue.reason, outputs: issue.outputs });
      }
    }
  }
  const reason = failure || (!active.size && !disabled.size ? '本次同步未找到可确认免费的型号。' : undefined);
  state.priceStatus = {
    ...(checkedAt !== undefined && { checkedAt, expiresAt: checkedAt + p.pricePolicy.maxAgeMs }),
    ...(reason && { reason }), disabled: [...disabled.values()],
  };
}

export function priceBlock(state, now = Date.now()) {
  if (!state?.provider.pricePolicy) return;
  if (state.freeQuota?.blocked) return state.freeQuota.summary;
  const status = state.priceStatus;
  if (!status) return '尚未核实官方价格。';
  if (status.reason) return status.reason;
  if (state.provider.quota?.expiresAt && now >= Date.parse(state.provider.quota.expiresAt)) return expiredOffer;
  if (!(now >= status.checkedAt && now < status.expiresAt)) return stalePrice;
}

export function priceReport(state) {
  if (!state.provider.pricePolicy) return;
  const reason = priceBlock(state);
  const result = structuredClone(state.priceStatus ?? { disabled: [] });
  if (reason) result.reason = reason;
  const types = new Map(state.modelTypes.map(m => [m.id, m.outputs]));
  const seen = new Set(result.disabled.map(m => m.id));
  for (const m of [...state.eligible, ...state.mediaModels]) {
    if (!m.free || seen.has(m.id) || (!reason && (!m.expiresAt || Date.now() < Date.parse(m.expiresAt)))) continue;
    result.disabled.push({ id: m.id, outputs: types.get(m.id) ?? ['unknown'], reason: reason || expiredOffer });
    seen.add(m.id);
  }
  return result;
}
