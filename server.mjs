import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLedger, LedgerConflict } from './ledger.mjs';
import { readInput } from './input.mjs';
import { extraOpeningLoad, openingLoadInterval, reestimateLoad } from './load.mjs';

const MAX_BODY = 2 * 1024 * 1024;

const ROUTES = [
  ['GET', /^\/$/, page],
  ['GET', /^\/app\.js$/, script],
  ['GET', /^\/style\.css$/, style],
  ['GET', /^\/status$/, status],
  ['GET', /^\/vestibules$/, vestibules],
  ['GET', /^\/vestibules\/([^/]+)$/, vestibule],
  ['GET', /^\/groups$/, groups],
  ['GET', /^\/budget$/, budget],
  ['GET', /^\/events$/, events],
  ['GET', /^\/plans$/, plans],
  ['POST', /^\/messages$/, messages],
  ['POST', /^\/propose$/, propose],
  ['POST', /^\/plans$/, createPlan],
  ['DELETE', /^\/plans\/([^/]+)$/, cancelPlan],
  ['POST', /^\/import$/, importSnapshot],
  ['POST', /^\/reset$/, reset],
  ['GET', /^\/load-estimate$/, loadEstimate],
];

// 本地联调服务：只监听回环地址，账本在内存里，随进程结束而消失。
// 不写入受清单保护的 fixtures。
export function createService({ ledger = createLedger(), fixtures = 'fixtures' } = {}) {
  const app = {
    ledger,
    fixtures: resolve(fixtures),
    async handle(request, response) {
      setCommonHeaders(response);
      const url = new URL(request.url, 'http://127.0.0.1');
      const route = ROUTES.find(([method, pattern]) =>
        method === request.method && pattern.test(url.pathname));
      const pathRoute = ROUTES.find(([, pattern]) => pattern.test(url.pathname));
      if (!route) {
        if (pathRoute) return sendJson(response, 405, { error: '方法不被允许', allow: pathRoute[0] });
        return sendJson(response, 404, { error: '没有这个入口' });
      }
      const [, pattern, handler] = route;
      const match = pattern.exec(url.pathname);
      try {
        const body = await readBody(request);
        const result = await handler({
          request,
          url,
          params: match.slice(1).map(decodeURIComponent),
          body,
          app,
        });
        if (result?.type === 'text') return sendText(response, 200, 'text/html', result.value);
        if (result?.type === 'js') return sendText(response, 200, 'text/javascript', result.value);
        if (result?.type === 'css') return sendText(response, 200, 'text/css', result.value);
        if (result !== undefined) sendJson(response, 200, result);
      } catch (error) {
        const status = error.statusCode ?? (error instanceof LedgerConflict ? 409 : 400);
        sendJson(response, status, {
          error: error.message,
          details: error.details ?? undefined,
        });
      }
    },
  };
  return app;
}

export function createHttpServer(options) {
  const app = createService(options);
  const server = createServer((request, response) => {
    app.handle(request, response);
  });
  server.app = app;
  return server;
}

export async function startService({ port = 0, host = '127.0.0.1', quiet = false, ...options } = {}) {
  const server = createHttpServer(options);
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen({ port, host }, resolveListen);
  });
  const address = server.address();
  const url = `http://${address.address}:${address.port}/`;
  if (!quiet) {
    console.log(`室内雪馆联调服务已启动：${url}`);
    console.log('仅监听回环地址，按 Ctrl+C 结束。');
  }
  return { server, url, ...address };
}

function setCommonHeaders(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(response, status, value) {
  const payload = JSON.stringify(value, null, 2) + '\n';
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function sendText(response, status, type, text) {
  response.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Content-Length': Buffer.byteLength(text),
  });
  response.end(text);
}

async function readBody(request) {
  if (request.method !== 'POST' && request.method !== 'PUT' && request.method !== 'DELETE') {
    return undefined;
  }
  const type = request.headers['content-type'] ?? '';
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) {
      const error = new Error('请求体过大');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (type.includes('application/json') || text.trim().startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch (error) {
      const parseError = new Error(`请求体不是合法 JSON：${error.message}`);
      parseError.statusCode = 400;
      throw parseError;
    }
  }
  if (type.includes('text/plain')) return { text };
  return { text };
}

function page() {
  return { type: 'text', value: HTML };
}
function script() {
  return { type: 'js', value: SCRIPT };
}
function style() {
  return { type: 'css', value: STYLE };
}

function status({ app, url }) {
  const now = url.searchParams.has('now') ? Number(url.searchParams.get('now')) : undefined;
  return app.ledger.status({ now });
}

function vestibules({ app }) {
  return { vestibules: app.ledger.listVestibules().map(item => app.ledger.vestibuleView(item.id)) };
}

function vestibule({ app, params, url }) {
  const now = url.searchParams.has('now') ? Number(url.searchParams.get('now')) : undefined;
  return app.ledger.vestibuleView(params[0], { now });
}

function groups({ app }) {
  return { groups: app.ledger.listGroups() };
}

function budget({ app }) {
  return app.ledger.hallBudget();
}

function events({ app }) {
  return { events: app.ledger.listEvents() };
}

function plans({ app }) {
  return { plans: app.ledger.listPlans(), budget: app.ledger.hall ? app.ledger.hallBudget() : null };
}

function loadEstimate({ url }) {
  const minutes = Number(url.searchParams.get('minutes'));
  const humidity = Number(url.searchParams.get('humidity'));
  const rate = url.searchParams.has('rate') ? Number(url.searchParams.get('rate')) : undefined;
  const tolerance = url.searchParams.has('tolerance') ? Number(url.searchParams.get('tolerance')) : undefined;
  // 现场湿源改变时，可按原湿度与原负荷直接折算新范围。
  if (url.searchParams.has('previousHumidity') && url.searchParams.has('nextHumidity')) {
    const previousLoad = [
      Number(url.searchParams.get('loadLow')),
      Number(url.searchParams.get('loadHigh')),
    ];
    return {
      load: reestimateLoad({
        previousLoad,
        previousHumidity: Number(url.searchParams.get('previousHumidity')),
        nextHumidity: Number(url.searchParams.get('nextHumidity')),
      }),
    };
  }
  if (url.searchParams.has('plannedMinutes') && url.searchParams.has('actualMinutes')) {
    return {
      load: extraOpeningLoad({
        plannedMinutes: Number(url.searchParams.get('plannedMinutes')),
        actualMinutes: Number(url.searchParams.get('actualMinutes')),
        humidity,
        rate,
        tolerance,
      }),
    };
  }
  return { load: openingLoadInterval({ minutes, humidity, rate, tolerance }) };
}

async function messages({ app, body }) {
  const list = Array.isArray(body) ? body : body.messages ?? [body];
  const results = list.map(message => app.ledger.ingest(message, { source: 'http' }));
  return { results, status: app.ledger.status() };
}

function propose({ app, body, url }) {
  const now = body.now ?? (url.searchParams.has('now') ? Number(url.searchParams.get('now')) : undefined);
  return app.ledger.propose(body, { now });
}

function createPlan({ app, body, url }) {
  const now = body.now ?? (url.searchParams.has('now') ? Number(url.searchParams.get('now')) : undefined);
  return app.ledger.createPlan(body, { now });
}

function cancelPlan({ app, params }) {
  return app.ledger.cancelPlan(params[0]);
}

async function importSnapshot({ app, body }) {
  if (!body || typeof body !== 'object') throw new TypeError('导入资料必须是对象');
  let snapshot = body;
  if (typeof body.folder === 'string') {
    const { source, records } = await readInput(safeFolder(app, body.folder));
    snapshot = { ...records, program: source.toString('utf8') };
  } else if (body.snapshot && typeof body.snapshot === 'object') {
    snapshot = body.snapshot;
  }
  app.ledger.seed(snapshot);
  return { imported: true, status: app.ledger.status() };
}

function reset({ app }) {
  app.ledger.clear();
  return { reset: true };
}

// 只允许读取服务启动时声明的资料目录，避免把任意路径当成导入入口。
function safeFolder(app, folder) {
  const target = resolve(folder);
  if (target !== app.fixtures) {
    const error = new Error('只能导入启动时指定的资料目录');
    error.statusCode = 403;
    throw error;
  }
  return target;
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>室内雪馆闸室联调</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header>
  <h1>室内雪馆 · 闸室入场联调</h1>
  <p class="hint">开过、关严、置换完毕是三种信号。这里按实际开门周期辨认已过门的人与仍在闸室的人。</p>
</header>

<main>
  <section class="panel" aria-labelledby="status-title">
    <h2 id="status-title">现场</h2>
    <div class="row">
      <label>当前时刻 <input id="now" type="number" step="0.1" placeholder="留空不计算候场"></label>
      <button id="refresh" type="button">刷新</button>
    </div>
    <div id="budget" class="budget"></div>
    <div id="warnings" class="warnings"></div>
    <div id="vestibules" class="grid"></div>
  </section>

  <section class="panel" aria-labelledby="propose-title">
    <h2 id="propose-title">安排下一批</h2>
    <form id="propose">
      <div class="row">
        <label>队伍编号 <input name="group" required placeholder="G1"></label>
        <label>到达时刻 <input name="arrivedAt" type="number" step="0.1" placeholder="可选"></label>
      </div>
      <div class="row">
        <label>预计湿负荷下界 <input name="loadLow" type="number" step="0.1" min="0" required></label>
        <label>上界 <input name="loadHigh" type="number" step="0.1" min="0" required></label>
      </div>
      <div class="row">
        <label>或按开口折算：分钟 <input name="minutes" type="number" step="0.1" min="0"></label>
        <label>室外湿度 <input name="humidity" type="number" step="0.1" min="0"></label>
      </div>
      <button type="submit">给出候选</button>
    </form>
    <div id="proposal"></div>
  </section>

  <section class="panel" aria-labelledby="plan-title">
    <h2 id="plan-title">落一份后续场次</h2>
    <form id="plan">
      <div class="row">
        <label>队伍编号 <input name="group" required></label>
        <label>闸室 <input name="vestibule" required placeholder="A"></label>
        <label>周期 <input name="cycle" placeholder="留空取下一周期"></label>
      </div>
      <div class="row">
        <label>负荷下界 <input name="loadLow" type="number" step="0.1" min="0" required></label>
        <label>负荷上界 <input name="loadHigh" type="number" step="0.1" min="0" required></label>
      </div>
      <button type="submit">写入计划</button>
    </form>
    <div id="plans"></div>
  </section>

  <section class="panel" aria-labelledby="device-title">
    <h2 id="device-title">导入设备、队伍与计划</h2>
    <p class="hint">粘贴与 records.json 同结构的资料，或从服务声明的资料目录重新读取。</p>
    <textarea id="snapshot" rows="8" placeholder='{"hall":{...},"vestibules":{...},"groups":[...]}'></textarea>
    <div class="row">
      <button id="import-json" type="button">导入粘贴的 JSON</button>
      <button id="import-folder" type="button">重读资料目录</button>
      <button id="reset" type="button" class="danger">清空账本</button>
    </div>
  </section>

  <section class="panel" aria-labelledby="signal-title">
    <h2 id="signal-title">补一条现场信号</h2>
    <p class="hint">旧周期补到的关门或置换信号会记在它自己的周期上，不会改写当前门态。</p>
    <form id="signal">
      <div class="row">
        <label>闸室 <input name="device" required placeholder="A"></label>
        <label>周期 <input name="cycle" type="number" required></label>
        <label>种类
          <select name="kind">
            <option value="door-open">door-open 开过</option>
            <option value="door-close">door-close 关严</option>
            <option value="flush">flush 置换</option>
            <option value="enter">enter 进入</option>
            <option value="inner-pass">inner-pass 过内门</option>
          </select>
        </label>
      </div>
      <div class="row">
        <label>时刻 <input name="at" type="number" step="0.1" required></label>
        <label>门 <select name="door"><option value="outer">outer</option><option value="inner">inner</option></select></label>
        <label>队伍 <input name="group"></label>
      </div>
      <div class="row">
        <label>置换下界 <input name="reductionLow" type="number" step="0.1" min="0"></label>
        <label>置换上界 <input name="reductionHigh" type="number" step="0.1" min="0"></label>
      </div>
      <button type="submit">记入</button>
    </form>
    <pre id="result"></pre>
  </section>
</main>
<script src="/app.js"></script>
</body>
</html>`;

const STYLE = `:root{color-scheme:light dark;--bg:#f7f8fa;--panel:#fff;--ink:#1c2430;--muted:#5d6b7a;--line:#dbe2ea;--accent:#0b6bcb;--warn:#8a4b00;--danger:#a51c30}
@media (prefers-color-scheme:dark){:root{--bg:#11151b;--panel:#171d25;--ink:#e7edf4;--muted:#9aa8b7;--line:#2a3441;--accent:#6cb1ff;--warn:#e0a45c;--danger:#ff8095}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,"Noto Sans SC",sans-serif}
header{padding:24px clamp(16px,4vw,48px) 8px}
h1{margin:0 0 4px;font-size:clamp(20px,3vw,28px)}
.hint{color:var(--muted);margin:0;max-width:70ch}
main{display:grid;gap:16px;padding:16px clamp(16px,4vw,48px) 48px;grid-template-columns:repeat(auto-fit,minmax(340px,1fr))}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px 18px;min-width:0}
h2{font-size:16px;margin:0 0 12px}
.row{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:10px;align-items:end}
label{display:flex;flex-direction:column;gap:4px;font-size:13px;color:var(--muted);min-width:0;flex:1 1 130px}
input,select,textarea,button{font:inherit;color:inherit}
input,select,textarea{background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:7px 9px;min-width:0;flex:1}
textarea{width:100%;resize:vertical}
button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 14px;cursor:pointer;flex:0 0 auto}
button.secondary{background:transparent;color:var(--accent);border:1px solid var(--accent)}
button.danger{background:var(--danger)}
button:disabled{opacity:.5;cursor:not-allowed}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
.card{border:1px solid var(--line);border-radius:10px;padding:12px}
.card h3{margin:0 0 8px;font-size:15px;display:flex;justify-content:space-between;gap:8px;align-items:center}
.badge{font-size:12px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted);font-weight:500}
.badge.ok{color:#0a6b3d;border-color:#0a6b3d}
.badge.warn{color:var(--warn);border-color:var(--warn)}
.badge.bad{color:var(--danger);border-color:var(--danger)}
.kv{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:13px;margin:6px 0}
.kv dt{color:var(--muted)}
.kv dd{margin:0}
.budget{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px}
.bar{height:8px;border-radius:999px;background:var(--line);overflow:hidden;margin:6px 0}
.bar>span{display:block;height:100%;background:var(--accent)}
.bar>span.over{background:var(--danger)}
.warnings{display:grid;gap:6px;margin:10px 0}
.warning{font-size:13px;color:var(--warn);border-left:3px solid var(--warn);padding:2px 0 2px 8px}
.warning.bad{color:var(--danger);border-color:var(--danger)}
.option{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:8px 0}
.option.best{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent) inset}
.option ul{margin:6px 0 0 18px;padding:0;font-size:13px;color:var(--muted)}
.reasons{font-size:13px;color:var(--muted);margin:6px 0 0;padding-left:18px}
.empty{color:var(--muted);font-size:14px;margin:8px 0}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px;font-size:12px;max-height:220px;overflow:auto;margin:10px 0 0}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}
th,td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-weight:500}
`;

const SCRIPT = `const $ = selector => document.querySelector(selector);
const formData = form => Object.fromEntries(new FormData(form));
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const nowValue = () => { const raw = $('#now').value; return raw === '' ? undefined : Number(raw); };

async function api(path, options = {}) {
  const response = await fetch(path + (options.query ?? ''), {
    method: options.method ?? 'GET',
    headers: options.body ? {'Content-Type': 'application/json'} : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? '请求失败');
  return data;
}

const badge = (ok, text, warnText) => ok
  ? '<span class="badge ok">' + esc(text) + '</span>'
  : '<span class="badge warn">' + esc(warnText ?? text) + '</span>';

function renderBudget(budget) {
  if (!budget) { $('#budget').innerHTML = '<p class="empty">尚未导入主馆除湿资料。</p>'; return; }
  const used = Math.min(100, budget.available === 0 ? 100 : budget.used[1] / budget.available * 100);
  $('#budget').innerHTML = \`
    <div class="kv"><dt>除湿能力</dt><dd>\${esc(budget.removal)}</dd>
      <dt>训练面预留</dt><dd>\${esc(budget.trainingReserve)}</dd>
      <dt>已用（含计划）</dt><dd>\${esc(budget.used[0])}–\${esc(budget.used[1])}</dd>
      <dt>还可接</dt><dd><strong>\${esc(budget.remaining)}</strong>（乐观至 \${esc(budget.remainingHigh)}）</dd></div>
    <div class="bar"><span style="width:\${used}%"></span></div>\`;
}

function renderWarnings(warnings) {
  if (!warnings?.length) { $('#warnings').innerHTML = ''; return; }
  $('#warnings').innerHTML = warnings.map(item =>
    '<div class="warning' + (item.type === 'interlock' ? ' bad' : '') + '">' + esc(item.message) + '</div>').join('');
}

function renderVestibules(vestibules) {
  if (!vestibules.length) { $('#vestibules').innerHTML = '<p class="empty">还没有闸室资料。</p>'; return; }
  $('#vestibules').innerHTML = vestibules.map(v => {
    const door = name => {
      const state = v.doors[name];
      const text = state.open ? '开过·未关严' : (state.unconfirmed ? '用过·待关门' : '当前关严');
      return '<dt>' + esc(name === 'outer' ? '外门' : '内门') + '</dt><dd>' +
        badge(!state.open && !state.unconfirmed, text, text) + '</dd>';
    };
    const waiting = v.waiting.length
      ? '<table><tr><th>队伍</th><th>人数</th><th>已过门</th><th>候场</th></tr>' +
        v.waiting.map(w => '<tr><td>' + esc(w.group) + '</td><td>' + esc(w.waiting?.[0]) + '–' + esc(w.waiting?.[1]) +
          '</td><td>' + esc(w.observedCount?.[0]) + '–' + esc(w.observedCount?.[1]) +
          '</td><td>' + (w.remainingWait === null ? '—' : esc(w.remainingWait)) + '</td></tr>').join('') +
        '</table>'
      : '<p class="empty">闸室内没有候场人员。</p>';
    return \`<div class="card">
      <h3>闸室 \${esc(v.id)} <span class="badge">实载 \${esc(v.capacity)} · 余 \${esc(v.free)}</span></h3>
      <div class="kv">
        <dt>当前周期</dt><dd>\${esc(v.activeCycle ?? '—')}</dd>
        <dt>置换</dt><dd>\${v.replacementComplete ? '<span class="badge ok">已完成</span>' : '<span class="badge warn">未完成</span>'}</dd>
        \${door('outer')}\${door('inner')}
      </div>
      <div><strong>可开：</strong>\${v.mayOpen.length ? esc(v.mayOpen.join('、')) : '两扇都不宜开'}</div>
      \${waiting}
    </div>\`;
  }).join('');
}

async function refresh() {
  const query = nowValue() === undefined ? '' : '?now=' + encodeURIComponent(nowValue());
  try {
    const status = await api('/status', { query });
    renderBudget(status.budget);
    renderWarnings(status.warnings);
    renderVestibules(status.vestibules);
    renderPlans(status.plans);
  } catch (error) {
    $('#warnings').innerHTML = '<div class="warning bad">' + esc(error.message) + '</div>';
  }
}

function renderPlans(plans) {
  if (!plans.length) { $('#plans').innerHTML = '<p class="empty">还没有后续场次计划。</p>'; return; }
  $('#plans').innerHTML = '<table><tr><th>编号</th><th>队伍</th><th>闸室</th><th>周期</th><th>负荷</th><th>状态</th><th></th></tr>' +
    plans.map(p => '<tr><td>' + esc(p.id) + '</td><td>' + esc(p.group) + '</td><td>' + esc(p.vestibule) +
      '</td><td>' + esc(p.cycle) + '</td><td>' + esc(p.load?.[0]) + '–' + esc(p.load?.[1]) +
      '</td><td>' + esc(p.status) + '</td><td>' +
      (p.status === 'planned' ? '<button class="secondary" data-cancel="' + esc(p.id) + '">取消</button>' : '') +
      '</td></tr>').join('') + '</table>';
}

function renderProposal(result) {
  const options = result.options.map(option => \`
    <div class="option \${result.best && option.vestibule === result.best.vestibule ? 'best' : ''}">
      <strong>闸室 \${esc(option.vestibule)}</strong> · 动作 <code>\${esc(option.action)}</code>
      <ul>\${option.reasons.map(reason => '<li>' + esc(reason) + '</li>').join('')}</ul>
    </div>\`).join('');
  const split = result.split?.possible
    ? '<p><strong>拆批：</strong>' + result.split.allocations.map(a => esc(a.vestibule) + ' ' + esc(a.size) + ' 人').join('，') + '</p>'
    : (result.split?.reason ? '<p class="empty">不可拆批：' + esc(result.split.reason) + '</p>' : '');
  $('#proposal').innerHTML = '<p><strong>' + esc(result.recommendation) + '</strong></p>' + split + options;
}

$('#refresh').addEventListener('click', refresh);
$('#now').addEventListener('change', refresh);

$('#propose').addEventListener('submit', async event => {
  event.preventDefault();
  const data = formData(event.target);
  const body = { group: data.group, arrivedAt: data.arrivedAt === '' ? undefined : Number(data.arrivedAt), now: nowValue() };
  if (data.loadLow !== '' && data.loadHigh !== '') body.load = [Number(data.loadLow), Number(data.loadHigh)];
  else if (data.minutes !== '' && data.humidity !== '') { body.openDuration = Number(data.minutes); body.outdoorHumidity = Number(data.humidity); }
  try { renderProposal(await api('/propose', { method: 'POST', body })); }
  catch (error) { $('#proposal').innerHTML = '<div class="warning bad">' + esc(error.message) + '</div>'; }
});

$('#plan').addEventListener('submit', async event => {
  event.preventDefault();
  const data = formData(event.target);
  try {
    const plan = await api('/plans', { method: 'POST', body: {
      group: data.group, vestibule: data.vestibule,
      cycle: data.cycle === '' ? undefined : data.cycle,
      load: [Number(data.loadLow), Number(data.loadHigh)], now: nowValue(),
    }});
    $('#result').textContent = '已写入 ' + plan.id;
    refresh();
  } catch (error) { $('#result').textContent = error.message; }
});

$('#plans').addEventListener('click', async event => {
  const id = event.target?.dataset?.cancel;
  if (!id) return;
  try { await api('/plans/' + encodeURIComponent(id), { method: 'DELETE' }); refresh(); }
  catch (error) { $('#result').textContent = error.message; }
});

$('#signal').addEventListener('submit', async event => {
  event.preventDefault();
  const data = formData(event.target);
  const record = { device: data.device, cycle: Number(data.cycle), kind: data.kind, at: Number(data.at) };
  if (data.kind === 'door-open' || data.kind === 'door-close') record.door = data.door;
  if (data.kind === 'enter' || data.kind === 'inner-pass') record.group = data.group;
  if (data.kind === 'flush') {
    record.observedAt = record.at;
    record.reduction = [Number(data.reductionLow || 0), Number(data.reductionHigh || data.reductionLow || 0)];
  }
  try {
    const result = await api('/messages', { method: 'POST', body: { channel: 'events', session: data.device, record } });
    $('#result').textContent = JSON.stringify(result.results[0], null, 2);
    refresh();
  } catch (error) { $('#result').textContent = error.message; }
});

$('#import-json').addEventListener('click', async () => {
  try {
    const snapshot = JSON.parse($('#snapshot').value);
    await api('/import', { method: 'POST', body: { snapshot } });
    $('#result').textContent = '已导入';
    refresh();
  } catch (error) { $('#result').textContent = error.message; }
});

$('#import-folder').addEventListener('click', async () => {
  try { await api('/import', { method: 'POST', body: { folder: 'fixtures' } }); $('#result').textContent = '已重读资料目录'; refresh(); }
  catch (error) { $('#result').textContent = error.message; }
});

$('#reset').addEventListener('click', async () => {
  if (!confirm('清空当前账本？')) return;
  try { await api('/reset', { method: 'POST', body: {} }); refresh(); $('#result').textContent = '账本已清空'; }
  catch (error) { $('#result').textContent = error.message; }
});

refresh();`;

// 把处理器返回的 {type,value} 转成响应；JSON 走 sendJson。
export { HTML, STYLE, SCRIPT };

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log('用法：node server.mjs [--port 8787] [--import fixtures]');
    console.log('服务只监听 127.0.0.1，账本保存在内存中。');
    process.exit(0);
  }
  const portArg = process.argv.findIndex(arg => arg === '--port');
  const port = portArg === -1 ? Number(process.env.PORT ?? 8787) : Number(process.argv[portArg + 1]);
  if (!Number.isInteger(port) || port < 0) {
    console.error('端口必须是非负整数');
    process.exit(1);
  }
  const folderArg = process.argv.findIndex(arg => arg === '--import');
  const fixtures = folderArg === -1 ? 'fixtures' : process.argv[folderArg + 1];
  const ledger = createLedger();
  if (folderArg !== -1) {
    const { records } = await readInput(fixtures);
    ledger.seed(records);
  }
  const service = await startService({ port, ledger, fixtures });
  const shutdown = () => {
    service.server.close(() => process.exit(0));
    // 有保持连接的客户端时也要能退出。
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
