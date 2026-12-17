// Use the same completion criteria before and after protocol conversion. Observe
// the upstream's first choice without copying assistant text or the chat history.
export class RouteOutcome {
  #finish;
  #hasText = false;
  #invalid = false;
  #tools = new Map();
  #size = 0;

  observe(reply) {
    const choice = reply.choices?.find((item) => (item?.index ?? 0) === 0);
    if (!choice) return;
    const delta = choice.delta ?? choice.message ?? {};
    if (choice.finish_reason) this.#finish = choice.finish_reason;
    if (delta.refusal) this.#invalid = true;
    const text = delta.content;
    if (typeof text === 'string' ? text.trim() : Array.isArray(text) && text.some((part) => part?.text?.trim?.())) {
      this.#hasText = true;
    }
    if (!delta.tool_calls || this.#invalid) return;
    if (!Array.isArray(delta.tool_calls)) { this.#invalid = true; return; }
    // Bound temporary tool argument buffering even for native Chat streams.
    for (const [i, part] of delta.tool_calls.entries()) {
      const args = part?.function?.arguments ?? '';
      if (typeof args !== 'string' || (this.#size += args.length + 1) > 256 * 1024) {
        this.#invalid = true;
        return;
      }
      const index = part?.index ?? i;
      const tool = this.#tools.get(index) ?? { args: '' };
      if (part?.id) tool.id = true;
      if (part?.function?.name) tool.name = true;
      tool.args += args;
      this.#tools.set(index, tool);
    }
  }

  complete() {
    if (this.#invalid) return false;
    if (!this.#tools.size) return this.#finish === 'stop' && this.#hasText;
    if (this.#finish !== 'tool_calls' && this.#finish !== 'stop') return false;
    for (const tool of this.#tools.values()) {
      if (!tool.name || !tool.id) return false;
      try {
        const args = JSON.parse(tool.args || '{}');
        if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
      } catch { return false; }
    }
    return true;
  }
}

// A missing counter is unknown, especially on failed or interrupted requests.
export function reportedUsage(usage) {
  if (!usage || typeof usage !== 'object') return;
  const result = {};
  for (const [name, value] of [
    ['inputTokens', usage.prompt_tokens ?? usage.input_tokens], ['outputTokens', usage.completion_tokens ?? usage.output_tokens],
    ['cachedTokens', usage.prompt_tokens_details?.cached_tokens],
    ['cacheWriteTokens', usage.prompt_tokens_details?.cache_write_tokens],
  ]) {
    if (Number.isSafeInteger(value) && value >= 0) result[name] = value;
  }
  if (Object.keys(result).length) return result;
}
