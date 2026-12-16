#!/usr/bin/env node
'use strict';
/**
 * 索引評估：比較「每次讀每個檔案」與「先用字詞索引篩選」的搜尋速度，並量測建立索引、找呼叫者、符號搜尋。
 *
 *   node scripts/bench-index.js <專案資料夾> [--runs 5] [--out report.md] [--no-watch] [--rg rg 的路徑] [--workers N]
 *
 * 系統有 ripgrep（rg，VS Code 內建的搜尋引擎）時，另外量 rg --json 的時間對照。
 *
 * 量的是後端（不含畫面）。每項先跑一次暖身（讓作業系統快取檔案），再取 runs 次的中位數。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const symbols = require('../backend/symbols');
const search = require('../backend/search');
const C = require('../ui/code-core');
const files = require('../backend/files');

const args = process.argv.slice(2);
const root = path.resolve(args.find((a) => !a.startsWith('--')) || '.');
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const RUNS = Number(opt('runs', 5));
const OUT = opt('out', null);
const WATCH = !args.includes('--no-watch');
if (opt('workers', null) != null) search.tuning.workers = Number(opt('workers'));
const { spawnSync } = require('child_process');
// --rg <路徑>：指定 rg（例如 VS Code 內建的 …/@vscode/ripgrep-universal/bin/darwin-arm64/rg）
const RG = opt('rg', 'rg');
const HAS_RG = spawnSync(RG, ['--version']).status === 0;
/** 和搜尋條件相同的 rg 參數（--json 會輸出每一筆符合與內容，和這裡產生預覽的工作量相近） */
const rgArgs = (q) => ['--json', ...(q.caseSens ? [] : ['-i']), ...(q.word ? ['-w'] : []), ...(q.regex ? [] : ['-F']), '-g', '!build', '-g', '!target', '-g', '!out', '-g', '!dist', '--', q.query, '.'];
const rgTime = (q) => timeIt(() => { const r = spawnSync(RG, rgArgs(q), { cwd: root, maxBuffer: 1 << 30 }); return r.stdout.length; });
const scope = { exclude: 'node_modules, .git, .svn, .hg, .DS_Store, Thumbs.db, __pycache__', patterns: '.build, build, dist, out, target', gitignore: true };

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const ms = (x) => (x >= 100 ? x.toFixed(0) : x.toFixed(1));
const lines = [];
const out = (s = '') => { lines.push(s); console.log(s); };

async function timeIt(fn, runs = RUNS) {
  await fn(); // 暖身
  const t = [];
  let last;
  for (let i = 0; i < runs; i++) { const t0 = now(); last = await fn(); t.push(now() - t0); }
  return { ms: median(t), min: Math.min(...t), last };
}

/** 不用索引的找呼叫者：讀每個程式檔再分析（比較用） */
async function callersNoIndex(name) {
  const { files: list } = files.listFiles(root, scope.exclude, 200000, {});
  let n = 0;
  for (const rel of list) {
    const lang = C.langFor(rel);
    if (!C.symbolFamily(lang)) continue;
    let buf;
    try { buf = await fs.promises.readFile(path.join(root, rel)); } catch { continue; }
    const doc = files.decodeText(buf);
    if (doc.binary) continue;
    n += C.callSitesIn(doc.text, lang, name).length;
  }
  return n;
}

(async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-index-'));
  symbols.configure({ dataDir: data, watch: WATCH });
  out(`# 索引評估：${path.basename(root)}`);
  out();
  out(`- 機器：${os.platform()} ${os.arch()}、${os.cpus().length} 核、Node ${process.version}；每項取 ${RUNS} 次中位數（已暖身，檔案在作業系統快取中）；搜尋 worker ${search.tuning ? search.tuning.workers : 0} 個`);

  // 1. 建立索引（第一次）
  let t0 = now();
  const first = await symbols.refresh(root, scope);
  const buildMs = now() - t0;
  const st = symbols.indexStats(root);
  out(`- 檔案：${st.files} 個進入索引（${st.unknown} 個太大或二進位，搜尋時照常讀檔），符號 ${st.syms} 個`);
  out();
  out('## 建立與維護索引');
  out();
  out('| 項目 | 時間 | 備註 |');
  out('|---|---|---|');
  out(`| 第一次建立（讀取＋解析每個檔案） | ${ms(buildMs)} ms | 解析（字詞袋＋大綱）佔 ${ms(st.parseMs)} ms |`);
  await new Promise((r) => setTimeout(r, 3500)); // 等存檔
  symbols.close();
  const cache = symbols._cacheFile(root);
  const cacheSize = fs.statSync(cache).size;
  t0 = now();
  await symbols.refresh(root, scope);
  out(`| 重新啟動：載入存檔＋全面檢查 | ${ms(now() - t0)} ms | 存檔 ${(cacheSize / 1048576).toFixed(1)} MB；字詞袋 ${(st.wordBytes / 1048576).toFixed(1)} MB |`);
  const noop = await timeIt(() => symbols.refresh(root, scope));
  out(`| 沒有變動時更新索引（${WATCH ? '有檔案監看：只處理變動' : '沒有檔案監看：每次全面檢查'}） | ${ms(noop.ms)} ms | 每次查詢前都會做 |`);
  const heap = process.memoryUsage();
  out(`| 記憶體（整個 Node 程序） | heap ${(heap.heapUsed / 1048576).toFixed(0)} MB、RSS ${(heap.rss / 1048576).toFixed(0)} MB | |`);
  out();

  // 2. 跨檔案搜尋
  out('## 跨檔案搜尋：每次讀檔 vs 字詞索引篩選');
  out();
  out(`| 查詢 | 符合 | 讀檔（無索引） | 讀檔（索引） | 無索引 | 索引 | 加速 |${HAS_RG ? ' ripgrep（VS Code） |' : ''}`);
  out(`|---|---|---|---|---|---|---|${HAS_RG ? '---|' : ''}`);
  const queries = [
    { label: '少見的名稱 `ConfigurableListableBeanFactory`', query: 'ConfigurableListableBeanFactory', caseSens: true },
    { label: '中等 `getBean`（整個字）', query: 'getBean', word: true, caseSens: true },
    { label: '常見 `String`（整個字）', query: 'String', word: true, caseSens: true },
    { label: '片語 `.getBean(`', query: '.getBean(' },
    { label: '字首 `Reactive`（不分大小寫）', query: 'Reactive' },
    { label: '不存在 `zzqqNotThere`', query: 'zzqqNotThere' },
    { label: '規則運算式 `get\\w+Bean`（不適用索引）', query: 'get\\w+Bean', regex: true },
  ];
  for (const q of queries) {
    const plain = await timeIt(() => search.search(root, q, scope));
    const idx = await timeIt(async () => search.search(root, q, scope, null, await symbols.wordFilter(root, scope)));
    if (plain.last.total !== idx.last.total) throw new Error(`結果不同：${q.query} ${plain.last.total} ≠ ${idx.last.total}`);
    const rg = HAS_RG ? ` ${ms((await rgTime(q)).ms)} ms |` : '';
    out(`| ${q.label} | ${plain.last.total}${plain.last.truncated ? '（上限）' : ''} | ${plain.last.searched} | ${idx.last.searched} | ${ms(plain.ms)} ms | ${ms(idx.ms)} ms | ${(plain.ms / idx.ms).toFixed(1)}× |${rg}`);
  }
  out();
  out('「索引」欄的時間包含每次查詢前的更新索引。「（上限）」表示達到 20000 筆的列出上限，提早停止。');
  out();

  // 3. 找呼叫者、符號搜尋、跳到定義
  out('## 程式碼導覽');
  out();
  out('| 功能 | 查詢 | 結果 | 時間 | 備註 |');
  out('|---|---|---|---|---|');
  for (const name of ['getBean', 'refresh', 'resolveEmbeddedValue']) {
    const r = await timeIt(() => symbols.callers(root, scope, { name }));
    const calls = r.last.items.reduce((n, g) => n + g.calls.length, 0);
    const raw = await timeIt(() => callersNoIndex(name), Math.min(RUNS, 3));
    out(`| 找呼叫者（索引） | \`${name}\` | ${calls} 處、${r.last.items.length} 個函式${r.last.truncated ? '（上限）' : ''} | ${ms(r.ms)} ms | 分析 ${r.last.stats.scanned}／${st.files} 個檔案；不用索引 ${ms(raw.ms)} ms |`);
  }
  for (const q of ['BeanFactory', 'gBN', 'AbstractApplicationContext.', 'DefaultListableBeanFactory.getBean']) {
    const r = await timeIt(() => symbols.workspaceSymbols(root, scope, { query: q }));
    out(`| 符號搜尋 | \`${q}\` | ${r.last.total} 個 | ${ms(r.ms)} ms | |`);
  }
  for (const name of ['getBean', 'BeanFactory']) {
    const r = await timeIt(() => symbols.definitions(root, scope, { name }));
    out(`| 跳到定義 | \`${name}\` | ${r.last.items.length} 個 | ${ms(r.ms)} ms | |`);
  }
  symbols.close();
  if (search.stopWorkers) search.stopWorkers();
  fs.rmSync(data, { recursive: true, force: true });
  if (OUT) fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
})().catch((e) => { console.error(e); process.exit(1); });
