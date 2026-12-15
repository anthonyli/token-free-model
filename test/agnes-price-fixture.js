import { agnesSources } from '../src/agnes-prices.js';

const examples = {
  text: ['agnes-3.0-pro', 'agnes-3.0-flash'],
  image: ['agnes-image-2.0-flash', 'agnes-image-2.1-flash', 'agnes-image-2.5-flash'],
  video: ['agnes-video-2.5', 'agnes-video-2.5-flash'],
};

// Mintlify's Markdown wraps groups of billing items in HTML rowspans. Include
// unrelated, non-zero rows and non-zero list prices in both locales.
export function agnesPriceFixture(id = 'agnes') {
  const site = agnesSources[id];
  const out = [site.title, '> ' + site.eligibility];
  for (const [type, { heading, offer, items }] of Object.entries(site.sections)) {
    out.push(heading, '<table>', '<thead><tr>' + site.columns.map(c => `<th>${c}</th>`).join('') + '</tr></thead>', '<tbody>');
    const rows = Object.entries(items);
    for (const name of examples[type]) {
      for (const [index, [item, zero]] of rows.entries()) {
        const span = rows.length > 1 ? ` rowSpan="${rows.length}"` : '';
        const label = index ? '' : `<td${span}>\`${name}\`</td>`;
        const paid = zero.replace('0', '1');
        const trial = name.endsWith('-flash') ? zero : paid;
        out.push(`<tr>${label}<td>${item}</td><td>\`${paid}\`</td><td>**\`${trial}\`**</td></tr>`);
      }
    }
    const ids = examples[type].filter(name => name.endsWith('-flash')).map(name => '`' + name + '`');
    out.push('</tbody></table>', ids.join(', ') + ' ' + offer);
  }
  return [...out, site.footer, ''].join('\n');
}
