import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable, pipeline } from 'node:stream';

const clientTypes = new Set(['function', 'custom']);
const MAX_REQUEST = 16 * 1024 * 1024;

function adapt(payload) {
  if (!Array.isArray(payload.tools)) return payload;
  const tools = payload.tools.filter(tool => clientTypes.has(tool.type)).map(tool => {
    const { defer_loading: _defer, ...supported } = tool;
    return supported;
  });
  return { ...payload, tools };
}

export async function startGateway(settings) {
  if (!settings.ready) return null;
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const gateway = http.createServer(async (req, res) => {
    const supplied = Buffer.from(req.headers.authorization || '');
    if (req.method !== 'POST' || req.url !== '/responses' ||
        supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(404).end();
      return;
    }
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > MAX_REQUEST) {
          req.resume();
          res.writeHead(413).end('Model request too large');
          return;
        }
        chunks.push(chunk);
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const response = await fetch(settings.base + '/responses', {
        method: 'POST', redirect: 'manual', signal: abort.signal,
        headers: { Authorization: 'Bearer ' + settings.key, 'Content-Type': 'application/json',
          Accept: 'text/event-stream' },
        body: JSON.stringify(adapt(payload))
      });
      res.writeHead(response.status, { 'Content-Type': response.headers.get('Content-Type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform' });
      if (!response.body) res.end();
      else pipeline(Readable.fromWeb(response.body), res, () => {});
    } catch {
      if (abort.signal.aborted) return;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '模型网关连接失败或响应中断，请检查服务端配置。' } }));
      } else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(0, '127.0.0.1', resolve);
  });
  return { base: 'http://127.0.0.1:' + gateway.address().port, token, close: () => gateway.close() };
}
