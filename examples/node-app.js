import { createGateway } from 'token-free-model';
import config from './agnes.config.json' with { type: 'json' };

// free 是对账号免费权益的显式声明，不是对供应商扣费的保证。
export function createEditorLLM() {
  return createGateway(config);
}

export async function rewriteHTML(gateway, { html, instruction, model = 'auto', signal }) {
  if (typeof html !== 'string' || typeof instruction !== 'string') throw new TypeError('html 和 instruction 必须是字符串');
  const result = await gateway.chatCompletions({
    model,
    messages: [
      { role: 'system', content: '你是 HTML 编辑助手。按要求修改文档，保留未要求变动的内容。只返回完整 HTML，不要代码围栏或解释。' },
      { role: 'user', content: JSON.stringify({ instruction, html }) },
    ],
  }, { signal });
  if (result.choices[0].finish_reason !== 'stop' || typeof result.choices[0].message.content !== 'string' || !result.choices[0].message.content.trim()) {
    throw new Error('模型未返回完整 HTML，请检查输出预算或重试，不应覆盖现有文档');
  }
  // 生成内容交给宿主校验、隔离预览并提供撤销，不在服务端执行。
  return result.choices[0].message.content;
}
