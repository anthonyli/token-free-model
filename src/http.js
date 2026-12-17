import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { GatewayError, errorBody } from './errors.js';
import { errorEvent } from './protocols.js';
import { operations } from './media.js';
import { formatSSE } from './sse.js';

function sendJSON(response, status, body, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(body));
}

function sendResult(response, result, headers) {
  if (!result.bytes) return sendJSON(response, 200, result.data, headers);
  response.writeHead(200, { ...headers, 'Content-Type': result.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(result.bytes);
}

function digest(value) { return createHash('sha256').update(value).digest(); }

function tokenOf(request) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '');
  return match?.[1] ?? request.headers['x-api-key'];
}

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Never infer locality from a client-supplied address. Check both the actual
// listener and the peer, and reject browser and forwarded traffic even when
// the last hop happened to be on this computer.
function directLocal(request) {
  const socket = request.socket;
  const bound = socket?.server?.address?.();
  if (!loopback.has(bound?.address) || !loopback.has(socket.localAddress) || !loopback.has(socket.remoteAddress)) return false;
  if (!bound.port || bound.port !== socket.localPort) return false;
  const host = request.headers.host?.toLowerCase();
  if (!['127.0.0.1', '[::1]', 'localhost'].some((name) => host === name + ':' + bound.port || (bound.port === 80 && host === name))) return false;
  // Node fetch adds Sec-Fetch-Mode: cors even without a browser.
  if (request.headers['sec-fetch-mode'] && request.headers['sec-fetch-mode'] !== 'cors') return false;
  return !Object.keys(request.headers).some((h) =>
    /^(?:origin$|referer$|sec-fetch-(?!mode$)|forwarded$|x-forwarded|x-real-ip$|via$|cf-connecting-ip$|true-client-ip$)/.test(h));
}

async function readBody(request, maxBytes) {
  if (Number(request.headers['content-length']) > maxBytes) {
    throw new GatewayError('请求体超过大小限制', { status: 413, code: 'request_too_large' });
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.byteLength;
    if (length > maxBytes) throw new GatewayError('请求体超过大小限制', { status: 413, code: 'request_too_large' });
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new GatewayError('请求体必须是有效的 JSON 对象', { status: 400, code: 'invalid_request' });
  }
}

function protocolError(protocol, error) {
  if (protocol !== 'messages') return errorBody(error);
  const status = error.status ?? 500;
  const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error'
    : status === 404 ? 'not_found_error' : status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : 'api_error';
  return { type: 'error', error: { type, message: errorBody(error).error.message } };
}

export function createGatewayHandler(gateway, { apiKey, apiKeys = [], grants = new Map(), productKeys = new Map(), localNoKey = false, maxBodyBytes = 2 * 1024 * 1024, allowedOrigins = [], onRequest } = {}) {
  const values = [...(apiKey ? [apiKey] : []), ...apiKeys];
  const keyless = () => (typeof localNoKey === 'function' ? localNoKey() : localNoKey) === true;
  if ((!values.length && !keyless()) || values.some((key) => typeof key !== 'string' || key.length < 8 || /[\r\n]/.test(key))) {
    throw new GatewayError('HTTP 入口必须配置至少一个长度不小于 8 的网关访问密钥', { code: 'invalid_config' });
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new GatewayError('maxBodyBytes 无效', { code: 'invalid_config' });
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some((x) => typeof x !== 'string' || x === '*')) {
    throw new GatewayError('allowedOrigins 必须是明确的来源列表，不能使用通配符', { code: 'invalid_config' });
  }
  const restricted = !!gateway.config?.products?.size || productKeys.size > 0;
  const keys = values.map(value => {
    const product = gateway.config?.products?.get(productKeys.get(value));
    if (restricted && (!product || keyless())) {
      throw new GatewayError('产品网关要求每把密钥绑定产品且不能免密', { code: 'invalid_config' });
    }
    return { digest: digest(value), groups: product?.groups ?? grants.get(value), product };
  });
  if (restricted && !keys.length) throw new GatewayError('产品网关缺少密钥', { code: 'invalid_config' });
  const paths = new Map([
    ['/v1/chat/completions', 'chat'],
    ['/v1/responses', 'responses'],
    ['/v1/messages', 'messages'],
    ...Array.from(operations, ([type, path]) => ['/v1' + path, type]),
  ]);
  return async function handler(request, response) {
    const controller = new AbortController();
    const disconnected = () => { if (!response.writableEnded) controller.abort(); };
    request.once('aborted', disconnected);
    response.once('close', disconnected);
    let envelope;
    let observation;
    let outcome = 'failed';
    let backpressured = false;
    let protocol = 'chat';
    try {
      const url = new URL(request.url, 'http://gateway.local');
      protocol = paths.get(url.pathname) ?? (url.pathname.startsWith('/v1/messages') ? 'messages' : 'chat');
      if (url.pathname === '/healthz' && request.method === 'GET') {
        sendJSON(response, gateway.closed ? 503 : 200, { status: gateway.closed ? 'closed' : 'ok' });
        return;
      }
      const origin = request.headers.origin;
      if (origin) {
        if (!allowedOrigins.includes(origin)) throw new GatewayError('该浏览器来源不允许访问网关', { status: 403, code: 'origin_not_allowed' });
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Vary', 'Origin');
        if (request.method === 'OPTIONS') {
          response.writeHead(204, {
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Api-Key, Anthropic-Version, X-TFM-Session-Id',
          });
          response.end();
          return;
        }
      }
      const token = tokenOf(request);
      const supplied = typeof token === 'string' ? digest(token) : null;
      const local = !restricted && !grants.size && keyless() && directLocal(request);
      const authenticated = supplied && keys.find(key => timingSafeEqual(key.digest, supplied));
      if (!local && !authenticated) {
        throw new GatewayError('缺少有效的网关访问密钥', { status: 401, code: 'authentication_error' });
      }
      const clientId = authenticated ? supplied.toString('hex') : 'local';
      const product = authenticated?.product;
      if (url.pathname === '/v1/usage') {
        if (request.method !== 'GET') throw new GatewayError('该接口仅支持 GET', { status: 405, code: 'method_not_allowed' });
        if (!product) throw new GatewayError('请使用已配置的产品 Key 查询用量', { status: 403, code: 'product_required' });
        return sendJSON(response, 200, gateway.productUsage.snapshot(product));
      }
      const video = /^\/v1\/videos\/([a-f0-9-]{36})(\/content)?$/.exec(url.pathname);
      if (video && request.method === 'GET') {
        const result = await gateway.videoResult(video[1], {
          productId: product?.id, clientId, content: !!video[2], index: url.searchParams.get('index'), signal: controller.signal,
        });
        return sendResult(response, result);
      }
      if (url.pathname === '/v1/models') {
        if (request.method !== 'GET') throw new GatewayError('该接口仅支持 GET', { status: 405, code: 'method_not_allowed' });
        const type = url.searchParams.get('type') ?? 'text';
        sendJSON(response, 200, product ? await gateway.productModels(product, type, controller.signal)
          : gateway.models(authenticated?.groups, type));
        return;
      }
      if (url.pathname === '/v1/messages/count_tokens') {
        throw new GatewayError('当前上游仅提供 Chat API，尚不支持精确的 Anthropic token 计数', { status: 501, code: 'unsupported_feature' });
      }
      if (!paths.has(url.pathname)) throw new GatewayError('接口不存在', { status: 404, code: 'not_found' });
      if (request.method !== 'POST') throw new GatewayError('该接口仅支持 POST', { status: 405, code: 'method_not_allowed' });
      if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
        throw new GatewayError('Content-Type 必须是 application/json', { status: 415, code: 'unsupported_media_type' });
      }
      const body = await readBody(request, maxBodyBytes);
      if (controller.signal.aborted) return;
      // Observe one authenticated model call, including retries and the full SSE stream.
      try { observation = onRequest?.(body.model); } catch {}
      envelope = await gateway.request(protocol, body, {
        onAttempt: observation?.attempt,
        onUsage: observation?.usage,
        // Public format hint only. It never authorizes a request or
        // changes the rules for forwarded traffic and restricted keys.
        ccSwitch: local && token === 'tf-cc',
        // Single-model imports have no app alias. This is only a client hint.
        openCode: /^opencode\//i.test(request.headers['user-agent'] ?? ''),
        signal: controller.signal,
        sessionId: request.headers['x-tfm-session-id'],
        clientId,
        productId: product?.id,
        allowedGroups: authenticated?.groups,
      });
      const headers = {
        'X-Gateway-Request-Id': envelope.requestID,
        'X-Gateway-Provider': envelope.provider,
        'X-Gateway-Model': encodeURIComponent(envelope.model),
        'X-Gateway-Attempts': String(envelope.attempts ?? 1),
      };
      if (!envelope.events) {
        sendResult(response, envelope, headers);
        outcome = 'completed';
        return;
      }
      response.writeHead(200, {
        ...headers,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
      const streamSignal = AbortSignal.any([controller.signal, envelope.signal]);
      for await (const event of envelope.events) {
        if (controller.signal.aborted || response.destroyed) break;
        if (envelope.signal.aborted) throw envelope.signal.reason;
        if (!response.write(formatSSE(event))) {
          backpressured = true;
          await once(response, 'drain', { signal: streamSignal });
          backpressured = false;
        }
      }
      if (!response.destroyed) {
        response.end();
        outcome = 'completed';
      }
    } catch (error) {
      if (envelope?.events) outcome = 'stream_failed';
      if (response.destroyed || controller.signal.aborted) return;
      if (envelope?.signal?.aborted) error = envelope.signal.reason;
      if (backpressured) { response.destroy(); return; }
      if (response.headersSent) {
        response.end(formatSSE(errorEvent(protocol, error)));
      } else {
        const headers = {};
        if (Number.isSafeInteger(error.attempts)) headers['X-Gateway-Attempts'] = String(error.attempts);
        if (error.retryAfterMs > 0) headers['Retry-After'] = String(Math.max(1, Math.ceil(error.retryAfterMs / 1000)));
        if (error.status === 413) { headers.Connection = 'close'; response.shouldKeepAlive = false; }
        sendJSON(response, error instanceof GatewayError ? error.status : 500, protocolError(protocol, error), headers);
      }
    } finally {
      envelope?.cancel?.();
      request.removeListener('aborted', disconnected);
      response.removeListener('close', disconnected);
      try { observation?.finish(controller.signal.aborted ? 'cancelled' : outcome); } catch {}
    }
  };
}

export function createGatewayServer(gateway, options = {}) {
  const handler = createGatewayHandler(gateway, options);
  let draining = false;
  let stopping;
  const server = createServer((request, response) => {
    if (draining) {
      sendJSON(response, 503, { error: { message: '网关正在停止', type: 'gateway_closed', code: 'gateway_closed' } }, { Connection: 'close' });
      return;
    }
    response.once('finish', () => { if (draining) request.socket.end(); });
    handler(request, response).catch(() => response.destroy());
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5000;
  server.shutdown = ({ timeoutMs = 10_000 } = {}) => {
    if (stopping) return stopping;
    draining = true;
    stopping = new Promise((resolve) => {
      const timer = setTimeout(() => { gateway.close(); server.closeAllConnections(); }, timeoutMs);
      timer.unref();
      server.close(() => { clearTimeout(timer); gateway.close(); resolve(); });
      server.closeIdleConnections();
    });
    return stopping;
  };
  return server;
}
