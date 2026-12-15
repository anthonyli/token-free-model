import { randomUUID } from 'node:crypto';
import { GatewayError, invalid } from './errors.js';
import { freeSources } from './free-sources.js';

export const mossSource = freeSources.moss;
const model = mossSource.models[0].id;

function checkFields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('MOSS-VL 请求格式错误');
  const extra = Object.keys(value).find(key => !allowed.includes(key) && value[key] !== undefined);
  if (extra !== undefined) throw invalid(`MOSS-VL 不支持参数 ${extra}`);
}

// The VL endpoint accepts just one user turn. Never fold system messages or
// history into an instruction, and never synthesize uploads for inline data.
export function mossRequest(body) {
  checkFields(body, ['model', 'messages', 'stream', 'max_tokens', 'max_completion_tokens', 'n']);
  if (body.model !== model) throw invalid('请指定 ' + model + ' 免费视觉模型');
  if (body.stream !== undefined && body.stream !== false) throw invalid('MOSS-VL 暂不支持流式输出');
  if (body.n !== undefined && body.n !== 1) throw invalid('MOSS-VL 仅支持单个回答');
  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
    throw invalid('请只指定 max_tokens 或 max_completion_tokens 中的一项');
  }
  const limit = body.max_tokens === undefined ? body.max_completion_tokens : body.max_tokens;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 8192)) {
    throw invalid('MOSS-VL 最大输出 Token 数需为 1 至 8192 的整数');
  }
  if (!Array.isArray(body.messages) || body.messages.length !== 1 || body.messages[0]?.role !== 'user') {
    throw invalid('MOSS-VL 仅支持一条 user 消息');
  }
  const message = body.messages[0];
  checkFields(message, ['role', 'content']);
  const required = 'MOSS-VL 需要非空文字指令和 1 至 5 张图片链接';
  if (!Array.isArray(message.content)) throw invalid(required);
  let images = 0;
  const content = message.content.map(part => {
    if (part?.type === 'text') {
      checkFields(part, ['type', 'text']);
      if (typeof part.text !== 'string' || !part.text.trim()) throw invalid(required);
      return { type: 'input_text', text: part.text };
    }
    if (part?.type !== 'image_url') throw invalid('MOSS-VL 当前只接受文字和图片链接');
    checkFields(part, ['type', 'image_url']);
    checkFields(part.image_url, ['url']);
    const { url } = part.image_url;
    const parsed = typeof url === 'string' && URL.parse(url);
    if (!parsed || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw invalid('MOSS-VL 需要服务端可访问的 HTTP 或 HTTPS 图片链接，不支持 Base64');
    }
    images++;
    return { type: 'input_image', image_url: url };
  });
  if (images < 1 || images > 5 || images === content.length) throw invalid(required);
  const request = { model, input: [{ role: 'user', content }] };
  if (limit !== undefined) request.max_output_tokens = limit;
  return request;
}

function invalidReply() {
  return new GatewayError('MOSS-VL 返回无效的文本响应', { status: 502, code: 'invalid_upstream_response' });
}

export function mossResponse(reply) {
  const limited = reply?.status === 'incomplete' && reply.incomplete_details?.reason === 'max_output_tokens';
  if ((!limited && reply?.status !== 'completed') || reply.error || !Array.isArray(reply.output)) throw invalidReply();
  const parts = [];
  for (const item of reply.output) {
    if (item?.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) throw invalidReply();
    for (const part of item.content) {
      if (part?.type !== 'output_text' || typeof part.text !== 'string') throw invalidReply();
      parts.push(part.text);
    }
  }
  const content = parts.join('');
  if (!content.trim()) throw invalidReply();
  const completion = {
    id: typeof reply.id === 'string' && reply.id ? reply.id : 'chatcmpl-' + randomUUID(),
    object: 'chat.completion', model,
    created: Number.isSafeInteger(reply.created_at) ? reply.created_at : Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: limited ? 'length' : 'stop' }],
  };
  const usage = reply.usage;
  const valid = count => Number.isSafeInteger(count) && count >= 0;
  if (valid(usage?.input_tokens) && valid(usage?.output_tokens)) {
    const cached = usage.input_tokens_details?.cached_tokens;
    const reasoning = usage.output_tokens_details?.reasoning_tokens;
    completion.usage = {
      prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens,
      total_tokens: valid(usage.total_tokens) ? usage.total_tokens : usage.input_tokens + usage.output_tokens,
      ...(valid(cached) && { prompt_tokens_details: { cached_tokens: cached } }),
      ...(valid(reasoning) && { completion_tokens_details: { reasoning_tokens: reasoning } }),
    };
  }
  return completion;
}
