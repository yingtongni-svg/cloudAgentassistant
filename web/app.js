const byId = id => document.getElementById(id);
const prompt = byId('prompt');
const turns = byId('turns');
const scroll = byId('scroll');
const picker = byId('picker');
const preview = byId('preview');
const renameDialog = byId('rename-dialog');

const paths = {
  plus: 'M12 5v14M5 12h14',
  menu: 'M4 6h16M4 12h16M4 18h16',
  box: 'M4 7h16v13H4zM3 4h18v3H3zM10 11h4',
  edit: 'm14 5 5 5M4 20l4-1 12-12-4-4L4 15z',
  terminal: 'm5 6 5 6-5 6M13 17h6',
  chart: 'M4 4v15h16M8 15v-4m5 4V8m5 7V5',
  diagonal: 'M6 18 18 6M9 6h9v9',
  clip: 'm8 13 6-6a3 3 0 0 1 4 4l-8 8a5 5 0 0 1-7-7l9-9M7 15l7-7',
  stop: 'M6 6h12v12H6z',
  up: 'M12 19V5m-6 6 6-6 6 6',
  folder: 'M3 6h7l2 3h9v10H3z',
  download: 'M12 4v11m-4-4 4 4 4-4M5 17v3h14v-3',
  close: 'm6 6 12 12m0-12L6 18',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4m-9 5h6m-6 4h6',
  message: 'M4 5h16v11H9l-5 4z'
};
function drawIcon(node, name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(svg.namespaceURI, 'path');
  line.setAttribute('d', paths[name]);
  svg.append(line);
  node.append(svg);
  return node;
}
function el(tag, css, text) {
  const element = document.createElement(tag);
  if (css) element.className = css;
  if (text !== undefined) element.textContent = text;
  return element;
}
const icon = name => drawIcon(el('span', 'icon'), name);
for (const node of document.querySelectorAll('[data-icon]')) drawIcon(node, node.dataset.icon);

const statusNames = {
  queued: '排队中', running: '执行中', completed: '已完成', failed: '执行失败',
  cancelled: '已停止', timed_out: '执行超时', interrupted: '已中断'
};
const eventNames = { command: '执行命令', result: '命令结果', agent: '助手进展', file: '修改文件', status: '状态' };
const examples = {
  code: '请用 Python 标准库开发一个 CSV 汇总命令行工具，按 region 汇总 revenue，并支持 --top 选项。把脚本、样例 CSV 和用法说明放到 outputs/。运行至少一条正常用例和一条输入校验用例，报告结果。',
  work: '请分析我上传的销售 CSV，计算总订单、营收、退货率以及按地区的营收。检查高退货率记录，说明口径，提出两条下周行动建议。将中文周报保存为 outputs/销售周报.md。'
};
const drafts = new Map();
const progressOpen = new Map();
let selected = null;
let detail = null;
let list = [];
let configured = false;
let sending = false;
let uploading = false;
let selectRevision = 0;
let detailRevision = 0;
let listRevision = 0;
let previewRevision = 0;
let lastDetailSignature = '';
let toastTimer;
let refreshTimer;

const endpoint = (id, suffix = '') => '/api/sessions/' + id + suffix;
const isActive = run => ['running', 'queued'].includes(run?.status);
const latestRun = () => detail?.runs.at(-1);
const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

async function request(url, options = {}) {
  const headers = {};
  let body;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  } else if (options.file !== undefined) {
    headers['Content-Type'] = 'application/octet-stream';
    body = options.file;
  }
  const result = await fetch(url, { method: options.method || 'GET', body, headers, cache: 'no-store' });
  if (!result.ok) {
    const failed = await result.json().catch(() => ({}));
    throw new Error(failed.error || '请求失败，请稍后重试。');
  }
  return options.asText ? result.text() : result.json();
}

function toast(text) {
  clearTimeout(toastTimer);
  byId('toast').textContent = text;
  byId('toast').hidden = false;
  toastTimer = setTimeout(() => { byId('toast').hidden = true; }, 4500);
}

function updateControls() {
  const busy = isActive(latestRun()) || sending;
  byId('send').disabled = !configured || busy || uploading || !prompt.value.trim();
  byId('attach').disabled = busy || uploading;
  byId('upload').disabled = busy || uploading;
  byId('stop').hidden = !isActive(latestRun());
  byId('rename').hidden = !selected;
}

function renderSessions() {
  const container = byId('sessions');
  byId('session-count').textContent = list.length || '';
  if (!list.length) {
    container.replaceChildren(el('p', 'nav-empty', '还没有会话'));
    return;
  }
  const focused = document.activeElement?.dataset.session;
  container.replaceChildren(...list.map(session => {
    const button = el('button', 'session');
    button.type = 'button';
    button.title = session.title;
    button.dataset.session = session.id;
    if (session.id === selected) button.setAttribute('aria-current', 'true');
    button.append(icon('message'), el('span', 'session-title', session.title));
    if (session.status) {
      const dot = el('span', 'dot ' + (statusNames[session.status] && session.status !== 'completed' && !isActive(session) ? 'failed' : session.status));
      dot.setAttribute('aria-label', statusNames[session.status]);
      button.append(dot);
    }
    button.addEventListener('click', () => select(session.id).catch(error => toast(error.message)));
    return button;
  }));
  if (focused) [...container.children].find(button => button.dataset.session === focused)?.focus();
}

function textInline(node, source) {
  for (const part of source.split(/(`[^`]+\`|\*\*[^*]+\*\*)/g)) {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) node.append(el('code', '', part.slice(1, -1)));
    else if (part.startsWith('**') && part.endsWith('**') && part.length > 4) node.append(el('strong', '', part.slice(2, -2)));
    else node.append(document.createTextNode(part));
  }
  return node;
}

function renderAnswer(source) {
  const wrapper = el('div', 'agent-content');
  for (const [index, block] of source.split('```').entries()) {
    if (index % 2 === 1) {
      wrapper.append(el('pre', '', block.replace(/^[\w+-]*\n/, '').trimEnd()));
      continue;
    }
    for (const section of block.trim().split(/\n\s*\n/)) {
      if (!section) continue;
      const lines = section.split('\n');
      if (lines.every(line => /^[-*] /.test(line))) {
        const bullet = el('ul');
        bullet.append(...lines.map(line => textInline(el('li'), line.slice(2))));
        wrapper.append(bullet);
      } else {
        const heading = section.match(/^#{1,6}\s+([^\n]+)$/);
        wrapper.append(heading ? textInline(el('h3'), heading[1]) : textInline(el('p'), section));
      }
    }
  }
  return wrapper;
}

function renderTurn(run) {
  const article = el('article', 'turn');
  article.append(el('div', 'user-block', run.prompt));
  const card = el('div', 'agent-card');
  const head = el('div', 'agent-head');
  const logo = el('img');
  logo.src = '/mark.svg';
  logo.alt = '';
  const state = el('span', 'status ' + run.status);
  state.append(el('span', 'dot ' + (isActive(run) ? run.status : run.status === 'completed' ? '' : 'failed')), statusNames[run.status] || run.status);
  const date = el('time', '', timeFormat.format(run.created_at));
  date.dateTime = new Date(run.created_at).toISOString();
  head.append(logo, el('strong', '', 'Codex'), state, date);
  card.append(head);
  if (run.answer) card.append(renderAnswer(run.answer));
  if (run.error) card.append(el('div', 'error', run.error));
  if (run.events.length) {
    const events = el('details', 'progress');
    const previous = progressOpen.get(run.id);
    events.open = previous ?? isActive(run);
    const summary = el('summary', '', '执行记录 · ' + run.events.length + ' 条');
    summary.addEventListener('click', () => progressOpen.set(run.id, !events.open));
    const rows = el('div', 'events');
    for (const event of run.events) {
      const row = el('div', 'event');
      row.append(el('small', '', timeFormat.format(event.at) + ' · ' + (eventNames[event.kind] || event.kind)), el('pre', '', event.text));
      rows.append(row);
    }
    events.append(summary, rows);
    card.append(events);
    if (events.open && isActive(run)) requestAnimationFrame(() => { rows.scrollTop = rows.scrollHeight; });
  } else if (isActive(run)) {
    card.append(el('p', 'agent-content', '等待可用的执行槽…'));
  }
  article.append(card);
  return article;
}

const fileLink = (id, group, path, isPreview = false) => endpoint(id, '/files?') +
  new URLSearchParams({ group, path, ...(isPreview ? { preview: '1' } : {}) });

async function showFile(group, filename) {
  const revision = ++previewRevision;
  byId('preview-title').textContent = filename;
  byId('preview-content').textContent = '正在加载…';
  if (!preview.open) preview.showModal();
  try {
    const content = await request(fileLink(selected, group, filename, true), { asText: true });
    if (revision === previewRevision) byId('preview-content').textContent = content;
  } catch (error) {
    if (revision === previewRevision) byId('preview-content').textContent = error.message;
  }
}

function renderFiles(group, data) {
  byId(group === 'inputs' ? 'input-count' : 'output-count').textContent = data.length;
  const listNode = byId(group);
  listNode.replaceChildren();
  if (!data.length) {
    listNode.append(el('p', 'file-empty', group === 'inputs' ? '上传 CSV、文档或其他任务材料。' : '助手生成的交付文件会出现在这里。'));
    return;
  }
  for (const file of data) {
    const row = el('div', 'file-row');
    const name = el(file.previewable ? 'button' : 'span', 'file-name', file.path);
    name.title = file.path;
    if (file.previewable) {
      name.type = 'button';
      name.addEventListener('click', () => showFile(group, file.path));
    }
    const size = el('span', 'file-size', file.size < 1024 ? file.size + ' B' : (file.size / 1024).toFixed(1) + ' KB');
    const link = el('a', 'icon-button');
    link.href = fileLink(selected, group, file.path);
    link.setAttribute('aria-label', '下载 ' + file.path);
    link.title = '下载 ' + file.path;
    link.download = file.path.split('/').at(-1);
    link.append(icon('download'));
    row.append(icon('file'), name, size, link);
    listNode.append(row);
  }
}

function renderDetail(reset = false) {
  const previousNearBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
  const rows = detail?.runs || [];
  byId('current-title').textContent = detail?.title || list.find(session => session.id === selected)?.title || '概览';
  byId('welcome').hidden = rows.length > 0;
  turns.replaceChildren(...rows.map(renderTurn));
  renderFiles('inputs', detail?.inputs || []);
  renderFiles('outputs', detail?.outputs || []);
  updateControls();
  if (reset || previousNearBottom) scroll.scrollTop = scroll.scrollHeight;
}

async function refreshList() {
  const revision = ++listRevision;
  const response = await request('/api/sessions');
  if (revision !== listRevision) return;
  list = response;
  renderSessions();
}
async function refreshDetail(id = selected, reset = false) {
  if (!id) return;
  const revision = ++detailRevision;
  const response = await request(endpoint(id));
  if (revision !== detailRevision || id !== selected) return;
  detail = response;
  const signature = JSON.stringify(response);
  if (reset || signature !== lastDetailSignature) {
    lastDetailSignature = signature;
    renderDetail(reset);
  } else updateControls();
}

async function select(id, force = false) {
  byId('sidebar').classList.remove('visible');
  byId('mobile-nav').setAttribute('aria-expanded', 'false');
  if (selected === id && !force) return;
  const revision = ++selectRevision;
  drafts.set(selected, prompt.value);
  selected = id;
  detail = null;
  lastDetailSignature = '';
  if (id) localStorage.setItem('fieldwork-session', id);
  else localStorage.removeItem('fieldwork-session');
  prompt.value = drafts.get(id) || '';
  renderSessions();
  renderDetail(true);
  try { await refreshDetail(id, true); } catch (error) {
    if (revision === selectRevision) throw error;
  }
}

async function createSession() {
  const session = await request('/api/sessions', { method: 'POST', json: {} });
  list.unshift(session);
  await select(session.id);
  await refreshList();
  return session.id;
}

byId('new-session').addEventListener('click', async () => {
  byId('new-session').disabled = true;
  try { await createSession(); prompt.focus(); } catch (error) { toast(error.message); }
  finally { byId('new-session').disabled = false; }
});
byId('mobile-nav').addEventListener('click', () => {
  const visible = byId('sidebar').classList.toggle('visible');
  byId('mobile-nav').setAttribute('aria-expanded', visible);
});
byId('mobile-files').addEventListener('click', () => {
  const visible = document.querySelector('.main').classList.toggle('show-files');
  byId('mobile-files').setAttribute('aria-pressed', visible);
  byId('mobile-files').setAttribute('aria-label', visible ? '返回对话' : '工作文件');
  byId('mobile-files').title = visible ? '返回对话' : '工作文件';
});
prompt.addEventListener('input', updateControls);
prompt.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    if (!byId('send').disabled) byId('composer').requestSubmit();
  }
});

byId('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (byId('send').disabled) return;
  const value = prompt.value;
  sending = true;
  updateControls();
  try {
    const id = selected || await createSession();
    await request(endpoint(id, '/runs'), { method: 'POST', json: { prompt: value } });
    drafts.delete(id);
    if (selected === id) {
      if (prompt.value === value) prompt.value = '';
      drafts.delete(null);
      await refreshDetail(id, true);
    }
    await refreshList();
  } catch (error) { toast(error.message); }
  finally { sending = false; updateControls(); }
});

byId('stop').addEventListener('click', async () => {
  const id = selected;
  const run = latestRun();
  if (!run) return;
  byId('stop').disabled = true;
  try {
    await request(endpoint(id, '/cancel'), { method: 'POST', json: { run: run.id } });
    await refreshDetail();
  } catch (error) { toast(error.message); }
  finally { byId('stop').disabled = false; }
});

for (const id of ['attach', 'upload']) byId(id).addEventListener('click', () => picker.click());
picker.addEventListener('change', async () => {
  const files = [...picker.files];
  picker.value = '';
  const accepted = files.filter(file => file.size <= 10 * 1024 * 1024);
  if (accepted.length !== files.length) toast('超过 10 MB 的文件未上传。');
  if (!accepted.length || uploading) return;
  uploading = true;
  updateControls();
  const errors = [];
  try {
    const id = selected || await createSession();
    for (const file of accepted) {
      try {
        await request(endpoint(id, '/files?') + new URLSearchParams({ name: file.name }), { method: 'PUT', file });
      } catch (error) { errors.push(file.name + ' · ' + error.message); }
    }
    await refreshDetail();
    if (errors.length) toast(errors.join('；'));
    else toast('已上传 ' + accepted.length + ' 份材料');
  } catch (error) { toast(error.message); }
  finally { uploading = false; updateControls(); }
});

for (const button of document.querySelectorAll('[data-example]')) button.addEventListener('click', () => {
  prompt.value = examples[button.dataset.example];
  prompt.focus();
  updateControls();
  if (button.dataset.example === 'work' && !detail?.inputs.length) toast('可在工作文件中下载示例 CSV，再上传到会话。');
});

byId('close-preview').addEventListener('click', () => preview.close());
byId('close-rename').addEventListener('click', () => renameDialog.close());
byId('rename').addEventListener('click', () => {
  byId('rename-input').value = detail?.title || byId('current-title').textContent;
  renameDialog.showModal();
  byId('rename-input').select();
});
byId('rename-form').addEventListener('submit', async event => {
  event.preventDefault();
  const id = selected;
  try {
    await request(endpoint(id), { method: 'PATCH', json: { title: byId('rename-input').value } });
    renameDialog.close();
    await Promise.all([refreshList(), refreshDetail()]);
  } catch (error) { toast(error.message); }
});

function scheduleRefresh() {
  if (refreshTimer) return;
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    await Promise.allSettled([refreshList(), refreshDetail()]);
  }, 140);
}
const stream = new EventSource('/api/events');
stream.addEventListener('open', scheduleRefresh);
stream.addEventListener('change', scheduleRefresh);
window.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleRefresh(); });
setInterval(() => { if (stream.readyState !== EventSource.OPEN && !document.hidden) scheduleRefresh(); }, 3000);

async function initialize() {
  renderDetail();
  const engine = byId('engine');
  engine.dataset.state = 'idle';
  const health = await request('/api/health');
  configured = health.configured;
  byId('setup-note').hidden = configured;
  engine.dataset.state = configured ? 'ready' : 'offline';
  engine.title = configured ? '模型已配置 · ' + health.model : '待配置模型';
  await refreshList();
  const last = localStorage.getItem('fieldwork-session');
  if (!selected && list.length) await select(list.find(session => session.id === last)?.id || list[0].id);
  else updateControls();
}
initialize().catch(error => toast(error.message));
