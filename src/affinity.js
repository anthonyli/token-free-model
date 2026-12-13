import { createHmac, randomBytes } from 'node:crypto';
import { invalid } from './errors.js';

// Identity comes from the caller, never from a shared prompt, IP address or model.
// The table stores only keyed digests and the last successful public model id.
export class SessionRoutes {
  #secret = randomBytes(32);
  #bindings = new Map();
  #pending = new Map();

  constructor(options) {
    this.options = options;
  }

  #digest(...parts) {
    return createHmac('sha256', this.#secret).update(JSON.stringify(parts)).digest('hex');
  }

  begin(body, entries, sessionId, clientId = 'sdk') {
    if (sessionId === undefined) return;
    // Commas would also allow several different HTTP header values to be joined.
    if (typeof sessionId !== 'string' || !/^[\x21-\x2b\x2d-\x7e]{1,256}$/.test(sessionId)) {
      throw invalid('会话 ID 需要 1 至 256 个可打印 ASCII 字符，不含空格和逗号');
    }
    if (typeof clientId !== 'string' || !clientId || clientId.length > 256) throw invalid('clientId 无效');
    const { affinity, sessionTtlMs, maxSessions } = this.options;
    const conversation = this.#digest('conversation', clientId, sessionId);
    const key = this.#digest('route', conversation, body.model);
    const pluginId = (provider) => this.#digest('plugin', conversation, provider.id);
    if (affinity === 'off' || !['auto', 'auto-local'].includes(body.model)) return { pluginId };

    const now = Date.now();
    // Successful writes refresh insertion order, so expiry/eviction is oldest first.
    for (const [id, route] of this.#bindings) {
      if (route.expires > now) break;
      this.#bindings.delete(id);
    }
    // Keep the high-water mark until the last overlapping request ends, even
    // if the route is evicted for capacity or expires while a stream is open.
    const pending = this.#pending.get(key) ?? { active: 0, issued: 0, committed: 0 };
    this.#pending.set(key, pending);
    pending.active++;
    const sequence = ++pending.issued;
    const follow = affinity === 'session' || body.messages.at(-1)?.role === 'tool';
    const previous = follow ? this.#bindings.get(key) : undefined;
    const preferred = previous && entries.find((entry) => entry.publicID === previous.model);
    // Prioritize an equivalent model on another account before changing models.
    // Sort only this request's eligible entries. Never revive a disabled model.
    const first = preferred ?? entries[0];
    const rank = (e) => e === first ? 0 : e.id === first.id && e.provider.quotaGroup !== first.provider.quotaGroup ? 1 : 2;
    entries.sort((a, b) => rank(a) - rank(b));

    return {
      pluginId, preferred,
      commit: (model) => {
        // A late completion cannot take a session back from a newer success.
        if (pending.committed >= sequence) return;
        pending.committed = sequence;
        this.#bindings.delete(key);
        this.#bindings.set(key, { model, expires: Date.now() + sessionTtlMs });
        if (this.#bindings.size > maxSessions) this.#bindings.delete(this.#bindings.keys().next().value);
      },
      release: () => {
        if (--pending.active === 0) this.#pending.delete(key);
      },
    };
  }

  clear() {
    this.#bindings.clear();
    this.#pending.clear();
  }
}
