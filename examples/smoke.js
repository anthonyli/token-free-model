import { createGateway } from '../src/index.js';
import config from './agnes.config.json' with { type: 'json' };
import { loadWorkspace } from '../src/workspace.js';

const { env, config: workspace } = loadWorkspace();
if (!env.AGNES_API_KEY) throw new Error('请先在 TF 配置 Agnes 密钥，此脚本会发送少量真实请求');
const current = workspace.providers.find(p => p.id === 'agnes' && p.kind === 'agnes' && !p.catalogOnly);
if (!current) throw new Error('请先启用 Agnes 国际站');
config.providers[0].freeKeyHash = current.freeKeyHash;
const gateway = await createGateway({ ...config, refreshIntervalMs: 0, requestTimeoutMs: 60_000, attemptTimeoutMs: 15_000, firstTokenTimeoutMs: 15_000 }, {
  env,
  onEvent: (event) => console.log(JSON.stringify(event)),
});
try {
  const prompt = '只输出 <h1>OK</h1>，不要代码围栏或解释。';
  const chat = await gateway.chatCompletions({ model: 'auto', messages: [{ role: 'user', content: prompt }], max_tokens: 128 });
  console.log('Chat:', chat.choices[0].message.content);
  const responses = await gateway.responses({ model: 'auto', input: prompt, max_output_tokens: 128 });
  console.log('Responses:', responses.output.filter((x) => x.type === 'message').flatMap((x) => x.content).map((x) => x.text ?? '').join(''));
  const messages = await gateway.messages({ model: 'auto', messages: [{ role: 'user', content: prompt }], max_tokens: 128 });
  console.log('Messages:', messages.content.map((x) => x.text ?? '').join(''));
  let text = '';
  const stream = await gateway.chatCompletions({ model: 'auto', stream: true, messages: [{ role: 'user', content: prompt }], max_tokens: 128 });
  for await (const chunk of stream) text += chunk.choices?.[0]?.delta?.content ?? '';
  console.log('SSE:', text);
} finally {
  gateway.close();
}
