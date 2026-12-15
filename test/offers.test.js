import assert from 'node:assert/strict';
import test from 'node:test';
import { offerDate, offers } from '../src/offers.js';

const vendor = id => offers.filter(offer => offer.id === id);
const names = offer => Object.values(offer.models).flat();

test('免费资源保留每项活动的来源、分类与日期，同一平台可有多项不同活动', () => {
  const activities = new Set(), vendors = new Map();
  for (const item of offers) {
    const { id, name, type, offer, models, note, checked, until, expiresAt } = item;
    assert.match(id, /^[a-z0-9-]+$/);
    assert.ok(name.trim() && offer.trim() && note.trim(), id);
    assert.ok(['app', 'api', 'other'].includes(type), id);
    assert.equal(vendors.get(id) ?? name, name);
    vendors.set(id, name);
    const key = id + '/' + offer;
    assert.ok(!activities.has(key), key);
    activities.add(key);

    const url = new URL(item.url);
    assert.equal(url.protocol, 'https:');
    assert.ok(!url.username && !url.password && !url.hostname.endsWith('aihot.news'), key);
    assert.match(checked, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(checked <= offerDate, key);
    if (until) {
      assert.match(until, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(checked <= until, key);
    }
    if (expiresAt) {
      assert.equal(expiresAt.slice(0, 10), until);
      assert.ok(Number.isFinite(Date.parse(expiresAt)), key);
    }

    assert.ok(names(item).length, key);
    for (const [output, labels] of Object.entries(models)) {
      assert.ok(['text', 'image', 'video', 'audio', 'other'].includes(output), key);
      assert.ok(Array.isArray(labels) && labels.length > 0, key);
      assert.equal(new Set(labels).size, labels.length, key);
      assert.ok(labels.every(label => label.trim() && label === label.trim()), key);
    }
  }
  assert.ok(activities.size >= 58);
  assert.ok(vendors.size >= 44);
});

test('免费型号、赠额和应用内活动各自独立，收费变体不出现在免费名单', () => {
  assert.deepEqual(vendor('agnes')[0].models, {
    text: ['Agnes 3.0 Flash'],
    image: ['Image 2.0 Flash', 'Image 2.1 Flash', 'Image 2.5 Flash'],
    video: ['Video 2.5 Flash'],
  });
  const silicon = vendor('siliconflow');
  assert.ok(silicon.some(item => item.credit && item.offer.includes('代金券')));
  const free = silicon.filter(item => !item.credit);
  assert.equal(free.find(item => names(item).includes('Xing4.1-Preview')).until, '2026-12-15');
  assert.ok(free.flatMap(names).includes('Kolors'));
  assert.ok(!free.flatMap(names).some(id => /Pro\/|XingChenASR|Xing-Audio/i.test(id)));
  assert.ok(vendor('opencode').every(item => item.type === 'app'));
  assert.ok(vendor('workbuddy').every(item => item.type === 'app'));
  assert.ok(vendor('tokenhub').every(item => item.credit && item.type === 'api'));
  assert.equal(vendor('trae').find(item => names(item).includes('Kuka-T')).expiresAt, '2026-12-17T12:00:00+08:00');
});

test('按输出分类，图文识别、实时语音和三维任务不误列为生图或视频', () => {
  for (const item of [...vendor('modelbest'), ...vendor('moss'), ...vendor('bilibili')]) {
    assert.ok(item.models.text);
    assert.ok(!item.models.video && !item.models.image);
  }
  assert.deepEqual(vendor('moss').find(item => item.models.audio).models.audio, ['MOSS-Live-1.1']);
  assert.equal(vendor('mimo')[0].models.audio.length, 3);
  assert.deepEqual(Object.keys(vendor('hunyuan3d')[0].models), ['other']);
});
