import { agnesProvider, agnesSites } from './agnes.js';
import { isCloudAccount, providerPresets } from './channel-presets.js';
import { GatewayError } from './errors.js';

const { curated } = providerPresets;

// Request details (including alternate model hosts) stay out of public
// catalogs and user-editable model objects. Always look up the reviewed ID.
export function modelAdapters(id) {
  return new Map(curated[id].models.map(({ id, adapter }) => [id, adapter ?? {}]));
}

export const freeSources = Object.fromEntries(Object.entries(curated).map(([id, source]) => [
  id, { ...source, models: source.models.map(({ adapter, ...model }) => model) },
]));

// Keep the review independent of objects returned by the SDK. Editing a
// generated config must never widen the list used to validate that config.
const reviewed = new Map(Object.entries(freeSources).map(([id, source]) => [id, {
  kind: 'curated', baseURL: source.baseURL, discover: source.discover, anonymous: source.anonymous,
  models: structuredClone(source.models),
}]));
for (const id of Object.keys(agnesSites)) reviewed.set(id, agnesProvider(id));

export function validateFreeSource(provider) {
  const { id, kind, baseURL, catalogOnly, apiKey, models } = provider;
  const source = reviewed.get(id);
  function reject(reason) {
    throw new GatewayError('服务商 ' + id + ' ' + reason, { status: 500, code: 'invalid_config' });
  }
  if (!source || source.kind !== kind) reject('不在内置免费渠道名单内');
  let expected = source.baseURL;
  if (expected.includes('{accountId}')) {
    const [prefix, suffix] = expected.split('{accountId}');
    const account = baseURL.slice(prefix.length, baseURL.length - suffix.length);
    if (!isCloudAccount(account) && !(catalogOnly && account === 'preview')) reject('账户 ID 无效');
    expected = expected.replace('{accountId}', account);
  }
  if (baseURL !== expected) reject('需使用对应站点的官方接口');
  if (source.anonymous && apiKey !== undefined) reject('免密钥接口不能配置密钥');
  if (!source.anonymous && !catalogOnly && !apiKey?.trim()) reject('需配置对应站点的密钥');
  const discover = !catalogOnly && source.discover;
  if (provider.discover !== undefined && provider.discover !== discover) reject('模型发现方式与免费预设不符');

  // A user can keep only a subset or pin additional models to direct calls.
  for (const model of models) {
    const original = source.models.find(m => m.id === model.id);
    if (!original || model.outputs.length !== original.outputs.length ||
        model.outputs.some(type => !original.outputs.includes(type)) ||
        model.inputs?.some(type => !original.inputs.includes(type))) {
      reject('型号或输入输出类型不在免费名单内');
    }
    if (original.directOnly && !model.directOnly) reject('专用模型仅允许指定调用');
    if (model.expiresAt !== original.expiresAt) reject('限免截止时间与官方预设不一致');
  }
  return discover;
}
