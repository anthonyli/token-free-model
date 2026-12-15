import { invalid } from './errors.js';
import { freeSources, modelAdapters } from './free-sources.js';
import { providerPresets } from './channel-presets.js';

const { rime, elevenlabs } = freeSources;
export const speechSources = { rime, elevenlabs };
const rimeModels = modelAdapters('rime');
const elevenModels = modelAdapters('elevenlabs');
const eleven = providerPresets.adapters.elevenlabs;

function rimeRequest(key, { model, input, voice, language, speed }, headers) {
  const route = rimeModels.get(model);
  if (!route) throw invalid('请指定 Rime 免费语音名单中的型号');
  if (Array.from(input).length > 1000) throw invalid('Rime 每次最多合成 1000 个字符');
  const lang = language ?? 'en';
  if (!route.languages.includes(lang)) throw invalid('当前 Rime 模型不支持此 language');
  const speaker = voice ?? (lang === 'en' ? 'astra' : undefined);
  if (typeof speaker !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(speaker)) throw invalid('请用 voice 指定对应语言的 Rime 音色');
  if (speed != null && (!Number.isFinite(speed) || speed < 0.4 || speed > 2.5)) throw invalid('Rime 语速范围为 0.4 到 2.5');
  return {
    // The host selects the model, independently of user-supplied fields.
    url: (route.baseURL ?? rime.baseURL) + '/',
    headers: { ...headers, Authorization: 'Bearer ' + key },
    body: { speaker, text: input, lang, ...(speed != null && { timeScaleFactor: 1 / speed }) },
  };
}

function elevenRequest(key, { model, voice, input, speed, language }, headers) {
  if (!elevenModels.has(model)) throw invalid('当前型号不在 ElevenLabs 免费档语音名单中');
  if (typeof voice !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(voice)) throw invalid('voice 需填写免费账号可用的 ElevenLabs 音色 ID');
  if (language != null) throw invalid('此接入方式由 ElevenLabs 自动识别语言，请移除 language');
  const dialogue = elevenModels.get(model).dialogue;
  if (speed != null && speed !== 1 && (dialogue || !Number.isFinite(speed) || speed < 0.7 || speed > 1.2)) {
    throw invalid(dialogue ? 'Eleven v4 不支持 speed' : 'ElevenLabs 语速范围为 0.7 到 1.2');
  }
  const output = headers.Accept === 'audio/wav' ? eleven.formats.wav : eleven.formats.mp3;
  const path = dialogue ? eleven.dialoguePath : eleven.speechPath + voice;
  return {
    url: elevenlabs.baseURL + path + '?output_format=' + output,
    headers: { ...headers, 'xi-api-key': key },
    body: dialogue ? { model_id: model, inputs: [{ text: input, voice_id: voice }] } :
      { model_id: model, text: input, ...(speed != null && { voice_settings: { speed } }) },
  };
}

export function speechGrantRequest(provider, body) {
  if (provider.kind !== 'curated' || !Object.hasOwn(speechSources, provider.id)) return;
  const source = speechSources[provider.id];
  if (provider.baseURL !== source.baseURL || provider.catalogOnly || !provider.apiKey || !provider.free ||
      !provider.models.some(m => m.id === body.model && m.directOnly && m.free !== false)) {
    throw invalid('请先启用该免费语音渠道，再指定名单中的型号');
  }
  if (typeof body.input !== 'string' || !body.input.trim()) throw invalid('语音合成需要文本 input');
  if (body.stream || body.instructions) throw invalid('此语音渠道不支持 stream 或 instructions');
  const format = body.response_format ?? 'mp3';
  if (format !== 'mp3' && format !== 'wav') throw invalid('此语音渠道只支持 mp3 或 wav');
  const headers = { 'Content-Type': 'application/json', Accept: format === 'wav' ? 'audio/wav' : 'audio/mpeg' };
  const request = provider.id === 'rime' ? rimeRequest : elevenRequest;
  return request(provider.apiKey, body, headers);
}
