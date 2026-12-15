import { GatewayError } from './errors.js';
import { QuotaStore } from './quota.js';

function unavailable() {
  return new GatewayError('无法读写产品用量，暂时停止调用', {
    status: 503, code: 'product_usage_unavailable', retryAfterMs: 1000,
  });
}

// 仅允许网关已知分类，避免错误消息、上游自定义 code、模型名或凭据写入统计。
const codes = new Set([
  'product_busy', 'product_quota_exhausted', 'product_usage_unavailable',
  'gateway_busy', 'gateway_closed', 'request_cancelled', 'request_timeout',
  'invalid_request', 'unsupported_feature', 'model_not_enabled', 'model_not_found',
  'no_available_model', 'quota_exhausted', 'all_upstreams_busy', 'all_upstreams_unavailable',
  'provider_unavailable', 'upstream_error', 'upstream_quota_exhausted', 'upstream_rate_limited',
  'upstream_timeout', 'upstream_connection_error', 'upstream_response_too_large',
  'invalid_upstream_response', 'empty_upstream_response', 'upstream_stream_incomplete',
  'upstream_stream_interrupted',
  'plugin_unavailable', 'plugin_login_required', 'product_entitlement_unavailable',
]);

function failureCode(error) {
  return error instanceof GatewayError && codes.has(error.code) ? error.code : 'gateway_error';
}

function breakdown(metrics, prefix) {
  return Object.fromEntries(Object.entries(metrics)
    .filter(([name]) => name.startsWith(prefix))
    .map(([name, total]) => [name.slice(prefix.length), total]));
}

export class ProductUsage {
  constructor(quotaFile, shared = false) {
    this.shared = shared;
    this.store = new QuotaStore(quotaFile, { products: true });
    this.active = new Map();
  }

  async reserveShared(product, reservation) {
    try {
      await reservation.begin();
    } catch (error) {
      if (error.code === 'product_busy' || error.code === 'product_quota_exhausted') {
        this.store.record(product.id, ['rejected', 'failure:' + error.code]);
      }
      throw error;
    }
  }

  begin({ id, quota, maxConcurrency }) {
    const active = this.active.get(id) ?? 0;
    const reject = (message, code, retryAfterMs) => {
      const error = new GatewayError(message, { status: 429, code, retryAfterMs });
      if (!this.store.record(id, ['rejected', 'failure:' + code]).allowed) throw unavailable();
      throw error;
    };
    if (!this.shared && maxConcurrency && active >= maxConcurrency) {
      reject('当前产品并发已满', 'product_busy', 1000);
    }
    const budget = this.store.record(id, ['requests'], this.shared ? undefined : quota);
    if (budget.reason === 'unavailable') throw unavailable();
    if (!budget.allowed) {
      reject('当前产品请求额度已用尽或已过期', 'product_quota_exhausted', budget.retryAfterMs);
    }
    this.active.set(id, active + 1);
    let previous;
    let finished = false;
    // 此请求已占用一份预算。等待或重试只需复核有效期，不能再判断剩余次数。
    const deadline = quota?.expiresAt ? Date.parse(quota.expiresAt) : Infinity;
    const assertActive = () => {
      if (finished) throw new GatewayError('当前请求已结束', { status: 499, code: 'request_cancelled' });
      if (Date.now() >= deadline) {
        throw new GatewayError('当前产品请求额度已过期', { status: 429, code: 'product_quota_exhausted' });
      }
    };
    return {
      assertActive,
      attempt: (provider, model) => {
        assertActive();
        const metrics = ['attempts'];
        if (previous && (previous.provider !== provider || previous.model !== model)) metrics.push('switches');
        if (!this.store.record(id, metrics).allowed) throw unavailable();
        previous = { provider, model };
      },
      attemptFailed: error => {
        if (!previous || previous.failed || finished) return;
        previous.failed = true;
        this.store.record(id, ['attemptFailure:' + failureCode(error)]);
      },
      finish: error => {
        if (finished) return;
        finished = true;
        this.active.set(id, this.active.get(id) - 1);
        // 取消、流结束、关闭时可能重复清理。记录失败不能阻止释放并发或引发重放。
        this.store.record(id, error ? ['failed', 'failure:' + failureCode(error)] : ['succeeded']);
      },
    };
  }

  snapshot({ id, quota }) {
    const { metrics, ...budget } = this.store.status(id, this.shared ? undefined : quota);
    if (budget.reason === 'unavailable') throw unavailable();
    const { requests = 0, attempts = 0, switches = 0, succeeded = 0, failed = 0, rejected = 0 } = metrics;
    return {
      requests, attempts, switches, succeeded, failed, rejected,
      failures: breakdown(metrics, 'failure:'), attemptFailures: breakdown(metrics, 'attemptFailure:'),
      active: this.active.get(id) ?? 0, quota: quota ? (this.shared ? { shared: true } : budget) : undefined,
    };
  }

  close() {
    this.store.close();
  }
}
