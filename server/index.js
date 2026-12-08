import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream';
import { openStore } from './store.js';
import { ensureWorkspace, inputName, listFiles, MAX_UPLOAD, openFile, saveInput, workspace } from './files.js';
import { makeRunner, modelSettings } from './runner.js';
import { startGateway } from './gateway.js';

const settings = modelSettings();
const gateway = await startGateway(settings);
const location = path.resolve(process.env.DATA_DIR || '.data');
fs.mkdirSync(location, { recursive: true, mode: 0o700 });
const root = fs.realpathSync(location);
const db = openStore(path.join(root, 'workspace.sqlite'));
const web = fileURLToPath(new URL('../web/', import.meta.url));
const clients = new Set();
function notify(session, event = 'change') {
  for (const client of clients) {
    client.write('event: ' + event + '\ndata: ' + JSON.stringify({ session }) + '\n\n');
    if (client.writableLength > 65536) client.destroy();
  }
}
const runner = makeRunner(db, root, settings, gateway, notify);

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/mark.svg': ['mark.svg', 'image/svg+xml'],
  '/sample.csv': ['sample.csv', 'text/csv; charset=utf-8']
};

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function read(req, max) {
  if (Number(req.headers['content-length']) > max) {
    req.resume();
    fail(413, '内容超出大小上限。');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > max) {
      req.resume();
      fail(413, '内容超出大小上限。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function json(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, '请使用 JSON 请求。');
  const body = await read(req, 65536);
  try { return JSON.parse(body.toString('utf8')); } catch { fail(400, '请求格式不正确。'); }
}

const singleSession = db.prepare(`SELECT id, title, created_at, updated_at FROM sessions WHERE id=?`);
const sessionRuns = db.prepare('SELECT * FROM runs WHERE session_id=? ORDER BY created_at,rowid');
const runEvents = db.prepare('SELECT id,at,kind,text FROM events WHERE run_id=? ORDER BY id');
const activeRun = db.prepare("SELECT * FROM runs WHERE session_id=? AND status IN ('queued','running')");

function ensureOrigin(req) {
  const host = req.headers.host;
  const allowed = process.env.ALLOWED_HOSTS?.split(',').map(value => value.trim()) || ['localhost', '127.0.0.1', '[::1]'];
  const hostname = new URL('http://' + host).hostname;
  if (!allowed.includes(hostname) || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    fail(403, '请求来源不受支持。');
  }
  const origin = req.headers.origin;
  if (origin && new URL(origin).host !== host) fail(403, '请求来源不受支持。');
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    const method = req.method;
    ensureOrigin(req);
    if (method === 'GET' && assets[route]) {
      const [file, contentType] = assets[route];
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
      res.end(fs.readFileSync(path.join(web, file)));
      return;
    }
    if (route === '/api/health' && method === 'GET') {
      send(res, 200, { ok: true, configured: settings.ready, model: settings.model || null, engine: 'Codex CLI', maxConcurrent: runner.maxConcurrent });
      return;
    }
    if (route === '/api/events' && method === 'GET') {
      if (clients.size >= 32) fail(503, '当前连接过多，请稍后再试。');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      res.on('close', () => clients.delete(res));
      return;
    }
    if (route === '/api/sessions' && method === 'GET') {
      send(res, 200, db.prepare(`SELECT s.id, s.title, s.created_at, s.updated_at,
        (SELECT status FROM runs WHERE session_id=s.id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS status
        FROM sessions s ORDER BY updated_at DESC, created_at DESC`).all());
      return;
    }
    if (route === '/api/sessions' && method === 'POST') {
      const body = await json(req);
      const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 100) : '';
      const id = randomUUID();
      const now = Date.now();
      ensureWorkspace(workspace(root, id));
      db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?,?,?,?)')
        .run(id, title || '新会话', now, now);
      send(res, 201, singleSession.get(id));
      notify(id);
      return;
    }
    const match = route.match(/^\/api\/sessions\/([0-9a-f-]{36})(?:\/(runs|cancel|files))?$/);
    if (!match) fail(404, '找不到这个页面。');
    const [, id, action] = match;
    const session = singleSession.get(id);
    if (!session) fail(404, '找不到这个会话。');
    const dir = workspace(root, id);

    if (!action && method === 'GET') {
      const runs = sessionRuns.all(id).map(run => ({ ...run, events: runEvents.all(run.id) }));
      send(res, 200, { ...session, runs, inputs: listFiles(dir, 'inputs'), outputs: listFiles(dir, 'outputs') });
      return;
    }
    if (!action && method === 'PATCH') {
      const body = await json(req);
      const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 100) : '';
      if (!title) fail(400, '请输入会话名称。');
      db.prepare('UPDATE sessions SET title=? WHERE id=?').run(title, id);
      send(res, 200, singleSession.get(id));
      notify(id);
      return;
    }
    if (action === 'runs' && method === 'POST') {
      const body = await json(req);
      const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt || prompt.length > 16000) fail(400, '请输入 1 至 16,000 字的任务。');
      if (!settings.ready) fail(503, '请先在服务端配置 MODEL_API_KEY 和 MODEL_ID，再重启服务。');
      if (activeRun.get(id)) fail(409, '这个会话已有任务正在执行或排队。');
      const run = randomUUID();
      const now = Date.now();
      db.exec('BEGIN');
      try {
        db.prepare("INSERT INTO runs(id,session_id,prompt,status,created_at) VALUES(?,?,?,'queued',?)").run(run, id, prompt, now);
        const title = session.title === '新会话' ? prompt.replace(/\s+/g, ' ').slice(0, 32) : session.title;
        db.prepare('UPDATE sessions SET title=?,updated_at=? WHERE id=?').run(title, now, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      send(res, 202, { id: run });
      notify(id);
      runner.wake();
      return;
    }
    if (action === 'cancel' && method === 'POST') {
      const body = await json(req);
      const pending = activeRun.get(id);
      if (!pending || body?.run !== pending.id) fail(409, '任务已结束。');
      runner.cancel(pending);
      send(res, 202, { ok: true });
      return;
    }
    if (action === 'files' && method === 'PUT') {
      const name = inputName(url.searchParams.get('name'));
      if (req.headers['content-type'] !== 'application/octet-stream') fail(415, '请以文件形式上传。');
      const data = await read(req, MAX_UPLOAD);
      if (activeRun.get(id)) fail(409, '任务执行时暂缓上传，完成后可以继续添加材料。');
      const entries = listFiles(dir, 'inputs');
      if (entries.length >= 40 && !entries.some(file => file.path === name)) fail(413, '每个会话最多上传 40 份材料。');
      saveInput(dir, name, data);
      send(res, 201, { name, size: data.length });
      notify(id);
      return;
    }
    if (action === 'files' && method === 'GET') {
      const file = openFile(dir, url.searchParams.get('group'), url.searchParams.get('path'));
      if (!file) fail(404, '文件不存在或路径不可用。');
      if (url.searchParams.get('preview') === '1') {
        try {
          if (!file.previewable) fail(415, '此文件类型或大小无法在线预览。');
          const bytes = Buffer.alloc(file.size);
          const readBytes = fs.readSync(file.fd, bytes, 0, bytes.length, 0);
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(bytes.subarray(0, readBytes));
        } finally { fs.closeSync(file.fd); }
        return;
      }
      const encoded = encodeURIComponent(file.name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encoded });
      pipeline(fs.createReadStream(null, { fd: file.fd }), res, () => {});
      return;
    }
    fail(405, '此操作不受支持。');
  } catch (error) {
    if (!error.status) console.error('Request failed:', error.code || error.message);
    if (!res.headersSent) send(res, error.status || 500, { error: error.status ? error.message : '服务暂时无法完成请求。' });
    else res.destroy();
  }
});

const heartbeat = setInterval(() => {
  for (const client of clients) client.write(': heartbeat\n\n');
}, 15000);
heartbeat.unref();
server.requestTimeout = 60000;
server.listen(Number(process.env.PORT || 4173), process.env.HOST || '127.0.0.1', () => {
  console.log('Fieldwork listening on port ' + server.address().port + (settings.ready ? ' (model configured)' : ' (model setup required)'));
  runner.wake();
});

function shutdown() {
  runner.shutdown();
  for (const client of clients) client.end();
  server.close();
  const deadline = Date.now() + 9000;
  const drain = setInterval(() => {
    if (runner.active.size && Date.now() < deadline) return;
    clearInterval(drain);
    gateway?.close();
    db.close();
    process.exit(0);
  }, 50);
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
