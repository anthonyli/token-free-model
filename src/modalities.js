// A modality describes one direction. Vision support, for example, says
// nothing about a model's ability to generate pictures.
const types = ['text', 'image', 'video', 'audio', 'embedding', 'rerank'];
const aliases = new Map([
  ['images', 'image'], ['vision', 'image'], ['videos', 'video'], ['speech', 'audio'],
  ['embeddings', 'embedding'], ['embed', 'embedding'], ['reranker', 'rerank'], ['reranking', 'rerank'],
]);
const normalize = (s) => typeof s === 'string' ? s.trim().toLowerCase().replace(/[\s_]+/g, '-') : '';

function declared(row, side) {
  const key = side + '_modalities';
  const fields = row.architecture?.[key] ?? row[key] ?? row[side + 'Modalities'] ??
    row.modalities?.[side] ?? row.capabilities?.[side] ?? row[side + 's'];
  if (fields != null) return fields;
  const arrow = row.architecture?.modality ?? row.modality;
  if (typeof arrow === 'string' && arrow.includes('->')) return arrow.split('->')[side === 'input' ? 0 : 1];
}

function read(value) {
  const names = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[+,]/) :
    Object.keys(value ?? {}).filter((key) => value[key] === true);
  const found = names.map(normalize).map((name) => aliases.get(name) ?? name);
  const known = types.filter((type) => found.includes(type));
  return known.length ? known : ['unknown'];
}

// The first two elements describe input and output, respectively. A
// transcription can produce text but cannot serve a chat endpoint.
function task(name) {
  const pair = /^(text|image|video|audio|speech)(?:-to-|2)(text|image|video|audio|speech)$/.exec(name);
  if (pair) return [pair[1], pair[2]];
  switch (name) {
    case 'llm': case 'chat': case 'completion': case 'chat-completion': case 'text-generation':
      return ['text', 'text'];
    case 'embedding': case 'embeddings': case 'embed': case 'feature-extraction': case 'text-embedding':
      return ['text', 'embedding'];
    case 'rerank': case 'reranker': case 'reranking': case 'ranking':
      return ['text', 'rerank'];
    case 'tts': case 'speech-synthesis': return ['text', 'audio'];
    case 'stt': case 'asr': case 'transcribe': case 'transcription': case 'automatic-speech-recognition':
      return ['audio', 'text'];
    case 'image': case 'image-generation': return [null, 'image'];
    case 'video': case 'video-generation': return [null, 'video'];
    case 'audio': case 'speech': case 'audio-generation': return [null, 'audio'];
    case 'classifier': case 'classification': case 'moderation': case 'decision': case 'scoring':
      return [null, 'unknown'];
  }
}

// Only specific task markers are useful in a bare ID. Generic words like
// "image", "video" and "vision" often refer to an input instead.
function idTask(id) {
  const name = normalize(id);
  if (/(?:^|[^a-z0-9])rerank(?:er|ing)?(?:$|[^a-z0-9])/.test(name)) return task('rerank');
  const marker = /(?:^|[^a-z0-9])(embed(?:ding)?s?|bge|all-minilm|whisper|tts|stt|transcribe|transcription|moderation|stable-diffusion|(?:image|video|audio)-generation|(?:text|image|audio|video)-to-(?:image|video|speech|audio|text))(?=$|[^a-z0-9])/.exec(name)?.[1];
  if (['bge', 'all-minilm', 'embeds'].includes(marker)) return task('embedding');
  if (marker === 'whisper') return task('transcription');
  if (marker === 'stable-diffusion') return task('image-generation');
  return task(marker);
}

function inferred(row, hints) {
  const caps = row.capabilities;
  for (const label of [row.task, row.pipeline_tag, row.mode, row.model_type, row.type]) {
    if (typeof label !== 'string') continue;
    const pair = task(normalize(label)) ?? idTask(label);
    if (pair) return pair;
  }
  const tags = Array.isArray(caps) ? caps : Object.keys(caps ?? {}).filter((key) => caps[key] === true);
  for (const tag of tags) {
    // Unqualified capability flags don't specify a generation direction.
    const name = normalize(tag);
    if (['image', 'video', 'audio', 'speech'].includes(name)) continue;
    const pair = task(name);
    if (pair) return pair;
  }
  const outputs = declared(row, 'output');
  const named = idTask(hints.id ?? row.id ?? row.key ?? row.name ?? row.model) ?? idTask(row.api?.id);
  if (named && (outputs == null || read(outputs).includes(named[1]))) return named;
  if (outputs != null && !read(outputs).includes('text')) return [];
  return hints.chat && caps?.chat !== false ? task('chat') : [];
}

export function classifyModel(row, hints = {}) {
  row ??= {};
  const [input, output] = inferred(row, hints);
  const caps = row.capabilities;
  const vision = caps?.vision ?? (Array.isArray(caps) && caps.includes('vision') ? true : hints.vision);
  const raw = declared(row, 'input');
  // A configured direction can fill a gap in a sparse catalog, but cannot
  // override a declared modality or an identified task such as transcription.
  const inputs = read(raw ?? (input == null ? hints.configured?.inputs : null) ?? [input, vision === true ? 'image' : null]);
  // A sparse capabilities.input object can describe just a chat extension.
  if (raw && raw === caps?.input && !Array.isArray(raw) && typeof raw === 'object' &&
      raw.text === undefined && input === 'text' && !inputs.includes('unknown')) inputs.unshift('text');
  const outputs = read(declared(row, 'output') ?? output ?? hints.configured?.outputs);
  return { inputs, outputs };
}

export function isMediaModel({ inputs, outputs }) {
  return (inputs.includes('text') || inputs.includes('unknown')) &&
    outputs.some((type) => types.includes(type) && type !== 'text');
}

export function isChatModel(row, types = classifyModel(row), hints = {}) {
  row ??= {};
  if (row.capabilities?.chat === false || row.capabilities?.output?.text === false) return false;
  const [input, output] = inferred(row, hints);
  if (output === 'unknown') return false;
  // Some OpenAI-compatible catalogs expose only IDs. Keep their existing
  // routing policy unless there is positive evidence of an incompatible task.
  if (!types.outputs.includes('text')) {
    if (declared(row, 'output') != null || hints.configured?.outputs != null || output || !types.outputs.includes('unknown')) return false;
  }
  if (declared(row, 'input') != null || hints.configured?.inputs != null) return types.inputs.includes('text');
  return !input || input === 'text';
}
