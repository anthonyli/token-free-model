import { GatewayError } from './errors.js';

// One product reservation per logical request, one upstream debit per send.
// No conversation, user identifier, credential or review record leaves TF.
export class SharedReservation {
  constructor(store, product, requestID, ttlMs, signal) {
    this.store = store;
    this.product = product;
    this.requestID = requestID;
    this.signal = signal;
    this.ttlMs = ttlMs;
  }

  async #reserve(scope, id, quota, maxConcurrency) {
    const { requestID, signal, ttlMs } = this;
    signal.throwIfAborted();
    try {
      const result = await this.store.reserve({ scope, id, quota, maxConcurrency, requestID, ttlMs, signal });
      if (result?.allowed === true && result.reason == null) return result;
      if (result?.allowed === false && ['busy', 'expired', 'exhausted'].includes(result.reason)) return result;
    } catch {
      signal.throwIfAborted();
    }
    // Never silently fall back to per-instance counters.
    throw new GatewayError('无法确认共享额度，本次请求已停止', { status: 503, code: 'product_usage_unavailable' });
  }

  async begin() {
    const { id, quota, maxConcurrency } = this.product;
    const result = await this.#reserve('product', id, quota, maxConcurrency);
    if (!result.allowed) {
      if (result.reason === 'busy') throw new GatewayError('当前产品并发已满', { status: 429, code: 'product_busy' });
      throw new GatewayError('当前产品额度已用尽或已过期', { status: 429, code: 'product_quota_exhausted' });
    }
    this.held = true;
    if (this.signal.aborted) {
      await this.release();
      this.signal.throwIfAborted();
    }
  }

  async upstream(provider) {
    const result = await this.#reserve('upstream', provider.quotaGroup, provider.quota);
    this.signal.throwIfAborted();
    return result.allowed;
  }

  async release() {
    if (!this.held) return;
    this.held = false;
    // A failed release must never replay a completed inference. The backing
    // store expires abandoned concurrency slots when the request TTL ends.
    try { await this.store.release({ scope: 'product', id: this.product.id, requestID: this.requestID }); }
    catch { /* Lease expires automatically. */ }
  }
}
