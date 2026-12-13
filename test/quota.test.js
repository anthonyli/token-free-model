import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeQuota, QuotaStore } from '../src/quota.js';

function quotaFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tfm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'quota.sqlite');
}

test('quota 校验周期、时区和截止时间，拒绝拼错的配置和无效日历日期', () => {
  assert.equal(normalizeQuota(undefined), undefined);
  assert.deepEqual(normalizeQuota({ dailyRequests: 1 }), { dailyRequests: 1, timeZone: 'UTC' });
  for (const invalid of [
    null, 1, [], {}, { timeZone: 'UTC' }, { dailyRequests: 0 }, { totalRequests: '3' },
    { monthlyRequests: 1.5 }, { dailyRequests: 5, timeZone: 'Unknown/Timezone' },
    { dailyRequests: 1, dailyRequest: 1 }, { expiresAt: '2026-11-01T12:00:00' },
    { expiresAt: '2026-02-29T12:00:00Z' }, { expiresAt: '2026-02-28T24:00:00Z' },
  ]) {
    assert.throws(() => normalizeQuota(invalid), { code: 'invalid_config' });
  }
});

test('查询不扣次数，预扣按组共享，日、月、总上限分别生效', () => {
  const store = new QuotaStore();
  const quota = normalizeQuota({ dailyRequests: 1, monthlyRequests: 2, totalRequests: 3, timeZone: 'Asia/Shanghai' });
  const now = Date.parse('2026-11-29T15:59:59Z');
  const day = 86_400_000;
  assert.equal(store.status('a', quota, now).remaining.dailyRequests, 1);
  assert.deepEqual(store.reserve('a', quota, now), {
    allowed: true, remaining: { dailyRequests: 0, monthlyRequests: 1, totalRequests: 2 },
  });
  assert.equal(store.reserve('a', quota, now).reason, 'dailyRequests');
  assert.equal(store.status('a', quota, now).retryAfterMs, 1000);
  assert.equal(store.reserve('b', quota, now).allowed, true);
  assert.equal(store.reserve('a', quota, now + 1000).allowed, true);
  assert.equal(store.reserve('a', quota, now + 1000).reason, 'monthlyRequests');
  assert.equal(store.status('a', quota, now + 1000).retryAfterMs, day);
  assert.equal(store.reserve('a', quota, now + 1000 + day).allowed, true);
  assert.equal(store.reserve('a', quota, now + 1000 + 2 * day).reason, 'totalRequests');
  store.close();
});

test('按本地日期恢复额度，夏令时开始当天按 23 小时计算', () => {
  const store = new QuotaStore();
  const quota = normalizeQuota({ dailyRequests: 1, timeZone: 'America/New_York' });
  const midnight = Date.parse('2026-03-08T00:00:00-05:00');
  store.reserve('dst', quota, midnight);
  assert.equal(store.status('dst', quota, midnight).retryAfterMs, 23 * 3_600_000);
  store.close();
});

test('限时赠送按绝对时间过期，恰好到期时不可再用', () => {
  const store = new QuotaStore();
  const quota = normalizeQuota({ expiresAt: '2026-12-01T08:00:00+08:00' });
  const deadline = Date.parse('2026-12-01T00:00:00Z');
  assert.equal(store.reserve('trial', quota, deadline - 1).allowed, true);
  assert.deepEqual(store.reserve('trial', quota, deadline), {
    allowed: false, reason: 'expired', remaining: {}, expiresAt: quota.expiresAt,
  });
  const cappedTrial = normalizeQuota({ dailyRequests: 1, expiresAt: quota.expiresAt });
  store.reserve('limited', cappedTrial, deadline - 1);
  assert.equal(store.status('limited', cappedTrial, deadline - 1).retryAfterMs, undefined);
  store.close();
});

test('独立连接可见同组的最新扣减，重启后不能重新使用总额度', (t) => {
  const file = quotaFile(t);
  const quota = normalizeQuota({ totalRequests: 2 });
  const a = new QuotaStore(file);
  const b = new QuotaStore(file);
  assert.equal(a.reserve('group', quota).remaining.totalRequests, 1);
  assert.equal(b.reserve('group', quota).remaining.totalRequests, 0);
  assert.equal(a.reserve('group', quota).allowed, false);
  a.close();
  a.close();
  b.close();
  const fresh = new QuotaStore(file);
  assert.equal(fresh.reserve('group', quota).reason, 'totalRequests');
  fresh.close();
  assert.equal(fresh.reserve('group', quota).allowed, false);
});

test('持久化计数损坏时拒绝发放额度', (t) => {
  const file = quotaFile(t);
  writeFileSync(file, 'invalid database contents');
  const store = new QuotaStore(file);
  const quota = normalizeQuota({ totalRequests: 1 });
  assert.equal(store.status('a', quota).reason, 'unavailable');
  assert.equal(store.reserve('a', quota).allowed, false);
  store.close();
});
