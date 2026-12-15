import { invalid } from './errors.js';
import { freeSources } from './free-sources.js';

export const bilibiliSource = freeSources.bilibili;
const model = bilibiliSource.models[0].id;

// The official inference/llm/call_api.py uses zero temperature and disables
// thinking so the translation itself is returned in message.content.
export function bilibiliRequest(body) {
  if (body?.model !== model) throw invalid('请指定 ' + model + ' 翻译模型');
  if (!Array.isArray(body.messages) || !body.messages.some(m => m?.role === 'user')) {
    throw invalid('翻译请求需要用户消息');
  }
  if (body.chat_template_kwargs?.enable_thinking || body.reasoning_effort) {
    throw invalid('Index-Translate 翻译接口不支持推理模式');
  }
  if (body.tools?.length || body.tool_choice || body.messages.some(m => m?.role === 'tool' || m?.tool_calls?.length)) {
    throw invalid('Index-Translate 翻译接口不支持工具调用');
  }
  if (body.n !== undefined && body.n !== 1) throw invalid('Index-Translate 仅返回一个翻译结果');
  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
    throw invalid('请只指定 max_tokens 或 max_completion_tokens 中的一项');
  }
  // Message blocks have already passed the shared Chat Completions normalizer.
  // Do not send user identifiers, client metadata, or previous reasoning.
  const messages = body.messages.map(message => {
    if (!['system', 'developer', 'user', 'assistant'].includes(message?.role) ||
        !(typeof message.content === 'string' || Array.isArray(message.content))) {
      throw invalid('Index-Translate 只支持图文翻译');
    }
    return { role: message.role, content: message.content };
  });
  const payload = {
    model, messages,
    temperature: body.temperature ?? 0,
    chat_template_kwargs: { enable_thinking: false },
  };
  const limit = body.max_tokens ?? body.max_completion_tokens;
  if (limit !== undefined) payload.max_tokens = limit;
  for (const key of ['stream', 'stream_options', 'top_p', 'stop', 'seed', 'frequency_penalty', 'presence_penalty']) {
    if (body[key] !== undefined) payload[key] = body[key];
  }
  return payload;
}
