import test from 'node:test';
import assert from 'node:assert/strict';
import { GatewayError } from '../src/errors.js';
import { normalizeRequest, convertResponse, convertStream, errorEvent } from '../src/protocols.js';

const user = { role: 'user', content: '把标题改成欢迎' };
const fn = { type: 'function', function: { name: 'read_html', description: '读取 HTML', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } };
const call = { id: 'call_1', type: 'function', function: { name: 'read_html', arguments: '{"path":"index.html"}' } };

function reply({ text = '<h1>欢迎</h1>', finish = 'stop', calls, reasoning, refusal } = {}) {
  return {
    id: 'chatcmpl-test', object: 'chat.completion', created: 123, model: 'upstream-model',
    choices: [{ index: 0, message: { role: 'assistant', content: text, ...(calls ? { tool_calls: calls } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}), ...(refusal ? { refusal } : {}) }, finish_reason: finish }],
    usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 3 } },
  };
}

function chunk(delta, finish = null) {
  return { id: 'chatcmpl-stream', object: 'chat.completion.chunk', created: 123, model: 'upstream-model', choices: [{ index: 0, delta, finish_reason: finish }] };
}

async function* stream(...values) {
  yield* values;
}

async function collect(iterator) {
  const out = [];
  for await (const value of iterator) out.push(value);
  return out;
}

function assertUnsupported(callback) {
  assert.throws(callback, (error) => error instanceof GatewayError && error.status === 400 && error.code === 'unsupported_feature');
}

test('Chat 保留原生参数、模型名和工具调用配对', () => {
  const input = {
    model: 'auto', stream: true, messages: [user, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: 'call_1', content: '<h1>旧标题</h1>' }],
    tools: [fn], response_format: { type: 'json_object' }, provider_option: { local: true },
  };
  const actual = normalizeRequest('chat', input);
  assert.equal(actual.model, 'auto');
  assert.equal(actual.stream, true);
  assert.deepEqual(actual.tools, [fn]);
  assert.deepEqual(actual.messages[1].tool_calls, [call]);
  assert.deepEqual(actual.provider_option, { local: true });
  assert.deepEqual(actual.response_format, { type: 'json_object' });
  assert.equal(input.messages[0].content, '把标题改成欢迎');
});

test('Chat 拒绝孤立结果、未完成工具调用和重复调用 ID', () => {
  for (const messages of [
    [{ role: 'tool', tool_call_id: 'missing', content: 'x' }],
    [{ role: 'assistant', content: null, tool_calls: [call] }],
    [{ role: 'assistant', content: null, tool_calls: [call] }, user],
    [{ role: 'assistant', content: null, tool_calls: [call, call] }, { role: 'tool', tool_call_id: call.id, content: 'x' }],
  ]) assert.throws(() => normalizeRequest('chat', { model: 'auto', messages }), { code: 'invalid_request' });
});

test('三协议校验基本结构，不把 stream 字符串当布尔值', () => {
  for (const protocol of ['chat', 'responses', 'messages']) {
    assert.throws(() => normalizeRequest(protocol, null), { code: 'invalid_request' });
    assert.throws(() => normalizeRequest(protocol, { model: 'auto', stream: 'false', messages: [user], input: 'hi' }), { code: 'invalid_request' });
    assert.throws(() => normalizeRequest(protocol, { model: '', messages: [user], input: 'hi' }), { code: 'invalid_request' });
  }
  assert.throws(() => normalizeRequest('unknown', {}), { code: 'invalid_request' });
});

test('Responses 转换 instructions、输入、最大输出和 JSON schema', () => {
  const actual = normalizeRequest('responses', {
    model: 'agnes/code', stream: true, instructions: '只返回 HTML', input: '修改标题', max_output_tokens: 200,
    text: { format: { type: 'json_schema', name: 'page', strict: true, schema: { type: 'object' } } }, reasoning: { effort: 'low' },
    tools: [{ type: 'function', name: 'read_html', parameters: { type: 'object' }, strict: true }], tool_choice: { type: 'function', name: 'read_html' },
  });
  assert.deepEqual(actual.messages, [{ role: 'system', content: '只返回 HTML' }, { role: 'user', content: '修改标题' }]);
  assert.equal(actual.model, 'agnes/code');
  assert.equal(actual.max_tokens, 200);
  assert.equal(actual.reasoning_effort, 'low');
  assert.deepEqual(actual.response_format, { type: 'json_schema', json_schema: { name: 'page', strict: true, schema: { type: 'object' } } });
  assert.equal(actual.tools[0].function.name, 'read_html');
  assert.deepEqual(actual.tool_choice, { type: 'function', function: { name: 'read_html' } });
});

test('Responses 保持函数 call_id 与 output 的配对', () => {
  const actual = normalizeRequest('responses', { model: 'auto', input: [
    { role: 'user', content: [{ type: 'input_text', text: '编辑页面' }] },
    { type: 'function_call', id: 'fc_ignored', call_id: 'same-call', name: 'read_html', arguments: '{"path":"x"}' },
    { type: 'function_call_output', call_id: 'same-call', output: '<html></html>' },
  ] });
  assert.equal(actual.messages[1].tool_calls[0].id, 'same-call');
  assert.equal(actual.messages[2].tool_call_id, 'same-call');
  assert.equal(actual.messages[2].content, '<html></html>');
});

test('Messages 转换 system、工具定义、工具结果及后续用户文字', () => {
  const actual = normalizeRequest('messages', {
    model: 'auto', stream: true, max_tokens: 100, system: [{ type: 'text', text: '保留页面结构', cache_control: { type: 'ephemeral' } }],
    messages: [user, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_html', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'text', text: '同时修改颜色' }, { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '<p>x</p>' }] }] }],
    tools: [{ name: 'read_html', input_schema: { type: 'object' } }], tool_choice: { type: 'tool', name: 'read_html', disable_parallel_tool_use: true },
    stop_sequences: ['END'],
  });
  assert.deepEqual(actual.messages[0], { role: 'system', content: [{ type: 'text', text: '保留页面结构' }] });
  assert.equal(actual.messages[2].tool_calls[0].id, 't1');
  assert.equal(actual.messages[2].tool_calls[0].function.arguments, '{"path":"a"}');
  assert.deepEqual(actual.messages[3], { role: 'tool', tool_call_id: 't1', content: '<p>x</p>' });
  assert.deepEqual(actual.messages[4].content, [{ type: 'text', text: '同时修改颜色' }]);
  assert.equal(actual.max_tokens, 100);
  assert.equal(actual.parallel_tool_calls, false);
  assert.deepEqual(actual.stop, ['END']);
});

test('Messages 工具错误结果不会丢失错误语义', () => {
  const actual = normalizeRequest('messages', { model: 'auto', messages: [
    { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'read_html', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: '没有文件', is_error: true }] },
  ] });
  assert.match(actual.messages[1].content, /工具返回错误.*\n没有文件/);
});

test('三协议接受 HTTP 或 data URL 图片，不执行图片地址', () => {
  const image = 'https://example.com/page.png';
  assert.deepEqual(normalizeRequest('chat', { model: 'auto', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }] }] }).messages[0].content, [{ type: 'image_url', image_url: { url: image } }]);
  assert.equal(normalizeRequest('responses', { model: 'auto', input: [{ role: 'user', content: [{ type: 'input_image', image_url: image, detail: 'low' }] }] }).messages[0].content[0].image_url.detail, 'low');
  assert.equal(normalizeRequest('messages', { model: 'auto', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] }] }).messages[0].content[0].image_url.url, 'data:image/png;base64,YWJj');
  assert.equal(normalizeRequest('messages', { model: 'auto', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: image } }] }] }).messages[0].content[0].image_url.url, image);
  assert.throws(() => normalizeRequest('responses', { model: 'auto', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'file:///etc/passwd' }] }] }), { code: 'invalid_request' });
});

test('不能安全转换的请求功能明确报错，不静默移除', () => {
  for (const extra of [{ previous_response_id: 'resp_old' }, { background: true }, { store: true }, { tools: [{ type: 'web_search' }] }, { tools: [{ type: 'custom', name: 'patch' }] }, { text: { verbosity: 'high' } }]) {
    assertUnsupported(() => normalizeRequest('responses', { model: 'auto', input: 'hi', ...extra }));
  }
  assertUnsupported(() => normalizeRequest('chat', { model: 'auto', messages: [user], tools: [{ type: 'web_search' }] }));
  assertUnsupported(() => normalizeRequest('messages', { model: 'auto', messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '秘密', signature: 'sealed' }] }] }));
  assertUnsupported(() => normalizeRequest('messages', { model: 'auto', messages: [{ role: 'assistant', content: [{ type: 'redacted_thinking', data: 'sealed' }] }] }));
  assertUnsupported(() => normalizeRequest('messages', { model: 'auto', messages: [user], thinking: { type: 'adaptive' } }));
  assertUnsupported(() => normalizeRequest('messages', { model: 'auto', messages: [user], tools: [{ name: 'search', input_schema: { type: 'object' }, defer_loading: true }] }));
  assertUnsupported(() => normalizeRequest('responses', { model: 'auto', input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_1' }] }] }));
});

test('普通回复保持调用方模型别名，三协议分别渲染', () => {
  const source = reply();
  assert.equal(convertResponse('chat', source, { model: 'auto' }).model, 'auto');
  const responses = convertResponse('responses', source, { model: 'auto' });
  assert.equal(responses.model, 'auto');
  assert.equal(responses.output[0].content[0].text, '<h1>欢迎</h1>');
  assert.equal(responses.status, 'completed');
  assert.equal(responses.usage.input_tokens, 20);
  assert.equal(responses.usage.input_tokens_details.cached_tokens, 4);
  const messages = convertResponse('messages', source, { model: 'auto' });
  assert.equal(messages.model, 'auto');
  assert.deepEqual(messages.content, [{ type: 'text', text: '<h1>欢迎</h1>' }]);
  assert.equal(messages.stop_reason, 'end_turn');
  assert.equal(messages.usage.input_tokens, 16);
  assert.equal(messages.usage.cache_read_input_tokens, 4);
  assert.equal(source.model, 'upstream-model');
});

test('工具回复保留调用 ID、名称、参数和终止原因', () => {
  const source = reply({ text: null, calls: [call], finish: 'tool_calls' });
  const responses = convertResponse('responses', source, { model: 'auto' });
  assert.equal(responses.output[0].call_id, 'call_1');
  assert.equal(responses.output[0].arguments, call.function.arguments);
  const messages = convertResponse('messages', source, { model: 'auto' });
  assert.deepEqual(messages.content, [{ type: 'tool_use', id: 'call_1', name: 'read_html', input: { path: 'index.html' } }]);
  assert.equal(messages.stop_reason, 'tool_use');
});

test('截断与过滤不会被伪装成完整回复', () => {
  assert.deepEqual(convertResponse('responses', reply({ finish: 'length' })).incomplete_details, { reason: 'max_output_tokens' });
  assert.equal(convertResponse('responses', reply({ finish: 'length' })).status, 'incomplete');
  assert.equal(convertResponse('messages', reply({ finish: 'length' })).stop_reason, 'max_tokens');
  assert.equal(convertResponse('messages', reply({ finish: 'content_filter' })).stop_reason, 'refusal');
  assert.equal(convertResponse('responses', reply({ finish: 'content_filter' })).incomplete_details.reason, 'content_filter');
});

test('上游工具 JSON 无效时返回明确 502', () => {
  for (const protocol of ['responses', 'messages']) {
    assert.throws(() => convertResponse(protocol, reply({ calls: [{ ...call, function: { ...call.function, arguments: '{' } }], finish: 'tool_calls' })), { status: 502 });
  }
});

test('Chat 流保留 chunk 与 usage，在结束后写 DONE', async () => {
  const events = await collect(convertStream('chat', stream(chunk({ role: 'assistant' }), chunk({ content: '你好' }), chunk({}, 'stop'), { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1 } }), { model: 'auto' }));
  assert.equal(events[1].data.model, 'auto');
  assert.equal(events[1].data.choices[0].delta.content, '你好');
  assert.equal(events.at(-2).data.usage.prompt_tokens, 2);
  assert.equal(events.at(-1).data, '[DONE]');
});

test('Messages 流包含开始、文本块、用量与结束事件', async () => {
  const events = await collect(convertStream('messages', stream(chunk({ role: 'assistant' }), chunk({ content: '你' }), chunk({ content: '好' }), chunk({}, 'stop'), { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { model: 'auto' }));
  assert.equal(events[0].event, 'message_start');
  assert.equal(events[0].data.message.model, 'auto');
  assert.deepEqual(events.filter((event) => event.data.delta?.type === 'text_delta').map((event) => event.data.delta.text), ['你', '好']);
  assert.equal(events.at(-2).data.delta.stop_reason, 'end_turn');
  assert.equal(events.at(-2).data.usage.output_tokens, 2);
  assert.equal(events.at(-1).event, 'message_stop');
  assert.equal(events.filter((event) => event.event === 'content_block_stop').length, 1);
});

test('Responses 流的快照、事件序号和最终 output 完整', async () => {
  const events = await collect(convertStream('responses', stream(chunk({ role: 'assistant' }), chunk({ content: '你' }), chunk({ content: '好' }), chunk({}, 'stop')), { model: 'auto' }));
  assert.equal(events[0].event, 'response.created');
  assert.deepEqual(events[0].data.response.output, []);
  assert.deepEqual(events.map((event) => event.data.sequence_number), events.map((_, index) => index));
  assert.deepEqual(events.filter((event) => event.event === 'response.output_text.delta').map((event) => event.data.delta), ['你', '好']);
  const completed = events.at(-1);
  assert.equal(completed.event, 'response.completed');
  assert.equal(completed.data.response.model, 'auto');
  assert.equal(completed.data.response.output[0].content[0].text, '你好');
  assert.equal(completed.data.response.output[0].status, 'completed');
  assert.equal(events.find((event) => event.event === 'response.output_item.added').data.item.status, 'in_progress');
});

function toolStream() {
  return stream(
    chunk({ role: 'assistant' }),
    chunk({ tool_calls: [{ index: 0, id: 'call-first', type: 'function', function: { name: 'read_' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { name: 'html', arguments: '{"path":' } }, { index: 1, id: 'call-second', type: 'function', function: { name: 'save_html', arguments: '{"html":' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '"<p>x</p>"}' } }, { index: 0, function: { arguments: '"a.html"}' } }] }),
    chunk({}, 'tool_calls'),
  );
}

test('Messages 流正确聚合并行工具参数和稳定 ID', async () => {
  const events = await collect(convertStream('messages', toolStream(), { model: 'auto' }));
  const starts = events.filter((event) => event.event === 'content_block_start');
  assert.deepEqual(starts.map((event) => event.data.content_block.id), ['call-first', 'call-second']);
  assert.deepEqual(starts.map((event) => event.data.content_block.name), ['read_html', 'save_html']);
  for (const start of starts) {
    const args = events.filter((event) => event.event === 'content_block_delta' && event.data.index === start.data.index).map((event) => event.data.delta.partial_json).join('');
    assert.deepEqual(JSON.parse(args), start.data.content_block.id === 'call-first' ? { path: 'a.html' } : { html: '<p>x</p>' });
  }
  assert.equal(events.at(-2).data.delta.stop_reason, 'tool_use');
});

test('Responses 流正确聚合并行工具及 output item', async () => {
  const events = await collect(convertStream('responses', toolStream(), { model: 'auto' }));
  const final = events.at(-1).data.response;
  assert.equal(final.output.length, 2);
  assert.deepEqual(final.output.map((item) => item.call_id), ['call-first', 'call-second']);
  assert.deepEqual(JSON.parse(final.output[0].arguments), { path: 'a.html' });
  assert.deepEqual(JSON.parse(final.output[1].arguments), { html: '<p>x</p>' });
  for (const item of final.output) {
    const deltas = events.filter((event) => event.event === 'response.function_call_arguments.delta' && event.data.item_id === item.id);
    assert.equal(deltas.map((event) => event.data.delta).join(''), item.arguments);
  }
});

test('无参数工具生成空对象，但不改变上游提供的调用 ID', async () => {
  for (const protocol of ['messages', 'responses']) {
    const events = await collect(convertStream(protocol, stream(chunk({ tool_calls: [{ index: 0, id: 'empty-id', type: 'function', function: { name: 'list_files' } }] }), chunk({}, 'tool_calls')), { model: 'auto' }));
    if (protocol === 'messages') {
      const start = events.find((event) => event.event === 'content_block_start');
      assert.equal(start.data.content_block.id, 'empty-id');
      assert.equal(events.find((event) => event.event === 'content_block_delta').data.delta.partial_json, '{}');
    } else {
      assert.equal(events.at(-1).data.response.output[0].call_id, 'empty-id');
      assert.equal(events.at(-1).data.response.output[0].arguments, '{}');
    }
  }
});

test('流式长度截断返回 incomplete 或 max_tokens', async () => {
  const responses = await collect(convertStream('responses', stream(chunk({ content: '<p' }), chunk({}, 'length')), { model: 'auto' }));
  assert.equal(responses.at(-1).event, 'response.incomplete');
  assert.equal(responses.at(-1).data.response.incomplete_details.reason, 'max_output_tokens');
  const messages = await collect(convertStream('messages', stream(chunk({ content: '<p' }), chunk({}, 'length')), { model: 'auto' }));
  assert.equal(messages.at(-2).data.delta.stop_reason, 'max_tokens');
});

test('推理文本不伪造签名，签名历史不跨协议转发', async () => {
  const messages = convertResponse('messages', reply({ reasoning: '先保留原结构' }), { model: 'auto' });
  assert.deepEqual(messages.content[0], { type: 'thinking', thinking: '先保留原结构', signature: '' });
  const events = await collect(convertStream('responses', stream(chunk({ reasoning_content: '分析' }), chunk({ content: '答案' }), chunk({}, 'stop')), { model: 'auto' }));
  assert.equal(events.at(-1).data.response.output[0].type, 'reasoning');
  assert.equal(events.at(-1).data.response.output[0].summary[0].text, '分析');
  assert.ok(!('encrypted_content' in events.at(-1).data.response.output[0]));
});

test('源流抛错后不生成任何协议的假完成事件', async () => {
  for (const protocol of ['chat', 'messages', 'responses']) {
    async function* broken() {
      yield chunk({ content: '半个回答' });
      throw new Error('socket closed');
    }
    const events = [];
    await assert.rejects(async () => { for await (const event of convertStream(protocol, broken(), { model: 'auto' })) events.push(event); }, /socket closed/);
    assert.ok(!events.some((event) => ['message_stop', 'response.completed', 'response.incomplete'].includes(event.event) || event.data === '[DONE]'));
  }
});

test('正常 EOF 但无 finish_reason 也不能伪装完成', async () => {
  for (const protocol of ['chat', 'messages', 'responses']) {
    const events = [];
    await assert.rejects(async () => { for await (const event of convertStream(protocol, stream(chunk({ content: '中断' })), { model: 'auto' })) events.push(event); }, { code: 'upstream_stream_incomplete' });
    assert.ok(!events.some((event) => event.event === 'message_stop' || event.event === 'response.completed' || event.data === '[DONE]'));
  }
});

test('流式工具 JSON 残缺时不会发出 completed', async () => {
  const events = [];
  await assert.rejects(async () => {
    for await (const event of convertStream('responses', stream(chunk({ tool_calls: [{ index: 0, id: 'bad', function: { name: 'read_html', arguments: '{' } }] }), chunk({}, 'tool_calls')), { model: 'auto' })) events.push(event);
  }, { status: 502 });
  assert.ok(!events.some((event) => event.event === 'response.completed'));
});

test('跨协议入口显式拒绝多候选请求和响应，不截取第一项', async () => {
  for (const protocol of ['messages', 'responses']) {
    assertUnsupported(() => normalizeRequest(protocol, { model: 'auto', messages: [user], input: 'hi', n: 2 }));
    const response = reply();
    response.choices.push({ ...response.choices[0], index: 1 });
    assert.throws(() => convertResponse(protocol, response, { model: 'auto' }), { status: 502 });
    const multiple = chunk({ content: '第一项' });
    multiple.choices.push({ index: 1, delta: { content: '第二项' }, finish_reason: null });
    await assert.rejects(() => collect(convertStream(protocol, stream(multiple, chunk({}, 'stop')), { model: 'auto' })), { status: 502 });
  }
  const native = normalizeRequest('chat', { model: 'auto', messages: [user], n: 2 });
  assert.equal(native.n, 2);
});

test('跨协议转换拒绝 opaque reasoning 和工具签名，Chat 原样保留', async () => {
  const opaque = [{ reasoning_details: [{ type: 'reasoning.encrypted', data: 'sealed' }] }, { reasoning_content: { encrypted_content: 'sealed' } }, { encrypted_content: 'sealed' }];
  for (const protocol of ['messages', 'responses']) {
    for (const fields of opaque) {
      const source = reply();
      Object.assign(source.choices[0].message, fields);
      assert.throws(() => convertResponse(protocol, source, { model: 'auto' }), { status: 502 });
      const events = [];
      await assert.rejects(async () => {
        for await (const event of convertStream(protocol, stream(chunk(fields), chunk({}, 'stop')), { model: 'auto' })) events.push(event);
      }, { status: 502 });
      assert.ok(!events.some((event) => event.event === 'message_stop' || event.event === 'response.completed'));
    }
    assert.throws(() => convertResponse(protocol, reply({ calls: [{ ...call, extra_content: { google: { thought_signature: 'sealed' } } }] }), { model: 'auto' }), { status: 502 });
    await assert.rejects(() => collect(convertStream(protocol, stream(chunk({ tool_calls: [{ index: 0, id: 'signed', type: 'function', function: { name: 'read_html', arguments: '{}' }, extra_content: { google: { thought_signature: 'sealed' } } }] }), chunk({}, 'tool_calls')), { model: 'auto' })), { status: 502 });
  }
  const source = reply();
  source.choices[0].message.reasoning_details = [{ type: 'reasoning.encrypted', data: 'sealed' }];
  assert.deepEqual(convertResponse('chat', source, { model: 'auto' }).choices[0].message.reasoning_details, source.choices[0].message.reasoning_details);
  assertUnsupported(() => normalizeRequest('responses', { model: 'auto', input: [{ type: 'function_call', call_id: 'c', name: 'read_html', arguments: '{}', encrypted_content: 'sealed' }] }));
});

test('错误事件不泄露普通异常细节，也不假装完成', () => {
  for (const protocol of ['chat', 'messages', 'responses']) {
    assert.ok(!JSON.stringify(errorEvent(protocol, new Error('secret-token'))).includes('secret-token'));
    assert.ok(!JSON.stringify(errorEvent(protocol, new GatewayError('上游已中断', { code: 'upstream_stream_incomplete' }))).includes('completed'));
  }
});
