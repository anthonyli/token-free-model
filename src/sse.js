import { GatewayError, invalid } from './errors.js';

function badStream(message) {
  return new GatewayError(message, { status: 502, code: 'invalid_upstream_response', retryable: true });
}

export async function* parseSSE(body, { maxEventBytes = 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes < 1) {
    throw new RangeError('maxEventBytes 必须是正整数');
  }
  const reader = typeof body?.getReader === 'function' ? body.getReader() : null;
  const iterator = reader ? null : body?.[Symbol.asyncIterator]?.();
  if (!reader && !iterator) throw badStream('上游没有可读取的 SSE 响应流');

  let line = Buffer.alloc(Math.min(4096, maxEventBytes));
  let lineBytes = 0;
  let eventBytes = 0;
  let event = '';
  let data = [];
  let skipLF = false;
  let firstLine = true;
  let finished = false;

  function append(bytes) {
    eventBytes += bytes.byteLength;
    if (eventBytes > maxEventBytes) throw badStream('上游 SSE 单个事件过大');
    const needed = lineBytes + bytes.byteLength;
    if (needed > line.byteLength) {
      const grown = Buffer.alloc(Math.min(maxEventBytes, Math.max(needed, line.byteLength * 2)));
      line.copy(grown, 0, 0, lineBytes);
      line = grown;
    }
    line.set(bytes, lineBytes);
    lineBytes = needed;
  }

  function flush() {
    const result = data.length ? { event, data: data.join('\n') } : undefined;
    event = '';
    data = [];
    eventBytes = 0;
    return result;
  }

  function endLine() {
    let text = line.toString('utf8', 0, lineBytes);
    lineBytes = 0;
    if (firstLine) {
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      firstLine = false;
    }
    if (!text) return flush();
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    if (field === 'data') data.push(value);
  }

  try {
    while (true) {
      const next = await (reader ? reader.read() : iterator.next());
      if (next.done) break;
      const bytes = next.value;
      if (!(bytes instanceof Uint8Array)) throw badStream('上游 SSE 数据不是字节流');
      let start = 0;
      for (let i = 0; i < bytes.byteLength; i++) {
        if (skipLF) {
          skipLF = false;
          if (bytes[i] === 10) {
            start = i + 1;
            continue;
          }
        }
        if (bytes[i] !== 10 && bytes[i] !== 13) continue;
        append(bytes.subarray(start, i));
        const parsed = endLine();
        skipLF = bytes[i] === 13;
        start = i + 1;
        if (parsed) yield parsed;
      }
      append(bytes.subarray(start));
    }
    if (lineBytes > 0) endLine();
    const tail = flush();
    if (tail) yield tail;
    finished = true;
  } finally {
    if (reader) {
      if (!finished) {
        try { await reader.cancel(); } catch {}
      }
      reader.releaseLock();
    } else if (!finished && typeof iterator.return === 'function') {
      try { await iterator.return(); } catch {}
    }
  }
}

export function formatSSE({ event, data }) {
  if (event !== undefined && (typeof event !== 'string' || /[\u0000-\u001F\u007F]/.test(event))) {
    throw invalid('SSE event 必须是不含控制字符的字符串');
  }
  const value = typeof data === 'string' ? data : JSON.stringify(data);
  if (value === undefined) throw invalid('SSE data 不能为空值');
  const name = event ? `event: ${event}\n` : '';
  return name + value.split(/\r\n|\r|\n/).map(part => `data: ${part}\n`).join('') + '\n';
}
