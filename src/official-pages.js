import { googleModels } from './channel-presets.js';
import { channelConfig } from './channel-config.js';

const { channels, conflicts, planConflicts, exhaustedCodes } = channelConfig('official-pages.json');
export const pageSources = channels;
export const planExhaustedCodes = exhaustedCodes;

function blocked(reason) {
  return { ids: [], reason };
}

// Retain visible text only. In particular, a stale hydration script or a deleted
// paragraph must not resurrect a previous offer after a pricing page changes.
function visibleContent(body) {
  return body.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|noscript|template|del|s|strike)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
}

function pageText(body, format) {
  let text = visibleContent(body);
  if (format === 'html') text = text.replace(/<[^>]*>/g, ' ');
  else text = text.replace(/~~[^~]*~~/g, ' ');
  return text.replace(/&nbsp;|&#160;|&#xA0;/gi, ' ').replace(/\s+/g, ' ').trim();
}

// Follow a single module entry and a single literal import inside that directory.
// Read both as plain text. Never evaluate a downloaded script or follow arbitrary links.
async function documentationBundle(source, html, getText) {
  const { dir, entry, module } = source.assets;
  if (!/^\/(?:[a-z0-9_-]+\/)+$/i.test(dir)) return;
  const root = new URL(dir, source.url);
  const scripts = [...html.matchAll(/<script\b[^>]*\ssrc=["']([^"']+)["'][^>]*>/gi)]
    .map(match => match[1]).filter(path => path.startsWith(dir + entry));
  if (scripts.length !== 1) return;
  const filename = scripts[0].slice(dir.length);
  if (!/^[\w-]{1,120}\.js$/.test(filename)) return;
  const index = await getText(new URL(filename, root).href);
  const chunks = [...index.matchAll(/\bimport\(\s*["']\.\/([\w-]{1,120}\.js)["']\s*\)/g)]
    .map(match => match[1]).filter(name => name.startsWith(module));
  if (chunks.length !== 1) return;
  const body = await getText(new URL(chunks[0], root).href);
  if (body?.trim()) return { body, shell: html + '\n' + index };
}

// Google publishes several model sections and multiple price tables per model.
// Never match a free cell from a different tier, operation or model.
function googleFreeTable(source, sections, model) {
  const { title, id } = model;
  const gemma = title === 'Gemma 4';
  const heading = gemma ? '## [Gemma 4](https://gemma.ai/models/gemma-4/model-card/) {#gemma-4}' :
    '## ' + title + ' {#' + id + '}';
  const matches = sections.filter(s => s.startsWith(heading + '\n'));
  if (matches.length !== 1) return false;
  const [intro, table] = matches[0].split('<table>');
  if (!gemma && (!intro.includes('[`' + id + '`](/docs/models/' + id + ')') || !/\nStandard\s*$/.test(intro))) return false;
  if (gemma && /\n(Batch|Flex|Priority)\s*$/.test(intro)) return false;
  if (!table?.includes('</table>') || /not available on the free tier|paid tier only/i.test(intro)) return false;
  const text = table.split('</table>')[0];
  const rows = [...text.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(match =>
    [...match[1].matchAll(/<t([dh])>([\s\S]*?)<\/t\1>/g)].map(cell => cell[2].trim()));
  const [tier, input, freeInput, output, freeOutput] = source.proof;
  if (rows[0]?.length !== 3 || rows[0][0] !== 'Feature' || rows[0][1] !== tier ||
      !rows[0][2].startsWith('Paid Tier,')) return false;
  for (const [label, free] of [[input, freeInput], [output, freeOutput]]) {
    const prices = rows.filter(row => row[0]?.startsWith(label));
    const suffix = label === output ? (gemma ? '' : ' (including thinking tokens)') :
      (id === 'gemini-2.5-flash-lite' ? ' (text, image, video)' : '');
    if (prices.length !== 1 || prices[0].length !== 3 || prices[0][0] !== label + suffix || prices[0][1] !== free) return false;
  }
  const terms = pageText(matches[0], 'html').toLowerCase();
  return !planConflicts.some(marker => terms.includes(marker));
}

function geminiPage(source, body, models) {
  if (!models?.length) return blocked(source.reason);
  const sections = visibleContent(body).split(/(?=^## )/m);
  const ids = models.filter(({ id }) => googleModels.has(id) &&
    googleFreeTable(source, sections, googleModels.get(id))).map(m => m.id);
  return { ids, reason: 'Google 官网未确认该型号在免费层级的输入和输出均免费。' };
}

function planPage(source, text, models) {
  const normalized = text.toLowerCase().replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
  if (planConflicts.some(marker => normalized.includes(marker))) return blocked('官网出现免费套餐变更信息，已停用。');
  if (!models?.length) return blocked(source.reason);
  const disabled = {};
  if (source.paidList) {
    const [from, to] = source.paidList;
    const start = text.indexOf(from), end = text.indexOf(to, start);
    if (start < 0 || end < start || text.lastIndexOf(from) !== start) return blocked('无法核对官网付费专属名单。');
    const paid = new Set(text.slice(start, end).match(/@cf\/[\w.-]+\/[\w.-]+/g));
    if (!paid.size) return blocked('未能识别官网付费专属型号。');
    for (const { id } of models) {
      if (paid.has(id)) disabled[id] = '官网要求开通付费或使用预付积分。';
      else if (!text.slice(end).includes('| ' + id + ' |')) disabled[id] = '官网价格表未列出此型号。';
    }
  }
  return { ids: models.map(m => m.id).filter(id => !disabled[id]), disabled, reason: '' };
}

export async function readOfficialPage(id, source, getText, confirmedModels) {
  if (!Object.hasOwn(pageSources, id) || source !== pageSources[id] ||
      !['bundle', 'html', 'markdown'].includes(source.format) ||
      !Array.isArray(source.proof) || !source.proof.length ||
      source.proof.some(s => typeof s !== 'string' || !s.trim())) {
    return blocked('缺少有效的官网核价规则。');
  }
  let text, shell = '';
  try {
    const body = await getText(source.url);
    if (!body?.trim()) return blocked('官网价格页未返回内容，无法核实免费。');
    if (id === 'gemini') return geminiPage(source, body.replaceAll('\r\n', '\n'), confirmedModels);
    if (source.format === 'bundle') {
      const docs = await documentationBundle(source, body, getText);
      if (!docs) return blocked('官网动态文档结构已变化，无法读取当前价格说明。');
      text = docs.body;
      shell = docs.shell;
    } else {
      text = pageText(body, source.format);
    }
  } catch {
    return blocked('官网价格页或相关文档下载失败，无法核实免费。');
  }

  // Require every piece of evidence, in order. A Free plan alone cannot prove
  // the user's tier, remaining balance or the absence of paid overage.
  let start = 0, rest = '';
  for (const phrase of source.proof) {
    const index = text.indexOf(phrase, start);
    if (index < 0) return blocked('官网未找到完整的免费依据，价格、活动条款或页面结构可能已变更。');
    rest += text.slice(start, index) + ' ';
    start = index + phrase.length;
  }
  if (source.plan) return planPage(source, text, confirmedModels);
  if (source.reason) return blocked(source.reason);
  if (!source.model || !source.proof.some(s => s.includes(source.model))) {
    return blocked('官网规则未明确指定免费型号。');
  }
  // Check for conflicting announcements outside the exact free-price language.
  rest += text.slice(start);
  const content = (rest + '\n' + shell).toLowerCase().replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '');
  if (conflicts.some(marker => content.includes(marker)) || /[¥￥$]\s*\d|\d\s*元/.test(rest)) {
    return blocked('官网出现与免费说明冲突的收费或活动变更信息，已停用。');
  }
  return { ids: [source.model], reason: '' };
}
