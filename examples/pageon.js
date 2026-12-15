// 适用于已部署独立 TF HTTP 网关的 Node.js 后端。每个任务创建独立实例。
// PageOn 在 Next.js 内直接调用 SDK 的入口见 pageon-next.js。
import { randomUUID } from 'node:crypto';

export function createPageOnConversation({ baseURL, apiKey, sessionId = randomUUID() }) {
  const url = new URL(baseURL);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('远程 TF 地址必须使用 HTTPS');
  }
  if (!apiKey?.trim()) throw new Error('需要 TF 产品 Key');
  url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
  const history = [{ role: 'system', content: '你是演示文稿编辑助手。只返回所要求的纯文本，不要返回 HTML。' }];
  let busy = false;

  return async function ask(instruction, { signal } = {}) {
    if (busy) throw new Error('请等待本轮编辑完成');
    if (typeof instruction !== 'string' || !instruction.trim()) throw new Error('请提供编辑要求');
    const prompt = { role: 'user', content: instruction };
    busy = true;
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal,
        headers: {
          Authorization: 'Bearer ' + apiKey,
          'Content-Type': 'application/json',
          'X-TFM-Session-Id': sessionId,
        },
        body: JSON.stringify({ model: 'auto', messages: [...history, prompt] }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`TF 请求失败（HTTP ${response.status}）`);
      }
      const choice = (await response.json()).choices?.[0];
      const content = choice?.message?.content;
      if (choice?.finish_reason !== 'stop' || typeof content !== 'string' || !content.trim()) {
        throw new Error('模型未返回完整内容，保留原稿');
      }
      history.push(prompt, { role: 'assistant', content });
      return content;
    } finally {
      busy = false;
    }
  };
}

// 将模型文本作为文字节点交给 PageOn，避免将回答解释为脚本或可执行 HTML。
// POST 由 PageOn 后端传入，可使用其 /api/open-source/transform 的路由函数。
export async function transformPageOnSlide(POST, { title, content }) {
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html = '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>' + escape(title) +
    '</title></head><body><section class="slide"><h1>' + escape(title) + '</h1><p>' + escape(content) +
    '</p></section></body></html>';
  const form = new FormData();
  form.set('file', new Blob([html], { type: 'text/html' }), 'slide.html');
  form.set('lang', 'zh');
  const response = await POST(new Request('http://localhost/api/open-source/transform', { method: 'POST', body: form }));
  if (!response.ok) throw new Error(`PageOn 转换失败（HTTP ${response.status}）`);
  return response.json();
}
