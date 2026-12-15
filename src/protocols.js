import { randomUUID } from 'node:crypto';
import { GatewayError, invalid } from './errors.js';

// 协议表示与事件顺序移植自 magpie，许可见 THIRD_PARTY_NOTICES。
const protocols = new Set(['chat', 'responses', 'messages']);
const roles = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
const finishReasons = new Set(['stop', 'length', 'tool_calls', 'function_call', 'content_filter']);
const id = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const unsupported = (message) => new GatewayError(message, { status: 400, code: 'unsupported_feature' });
const upstreamError = (message) => new GatewayError(message, { status: 502, code: 'invalid_upstream_response' });

function object(value, name) {
  if (!isObject(value)) throw invalid(`${name} 必须是对象`);
  return value;
}

function string(value, name, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw invalid(`${name} 必须是字符串`);
  return value;
}

function checkKeys(value, allowed, name) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key) && value[key] !== undefined) throw unsupported(`${name} 暂不支持参数 ${key}`);
  }
}

function optionalPositive(value, name) {
  if (value !== undefined && (!Number.isInteger(value) || value < 1)) throw invalid(`${name} 必须是正整数`);
  return value;
}

function imageURL(value) {
  string(value, '图片地址');
  if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(value)) return value;
  let url;
  try { url = new URL(value); } catch { throw invalid('图片地址必须是 HTTP、HTTPS 或 base64 data URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw invalid('图片地址必须是 HTTP、HTTPS 或 base64 data URL');
  return value;
}

function contentParts(value, mode, role) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) throw invalid('消息 content 必须是字符串或数组');
  return value.map((raw) => {
    const part = object(raw, '内容块');
    if (mode !== 'chat' && opaqueState(part)) throw unsupported('不能跨协议转发内容块中的加密或签名状态');
    if (['text', 'input_text', 'output_text'].includes(part.type)) {
      return { type: 'text', text: string(part.text, '内容块 text', true) };
    }
    if (part.type === 'image_url' && mode === 'chat') {
      const image = object(part.image_url, 'image_url');
      return { type: 'image_url', image_url: { url: imageURL(image.url), ...(image.detail === undefined ? {} : { detail: image.detail }) } };
    }
    if (part.type === 'input_image' && mode === 'responses') {
      if (part.file_id) throw unsupported('暂不支持引用上传图片的 file_id');
      return { type: 'image_url', image_url: { url: imageURL(part.image_url), ...(part.detail === undefined ? {} : { detail: part.detail }) } };
    }
    if (part.type === 'image' && mode === 'messages') {
      const source = object(part.source, '图片 source');
      if (source.type === 'url') return { type: 'image_url', image_url: { url: imageURL(source.url) } };
      if (source.type === 'base64') {
        string(source.media_type, '图片 media_type');
        string(source.data, '图片 data');
        return { type: 'image_url', image_url: { url: imageURL(`data:${source.media_type};base64,${source.data}`) } };
      }
      throw unsupported('暂不支持这种图片 source');
    }
    throw unsupported(`${role} 消息暂不支持内容类型 ${String(part.type)}`);
  });
}

function toolDefinition(raw, mode) {
  const tool = object(raw, '工具定义');
  if (mode === 'chat') {
    if (tool.type !== 'function') throw unsupported('首版只支持 function 工具，不执行服务端工具');
    const fn = object(tool.function, '工具 function');
    string(fn.name, '工具名称');
    if (fn.parameters !== undefined) object(fn.parameters, '工具 parameters');
    return { ...tool, function: { ...fn } };
  }
  if (mode === 'responses') {
    if (tool.type !== 'function') throw unsupported('首版只支持 function 工具，不支持托管工具或 custom 工具');
    if (tool.namespace !== undefined) throw unsupported('暂不支持工具 namespace');
    string(tool.name, '工具名称');
    if (tool.parameters !== undefined) object(tool.parameters, '工具 parameters');
    return { type: 'function', function: { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.parameters ?? { type: 'object', properties: {} }, ...(tool.strict === undefined ? {} : { strict: tool.strict }) } };
  }
  if (tool.type !== undefined && tool.type !== 'custom') throw unsupported('暂不支持 Anthropic 托管工具');
  if (tool.defer_loading || tool.allowed_callers !== undefined || tool.eager_input_streaming !== undefined) throw unsupported('暂不支持延迟加载工具或改变工具调用校验方式');
  string(tool.name, '工具名称');
  if (tool.input_schema !== undefined) object(tool.input_schema, '工具 input_schema');
  return { type: 'function', function: { name: tool.name, ...(tool.description === undefined ? {} : { description: tool.description }), parameters: tool.input_schema ?? { type: 'object', properties: {} }, ...(tool.strict === undefined ? {} : { strict: tool.strict }) } };
}

function toolsOf(body, mode) {
  if (body.tools === undefined) return undefined;
  if (!Array.isArray(body.tools)) throw invalid('tools 必须是数组');
  const tools = body.tools.map((tool) => toolDefinition(tool, mode));
  const names = tools.map((tool) => tool.function.name);
  if (new Set(names).size !== names.length) throw invalid('工具名称不能重复');
  return tools;
}

function toolChoice(value, mode) {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && ['auto', 'none', 'required'].includes(value)) return value;
  const choice = object(value, 'tool_choice');
  if (mode === 'messages') {
    checkKeys(choice, ['type', 'name', 'disable_parallel_tool_use'], 'tool_choice');
    if (choice.type === 'auto' || choice.type === 'none') return choice.type;
    if (choice.type === 'any') return 'required';
    if (choice.type === 'tool') return { type: 'function', function: { name: string(choice.name, '工具名称') } };
  } else if (choice.type === 'function') {
    const name = mode === 'chat' ? object(choice.function, 'tool_choice.function').name : choice.name;
    return { type: 'function', function: { name: string(name, '工具名称') } };
  }
  throw unsupported('暂不支持这种 tool_choice');
}

function historyCall(raw) {
  const call = object(raw, '工具调用');
  if (call.type !== undefined && call.type !== 'function') throw unsupported('暂不支持非 function 工具调用');
  const fn = object(call.function, '工具调用 function');
  return { ...call, id: string(call.id, '工具调用 id'), type: 'function', function: { ...fn, name: string(fn.name, '工具名称'), arguments: string(fn.arguments, '工具 arguments', true) } };
}

function validateToolPairs(messages) {
  const pending = new Set();
  const used = new Set();
  for (const message of messages) {
    if (message.role === 'tool') {
      if (!pending.delete(message.tool_call_id)) throw invalid(`工具结果找不到对应调用：${message.tool_call_id}`);
      continue;
    }
    if (pending.size) throw invalid('工具调用必须先收到全部对应结果，再继续对话');
    for (const call of message.tool_calls ?? []) {
      if (used.has(call.id)) throw invalid(`工具调用 id 重复：${call.id}`);
      pending.add(call.id);
      used.add(call.id);
    }
  }
  if (pending.size) throw invalid('工具调用缺少对应结果');
}

function normalizeChat(body) {
  if (!Array.isArray(body.messages) || !body.messages.length) throw invalid('messages 必须是非空数组');
  const messages = body.messages.map((raw) => {
    const message = object(raw, '消息');
    if (!roles.has(message.role)) throw unsupported(`暂不支持消息角色 ${String(message.role)}`);
    if (message.function_call !== undefined) throw unsupported('请使用 tool_calls，不支持旧版 function_call');
    const out = { ...message };
    if (message.content !== null && message.content !== undefined) out.content = contentParts(message.content, 'chat', message.role);
    if (message.tool_calls !== undefined) {
      if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) throw invalid('只有 assistant 消息可以包含 tool_calls 数组');
      out.tool_calls = message.tool_calls.map(historyCall);
    }
    if (message.role === 'tool') string(message.tool_call_id, 'tool_call_id');
    if (message.content == null && !message.tool_calls?.length && typeof message.refusal !== 'string') throw invalid('消息缺少 content');
    return out;
  });
  validateToolPairs(messages);
  const tools = toolsOf(body, 'chat');
  const choice = toolChoice(body.tool_choice, 'chat');
  optionalPositive(body.max_tokens, 'max_tokens');
  optionalPositive(body.max_completion_tokens, 'max_completion_tokens');
  return { ...body, messages, ...(tools === undefined ? {} : { tools }), ...(choice === undefined ? {} : { tool_choice: choice }) };
}

function commonFields(body) {
  const out = {};
  for (const key of ['model', 'stream', 'temperature', 'top_p', 'parallel_tool_calls', 'user', 'metadata', 'service_tier']) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (out.parallel_tool_calls !== undefined && typeof out.parallel_tool_calls !== 'boolean') throw invalid('parallel_tool_calls 必须是布尔值');
  return out;
}

function responseFormat(raw) {
  const format = object(raw, '输出格式');
  if (format.type === 'text') return undefined;
  if (format.type === 'json_object') return { type: 'json_object' };
  if (format.type === 'json_schema') {
    object(format.schema, 'JSON schema');
    return { type: 'json_schema', json_schema: { name: format.name ?? 'response', schema: format.schema, ...(format.description === undefined ? {} : { description: format.description }), ...(format.strict === undefined ? {} : { strict: format.strict }) } };
  }
  throw unsupported('暂不支持这种输出格式');
}

// Codex uses (namespace, name) pairs. Reserve unqualified names first, including
// tools kept only in conversation history, so flattening never shadows one.
function codexRequest(source, toolNames) {
  const { prompt_cache_key, client_metadata, ...body } = source;
  if (prompt_cache_key !== undefined) string(prompt_cache_key, 'prompt_cache_key');
  if (client_metadata !== undefined) {
    for (const value of Object.values(object(client_metadata, 'client_metadata'))) string(value, 'client_metadata', true);
  }
  // This asks for encrypted state if available. It carries no history itself.
  if (body.include !== undefined && !Array.isArray(body.include)) throw invalid('include 必须是数组');
  if (body.include?.length === 1 && body.include[0] === 'reasoning.encrypted_content') delete body.include;
  if (isObject(body.reasoning) && body.reasoning.summary === 'auto') {
    body.reasoning = { ...body.reasoning };
    delete body.reasoning.summary;
  }

  const tools = Array.isArray(body.tools) ? body.tools : [];
  const input = Array.isArray(body.input) ? body.input : [];
  const reserved = new Set(tools.map(tool => tool?.name));
  for (const item of input) if (item?.type === 'function_call' && !item.namespace) reserved.add(item.name);
  if (!body.tool_choice?.namespace) reserved.add(body.tool_choice?.name);
  const aliases = new Map();
  let suffix = 0;
  function encode(namespace, name) {
    if (!(toolNames instanceof Map)) throw invalid('缺少工具命名空间映射');
    string(namespace, '工具命名空间');
    string(name, '工具名称');
    const key = JSON.stringify([namespace, name]);
    if (aliases.has(key)) return aliases.get(key);
    const base = (namespace + '__' + name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    let alias = base;
    while (reserved.has(alias)) alias = 'tf_' + (++suffix) + '_' + base.slice(0, 48);
    reserved.add(alias);
    aliases.set(key, alias);
    toolNames.set(alias, { namespace, name });
    return alias;
  }
  if (tools.length) body.tools = tools.flatMap(tool => {
    if (tool?.type !== 'namespace') return [tool];
    checkKeys(tool, ['type', 'name', 'description', 'tools'], 'namespace');
    if (!Array.isArray(tool.tools) || !tool.tools.length) throw invalid('namespace 需要非空的工具数组');
    if (tool.description !== undefined) string(tool.description, '命名空间描述', true);
    return tool.tools.map(fn => {
      if (fn?.type !== 'function') throw unsupported('命名空间只支持 function 工具');
      checkKeys(fn, ['type', 'name', 'description', 'parameters', 'strict'], 'namespace function');
      if (fn.description !== undefined) string(fn.description, '工具描述', true);
      const description = [tool.description, fn.description].filter(Boolean).join('\n');
      return { ...fn, name: encode(tool.name, fn.name), description };
    });
  });
  if (input.length) body.input = input.map(item => item?.type === 'function_call' && item.namespace != null
    ? { ...item, name: encode(item.namespace, item.name) } : item);
  const choice = body.tool_choice;
  if (choice?.type === 'function' && choice.namespace != null) {
    body.tool_choice = { ...choice, name: encode(choice.namespace, choice.name) };
  }
  return body;
}

function normalizeResponses(body) {
  checkKeys(body, ['model', 'input', 'instructions', 'stream', 'tools', 'tool_choice', 'temperature', 'top_p', 'max_output_tokens', 'parallel_tool_calls', 'metadata', 'user', 'service_tier', 'text', 'reasoning', 'previous_response_id', 'background', 'store', 'include', 'truncation', 'conversation'], 'Responses');
  if (body.previous_response_id != null || body.conversation != null) throw unsupported('首版不保存上游会话，请发送完整 input，不支持 previous_response_id 或 conversation');
  if (body.background === true || body.store === true) throw unsupported('首版不支持后台任务或服务端保存响应');
  if (body.include?.length || (body.truncation !== undefined && body.truncation !== 'disabled')) throw unsupported('暂不支持 include 或自动截断');
  const messages = [];
  if (body.instructions !== undefined) messages.push({ role: 'system', content: string(body.instructions, 'instructions', true) });
  if (typeof body.input === 'string') messages.push({ role: 'user', content: body.input });
  else if (Array.isArray(body.input)) {
    for (const raw of body.input) {
      const item = object(raw, 'input 条目');
      if (opaqueState(item)) throw unsupported('不能跨协议转发 input 条目中的加密或签名状态');
      if (item.type === 'function_call') {
        const call = { id: string(item.call_id, 'function_call.call_id'), type: 'function', function: { name: string(item.name, '工具名称'), arguments: string(item.arguments, '工具 arguments', true) } };
        const previous = messages.at(-1);
        if (previous?.role === 'assistant') (previous.tool_calls ??= []).push(call);
        else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
      } else if (item.type === 'function_call_output') {
        if (typeof item.output !== 'string' && !Array.isArray(item.output)) throw invalid('function_call_output.output 必须是字符串或文本数组');
        const content = contentParts(item.output, 'responses', 'tool');
        if (Array.isArray(content) && content.some((part) => part.type !== 'text')) throw unsupported('首版工具结果只支持文本');
        messages.push({ role: 'tool', tool_call_id: string(item.call_id, 'function_call_output.call_id'), content });
      } else if (item.type === 'message' || item.type === undefined) {
        if (!['system', 'developer', 'user', 'assistant'].includes(item.role)) throw unsupported(`暂不支持 input 角色 ${String(item.role)}`);
        messages.push({ role: item.role, content: contentParts(item.content, 'responses', item.role) });
      } else {
        throw unsupported(`暂不支持 Responses 条目 ${String(item.type)}，不能跨协议传递加密推理或托管工具状态`);
      }
    }
  } else throw invalid('input 必须是字符串或消息数组');
  if (!messages.length) throw invalid('input 不能为空');
  validateToolPairs(messages);
  const out = { ...commonFields(body), messages };
  const tools = toolsOf(body, 'responses');
  const choice = toolChoice(body.tool_choice, 'responses');
  if (tools !== undefined) out.tools = tools;
  if (choice !== undefined) out.tool_choice = choice;
  if (body.max_output_tokens !== undefined) out.max_tokens = optionalPositive(body.max_output_tokens, 'max_output_tokens');
  if (body.text !== undefined) {
    const text = object(body.text, 'text');
    checkKeys(text, ['format'], 'text');
    if (text.format !== undefined) {
      const format = responseFormat(text.format);
      if (format) out.response_format = format;
    }
  }
  if (body.reasoning !== undefined) {
    const reasoning = object(body.reasoning, 'reasoning');
    checkKeys(reasoning, ['effort'], 'reasoning');
    if (reasoning.effort !== undefined) out.reasoning_effort = string(reasoning.effort, 'reasoning.effort');
  }
  return out;
}

function toolResultText(block) {
  let content = block.content ?? '';
  if (Array.isArray(content)) {
    content = content.map((part) => {
      object(part, '工具结果内容块');
      if (part.type !== 'text') throw unsupported('首版工具结果只支持文本');
      return string(part.text, '工具结果 text', true);
    }).join('\n');
  }
  string(content, '工具结果 content', true);
  return block.is_error ? `[工具返回错误]\n${content}` : content;
}

function systemMessage(value) {
  const content = contentParts(value, 'messages', 'system');
  if (Array.isArray(content) && content.some((part) => part.type !== 'text')) throw unsupported('system 只支持文本');
  return { role: 'system', content };
}

function normalizeMessages(body, ccSwitch) {
  checkKeys(body, ['model', 'messages', 'system', 'stream', 'max_tokens', 'tools', 'tool_choice', 'temperature', 'top_p', 'stop_sequences', 'metadata', 'thinking', 'output_config', 'service_tier'], 'Messages');
  if (!Array.isArray(body.messages) || !body.messages.length) throw invalid('messages 必须是非空数组');
  const messages = [];
  if (body.system !== undefined) messages.push(systemMessage(body.system));
  for (const raw of body.messages) {
    const message = object(raw, '消息');
    if (ccSwitch && message.role === 'system') {
      checkKeys(message, ['role', 'content'], 'system');
      messages.push(systemMessage(message.content));
      continue;
    }
    if (!['user', 'assistant'].includes(message.role)) throw invalid('Messages 只支持 user 和 assistant 消息');
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) throw invalid('消息 content 必须是字符串或内容块数组');
    const parts = [], calls = [], results = [];
    let thinking = '';
    for (const rawPart of message.content) {
      const part = object(rawPart, '内容块');
      if (part.type !== 'thinking' && opaqueState(part)) throw unsupported('不能跨协议转发内容块中的加密或签名状态');
      if (part.type === 'tool_use') {
        if (message.role !== 'assistant') throw invalid('tool_use 必须属于 assistant 消息');
        object(part.input, 'tool_use.input');
        calls.push({ id: string(part.id, 'tool_use.id'), type: 'function', function: { name: string(part.name, '工具名称'), arguments: JSON.stringify(part.input) } });
      } else if (part.type === 'tool_result') {
        if (message.role !== 'user') throw invalid('tool_result 必须属于 user 消息');
        results.push({ role: 'tool', tool_call_id: string(part.tool_use_id, 'tool_use_id'), content: toolResultText(part) });
      } else if (part.type === 'thinking') {
        if (part.signature !== undefined && typeof part.signature !== 'string') throw invalid('thinking.signature 必须是字符串');
        if (message.role !== 'assistant' || part.signature) throw unsupported('不能将上游签名的 thinking 历史转发给另一种协议');
        thinking += string(part.thinking, 'thinking', true);
      } else if (part.type === 'redacted_thinking') throw unsupported('不能跨协议转发 redacted_thinking');
      else parts.push(...contentParts([part], 'messages', message.role));
    }
    messages.push(...results);
    if (parts.length || calls.length || thinking || !results.length) {
      messages.push({ role: message.role, content: parts.length ? parts : calls.length ? null : '', ...(calls.length ? { tool_calls: calls } : {}), ...(thinking ? { reasoning_content: thinking } : {}) });
    }
  }
  validateToolPairs(messages);
  const out = { ...commonFields(body), messages };
  const tools = toolsOf(body, 'messages');
  const choice = toolChoice(body.tool_choice, 'messages');
  if (tools !== undefined) out.tools = tools;
  if (choice !== undefined) out.tool_choice = choice;
  if (isObject(body.tool_choice) && body.tool_choice.disable_parallel_tool_use !== undefined) {
    if (typeof body.tool_choice.disable_parallel_tool_use !== 'boolean') throw invalid('disable_parallel_tool_use 必须是布尔值');
    out.parallel_tool_calls = !body.tool_choice.disable_parallel_tool_use;
  }
  if (body.max_tokens !== undefined) out.max_tokens = optionalPositive(body.max_tokens, 'max_tokens');
  if (body.stop_sequences !== undefined) {
    if (!Array.isArray(body.stop_sequences) || body.stop_sequences.some((stop) => typeof stop !== 'string')) throw invalid('stop_sequences 必须是字符串数组');
    out.stop = [...body.stop_sequences];
  }
  if (body.thinking !== undefined) {
    const thinking = object(body.thinking, 'thinking');
    if (thinking.type !== 'disabled') throw unsupported('首版不支持 Anthropic 的自适应或固定预算推理，请关闭该选项');
    out.reasoning_effort = 'none';
  }
  if (body.output_config !== undefined) {
    const config = object(body.output_config, 'output_config');
    checkKeys(config, ['format', 'effort'], 'output_config');
    if (config.effort !== undefined) out.reasoning_effort = string(config.effort, 'output_config.effort');
    if (config.format !== undefined) out.response_format = responseFormat(config.format);
  }
  return out;
}

export function normalizeRequest(protocol, body, { ccSwitch = false, toolNames } = {}) {
  if (!protocols.has(protocol)) throw invalid('未知入口协议');
  object(body, '请求');
  string(body.model, 'model');
  // Provider, extension and fallback selection belong to the administrator.
  for (const key of ['plugin', 'plugins', 'provider', 'models', 'route', 'apiKey', 'baseURL']) {
    if (Object.hasOwn(body, key)) throw invalid(`请求不能指定 ${key}，请使用网关提供的模型 ID`);
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw invalid('stream 必须是布尔值');
  if (protocol !== 'chat' && body.n !== undefined && body.n !== 1) throw unsupported('跨协议转换只支持一个候选回答');
  if (ccSwitch && protocol === 'responses') body = codexRequest(body, toolNames);
  const out = protocol === 'chat' ? normalizeChat(body) : protocol === 'responses' ? normalizeResponses(body) : normalizeMessages(body, ccSwitch);
  if (ccSwitch && protocol !== 'chat') delete out.metadata;
  out.model = body.model;
  out.stream = body.stream ?? false;
  return out;
}

function jsonArguments(value) {
  if (value === '' || value === undefined) return {};
  try {
    const parsed = JSON.parse(value);
    if (isObject(parsed)) return parsed;
  } catch {}
  throw upstreamError('上游工具 arguments 不是完整 JSON 对象');
}

function usageOf(raw = {}) {
  const input = Number.isFinite(raw.prompt_tokens) ? raw.prompt_tokens : 0;
  const output = Number.isFinite(raw.completion_tokens) ? raw.completion_tokens : 0;
  const cached = Number.isFinite(raw.prompt_tokens_details?.cached_tokens) ? raw.prompt_tokens_details.cached_tokens : 0;
  const reasoning = Number.isFinite(raw.completion_tokens_details?.reasoning_tokens) ? raw.completion_tokens_details.reasoning_tokens : 0;
  return {
    responses: { input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: output, output_tokens_details: { reasoning_tokens: reasoning }, total_tokens: raw.total_tokens ?? input + output },
    messages: { input_tokens: Math.max(0, input - cached), output_tokens: output, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 },
  };
}

function messageStop(reason, refused = false) {
  if (refused || reason === 'content_filter') return 'refusal';
  if (reason === 'length') return 'max_tokens';
  if (reason === 'tool_calls' || reason === 'function_call') return 'tool_use';
  return 'end_turn';
}

function responseStatus(reason) {
  if (reason === 'length') return { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
  if (reason === 'content_filter') return { status: 'incomplete', incomplete_details: { reason: 'content_filter' } };
  return { status: 'completed', incomplete_details: null };
}

function textOfMessage(message) {
  if (message.content == null) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content) && message.content.every((part) => part?.type === 'text' && typeof part.text === 'string')) return message.content.map((part) => part.text).join('');
  throw upstreamError('上游返回了无法转换的消息内容');
}

function opaqueState(value) {
  return ['reasoning_details', 'encrypted_content', 'signature', 'thinking_blocks', 'extra_content'].some((key) => {
    const field = value[key];
    if (Array.isArray(field)) return field.length > 0;
    if (isObject(field)) return Object.keys(field).length > 0;
    return field !== undefined && field !== null && field !== '';
  });
}

// Chat can carry a vendor's signed tool or reasoning history verbatim. It is
// valid on its original route, but must not be replayed on a different account.
export function hasPrivateHistory(messages) {
  return messages.some((m) => opaqueState(m) || m.tool_calls?.some(opaqueState) ||
    (isObject(m.reasoning_content) && opaqueState(m.reasoning_content)));
}

function reasoningText(value) {
  if (opaqueState(value)) throw upstreamError('上游包含无法跨协议传递的推理或签名状态');
  for (const key of ['reasoning_content', 'reasoning']) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') throw upstreamError('上游推理字段不是可转换的文本');
  }
  if (value.reasoning_content && value.reasoning && value.reasoning_content !== value.reasoning) throw upstreamError('上游同时返回了不同的推理文本字段');
  return value.reasoning_content || value.reasoning || '';
}

function completionChoice(response) {
  if (!isObject(response) || !Array.isArray(response.choices) || response.choices.length !== 1 || !isObject(response.choices[0].message)) throw upstreamError('跨协议响应必须包含一个有效的 choices.message');
  const choice = response.choices[0];
  if (choice.finish_reason !== undefined && choice.finish_reason !== null && !finishReasons.has(choice.finish_reason)) throw upstreamError('上游返回未知 finish_reason');
  if (choice.message.audio || choice.message.function_call) throw upstreamError('暂不支持转换上游音频或旧版 function_call');
  return choice;
}

function callsOf(message) {
  if (message.tool_calls === undefined) return [];
  if (!Array.isArray(message.tool_calls)) throw upstreamError('上游 tool_calls 不是数组');
  return message.tool_calls.map((call) => {
    if (isObject(call) && opaqueState(call)) throw upstreamError('上游工具调用包含无法跨协议传递的签名状态');
    if (call?.type !== 'function' || !isObject(call.function) || typeof call.function.name !== 'string' || !call.function.name) throw upstreamError('上游返回无效的 function 工具调用');
    const callId = typeof call.id === 'string' && call.id ? call.id : id('call');
    const args = call.function.arguments ?? '{}';
    if (typeof args !== 'string') throw upstreamError('上游工具 arguments 必须是字符串');
    jsonArguments(args);
    return { id: callId, name: call.function.name, arguments: args || '{}' };
  });
}

function responseTool(toolNames, name) {
  return toolNames?.get(name) ?? { name };
}

export function convertResponse(protocol, response, { model, toolNames } = {}) {
  if (!protocols.has(protocol)) throw invalid('未知入口协议');
  if (protocol === 'chat') return { ...response, model: model ?? response.model };
  const choice = completionChoice(response);
  const message = choice.message;
  const text = textOfMessage(message);
  const calls = callsOf(message);
  const reasoning = reasoningText(message);
  const refusal = typeof message.refusal === 'string' ? message.refusal : '';
  const selectedModel = model ?? response.model;
  if (protocol === 'messages') {
    const content = [];
    if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: '' });
    if (text) content.push({ type: 'text', text });
    if (refusal) content.push({ type: 'text', text: refusal });
    for (const call of calls) content.push({ type: 'tool_use', id: call.id, name: call.name, input: jsonArguments(call.arguments) });
    return { id: id('msg'), type: 'message', role: 'assistant', model: selectedModel, content, stop_reason: messageStop(choice.finish_reason, Boolean(refusal)), stop_sequence: null, usage: usageOf(response.usage).messages };
  }
  const output = [];
  if (reasoning) output.push({ id: id('rs'), type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoning }] });
  const content = [];
  if (text) content.push({ type: 'output_text', text, annotations: [] });
  if (refusal) content.push({ type: 'refusal', refusal });
  if (content.length) output.push({ id: id('msg'), type: 'message', role: 'assistant', status: 'completed', content });
  for (const call of calls) output.push({ id: id('fc'), type: 'function_call', call_id: call.id, ...responseTool(toolNames, call.name), arguments: call.arguments, status: 'completed' });
  return { id: id('resp'), object: 'response', created_at: response.created ?? Math.floor(Date.now() / 1000), model: selectedModel, ...responseStatus(choice.finish_reason), output, output_text: text, usage: usageOf(response.usage).responses, error: null, parallel_tool_calls: true, tool_choice: 'auto', tools: [] };
}

class StreamState {
  constructor(model) {
    this.model = model;
    this.started = false;
    this.finished = false;
    this.finishReason = null;
    this.usage = {};
    this.tools = new Map();
  }

  choices(chunk) {
    if (!isObject(chunk) || !Array.isArray(chunk.choices)) throw upstreamError('上游流式事件缺少 choices');
    if (chunk.choices.length > 1) throw upstreamError('跨协议流式响应不能包含多个候选回答');
    if (chunk.usage) this.usage = chunk.usage;
    for (const choice of chunk.choices) {
      if ((choice.index ?? 0) !== 0) throw upstreamError('跨协议流式响应只支持一个候选回答');
      if (!isObject(choice.delta)) throw upstreamError('上游流式事件缺少 delta');
      if (choice.finish_reason != null) {
        if (!finishReasons.has(choice.finish_reason)) throw upstreamError('上游流返回未知 finish_reason');
        this.finishReason = choice.finish_reason;
      }
    }
    return chunk.choices;
  }

  toolDeltas(delta) {
    if (delta.tool_calls === undefined) return [];
    if (!Array.isArray(delta.tool_calls)) throw upstreamError('上游流式 tool_calls 必须是数组');
    return delta.tool_calls.map((raw) => {
      if (!isObject(raw) || !Number.isInteger(raw.index) || raw.index < 0 || raw.index > 1024) throw upstreamError('上游工具索引无效');
      if (opaqueState(raw)) throw upstreamError('上游工具调用包含无法跨协议传递的签名状态');
      if (raw.type !== undefined && raw.type !== 'function') throw upstreamError('上游返回了不支持的工具类型');
      let tool = this.tools.get(raw.index);
      if (!tool) {
        tool = { id: '', name: '', arguments: '', sentArguments: 0, opened: false };
        this.tools.set(raw.index, tool);
      }
      if (raw.id !== undefined) {
        if (typeof raw.id !== 'string' || (tool.id && raw.id !== tool.id)) throw upstreamError('流式工具调用 id 发生变化');
        tool.id = raw.id;
      }
      if (raw.function !== undefined) {
        if (!isObject(raw.function)) throw upstreamError('上游工具 function 必须是对象');
        if (raw.function.name !== undefined) {
          if (typeof raw.function.name !== 'string' || tool.opened) throw upstreamError('工具开始输出参数后不能再修改名称');
          tool.name += raw.function.name;
        }
        if (raw.function.arguments !== undefined) {
          if (typeof raw.function.arguments !== 'string') throw upstreamError('流式工具参数必须是字符串');
          tool.arguments += raw.function.arguments;
        }
      }
      return tool;
    });
  }

  checkFinished() {
    if (!this.started || this.finishReason === null) throw new GatewayError('上游流在结束标记前中断', { status: 502, code: 'upstream_stream_incomplete' });
    for (const tool of this.tools.values()) {
      if (!tool.name) throw upstreamError('上游工具调用缺少名称');
      jsonArguments(tool.arguments);
      if (!tool.id) tool.id = id('call');
    }
  }
}

class MessagesStream extends StreamState {
  constructor(model) {
    super(model);
    this.blocks = [];
    this.textBlock = null;
    this.thinkingBlock = null;
    this.refused = false;
  }

  open(kind, block) {
    const state = { index: this.blocks.length, kind };
    this.blocks.push(state);
    return { state, event: { event: 'content_block_start', data: { type: 'content_block_start', index: state.index, content_block: block } } };
  }

  textDelta(text, thinking = false) {
    if (typeof text !== 'string') throw upstreamError('上游文本增量必须是字符串');
    if (!text) return [];
    const events = [];
    const key = thinking ? 'thinkingBlock' : 'textBlock';
    if (!this[key]) {
      const opened = this.open(thinking ? 'thinking' : 'text', thinking ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' });
      this[key] = opened.state;
      events.push(opened.event);
    }
    events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: this[key].index, delta: thinking ? { type: 'thinking_delta', thinking: text } : { type: 'text_delta', text } } });
    return events;
  }

  flushTool(tool, force = false) {
    if (!force && (!tool.id || !tool.name || !tool.arguments)) return [];
    const events = [];
    if (!tool.opened) {
      const opened = this.open('tool_use', { type: 'tool_use', id: tool.id, name: tool.name, input: {} });
      tool.block = opened.state;
      tool.opened = true;
      events.push(opened.event);
    }
    const args = tool.arguments || '{}';
    if (args.length > tool.sentArguments) {
      events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: tool.block.index, delta: { type: 'input_json_delta', partial_json: args.slice(tool.sentArguments) } } });
      tool.sentArguments = args.length;
    }
    return events;
  }

  ingest(chunk) {
    const choices = this.choices(chunk);
    const events = [];
    if (!this.started) {
      this.started = true;
      events.push({ event: 'message_start', data: { type: 'message_start', message: { id: id('msg'), type: 'message', role: 'assistant', model: this.model ?? chunk.model, content: [], stop_reason: null, stop_sequence: null, usage: usageOf(chunk.usage).messages } } });
    }
    for (const { delta } of choices) {
      if (delta.audio || delta.function_call) throw upstreamError('暂不支持转换上游音频或旧版 function_call');
      if (delta.content != null) events.push(...this.textDelta(delta.content));
      const reasoning = reasoningText(delta);
      if (reasoning) events.push(...this.textDelta(reasoning, true));
      if (delta.refusal != null) {
        this.refused = true;
        events.push(...this.textDelta(delta.refusal));
      }
      for (const tool of this.toolDeltas(delta)) events.push(...this.flushTool(tool));
    }
    return events;
  }

  finish() {
    this.checkFinished();
    const events = [];
    for (const tool of this.tools.values()) events.push(...this.flushTool(tool, true));
    for (const block of this.blocks) events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: block.index } });
    events.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: messageStop(this.finishReason, this.refused), stop_sequence: null }, usage: usageOf(this.usage).messages } });
    events.push({ event: 'message_stop', data: { type: 'message_stop' } });
    return events;
  }
}

class ResponsesStream extends StreamState {
  constructor(model, toolNames) {
    super(model);
    this.toolNames = toolNames;
    this.responseId = id('resp');
    this.created = Math.floor(Date.now() / 1000);
    this.output = [];
    this.textItem = null;
    this.reasoningItem = null;
    this.refusalItem = null;
    this.sequence = 0;
  }

  event(type, fields) {
    return { event: type, data: { ...structuredClone(fields), type, sequence_number: this.sequence++ } };
  }

  response(status = 'in_progress') {
    return { id: this.responseId, object: 'response', created_at: this.created, status, model: this.model, output: this.output, error: null, incomplete_details: null, parallel_tool_calls: true, tool_choice: 'auto', tools: [] };
  }

  openItem(item) {
    const index = this.output.length;
    this.output.push(item);
    return { index, event: this.event('response.output_item.added', { output_index: index, item }) };
  }

  textDelta(text, kind = 'text') {
    if (typeof text !== 'string') throw upstreamError('上游文本增量必须是字符串');
    if (!text) return [];
    const key = kind === 'reasoning' ? 'reasoningItem' : kind === 'refusal' ? 'refusalItem' : 'textItem';
    const events = [];
    if (!this[key]) {
      const part = kind === 'reasoning' ? { type: 'summary_text', text: '' } : kind === 'refusal' ? { type: 'refusal', refusal: '' } : { type: 'output_text', text: '', annotations: [] };
      const item = kind === 'reasoning' ? { id: id('rs'), type: 'reasoning', status: 'in_progress', summary: [] } : { id: id('msg'), type: 'message', status: 'in_progress', role: 'assistant', content: [] };
      const opened = this.openItem(item);
      this[key] = { index: opened.index, item, part };
      events.push(opened.event);
      if (kind === 'reasoning') {
        item.summary.push(part);
        events.push(this.event('response.reasoning_summary_part.added', { item_id: item.id, output_index: opened.index, summary_index: 0, part }));
      } else {
        item.content.push(part);
        events.push(this.event('response.content_part.added', { item_id: item.id, output_index: opened.index, content_index: 0, part }));
      }
    }
    const state = this[key];
    if (kind === 'refusal') state.part.refusal += text;
    else state.part.text += text;
    const event = kind === 'reasoning' ? 'response.reasoning_summary_text.delta' : kind === 'refusal' ? 'response.refusal.delta' : 'response.output_text.delta';
    events.push(this.event(event, { item_id: state.item.id, output_index: state.index, ...(kind === 'reasoning' ? { summary_index: 0 } : { content_index: 0 }), delta: text }));
    return events;
  }

  flushTool(tool, force = false) {
    if (!force && (!tool.id || !tool.name || !tool.arguments)) return [];
    const events = [];
    if (!tool.opened) {
      const item = { id: id('fc'), type: 'function_call', call_id: tool.id, ...responseTool(this.toolNames, tool.name), arguments: '', status: 'in_progress' };
      const opened = this.openItem(item);
      tool.outputIndex = opened.index;
      tool.item = item;
      tool.opened = true;
      events.push(opened.event);
    }
    const args = tool.arguments || '{}';
    if (args.length > tool.sentArguments) {
      events.push(this.event('response.function_call_arguments.delta', { item_id: tool.item.id, output_index: tool.outputIndex, delta: args.slice(tool.sentArguments) }));
      tool.sentArguments = args.length;
      tool.item.arguments = args;
    }
    return events;
  }

  ingest(chunk) {
    const choices = this.choices(chunk);
    const events = [];
    if (!this.started) {
      this.started = true;
      this.model ??= chunk.model;
      this.created = chunk.created ?? this.created;
      events.push(this.event('response.created', { response: this.response() }));
      events.push(this.event('response.in_progress', { response: this.response() }));
    }
    for (const { delta } of choices) {
      if (delta.audio || delta.function_call) throw upstreamError('暂不支持转换上游音频或旧版 function_call');
      if (delta.content != null) events.push(...this.textDelta(delta.content));
      const reasoning = reasoningText(delta);
      if (reasoning) events.push(...this.textDelta(reasoning, 'reasoning'));
      if (delta.refusal != null) events.push(...this.textDelta(delta.refusal, 'refusal'));
      for (const tool of this.toolDeltas(delta)) events.push(...this.flushTool(tool));
    }
    return events;
  }

  finish() {
    this.checkFinished();
    const events = [];
    for (const tool of this.tools.values()) events.push(...this.flushTool(tool, true));
    for (const state of [this.textItem, this.refusalItem, this.reasoningItem].filter(Boolean)) {
      const reasoning = state.item.type === 'reasoning';
      const refusal = state.part.type === 'refusal';
      const fields = { item_id: state.item.id, output_index: state.index, ...(reasoning ? { summary_index: 0 } : { content_index: 0 }) };
      const doneType = reasoning ? 'response.reasoning_summary_text.done' : refusal ? 'response.refusal.done' : 'response.output_text.done';
      events.push(this.event(doneType, { ...fields, ...(refusal ? { refusal: state.part.refusal } : { text: state.part.text }) }));
      events.push(this.event(reasoning ? 'response.reasoning_summary_part.done' : 'response.content_part.done', { ...fields, part: state.part }));
      state.item.status = 'completed';
      events.push(this.event('response.output_item.done', { output_index: state.index, item: state.item }));
    }
    for (const tool of this.tools.values()) {
      tool.item.status = 'completed';
      events.push(this.event('response.function_call_arguments.done', { item_id: tool.item.id, output_index: tool.outputIndex, ...responseTool(this.toolNames, tool.name), arguments: tool.arguments || '{}' }));
      events.push(this.event('response.output_item.done', { output_index: tool.outputIndex, item: tool.item }));
    }
    const status = responseStatus(this.finishReason);
    const response = { ...this.response(status.status), ...status, usage: usageOf(this.usage).responses, output_text: this.textItem?.part.text ?? '' };
    events.push(this.event(status.status === 'completed' ? 'response.completed' : 'response.incomplete', { response }));
    return events;
  }
}

export async function* convertStream(protocol, chunks, { model, toolNames } = {}) {
  if (!protocols.has(protocol)) throw invalid('未知入口协议');
  if (protocol === 'chat') {
    const seen = new Set();
    const finished = new Set();
    for await (const chunk of chunks) {
      if (!isObject(chunk) || !Array.isArray(chunk.choices)) throw upstreamError('上游流式事件缺少 choices');
      for (const choice of chunk.choices) {
        const index = choice.index ?? 0;
        seen.add(index);
        if (choice.finish_reason != null) {
          if (!finishReasons.has(choice.finish_reason)) throw upstreamError('上游流返回未知 finish_reason');
          finished.add(index);
        }
      }
      yield { data: { ...chunk, model: model ?? chunk.model } };
    }
    if (!seen.size || [...seen].some((index) => !finished.has(index))) throw new GatewayError('上游流在结束标记前中断', { status: 502, code: 'upstream_stream_incomplete' });
    yield { data: '[DONE]' };
    return;
  }
  const converter = protocol === 'messages' ? new MessagesStream(model) : new ResponsesStream(model, toolNames);
  for await (const chunk of chunks) {
    for (const event of converter.ingest(chunk)) yield event;
  }
  for (const event of converter.finish()) yield event;
}

export function errorEvent(protocol, error) {
  if (!protocols.has(protocol)) throw invalid('未知入口协议');
  const message = error instanceof GatewayError ? error.message : '流式响应中断';
  const code = error instanceof GatewayError ? error.code : 'stream_error';
  if (protocol === 'messages') return { event: 'error', data: { type: 'error', error: { type: code, message } } };
  if (protocol === 'responses') return { event: 'error', data: { type: 'error', code, message, param: null } };
  return { data: { error: { type: code, code, message } } };
}
