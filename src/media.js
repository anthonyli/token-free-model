import { randomUUID } from 'node:crypto';
import { GatewayError, invalid } from './errors.js';

// The caller selects an operation, never an upstream URL. Keep the same
// protocol for every attempt, including the fallback outside the group.
export const operations = new Map([
  ['image', '/images/generations'],
  ['video', '/videos'],
  ['audio', '/audio/speech'],
  ['embedding', '/embeddings'],
  ['rerank', '/rerank'],
]);

export function operationPath(type, provider) {
  if (provider.kind === 'openrouter' && type === 'image') return '/images';
  return operations.get(type) ?? '/chat/completions';
}

export function mediaRequest(type, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('请求体必须是对象');
  if (input.stream) throw invalid('此接口不支持流式请求');
  const text = s => typeof s === 'string' && !!s.trim();
  if ((type === 'image' || type === 'video') && !text(input.prompt)) throw invalid('请提供 prompt');
  if (type === 'audio' && !text(input.input)) throw invalid('语音合成需要文本 input');
  if (type === 'embedding' && !text(input.input) && !(Array.isArray(input.input) && input.input.length)) {
    throw invalid('向量请求需要 input');
  }
  if (type === 'rerank' && (!text(input.query) || !Array.isArray(input.documents) || !input.documents.length)) {
    throw invalid('重排请求需要 query 和 documents');
  }
  return { ...input };
}

export function mediaResponse(type, reply) {
  if (!reply || typeof reply !== 'object') return false;
  switch (type) {
    case 'video': return typeof reply.id === 'string' && !!reply.id || !!reply.url || !!reply.data?.length;
    case 'image': return Array.isArray(reply.data) && reply.data.some(item => item?.url || item?.b64_json);
    case 'embedding': return Array.isArray(reply.data) && reply.data.some(item => item?.embedding?.length);
    case 'rerank': return Array.isArray(reply.results ?? reply.data);
    case 'audio': return !!reply.audio || !!reply.data;
  }
}

export function binaryType(response, type) {
  const value = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (value === 'application/octet-stream' || (value?.startsWith(type + '/') && /^[a-z]+\/[a-z0-9.+-]+$/.test(value))) return value;
}

export function invalidMedia() {
  return new GatewayError('上游未返回有效的任务结果', { status: 502, code: 'invalid_upstream_response' });
}

const validJobID = id => typeof id === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/.test(id);

// Polling is bound to the original caller and provider. Never follow a URL
// supplied by an upstream or resend a generation prompt just to check status.
export class VideoJobs {
  #jobs = new Map();

  register(reply, providerID, clientId, account, modelID, pollByVideoID = false) {
    const videoID = pollByVideoID ? reply.video_id : undefined;
    if (!pollByVideoID && reply.id == null) return reply;
    if (!validJobID(reply.id)) throw invalidMedia();
    if (pollByVideoID && (!validJobID(videoID) || (reply.task_id != null && reply.task_id !== reply.id))) throw invalidMedia();
    const id = randomUUID();
    const now = Date.now();
    for (const [key, job] of this.#jobs) {
      if (job.expires > now && this.#jobs.size < 4096) break;
      this.#jobs.delete(key);
    }
    this.#jobs.set(id, { providerID, clientId, account, modelID, upstreamID: reply.id, videoID, expires: now + 86_400_000 });
    return this.present(id, reply);
  }

  present(id, reply) {
    const path = '/v1/videos/' + id;
    const data = { ...reply, id, polling_url: path };
    const job = this.#jobs.get(id);
    if (job?.videoID) {
      if ((data.task_id != null && data.task_id !== job.upstreamID) ||
          (data.video_id != null && data.video_id !== job.videoID)) throw invalidMedia();
      delete data.task_id;
      delete data.video_id;
    }
    if (Array.isArray(data.unsigned_urls)) {
      data.unsigned_urls = data.unsigned_urls.map((_, i) => path + '/content?index=' + i);
    }
    return data;
  }

  lookup(id, clientId) {
    const job = this.#jobs.get(id);
    if (!job || job.clientId !== clientId || job.expires <= Date.now()) {
      throw new GatewayError('视频任务不存在或已过期', { status: 404, code: 'video_not_found' });
    }
    return job;
  }

  clear() { this.#jobs.clear(); }
}
