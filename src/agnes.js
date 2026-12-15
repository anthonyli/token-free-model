import { providerPresets } from './channel-presets.js';
import { invalid } from './errors.js';

const { agnes, adapters } = providerPresets;
const { sites, hint, ...template } = agnes;
export { sites as agnesSites, hint as agnesHint };

export function agnesProvider(id, catalogOnly = false) {
  if (!Object.hasOwn(sites, id)) throw invalid('未知的 Agnes 站点');
  const { baseURL, apiKeyEnv } = sites[id];
  return {
    ...structuredClone(template), id, priority: 20, baseURL,
    apiKeyEnv: catalogOnly ? undefined : apiKeyEnv,
    catalogOnly, discover: !catalogOnly && template.discover,
  };
}

export function isAgnesTrial(model) {
  return template.models.some(m => m.id === model.id &&
    model.outputs?.length === 1 && model.outputs[0] === m.outputs[0]);
}

// Only change the outgoing copy, never the caller's body or the next provider's.
export function agnesRequest(type, payload) {
  if (payload.model_name != null || payload.extra_body?.model != null || payload.extra_body?.model_name != null) {
    throw invalid('Agnes 请求不能覆盖已选择的模型');
  }
  if (type === 'image') {
    const { image, response_format, ...body } = payload;
    body.size ??= '1024x1024';
    if (image != null || response_format != null) {
      body.extra_body = { ...body.extra_body };
      if (image != null) body.extra_body.image = Array.isArray(image) ? image : [image];
      if (response_format != null) body.extra_body.response_format = response_format;
      if (response_format === 'b64_json' && !body.extra_body.image) body.return_base64 = true;
    }
    return body;
  }
  if (type === 'video') {
    const body = { ...payload };
    body.mode ??= body.first_frame || body.last_frame ? 'keyframe' :
      body.images?.length || body.audios?.length ? 'reference' : 'text';
    body.size ??= '720P';
    body.seconds = String(body.seconds ?? 5);
    if (body.size !== '720P' || !/^(?:[4-9]|1[0-2])$/.test(body.seconds) || (body.n != null && body.n !== 1)) {
      throw invalid('Agnes Video 2.5 Flash 仅支持 720P、4–12 秒，每次一个视频');
    }
    if (body.videos?.length || body.images?.length > 5 || body.audios?.length > 3) {
      throw invalid('Agnes Video 2.5 Flash 仅支持最多 5 张参考图和 3 段音频，不支持参考视频');
    }
    return body;
  }
  return payload;
}

export function agnesVideoURL(provider, job) {
  // Poll the account's own origin. The upstream task ID is not the video ID.
  const url = new URL(adapters.agnes.videoStatusPath, provider.baseURL);
  url.searchParams.set('video_id', job.videoID);
  url.searchParams.set('model_name', job.modelID);
  return url.href;
}
