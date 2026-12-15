// Loaded only by isolated test processes. Keep real localhost requests for
// the SDK/server integration and never forward a request to a cloud host.
const localFetch = globalThis.fetch;
const catalogs = new Map([
  ['https://api.groq.com/openai/v1/models', ['org/demo', 'org/first', 'org/new', 'org/second', 'root', 'shell', 'stay']],
  ['https://generativelanguage.googleapis.com/v1beta/openai/models', ['stable', 'm']],
]);

globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.href === 'http://127.0.0.1:1/v1/models' && init.method === 'GET') return Response.json({ data: [{ id: 'm', free: true }] });
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1') return localFetch(input, init);
  const models = catalogs.get(url.href);
  if (!models || (init?.method ?? input.method ?? 'GET') !== 'GET') throw new Error('unexpected upstream request');
  return Response.json({ data: models.map(id => ({ id, free: true })) });
};
