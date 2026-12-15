import { GatewayError } from './errors.js';
import { normalizeQuota } from './quota.js';

const fields = new Set(['type', 'account', 'usage', 'hardStop', 'verifiedAt', 'evidence', 'expiresAt']);
const types = new Set(['zero', 'periodic', 'trial', 'unknown']);
const printable = (s, limit) => typeof s === 'string' && s.trim() && s.length <= limit && !/[\x00-\x1f\x7f]/.test(s);

// This is an operator's review of one account and model, never a price
// inferred from a search result. Incomplete reviews cannot serve products.
export function normalizeEntitlements(raw, provider) {
  if (raw === undefined) return;
  function bad(reason) {
    throw new GatewayError(`服务商 ${provider.id} 的 entitlements ${reason}`, { code: 'invalid_config' });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('必须是按模型 ID 配置的对象');
  const listed = new Set(provider.models.map(m => m.id));
  const records = Object.create(null);
  for (const [id, record] of Object.entries(raw)) {
    if (!printable(id, 512) || id !== id.trim() || (listed.size && !listed.has(id))) bad('引用了无效的模型 ID');
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        Object.keys(record).some(key => !fields.has(key))) bad('存在未知字段或无效记录');
    if (!types.has(record.type)) bad('type 应为 zero、periodic、trial 或 unknown');
    if (record.usage !== undefined && !['product', 'personal'].includes(record.usage)) bad('usage 应为 product 或 personal');
    if (record.hardStop !== undefined && typeof record.hardStop !== 'boolean') bad('hardStop 必须是布尔值');
    for (const key of ['account', 'evidence']) {
      if (record[key] !== undefined && !printable(record[key], key === 'account' ? 128 : 2048)) bad(`${key} 必须是非空文本`);
    }
    for (const key of ['verifiedAt', 'expiresAt']) {
      if (record[key] === undefined) continue;
      try { normalizeQuota({ expiresAt: record[key] }); }
      catch { bad(`${key} 必须是带时区的有效 ISO 时间`); }
    }
    records[id] = { ...record };
  }
  return records;
}

export function isVerified(provider, modelId, now = Date.now()) {
  const grant = provider.entitlements?.[modelId];
  return !!grant && types.has(grant.type) && grant.type !== 'unknown' &&
    grant.usage === 'product' && grant.hardStop === true && !!grant.account && !!grant.evidence &&
    Date.parse(grant.verifiedAt) <= now &&
    (!provider.quota?.expiresAt || now < Date.parse(provider.quota.expiresAt)) &&
    (grant.expiresAt ? now < Date.parse(grant.expiresAt) : grant.type !== 'trial');
}

export function isEntitled(entry, now = Date.now()) {
  const { provider, id } = entry;
  return entry.free === true && !provider.catalogOnly && provider.plugin?.mode !== 'task' &&
    (provider.discover ? entry.productEligible === true : entry.productEligible !== false) && isVerified(provider, id, now);
}

// A second, conflicting charge field must override a zero price or free flag.
function allZero(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const values = Object.values(value);
    return values.length > 0 && values.every(allZero);
  }
  return value === 0 || (typeof value === 'string' && /^x?0(?:\.0+)?$/i.test(value));
}

// Some catalogs expose per-direction rates alongside (or instead of)
// pricing.prompt / pricing.completion. A contradictory field always wins.
const amountFields = [
  'price', 'rate', 'cost', 'pricing',
  'input_price', 'output_price', 'inputPrice', 'outputPrice',
  'input_pricing', 'output_pricing', 'inputPricing', 'outputPricing',
  'prompt_price', 'completion_price', 'promptPrice', 'completionPrice',
  'input_cost', 'output_cost', 'inputCost', 'outputCost',
  'input_cost_per_token', 'output_cost_per_token', 'inputCostPerToken', 'outputCostPerToken',
  'price_per_token', 'price_per_request', 'pricePerToken', 'pricePerRequest',
  'price_per_image', 'price_per_second', 'pricePerImage', 'pricePerSecond',
  'cost_per_token', 'cost_per_request', 'costPerToken', 'costPerRequest',
  'image_price', 'video_price', 'audio_price', 'imagePrice', 'videoPrice', 'audioPrice',
];

export function noConflictingCharges(row) {
  return amountFields.every(k => !(k in row) || allZero(row[k])) &&
    ['free', 'isFree', 'is_free'].every(k => !(k in row) || row[k] === true) &&
    ['paid', 'isPaid', 'is_paid', 'requiresPayment', 'requires_payment', 'priced', 'billable', 'isBillable', 'is_billable'].every(k => !(k in row) || row[k] === false);
}
