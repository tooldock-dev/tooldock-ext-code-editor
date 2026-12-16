'use strict';
/**
 * 執行前的編譯：只編譯有改過的 .java（和 .class 比修改時間），複製有改過的資源檔。
 *
 * Maven 專案（檔案往上找得到 pom.xml）：
 *   - 相依套件的 classpath 由呼叫的一方傳進來（deps）：這裡不執行 mvn，取得與快取在 maven.js，
 *     由獨立的「Maven 相依套件同步」工作負責；
 *   - 原始碼 src/main/java、src/test/java，輸出 target/classes、target/test-classes（和 mvn 相同）。
 * 一般專案：原始碼資料夾由 package 宣告推算（或 src/main/java、src、專案根目錄），
 *   lib/、libs/ 裡的 jar 當作相依套件，輸出到 .devloop/run/classes。
 * 用專案指定的 JDK 的 javac 編譯。
 * javac 優先交給常駐的編譯服務（javacd.js，省掉每次 JVM 與 javac 的啟動），不能用時才另開 javac 程序。
 * 同一個模組的編譯依序進行（存檔時的背景編譯與按下執行時的編譯不會同時寫入輸出資料夾）。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { exe, feature } = require('./jdks');
const props = require('./props');
const pomFile = require('./pom');
const javacd = require('./javacd');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'build', 'out', '.devloop', '.idea', '.gradle', 'bin']);

/** 從檔案往上（不超過專案根目錄）找 pom.xml */
function findModule(root, file) {
  let dir = path.dirname(path.resolve(file));
  const top = path.resolve(root);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pom.xml'))) return dir;
    if (dir === top || path.dirname(dir) === dir || !dir.startsWith(top)) return null;
    dir = path.dirname(dir);
  }
}

/** 讀 .java 的 package 宣告 */
function packageOf(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const m = text.match(/^\s*package\s+([\w.]+)\s*;/m);
    return m ? m[1] : '';
  } catch { return ''; }
}

/** .java 的原始碼資料夾：檔案路徑去掉 package 的部分 */
function sourceRootOf(file) {
  const pkg = packageOf(file);
  let dir = path.dirname(path.resolve(file));
  if (pkg) {
    const parts = pkg.split('.');
    for (let i = parts.length - 1; i >= 0; i--) {
      if (path.basename(dir) !== parts[i]) return path.dirname(path.resolve(file)); // 資料夾和 package 對不上
      dir = path.dirname(dir);
    }
  }
  return dir;
}

function walk(dir, ext, out = []) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name) && !d.name.startsWith('.')) walk(p, ext, out); }
    else if (!ext || d.name.endsWith(ext)) out.push(p);
  }
  return out;
}

const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const isDir = (d) => { try { return fs.statSync(d).isDirectory(); } catch { return false; } };

/** pom.xml 裡的編譯設定（只讀常見的寫法） */
function pomSettings(pom) {
  let text = '';
  try { text = fs.readFileSync(pom, 'utf8').replace(/<!--[\s\S]*?-->/g, ''); } catch { return {}; }
  const tag = (name) => { const m = text.match(new RegExp(`<${name}>\\s*([^<]+?)\\s*</${name}>`)); return m ? m[1] : ''; };
  const resolveProp = (v) => v.replace(/\$\{([\w.-]+)\}/g, (_, k) => tag(k.replace(/\./g, '\\.')) || '');
  return {
    release: resolveProp(tag('maven\\.compiler\\.release') || tag('release') || ''),
    source: resolveProp(tag('maven\\.compiler\\.source') || tag('java\\.version') || tag('source') || ''),
    encoding: resolveProp(tag('project\\.build\\.sourceEncoding') || tag('encoding') || ''),
  };
}

/**
 * 專案（或模組）的編譯配置。
 * @returns {{ kind, root, sources, testSources, resources, testResources, out, testOut, work, pom? }}
 */
/**
 * 檔案屬於哪個 Maven 模組：往上找到的 pom.xml；檔案不在它的原始碼資料夾裡時（例如最上層的彙總 pom，
 * 或子模組用 sourceDirectory 指到別處），改找同一個多模組專案裡原始碼資料夾包含這個檔案的模組
 */
function mavenModuleOf(projectRoot, file) {
  const near = findModule(projectRoot, file);
  if (!near) return null;
  const f = path.resolve(file);
  const roots = (l) => (l ? [...l.sources, ...l.testSources] : []);
  const nearLay = pomFile.sourceLayout(near);
  if (roots(nearLay).some((r) => pomFile.inside(r, f))) return { mod: near, lay: nearLay };
  let best = null;
  for (const m of pomFile.allModules(reactorOf(near))) {
    const l = m === path.resolve(near) ? nearLay : pomFile.sourceLayout(m);
    for (const r of roots(l)) {
      if (pomFile.inside(r, f) && (!best || r.length > best.len)) best = { mod: m, lay: l, len: r.length };
    }
  }
  return best || { mod: near, lay: nearLay };
}

function layout(projectRoot, file) {
  const found = mavenModuleOf(projectRoot, file);
  if (found) {
    const { mod, lay: src } = found;
    const s = (p) => path.join(mod, ...p.split('/'));
    return {
      kind: 'maven', root: mod, pom: path.join(mod, 'pom.xml'),
      sources: src.sources.filter(isDir), testSources: src.testSources.filter(isDir),
      resources: src.resources.filter(isDir), testResources: src.testResources.filter(isDir),
      out: s('target/classes'), testOut: s('target/test-classes'), work: path.join(mod, props.DIR, 'run'),
    };
  }
  const root = path.resolve(projectRoot);
  const s = (p) => path.join(root, ...p.split('/'));
  let sources = isDir(s('src/main/java')) ? [s('src/main/java')] : [s('src')].filter(isDir);
  let testSources = [s('src/test/java')].filter(isDir);
  const fileRoot = sourceRootOf(file);
  const inTest = testSources.some((t) => fileRoot === t);
  if (!sources.includes(fileRoot) && !inTest) {
    if (/[\\/](test|tests)$/i.test(fileRoot)) testSources = [...testSources, fileRoot];
    else sources = [...sources, fileRoot];
  }
  // 一般專案的 test 資料夾（和 src 並列）
  for (const t of ['test', 'tests']) if (isDir(s(t)) && !testSources.includes(s(t)) && sources.includes(s('src'))) testSources.push(s(t));
  const work = path.join(root, props.DIR, 'run');
  return {
    kind: 'plain', root,
    sources, testSources,
    resources: [s('src/main/resources')].filter(isDir), testResources: [s('src/test/resources')].filter(isDir),
    out: path.join(work, 'classes'), testOut: path.join(work, 'test-classes'), work,
  };
}

/**
 * 每次另開 javac（常駐 javac 不能用時）的 JVM 參數：只跑一次的 javac 用 C1 就夠（啟動到編譯完成快約 15%）；
 * OpenJ9（IBM Semeru）用共用類別快取與 -Xquickstart（第二次起快約一倍）。
 */
function forkJvmArgs(jdk) {
  if (jdk.openj9) return ['-J-Xshareclasses:name=tooldock-javac,nonfatal', '-J-Xquickstart'];
  return ['-J-XX:TieredStopAtLevel=1', '-J-XX:+UseSerialGC'];
}

/**
 * 執行外部程式，輸出逐行交給 onLine。
 * detached：在自己的程序群組執行（macOS／Linux），停止時可以連同子程序一起結束
 */
function exec(cmd, args, { cwd, env, onLine, shell, onSpawn, detached = false } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, windowsHide: true, shell: !!shell, detached: !!detached && process.platform !== 'win32' });
    } catch (e) { reject(e); return; }
    if (onSpawn) onSpawn(child);
    let all = '';
    const feed = (stream) => {
      let buf = '';
      return (d) => {
        const s = d.toString('utf8');
        all += s;
        if (all.length > 2_000_000) all = all.slice(-1_000_000);
        buf += s;
        const parts = buf.split(/\r?\n/);
        buf = parts.pop();
        for (const l of parts) if (onLine) onLine(l, stream);
      };
    };
    child.stdout.on('data', feed('out'));
    child.stderr.on('data', feed('err'));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output: all }));
  });
}

const pomModules = pomFile.modules;

/** 多模組專案：往上找把這個模組列在 <modules> 裡的最上層 pom.xml；不是子模組時就是模組自己 */
function reactorOf(mod) {
  let top = path.resolve(mod);
  for (let d = path.dirname(top), i = 0; i < 8 && path.dirname(d) !== d; i++, d = path.dirname(d)) {
    if (pomModules(d).includes(top)) top = d;
  }
  return top;
}

const splitCp = (s) => String(s).trim().split(path.delimiter).map((x) => x.trim()).filter(Boolean);

/** 一般專案：lib/、libs/ 裡的 jar */
function plainClasspath(lay) {
  const jars = [];
  for (const d of ['lib', 'libs']) jars.push(...walk(path.join(lay.root, d), '.jar'));
  return jars;
}

/** 有改過的 .java：沒有對應的 .class，或 .java 比較新 */
/** changed：其他原始碼資料夾中改過的類別名稱（主程式改了，測試程式也要重新編譯） */
function staleSources(srcRoots, out, changed = []) {
  const all = [];
  const stale = [];
  for (const r of srcRoots) {
    for (const f of walk(r, '.java')) {
      if (f.endsWith('module-info.java') || f.endsWith('package-info.java')) continue;
      all.push(f);
      const rel = path.relative(r, f).replace(/\.java$/, '.class');
      if (mtime(f) > mtime(path.join(out, rel))) stale.push(f);
    }
  }
  // 也重新編譯用到這些類別的檔案（改了方法簽章時，呼叫端的 .class 才不會過期）
  const names = [...changed, ...stale.map((f) => path.basename(f, '.java'))];
  const own = stale.length;
  if (names.length && stale.length < all.length) {
    const re = new RegExp(`\\b(${names.map((n) => n.replace(/\$/g, '\\$')).join('|')})\\b`);
    const set = new Set(stale);
    for (const f of all) {
      if (set.has(f)) continue;
      try { if (re.test(fs.readFileSync(f, 'utf8'))) stale.push(f); } catch { /* 略過 */ }
    }
  }
  return { all, stale, names: [...changed, ...stale.slice(0, own).map((f) => path.basename(f, '.java'))] };
}

/** 有改過的資源檔複製到輸出資料夾 */
function copyResources(resRoots, out) {
  let n = 0;
  for (const r of resRoots) {
    for (const f of walk(r, '')) {
      if (f.endsWith('.java')) continue; // 資源資料夾和原始碼資料夾相同時（sourceDirectory 指到同一處），不複製原始碼
      const to = path.join(out, path.relative(r, f));
      if (mtime(f) > mtime(to)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(f, to);
        n++;
      }
    }
  }
  return n;
}

/** javac 的參數檔：每個參數一行，加引號（含空白的 Windows 路徑） */
const argLine = (a) => `"${String(a).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** javac 錯誤訊息 → [{ file, line, message }] */
function parseDiagnostics(output) {
  const out = [];
  const re = /^(.+?\.java):(\d+): (error|錯誤|エラー|warning|警告): (.+)$/gm;
  let m;
  while ((m = re.exec(output))) out.push({ file: m[1], line: Number(m[2]), severity: /warn|警告/.test(m[3]) ? 'warning' : 'error', message: m[4] });
  return out;
}

async function javac(jdk, { sources, out, classpath, sourcepath, settings, work, name }, log) {
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const f = jdk.feature;
  const args = ['-d', out, '-g', '-parameters', '-encoding', settings.encoding || 'UTF-8', '-implicit:class', '-Xlint:none'];
  if (f >= 21) args.push('-proc:full');
  const rel = feature(settings.release || settings.source);
  if (rel && rel < f) {
    if (f >= 9 && rel >= 6) args.push('--release', String(rel));
    else args.push('-source', String(rel <= 8 ? `1.${rel}` : rel), '-target', String(rel <= 8 ? `1.${rel}` : rel));
  }
  args.push('-cp', classpath.join(path.delimiter), '-sourcepath', sourcepath.join(path.delimiter));
  args.push(...sources);
  const argfile = path.join(work, `javac-${name}.args`);
  fs.writeFileSync(argfile, args.map(argLine).join('\n'));
  log(`▶ javac ${sources.length} 個檔案（${name === 'test' ? '測試' : '主程式'}，JDK ${jdk.version}）`, 'info');
  const t0 = Date.now();
  let lines = [];
  let r;
  let how = '常駐 javac';
  try {
    r = await javacd.compile(jdk, argfile, (l) => log(l, 'err'));
    ({ lines } = r);
  } catch (e) {
    if (!e.daemon) throw e;
    how = 'javac';
    lines = [];
    r = await exec(exe(jdk.home, 'javac'), [...forkJvmArgs(jdk), `@${argfile}`], { cwd: work, onLine: (l) => { lines.push(l); log(l, 'err'); } });
  }
  const diagnostics = parseDiagnostics(lines.join('\n'));
  if (r.code !== 0) {
    const n = diagnostics.filter((d) => d.severity === 'error').length;
    const e = new Error(n ? `編譯失敗：${n} 個錯誤` : '編譯失敗（訊息在上方）');
    e.diagnostics = diagnostics;
    throw e;
  }
  log(`  完成，${Date.now() - t0} ms（${how}）`, 'info');
  return diagnostics;
}

/**
 * 編譯專案（只編譯有改的）。回傳執行用的 classpath 與配置。
 * @param {object} o
 * @param {string} o.projectRoot
 * @param {string} o.file 要執行的檔案（決定模組與原始碼資料夾）
 * @param {object} o.jdk jdks.inspect 的結果（需要 javac）
 * @param {boolean} [o.tests] 也編譯測試程式
 * @param {boolean} [o.rebuild] 全部重新編譯
 * @param {string[]} [o.deps] Maven 專案的相依套件（maven.js 取得的 classpath）；Maven 專案一定要給
 * @param {string[]} [o.testLibs] 編譯測試時額外的 jar（JUnit，放在專案的相依套件之後）
 * @param {(line: string, stream: string) => void} o.log
 */
const locks = new Map(); // 模組根目錄 → 進行中的編譯

async function build(o) {
  if (!o.jdk.javac) throw new Error(`${o.jdk.home} 沒有 javac（這是 JRE），請在 Java 環境選擇 JDK`);
  const lay = layout(o.projectRoot, o.file);
  const prev = locks.get(lay.root) || Promise.resolve();
  const job = prev.catch(() => {}).then(() => buildNow(o, lay));
  locks.set(lay.root, job);
  try { return await job; } finally { if (locks.get(lay.root) === job) locks.delete(lay.root); }
}

async function buildNow({ jdk, tests = false, rebuild = false, deps: mavenDeps = null, testLibs = [], log = () => {} }, lay) {
  const settings = lay.pom ? pomSettings(lay.pom) : {};
  fs.mkdirSync(lay.work, { recursive: true });
  props.ensureGitignore(lay.root);
  if (lay.kind === 'maven' && !mavenDeps) throw new Error('Maven 專案需要先同步相依套件（maven.sync）才能編譯');
  const deps = lay.kind === 'maven' ? mavenDeps : plainClasspath(lay);
  // 換了 JDK 或編譯設定：之前的 .class 可能是新版 JDK 編的（舊版 JVM 讀不了），全部重新編譯
  const stampFile = path.join(lay.work, 'build.stamp');
  const stamp = [jdk.home, jdk.version, settings.release || '', settings.source || '', settings.encoding || ''].join('|');
  let old = null;
  try { old = fs.readFileSync(stampFile, 'utf8'); } catch { /* 第一次 */ }
  if (old !== null && old !== stamp && !rebuild) {
    log(`▶ JDK 或編譯設定改變（JDK ${jdk.version}），全部重新編譯`, 'info');
    rebuild = true;
  }
  if (rebuild) {
    for (const d of [lay.out, lay.testOut]) fs.rmSync(d, { recursive: true, force: true });
  }
  const diagnostics = [];
  let compiled = 0;
  // 主程式
  const main = staleSources(lay.sources, lay.out);
  copyResources(lay.resources, lay.out);
  if (main.stale.length) {
    diagnostics.push(...await javac(jdk, { sources: main.stale, out: lay.out, classpath: [lay.out, ...deps], sourcepath: lay.sources, settings, work: lay.work, name: 'main' }, log));
    compiled += main.stale.length;
  }
  // 測試程式
  if (tests && lay.testSources.length) {
    const t = staleSources(lay.testSources, lay.testOut, main.stale.map((f) => path.basename(f, '.java')));
    copyResources(lay.testResources, lay.testOut);
    if (t.stale.length) {
      diagnostics.push(...await javac(jdk, { sources: t.stale, out: lay.testOut, classpath: [lay.testOut, lay.out, ...deps, ...testLibs], sourcepath: [...lay.testSources, ...lay.sources], settings, work: lay.work, name: 'test' }, log));
      compiled += t.stale.length;
    }
  }
  if (!compiled) log('▶ 沒有改過的檔案，不需要編譯', 'info');
  fs.writeFileSync(stampFile, stamp);
  const classpath = [...(tests ? [lay.testOut] : []), lay.out, ...deps];
  return { layout: lay, classpath, deps, diagnostics, compiled, sourceRoots: [...lay.sources, ...lay.testSources] };
}

module.exports = { build, reactorOf, layout, findModule, sourceRootOf, packageOf, parseDiagnostics, pomSettings, exec, splitCp, staleSources, forkJvmArgs };
