import test from 'node:test';
import assert from 'node:assert/strict';
import { startGatewayServer } from '../src/server.js';
import { bodyOf, event, provider, reply, upstream } from './helpers.js';

const alias = 'tf-ccswitch-opencode';
const direct = 'router/probe:free';
const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }];
const user = { role: 'user', content: '你好，你是谁' };
function shell(i, command = 'echo "hello"', output = 'hello\n', workdir) {
  const id = 'call-' + i;
  const args = { command, workdir, description: '说明 ' + i };
  return [
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'bash', arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: id, content: output },
  ];
}

async function fixture(t) {
  const sent = [];
  const baseURL = await upstream(t, async (req, res) => {
    if (req.method === 'GET') {
      res.end(JSON.stringify({ data: [{ id: 'probe:free', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] }] }));
      return;
    }
    const body = await bodyOf(req);
    sent.push(body);
    if (!body.stream) return reply(res);
    res.setHeader('Content-Type', 'text/event-stream');
    const [assistant] = shell(sent.length);
    event(res, { role: 'assistant', tool_calls: [{ index: 0, ...assistant.tool_calls[0] }] });
    event(res, {}, 'tool_calls');
    res.end('data: [DONE]\n\n');
  });
  const server = await startGatewayServer({ providers: [
    { id: 'router', kind: 'openrouter', baseURL, free: true },
    provider('other', baseURL),
  ] }, { desktop: true, env: { PORT: '0' } });
  t.after(server.shutdown);
  server.gateway.ccSwitchRoutes = { opencode: direct, pi: direct };
  const post = (messages, options = {}, agent = 'test', marker = true) => fetch(server.baseURL + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': agent, ...(marker && { Authorization: 'Bearer tf-cc' }) },
    body: JSON.stringify({ model: alias, messages, tools, ...options }),
  });
  return { post, sent };
}

test('OpenCode 经 CC Switch 连续执行相同 Shell 并收到相同结果，下一轮在转发前停止', async t => {
  const { post, sent } = await fixture(t);
  const messages = [user];
  for (let i = 1; i <= 3; i++) {
    const res = await post(messages, { stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"finish_reason":"tool_calls"/);
    assert.match(text, /\[DONE\]/);
    assert.deepEqual(sent.at(-1).messages, messages);
    assert.equal(sent.at(-1).model, 'probe:free');
    messages.push(...shell(i));
  }
  for (const [model, agent] of [[alias, 'test'], [direct, 'opencode/1.18.11 ai-sdk/6']]) {
    const res = await post(messages, { model, stream: model === alias }, agent);
    assert.equal(res.status, 400);
    assert.equal(res.headers.has('retry-after'), false);
    const { error } = await res.json();
    assert.equal(error.code, 'repeated_shell_call');
    assert.doesNotMatch(error.message, /echo|hello/);
  }
  assert.equal(sent.length, 3);
  assert.equal((await post([...messages, user])).status, 200);
});

test('OpenCode 循环保护保留正常多步任务，不影响其他应用、渠道或无工具请求', async t => {
  const { post } = await fixture(t);
  const prefix = [user, ...shell(1), ...shell(2)];
  const repeated = [...prefix, ...shell(3)];
  for (const tail of [shell(3, 'pwd'), shell(3, undefined, 'new'), shell(3, undefined, undefined, '/tmp'), [user, ...shell(3)]]) {
    assert.equal((await post([...prefix, ...tail])).status, 200);
  }
  for (const options of [{ model: 'tf-ccswitch-pi' }, { model: direct }, { tools: [] }, { tool_choice: 'none' }]) {
    assert.equal((await post(repeated, options)).status, 200);
  }
  assert.equal((await post(repeated, { model: direct }, 'opencode/1.18.11', false)).status, 200);
  assert.equal((await post(repeated, { model: 'other/m' }, 'opencode/1.18.11')).status, 200);
});
