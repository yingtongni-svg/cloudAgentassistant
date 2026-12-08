import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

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

function toolChoiceError(choice, tools = []) {
  if (choice == null || choice === 'auto' || choice === 'none') return;
  if (choice === 'required') {
    if (tools.length === 0) return 'tool_choice=required，但网关过滤后没有可调用的工具。';
    return;
  }

  const isAvailable = selected => typeof selected?.name === 'string' && selected.name.length > 0 &&
    tools.some(tool => tool.type === selected.type && tool.name === selected.name);
  if (choice.type === 'allowed_tools') {
    if (!Array.isArray(choice.tools) || !['auto', 'required'].includes(choice.mode)) {
      return 'tool_choice.allowed_tools 需要指定有效的 mode 和 tools 列表。';
    }
    if (choice.mode === 'required' && choice.tools.length === 0) {
      return 'tool_choice.allowed_tools 使用 required 时至少需要一个可调用的工具。';
    }
    if (!choice.tools.every(isAvailable)) {
      return 'tool_choice.allowed_tools 包含网关过滤后不可用的工具。';
    }
    return;
  }

  if (!isAvailable(choice)) return 'tool_choice 指定的工具在网关过滤后不可用。';
}

function requestQueue(limit) {
  const waiting = [];
  let active = 0;
  let resumeAt = 0;
  let timer;
  function dispatch() {
    clearTimeout(timer);
    if (!waiting.length || active >= limit) return;
    const delay = resumeAt - Date.now();
    if (delay > 0) {
      timer = setTimeout(dispatch, Math.min(delay, 2 ** 31 - 1));
      return;
    }
    while (waiting.length && active < limit) {
      active++;
      waiting.shift()(() => {
        active--;
        dispatch();
      });
    }
  }
  function acquire(signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      function start(release) {
        signal.removeEventListener('abort', abort);
        resolve(release);
      }
      function abort() {
        waiting.splice(waiting.indexOf(start), 1);
        reject(signal.reason);
        dispatch();
      }
      waiting.push(start);
      signal.addEventListener('abort', abort, { once: true });
      dispatch();
    });
  }
  function pause(delay) {
    resumeAt = Math.max(resumeAt, Date.now() + delay);
    dispatch();
  }
  return { acquire, pause };
}

function retryDelay(header, attempt) {
  if (header !== null) {
    const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (Number.isFinite(delay)) return Math.max(0, delay);
  }
  return 1000 * 2 ** attempt;
}

export async function startGateway(settings) {
  if (!settings.ready) return null;
  const maxRequests = Number(process.env.MAX_MODEL_REQUESTS || 1);
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 5) {
    throw new Error('MAX_MODEL_REQUESTS 必须是 1 至 5 的整数。');
  }
  const queue = requestQueue(maxRequests);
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
      const adapted = adapt(payload);
      const invalidChoice = toolChoiceError(adapted.tool_choice, Array.isArray(adapted.tools) ? adapted.tools : []);
      if (invalidChoice) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: {
          message: invalidChoice, type: 'invalid_request_error', param: 'tool_choice'
        } }));
        return;
      }
      const body = JSON.stringify(adapted);
      for (let attempt = 0; attempt <= 5; attempt++) {
        const release = await queue.acquire(abort.signal);
        try {
          const response = await fetch(settings.base + '/responses', {
            method: 'POST', redirect: 'manual', signal: abort.signal,
            headers: { Authorization: 'Bearer ' + settings.key, 'Content-Type': 'application/json',
              Accept: 'text/event-stream' },
            body
          });
          if (response.status === 429) {
            queue.pause(retryDelay(response.headers.get('Retry-After'), attempt));
            if (attempt < 5) {
              await response.body?.cancel();
              continue;
            }
          }
          res.writeHead(response.status, { 'Content-Type': response.headers.get('Content-Type') || 'application/json; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform' });
          if (!response.body) res.end();
          else await pipeline(Readable.fromWeb(response.body), res);
          break;
        } finally {
          release();
        }
      }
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
