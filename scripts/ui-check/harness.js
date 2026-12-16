// 畫面檢查：用 Playwright 開啟編輯器畫面，假的 ToolDock 宿主把 td.invoke 轉給真的後端（backend/index.js）。
//   node scripts/ui-check/harness.js <專案資料夾> <截圖輸出資料夾> <步驟檔.js>
// 例：node scripts/ui-check/harness.js ~/src/spring-framework /tmp/shots scripts/ui-check/nav-steps.js
// 宿主的主題 CSS（ui-base.css）以一組深色變數代替，截圖顏色和 ToolDock 裡不完全相同。
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const REPO = path.join(__dirname, '..', '..');
const PROJ = process.argv[2];
const OUT = process.argv[3] || __dirname;

const handlers = new Map();
const store = new Map();
let emitToPage = () => {};
const ctx = {
  ui: { handle: (n, fn) => handlers.set(n, fn), emit: (ev, data) => emitToPage(ev, data) },
  storage: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v), delete: (k) => store.delete(k) },
  settings: { get: (k, d) => d, all: () => ({}), onDidChange: () => ({ dispose() {} }) },
  log: { info: () => {}, warn: () => {}, error: () => {} },
  paths: { data: fs.mkdtempSync(path.join(require('os').tmpdir(), 'ui-check-data-')) },
  platform: { version: 'test' },
  commands: { register: () => ({ dispose() {} }) },
  subscriptions: { push() {} },
  window: { openView() {}, toast() {} },
  shell: { showItemInFolder() {} },
};
require(path.join(REPO, 'backend/index.js')).activate(ctx);
handlers.get('addProject')({ root: PROJ, name: path.basename(PROJ) });

const SDK = `window.tooldock = {
  invoke: (n, a) => window.__invoke(n, a === undefined ? null : JSON.stringify(a)).then((r) => { const o = JSON.parse(r); if (o.err) throw new Error(o.err); return o.v; }),
  on: (ev, fn) => { (window.__ev[ev] = window.__ev[ev] || []).push(fn); return () => {}; },
  settings: { update: async () => {} }, dialog: { message: async () => ({ response: 0 }), open: async () => null, save: async () => null },
  shell: { openExternal() {}, openPath() {} }, exchange: { receivers: async () => [], share: async () => {}, create: async () => {} },
}; window.__ev = {};`;

const server = http.createServer((req, res) => {
  const p = path.join(REPO, decodeURIComponent(req.url.split('?')[0]));
  if (!p.startsWith(REPO) || !fs.existsSync(p)) { res.writeHead(404); res.end(); return; }
  const type = p.endsWith('.js') ? 'text/javascript' : p.endsWith('.css') ? 'text/css' : p.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
  fs.createReadStream(p).pipe(res);
});

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.exposeFunction('__invoke', async (n, a) => {
    try { const fn = handlers.get(n); if (!fn) throw new Error(`沒有 ${n}`); return JSON.stringify({ v: await fn(a === null ? undefined : JSON.parse(a)) }); } catch (e) { return JSON.stringify({ err: e.message }); }
  });
  emitToPage = (ev, data) => page.evaluate(([e, d]) => (window.__ev[e] || []).forEach((f) => f(d)), [ev, data]).catch(() => {});
  await page.route('tooldock://sdk/ui-sdk.js', (r) => r.fulfill({ contentType: 'text/javascript', body: SDK }));
  const BASE = ':root{--bg:#1e1f22;--bg-elevated:#2b2d31;--bg-hover:#35373c;--bg-active:#3d4047;--fg:#d4d4d4;--fg-strong:#fff;--fg-muted:#a0a4ab;--fg-faint:#7a7f87;--border:#3a3c42;--border-strong:#4a4d55;--info:#6cb6ff;--mono:Menlo,Consolas,monospace;color-scheme:dark}body{background:var(--bg);color:var(--fg);font:13px system-ui,sans-serif}input{background:#1b1c1f;color:var(--fg);border:1px solid var(--border-strong);border-radius:4px}button{color:var(--fg);background:transparent;border:1px solid var(--border);border-radius:4px}';
  await page.route(/^tooldock:/, (r) => (r.request().url().endsWith('.css') ? r.fulfill({ contentType: 'text/css', body: BASE }) : r.fulfill({ contentType: 'text/javascript', body: SDK })));
  await page.goto(`http://localhost:${port}/ui/index.html`);
  await page.waitForFunction(() => !document.querySelector('#busy').classList.contains('on'), null, { timeout: 20000 }).catch(() => console.log('busy 沒有結束'));
  await page.waitForTimeout(800);
  const steps = require(path.resolve(process.argv[4]));
  await steps(page, OUT);
  console.log('錯誤：', errors.length ? errors : '無');
  await browser.close();
  server.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
