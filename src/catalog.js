import { discoverLocalModels } from './local.js';
import { classifyModel, isChatModel } from './modalities.js';

// Unknown or malformed prices are not evidence of a zero-cost route.
function zeroPrice(pricing) {
  const zero = (value) => value === 0 || (typeof value === 'string' && /^0(?:\.0+)?$/.test(value));
  return zero(pricing?.prompt) && zero(pricing?.completion) && Object.values(pricing).every(zero);
}

function usable(row, provider, listed) {
  if (provider.kind === 'openrouter') {
    return (row.id.endsWith(':free') || row.id === 'openrouter/free') && zeroPrice(row.pricing);
  }
  if (provider.kind === 'kilo') {
    return row.isFree === true && (row.id.endsWith(':free') || row.id === 'kilo-auto/free') && zeroPrice(row.pricing);
  }
  // A paid list price is acceptable only for a host-selected, capped allowance.
  if (provider.kind === 'allowance') return listed;
  if ('pricing' in row) return zeroPrice(row.pricing);
  return listed || provider.loopback;
}

function modelCapabilities(row, types) {
  const caps = {};
  if (!types.inputs.includes('unknown')) caps.vision = types.inputs.includes('image');
  if (Array.isArray(row.supported_parameters)) {
    caps.tools = row.supported_parameters.includes('tools');
    caps.json = row.supported_parameters.includes('response_format') || row.supported_parameters.includes('structured_outputs');
  }
  return caps;
}

export async function discoverModels(provider, getJSON) {
  const allowed = new Map(provider.models.map((model) => [model.id, model]));
  const available = new Map();
  let modelTypes;
  if (provider.local) {
    const local = await discoverLocalModels(provider, getJSON);
    modelTypes = local.modelTypes;
    for (const model of local.models) available.set(model.id, model);
  } else {
    const body = await getJSON(`${provider.baseURL}/models`);
    if (!Array.isArray(body?.data)) throw new Error('响应中缺少 data 模型列表');
    const typesByID = new Map();
    for (const row of body.data) {
      const id = row?.id;
      if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 512 || /[\r\n]/.test(id)) continue;
      const types = classifyModel(row);
      const chat = isChatModel(row, types);
      if (!typesByID.has(id) || !chat) typesByID.set(id, { id, ...types });
      // A duplicate with conflicting pricing must not re-enable a paid model.
      if (!chat || !usable(row, provider, allowed.has(id))) available.set(id, null);
      else if (!available.has(id)) available.set(id, { id, capabilities: modelCapabilities(row, types) });
    }
    modelTypes = [...typesByID.values()];
  }

  const models = [];
  for (const id of (allowed.size ? allowed : available).keys()) {
    const model = available.get(id);
    if (!model) continue;
    const configured = allowed.get(id);
    models.push({
      id,
      free: configured?.free ?? provider.free,
      capabilities: { ...model.capabilities, ...provider.capabilities, ...configured?.capabilities },
    });
  }
  return { ids: [...available.keys()], models, modelTypes };
}
