import assert from 'node:assert/strict';
import test from 'node:test';
import { convertResponse, convertStream, normalizeRequest } from '../src/protocols.js';

const model = 'group/reasoning-copy';
const options = () => ({ ccSwitch: true, toolNames: new Map() });
const fn = name => ({ type: 'function', name, strict: false, parameters: { type: 'object', properties: {} } });
const namespace = (name, ...tools) => ({ type: 'namespace', name, description: 'Agent actions', tools });

test('Claude Code 的文本 system 保持在原位置，客户端标识不交给上游', () => {
  const request = {
    model, system: 'initial', metadata: { user_id: 'local' }, output_config: { effort: 'high' },
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'system', content: [{ type: 'text', text: 'reminder', cache_control: { type: 'ephemeral' } }] },
    ],
  };
  assert.throws(() => normalizeRequest('messages', request), { status: 400 });
  const out = normalizeRequest('messages', request, options());
  assert.deepEqual(out.messages, [
    { role: 'system', content: 'initial' }, request.messages[0],
    { role: 'system', content: [{ type: 'text', text: 'reminder' }] },
  ]);
  assert.equal(out.metadata, undefined);
  assert.equal(out.reasoning_effort, 'high');
  for (const part of [
    { type: 'image', source: { type: 'url', url: 'https://example.invalid/a' } },
    { type: 'text', text: 'hi', signature: 'signed' },
    { type: 'tool_use', name: 'Read', input: {} },
  ]) {
    const messages = [{ role: 'system', content: [part] }];
    assert.throws(() => normalizeRequest('messages', { model, messages }, options()), { code: 'unsupported_feature' });
  }
});

test('Codex 的选填提示只在 CC Switch 入口本地处理，真实加密历史仍拒绝', () => {
  const request = {
    model, input: 'hello', stream: true, store: false, include: ['reasoning.encrypted_content'],
    reasoning: { effort: 'low', summary: 'auto' }, prompt_cache_key: 'local',
    client_metadata: { session_id: 'local' }, metadata: { user_id: 'local' },
  };
  const original = structuredClone(request);
  assert.throws(() => normalizeRequest('responses', request), { code: 'unsupported_feature' });
  assert.deepEqual(normalizeRequest('responses', request, options()), {
    model, stream: true, messages: [{ role: 'user', content: 'hello' }], reasoning_effort: 'low',
  });
  assert.deepEqual(request, original);
  for (const extra of [
    { include: ['reasoning.encrypted_content', 'other'] }, { reasoning: { summary: 'detailed' } },
    { input: [{ type: 'function_call', name: 'run', namespace: 'agent', encrypted_content: 'sealed' }] },
    { input: [{ type: 'reasoning', encrypted_content: 'sealed' }] }, { store: true },
    { tools: [{ type: 'web_search' }] }, { tools: [namespace('agent', { type: 'custom', name: 'run' })] },
  ]) {
    assert.throws(() => normalizeRequest('responses', { ...request, ...extra }, options()), { code: 'unsupported_feature' });
  }
});

test('命名空间、普通同名工具、历史与 tool_choice 使用一致且不冲突的名称', () => {
  const ctx = options();
  const request = {
    model, tools: [namespace('agent', fn('run')), namespace('other', fn('run')), fn('agent__run'), fn('run')],
    tool_choice: { type: 'function', namespace: 'agent', name: 'run' },
    input: [
      { type: 'function_call', namespace: 'agent', name: 'run', call_id: 'c1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'done' },
    ],
  };
  assert.throws(() => normalizeRequest('responses', request), { code: 'unsupported_feature' });
  const out = normalizeRequest('responses', request, ctx);
  const names = out.tools.map(tool => tool.function.name);
  assert.equal(new Set(names).size, 4);
  assert.deepEqual(names.slice(2), ['agent__run', 'run']);
  assert.equal(out.tool_choice.function.name, names[0]);
  assert.equal(out.messages[0].tool_calls[0].function.name, names[0]);
  assert.equal(out.messages[1].tool_call_id, 'c1');
  assert.deepEqual(ctx.toolNames.get(names[0]), { namespace: 'agent', name: 'run' });
  const duplicate = { ...request, tools: [namespace('agent', fn('run'), fn('run'))] };
  assert.throws(() => normalizeRequest('responses', duplicate, options()), { code: 'invalid_request' });
});

test('Codex 普通回复与分段流式工具调用恢复命名空间和原始调用 ID', async () => {
  const ctx = options();
  const ns = 'multi_agent_v1';
  const request = { model, input: 'go', tools: [namespace(ns, fn('spawn_agent'))] };
  const name = normalizeRequest('responses', request, ctx).tools[0].function.name;
  const call = { type: 'function', id: 'c1', function: { name, arguments: '{}' } };
  const reply = { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call], content: null } }] };
  const result = convertResponse('responses', reply, ctx);
  const chunk = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] });
  const events = await Array.fromAsync(convertStream('responses', [
    chunk({ tool_calls: [{ ...call, index: 0, function: { name: name.slice(0, 4) } }] }),
    chunk({ tool_calls: [{ index: 0, function: { name: name.slice(4), arguments: '{}' } }] }),
    chunk({}, 'tool_calls'),
  ], ctx));
  const event = type => events.find(e => e.event === 'response.' + type).data;
  for (const item of [
    result.output[0], event('output_item.added').item, event('output_item.done').item, event('completed').response.output[0],
  ]) {
    assert.equal(item.call_id, 'c1');
    assert.equal(item.name, 'spawn_agent');
    assert.equal(item.namespace, ns);
  }
  assert.equal(event('function_call_arguments.done').name, 'spawn_agent');
  assert.equal(event('function_call_arguments.done').namespace, ns);
  assert.equal(convertResponse('responses', reply).output[0].name, name);
});
