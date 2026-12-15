import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayError } from '../src/errors.js';
import { ProductUsage } from '../src/product-usage.js';
import { normalizeQuota, QuotaStore } from '../src/quota.js';

function quotaFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tfm-product-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'quota.sqlite');
}

const pageon = { id: 'PAGEON_KEY', maxConcurrency: 1, quota: normalizeQuota({ totalRequests: 2 }) };
const other = { ...pageon, id: 'OTHER_KEY' };

test('产品请求和上游尝试分别计数，同目标重试不算切换，失败后成功保留上游原因', () => {
  const usage = new ProductUsage();
  const req = usage.begin(pageon);
  const throttle = new GatewayError('限流', { code: 'upstream_rate_limited' });
  req.attempt('a', 'm');
  req.attemptFailed(throttle);
  req.attemptFailed(throttle);
  req.attempt('a', 'm');
  req.attemptFailed(new GatewayError('赠额耗尽', { code: 'upstream_quota_exhausted' }));
  req.attempt('b', 'm');
  req.attemptFailed(new GatewayError('无法连接', { code: 'upstream_connection_error' }));
  req.attempt('b', 'n');
  assert.equal(usage.snapshot(pageon).active, 1);
  req.finish();
  req.finish(throttle);
  assert.throws(() => req.attempt('a', 'm'), { code: 'request_cancelled' });
  assert.deepEqual(usage.snapshot(pageon), {
    requests: 1, attempts: 4, switches: 2, succeeded: 1, failed: 0, rejected: 0, active: 0,
    quota: { allowed: true, remaining: { totalRequests: 1 } }, failures: {},
    attemptFailures: { upstream_rate_limited: 1, upstream_quota_exhausted: 1, upstream_connection_error: 1 },
  });
  usage.close();
});

test('产品并发独立，拒绝不占预算，取消只释放一次，失败不退还请求额度', () => {
  const usage = new ProductUsage();
  const active = usage.begin(pageon);
  assert.throws(() => usage.begin(pageon), { status: 429, code: 'product_busy' });
  assert.equal(usage.snapshot(pageon).quota.remaining.totalRequests, 1);
  const b = usage.begin(other);
  active.finish(new GatewayError('取消', { code: 'request_cancelled' }));
  active.finish();
  const last = usage.begin(pageon);
  last.finish(new GatewayError('全部失败', { code: 'all_upstreams_unavailable' }));
  assert.throws(() => usage.begin(pageon), { status: 429, code: 'product_quota_exhausted' });
  assert.deepEqual(usage.snapshot(pageon), {
    requests: 2, attempts: 0, switches: 0, succeeded: 0, failed: 2, rejected: 2, active: 0,
    quota: { allowed: false, reason: 'totalRequests', remaining: { totalRequests: 0 } },
    failures: { product_busy: 1, request_cancelled: 1, all_upstreams_unavailable: 1, product_quota_exhausted: 1 },
    attemptFailures: {},
  });
  assert.equal(usage.snapshot(other).active, 1);
  b.finish();
  usage.begin(other).finish();
  assert.equal(usage.snapshot(other).succeeded, 2);
  usage.close();
});

test('占用最后一次预算仍可切换，等待到产品截止时刻禁止再次发送', t => {
  const usage = new ProductUsage();
  const expiresAt = '2027-01-01T00:00:00Z';
  let now = Date.parse(expiresAt) - 1;
  t.mock.method(Date, 'now', () => now);
  const product = { id: 'EXPIRES', quota: normalizeQuota({ totalRequests: 1, expiresAt }) };
  const req = usage.begin(product);
  assert.equal(usage.snapshot(product).quota.remaining.totalRequests, 0);
  req.assertActive();
  req.attempt('a', 'm');
  req.attempt('b', 'm');
  now++;
  assert.throws(req.assertActive, { status: 429, code: 'product_quota_exhausted' });
  assert.throws(() => req.attempt('c', 'm'), { status: 429, code: 'product_quota_exhausted' });
  req.finish(new GatewayError('已过期', { code: 'product_quota_exhausted' }));
  assert.equal(usage.snapshot(product).attempts, 2);
  assert.equal(usage.snapshot(product).failed, 1);
  usage.close();
});

test('产品与同名上游分表，独立 SQLite 连接共享最后一次预算，重启仍有效', t => {
  const file = quotaFile(t);
  const product = { id: 'SHARED', quota: normalizeQuota({ totalRequests: 1, dailyRequests: 3 }) };
  const upstream = new QuotaStore(file);
  const a = new ProductUsage(file);
  const b = new ProductUsage(file);
  const req = a.begin(product);
  assert.throws(() => b.begin(product), { status: 429, code: 'product_quota_exhausted' });
  req.attempt('a', 'first');
  req.attempt('b', 'second');
  req.finish();
  assert.equal(upstream.reserve(product.id, product.quota).allowed, true);
  assert.equal(upstream.reserve(product.id, product.quota).allowed, false);
  upstream.close();
  a.close();
  b.close();
  const restarted = new ProductUsage(file);
  assert.deepEqual(restarted.snapshot(product), {
    requests: 1, attempts: 2, switches: 1, succeeded: 1, failed: 0, rejected: 1, active: 0,
    quota: { allowed: false, reason: 'totalRequests', remaining: { totalRequests: 0, dailyRequests: 2 } },
    failures: { product_quota_exhausted: 1 }, attemptFailures: {},
  });
  assert.throws(() => restarted.begin(product), { status: 429, code: 'product_quota_exhausted' });
  restarted.close();
});

test('数据库拒绝保存请求统计时预算一同回滚，修复后方可继续调用', t => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const file = quotaFile(t);
  const usage = new ProductUsage(file);
  assert.equal(usage.snapshot(pageon).requests, 0);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TRIGGER reject_stats BEFORE INSERT ON product_usage
    WHEN NEW.period = ':requests' BEGIN SELECT RAISE(ABORT, 'failed write'); END;`);
  assert.throws(() => usage.begin(pageon), { status: 503, code: 'product_usage_unavailable' });
  db.exec('DROP TRIGGER reject_stats');
  db.close();
  assert.equal(usage.snapshot(pageon).quota.remaining.totalRequests, 2);
  usage.begin(pageon).finish();
  assert.equal(usage.snapshot(pageon).quota.remaining.totalRequests, 1);
  usage.close();
});

test('无预算仍有持久化统计，未识别错误和敏感信息不会写入存储', t => {
  const file = quotaFile(t);
  const product = { id: 'PRODUCT' };
  const usage = new ProductUsage(file);
  const req = usage.begin(product);
  req.attempt('private_provider', 'private_model');
  req.attemptFailed(new GatewayError('private_message', { code: 'private_token' }));
  req.finish(Object.assign(new Error('private_text'), { code: 'private_token' }));
  usage.close();
  assert.ok(!readFileSync(file).includes('private_'));
  const restarted = new ProductUsage(file);
  assert.deepEqual(restarted.snapshot(product), {
    requests: 1, attempts: 1, switches: 0, succeeded: 0, failed: 1, rejected: 0, active: 0,
    quota: undefined, failures: { gateway_error: 1 }, attemptFailures: { gateway_error: 1 },
  });
  restarted.close();
});

test('产品过期后拒绝新请求，用量库损坏或关闭时不降级到内存', t => {
  const expired = { id: 'EXPIRED', quota: normalizeQuota({ expiresAt: '2000-01-01T00:00:00Z' }) };
  const usage = new ProductUsage();
  assert.throws(() => usage.begin(expired), { code: 'product_quota_exhausted' });
  assert.equal(usage.snapshot(expired).quota.reason, 'expired');
  const active = usage.begin(pageon);
  usage.close();
  const unavailable = { status: 503, code: 'product_usage_unavailable' };
  assert.throws(() => active.attempt('a', 'm'), unavailable);
  assert.doesNotThrow(() => active.finish());
  assert.throws(() => usage.begin(pageon), unavailable);
  const file = quotaFile(t);
  writeFileSync(file, 'invalid database contents');
  const broken = new ProductUsage(file);
  assert.throws(() => broken.begin(pageon), unavailable);
  assert.throws(() => broken.begin({ id: 'FREE' }), unavailable);
  assert.throws(() => broken.snapshot(pageon), unavailable);
  broken.close();
});
