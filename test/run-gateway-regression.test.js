import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { startGateway } from '../server/gateway.js';
import { makeRunner } from '../server/runner.js';
import { openStore } from '../server/store.js';

test('a Run persists one terminal outcome from its CLI turn', async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'fieldwork-turn-'));
  const db = openStore(':memory:');
  const fixture = path.join(root, 'mock-codex');
  const oldBinary = process.env.CODEX_BINARY;
  const oldTimeout = process.env.RUN_TIMEOUT_SECONDS;
  process.env.CODEX_BINARY = fixture;
  process.env.RUN_TIMEOUT_SECONDS = '1';
  t.after(() => {
    if (oldBinary === undefined) delete process.env.CODEX_BINARY;
    else process.env.CODEX_BINARY = oldBinary;
    if (oldTimeout === undefined) delete process.env.RUN_TIMEOUT_SECONDS;
    else process.env.RUN_TIMEOUT_SECONDS = oldTimeout;
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  db.prepare('INSERT INTO sessions(id,title,created_at,updated_at) VALUES(?,?,?,?)').run('session', 'QA', 0, 0);
  const add = db.prepare("INSERT INTO runs(id,session_id,prompt,status,created_at) VALUES(?,'session','test','queued',?)");
  const read = db.prepare('SELECT * FROM runs WHERE id=?');
  const runner = makeRunner(db, root, { ready: true, model: 'mock-model' },
    { base: 'http://127.0.0.1', token: 'local-test-token' }, () => {});
  const completed = { type: 'turn.completed' };
  const failed = { type: 'turn.failed', error: { message: 'Final failure' } };
  const recoverable = { type: 'error', message: 'Retrying' };
  const cases = [
    { id: 'normal', events: [completed], expected: 'completed' },
    { id: 'failed', events: [failed], expected: 'failed', error: /Final failure/ },
    { id: 'late-failure', events: [completed, failed, recoverable], expected: 'failed', error: /Final failure/ },
    { id: 'failure-stays-final', events: [failed, completed], expected: 'failed', error: /Final failure/ },
    { id: 'recovered', events: [recoverable, completed], expected: 'completed' },
    { id: 'nonzero', events: [completed], code: 1, expected: 'failed', error: /状态 1/ },
    { id: 'missing-terminal', events: [], expected: 'failed', error: /未报告任务完成/ },
    { id: 'cancel', events: [completed], wait: true, expected: 'cancelled' },
    { id: 'timeout', events: [completed], wait: true, expected: 'timed_out' }
  ];

  try {
    for (const scenario of cases) {
      fs.writeFileSync(fixture, [
        '#!/bin/sh', 'cat >/dev/null',
        ...scenario.events.map(event => "printf '%s\\n' '" + JSON.stringify(event) + "'"),
        scenario.wait ? 'exec sleep 30' : 'exit ' + (scenario.code ?? 0)
      ].join('\n') + '\n', { mode: 0o700 });
      add.run(scenario.id, Date.now());
      runner.wake();
      if (scenario.id === 'cancel') runner.cancel(read.get(scenario.id));
      const deadline = Date.now() + 4000;
      while (runner.active.has(scenario.id) && Date.now() < deadline) await sleep(10);
      const run = read.get(scenario.id);
      assert.equal(run.status, scenario.expected, scenario.id);
      assert.ok(run.ended_at >= run.started_at, scenario.id);
      if (scenario.error) assert.match(run.error, scenario.error, scenario.id);
      if (scenario.expected === 'completed') assert.equal(run.error, '', scenario.id);
    }
  } finally {
    runner.shutdown();
  }
});

test('Gateway checks tool choices and preserves fragmented SSE and follow-up IDs', async t => {
  // Exercise the real HTTP handler without requiring permission to bind a port.
  let handle;
  t.mock.method(http, 'createServer', listener => {
    handle = listener;
    return Object.assign(new EventEmitter(), {
      listen: (port, host, ready) => ready(),
      address: () => ({ port: 9999 })
    });
  });
  const gateway = await startGateway({ ready: true, key: 'mock-upstream-key', base: 'https://mock.invalid/v1' });
  const sse = Buffer.from([
    'event: response.function_call_arguments.delta\r\ndata: {"item_id":"fc_1","delta":"中文"}',
    'event: response.custom_tool_call_input.delta\r\ndata: {"item_id":"ctc_1","delta":"材料"}',
    'event: response.output_item.done\r\ndata: {"item":{"type":"function_call","call_id":"call_1"}}',
    'event: response.output_item.done\r\ndata: {"item":{"type":"custom_tool_call","call_id":"call_2"}}',
    'event: response.completed\r\ndata: {"response":{"id":"resp_1"}}',
    ''
  ].join('\r\n\r\n'));
  const forwarded = [];
  const chunkEnd = sse.indexOf(Buffer.from('中文')) + 1;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://mock.invalid/v1/responses');
    forwarded.push(JSON.parse(options.body));
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(sse.subarray(0, chunkEnd));
        for (let i = chunkEnd; i < sse.length; i += 7) controller.enqueue(sse.subarray(i, i + 7));
        controller.close();
      }
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });

  async function exchange(payload) {
    const req = {
      method: 'POST', url: '/responses', headers: { authorization: 'Bearer ' + gateway.token },
      async *iterator() { yield Buffer.from(JSON.stringify(payload)); }
    };
    const chunks = [];
    const res = new Writable({ write(chunk, encoding, next) { chunks.push(chunk); next(); } });
    res.writeHead = (status, headers) => {
      res.statusCode = status;
      res.contentType = headers['Content-Type'];
      return res;
    };
    const closed = once(res, 'close');
    await handle(req, res);
    await closed;
    return { status: res.statusCode, contentType: res.contentType, body: Buffer.concat(chunks) };
  }

  const fn = { type: 'function', name: 'lookup' };
  const custom = { type: 'custom', name: 'edit' };
  const hosted = { type: 'web_search' };
  const retained = [{ ...fn, parameters: { type: 'object' } }, custom];
  const tools = [{ ...retained[0], defer_loading: true }, custom, hosted];
  for (const tool_choice of ['auto', 'none', 'required', fn, custom,
    { type: 'allowed_tools', mode: 'auto', tools: [fn, custom] },
    { type: 'allowed_tools', mode: 'required', tools: [custom] }]) {
    const payload = { stream: true, tools, tool_choice, instructions: '保留上下文', input: [{ role: 'user', content: '分析材料' }] };
    const response = await exchange(payload);
    assert.equal(response.status, 200);
    assert.equal(response.contentType, 'text/event-stream');
    assert.deepEqual(response.body, sse);
    assert.deepEqual(forwarded.at(-1), { ...payload, tools: retained });
  }
  for (const [definitions, tool_choice] of [
    [tools, hosted],
    [tools, { type: 'custom', name: fn.name }],
    [undefined, fn],
    [[hosted], 'required'],
    [tools, { type: 'allowed_tools', mode: 'auto', tools: [fn, hosted] }],
    [tools, { type: 'allowed_tools', mode: 'required', tools: [] }]
  ]) {
    const count = forwarded.length;
    const response = await exchange({ tools: definitions, tool_choice });
    assert.equal(response.status, 400);
    assert.match(response.contentType, /^application\/json/);
    assert.equal(JSON.parse(response.body).error.param, 'tool_choice');
    assert.equal(forwarded.length, count);
  }
  const followUp = { stream: true, previous_response_id: 'resp_1', input: [
    { type: 'function_call_output', call_id: 'call_1', output: '结果' },
    { type: 'custom_tool_call_output', call_id: 'call_2', output: '完成' }
  ] };
  assert.equal((await exchange(followUp)).status, 200);
  assert.deepEqual(forwarded.at(-1), followUp);
});
