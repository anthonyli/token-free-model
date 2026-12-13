import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyModel, isChatModel } from '../src/modalities.js';

test('输入和输出分别取自目录声明，能力标记和 SDK 提示不会把看图标成生图', () => {
  const row = { id: 'org/image-generation', architecture: {
    input_modalities: ['image', 'text', 'audio', 'image', 'file'], output_modalities: ['text'],
  } };
  assert.deepEqual(classifyModel(row), { inputs: ['text', 'image', 'audio'], outputs: ['text'] });
  assert.equal(isChatModel(row), true);
  assert.deepEqual(classifyModel({ architecture: { modality: 'text+image+video->text+audio' } }),
    { inputs: ['text', 'image', 'video'], outputs: ['text', 'audio'] });
  const caps = { input: { text: true, image: true, video: false }, output: { text: true, image: false } };
  assert.deepEqual(classifyModel({ capabilities: caps }), { inputs: ['text', 'image'], outputs: ['text'] });
  const sparse = { capabilities: { input: { image: true } } };
  const chat = classifyModel(sparse, { chat: true });
  assert.deepEqual(chat, { inputs: ['text', 'image'], outputs: ['text'] });
  assert.equal(isChatModel(sparse, chat, { chat: true }), true);
  assert.deepEqual(classifyModel({}, { chat: true, vision: true }), { inputs: ['text', 'image'], outputs: ['text'] });
});

test('未知方向保持 unknown，裸模型名里的图像或视频词不证明生成能力', () => {
  for (const id of ['opaque', 'org/image-model', 'vision', 'video', 'audio-reader']) {
    assert.deepEqual(classifyModel({ id }), { inputs: ['unknown'], outputs: ['unknown'] });
  }
  assert.deepEqual(classifyModel({ capabilities: { vision: true } }), { inputs: ['image'], outputs: ['unknown'] });
  assert.deepEqual(classifyModel({ capabilities: { image: true } }).outputs, ['unknown']);
  assert.deepEqual(classifyModel({ modalities: { output: ['image'] } }, { chat: true }),
    { inputs: ['unknown'], outputs: ['image'] });
  assert.deepEqual(classifyModel({ inputModalities: ['TEXT'], outputModalities: ['VIDEO'] }),
    { inputs: ['text'], outputs: ['video'] });
});

test('明确的单用途标记优先于聊天 SDK 提示，语音转写虽有文本输出仍不接收对话', () => {
  for (const [row, id, input, output] of [
    [{ task: 'text_to_image' }, 'x', 'text', 'image'],
    [{ pipeline_tag: 'image-to-video' }, 'x', 'image', 'video'],
    [{ task: 'automatic-speech-recognition' }, 'x', 'audio', 'text'],
    [{ capabilities: ['embedding'] }, 'x', 'text', 'embedding'],
    [{ type: 'reranker' }, 'x', 'text', 'rerank'],
    [{}, 'org/whisper-large:free', 'audio', 'text'],
    [{}, 'org/test_tts', 'text', 'audio'],
    [{ api: { id: 'org/text-to-speech' } }, 'alias', 'text', 'audio'],
    [{}, 'org/embed-v3', 'text', 'embedding'],
    [{}, 'org/bge-reranker-v2', 'text', 'rerank'],
  ]) {
    const hints = { id, chat: true };
    const types = classifyModel(row, hints);
    assert.deepEqual(types, { inputs: [input], outputs: [output] }, id);
    assert.equal(isChatModel(row, types, hints), false, id);
  }
});

test('明确缺少聊天输入或输出时拒绝路由，缺少元数据保持原有兼容性', () => {
  for (const row of [
    { capabilities: { chat: false } }, { capabilities: { output: { text: false } } },
    { modalities: { output: ['audio'] } }, { output_modalities: ['mesh'] }, { output_modalities: [] },
    { input_modalities: ['audio'], output_modalities: ['text'] }, { task: 'moderation' },
  ]) assert.equal(isChatModel(row), false);
  assert.equal(isChatModel({ id: 'opaque' }), true);
  assert.equal(isChatModel({ output_modalities: ['text', 'image'] }), true);
});
