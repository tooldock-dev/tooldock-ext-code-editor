#!/usr/bin/env node
'use strict';
/**
 * 編譯速度評估：javac 的參數、ECJ、JVM 參數、不同廠牌的 JDK。
 *
 *   node scripts/bench-compile.js --jdk <預設 JDK> [--vendors JDK1,JDK2,…] [--ecj ecj.jar] [--procs 3] [--full 5] [--edit 10] [--out report.md]
 *
 * 測試專案：bench-java.js 的 Spring Boot 3.4.1 專案（71 個類別），pom 的 java.version 設為 17（JDK 17 以上都能編譯）；
 * 相依套件的 classpath 用 mvn dependency:build-classpath 取得一次。
 * 每個設定另開 --procs 個 JVM（scripts/bench-compile/CompileBench.java），每個 JVM 量：
 *   冷：從 Node 啟動 java 到第一次完整編譯完成（含 JVM 啟動、載入編譯器）——對應「每次另開 javac」與常駐 javac 第一次編譯；
 *   完整編譯（暖）與改 1 個檔後編譯（暖，重編改的檔與用到它的 2 個檔）——對應常駐 javac。
 * 取所有 JVM 的中位數。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { makeProject } = require('./bench-java-project');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const JDK = opt('jdk', process.env.JAVA_HOME);
const VENDORS = (opt('vendors', '') || '').split(',').filter(Boolean);
const ECJ = opt('ecj', null);
const PROCS = Number(opt('procs', 3));
const FULL = Number(opt('full', 5));
const EDIT = Number(opt('edit', 10));
const OUT = opt('out', null);
const ONLY = opt('only', null); // 只跑標籤含這個字的設定（除錯用）

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const f = (x) => (x == null ? '—' : `${Math.round(x)} ms`);
const lines = [];
const out = (s = '') => { lines.push(s); console.log(s); };
const log = (s) => process.stderr.write(`${s}\n`);
const exe = (home, name) => path.join(home, 'bin', process.platform === 'win32' ? `${name}.exe` : name);

function jdkInfo(home) {
  const rel = fs.readFileSync(path.join(home, 'release'), 'utf8');
  const get = (k) => (new RegExp(`^${k}="?([^"\\n]*)"?`, 'm').exec(rel) || [])[1] || '';
  const version = get('JAVA_VERSION');
  const feature = Number(version.startsWith('1.') ? version.split('.')[1] : version.split(/[.+-]/)[0]);
  const impl = get('IMPLEMENTOR') || '?';
  const vm = /OpenJ9/i.test(get('JVM_VARIANT') + rel) ? 'OpenJ9' : 'HotSpot';
  // 同一家的不同發行版（例如 OpenJDK 與 Oracle JDK 的 IMPLEMENTOR 都是 Oracle）用資料夾名稱區分
  const dir = path.basename(home.replace(/[\\/]Contents[\\/]Home[\\/]?$/, ''));
  return { home, version, feature, impl, vm, label: `${impl} ${version}（${vm}，${dir}）` };
}

/** 一個 JVM 跑一次 CompileBench；回傳 { cold, first, full[], edit[], errors } */
function runOnce(cfg, ctx) {
  return new Promise((resolve, reject) => {
    const cp = [ctx.harness, ...(cfg.compiler === 'ecj' ? [ECJ] : [])].join(path.delimiter);
    const a = [...cfg.jvm, '-cp', cp, 'CompileBench', cfg.compiler, ctx.src, ctx.outDir, ctx.cpFile, String(FULL), String(EDIT), ctx.touch, ctx.editFiles.join(','), '--', ...cfg.opts];
    const t0 = performance.now();
    let cold = null;
    let text = '';
    let errText = '';
    const p = spawn(exe(cfg.jdk.home, 'java'), a, { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (d) => {
      text += d;
      if (cold == null && /^FIRST$/m.test(text)) cold = performance.now() - t0;
    });
    p.stderr.on('data', (d) => { errText += d; });
    p.on('exit', (code) => {
      const line = text.split('\n').find((l) => l.startsWith('{'));
      if (code !== 0 || !line) { reject(new Error(`${cfg.label}：結束碼 ${code}\n${errText.slice(-2000)}${text.slice(-2000)}`)); return; }
      const r = JSON.parse(line);
      if (r.errors) { reject(new Error(`${cfg.label}：編譯錯誤\n${r.errors.slice(0, 2000)}`)); return; }
      resolve({ cold, ...r });
    });
  });
}

async function measure(cfg, ctx) {
  const all = { cold: [], first: [], full: [], edit: [] };
  for (let i = 0; i < PROCS; i++) {
    const r = await runOnce(cfg, ctx);
    all.cold.push(r.cold);
    all.first.push(r.first);
    all.full.push(...r.full);
    all.edit.push(...r.edit);
  }
  return { cold: median(all.cold), first: median(all.first), full: median(all.full), edit: median(all.edit) };
}

(async () => {
  if (!JDK) throw new Error('請用 --jdk 指定 JDK');
  const main = jdkInfo(JDK);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-compile-'));
  const root = path.join(work, 'demo');
  makeProject(root, { javaVersion: 17 });
  const src = path.join(root, 'src', 'main', 'java');
  const pkg = path.join(src, 'bench');
  const ctx = {
    src,
    outDir: path.join(work, 'classes'),
    cpFile: path.join(work, 'cp.txt'),
    harness: path.join(work, 'harness'),
    touch: path.join(pkg, 'Service30.java'),
    editFiles: ['Service30.java', 'Service31.java', 'Controller30.java'].map((n) => path.join(pkg, n)),
  };
  log('取得 classpath（mvn）…');
  const mvn = spawnSync('mvn', ['-q', '-o', 'dependency:build-classpath', `-Dmdep.outputFile=${ctx.cpFile}`], { cwd: root, encoding: 'utf8', env: { ...process.env, JAVA_HOME: JDK } });
  if (mvn.status !== 0) {
    const online = spawnSync('mvn', ['-q', 'dependency:build-classpath', `-Dmdep.outputFile=${ctx.cpFile}`], { cwd: root, encoding: 'utf8', env: { ...process.env, JAVA_HOME: JDK } });
    if (online.status !== 0) throw new Error(`mvn 失敗\n${online.stdout}${online.stderr}`);
  }
  // 編譯測試程式（Java 11，各版 JDK 都能執行）
  fs.mkdirSync(ctx.harness, { recursive: true });
  const jc = spawnSync(exe(JDK, 'javac'), ['--release', '11', '-d', ctx.harness, path.join(__dirname, 'bench-compile', 'CompileBench.java')], { encoding: 'utf8' });
  if (jc.status !== 0) throw new Error(jc.stderr);
  // AppCDS 的 classpath 只能有 jar，打包成 jar
  const jar = spawnSync(exe(JDK, 'jar'), ['cf', `${ctx.harness}.jar`, '-C', ctx.harness, '.'], { encoding: 'utf8' });
  if (jar.status !== 0) throw new Error(jar.stderr);
  ctx.harness = `${ctx.harness}.jar`;

  // 目前常駐 javac 的參數（build.js）與 JVM 參數（javacd.js）
  const javacOpts = (jdk, { proc = true, sourcepath = true } = {}) => [
    '-g', '-parameters', '-encoding', 'UTF-8', '-implicit:class', '-Xlint:none',
    ...(proc ? (jdk.feature >= 21 ? ['-proc:full'] : []) : ['-proc:none']),
    '--release', '17', ...(sourcepath ? ['-sourcepath', src] : []),
  ];
  const daemonJvm = ['-XX:+UseSerialGC', '-Xms32m', '-XX:MinHeapFreeRatio=10', '-XX:MaxHeapFreeRatio=30', '-Xss2m', '-Dfile.encoding=UTF-8'];
  const ecjOpts = ['-g', '-parameters', '-encoding', 'UTF-8', '-nowarn', '-proc:none', '--release', '17', '-sourcepath', src];

  const configs = [];
  const add = (c) => { if (!ONLY || c.label.includes(ONLY)) configs.push(c); };
  // 1. 同一個 JDK：javac 參數、ECJ、JVM 參數
  add({ group: 'A', label: 'javac：目前的參數（-proc:full）', jdk: main, compiler: 'javac', jvm: daemonJvm, opts: javacOpts(main) });
  add({ group: 'A', label: 'javac：-proc:none（不找 annotation processor）', jdk: main, compiler: 'javac', jvm: daemonJvm, opts: javacOpts(main, { proc: false }) });
  add({ group: 'A', label: 'javac：-proc:none、不加 -sourcepath', jdk: main, compiler: 'javac', jvm: daemonJvm, opts: javacOpts(main, { proc: false, sourcepath: false }) });
  if (ECJ) add({ group: 'A', label: `ECJ（${path.basename(ECJ)}）`, jdk: main, compiler: 'ecj', jvm: daemonJvm, opts: ecjOpts });
  if (main.vm === 'HotSpot') {
    add({ group: 'A', label: 'javac -proc:none＋JVM 預設 GC（G1）', jdk: main, compiler: 'javac', jvm: daemonJvm.filter((x) => x !== '-XX:+UseSerialGC'), opts: javacOpts(main, { proc: false }) });
    add({ group: 'A', label: 'javac -proc:none＋-XX:TieredStopAtLevel=1（只用 C1）', jdk: main, compiler: 'javac', jvm: [...daemonJvm, '-XX:TieredStopAtLevel=1'], opts: javacOpts(main, { proc: false }) });
    if (main.feature >= 19) {
      add({ group: 'A', label: 'javac -proc:none＋AppCDS（javac 的類別存成封存檔）', jdk: main, compiler: 'javac', jvm: [...daemonJvm, '-XX:+AutoCreateSharedArchive', `-XX:SharedArchiveFile=${path.join(work, 'javac.jsa')}`], opts: javacOpts(main, { proc: false }), warmup: true });
    }
    if (main.feature >= 19) {
      add({ group: 'A', label: 'javac -proc:none＋只用 C1＋AppCDS', jdk: main, compiler: 'javac', jvm: [...daemonJvm, '-XX:TieredStopAtLevel=1', '-XX:+AutoCreateSharedArchive', `-XX:SharedArchiveFile=${path.join(work, 'javac-c1.jsa')}`], opts: javacOpts(main, { proc: false }), warmup: true });
    }
    if (ECJ && main.feature >= 19) {
      add({ group: 'A', label: 'ECJ＋AppCDS', jdk: main, compiler: 'ecj', jvm: [...daemonJvm, '-XX:+AutoCreateSharedArchive', `-XX:SharedArchiveFile=${path.join(work, 'ecj.jsa')}`], opts: ecjOpts, warmup: true });
    }
  }
  // 2. 不同廠牌的 JDK（-proc:none 的 javac）
  for (const home of VENDORS) {
    let jdk;
    try { jdk = jdkInfo(home); } catch { log(`略過 ${home}`); continue; }
    if (jdk.feature < 17) { log(`略過 ${jdk.label}：低於 17，不能編譯 Spring Boot 3`); continue; }
    add({ group: 'B', label: jdk.label, jdk, compiler: 'javac', jvm: daemonJvm, opts: javacOpts(jdk, { proc: false }) });
    if (jdk.vm === 'OpenJ9') {
      add({ group: 'B', label: `${jdk.label}＋-Xshareclasses -Xquickstart`, jdk, compiler: 'javac', jvm: [...daemonJvm, `-Xshareclasses:name=bench,cacheDir=${path.join(work, 'j9cache')}`, '-Xquickstart'], opts: javacOpts(jdk, { proc: false }), warmup: true });
    }
  }

  out('# 編譯速度：Spring Boot 3.4.1（web＋actuator），71 個類別');
  out();
  out(`- 機器：${os.platform()} ${os.arch()}、${os.cpus().length} 核；每個設定 ${PROCS} 個 JVM，每個 JVM 完整編譯 ${FULL} 次、改檔編譯 ${EDIT} 次，取中位數`);
  out('- 冷：從啟動 java 到第一次完整編譯完成（每次另開 javac、常駐 javac 第一次編譯）；暖：同一個 JVM 之後的編譯（常駐 javac）');
  out('- 改 1 個檔：重新編譯改的檔與用到它的 2 個檔（輸出資料夾放在 classpath）');
  out();
  const results = [];
  for (const cfg of configs) {
    log(`${cfg.label} …`);
    try {
      if (cfg.warmup) await runOnce({ ...cfg }, ctx); // 建立封存檔／共用類別快取
      const r = await measure(cfg, ctx);
      results.push({ cfg, r });
    } catch (e) {
      log(String(e.message).slice(0, 1500));
      results.push({ cfg, r: null, error: String(e.message).split('\n')[0] });
    }
  }
  const table = (group, title) => {
    const rows = results.filter((x) => x.cfg.group === group);
    if (!rows.length) return;
    out(`## ${title}`);
    out();
    out('| 設定 | 冷：啟動到第一次編譯完成 | 完整編譯（暖） | 改 1 個檔（暖） |');
    out('|---|---|---|---|');
    for (const { cfg, r, error } of rows) {
      if (!r) { out(`| ${cfg.label} | 失敗：${error} | | |`); continue; }
      out(`| ${cfg.label} | ${f(r.cold)} | ${f(r.full)} | ${f(r.edit)} |`);
    }
    out();
  };
  table('A', `同一個 JDK：${main.label}`);
  table('B', '不同廠牌的 JDK（javac，-proc:none）');
  fs.rmSync(work, { recursive: true, force: true });
  if (OUT) fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
})().catch((e) => { console.error(e); process.exit(1); });
