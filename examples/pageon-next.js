// Next.js App Router 中使用 export const runtime = 'nodejs'。
// 在服务端模块顶层创建一次 editor。每次调用由宿主验证用户和文档权限，
// 从已验证的身份和任务得到 clientId、sessionId，并传入该任务自己的历史。
import { createGateway } from 'token-free-model';

export { transformPageOnSlide } from './pageon.js';

export function createPageOnEditor(config, { sharedBudget, fetch } = {}) {
  if (!config?.server?.products?.PAGEON) throw new Error('需要配置 server.products.PAGEON');
  if (process.env.VERCEL === '1' && !sharedBudget) throw new Error('Vercel 部署需要共享预算适配器 sharedBudget');
  let instance;
  let closed = false;

  async function ask({ clientId, sessionId, history = [], instruction, signal }) {
    if (closed) throw new Error('编辑服务已关闭');
    if (![clientId, sessionId, instruction].every(value => typeof value === 'string' && value.trim())) {
      throw new Error('需要用户标识、任务标识和编辑要求');
    }
    if (!Array.isArray(history) || history.length % 2) throw new Error('请传入完整的问答历史');
    const messages = [{ role: 'system', content: '你是演示文稿编辑助手。只返回所要求的纯文本，不要返回 HTML。' }];
    for (const [index, turn] of history.entries()) {
      const role = index % 2 ? 'assistant' : 'user';
      if (turn?.role !== role || typeof turn.content !== 'string' || !turn.content.trim()) {
        throw new Error('历史只接受成对的用户和助手文本');
      }
      messages.push({ role, content: turn.content });
    }
    messages.push({ role: 'user', content: instruction });

    // 只复用当前进程的网关。不同调用的对话正文不保存在模块变量中。
    instance ??= createGateway(config, { sharedBudget, fetch }).catch(error => {
      instance = undefined;
      throw error;
    });
    const gateway = await instance;
    const result = await gateway.chatCompletions({ model: 'auto', messages }, {
      productId: 'PAGEON', clientId, sessionId, signal,
    });
    const choice = result.choices?.[0];
    const text = choice?.message?.content;
    if (choice?.finish_reason !== 'stop' || typeof text !== 'string' || !text.trim()) {
      throw new Error('模型未返回完整内容，保留原稿');
    }
    return text;
  }

  // 仅在宿主退出或测试清理时关闭，不能在每次请求结束时关闭。
  return { ask, async close() { closed = true; (await instance)?.close(); } };
}
