import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createSupabaseBudget } from '../examples/supabase-budget.js';

const product = {
  scope: 'product', id: 'PAGEON', requestID: 'req1', ttlMs: 60_000, maxConcurrency: 1,
  quota: { dailyRequests: 1, monthlyRequests: 5, totalRequests: 9, timeZone: 'Asia/Shanghai' },
};
const upstream = { ...product, scope: 'upstream', quota: { totalRequests: 2 } };

test('共享额度 RPC 只发送必要字段，产品按请求占位，上游按尝试扣减', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const client = createSupabaseBudget({
    rpc(name, args) {
      calls.push({ name, args });
      return { data: { allowed: true }, abortSignal(value) {
        if (name === 'tfm_budget_release') assert.notEqual(value, signal);
        else assert.equal(value, signal);
        return this;
      } };
    },
  });
  assert.deepEqual(await client.reserve({ ...product, signal, apiKey: 'private', prompt: 'private' }), { allowed: true });
  await client.reserve(upstream);
  await client.reserve(upstream);
  await client.release(upstream);
  await client.release(product);
  const debit = { name: 'tfm_budget_reserve', args: {
    p_scope: 'upstream', p_id: 'PAGEON', p_quota: { totalRequests: 2, timeZone: 'UTC' },
    p_max_concurrency: null, p_request_id: null, p_ttl_ms: null,
  } };
  assert.deepEqual(calls, [
    { name: 'tfm_budget_reserve', args: {
      p_scope: 'product', p_id: 'PAGEON', p_request_id: 'req1', p_quota: product.quota,
      p_max_concurrency: 1, p_ttl_ms: 60_000,
    } },
    debit, debit,
    { name: 'tfm_budget_release', args: { p_id: 'PAGEON', p_request_id: 'req1' } },
  ]);
});

test('取消或配置无效时不发起 RPC，存储错误和畸形回复均不能放行', async () => {
  const invalid = createSupabaseBudget({ rpc: assert.fail });
  await assert.rejects(invalid.reserve({ ...product, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(invalid.reserve({ ...product, quota: { dailyRequest: 1 } }), { code: 'invalid_config' });
  await assert.rejects(invalid.reserve({ ...product, ttlMs: 0 }), /并发参数/);
  const broken = createSupabaseBudget({ rpc: () => ({ error: { message: 'private' } }) });
  await assert.rejects(broken.reserve(product), { message: 'TF 共享额度服务暂不可用' });
  await assert.rejects(broken.release(product), { message: 'TF 共享额度服务暂不可用' });
  for (const data of [null, {}, { allowed: 1 }, { allowed: false }, { allowed: true, reason: 'busy' }]) {
    await assert.rejects(createSupabaseBudget({ rpc: () => ({ data }) }).reserve(product), /无效结果/);
  }
  for (const reason of ['busy', 'expired', 'exhausted']) {
    const data = { allowed: false, reason };
    assert.deepEqual(await createSupabaseBudget({ rpc: () => ({ data }) }).reserve(product), data);
  }
});

// 可选 SQL 集成测试，使用临时安装的 @electric-sql/pglite，不访问任何 Supabase 实例。
// TFM_TEST_PGLITE=1 NODE_PATH=/临时目录/node_modules node --test test/supabase-budget.test.js
if (process.env.TFM_TEST_PGLITE === '1') test('PostgreSQL 权限、周期、重复请求、释放与回收', async t => {
  const { PGlite } = createRequire(import.meta.url)('@electric-sql/pglite');
  const db = new PGlite();
  t.after(() => db.close());
  const sql = readFileSync(new URL('../examples/supabase-budget.sql', import.meta.url), 'utf8');
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  await db.exec(sql);
  await db.exec(sql);
  for (const role of ['anon', 'authenticated']) {
    await db.exec('set role ' + role);
    for (const query of [
      "select public.tfm_budget_reserve('product', 'id', '{}', 1, 'r', 1000)",
      "select public.tfm_budget_release('id','r')", 'select * from tfm_private.counters',
    ]) await assert.rejects(db.exec(query), { code: '42501' });
    await db.exec('reset role');
  }
  await db.exec('set role service_role');
  const client = createSupabaseBudget({
    async rpc(name, args) {
      const params = Object.keys(args).map((key, i) => key + ' => $' + (i + 1));
      const { rows } = await db.query('select public.' + name + '(' + params.join(',') + ') as result', Object.values(args));
      return { data: rows[0].result };
    },
  });
  const second = { ...product, requestID: 'req2' };
  assert.equal((await client.reserve(product)).allowed, true);
  assert.equal((await client.reserve(product)).allowed, true);
  await client.release(second);
  assert.equal((await client.reserve(second)).reason, 'busy');
  assert.equal((await client.reserve(upstream)).allowed, true);
  assert.equal((await client.reserve(upstream)).allowed, true);
  assert.equal((await client.reserve(upstream)).reason, 'exhausted');
  await client.release(product);
  await client.release(product);
  assert.equal((await client.reserve(second)).reason, 'exhausted');
  const { rows } = await db.query(`select period, used::int,
    to_char(clock_timestamp() at time zone 'Asia/Shanghai', 'YYYY-MM-DD') as today
    from tfm_private.counters where scope = 'product' order by period`);
  assert.deepEqual(rows.map(r => r.used), [1, 1, 1]);
  assert.deepEqual(rows.map(r => r.period), [rows[0].today.slice(0, 7), rows[0].today, 'all']);
  const expired = { ...upstream, quota: { expiresAt: '2000-01-01T00:00:00Z' } };
  assert.equal((await client.reserve(expired)).reason, 'expired');
  assert.equal((await client.reserve({ ...product, id: 'TTL', ttlMs: 1, quota: undefined })).allowed, true);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await client.reserve({ ...second, id: 'TTL', quota: undefined })).allowed, true);
});
