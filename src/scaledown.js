import { randomUUID } from 'node:crypto';
import { GatewayError, invalid } from './errors.js';
import { freeSources } from './free-sources.js';
import { providerPresets } from './channel-presets.js';

export const scaledownSource = freeSources.scaledown;
const { baseURL, models } = scaledownSource;
const tasks = models.map(model => model.id);
const paths = providerPresets.adapters.scaledown;

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => object(value) && Object.keys(value).length > 0;

function textOf(content) {
  if (Array.isArray(content) && content.every(part => part?.type === 'text' && typeof part.text === 'string')) {
    content = content.map(part => part.text).join('');
  }
  if (typeof content !== 'string' || !content.trim()) throw invalid('ScaleDown 需要非空文字');
  return content;
}

// Only the first two tasks use Chat Completions on the upstream side.
export function scaledownRequest(body) {
  const { model, messages } = body;
  if (!tasks.includes(model)) throw invalid('ScaleDown 型号不在赠额范围内');
  if (body.stream) throw invalid('ScaleDown 不支持流式输出');
  if (body.n !== undefined && body.n !== 1) throw invalid('ScaleDown 每次只能提交一个任务');
  if (!Array.isArray(messages) || messages.at(-1)?.role !== 'user' ||
      messages.slice(0, -1).some(m => m?.role !== 'system')) {
    throw invalid('ScaleDown 支持一条 user 消息，可在前面附上 system 指令');
  }
  const input = messages.map(m => ({ role: m.role, content: textOf(m.content) }));
  const text = input.at(-1).content;
  if (model === 'classify') {
    if (input.length !== 1 || !nonempty(body.questions)) {
      throw invalid('分类任务需要一条 user 消息和非空 questions 对象');
    }
    return { url: baseURL + paths.classifyPath, body: { model, state: text, questions: body.questions } };
  }
  if (model === 'compress') {
    if (input.length < 2) throw invalid('压缩任务需要在 system 中提供待压缩的上下文，在 user 中提供问题');
    const rate = body.scaledown?.rate ?? 'auto';
    if (rate !== 'auto' && (!Number.isFinite(rate) || rate < 0 || rate > 1)) {
      throw invalid('压缩比例需为 auto 或 0 到 1 之间的数字');
    }
    const context = input.slice(0, -1).map(m => m.content).join('\n');
    return { url: new URL(paths.compressPath, baseURL).href, body: { context, prompt: text, scaledown: { rate } } };
  }
  const payload = { model, messages: input };
  if (model === 'extract') {
    const format = body.response_format;
    if (format?.type !== 'json_schema' || !nonempty(format.json_schema?.schema?.properties)) {
      throw invalid('提取任务需要通过 response_format.json_schema 指定要提取的字段');
    }
    payload.response_format = format;
  } else if (body.max_tokens !== undefined || body.max_completion_tokens !== undefined) {
    payload.max_tokens = body.max_tokens ?? body.max_completion_tokens;
  }
  return { url: baseURL + paths.chatPath, body: payload };
}

export function scaledownResponse(model, reply) {
  if (model === 'extract' || model === 'summarize') return reply;
  let content, input, output;
  if (model === 'classify' && nonempty(reply?.answers)) {
    content = JSON.stringify(reply.answers);
    input = reply.usage?.input_tokens;
    output = reply.usage?.output_tokens;
  } else if (model === 'compress' && reply?.successful && reply.results?.success) {
    content = reply.results.compressed_prompt;
    input = reply.input_tokens;
    output = reply.results.compressed_prompt_tokens;
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new GatewayError('ScaleDown 未返回有效的任务结果', { status: 502, code: 'invalid_upstream_response' });
  }
  const result = {
    id: 'chatcmpl-' + randomUUID(), object: 'chat.completion', model, created: Math.floor(Date.now() / 1000),
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
  if ([input, output].every(count => Number.isSafeInteger(count) && count >= 0)) {
    result.usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  }
  return result;
}
