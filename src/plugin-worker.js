import { openAdapter } from './plugin-adapter.js';

// Only IPC carries protocol messages. Plugin stdout/stderr never become part
// of an API response, and auth objects are never returned to the gateway.
let adapter;
const active = new Map();

async function dispatch({ id, op, data }) {
  if (op === 'init') {
    adapter = await openAdapter(data);
    return adapter.manifest;
  }
  if (op === 'request') {
    const stream = { abort: new AbortController() };
    active.set(id, stream);
    try {
      const res = await adapter.request(data, stream.abort.signal);
      if (!res.body || stream.abort.signal.aborted) {
        await res.body?.cancel();
        active.delete(id);
      } else stream.reader = res.body.getReader();
      return { status: res.status, type: res.headers.get('content-type'), retry: res.headers.get('retry-after'), body: !!stream.reader };
    } catch (e) { active.delete(id); throw e; }
  }
  if (op === 'read') {
    const stream = active.get(data);
    try {
      const { done, value } = await stream.reader.read();
      if (done) { active.delete(data); return null; }
      return Buffer.from(value).toString('base64');
    } catch (e) { active.delete(data); throw e; }
  }
  if (['catalog', 'authorize', 'begin', 'finish', 'usage'].includes(op)) return adapter[op](data);
  throw new Error('unknown command');
}

process.on('message', async (msg) => {
  if (msg.op === 'cancel') {
    const stream = active.get(msg.id);
    active.delete(msg.id);
    stream?.abort.abort();
    await stream?.reader?.cancel().catch(() => {});
    return;
  }
  try {
    const result = await dispatch(msg);
    if (process.connected) process.send({ id: msg.id, result });
  } catch {
    if (process.connected) process.send({ id: msg.id, error: true });
  }
});
process.on('disconnect', () => process.exit(0));
