#!/usr/bin/env node
'use strict';
/**
 * 搜尋與 Java 編譯極速化量化基準測試（完全在本機暫存資料夾生成貼近真實規模的合成專案，無外部依賴）。
 *
 *   node scripts/bench-100x.js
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

const now = () => Number(process.hrtime.bigint()) / 1e6;
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const fmtMs = (x) => (x >= 100 ? `${x.toFixed(0)} ms` : x >= 10 ? `${x.toFixed(1)} ms` : `${x.toFixed(2)} ms`);
const fmtX = (a, b) => (b > 0 ? `${(a / b).toFixed(1)}×` : '∞');

function findAnyJdk() {
  for (const cand of [
    HOMES[21],
    HOMES[8],
    '/Library/Java/JavaVirtualMachines/jdk-18.0.2.jdk/Contents/Home',
    '/Library/Java/JavaVirtualMachines/zulu-18.jdk/Contents/Home',
    process.env.JAVA_HOME,
  ]) {
    if (cand && fs.existsSync(path.join(cand, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'))) return cand;
  }
  return null;
}

async function benchSearch() {
  console.log('## 1. 跨檔案搜尋與程式碼導覽基準（4,000 個檔案，含 Java / JS / Markdown / 中文）\n');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench100x-search-')));
  const proj = path.join(tmp, 'proj');
  const data = path.join(tmp, 'data');
  try {
    const N = 4000;
    let totalBytes = 0;
    const padBlock = Array.from({ length: 24 }, (_, k) => `    // padding line ${k} for realistic source size check(${k}) return value_${k};\n`).join('');
    for (let i = 0; i < N; i++) {
      const mod = `mod${Math.floor(i / 200)}`;
      let rel;
      let content;
      if (i % 10 === 0) {
        rel = `${mod}/docs/doc_${i}.md`;
        content = `# 模組文件 ${i}\n\n這份文件說明系統架構與模組設定。\n` + (i === 100 || i === 500 || i === 900 ? '包含關鍵詞：跨檔案搜尋引擎效能調校\n' : '一般說明文字與操作步驟。\n') + padBlock;
      } else {
        rel = `${mod}/src/Service${i}.java`;
        const hasBean = i % 40 === 1;
        const isRare = i === 1234 || i === 2345;
        content = `package ${mod}.service;\n\npublic class Service${i} {\n`
          + `  private String name = "svc_${i}";\n`
          + (hasBean ? `  public Object getOrderBean(int id) { return repo.getBean(id); }\n` : `  public int process${i}(int v) { return v + ${i}; }\n`)
          + (isRare ? `  public ConfigurableListableBeanFactory rareFactory_${i}() { return null; }\n` : '')
          + padBlock
          + `}\n`;
      }
      const abs = path.join(proj, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      totalBytes += content.length;
    }
    console.log(`- 專案規模：${N} 檔案，約 ${(totalBytes / 1048576).toFixed(1)} MB\n`);

    const scope = { exclude: '.git, node_modules', patterns: '', gitignore: false };
    symbols.configure({ dataDir: data, watch: true, searchCacheBytes: 128 * 1024 * 1024 });

    const tBuild0 = now();
    await symbols.refresh(proj, scope);
    const tBuild = now() - tBuild0;
    const idx = await symbols.wordFilter(proj, scope);
    const st = symbols.indexStats(proj);
    console.log(`- 首次平行冷建置索引：${fmtMs(tBuild)}（ASCII trigram ${st.trigram.asciiKeys}，CJK bigram ${st.trigram.cjkKeys}，posting ${(st.trigram.postingBytes / 1048576).toFixed(2)} MB，記憶體內容快取 ${(st.trigram.cacheBytes / 1048576).toFixed(1)} MB）\n`);

    const queries = [
      { label: '稀有類別 `ConfigurableListableBeanFactory`', opts: { query: 'ConfigurableListableBeanFactory', caseSens: true } },
      { label: '不存在字詞 `zzqqNotExist`', opts: { query: 'zzqqNotExist' } },
      { label: '中等片語 `getOrderBean`', opts: { query: 'getOrderBean', word: true, caseSens: true } },
      { label: 'Regex `get\\w+Bean`', opts: { query: 'get\\w+Bean', regex: true } },
      { label: '中文查詢 `跨檔案搜尋引擎`', opts: { query: '跨檔案搜尋引擎' } },
      { label: '短常見字 `public class`', opts: { query: 'public class' } },
    ];

    console.log('| 查詢 | 符合筆數 | 無索引（磁碟） | Trigram＋快取 | 加速倍率 |');
    console.log('|---|---|---|---|---|');
    for (const q of queries) {
      // 暖身
      const plain0 = await search.search(proj, q.opts, scope);
      const fast0 = await search.search(proj, q.opts, scope, null, idx);
      if (plain0.total !== fast0.total) throw new Error(`結果不一致：${q.label} ${plain0.total} != ${fast0.total}`);

      const plainRuns = [];
      const fastRuns = [];
      for (let r = 0; r < 5; r++) {
        const t0 = now();
        await search.search(proj, q.opts, scope);
        plainRuns.push(now() - t0);
        const t1 = now();
        await search.search(proj, q.opts, scope, null, idx);
        fastRuns.push(now() - t1);
      }
      const pm = median(plainRuns);
      const fm = median(fastRuns);
      console.log(`| ${q.label} | ${plain0.total} | ${fmtMs(pm)} | ${fmtMs(fm)} | **${fmtX(pm, fm)}** |`);
    }

    // 符號查找與跳到定義
    console.log('');
    const defRuns = [];
    for (let r = 0; r < 5; r++) {
      const t0 = now();
      await symbols.definitions(proj, scope, { name: 'getOrderBean' });
      defRuns.push(now() - t0);
    }
    const callRuns = [];
    for (let r = 0; r < 5; r++) {
      const t0 = now();
      await symbols.callers(proj, scope, { name: 'getBean' });
      callRuns.push(now() - t0);
    }
    console.log(`- O(1) 跳到定義 \`getOrderBean\`：${fmtMs(median(defRuns))}`);
    console.log(`- 找呼叫者 \`getBean\`（Trigram＋快取）：${fmtMs(median(callRuns))}\n`);
  } finally {
    symbols.forget(proj, { purge: true });
    search.stopWorkers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function benchJava() {
  const jdkHome = findAnyJdk();
  if (!jdkHome) {
    console.log('## 2. Java 編譯基準：略過（未找到 JDK）\n');
    return;
  }
  const jdk = await jdks.inspect(jdkHome);
  console.log(`## 2. Java 編譯基準（200 個類別，高扇出核心類別，JDK ${jdk.version}）\n`);
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bench100x-java-')));
  const root = path.join(tmp, 'proj');
  const data = path.join(tmp, 'data');
  javacd.configure({ dir: data, disabled: false });
  try {
    const core = path.join(root, 'src', 'demo', 'Core.java');
    const coreV1 = 'package demo;\npublic class Core {\n  public static final int VERSION = 1;\n  public static int compute(int x) { return x + 1; }\n}\n';
    const coreV2 = 'package demo;\npublic class Core {\n  public static final int VERSION = 1;\n  public static int compute(int x) { return x * 2 + 1; }\n}\n';
    fs.mkdirSync(path.dirname(core), { recursive: true });
    fs.writeFileSync(core, coreV1);
    const deps = [];
    for (let i = 0; i < 199; i++) {
      const f = path.join(root, 'src', 'demo', `Caller${i}.java`);
      fs.writeFileSync(f, `package demo;\npublic class Caller${i} {\n  public int call() { return Core.compute(${i}) + Core.VERSION; }\n}\n`);
      deps.push(f);
    }

    // 基準：每次另開 javac 編譯全部（核心改動後的傳統舊做法，會重編全部 200 檔）
    const outLegacy = path.join(tmp, 'legacy-out');
    fs.mkdirSync(outLegacy, { recursive: true });
    const tFork0 = now();
    execFileSync(jdks.exe(jdkHome, 'javac'), ['-d', outLegacy, core, ...deps]);
    const tForkFull = now() - tFork0;

    // 新版首次編譯（並暖機常駐 javac）
    await javaBuild.build({ projectRoot: root, file: core, jdk });
    await javacd.prewarm(jdk);

    // 1. Noop 檢查
    const noopRuns = [];
    for (let i = 0; i < 7; i++) {
      const t0 = now();
      await javaBuild.build({ projectRoot: root, file: core, jdk });
      noopRuns.push(now() - t0);
    }
    const tNoop = median(noopRuns);

    // 2. 改方法體（ABI 不變 → 舊版會重編 200 檔，新版只重編 1 檔）
    const bodyRuns = [];
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const body = i % 2 === 0 ? coreV2 : coreV1;
      // 透過唯一註解讓每次都走真實常駐 javac（避免命中 CAS）
      const content = body + `// iter ${i}\n`;
      files.writeText({ file: core, text: content });
      const t0 = now();
      const r = await javaBuild.build({ projectRoot: root, file: core, jdk });
      bodyRuns.push(now() - t0);
      if (r.compiled !== 1) throw new Error(`預期 ABI 短路只編譯 1 檔，實際 ${r.compiled}`);
    }
    const tBody = median(bodyRuns);

    // 3. CAS 快取命中（還原成已編譯過的內容）
    const casRuns = [];
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const content = (i % 2 === 0 ? coreV2 : coreV1) + `// iter ${i}\n`;
      files.writeText({ file: core, text: content });
      const logs = [];
      const t0 = now();
      const r = await javaBuild.build({ projectRoot: root, file: core, jdk, log: (m) => logs.push(m) });
      casRuns.push(now() - t0);
      if (r.compiled !== 1 || !logs.some((l) => l.includes('CAS'))) throw new Error(`預期 CAS 命中 1 檔，實際 ${r.compiled} / ${logs.join('; ')}`);
    }
    const tCas = median(casRuns);

    // 4. 改 static final 常數（ABI 變更 → DepGraph O(1) 找出 199 個呼叫端重編）
    await new Promise((r) => setTimeout(r, 20));
    files.writeText({ file: core, text: coreV1.replace('VERSION = 1', 'VERSION = 2') });
    const tSig0 = now();
    const rSig = await javaBuild.build({ projectRoot: root, file: core, jdk });
    const tSig = now() - tSig0;

    console.log('| 情境 | 時間 | 對照傳統另開 `javac` 全重編 | 加速倍率 |');
    console.log('|---|---|---|---|');
    console.log(`| 傳統另開 \`javac\`（200 檔基準） | ${fmtMs(tForkFull)} | — | 1.0× |`);
    console.log(`| 無變更檢查（ModuleTracker noop） | ${fmtMs(tNoop)} | ${fmtMs(tForkFull)} | **${fmtX(tForkFull, tNoop)}** |`);
    console.log(`| 改 Core 方法體（ABI 短路，只編 1 檔） | ${fmtMs(tBody)} | ${fmtMs(tForkFull)} | **${fmtX(tForkFull, tBody)}** |`);
    console.log(`| 還原版本（CAS 快取命中，零 javac） | ${fmtMs(tCas)} | ${fmtMs(tForkFull)} | **${fmtX(tForkFull, tCas)}** |`);
    console.log(`| 改 Core 常數（ABI 變更，DepGraph O(1) 重編 ${rSig.compiled} 檔） | ${fmtMs(tSig)} | ${fmtMs(tForkFull)} | **${fmtX(tForkFull, tSig)}** |`);
    console.log('');
  } finally {
    javacd.stopAll();
    javaBuild._resetTrackers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(async () => {
  console.log('# 極速化基準測試報告（bench-100x）\n');
  console.log(`- 機器：${os.platform()} ${os.arch()}、${os.cpus().length} 核、Node ${process.version}\n`);
  await benchSearch();
  await benchJava();
})().catch((e) => { console.error(e); process.exit(1); });
