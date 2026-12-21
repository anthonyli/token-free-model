import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { GatewayError } from './errors.js';

// 多个周期同时耗尽时，优先返回恢复最晚的一项。
const limits = ['totalRequests', 'monthlyRequests', 'dailyRequests'];

function bad(message) {
  throw new GatewayError(message, { code: 'invalid_config' });
}

function calendar(timeZone) {
  return new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function normalizeQuota(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('quota 必须是对象');
  const result = { timeZone: 'UTC' };
  for (const [key, v] of Object.entries(value)) {
    if (limits.includes(key)) {
      if (!Number.isSafeInteger(v) || v < 1) bad(`quota.${key} 必须是正整数`);
    } else if (key === 'expiresAt') {
      const iso = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;
      if (typeof v !== 'string' || !iso.test(v) || !Number.isFinite(Date.parse(v))
          || new Date(v.slice(0, 10)).toISOString().slice(0, 10) !== v.slice(0, 10)) {
        bad('quota.expiresAt 必须是带时区的有效 ISO 时间');
      }
    } else if (key === 'timeZone') {
      if (typeof v !== 'string' || !/^[A-Za-z]/.test(v)) bad('quota.timeZone 必须是 IANA 时区');
      try { calendar(v); } catch { bad('quota.timeZone 无效'); }
    } else {
      bad(`未知 quota 字段 ${key}`);
    }
    result[key] = v;
  }
  if (!result.expiresAt && !limits.some((key) => result[key])) bad('quota 至少需要一个请求上限或截止时间');
  return result;
}

function periods(formatter, ms) {
  const { year, month, day } = Object.fromEntries(formatter.formatToParts(ms).map(({ type, value }) => [type, value]));
  return { totalRequests: 'all', monthlyRequests: `${year}-${month}`, dailyRequests: `${year}-${month}-${day}` };
}

function untilReset(formatter, now, key, period) {
  // 按配置时区找下一个本地日期或月份的起点，夏令时切换日不一定有 24 小时。
  let low = now;
  let high = now + (key === 'dailyRequests' ? 2 : 33) * 86_400_000;
  while (high - low > 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (periods(formatter, mid)[key] === period) low = mid;
    else high = mid;
  }
  return high - now;
}

export function nextDailyReset(timeZone, now = Date.now()) {
  const formatter = calendar(timeZone);
  return now + untilReset(formatter, now, 'dailyRequests', periods(formatter, now).dailyRequests);
}

export class QuotaStore {
  constructor(filePath, { products = false } = {}) {
    if (filePath !== undefined && (typeof filePath !== 'string' || !filePath.trim())) bad('额度存储路径无效');
    this.filePath = filePath && resolve(filePath);
    this.products = products;
    this.memory = new Map();
    this.closed = false;
  }

  #open() {
    // 仅使用持久化时加载 SQLite，未设置路径的 SDK 不访问文件系统。
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.filePath);
    // 产品和上游的名称都允许用户自定义，两套计数不能共用命名空间。
    const table = this.products ? 'product_usage' : 'quota_usage';
    this.db.exec(`PRAGMA busy_timeout = 250;
      CREATE TABLE IF NOT EXISTS ${table} (
        group_id TEXT NOT NULL, period TEXT NOT NULL, used INTEGER NOT NULL CHECK (used >= 0),
        PRIMARY KEY(group_id, period)
      ) STRICT`);
    this.read = this.db.prepare(`SELECT period, used FROM ${table} WHERE group_id = ? AND period IN (?, ?, ?)`);
    if (this.products) this.totals = this.db.prepare("SELECT period, used FROM product_usage WHERE group_id = ? AND period GLOB ':*'");
    this.increment = this.db.prepare(`INSERT INTO ${table}(group_id, period, used) VALUES (?, ?, 1)
      ON CONFLICT(group_id, period) DO UPDATE SET used = used + 1`);
  }

  status(group, quota, nowMs = Date.now()) {
    return this.#check(group, quota, nowMs, false);
  }

  reserve(group, quota, nowMs = Date.now()) {
    return this.#check(group, quota, nowMs, true);
  }

  // The project may also have used its allowance outside this workspace.
  // Record a daily refusal without touching monthly/total request counters.
  exhaustDaily(group, quota, now = Date.now()) {
    const period = periods(calendar(quota.timeZone), now).dailyRequests;
    const used = quota.dailyRequests;
    if (this.filePath) {
      if (!this.db) this.#open();
      this.db.prepare(`INSERT INTO quota_usage(group_id, period, used) VALUES (?, ?, ?)
        ON CONFLICT(group_id, period) DO UPDATE SET used = MAX(used, excluded.used)`).run(group, period, used);
    } else {
      const usage = this.memory.get(group) ?? new Map();
      usage.set(period, Math.max(used, usage.get(period) ?? 0));
      this.memory.set(group, usage);
    }
  }

  // 产品请求数与其周期预算在同一事务中扣减。其余事件只增统计，不重复扣请求预算。
  record(group, metrics, quota) {
    if (!this.products) bad('仅产品用量支持统计');
    return this.#check(group, quota, Date.now(), true, metrics);
  }

  #check(group, quota, now, reserve, metrics = []) {
    const result = { allowed: false, remaining: {} };
    if (quota?.expiresAt) result.expiresAt = quota.expiresAt;
    if (this.closed) return { ...result, reason: 'unavailable' };
    try {
      const formatter = quota && calendar(quota.timeZone);
      const bucket = quota && periods(formatter, now);
      if (this.filePath && !this.db) this.#open();
      // 读取、检查和扣减必须在同一写事务内，防止多个进程同时取得最后一个名额。
      if (reserve) this.db?.exec('BEGIN IMMEDIATE');
      else if (this.products) this.db?.exec('BEGIN');
      const used = this.db && bucket
        ? new Map(this.read.all(group, ...Object.values(bucket)).map((row) => [row.period, row.used]))
        : this.memory.get(group) ?? new Map();
      if (this.products && !reserve) {
        const totals = this.db ? this.totals.all(group).map(row => [row.period, row.used]) : [...used];
        result.metrics = {};
        for (const [period, count] of totals) {
          if (!period.startsWith(':')) continue;
          if (!Number.isSafeInteger(count) || count < 0) throw new Error('无效的产品计数');
          result.metrics[period.slice(1)] = count;
        }
      }
      for (const key of limits) {
        if (!quota?.[key]) continue;
        const count = used.get(bucket[key]) ?? 0;
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('无效的额度计数');
        result.remaining[key] = Math.max(0, quota[key] - count);
      }
      const exhausted = limits.find((key) => result.remaining[key] === 0);
      const expires = quota?.expiresAt ? Date.parse(quota.expiresAt) : Infinity;
      if (now >= expires) {
        result.reason = 'expired';
      } else if (exhausted) {
        result.reason = exhausted;
        if (exhausted !== 'totalRequests') {
          const retry = untilReset(formatter, now, exhausted, bucket[exhausted]);
          if (now + retry < expires) result.retryAfterMs = retry;
        }
      } else {
        result.allowed = true;
        if (reserve) {
          const increment = period => {
            if (this.db) this.increment.run(group, period);
            else used.set(period, (used.get(period) ?? 0) + 1);
          };
          for (const key of Object.keys(result.remaining)) {
            increment(bucket[key]);
            result.remaining[key]--;
          }
          for (const name of metrics) increment(':' + name);
          if (!this.db) this.memory.set(group, used);
        }
      }
      if (reserve || this.products) this.db?.exec('COMMIT');
      return result;
    } catch {
      // 数据损坏、锁超时或磁盘写入失败都不允许退回空的内存计数。
      try { this.db?.exec('ROLLBACK'); } catch {}
      try { this.db?.close(); } catch {}
      this.db = null;
      return { ...result, allowed: false, remaining: {}, reason: 'unavailable', retryAfterMs: 1000 };
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db?.close();
    this.memory.clear();
  }
}
