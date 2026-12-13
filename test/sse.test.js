import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayError } from '../src/errors.js';
import { formatSSE, parseSSE } from '../src/sse.js';

const encode = value => new TextEncoder().encode(value);
const bom = String.fromCharCode(0xfeff);

async function* chunks(...values) {
  for (const value of values) yield typeof value === 'string' ? encode(value) : value;
}

async function collect(body, options) {
  const events = [];
  for await (const event of parseSSE(body, options)) events.push(event);
  return events;
}

test('按空行分帧，支持事件名称、多行 data 和未知字段', async () => {
  const body = chunks('event: update\nid: 1\nretry: 100\ndata: one\ndata:  two\n\ndata: [DONE]\n\n');
  assert.deepEqual(await collect(body), [
    { event: 'update', data: 'one\n two' },
    { event: '', data: '[DONE]' },
  ]);
});

test('注释和没有 data 的帧不产生事件，也不泄漏事件名', async () => {
  const body = chunks(': keepalive\n\nevent: unused\n\nunknown: field\n\ndata: hello\n\n');
  assert.deepEqual(await collect(body), [{ event: '', data: 'hello' }]);
});

test('空 data 与没有 data 的帧不同', async () => {
  assert.deepEqual(await collect(chunks('data:\n\ndata\n\ndata:\ndata:\n\n')), [
    { event: '', data: '' },
    { event: '', data: '' },
    { event: '', data: '\n' },
  ]);
});

test('正确拼接按单字节切开的 UTF-8 文本和 BOM', async () => {
  const bytes = encode(`${bom}event: 修改\ndata: 你好😀\n\n`);
  async function* split() {
    for (let i = 0; i < bytes.length; i++) yield bytes.subarray(i, i + 1);
  }
  assert.deepEqual(await collect(split()), [{ event: '修改', data: '你好😀' }]);
});

test('只移除整个流开头的 BOM，不移除 data 中的 BOM', async () => {
  assert.deepEqual(await collect(chunks(`${bom}data: first\n\ndata: ${bom}second\n\n`)), [
    { event: '', data: 'first' },
    { event: '', data: `${bom}second` },
  ]);
});

test('正确处理跨分段的 CRLF、单独 CR 和 LF', async () => {
  const body = chunks('event: update\r', '\ndata: one\r', '\ndata: two\r', '\n\r', '\ndata: three\r\rdata: four\n\n');
  assert.deepEqual(await collect(body), [
    { event: 'update', data: 'one\ntwo' },
    { event: '', data: 'three' },
    { event: '', data: 'four' },
  ]);
});

test('流在 CR 后结束时不会丢失尾帧', async () => {
  assert.deepEqual(await collect(chunks('data: tail\r')), [{ event: '', data: 'tail' }]);
});

test('缺少最终空行或最终换行的尾帧仍会产出', async () => {
  assert.deepEqual(await collect(chunks('data: one\n\nevent: tail\ndata: two')), [
    { event: '', data: 'one' },
    { event: 'tail', data: 'two' },
  ]);
  assert.deepEqual(await collect(chunks('data: one\n')), [{ event: '', data: 'one' }]);
  assert.deepEqual(await collect(chunks('event: no-data')), []);
  assert.deepEqual(await collect(chunks()), []);
});

test('尾部不完整 UTF-8 以替换字符表示，不丢弃整个事件', async () => {
  assert.deepEqual(await collect(chunks(encode('data: '), Uint8Array.of(0xe4, 0xbd))), [
    { event: '', data: '�' },
  ]);
});

test('按事件而不是整个传输分段限制字节数', async () => {
  assert.deepEqual(await collect(chunks('data: a\n\ndata: b\n\n'), { maxEventBytes: 7 }), [
    { event: '', data: 'a' },
    { event: '', data: 'b' },
  ]);
});

test('多行 data 的总字节数受到限制', async () => {
  await assert.rejects(collect(chunks('data: a\ndata: b\n\n'), { maxEventBytes: 13 }), error => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.status, 502);
    assert.equal(error.code, 'invalid_upstream_response');
    return true;
  });
});

test('事件限制以 UTF-8 字节计算，而不是字符串字符数', async () => {
  await assert.rejects(collect(chunks('data: 😀\n\n'), { maxEventBytes: 9 }), {
    status: 502,
    code: 'invalid_upstream_response',
  });
});

test('没有换行的恶意长行会提前失败并关闭输入迭代器', async () => {
  let read = 0;
  let returned = false;
  async function* source() {
    try {
      for (let i = 0; i < 100_000; i++) {
        read++;
        yield Uint8Array.of(120);
      }
    } finally {
      returned = true;
    }
  }
  await assert.rejects(collect(source(), { maxEventBytes: 128 }), { code: 'invalid_upstream_response' });
  assert.equal(read, 129);
  assert.equal(returned, true);
});

test('第一帧立即产出，不等待上游的后续帧或结束', async () => {
  let tailRead = false;
  async function* source() {
    yield encode('data: first\n\n');
    tailRead = true;
    yield encode('data: second\n\n');
  }
  const iterator = parseSSE(source());
  assert.deepEqual((await iterator.next()).value, { event: '', data: 'first' });
  assert.equal(tailRead, false);
  assert.deepEqual((await iterator.next()).value, { event: '', data: 'second' });
  assert.equal(tailRead, true);
  await iterator.return();
});

test('兼容 Web ReadableStream，正常结束后释放 reader', async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encode('data: ok\n\n'));
      controller.close();
    },
  });
  assert.deepEqual(await collect(stream), [{ event: '', data: 'ok' }]);
  assert.equal(stream.locked, false);
});

test('消费者提前结束会取消 Web reader 并释放锁', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(encode('data: one\n\ndata: two\n\n')); },
    cancel() { canceled = true; },
  });
  const iterator = parseSSE(stream);
  assert.deepEqual((await iterator.next()).value, { event: '', data: 'one' });
  assert.equal(stream.locked, true);
  await iterator.return();
  assert.equal(canceled, true);
  assert.equal(stream.locked, false);
});

test('解析失败也会取消 Web reader 并释放锁', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(encode('data: too-long\n\n')); },
    cancel() { canceled = true; },
  });
  await assert.rejects(collect(stream, { maxEventBytes: 7 }), { code: 'invalid_upstream_response' });
  assert.equal(canceled, true);
  assert.equal(stream.locked, false);
});

test('上游读取异常仍会释放 reader', async () => {
  const failure = new Error('读取中断');
  const stream = new ReadableStream({ start(controller) { controller.error(failure); } });
  await assert.rejects(collect(stream), error => error === failure);
  assert.equal(stream.locked, false);
});

test('reader 的取消异常不能覆盖原始读取异常', async () => {
  const failure = new Error('读取失败');
  let canceled = false;
  let released = false;
  const body = {
    getReader() {
      return {
        async read() { throw failure; },
        async cancel() { canceled = true; throw new Error('取消失败'); },
        releaseLock() { released = true; },
      };
    },
  };
  await assert.rejects(collect(body), error => error === failure);
  assert.equal(canceled, true);
  assert.equal(released, true);
});

test('消费者提前结束会关闭普通异步迭代器', async () => {
  let closed = false;
  async function* source() {
    try { yield encode('data: one\n\n'); } finally { closed = true; }
  }
  for await (const event of parseSSE(source())) {
    assert.equal(event.data, 'one');
    break;
  }
  assert.equal(closed, true);
});

test('拒绝非字节输入与无效的事件大小配置', async () => {
  async function* badInput() { yield 'data: not-bytes\n\n'; }
  await assert.rejects(collect(badInput()), { status: 502, code: 'invalid_upstream_response' });
  await assert.rejects(collect(null), { status: 502, code: 'invalid_upstream_response' });
  for (const maxEventBytes of [0, -1, NaN, Infinity, 1.5]) {
    await assert.rejects(collect(chunks(), { maxEventBytes }), RangeError);
  }
});

test('格式化 JSON、事件名称和结束标记', () => {
  assert.equal(formatSSE({ event: 'delta', data: { text: '你好\n世界' } }), 'event: delta\ndata: {"text":"你好\\n世界"}\n\n');
  assert.equal(formatSSE({ data: '[DONE]' }), 'data: [DONE]\n\n');
  assert.equal(formatSSE({ data: null }), 'data: null\n\n');
});

test('字符串换行不能注入额外 SSE 字段或事件', async () => {
  const frame = formatSSE({ data: 'one\r\nevent: injected\n\ndata: fake\r' });
  assert.deepEqual(await collect(chunks(frame)), [{
    event: '', data: 'one\nevent: injected\n\ndata: fake\n',
  }]);
});

test('拒绝事件名称中的换行、控制字符和非字符串值', () => {
  for (const event of ['bad\nevent', 'bad\revent', 'bad\0event', 'bad\tevent', 1, null]) {
    assert.throws(() => formatSSE({ event, data: 'x' }), { status: 400, code: 'invalid_request' });
  }
  assert.throws(() => formatSSE({}), { status: 400, code: 'invalid_request' });
});
