export const builtinGroups = [
  { id: 'group/chat', name: '日常对话', type: 'text', description: '适合问答、写作和翻译。' },
  { id: 'group/code', name: '编程开发', type: 'text', description: '编写、解释和调试代码。' },
  { id: 'group/reasoning', name: '深度推理', type: 'text', description: '分析复杂问题，进行多步推理。' },
  { id: 'group/image', name: '图片生成', type: 'image', description: '根据文字描述生成图片。' },
  { id: 'group/vision', name: '视觉理解', type: 'text', description: '识别图片内容，回答关于图片的问题。' },
];

// Sparse catalogs often supply only a model ID. Match distinct model markers,
// not provider names, descriptions, or generic features such as tool calling.
const code = /(?:^|[^a-z0-9])(?:code|coder|coding|codex|codestral|codellama|starcoder2?)(?=$|[^a-z0-9])/i;
const reasoning = /(?:^|[^a-z0-9])(?:reasoner|reasoning|thinking|deepseek[-_. ]?r1|qwq|o[134])(?=$|[^a-z0-9])/i;

function specialized(entry, key, marker) {
  const declared = entry.capabilities?.[key] ?? entry.details?.[key];
  if (typeof declared === 'boolean') return declared;
  const model = entry.id.slice(entry.id.lastIndexOf('/') + 1);
  const label = model + ' ' + (entry.details?.name ?? '');
  if (key === 'reasoning' && /(?:^|[^a-z0-9])non?[-_ ]?(?:thinking|reasoning)(?=$|[^a-z0-9])/i.test(label)) return false;
  return marker.test(label);
}

// The gateway checks eligibility, provider restrictions and endpoint support.
export function matchesBuiltinGroup(id, entry) {
  if (id === 'group/image') return entry.media === true && entry.types.outputs.includes('image');
  if (!entry.chat) return false;
  switch (id) {
    case 'group/chat': return true;
    case 'group/code': return specialized(entry, 'code', code);
    case 'group/reasoning': return specialized(entry, 'reasoning', reasoning);
    case 'group/vision': return entry.capabilities?.vision ?? entry.types.inputs.includes('image');
    default: return false;
  }
}
