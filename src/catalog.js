import { discoverLocalModels } from './local.js';
import { classifyModel, isChatModel, isMediaModel } from './modalities.js';
import { modelDetail } from './model-details.js';

// Unknown or malformed prices are not evidence of a zero-cost route.
function zeroPrice(pricing) {
  const zero = (value) => value === 0 || (typeof value === 'string' && /^0(?:\.0+)?$/.test(value));
  return zero(pricing?.prompt) && zero(pricing?.completion) && Object.values(pricing).every(zero);
}

function usable(row, provider, listed) {
  // An explicitly capped trial can be granted even with a paid list price.
  if (provider.kind === 'allowance') return listed;
  if (!freeFlags(row)) return false;
  if (provider.kind === 'openrouter') {
    return (row.id.endsWith(':free') || row.id === 'openrouter/free') && zeroPrice(row.pricing);
  }
  if (provider.kind === 'kilo') {
    return row.isFree === true && (row.id.endsWith(':free') || row.id === 'kilo-auto/free') && zeroPrice(row.pricing);
  }
  if ('pricing' in row) return zeroPrice(row.pricing);
  return listed || provider.loopback;
}

function freeFlags(row) {
  return (!('free' in row) || row.free === true) && (!('isFree' in row) || row.isFree === true);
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
  const media = new Map();
  let modelTypes, modelDetails;
  if (provider.local) {
    const local = await discoverLocalModels(provider, getJSON,
      (row) => freeFlags(row) && (!('pricing' in row) || zeroPrice(row.pricing)));
    modelTypes = local.modelTypes;
    modelDetails = local.modelDetails;
    for (const model of local.models) available.set(model.id, model);
    for (const model of local.mediaModels) media.set(model.id, model);
  } else {
    const body = await getJSON(`${provider.baseURL}/models`);
    if (!Array.isArray(body?.data)) throw new Error('响应中缺少 data 模型列表');
    const catalog = new Map();
    for (const row of body.data) {
      const id = row?.id;
      if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 512 || /[\r\n]/.test(id)) continue;
      const hints = { configured: allowed.get(id) };
      const types = classifyModel(row, hints);
      const chat = isChatModel(row, types, hints);
      const previous = catalog.get(id);
      if (!previous || !chat) catalog.set(id, { row, types });
      // A duplicate with conflicting pricing must not re-enable a paid model.
      const eligible = usable(row, provider, allowed.has(id));
      const model = { id, capabilities: modelCapabilities(row, types) };
      if (!chat || !eligible) available.set(id, null);
      else if (!available.has(id)) available.set(id, model);
      if (!eligible || !isMediaModel(types) ||
          (previous && previous.types.outputs.join() !== types.outputs.join())) media.set(id, null);
      else if (!media.has(id)) media.set(id, model);
    }
    modelTypes = Array.from(catalog, ([id, { types }]) => ({ id, ...types }));
    modelDetails = Array.from(catalog, ([id, { row }]) => modelDetail(row, id));
  }

  function select(candidates) {
    const models = [];
    for (const id of (allowed.size ? allowed : candidates).keys()) {
      const model = candidates.get(id);
      if (!model) continue;
      const configured = allowed.get(id);
      models.push({
        id,
        free: configured?.free ?? provider.free,
        capabilities: { ...model.capabilities, ...provider.capabilities, ...configured?.capabilities },
      });
    }
    return models;
  }
  const mediaModels = select(media).filter((model) => model.free);
  return { ids: [...available.keys()], models: select(available), mediaModels, modelTypes, modelDetails };
}
