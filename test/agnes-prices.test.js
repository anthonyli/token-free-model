import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agnesSources, readAgnesPage } from '../src/agnes-prices.js';
import { agnesPriceFixture } from './agnes-price-fixture.js';

const flash = [
  'agnes-3.0-flash', 'agnes-image-2.0-flash', 'agnes-image-2.1-flash',
  'agnes-image-2.5-flash', 'agnes-video-2.5-flash',
];

for (const [id, source] of Object.entries(agnesSources)) {
  const doc = agnesPriceFixture(id);
  const read = text => readAgnesPage(id, source, async url => {
    assert.equal(url, source.url);
    return text;
  });

  test(`${id} only accepts the five Flash trials, regardless of list price or nearby zero prices`, async () => {
    const freeNeighbors = doc.replaceAll(/([$¥])1/g, (_, currency) => currency + '0');
    for (const text of [doc, freeNeighbors, doc.replaceAll('\n', '\r\n')]) {
      const result = await read(text);
      assert.deepEqual(result.ids.sort(), flash);
      assert.deepEqual(result.disabled, {});
    }
  });

  test(`${id} rejects each billable item independently, including image references and cached input`, async () => {
    for (const [type, rule] of Object.entries(source.sections)) {
      const model = flash.find(name => type === 'text' || name.includes(type));
      for (const [item, zero] of Object.entries(rule.items)) {
        const row = doc.split('\n').find(line => line.includes('<td>' + item + '</td>') && line.includes('`' + zero + '`'));
        const paid = row.replace('`' + zero + '`', '`' + zero.replace('0', '0.01') + '`');
        for (const replacement of [paid, '', row + row, row.replace(item, 'Unknown')]) {
          const result = await read(doc.replace(row, () => replacement));
          assert.ok(!result.ids.includes(model), item);
          assert.ok(result.disabled[model], item);
          if (replacement === paid) {
            assert.ok(result.disabled[model].includes(item));
            assert.equal(result.ids.length, 4);
          }
        }
      }
    }
  });

  test(`${id} requires trial terms, complete headings and the all-items video offer`, async () => {
    const wrongSite = agnesPriceFixture(id === 'agnes' ? 'agnes-cn' : 'agnes');
    for (const text of [null, '', wrongSite, doc.replace('`default`', '`paid`'), doc.split(source.footer)[0],
      doc.replaceAll(source.columns[3], 'List price'), doc + doc, doc + '\n2026-12-01', doc + '\n' +
      (id === 'agnes' ? 'The Flash promotion has ended.' : '限免已结束。')]) {
      const result = await read(text);
      assert.deepEqual(result.ids, []);
      assert.ok(result.reason);
      assert.equal(Object.keys(result.disabled).length, 5);
    }
    const noVideo = await read(doc.replace(source.sections.video.offer, '720p'));
    assert.equal(noVideo.ids.length, 4);
    assert.match(noVideo.disabled['agnes-video-2.5-flash'], /所有计费项/);
    const proDates = doc.replace(source.sections.image.heading,
      source.unrelatedOffer + '\n2026-12-31\n' + source.sections.image.heading);
    assert.equal((await read(proDates)).ids.length, 5);
  });
}

test('Agnes never fetches an unexpected domain or substitutes the other billing site', async () => {
  for (const source of [agnesSources['agnes-cn'], { ...agnesSources.agnes, url: 'https://example.invalid' }]) {
    const result = await readAgnesPage('agnes', source, () => assert.fail('unexpected fetch'));
    assert.deepEqual(result.ids, []);
  }
});
