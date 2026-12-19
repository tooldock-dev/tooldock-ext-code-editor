'use strict';
/**
 * 執行前的編譯（極速版）：
 *   1. ModuleTracker：追蹤模組檔案異動（fs.watch + files.onChange），無異動時跳過 walk 與 copyResources（noop < 0.1 ms）。
 *   2. DepGraph（O(1) 類別參照相依圖）：只讀取有變動的 .java 更新反向參照表，不再全模組掃檔。
 *   3. 兩階段 Bytecode ABI 增量編譯：
 *      - Pass 1 只編譯直接修改的 .java；
 *      - 比較產出 .class 的 ABI 指紋（排除 Code / LineNumberTable 等實作屬性，保留簽章與 ConstantValue 常數）；
 *      - 若 ABI 皆未變更，立即結束（不重編相依主程式與測試類別！）；
 *      - 若有 ABI 變更或刪檔，才透過 DepGraph 觸發 Pass 2 編譯受影響類別。
 *   4. Content-Addressed 編譯產物快取（CAS，build-cache.js）：分支切換、復原、重複建置命中直接還原 .class（跳過 javac）。
 *   5. 自動 Annotation Processor 偵測：classpath 無 Processor JAR 時改用 -proc:none（有 Lombok/MapStruct 仍用 -proc:full）。
 *   6. 常駐 javac 直通協定（javacd.compileDirect）：免去磁碟 argfile I/O 與 100+ JAR 的 stat 系統呼叫；
 *      小量增量編譯優先不帶 -sourcepath，避免 javac 重讀未改動的原始碼（缺符號時自動帶 -sourcepath 重試）。
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { exe, feature } = require('./jdks');
const props = require('./props');
const pomFile = require('./pom');
const javacd = require('./javacd');
const abi = require('./abi');
const buildCache = require('./build-cache');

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
      if (path.basename(dir) !== parts[i]) return path.dirname(path.resolve(file));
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
 * 檔案屬於哪個 Maven 模組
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
  for (const t of ['test', 'tests']) if (isDir(s(t)) && !testSources.includes(s(t)) && sources.includes(s('src'))) testSources.push(s(t));
  const work = path.join(root, props.DIR, 'run');
  return {
    kind: 'plain', root,
    sources, testSources,
    resources: [s('src/main/resources')].filter(isDir), testResources: [s('src/test/resources')].filter(isDir),
    out: path.join(work, 'classes'), testOut: path.join(work, 'test-classes'), work,
  };
}

function forkJvmArgs(jdk) {
  if (jdk.openj9) return ['-J-Xshareclasses:name=tooldock-javac,nonfatal', '-J-Xquickstart'];
  return ['-J-XX:TieredStopAtLevel=1', '-J-XX:+UseSerialGC'];
}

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

function reactorOf(mod) {
  let top = path.resolve(mod);
  for (let d = path.dirname(top), i = 0; i < 8 && path.dirname(d) !== d; i++, d = path.dirname(d)) {
    if (pomModules(d).includes(top)) top = d;
  }
  return top;
}

const splitCp = (s) => String(s).trim().split(path.delimiter).map((x) => x.trim()).filter(Boolean);

function plainClasspath(lay) {
  const jars = [];
  for (const d of ['lib', 'libs']) jars.push(...walk(path.join(lay.root, d), '.jar'));
  return jars;
}

/** 保留供外部或測試呼叫的相容函式：找出過期的 .java 與用到這些類別的檔案 */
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

function copyResources(resRoots, out) {
  let n = 0;
  for (const r of resRoots) {
    for (const f of walk(r, '')) {
      if (f.endsWith('.java')) continue;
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

const argLine = (a) => `"${String(a).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function parseDiagnostics(output) {
  const out = [];
  const re = /^(.+?\.java):(\d+): (error|錯誤|エラー|warning|警告): (.+)$/gm;
  let m;
  while ((m = re.exec(output))) out.push({ file: m[1], line: Number(m[2]), severity: /warn|警告/.test(m[3]) ? 'warning' : 'error', message: m[4] });
  return out;
}

function sourceRelAndPkg(file, srcRoot) {
  const rel = path.relative(srcRoot, file);
  const pkgDirRel = path.dirname(rel) === '.' ? '' : path.dirname(rel);
  return { rel, pkgDirRel, baseName: path.basename(file) };
}

function buildJavacOpts(jdk, { out, classpath, sourcepath, settings, useProc, includeSourcepath }) {
  const f = jdk.feature;
  const opts = ['-d', out, '-g', '-parameters', '-encoding', settings.encoding || 'UTF-8', '-implicit:class', '-Xlint:none'];
  if (!useProc) opts.push('-proc:none');
  else if (f >= 21) opts.push('-proc:full');
  const rel = feature(settings.release || settings.source);
  if (rel && rel < f) {
    if (f >= 9 && rel >= 6) opts.push('--release', String(rel));
    else opts.push('-source', String(rel <= 8 ? `1.${rel}` : rel), '-target', String(rel <= 8 ? `1.${rel}` : rel));
  }
  opts.push('-cp', classpath.join(path.delimiter));
  if (includeSourcepath && sourcepath && sourcepath.length) {
    opts.push('-sourcepath', sourcepath.join(path.delimiter));
  }
  return opts;
}

/** 執行單次 javac（優先使用常駐直通協定，失敗且 e.daemon 時退回 argfile + 另開 javac） */
async function invokeJavac(jdk, { opts, sources, cpKey, work, name }, log, labelInfo) {
  const allArgs = [...opts, ...sources];
  log(`▶ javac ${sources.length} 個檔案（${labelInfo}，JDK ${jdk.version}）`, 'info');
  const t0 = Date.now();
  let lines = [];
  let r;
  let how = '常駐 javac';
  try {
    r = await javacd.compileDirect(jdk, { cpKey, args: allArgs }, (l) => log(l, 'err'));
    ({ lines } = r);
  } catch (e) {
    if (!e.daemon) throw e;
    how = 'javac';
    lines = [];
    const argfile = path.join(work, `javac-${name}.args`);
    fs.writeFileSync(argfile, allArgs.map(argLine).join('\n'));
    r = await exec(exe(jdk.home, 'javac'), [...forkJvmArgs(jdk), `@${argfile}`], { cwd: work, onLine: (l) => { lines.push(l); log(l, 'err'); } });
  }
  const diagnostics = parseDiagnostics(lines.join('\n'));
  return { code: r.code, lines, diagnostics, ms: Date.now() - t0, how };
}

/**
 * 編譯一群 .java（含 CAS 快取查詢與寫入、小量增量編譯優先省略 -sourcepath）。
 */
async function compileBatch(jdk, { entries, out, classpath, sourcepath, settings, work, name, useProc, isFull, tracker, depsKey, log }) {
  fs.mkdirSync(out, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const labelInfo = name === 'test' ? '測試' : '主程式';
  const sources = entries.map((e) => e.file);
  const cas = buildCache.cacheFor(work);
  const jdkId = `${jdk.home}|${jdk.version}`;
  const includeSpInitially = isFull || entries.length > 16;
  const opts = buildJavacOpts(jdk, { out, classpath, sourcepath, settings, useProc, includeSourcepath: includeSpInitially });
  const optsKey = opts.join('\0');
  const cpKey = `${out}|${name}|${depsKey}|${useProc ? 1 : 0}|${includeSpInitially ? sourcepath.join(path.delimiter) : ''}|${settings.release || settings.source || ''}|${settings.encoding || ''}`;

  // 查詢 CAS 編譯快取
  const entrySet = new Set(sources);
  const sourcesWithSha = entries.map((e) => {
    const node = tracker.graph.getNode(e.file);
    return { rel: path.relative(e.srcRoot, e.file).split(path.sep).join('/'), sha: node ? node.sha : '' };
  });
  const canUseCas = sourcesWithSha.every((s) => !!s.sha);
  let casKey = null;
  if (canUseCas) {
    const depAbiDigest = isFull ? '' : tracker.graph.abiDigest(entrySet);
    casKey = buildCache.computeKey({ jdkId, optsKey, cpKey: depsKey, sourcesWithSha, depAbiDigest });
    const hit = cas.get(casKey);
    if (hit) {
      const t0 = Date.now();
      cas.restore(hit, out);
      log(`▶ 命中編譯快取（CAS）${sources.length} 個檔案（${labelInfo}），${Date.now() - t0} ms`, 'info');
      return { diagnostics: hit.diagnostics || [], casHit: true };
    }
  }

  // 未命中快取：執行 javac（小量增量先省略 -sourcepath，失敗時自動帶 -sourcepath 重試一次）
  let res = await invokeJavac(jdk, { opts, sources, cpKey, work, name }, log, labelInfo);
  if (res.code !== 0 && !includeSpInitially && sourcepath && sourcepath.length) {
    const spOpts = buildJavacOpts(jdk, { out, classpath, sourcepath, settings, useProc, includeSourcepath: true });
    const spCpKey = `${out}|${name}|${depsKey}|${useProc ? 1 : 0}|${sourcepath.join(path.delimiter)}|${settings.release || settings.source || ''}|${settings.encoding || ''}`;
    res = await invokeJavac(jdk, { opts: spOpts, sources, cpKey: spCpKey, work, name }, log, `${labelInfo}・補完相依`);
  }

  if (res.code !== 0) {
    const n = res.diagnostics.filter((d) => d.severity === 'error').length;
    const e = new Error(n ? `編譯失敗：${n} 個錯誤` : '編譯失敗（訊息在上方）');
    e.diagnostics = res.diagnostics;
    throw e;
  }

  log(`  完成，${res.ms} ms（${res.how}）`, 'info');

  // 寫入 CAS（收集每個待編譯 .java 產出的全部 .class；使用 dirCache 避免 O(N²) 重讀目錄）
  const outDirCache = new Map();
  const findOpts = entries.length <= 4 ? { fastDirectOnly: true } : { dirCache: outDirCache };
  const abiMap = new Map();
  const artifactFiles = [];
  const seenRel = new Set();
  const crypto = require('crypto');
  for (const e of entries) {
    const { pkgDirRel, baseName } = sourceRelAndPkg(e.file, e.srcRoot);
    const classes = abi.findClassesForSource(out, pkgDirRel, baseName, findOpts);
    if (classes.length) {
      const h = crypto.createHash('sha256');
      for (const c of classes) h.update(`${c.rel}:${c.hash}\n`);
      abiMap.set(e.file, h.digest('hex'));
    } else {
      abiMap.set(e.file, '');
    }
    if (casKey) {
      for (const c of classes) {
        if (seenRel.has(c.rel)) continue;
        seenRel.add(c.rel);
        try { artifactFiles.push({ rel: c.rel.split(path.sep).join('/'), buf: fs.readFileSync(c.file) }); } catch { /* 忽略 */ }
      }
    }
  }
  if (casKey && artifactFiles.length) {
    cas.put(casKey, { files: artifactFiles, diagnostics: res.diagnostics });
  }
  return { diagnostics: res.diagnostics, casHit: false, abiMap };
}

function walkDirs(dir, ext, out = [], dirMtimes = null) {
  let list;
  try {
    if (dirMtimes) dirMtimes.set(dir, fs.statSync(dir).mtimeMs);
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch { return out; }
  for (const d of list) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name) && !d.name.startsWith('.')) walkDirs(p, ext, out, dirMtimes); }
    else if (!ext || d.name.endsWith(ext)) out.push(p);
  }
  return out;
}

/** 收集原始碼資料夾底下的 .java 清單與各目錄 mtime（排除 module-info / package-info） */
function listJavaEntries(srcRoots, dirMtimes = null) {
  const out = [];
  for (const r of srcRoots) {
    for (const f of walkDirs(r, '.java', [], dirMtimes)) {
      if (f.endsWith('module-info.java') || f.endsWith('package-info.java')) continue;
      out.push({ file: f, srcRoot: r });
    }
  }
  return out;
}

/** 刪除已不存在原始碼所對應的舊 .class */
function removeOrphanClasses(oldEntries, aliveSet, outDir) {
  const removedNames = [];
  for (const e of oldEntries) {
    if (aliveSet.has(e.file)) continue;
    const { pkgDirRel, baseName } = sourceRelAndPkg(e.file, e.srcRoot);
    const stem = baseName.replace(/\.java$/, '');
    removedNames.push(stem);
    const classes = abi.findClassesForSource(outDir, pkgDirRel, baseName);
    for (const c of classes) {
      try { fs.rmSync(c.file, { force: true }); } catch { /* 忽略 */ }
    }
  }
  return removedNames;
}

/** 根據原始碼清單與 mtime 找出直接過期的檔案（無 .class 或 .java 較新） */
function findDirectlyStale(entries, outDir, tracker) {
  const stale = [];
  for (const e of entries) {
    const rel = path.relative(e.srcRoot, e.file).replace(/\.java$/, '.class');
    const clsPath = path.join(outDir, rel);
    let srcSt;
    try { srcSt = fs.statSync(e.file); } catch { continue; }
    tracker.graph.updateSource(e.file, e.srcRoot, srcSt);
    if (srcSt.mtimeMs > mtime(clsPath)) stale.push(e);
  }
  return stale;
}

const locks = new Map(); // 模組根目錄 → 進行中的編譯

async function build(o) {
  if (!o.jdk.javac) throw new Error(`${o.jdk.home} 沒有 javac（這是 JRE），請在 Java 環境選擇 JDK`);
  const lay = layout(o.projectRoot, o.file);
  const prev = locks.get(lay.root) || Promise.resolve();
  const job = prev.catch(() => {}).then(() => buildNow(o, lay));
  locks.set(lay.root, job);
  try { return await job; } finally { if (locks.get(lay.root) === job) locks.delete(lay.root); }
}

async function buildNow({ file: targetFile, jdk, tests = false, rebuild = false, deps: mavenDeps = null, testLibs = [], log = () => {} }, lay) {
  const settings = lay.pom ? pomSettings(lay.pom) : {};
  fs.mkdirSync(lay.work, { recursive: true });
  props.ensureGitignore(lay.root);
  if (lay.kind === 'maven' && !mavenDeps) throw new Error('Maven 專案需要先同步相依套件（maven.sync）才能編譯');
  const deps = lay.kind === 'maven' ? mavenDeps : plainClasspath(lay);

  const stampFile = path.join(lay.work, 'build.stamp');
  const stamp = [jdk.home, jdk.version, settings.release || '', settings.source || '', settings.encoding || ''].join('|');
  let oldStamp = null;
  try { oldStamp = fs.readFileSync(stampFile, 'utf8'); } catch { /* 第一次 */ }
  if (oldStamp !== null && oldStamp !== stamp && !rebuild) {
    log(`▶ JDK 或編譯設定改變（JDK ${jdk.version}），全部重新編譯`, 'info');
    rebuild = true;
  }

  const tracker = abi.getTracker(lay);
  tracker.ensureLoaded();
  if (!tracker.mainDirMtimes) tracker.mainDirMtimes = new Map();
  if (!tracker.testDirMtimes) tracker.testDirMtimes = new Map();
  const needTestCheck = tests && lay.testSources.length > 0;

  // 輕量同步驗證：免疫 macOS FSEvents 等非同步監看延遲（不走目錄、不讀檔內容）
  if (!rebuild && !tracker.full) {
    const checkDirMap = (map) => {
      for (const [d, prevMtime] of map) {
        try {
          if (fs.statSync(d).mtimeMs !== prevMtime) { tracker.full = true; return true; }
        } catch {
          tracker.full = true;
          return true;
        }
      }
      return false;
    };
    const checkSources = (list) => {
      for (let i = 0; i < list.length; i++) {
        const f = list[i].file;
        const node = tracker.graph.getNode(f);
        if (!node) { tracker.dirty.add(f); continue; }
        try {
          const st = fs.statSync(f);
          if (st.mtimeMs !== node.mtime || st.size !== node.size) tracker.dirty.add(f);
        } catch {
          tracker.dirty.add(f);
        }
      }
    };
    if (!checkDirMap(tracker.mainDirMtimes) && (!needTestCheck || !checkDirMap(tracker.testDirMtimes))) {
      checkSources(tracker.mainSources);
      if (needTestCheck) checkSources(tracker.testSources);
    }
  }

  // 快速 noop 路徑：檔案監看與同步驗證皆乾淨、輸出目錄存在、非 rebuild 且測試狀態已滿足
  const outputsExist = fs.existsSync(lay.out) && (!needTestCheck || fs.existsSync(lay.testOut));
  if (!rebuild && tracker.watcher && !tracker.full && tracker.dirty.size === 0 && tracker.lastStamp === stamp && outputsExist) {
    log('▶ 沒有改過的檔案，不需要編譯', 'info');
    const classpath = [...(tests ? [lay.testOut] : []), lay.out, ...deps];
    return { layout: lay, classpath, deps, diagnostics: [], compiled: 0, sourceRoots: [...lay.sources, ...lay.testSources] };
  }

  if (rebuild) {
    for (const d of [lay.out, lay.testOut]) fs.rmSync(d, { recursive: true, force: true });
    tracker.full = true;
    tracker.dirty.clear();
  }

  // 更新模組原始碼清單（若 watcher 可用且非 full，只檢查髒檔）
  const dirtyPaths = tracker.dirty.size ? [...tracker.dirty] : [];
  tracker.dirty.clear();
  let mainEntries = tracker.mainSources;
  let testEntries = tracker.testSources;
  let removedMainNames = [];
  let dirtyMain = [];
  let dirtyTest = [];
  let checkResources = false;

  const needFullScan = tracker.full || !tracker.watcher || !outputsExist || !mainEntries.length || (needTestCheck && !testEntries.length);
  if (needFullScan) {
    const prevMain = mainEntries;
    const prevTest = testEntries;
    tracker.mainDirMtimes.clear();
    tracker.testDirMtimes.clear();
    mainEntries = listJavaEntries(lay.sources, tracker.mainDirMtimes);
    testEntries = lay.testSources.length ? listJavaEntries(lay.testSources, tracker.testDirMtimes) : [];
    const aliveMain = new Set(mainEntries.map((e) => e.file));
    const aliveTest = new Set(testEntries.map((e) => e.file));
    if (prevMain.length && !rebuild) removedMainNames = removeOrphanClasses(prevMain, aliveMain, lay.out);
    if (prevTest.length && !rebuild) removeOrphanClasses(prevTest, aliveTest, lay.testOut);
    for (const old of [...prevMain, ...prevTest]) {
      if (!aliveMain.has(old.file) && !aliveTest.has(old.file)) tracker.graph.removeSource(old.file);
    }
    tracker.mainSources = mainEntries;
    tracker.testSources = testEntries;
    tracker.full = false;
    dirtyMain = findDirectlyStale(mainEntries, lay.out, tracker);
    dirtyTest = needTestCheck ? findDirectlyStale(testEntries, lay.testOut, tracker) : [];
    checkResources = true;
  } else {
    // 只檢查監看到或同步驗證標記的髒檔
    const mainMap = new Map(mainEntries.map((e) => [e.file, e]));
    const testMap = new Map(testEntries.map((e) => [e.file, e]));
    const addedOrRemoved = new Set();
    for (const dp of dirtyPaths) {
      if (dp.endsWith('.java')) {
        if (path.basename(dp) === 'module-info.java' || path.basename(dp) === 'package-info.java') continue;
        const exists = fs.existsSync(dp);
        const inMain = lay.sources.find((r) => dp === r || dp.startsWith(r + path.sep));
        const inTest = lay.testSources.find((r) => dp === r || dp.startsWith(r + path.sep));
        if (inMain) {
          if (exists) {
            let entry = mainMap.get(dp);
            if (!entry) { entry = { file: dp, srcRoot: inMain }; mainMap.set(dp, entry); addedOrRemoved.add('main'); }
            const { node, changed } = tracker.graph.updateSource(dp, inMain);
            const rel = path.relative(inMain, dp).replace(/\.java$/, '.class');
            if (changed || mtime(dp) > mtime(path.join(lay.out, rel)) || (node && !node.abiHash)) dirtyMain.push(entry);
          } else if (mainMap.has(dp)) {
            const old = mainMap.get(dp);
            mainMap.delete(dp);
            tracker.graph.removeSource(dp);
            removedMainNames.push(...removeOrphanClasses([old], new Set(), lay.out));
            addedOrRemoved.add('main');
          }
        } else if (inTest) {
          if (exists) {
            let entry = testMap.get(dp);
            if (!entry) { entry = { file: dp, srcRoot: inTest }; testMap.set(dp, entry); addedOrRemoved.add('test'); }
            const { changed } = tracker.graph.updateSource(dp, inTest);
            if (needTestCheck) {
              const rel = path.relative(inTest, dp).replace(/\.java$/, '.class');
              if (changed || mtime(dp) > mtime(path.join(lay.testOut, rel))) dirtyTest.push(entry);
            }
          } else if (testMap.has(dp)) {
            const old = testMap.get(dp);
            testMap.delete(dp);
            tracker.graph.removeSource(dp);
            removeOrphanClasses([old], new Set(), lay.testOut);
            addedOrRemoved.add('test');
          }
        }
      } else {
        checkResources = true;
      }
    }
    if (addedOrRemoved.has('main')) { mainEntries = [...mainMap.values()]; tracker.mainSources = mainEntries; }
    if (addedOrRemoved.has('test')) { testEntries = [...testMap.values()]; tracker.testSources = testEntries; }
  }

  // 去重
  const uniqEntries = (list) => {
    const seen = new Set();
    const out = [];
    for (const e of list) if (!seen.has(e.file)) { seen.add(e.file); out.push(e); }
    return out;
  };
  dirtyMain = uniqEntries(dirtyMain);
  dirtyTest = uniqEntries(dirtyTest);

  // 複製有異動的資源檔
  if (checkResources) {
    copyResources(lay.resources, lay.out);
    if (needTestCheck) copyResources(lay.testResources, lay.testOut);
  }

  // 計算 classpath 指紋與是否含 annotation processor
  const depsKey = abi.classpathKey(deps);
  const testDepsKey = needTestCheck ? abi.classpathKey([...deps, ...testLibs]) : '';
  const mainUseProc = abi.hasAnnotationProcessors(deps);
  const testUseProc = needTestCheck ? (mainUseProc || abi.hasAnnotationProcessors(testLibs)) : false;

  const diagnostics = [];
  let compiled = 0;
  const abiChangedNames = [...removedMainNames];
  const mainByFile = new Map(mainEntries.map((e) => [e.file, e]));
  const testByFile = new Map(testEntries.map((e) => [e.file, e]));

  // ─── Pass 1：主程式直接修改的檔案 ───
  if (dirtyMain.length) {
    const isFullMain = rebuild || dirtyMain.length === mainEntries.length;
    // 記錄編譯前的 ABI 指紋（只要不是全部重建，就算全模組只有 1 個主程式檔也要比對 ABI 以通知測試類別）
    const prevAbi = new Map();
    if (!rebuild) {
      const preDirCache = new Map();
      const preOpts = dirtyMain.length <= 4 ? { fastDirectOnly: true } : { dirCache: preDirCache };
      for (const e of dirtyMain) {
        const node = tracker.graph.getNode(e.file);
        if (node && node.abiHash) {
          prevAbi.set(e.file, node.abiHash);
        } else {
          const { pkgDirRel, baseName } = sourceRelAndPkg(e.file, e.srcRoot);
          const fp = abi.sourceAbiFingerprint(lay.out, pkgDirRel, baseName, preOpts);
          if (fp.hash) prevAbi.set(e.file, fp.hash);
        }
      }
    }

    const r1 = await compileBatch(jdk, {
      entries: dirtyMain,
      out: lay.out,
      classpath: [lay.out, ...deps],
      sourcepath: lay.sources,
      settings,
      work: lay.work,
      name: 'main',
      useProc: mainUseProc,
      isFull: isFullMain,
      tracker,
      depsKey,
      log,
    });
    diagnostics.push(...r1.diagnostics);
    compiled += dirtyMain.length;

    // 比較編譯後的 ABI 指紋（優先復用 compileBatch 已計算的 abiMap，零重複讀檔！）
    const postDirCache = new Map();
    const postOpts = dirtyMain.length <= 4 ? { fastDirectOnly: true } : { dirCache: postDirCache };
    for (const e of dirtyMain) {
      let hash;
      if (r1.abiMap && r1.abiMap.has(e.file)) {
        hash = r1.abiMap.get(e.file);
      } else {
        const { pkgDirRel, baseName } = sourceRelAndPkg(e.file, e.srcRoot);
        hash = abi.sourceAbiFingerprint(lay.out, pkgDirRel, baseName, postOpts).hash;
      }
      tracker.graph.setAbiHash(e.file, hash);
      if (!rebuild) {
        const before = prevAbi.get(e.file) || '';
        if (!before || before !== hash) {
          abiChangedNames.push(path.basename(e.file, '.java'));
        }
      }
    }
  }

  // ─── Pass 2：只有 ABI 變更（或刪檔）時才重編相依主程式 ───
  if (abiChangedNames.length && !rebuild) {
    const alreadyCompiled = new Set(dirtyMain.map((e) => e.file));
    const depFiles = tracker.graph.dependentsOf(abiChangedNames, { allowed: new Set(mainByFile.keys()) })
      .filter((f) => !alreadyCompiled.has(f));
    if (depFiles.length) {
      const depEntries = depFiles.map((f) => mainByFile.get(f)).filter(Boolean);
      const r2 = await compileBatch(jdk, {
        entries: depEntries,
        out: lay.out,
        classpath: [lay.out, ...deps],
        sourcepath: lay.sources,
        settings,
        work: lay.work,
        name: 'main',
        useProc: mainUseProc,
        isFull: false,
        tracker,
        depsKey,
        log,
      });
      diagnostics.push(...r2.diagnostics);
      compiled += depEntries.length;
      const p2DirCache = new Map();
      const p2Opts = depEntries.length <= 4 ? { fastDirectOnly: true } : { dirCache: p2DirCache };
      for (const e of depEntries) {
        let hash;
        if (r2.abiMap && r2.abiMap.has(e.file)) {
          hash = r2.abiMap.get(e.file);
        } else {
          const { pkgDirRel, baseName } = sourceRelAndPkg(e.file, e.srcRoot);
          hash = abi.sourceAbiFingerprint(lay.out, pkgDirRel, baseName, p2Opts).hash;
        }
        tracker.graph.setAbiHash(e.file, hash);
      }
    }
  }

  // ─── 測試程式（直接修改 + ABI 變動的相依測試類別） ───
  if (needTestCheck) {
    const testTargets = [...dirtyTest];
    if (abiChangedNames.length) {
      const existing = new Set(testTargets.map((e) => e.file));
      const depTests = tracker.graph.dependentsOf(abiChangedNames, { allowed: new Set(testByFile.keys()) });
      for (const f of depTests) {
        if (!existing.has(f)) { testTargets.push(testByFile.get(f)); existing.add(f); }
      }
    }
    if (testTargets.length) {
      const isFullTest = rebuild || testTargets.length === testEntries.length;
      const rt = await compileBatch(jdk, {
        entries: testTargets,
        out: lay.testOut,
        classpath: [lay.testOut, lay.out, ...deps, ...testLibs],
        sourcepath: [...lay.testSources, ...lay.sources],
        settings,
        work: lay.work,
        name: 'test',
        useProc: testUseProc,
        isFull: isFullTest,
        tracker,
        depsKey: testDepsKey,
        log,
      });
      diagnostics.push(...rt.diagnostics);
      compiled += testTargets.length;
    }
  }

  if (!compiled) log('▶ 沒有改過的檔案，不需要編譯', 'info');
  fs.writeFileSync(stampFile, stamp);
  tracker.lastStamp = stamp;
  tracker.graph.save();
  const classpath = [...(tests ? [lay.testOut] : []), lay.out, ...deps];
  return { layout: lay, classpath, deps, diagnostics, compiled, sourceRoots: [...lay.sources, ...lay.testSources] };
}

module.exports = {
  build,
  reactorOf,
  layout,
  findModule,
  sourceRootOf,
  packageOf,
  parseDiagnostics,
  pomSettings,
  exec,
  splitCp,
  staleSources,
  forkJvmArgs,
  hasAnnotationProcessors: abi.hasAnnotationProcessors,
  _resetTrackers: () => { abi.resetTrackers(); buildCache.resetCaches(); },
};
