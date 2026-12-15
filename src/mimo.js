import { invalid } from './errors.js';
import { invalidMedia } from './media.js';
import { freeSources, modelAdapters } from './free-sources.js';
import { providerPresets } from './channel-presets.js';

export const mimoModels = freeSources.mimo.models;
const modes = modelAdapters('mimo');
const { voices, defaultVoice } = providerPresets.adapters.mimo;

export const isMimo = provider => provider.id === 'mimo' && provider.kind === 'curated';
export const isMimoTrial = model => modes.has(model.id) && model.directOnly === true &&
  model.outputs?.length === 1 && model.outputs[0] === 'audio';

const formats = new Map([['mp3', 'audio/mpeg'], ['wav', 'audio/wav'], ['pcm16', 'audio/pcm']]);

function base64(value) {
  return typeof value === 'string' && value.length > 0 && value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

// Speech uses Chat Completions but the spoken text is the assistant's turn.
// Construct the payload from speech fields only. Never send chat history,
// reference URLs or a customer's payment/model overrides to this endpoint.
export function mimoRequest({ model, input, instructions, voice, response_format = 'mp3', speed }) {
  const format = response_format === 'pcm' ? 'pcm16' : response_format;
  if (!formats.has(format)) throw invalid('MiMo 语音只支持 mp3、wav、pcm 或 pcm16');
  if (speed != null && speed !== 1) throw invalid('请通过 instructions 调整 MiMo 语速');
  if (instructions != null && typeof instructions !== 'string') throw invalid('instructions 必须是文本');
  const audio = { format };
  const mode = modes.get(model)?.mode;
  if (mode === 'preset') {
    audio.voice = voice ?? defaultVoice;
    if (!voices.includes(audio.voice)) throw invalid('请使用 MiMo 预置音色，例如 ' + defaultVoice);
  } else if (mode === 'design') {
    if (!instructions?.trim() || voice != null) throw invalid('MiMo 音色设计需要 instructions 描述音色，不能指定 voice');
  } else if (mode === 'clone') {
    const prefix = typeof voice === 'string' && /^data:audio\/(?:wav|mpeg|mp3);base64,/.exec(voice)?.[0];
    if (!prefix || voice.length - prefix.length > 10 * 1024 * 1024 || !base64(voice.slice(prefix.length))) {
      throw invalid('MiMo 音色复刻的 voice 需为已获授权的 WAV 或 MP3 音频 Data URI，Base64 不得超过 10 MB');
    }
    audio.voice = voice;
  } else throw invalid('该型号不在 MiMo 免费语音试用名单内');
  const messages = [];
  if (instructions) messages.push({ role: 'user', content: instructions });
  messages.push({ role: 'assistant', content: input });
  return { model, messages, audio };
}

export function mimoAudio(reply, format) {
  const data = reply?.choices?.[0]?.message?.audio?.data;
  if (!base64(data)) throw invalidMedia();
  return { bytes: Buffer.from(data, 'base64'), contentType: formats.get(format) };
}
