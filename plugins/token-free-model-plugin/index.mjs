// Standalone OpenCode provider for Magpie. This package is installed on
// the client. It never needs access to upstream accounts or gateway files.
import { createHash } from 'node:crypto';

const id = 'token-free-model';
const sdk = '@ai-sdk/openai-compatible';
const home = 'http://127.0.0.1:3426/v1';
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const sessionHeader = 'X-TFM-Session-Id';
const validSession = /^[\x21-\x2b\x2d-\x7e]{1,256}$/;

function endpoint(value) {
  try {
    const url = new URL(value);
    const local = loopback.has(url.hostname);
    if (url.username || url.password || url.search || url.hash || /[?#]/.test(value) ||
        !/^https?:$/.test(url.protocol) || !local || !/^\/v1\/?$/.test(url.pathname)) throw new Error();
    return url.href.replace(/\/$/, '');
  } catch {
    throw new Error('请输入以 /v1 结尾的本机回环地址');
  }
}

function prompt() {
  return {
    type: 'text', key: 'baseURL', message: '本机网关地址', placeholder: home,
    validate(value) { try { endpoint(value); } catch (e) { return e.message; } },
  };
}

async function catalog(baseURL) {
  const headers = { accept: 'application/json' };
  const res = await fetch(baseURL + '/models', {
    headers, redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401) throw new Error('请在 token-free-model 开启本机免 Key，或改用自定义供应商并填写网关密钥');
    throw new Error('读取网关目录失败，HTTP ' + res.status);
  }
  const body = await res.json();
  if (!Array.isArray(body?.data) || !body.data.some((m) => m?.id === 'auto' && m.owned_by === 'gateway')) {
    throw new Error('该地址未返回 token-free-model 模型目录');
  }
  const result = Object.create(null);
  for (const row of body.data) {
    const name = row?.id;
    if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f]/.test(name) || name.length > 600 ||
        ['__proto__', 'constructor', 'prototype'].includes(name)) continue;
    const input = { text: true };
    const caps = row.capabilities ?? {};
    if (typeof caps.vision === 'boolean') input.image = caps.vision;
    result[name] = {
      id: name, name: name === 'auto' ? '自动切换 · auto' : name === 'auto-local' ? '仅本地 · auto-local' : name,
      api: { id: name, url: baseURL, npm: sdk },
      capabilities: { input, output: { text: true }, toolcall: caps.tools !== false },
    };
  }
  return result;
}

async function connectLocal(inputs) {
  try {
    const baseURL = endpoint(inputs?.baseURL ?? home);
    await catalog(baseURL);
    // Magpie stores a nonempty identifier even when no credential is needed.
    return { type: 'success', key: 'local', metadata: { baseURL } };
  } catch (e) {
    return { type: 'failed', error: e.message.includes('网关') ? e.message : '无法连接，请检查 token-free-model 是否已启动及本机端口' };
  }
}

export async function TokenFreeModelPlugin() {
  return {
    config(config) {
      config.provider ??= {};
      config.provider[id] = { name: 'token-free-model', npm: sdk, api: home, models: { auto: { name: '自动切换 · auto' } } };
    },
    'chat.headers'({ model, sessionID }, output) {
      if (model?.providerID !== id || typeof sessionID !== 'string' || !sessionID) return;
      const value = validSession.test(sessionID) ? sessionID : createHash('sha256').update(sessionID).digest('hex');
      if (output.headers instanceof Headers) output.headers.set(sessionHeader, value);
      else output.headers[sessionHeader] = value;
    },
    auth: {
      provider: id,
      methods: [
        { type: 'api', keyless: true, label: '连接本机 · 免 Key', authorize: connectLocal },
        { type: 'api', keyless: true, label: '自定义本机地址 · 免 Key', prompts: [prompt()], authorize: connectLocal },
      ],
      async loader(getAuth) {
        const baseURL = endpoint((await getAuth())?.metadata?.baseURL ?? home);
        return {
          baseURL,
          async fetch(input, init) {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.href !== baseURL + '/chat/completions' || init?.method !== 'POST') {
              throw new Error('请求地址与所选网关不一致');
            }
            // Only the conversation id crosses the host boundary. The local
            // gateway needs neither caller credentials nor vendor headers.
            const incoming = new Headers(init.headers);
            const headers = new Headers({ 'content-type': 'application/json' });
            const sessionID = incoming.get(sessionHeader);
            if (sessionID && validSession.test(sessionID)) headers.set(sessionHeader, sessionID);
            if (incoming.get('accept')?.includes('text/event-stream')) headers.set('accept', 'text/event-stream');
            return fetch(url, { method: 'POST', headers, body: init.body, signal: init.signal, credentials: 'omit', redirect: 'error' });
          },
        };
      },
    },
    provider: {
      id,
      async models(provider, { auth } = {}) {
        return auth ? catalog(endpoint(auth.metadata?.baseURL ?? home)) : provider.models;
      },
    },
  };
}
