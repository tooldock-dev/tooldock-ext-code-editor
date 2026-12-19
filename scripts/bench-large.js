#!/usr/bin/env node
'use strict';
/**
 * 企業級規模大型專案量化基準測試（完全可重現，不依賴外部 repo）：
 *   1. 12,000 檔／約 90–95 MB 多語言大型專案（Java、TS/JS、XML/YAML、繁體中文 Markdown）：
 *      - 索引冷建置、.json/.tri 磁碟快取大小、重啟載入、無變動更新、記憶體 heap/RSS/posting/cache
 *      - 三模式對照：無索引（磁碟） vs Trigram＋磁碟（cache=0，模擬超大 repo 溢位） vs Trigram＋LRU 記憶體快取（128 MB）
 *      - 程式碼導覽：definitions (O(1))、workspaceSymbols、callers
 *   2. 1,200 類別 Java 大型模組（20 套件 × 60 類別＋高扇出核心類別被 400 類別參照＋150 測試類別）：
 *      - 傳統另開 javac 完整編譯（1,200 檔）
 *      - 模擬舊版增量掃描（staleSources 全掃描＋另開 javac）
 *      - 新版 build.js：noop、改核心方法體（ABI 短路 1 檔）、改葉節點（1 檔）、CAS 命中（零 javac）、
 *        改核心 static final 常數（DepGraph O(1) 精準重編 401 檔）、含測試時改主程式方法體（測試不重編）
 *
 *   node scripts/bench-large.js [--jdk /path/to/jdk] [--runs 5]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const symbols = require('../backend/symbols');
const search = require('../backend/search');
const files = require('../backend/files');
const jdks = require('../backend/java/jdks');
const javacd = require('../backend/java/javacd');
const javaBuild = require('../backend/java/build');
const { HOMES } = require('../test/jdk-homes');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const RUNS = Number(opt('runs', 5));

const now = () => Number(process.hrtime.bigint()) / 1e6;
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const fmtMs = (x) => (x >= 100 ? `${x.toFixed(0)} ms` : x >= 10 ? `${x.toFixed(1)} ms` : `${x.toFixed(2)} ms`);
const fmtX = (a, b) => (b > 0 ? `${(a / b).toFixed(1)}×` : '∞');
const fmtMB = (b) => `${(b / 1048576).toFixed(1)} MB`;

function findBestJdk() {
  const custom = opt('jdk', null);
  const cands = [
    custom,
    HOMES[21],
    '/Users/andytsai/Library/Java/JavaVirtualMachines/openjdk-24.0.2/Contents/Home',
    '/Users/andytsai/Library/Java/JavaVirtualMachines/openjdk-22.0.1/Contents/Home',
    '/Library/Java/JavaVirtualMachines/jdk-18.0.2.jdk/Contents/Home',
    '/Library/Java/JavaVirtualMachines/zulu-18.jdk/Contents/Home',
    HOMES[8],
    process.env.JAVA_HOME,
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'))) return c;
  }
  return null;
}

async function benchLargeSearch() {
  console.log('## 1. 大型搜尋與程式碼導覽基準（12,000 檔，約 90 MB）\n');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-large-search-')));
  const proj = path.join(tmp, 'proj');
  const data = path.join(tmp, 'data');
  try {
    const N = 12000;
    let totalBytes = 0;
    // 約 6.5 KB padding，使每檔落在 7–8.5 KB（12,000 檔 ≈ 90 MB）
    const padJava = Array.from({ length: 68 }, (_, k) => (
      `    public String helperMethod${k}(String input${k}, Integer count${k}) {\n`
      + `        return input${k} == null ? "default_${k}" : input${k} + ":" + count${k};\n    }\n`
    )).join('');
    const padJs = Array.from({ length: 85 }, (_, k) => (
      `export function transformItem${k}(payload) { return { id: ${k}, value: payload?.name ?? 'fallback_${k}' }; }\n`
    )).join('');
    const padMd = Array.from({ length: 60 }, (_, k) => (
      `## 章節 ${k}\n\n本節描述系統模組的部署、監控與設定參數調整方式，確保高負載下的穩定度與效能表現。\n\n`
    )).join('');
    const padXml = Array.from({ length: 120 }, (_, k) => (
      `  <bean id="component${k}" class="com.enterprise.core.Component${k}" scope="singleton"/>\n`
    )).join('');

    for (let i = 0; i < N; i++) {
      const mod = `module-${String(Math.floor(i / 600)).padStart(2, '0')}`;
      const bucket = i % 20;
      let rel;
      let content;
      if (bucket === 18) {
        // 600 個 Markdown（含繁體中文）
        rel = `${mod}/docs/guide_${i}.md`;
        const hasZh = i % 400 === 18; // 30 檔
        content = `# 模組文件 ${i}\n\n${hasZh ? '本系統內建跨檔案搜尋引擎與編譯加速機制。\n\n' : '一般開發與維運說明文件。\n\n'}${padMd}`;
      } else if (bucket === 19) {
        // 600 個 XML 設定檔
        rel = `${mod}/config/context_${i}.xml`;
        content = `<?xml version="1.0" encoding="UTF-8"?>\n<beans>\n${padXml}</beans>\n`;
      } else if (bucket === 16 || bucket === 17) {
        // 1,200 個 TS/JS 檔
        rel = `${mod}/web/feature_${i}.ts`;
        const hasReactive = i % 10 === 6 || i % 10 === 7;
        content = `// Module ${mod} Web Feature ${i}\n${hasReactive ? 'export const reactiveEnabled = true;\n' : ''}${padJs}`;
      } else {
        // 9,600 個 Java 檔
        const isAbstract = i % 200 === 0;
        const hasRare = i % 240 === 1; // 40 檔（加上少量條件）
        const hasGetBean = i % 20 === 2; // 600 檔
        const hasPhrase = i % 26 === 3;
        const hasReactive = i % 10 === 4;
        const hasResolve = i % 400 === 5; // 30 檔
        const hasRegexBean = i % 100 === 7; // 120 檔（供 Regex get\w+Bean 測試）
        rel = `${mod}/src/main/java/com/enterprise/${mod.replace('-', '')}/${isAbstract ? `AbstractService${i}` : `Service${i}`}.java`;
        content = `package com.enterprise.${mod.replace('-', '')};\n\n`
          + `public ${isAbstract ? 'abstract ' : ''}class ${isAbstract ? `AbstractService${i}` : `Service${i}`} {\n`
          + `    private final String serviceId = "svc_${i}";\n`
          + (hasRare ? `    private ConfigurableListableBeanFactory beanFactory;\n` : '')
          + (hasGetBean ? `    public Object getBean(String name) { return lookup(name); }\n` : '')
          + (hasRegexBean ? `    public Object ${i % 200 === 7 ? 'getOrderBean' : 'getUserBean'}(String id) { return lookup(id); }\n` : '')
          + (hasPhrase ? `    public Object fetch(Object ctx) { return ctx.getBean("primary_${i}"); }\n` : '')
          + (hasReactive ? `    public boolean isReactiveMode() { return true; }\n` : '')
          + (hasResolve ? `    public String resolveEmbeddedValue(String key) { return key; }\n    public String useResolve() { return resolveEmbeddedValue("k"); }\n` : '')
          + `    public Object lookup(String id) { return id; }\n`
          + padJava
          + `}\n`;
      }
      const abs = path.join(proj, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      totalBytes += Buffer.byteLength(content, 'utf8');
    }

    const scope = { exclude: '.git, node_modules', patterns: '', gitignore: false };

    // 1a. 冷建置（開啟 128 MB 內容快取）
    symbols.configure({ dataDir: data, watch: true, searchCacheBytes: 128 * 1024 * 1024 });
    const tBuild0 = now();
    await symbols.refresh(proj, scope);
    const tBuild = now() - tBuild0;
    const st = symbols.indexStats(proj);

    // 強制寫檔並量測重啟載入時間
    await new Promise((r) => setTimeout(r, 100));
    symbols.close();
    const jsonSize = fs.statSync(symbols._cacheFile(proj)).size;
    const triSize = fs.statSync(symbols._triCacheFile(proj)).size;

    const tReload0 = now();
    await symbols.refresh(proj, scope);
    const tReload = now() - tReload0;

    // 無變動更新時間
    const noopRuns = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = now();
      await symbols.refresh(proj, scope);
      noopRuns.push(now() - t0);
    }
    const tNoop = median(noopRuns);
    const mem = process.memoryUsage();

    // 補回暖機後重新觸發記憶體快取填滿（模擬剛使用過搜尋／建索引的穩態）
    // 重啟載入時記憶體快取是空的，先跑一次 cache=0（磁碟模式）再跑 cache=128MB（填滿並穩態）
    const queries = [
      { label: '稀有類別 `ConfigurableListableBeanFactory`', opts: { query: 'ConfigurableListableBeanFactory', caseSens: true } },
      { label: '中等全字 `getBean`', opts: { query: 'getBean', word: true, caseSens: true } },
      { label: '片語 `.getBean(`', opts: { query: '.getBean(' } },
      { label: '常見全字 `String`（20000 上限）', opts: { query: 'String', word: true, caseSens: true } },
      { label: '字首不分大小寫 `Reactive`', opts: { query: 'Reactive' } },
      { label: '不存在 `zzqqNotThere`', opts: { query: 'zzqqNotThere' } },
      { label: 'Regex `get\\w+Bean`', opts: { query: 'get\\w+Bean', regex: true } },
      { label: '中文查詢 `跨檔案搜尋引擎`', opts: { query: '跨檔案搜尋引擎' } },
    ];

    console.log(`- 專案規模：${N} 檔案，總大小 **${fmtMB(totalBytes)}**，符號 **${st.syms}** 個`);
    console.log(`- 索引冷建置（平行 workers）：**${fmtMs(tBuild)}**`);
    console.log(`- 磁碟快取：\`.json\` **${fmtMB(jsonSize)}**、\`.tri\` **${fmtMB(triSize)}**`);
    console.log(`- 重啟載入時間：**${fmtMs(tReload)}**`);
    console.log(`- 無變動更新（有檔案監看）：**${fmtMs(tNoop)}**`);
    console.log(`- Trigram 統計：ASCII key ${st.trigram.asciiKeys}、CJK key ${st.trigram.cjkKeys}、posting **${fmtMB(st.trigram.postingBytes)}**`);
    console.log(`- 記憶體（重啟載入後）：heap **${fmtMB(mem.heapUsed)}**、RSS **${fmtMB(mem.rss)}**\n`);

    // 1b. 三模式對照：無索引 vs Trigram＋磁碟（cache=0） vs Trigram＋LRU（128 MB）
    const results = [];
    symbols.configure({ searchCacheBytes: 0 });
    const idxDisk = await symbols.wordFilter(proj, scope);
    for (const q of queries) {
      const p0 = await search.search(proj, q.opts, scope);
      const d0 = await search.search(proj, q.opts, scope, null, idxDisk);
      if (p0.total !== d0.total) throw new Error(`結果不一致(disk)：${q.label} ${p0.total} != ${d0.total}`);
      const pTimes = [];
      const dTimes = [];
      for (let r = 0; r < RUNS; r++) {
        let t = now(); await search.search(proj, q.opts, scope); pTimes.push(now() - t);
        t = now(); await search.search(proj, q.opts, scope, null, idxDisk); dTimes.push(now() - t);
      }
      results.push({ label: q.label, opts: q.opts, total: p0.total, truncated: p0.truncated, plain: median(pTimes), disk: median(dTimes), mem: 0 });
    }

    // 切換至 128 MB 記憶體快取（重新建置索引以立即預熱記憶體快取）
    symbols.forget(proj);
    symbols.configure({ dataDir: data, watch: true, searchCacheBytes: 128 * 1024 * 1024 });
    // 先刪快取強制完整重建以填滿內容快取
    fs.rmSync(symbols._cacheFile(proj), { force: true });
    fs.rmSync(symbols._triCacheFile(proj), { force: true });
    await symbols.refresh(proj, scope);
    const idxMem = await symbols.wordFilter(proj, scope);
    const stMem = symbols.indexStats(proj);
    const memFull = process.memoryUsage();
    console.log(`- 記憶體（128 MB 快取填滿 **${fmtMB(stMem.trigram.cacheBytes)}**）：heap **${fmtMB(memFull.heapUsed)}**、RSS **${fmtMB(memFull.rss)}**\n`);

    for (const row of results) {
      const m0 = await search.search(proj, row.opts, scope, null, idxMem);
      if (row.total !== m0.total) throw new Error(`結果不一致(mem)：${row.label} ${row.total} != ${m0.total}`);
      const mTimes = [];
      for (let r = 0; r < RUNS; r++) {
        const t = now(); await search.search(proj, row.opts, scope, null, idxMem); mTimes.push(now() - t);
      }
      row.mem = median(mTimes);
    }

    console.log('| 查詢 | 符合 | 無索引（磁碟） | Trigram＋磁碟（溢位模擬） | Trigram＋快取（128 MB） | 溢位加速 | 快取加速 |');
    console.log('|---|---:|---:|---:|---:|---:|---:|');
    for (const r of results) {
      console.log(`| ${r.label} | ${r.total}${r.truncated ? '（上限）' : ''} | ${fmtMs(r.plain)} | ${fmtMs(r.disk)} | ${fmtMs(r.mem)} | **${fmtX(r.plain, r.disk)}** | **${fmtX(r.plain, r.mem)}** |`);
    }

    // 1c. 程式碼導覽
    console.log('\n### 程式碼導覽（12,000 檔）\n');
    console.log('| 功能 | 查詢 | 結果數 | 中位數耗時 |');
    console.log('|---|---|---:|---:|');
    const navBench = async (title, qlabel, fn) => {
      const first = await fn();
      const ts = [];
      for (let r = 0; r < RUNS; r++) { const t = now(); await fn(); ts.push(now() - t); }
      const count = Array.isArray(first.items) ? first.items.length : 0;
      console.log(`| ${title} | \`${qlabel}\` | ${count}${first.truncated ? '（上限）' : ''} | **${fmtMs(median(ts))}** |`);
    };
    await navBench('跳到定義 (O(1))', 'getBean', () => symbols.definitions(proj, scope, { name: 'getBean' }));
    await navBench('跳到定義 (O(1))', 'resolveEmbeddedValue', () => symbols.definitions(proj, scope, { name: 'resolveEmbeddedValue' }));
    await navBench('符號搜尋', 'AbstractService', () => symbols.workspaceSymbols(proj, scope, { query: 'AbstractService' }));
    await navBench('符號搜尋（駝峰）', 'gBN', () => symbols.workspaceSymbols(proj, scope, { query: 'gBN' }));
    await navBench('類別成員', 'AbstractService0.', () => symbols.workspaceSymbols(proj, scope, { query: 'AbstractService0.' }));
    await navBench('類別成員', 'Service2.getBean', () => symbols.workspaceSymbols(proj, scope, { query: 'Service2.getBean' }));
    await navBench('找呼叫者（Trigram＋快取）', 'getBean', () => symbols.callers(proj, scope, { name: 'getBean' }));
    await navBench('找呼叫者（Trigram＋快取）', 'resolveEmbeddedValue', () => symbols.callers(proj, scope, { name: 'resolveEmbeddedValue' }));
    console.log('');
  } finally {
    symbols.forget(proj, { purge: true });
    search.stopWorkers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function benchLargeJava() {
  const jdkHome = findBestJdk();
  if (!jdkHome) {
    console.log('## 2. 企業級 Java 編譯基準：略過（未找到 JDK）\n');
    return;
  }
  const jdk = await jdks.inspect(jdkHome);
  console.log(`## 2. 企業級 Java 模組編譯基準（1,200 主程式類別＋150 測試類別，JDK ${jdk.version}）\n`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-large-java-')));
  const root = path.join(tmp, 'proj');
  const data = path.join(tmp, 'data');
  javacd.configure({ dir: data, disabled: false });
  try {
    const core = path.join(root, 'src', 'main', 'java', 'com', 'ent', 'core', 'CoreDto.java');
    const coreV1 = 'package com.ent.core;\npublic class CoreDto {\n  public static final int VERSION = 1;\n  public static int compute(int x) { return x + 1; }\n}\n';
    const coreV2 = 'package com.ent.core;\npublic class CoreDto {\n  public static final int VERSION = 1;\n  public static int compute(int x) { return x * 2 + 1; }\n}\n';
    fs.mkdirSync(path.dirname(core), { recursive: true });
    fs.writeFileSync(core, coreV1);

    const allMain = [core];
    const allTest = [];
    let leafFile = null;
    // 20 套件 × 60 類別（扣除 CoreDto 共 1,199 個），其中前 400 個參照 CoreDto
    let created = 0;
    for (let pkg = 0; pkg < 20; pkg++) {
      const pkgDir = path.join(root, 'src', 'main', 'java', 'com', 'ent', `p${pkg}`);
      fs.mkdirSync(pkgDir, { recursive: true });
      for (let k = 0; k < 60; k++) {
        if (pkg === 0 && k === 0) continue; // CoreDto 佔位
        created++;
        const f = path.join(pkgDir, `Mod${pkg}Cls${k}.java`);
        const usesCore = created <= 400;
        fs.writeFileSync(f, `package com.ent.p${pkg};\n${usesCore ? 'import com.ent.core.CoreDto;\n' : ''}`
          + `public class Mod${pkg}Cls${k} {\n`
          + `  public int run(int v) { return ${usesCore ? `CoreDto.compute(v) + CoreDto.VERSION + ${k}` : `v + ${k}`}; }\n}\n`);
        allMain.push(f);
        if (!usesCore && !leafFile) leafFile = f;
      }
    }
    // 150 個測試類別（其中 50 個間接或直接參照 CoreDto）
    const testDir = path.join(root, 'src', 'test', 'java', 'com', 'ent', 'tests');
    fs.mkdirSync(testDir, { recursive: true });
    for (let t = 0; t < 150; t++) {
      const f = path.join(testDir, `UnitTest${t}.java`);
      const usesCore = t < 50;
      fs.writeFileSync(f, `package com.ent.tests;\n${usesCore ? 'import com.ent.core.CoreDto;\n' : ''}`
        + `public class UnitTest${t} {\n  public boolean ok() { return ${usesCore ? 'CoreDto.compute(1) > 0' : 'true'}; }\n}\n`);
      allTest.push(f);
    }

    // 1. 基準：傳統另開 javac 完整編譯 1,200 檔
    const legacyOut = path.join(tmp, 'legacy-out');
    fs.mkdirSync(legacyOut, { recursive: true });
    const legacyArgs = path.join(tmp, 'legacy.args');
    fs.writeFileSync(legacyArgs, ['-d', legacyOut, '-g', '-encoding', 'UTF-8', ...allMain].map((a) => `"${a}"`).join('\n'));
    const tFork0 = now();
    execFileSync(jdks.exe(jdkHome, 'javac'), [`@${legacyArgs}`]);
    const tForkFull = now() - tFork0;

    // 2. 模擬舊版增量編譯（staleSources 掃描＋讀 1,200 檔＋另開 javac 編譯 401 個受影響檔）
    await new Promise((r) => setTimeout(r, 25));
    fs.writeFileSync(core, coreV2);
    const tOldInc0 = now();
    const oldStale = javaBuild.staleSources([path.join(root, 'src', 'main', 'java')], legacyOut);
    const oldIncArgs = path.join(tmp, 'old-inc.args');
    fs.writeFileSync(oldIncArgs, ['-d', legacyOut, '-cp', legacyOut, '-g', '-encoding', 'UTF-8', ...oldStale.stale].map((a) => `"${a}"`).join('\n'));
    execFileSync(jdks.exe(jdkHome, 'javac'), [`@${oldIncArgs}`]);
    const tOldInc = now() - tOldInc0;

    // 3. 新版 build.js：首次完整編譯（含測試類別 1,350 檔）＋暖機常駐 javac
    const tNewFull0 = now();
    await javaBuild.build({ projectRoot: root, file: core, jdk, tests: true });
    const tNewFull = now() - tNewFull0;
    await javacd.prewarm(jdk);

    // 3a. Noop 檢查
    const noopRuns = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = now();
      const r = await javaBuild.build({ projectRoot: root, file: core, jdk, tests: true });
      noopRuns.push(now() - t0);
      if (r.compiled !== 0) throw new Error(`預期 noop 0 檔，實際 ${r.compiled}`);
    }
    const tNoop = median(noopRuns);

    // 3b. 改高扇出核心方法體（ABI 不變 → 跳過 400 相依＋150 測試，只編 1 檔）
    const bodyRuns = [];
    for (let i = 0; i < RUNS; i++) {
      await new Promise((r) => setTimeout(r, 20));
      files.writeText({ file: core, text: (i % 2 === 0 ? coreV1 : coreV2) + `// body ${i}\n` });
      const t0 = now();
      const r = await javaBuild.build({ projectRoot: root, file: core, jdk, tests: true });
      bodyRuns.push(now() - t0);
      if (r.compiled !== 1) throw new Error(`預期 ABI 短路只編 1 檔，實際 ${r.compiled}`);
    }
    const tCoreBody = median(bodyRuns);

    // 3c. 改葉節點方法體（只編 1 檔）
    const leafOrig = fs.readFileSync(leafFile, 'utf8');
    const leafRuns = [];
    for (let i = 0; i < RUNS; i++) {
      await new Promise((r) => setTimeout(r, 20));
      files.writeText({ file: leafFile, text: leafOrig + `// leaf ${i}\n` });
      const t0 = now();
      const r = await javaBuild.build({ projectRoot: root, file: leafFile, jdk, tests: true });
      leafRuns.push(now() - t0);
      if (r.compiled !== 1) throw new Error(`預期葉節點只編 1 檔，實際 ${r.compiled}`);
    }
    const tLeaf = median(leafRuns);

    // 3d. 還原 CoreDto 版本（CAS 編譯快取命中，零 javac）
    const casRuns = [];
    for (let i = 0; i < RUNS; i++) {
      await new Promise((r) => setTimeout(r, 20));
      files.writeText({ file: core, text: (i % 2 === 0 ? coreV1 : coreV2) + `// body ${i}\n` });
      const logs = [];
      const t0 = now();
      const r = await javaBuild.build({ projectRoot: root, file: core, jdk, tests: true, log: (m) => logs.push(m) });
      casRuns.push(now() - t0);
      if (r.compiled !== 1 || !logs.some((l) => l.includes('CAS'))) throw new Error(`預期 CAS 命中，實際 ${r.compiled} / ${logs.join('; ')}`);
    }
    const tCas = median(casRuns);

    // 3e. 改 CoreDto static final 常數（ABI 變更 → DepGraph O(1) 精準找出 400 主程式＋50 測試重編，跳過 800 無關類別）
    await new Promise((r) => setTimeout(r, 20));
    files.writeText({ file: core, text: coreV1.replace('VERSION = 1', 'VERSION = 2') });
    const tAbi0 = now();
    const rAbi = await javaBuild.build({ projectRoot: root, file: core, jdk, tests: true });
    const tAbi = now() - tAbi0;

    console.log('| 情境 | 實際編譯檔數 | 耗時 | 對照傳統另開 `javac` 全重編 | 對照舊版增量掃描 |');
    console.log('|---|---:|---:|---:|---:|');
    console.log(`| 傳統另開 \`javac\`（主程式全量） | 1,200 | ${fmtMs(tForkFull)} | 1.0× | — |`);
    console.log(`| 舊版增量掃描（全掃描＋讀 1,200 檔＋另開 \`javac\`） | ${oldStale.stale.length} | ${fmtMs(tOldInc)} | ${fmtX(tForkFull, tOldInc)} | 1.0× |`);
    console.log(`| 新版首次完整建置（主程式＋測試） | 1,350 | ${fmtMs(tNewFull)} | ${fmtX(tForkFull, tNewFull)} | ${fmtX(tOldInc, tNewFull)} |`);
    console.log(`| 無變更檢查（\`ModuleTracker\` noop） | 0 | **${fmtMs(tNoop)}** | **${fmtX(tForkFull, tNoop)}** | **${fmtX(tOldInc, tNoop)}** |`);
    console.log(`| 改核心方法體（ABI 短路，跳過 400 相依＋150 測試） | 1 | **${fmtMs(tCoreBody)}** | **${fmtX(tForkFull, tCoreBody)}** | **${fmtX(tOldInc, tCoreBody)}** |`);
    console.log(`| 改葉節點方法體（含測試模式） | 1 | **${fmtMs(tLeaf)}** | **${fmtX(tForkFull, tLeaf)}** | **${fmtX(tOldInc, tLeaf)}** |`);
    console.log(`| 還原版本（CAS 快取命中，零 \`javac\`） | 1 | **${fmtMs(tCas)}** | **${fmtX(tForkFull, tCas)}** | **${fmtX(tOldInc, tCas)}** |`);
    console.log(`| 改核心常數（ABI 變更，\`DepGraph\` 精準重編） | ${rAbi.compiled} | **${fmtMs(tAbi)}** | **${fmtX(tForkFull, tAbi)}** | **${fmtX(tOldInc, tAbi)}** |`);
    console.log('');
  } finally {
    javacd.stopAll();
    javaBuild._resetTrackers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
  console.log('# 企業級大型專案量化基準報告（bench-large）\n');
  console.log(`- 機器：${os.platform()} ${os.arch()}、${os.cpus().length} 核、Node ${process.version}；每項取 ${RUNS} 次中位數\n`);
  await benchLargeSearch();
  await benchLargeJava();
})().catch((e) => { console.error(e); process.exit(1); });
