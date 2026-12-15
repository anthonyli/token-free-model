// 仅在 Node.js 后端使用。传入独立的 service_role 客户端，不要复用用户会话。
import { normalizeQuota } from '../src/quota.js';

export function createSupabaseBudget(supabase) {
  if (typeof window !== 'undefined') throw new Error('共享额度只能在服务端使用');
  if (typeof supabase?.rpc !== 'function') throw new TypeError('需要服务端 Supabase 客户端');

  async function rpc(name, args, signal) {
    signal?.throwIfAborted();
    try {
      const query = supabase.rpc(name, args);
      const { data, error } = await (signal && query.abortSignal ? query.abortSignal(signal) : query);
      if (!error) return data;
    } catch {
      signal?.throwIfAborted();
    }
    // 不把 RPC 错误详情或连接信息返回给调用方。
    throw new Error('TF 共享额度服务暂不可用');
  }

  return {
    async reserve({ scope, id, quota, maxConcurrency, requestID, ttlMs, signal }) {
      const product = scope === 'product';
      if ((!product && scope !== 'upstream') || !id?.trim()) throw new TypeError('无效的额度组');
      if (product && (!requestID?.trim() || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 ||
          (maxConcurrency != null && (!Number.isSafeInteger(maxConcurrency) || maxConcurrency <= 0)))) {
        throw new TypeError('无效的产品并发参数');
      }
      const data = await rpc('tfm_budget_reserve', {
        p_scope: scope, p_id: id, p_quota: normalizeQuota(quota) ?? {},
        p_max_concurrency: product ? maxConcurrency ?? null : null,
        p_request_id: product ? requestID : null, p_ttl_ms: product ? ttlMs : null,
      }, signal);
      if (data?.allowed === true && data.reason == null) return { allowed: true };
      if (data?.allowed === false && ['busy', 'expired', 'exhausted'].includes(data.reason)) {
        return { allowed: false, reason: data.reason };
      }
      throw new Error('TF 共享额度服务返回无效结果');
    },
    async release({ scope, id, requestID }) {
      if (scope === 'upstream') return;
      if (scope !== 'product' || !id?.trim() || !requestID?.trim()) throw new TypeError('无效的产品请求');
      // 原请求取消后仍要尝试释放。RPC 超时则由数据库在下一次预留时清理过期租约。
      await rpc('tfm_budget_release', { p_id: id, p_request_id: requestID }, AbortSignal.timeout(3000));
    },
  };
}
