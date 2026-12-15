// Only pass display metadata to the desktop. Provider records can also hold
// authentication, template source, local paths, and large descriptions.
function label(value, limit = 96) {
  if (typeof value !== 'string') return;
  const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  if (text) return text.slice(0, limit);
}

function count(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function modelDetail(row, id) {
  const params = Array.isArray(row.supported_parameters) ? row.supported_parameters : [];
  const details = {
    id,
    name: label(row.display_name ?? row.displayName ?? row.name, 140),
    developer: label(row.developer ?? row.organization ?? row.author),
    publisher: label(row.publisher ?? row.owned_by),
    context: count(row.context_length ?? row.max_context_length ?? row.maxContextLength ?? row.limit?.context
      ?? row.top_provider?.context_length ?? row.model_info?.[row.model_info?.['general.architecture'] + '.context_length']),
    maxOutput: count(row.top_provider?.max_completion_tokens ?? row.max_output_tokens ?? row.limit?.output),
    parameters: label(row.details?.parameter_size ?? row.paramsString ?? row.parameter_size),
    quantization: label(row.details?.quantization_level ?? row.quantization?.name ?? row.quantization),
    license: label(row.license),
    description: label(row.description, 480),
    tools: row.capabilities?.tools ?? row.capabilities?.toolcall ?? row.tool_call ?? (params.includes('tools') || undefined),
    json: row.capabilities?.json ?? (params.includes('response_format') || params.includes('structured_outputs') || undefined),
    reasoning: row.capabilities?.reasoning ?? (params.includes('reasoning') || undefined),
    code: row.capabilities?.code,
  };
  for (const field of ['tools', 'json', 'reasoning', 'code']) if (typeof details[field] !== 'boolean') delete details[field];
  if (details.name === id) delete details.name;
  return Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
}
