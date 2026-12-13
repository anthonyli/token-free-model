import { classifyModel, isChatModel } from './modalities.js';

// A loopback endpoint can still serve remote models. Check the catalog and
// Ollama's per-model metadata before exposing any model to the router.
const remoteMarker = /(?:^|[^a-z0-9])(?:cloud|remote)(?:$|[^a-z0-9])/i;

function remote(model) {
  if (!model) return false;
  if (model.remote_model || model.remote_host || model.remote || model.cloud ||
      model.is_remote || model.is_cloud || model.is_local === false || model.local === false) return true;
  return [model.id, model.name, model.model, model.key, model.source, model.source?.type, model.location,
    model.type, model.owned_by, model.parent_model].some((value) => typeof value === 'string' && remoteMarker.test(value));
}

function catalog(rows, identify) {
  if (!Array.isArray(rows)) throw new Error('响应中缺少本地模型列表');
  const models = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = identify(row);
    if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 512 || /[\r\n]/.test(id)) continue;
    // A conflicting duplicate must never override evidence of remote hosting.
    if (remote(row) || remote(row.details)) models.set(id, null);
    else if (!models.has(id) || (models.get(id) && !isChatModel(row))) models.set(id, row);
  }
  return [...models].filter(([, row]) => row);
}

async function ollamaModels(root, getJSON) {
  const tags = await getJSON(`${root}/api/tags`);
  const rows = catalog(tags?.models, (row) => row.name ?? row.model);
  const results = [];
  const queue = rows.entries();
  let failures = 0;
  async function inspect() {
    for (const [index, [id, tag]] of queue) {
      let info;
      try {
        info = await getJSON(`${root}/api/show`, { model: id });
      } catch {
        failures++;
        continue;
      }
      if (remote(info) || remote(info?.details)) continue;
      results[index] = [id, { ...tag, ...info, capabilities: info?.capabilities }];
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, inspect));
  if (failures && failures === rows.length) throw new Error('无法读取 Ollama 模型详情');
  return results.filter(Boolean);
}

function capabilities(caps) {
  const result = {};
  const tools = caps?.trained_for_tool_use ?? caps?.tools;
  if (typeof tools === 'boolean') result.tools = tools;
  if (typeof caps?.vision === 'boolean') result.vision = caps.vision;
  if (typeof caps?.json === 'boolean') result.json = caps.json;
  return result;
}

export async function discoverLocalModels(provider, getJSON) {
  const root = provider.baseURL.replace(/\/v1$/, '');
  let rows;
  if (provider.kind === 'ollama') {
    rows = await ollamaModels(root, getJSON);
  } else if (provider.kind === 'lmstudio') {
    const body = await getJSON(`${root}/api/v1/models`);
    rows = catalog(body?.models, (row) => row.key);
  } else if (provider.kind === 'local') {
    // OpenAI's model list has no standard locality or task fields. Only use
    // this adapter for explicitly trusted local OpenAI-compatible servers.
    const body = await getJSON(`${provider.baseURL}/models`);
    rows = catalog(body?.data, (row) => row.id);
  } else {
    throw new Error('未知的本地模型来源');
  }
  const models = [];
  const modelTypes = [];
  for (const [id, row] of rows) {
    const types = classifyModel(row, { id });
    modelTypes.push({ id, ...types });
    if (!isChatModel(row, types, { id })) continue;
    const caps = row.capabilities;
    if (provider.kind === 'lmstudio' && row.type !== 'llm') continue;
    if (provider.kind === 'ollama' && (!Array.isArray(caps) || !caps.includes('completion'))) continue;
    const flags = provider.kind === 'ollama'
      ? { tools: caps.includes('tools'), vision: caps.includes('vision') } : capabilities(caps);
    if (types.inputs.includes('image')) flags.vision = true;
    models.push({ id, capabilities: flags });
  }
  return { models, modelTypes };
}

export async function listLocalModels(provider, getJSON) {
  return (await discoverLocalModels(provider, getJSON)).models;
}
