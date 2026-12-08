import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureWorkspace, inputName, listFiles, openFile, saveInput } from '../server/files.js';
import { startGateway } from '../server/gateway.js';

test('material and artifact access checks', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'fieldwork-files-')));
  try {
    const name = inputName('销售.csv');
    assert.throws(() => inputName('../outside.csv'));
    assert.throws(() => inputName('dir\\file.csv'));
    for (const folder of ['one', 'two']) ensureWorkspace(path.join(root, folder));
    const first = path.join(root, 'one');
    const second = path.join(root, 'two');
    saveInput(first, name, 'n\n1');
    saveInput(first, name, 'n\n2');
    assert.deepEqual(listFiles(first, 'inputs').map(file => file.path), [name]);
    assert.deepEqual(listFiles(second, 'inputs'), []);
    const file = openFile(first, 'inputs', name);
    assert.equal(fs.readFileSync(file.fd, 'utf8'), 'n\n2');
    fs.closeSync(file.fd);
    fs.symlinkSync(path.join(first, 'inputs', name), path.join(second, 'outputs', 'link.csv'));
    fs.linkSync(path.join(first, 'inputs', name), path.join(second, 'outputs', 'hard.csv'));
    assert.deepEqual(listFiles(second, 'outputs'), []);
    assert.equal(openFile(second, 'outputs', '../inputs/' + name), null);
    assert.equal(openFile(second, 'outputs', 'link.csv'), null);
    assert.equal(openFile(second, 'outputs', 'hard.csv'), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('five concurrent sessions, FIFO queue, cancellation, uploads, and restart recovery', { timeout: 20000 }, async () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'fieldwork-api-'));
  const fixture = path.join(root, 'fixture');
  // Test double covers lifecycle edge cases with deterministic long-running turns.
  fs.writeFileSync(fixture, '#!/bin/sh\ncat >/dev/null\nsleep 60\n', { mode: 0o700 });
  let app;
  let stopped;
  let origin;
  async function launch() {
    app = spawn(process.execPath, ['server/index.js'], {
      env: { PATH: process.env.PATH, DATA_DIR: root, PORT: '0', CODEX_BINARY: fixture,
        MODEL_API_KEY: 'test-sentinel', MODEL_ID: 'fixture', RUN_TIMEOUT_SECONDS: '15' },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    stopped = once(app, 'exit');
    const port = await Promise.race([
      once(app.stdout, 'data').then(([line]) => String(line).match(/port (\d+)/)[1]),
      stopped.then(([code]) => { throw new Error('Server exited early ' + code); })
    ]);
    origin = 'http://127.0.0.1:' + port;
  }
  async function call(route, method = 'GET', body, type = 'application/json', headers = {}) {
    const response = await fetch(origin + route, { method, headers: { ...headers, ...(body !== undefined ? { 'Content-Type': type } : {}) },
      body: body === undefined || type !== 'application/json' ? body : JSON.stringify(body) });
    const data = response.headers.get('Content-Type').includes('application/json') ? await response.json() : await response.text();
    return [response.status, data];
  }
  const sessionPath = id => '/api/sessions/' + id;
  async function last(id) {
    const [, session] = await call(sessionPath(id));
    return session.runs.at(-1);
  }
  async function state(id, status) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const run = await last(id);
      if (run.status === status) return run;
      await sleep(50);
    }
    assert.equal((await last(id)).status, status);
  }

  try {
    await launch();
    const ids = [];
    assert.equal((await call('/api/health'))[1].maxConcurrent, 5);
    for (let number = 1; number <= 7; number++) {
      const title = 'Session ' + number;
      const [status, result] = await call('/api/sessions', 'POST', { title });
      assert.equal(status, 201);
      ids.push(result.id);
    }
    const [a, b, c, d, e, f, g] = ids;
    assert.equal((await call(sessionPath(a) + '/files?name=data.txt', 'PUT', 'source', 'application/octet-stream'))[0], 201);
    const links = '/files?group=inputs&path=data.txt&preview=1';
    assert.deepEqual(await call(sessionPath(a) + links), [200, 'source']);
    assert.equal((await call(sessionPath(b) + links))[0], 404);
    assert.equal((await call('/api/sessions', 'POST', {}, 'application/json', { Origin: 'https://other.test' }))[0], 403);
    for (const id of ids) assert.equal((await call(sessionPath(id) + '/runs', 'POST', { prompt: 'hold' }))[0], 202);
    for (const id of [a, b, c, d, e]) await state(id, 'running');
    await state(f, 'queued');
    await state(g, 'queued');
    assert.equal((await call(sessionPath(a) + '/runs', 'POST', { prompt: 'duplicate' }))[0], 409);
    assert.equal((await call(sessionPath(a) + '/cancel', 'POST', { run: (await last(a)).id }))[0], 202);
    await state(a, 'cancelled');
    await state(f, 'running');
    await state(g, 'queued');
    app.kill('SIGTERM');
    await stopped;
    await launch();
    for (const id of [b, c, d, e, f]) await state(id, 'interrupted');
    await state(g, 'running');
    assert.deepEqual(await call(sessionPath(a) + links), [200, 'source']);
  } finally {
    if (app?.exitCode === null) {
      app.kill('SIGTERM');
      await stopped;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('gateway authenticates CLI, retries HTTP 429, and streams supported tools', async () => {
  let received;
  let requests = 0;
  const stream = 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
  const upstream = http.createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    received = { authorization: req.headers.authorization, path: req.url,
      payload: JSON.parse(Buffer.concat(parts)) };
    if (++requests === 1) {
      res.writeHead(429, { 'Retry-After': '0' }).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(stream);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const gateway = await startGateway({ ready: true, key: 'upstream-only', base: 'http://127.0.0.1:' + upstream.address().port + '/v1' });
  try {
    const url = gateway.base + '/responses';
    const payload = { stream: true, tools: [
      { type: 'tool_search' }, { type: 'namespace', name: 'hosted' },
      { type: 'function', name: 'shell', defer_loading: true }, { type: 'custom', name: 'patch' }
    ] };
    const denied = await fetch(url, { method: 'POST', body: JSON.stringify(payload) });
    assert.equal(denied.status, 404);
    assert.equal(received, undefined);
    const response = await fetch(url, { method: 'POST', body: JSON.stringify(payload),
      headers: { Authorization: 'Bearer ' + gateway.token } });
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(await response.text(), stream);
    assert.equal(requests, 2);
    assert.deepEqual(received, { authorization: 'Bearer upstream-only', path: '/v1/responses',
      payload: { stream: true, tools: [{ type: 'function', name: 'shell' }, { type: 'custom', name: 'patch' }] } });
  } finally {
    gateway.close();
    upstream.close();
  }
});
