import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = process.env.WORKSPACE_URL || 'http://127.0.0.1:4173';
const sample = new URL('../web/sample.csv', import.meta.url);
const evidencePath = process.env.EVIDENCE_PATH;
const checks = [];
const sequence = [];
const endpoint = id => '/api/sessions/' + id;

async function request(route, { method = 'GET', json, file, text, status = 200 } = {}) {
  const headers = {};
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  if (file !== undefined) {
    headers['Content-Type'] = 'application/octet-stream';
    body = file;
  }
  const response = await fetch(origin + route, { method, headers, body });
  const contents = await response.text();
  assert.equal(response.status, status, route + ' · ' + contents.slice(0, 400));
  return text ? contents : JSON.parse(contents);
}

async function newSession(title) {
  return request('/api/sessions', { method: 'POST', json: { title }, status: 201 });
}
async function submit(session, prompt) {
  const receipt = await request(endpoint(session.id) + '/runs', { method: 'POST', json: { prompt }, status: 202 });
  return { session, id: receipt.id };
}
async function apply({ session, id }) {
  let previous = '';
  for (let attempts = 0; attempts < 650; attempts++) {
    const state = await request(endpoint(session.id));
    const run = state.runs.find(entry => entry.id === id);
    if (!run) throw new Error('Run disappeared: ' + id);
    const current = run.status + ' · events ' + run.events.length;
    if (current !== previous) {
      console.log(session.title + ' · ' + current);
      previous = current;
    }
    if (run.status === 'completed') {
      const commands = run.events.filter(entry => entry.kind === 'command').length;
      const results = run.events.filter(entry => entry.kind === 'result').map(entry => entry.text.split('\n')[0]);
      assert(commands > 0 && results.includes('退出码 0'), 'Missing successful real command in ' + session.title);
      sequence.push({
        session: session.title, run: id, seconds: Math.round((run.ended_at - run.started_at) / 1000),
        commands, results,
        outputs: state.outputs.map(file => file.path), answer: run.answer
      });
      return { state, run };
    }
    if (!['queued', 'running'].includes(run.status)) throw new Error(session.title + ' · ' + run.status + ' · ' + run.error);
    await sleep(1000);
  }
  throw new Error('Waited too long for ' + session.title);
}
async function artifact(session, filename, preview = true, status = 200) {
  const query = new URLSearchParams({ group: 'outputs', path: filename });
  if (preview) query.set('preview', '1');
  return request(endpoint(session.id) + '/files?' + query, { text: true, status });
}

async function main() {
  const health = await request('/api/health');
  assert.equal(health.configured, true, 'Set the exam API key and model first');
  const code = await newSession('演示 · CSV 汇总工具');
  const office = await newSession('演示 · 销售周报');
  const upload = await request(endpoint(office.id) + '/files?name=sales.csv', { method: 'PUT', file: await fs.readFile(sample), status: 201 });
  assert.equal(upload.name, 'sales.csv');
  const codeFirst = await submit(code, [
    '请用 Python 标准库开发一个 CSV 营收汇总命令行工具。',
    '文件路径为 outputs/summarize.py。参数是 CSV 路径和可选的 --top，按 region 汇总 revenue，按营收从高到低输出。',
    '创建 outputs/example.csv 和 outputs/README.md。在容器里真实运行正常用例和无效 --top 用例，汇报退出码和实际输出。'
  ].join('\n'));
  const workFirst = await submit(office, [
    '使用 inputs/sales.csv 整理中文销售周报。请运行本地脚本计算总订单、营收、按地区营收、整体退货率。',
    '指出一条退货率偏高的记录和两条可执行建议。将完整报告保存到 outputs/weekly-report.md。'
  ].join('\n'));
  const afterSubmit = await request('/api/sessions');
  assert(afterSubmit.some(row => row.id === code.id) && afterSubmit.some(row => row.id === office.id));
  checks.push('创建两个会话并在提交两项任务后重新加载会话列表');
  await Promise.all([apply(codeFirst), apply(workFirst)]);
  const initialCode = await artifact(code, 'summarize.py');
  assert(initialCode.includes('csv'));
  const report = await artifact(office, 'weekly-report.md');
  assert.match(report, /34[,， ]?500/);
  assert.match(report, /165/);
  assert.equal(await artifact(office, 'weekly-report.md', false), report);
  const iso = await request(endpoint(code.id));
  assert.equal(iso.inputs.length, 0);
  await artifact(code, 'weekly-report.md', true, 404);
  checks.push('代码可预览，周报可预览和下载，材料与成果按会话分开呈现');
  const codeNext = await submit(code, '在上一轮的工具上增加 --json 参数，输出合法 JSON。保留已有功能及命名，更新用法并实际运行 JSON 用例。');
  const workNext = await submit(office, '在上一轮报告末尾补一个「下周跟进」小节，写两项行动及负责人角色。保留已经算好的数据。');
  await Promise.all([apply(codeNext), apply(workNext)]);
  const updatedCode = await artifact(code, 'summarize.py');
  const updatedReport = await artifact(office, 'weekly-report.md');
  assert(updatedCode.includes('--json') && updatedCode !== initialCode);
  assert.match(updatedReport, /下周跟进/);
  assert.match(updatedReport, /34[,， ]?500/);
  checks.push('两个会话分别追问并修改原有成果，代码新增 JSON 输出，周报保留数据并补充行动');
  checks.push('所有轮次通过真实 Codex CLI 执行，并保留实际执行记录');
  const result = { model: health.model, origin, sessions: { code: code.id, office: office.id }, checks, runs: sequence };
  if (evidencePath) await fs.writeFile(evidencePath, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
