import { discoverLocalModels } from './local.js';
import { classifyModel, isChatModel, isMediaModel } from './modalities.js';
import { modelDetail } from './model-details.js';
import { noConflictingCharges } from './entitlements.js';
import { isMimo } from './mimo.js';
import { candidateID, pricePolicy, priceProblem, zeroPrice } from './pricing.js';

function modelCapabilities(row, types) {
  const caps = {};
  if (!types.inputs.includes('unknown')) caps.vision = types.inputs.includes('image');
  if (Array.isArray(row.supported_parameters)) {
    caps.tools = row.supported_parameters.includes('tools');
    caps.json = row.supported_parameters.includes('response_format') || row.supported_parameters.includes('structured_outputs');
  }
  return caps;
}

export async function discoverModels(provider, getJSON, problems = new Map(), page) {
  const allowed = new Map(provider.models.map((model) => [model.id, model]));
  const available = new Map();
  const media = new Map();
  let modelTypes, modelDetails;
  if (provider.local) {
    const local = await discoverLocalModels(provider, getJSON, row =>
      noConflictingCharges(row) && (!('pricing' in row) || zeroPrice(row.pricing)));
    modelTypes = local.modelTypes;
    modelDetails = local.modelDetails;
    for (const model of local.models) available.set(model.id, model);
    for (const model of local.mediaModels) media.set(model.id, model);
  } else {
    const policy = provider.pricePolicy ?? pricePolicy(provider);
    if (!['catalog', 'page'].includes(policy?.source)) throw new Error('没有可核验的官方价格接口');
    // A public price page can only narrow the built-in list. Never use
    // scraped content to create a model, change its types or set an API URL.
    const body = policy.source === 'page'
      ? { data: provider.models.map(({ id, inputs, outputs }) => ({ id, inputs, outputs })) }
      : await getJSON(`${provider.baseURL}/${policy.path}`);
    if (!Array.isArray(body?.data) || body.error || body.success === false || !noConflictingCharges(body)) throw new Error('响应中缺少 data 模型列表');
    const catalog = new Map();
    const curated = provider.kind === 'agnes' || provider.kind === 'curated';
    for (const item of body.data) {
      // Google's OpenAI catalog prefixes the ID, chat/completions uses the bare name.
      const bare = typeof item?.id === 'string' && item.id.startsWith('models/') && item.id.slice(7);
      const row = bare && policy.planModels?.has(bare) ? { ...item, id: bare } : item;
      const id = row?.id;
      if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 512 || /[\r\n]/.test(id)) continue;
      if (curated && !allowed.has(id)) continue;
      const hints = { configured: allowed.get(id) };
      // The generic "tts" ID heuristic misses the audio sample required by
      // VoiceClone. Prefer declared inputs or the reviewed MiMo definition.
      if (isMimo(provider)) hints.id = '';
      const types = classifyModel(row, hints);
      const chat = isChatModel(row, types, hints);
      const previous = catalog.get(id);
      if (!previous || !chat) catalog.set(id, { row, types });
      // A duplicate with conflicting pricing must not re-enable a paid model.
      // A sparse directory may omit prices and modalities. A positive charge
      // or a conflicting output must never expand a curated trial list.
      const mismatch = curated && (types.outputs.length !== hints.configured.outputs.length ||
        types.outputs.some(type => !hints.configured.outputs.includes(type)));
      const issue = priceProblem(policy, row, body, page, provider.freeKeyConfirmed) ||
        (mismatch && '官方返回的输出类型与已核验的型号不符。');
      if (issue && (candidateID(policy, id) || allowed.has(id))) {
        problems.set(id, { id, outputs: types.outputs, reason: issue,
          candidate: row.free === true || row.isFree === true || row.is_free === true });
      }
      const eligible = !issue;
      const model = { id, capabilities: modelCapabilities(row, types) };
      if (!chat || !eligible) available.set(id, null);
      else if (!available.has(id)) available.set(id, model);
      if (!eligible || !isMediaModel(types) ||
          (previous && previous.types.outputs.join() !== types.outputs.join())) media.set(id, null);
      else if (!media.has(id)) media.set(id, model);
    }
    // Exclude paid and conflicting rows from the curated metadata too.
    if (curated) {
      for (const id of catalog.keys()) {
        if (!available.get(id) && !media.get(id)) {
          catalog.delete(id);
          available.delete(id);
        }
      }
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
        ...(configured?.expiresAt && { expiresAt: configured.expiresAt }),
        ...(provider.entitlements && { productEligible: configured?.productEligible !== false }),
        capabilities: { ...model.capabilities, ...provider.capabilities, ...configured?.capabilities },
      });
    }
    return models;
  }
  const mediaModels = select(media).filter((model) => model.free);
  return { ids: [...available.keys()], models: select(available), mediaModels, modelTypes, modelDetails };
}
