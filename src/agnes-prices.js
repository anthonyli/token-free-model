import { channelConfig } from './channel-config.js';

export const agnesSources = channelConfig('agnes-prices.json');
const { models } = channelConfig('providers.json').agnes;

// The public Markdown embeds HTML tables. Accept only the known four-column
// layout so a zero list price or an adjacent model cannot stand in for a trial.
function priceRows(section, columns) {
  const parts = section.replace(/>\s+</g, '><').split('<table>');
  if (parts.length !== 2) return;
  const header = '<thead><tr>' + columns.map(c => `<th>${c}</th>`).join('') + '</tr></thead><tbody>';
  const [table, end] = parts[1].split('</tbody></table>');
  if (end === undefined || !table.startsWith(header)) return;
  const groups = new Map();
  let group;
  const rows = table.slice(header.length).split('</tr>');
  if (rows.pop() !== '') return;
  for (const row of rows) {
    if (!row.startsWith('<tr>') || !row.endsWith('</td>')) return;
    const cells = row.slice(4, -5).split('</td>');
    if (cells.length === 4) {
      const model = /^<td(?: rowspan="([1-9]\d?)")?>`([\w.-]+)`$/i.exec(cells.shift());
      if (!model) return;
      group = { count: Number(model[1] || 1), items: new Map(), duplicate: groups.has(model[2]) };
      groups.set(model[2], group);
    }
    if (cells.length !== 3 || !group || !cells.every(c => /^<td>[^<>]+$/.test(c))) return;
    const name = cells[0].slice(4);
    if (group.items.has(name)) group.duplicate = true;
    const trial = /^<td>(?:\*\*`([^`]+)`\*\*|`([^`]+)`)$/.exec(cells[2]);
    group.items.set(name, trial?.[1] ?? trial?.[2]);
  }
  return groups;
}

function checkTrial(model, section, rule, groups) {
  const group = groups?.get(model);
  if (!group) return '官网体验价表缺失、格式改变或未列出该型号。';
  const expected = Object.entries(rule.items);
  if (group.duplicate || group.count !== expected.length || group.items.size !== expected.length ||
      expected.some(([item]) => !group.items.has(item))) {
    return '官网计费项目不完整、重复或已变更，无法确认全部免费。';
  }
  for (const [item, zero] of expected) {
    if (!/^\p{Sc}0(?: \/ \p{L}+)?$/u.test(zero) || group.items.get(item) !== zero) {
      return `官网「${item}」体验价非零或未明确为零。`;
    }
  }
  const offer = section.split('\n').some(line => line.includes('`' + model + '`') && line.includes(rule.offer));
  if (!offer) return '官网未确认该型号的所有计费项仍在限免。';
}

function reject(reason) {
  return { ids: [], reason, disabled: Object.fromEntries(models.map(({ id }) => [id, reason])) };
}

export async function readAgnesPage(id, source, getText) {
  if (!Object.hasOwn(agnesSources, id) || source?.url !== agnesSources[id].url) {
    return reject('未找到对应站点的官方价格页。');
  }
  const text = await getText(source.url);
  if (typeof text !== 'string') return reject('官网未返回有效的价格表。');
  const markdown = text.replace(/\r\n/g, '\n');
  const [intro, ...sections] = markdown.split(/^(?=## )/m);
  if (!intro.split('\n').includes(source.title) || !intro.includes(source.eligibility) ||
      !sections.some(s => s.startsWith(source.footer + '\n'))) {
    return reject('官网价格页不完整或未确认默认用户的限免条件。');
  }
  // Ignore the unrelated Pro off-peak dates, but stop on a new promotion
  // deadline until the local rule has been reviewed.
  const policy = markdown.split(/^(?=#{2,3} )/m)
    .filter(s => !s.startsWith(source.unrelatedOffer + '\n') || models.some(m => s.includes(m.id))).join('\n');
  if (new RegExp(source.stopPattern, 'i').test(policy) || /<!--|~~|<(?:del|s|strike)\b/i.test(policy)) {
    return reject('官网限免期限或条款有变，需重新核实。');
  }
  const ids = [], disabled = {};
  for (const [type, rule] of Object.entries(source.sections)) {
    const matches = sections.filter(s => s.startsWith(rule.heading + '\n'));
    const section = matches.length === 1 ? matches[0] : '';
    const groups = priceRows(section, source.columns);
    for (const model of models.filter(m => m.outputs.includes(type) && m.id.endsWith(source.suffix))) {
      const problem = checkTrial(model.id, section, rule, groups);
      if (problem) disabled[model.id] = problem;
      else ids.push(model.id);
    }
  }
  return { ids, disabled, reason: ids.length ? undefined : '官网未能确认任何型号的全部计费项免费。' };
}
