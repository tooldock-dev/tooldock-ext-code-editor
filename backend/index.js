'use strict';
/**
 * 程式碼編輯器後端：專案清單、專案檔案樹、檔案讀寫、跨檔案搜尋與取代、Git 異動清單、比對內容、還原與檔案歷史。
 * 編輯中的內容在畫面上；後端只處理檔案系統與 git。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('../ui/code-core');
const files = require('./files');
const git = require('./git');
const search = require('./search');
const symbols = require('./symbols');
const decompiler = require('./decompile');
const edits = require('./edits');
const terminal = require('./terminal');
const P = require('./project');
const preview = require('./preview');
const jdks = require('./java/jdks');
const javaProps = require('./java/props');
const javaPom = require('./java/pom');
const { JavaRunner, JUNIT_JAR } = require('./java/run');
const javaBuild = require('./java/build');
const javaMaven = require('./java/maven');
const javacd = require('./java/javacd');
const jdkInstall = require('./java/jdk-install');
const cache = require('./cache');
const { JavaLspManager } = require('./java/lsp-manager');
const { LspManager } = require('./lsp/manager');
const lspCatalog = require('./lsp/catalog');

let ctx = null;
let pendingCommand = null; // 畫面還沒開時收到的指令：字串，或從其他工具開啟專案時的物件 { command, ... }

const setting = (k, d) => {
  const v = ctx.settings.get(`codeEditor.${k}`, d);
  return v === undefined ? d : v;
};
const exclude = () => setting('exclude', 'node_modules, .git, .svn, .hg, .DS_Store, Thumbs.db, __pycache__');
const gitPath = () => setting('gitPath', '') || undefined;
const javaPath = () => String(setting('javaPath', '') || '').trim();
const DEFAULT_SEARCH_EXCLUDE = 'Pods, DerivedData, .build, .expo, .next, .nuxt, .gradle, .dart_tool, .venv, venv, bower_components, coverage, *.min.js, *.min.css, *.map';
/** 搜尋與符號索引的範圍；useIgnore 為 false 時只套用檔案樹排除清單 */
const searchScope = (useIgnore = true) => ({
  exclude: exclude(),
  patterns: useIgnore ? String(setting('searchExclude', DEFAULT_SEARCH_EXCLUDE) || '') : '',
  gitignore: useIgnore && setting('searchUseGitignore', true) !== false,
});

/* ───────────── 專案 ───────────── */

const projects = () => ctx.storage.get('projects', []);

function project(id) {
  const p = projects().find((x) => x.id === id);
  if (!p) throw new Error('找不到這個專案');
  return p;
}

function addProject({ root, name }) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('資料夾路徑不正確');
  let st;
  try { st = fs.statSync(root); } catch { throw new Error('資料夾不存在'); }
  if (!st.isDirectory()) throw new Error('請選擇資料夾');
  const list = projects();
  const same = list.find((p) => path.resolve(p.root) === path.resolve(root));
  if (same) return { project: same, existed: true, projects: list };
  const p = {
    id: crypto.randomUUID(),
    name: String(name || '').trim().slice(0, 100) || path.basename(root) || root,
    root: path.resolve(root),
    createdAt: Date.now(),
  };
  const next = [...list, p];
  ctx.storage.set('projects', next);
  ctx.log.info(`建立專案「${p.name}」：${p.root}`);
  return { project: p, existed: false, projects: next };
}

function renameProject({ id, name }) {
  const n = String(name || '').trim().slice(0, 100);
  if (!n) throw new Error('專案名稱不能是空的');
  const next = projects().map((p) => (p.id === id ? { ...p, name: n } : p));
  ctx.storage.set('projects', next);
  return next;
}

function removeProject(id) {
  const gone = projects().find((p) => p.id === id);
  const next = projects().filter((p) => p.id !== id);
  if (gone) {
    symbols.forget(gone.root, { purge: !next.some((p) => p.root === gone.root) });
    if (bgCache) bgCache.forget(gone.root);
    if (javaLsp && !next.some((p) => p.root === gone.root)) javaLsp.stop(gone.root).catch(() => {});
    if (lspMgr && !next.some((p) => p.root === gone.root)) lspMgr.stopProject(gone.root).catch(() => {});
  }
  ctx.storage.set('projects', next);
  ctx.storage.delete(`state:${id}`);
  if (ctx.storage.get('lastProject') === id) ctx.storage.set('lastProject', next[0] ? next[0].id : null);
  return next;
}

/* ───────────── 從其他工具開啟專案（git-tool.project） ───────────── */

/** 接收 git-tool.project：建立或切換到同一個專案，有指定檔案時一併開啟 */
function importProject(pkg, info = {}) {
  let p;
  try {
    p = P.parsePayload(pkg && pkg.payload, { origin: info.origin });
  } catch (err) {
    // 平台不會顯示接收端的拒絕原因，自己告訴使用者（例如從交換檔選了程式碼編輯器）
    ctx.window.toast(err.message, 'warn').catch(() => {});
    return { status: 'rejected', message: err.message };
  }
  let proj = P.pickProject(projects(), p);
  let added = false;
  if (!proj) {
    const res = addProject({ root: p.root, name: p.name });
    proj = res.project;
    added = !res.existed;
  }
  ctx.storage.set('lastProject', proj.id);
  pendingCommand = { command: 'openProject', id: proj.id, file: p.file, line: p.line };
  ctx.ui.emit('command', { command: pendingCommand });
  const from = info.producer ? `（來自 ${info.producer.name}）` : '';
  ctx.log.info(`開啟專案「${proj.name}」${from}：${proj.root}${p.file ? `，檔案 ${p.file}` : ''}`);
  return {
    status: 'imported',
    message: `已在程式碼編輯器開啟「${proj.name}」${p.file ? `的 ${path.basename(p.file)}` : ''}`,
    data: { projectId: proj.id, root: proj.root, added },
  };
}

/* ───────────── Java：JDK、執行、測試、偵錯 ───────────── */

let runner = null;
let javaLsp = null;
let lspMgr = null;
let bgCache = null;
let jdkDownloadPromise = null;
let jdkList = null;
let jdkListAt = 0;

/** 電腦上的 JDK（加上使用者自己加的路徑）；一分鐘內用快取 */
async function listJdks(refresh = false) {
  if (refresh || !jdkList || Date.now() - jdkListAt > 60000) {
    jdkList = await jdks.discover(ctx.storage.get('jdks', []));
    jdkListAt = Date.now();
  }
  return jdkList;
}

/** 專案用的 JDK：專案設定 → 設定「java 執行檔」→ JAVA_HOME → 找到的最新 JDK */
async function projectJdk(root) {
  const cfg = javaProps.load(root);
  if (cfg.javaHome) {
    const j = await jdks.inspect(path.resolve(root, cfg.javaHome));
    if (!j) throw new Error(`這個專案指定的 JDK 不存在：${cfg.javaHome}（在「Java 環境」重新選擇）`);
    return { ...j, source: 'project' };
  }
  for (const [p, source] of [[javaPath(), 'setting'], [process.env.JAVA_HOME, 'JAVA_HOME']]) {
    if (!p) continue;
    const j = await jdks.inspect(p);
    if (j && j.javac) return { ...j, source };
  }
  const j = (await listJdks()).find((x) => x.javac && !x.missing);
  return j ? { ...j, source: 'auto' } : null;
}

/** 專案裡的 Java 原始碼資料夾（附加偵錯器時用來把類別對應回檔案） */
function javaSourceRoots(root) {
  const out = [];
  const visit = (dir, depth) => {
    // Maven 模組：照 pom.xml 的 sourceDirectory 等設定（可能在模組外面）
    const lay = fs.existsSync(path.join(dir, 'pom.xml')) ? javaPom.sourceLayout(dir) : null;
    const dirs = lay ? [...lay.sources, ...lay.testSources] : ['src/main/java', 'src/test/java'].map((sub) => path.join(dir, ...sub.split('/')));
    for (const d of dirs) if (fs.existsSync(d) && !out.includes(d)) out.push(d);
    if (depth >= 3) return;
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (e.isDirectory() && !/^(\.|node_modules$|target$|build$|src$|out$)/.test(e.name)) visit(path.join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  if (!out.length) out.push(fs.existsSync(path.join(root, 'src')) ? path.join(root, 'src') : root);
  return out;
}

function startRunner() {
  runner = new JavaRunner({ resolveJdk: projectJdk });
  // 輸出每 50 ms 合併送一次，大量輸出時畫面才跟得上
  const buf = new Map();
  let timer = null;
  const flush = () => {
    timer = null;
    for (const [key, text] of buf) {
      const [runId, stream] = key.split(':');
      ctx.ui.emit('javaOutput', { runId: Number(runId), stream, text });
    }
    buf.clear();
  };
  runner.on('output', ({ runId, stream, text }) => {
    const key = `${runId}:${stream}`;
    // 不同串流交錯時先送出，保持順序
    if (!buf.has(key) && buf.size) flush();
    buf.set(key, (buf.get(key) || '') + text);
    if (!timer) timer = setTimeout(flush, 50);
  });
  const now = (name) => (e) => { if (buf.size) flush(); ctx.ui.emit(name, e); };
  runner.on('run', now('javaRun'));
  runner.on('debug', now('javaDebug'));
  runner.on('tests', now('javaTests'));
  runner.on('diagnostics', now('javaDiagnostics'));
}

/**
 * 存檔時在背景預先編譯 .java，按下執行時就不用等編譯（VS Code 的 Java 擴充也是存檔時建置）。
 * 只在這個模組已經用編輯器執行過（有 build.stamp）、Maven 相依套件的快取還有效（pom.xml 沒改）時才做，
 * 不會在背景執行 mvn。失敗時不顯示：按下執行時會再編譯一次並列出錯誤。
 */
const precompile = { timers: new Map() };

function precompileSoon(root, file) {
  if (!file.endsWith('.java')) return;
  let lay;
  try { lay = javaBuild.layout(root, file); } catch { return; }
  if (!fs.existsSync(path.join(lay.work, 'build.stamp'))) return;
  let deps = null;
  if (lay.kind === 'maven') {
    const st = javaMaven.status(lay); // 只用已同步的相依套件，不在背景執行 mvn
    if (!st.ready) return;
    deps = st.deps;
  }
  clearTimeout(precompile.timers.get(lay.root));
  const t = setTimeout(async () => {
    precompile.timers.delete(lay.root);
    try {
      const jdk = await projectJdk(root);
      if (!jdk || !jdk.javac) return;
      const tests = lay.testSources.some((d) => file.startsWith(d + path.sep));
      const r = await javaBuild.build({ projectRoot: root, file, jdk, tests, deps, testLibs: [JUNIT_JAR] });
      if (r.compiled) ctx.ui.emit('javaPrecompiled', { file, compiled: r.compiled });
    } catch { /* 按下執行時再顯示錯誤 */ }
  }, 120);
  if (t.unref) t.unref();
  precompile.timers.set(lay.root, t);
}

/* ───────────── 啟用 ───────────── */

exports.activate = (context) => {
  ctx = context;
  const h = (name, fn) => ctx.ui.handle(name, fn);
  const cacheMB = Math.max(0, Number(setting('searchCacheMB', 128)) || 0);
  symbols.configure({ dataDir: ctx.paths && ctx.paths.data, watch: true, searchCacheBytes: cacheMB * 1024 * 1024 });
  if (ctx.paths && ctx.paths.data) {
    javacd.configure({ dir: path.join(ctx.paths.data, 'javacd') });
    jdks.configure({ managedDir: path.join(ctx.paths.data, 'jdks') });
  }
  bgCache = new cache.BackgroundCache();
  if (ctx.paths && ctx.paths.data && setting('backgroundCacheWarmup', true) !== false) {
    bgCache.schedulePrune(() => {
      cache.prune({
        dataDir: ctx.paths.data,
        activeRoots: projects().map((p) => p.root),
      });
    }, 15000);
  }
  const hasJavaFiles = (root) => {
    try {
      if (fs.existsSync(path.join(root, 'pom.xml'))) return true;
      for (const dir of [root, path.join(root, 'src')]) {
        if (!fs.existsSync(dir)) continue;
        if (fs.readdirSync(dir).some((n) => n.endsWith('.java'))) return true;
      }
      return fs.existsSync(path.join(root, 'src', 'main', 'java'));
    } catch { return false; }
  };
  const warmupProject = (root) => {
    if (!bgCache || !root) return false;
    return bgCache.warmup(root, {
      symbolsRefresh: () => symbols.refresh(root, searchScope(true)),
      prewarmJavacd: async () => {
        if (!hasJavaFiles(root)) return;
        const jdk = await projectJdk(root).catch(() => null);
        if (!jdk) return;
        await javacd.prewarm(jdk).catch(() => {});
        // 若模組已執行過且 Maven 快取就緒，背景預編任何過期檔，讓首次按 ▶ 零編譯等待
        const pom = path.join(root, 'pom.xml');
        if (fs.existsSync(pom)) {
          try {
            const lay = javaBuild.layout(root, pom);
            if (fs.existsSync(path.join(lay.work, 'build.stamp'))) {
              const st = javaMaven.status(lay);
              if (st.ready) {
                await javaBuild.build({ projectRoot: root, file: pom, jdk, deps: st.deps, testLibs: [JUNIT_JAR] }).catch(() => {});
              }
            }
          } catch { /* 忽略背景預熱錯誤 */ }
        }
      },
    });
  };
  javaLsp = new JavaLspManager({
    dataDir: ctx.paths && ctx.paths.data,
    getSettings: () => ({
      javaLspAutoStart: setting('javaLspAutoStart', false),
      javaLspPath: setting('javaLspPath', ''),
      javaLspJavaPath: setting('javaLspJavaPath', ''),
      javaLspVmArgs: setting('javaLspVmArgs', '-Xmx1G'),
    }),
    resolveJdk: projectJdk,
    listJdks: () => listJdks(),
    edits,
  });
  javaLsp.on('status', (e) => ctx.ui.emit('javaLspStatus', e));
  javaLsp.on('diagnostics', (e) => ctx.ui.emit('javaLspDiagnostics', e));
  lspMgr = new LspManager({
    dataDir: ctx.paths && ctx.paths.data,
    getSettings: () => ({
      lspAutoSuggest: setting('lspAutoSuggest', true),
      lspAutoStart: setting('lspAutoStart', true),
      lspAutoInstall: setting('lspAutoInstall', false),
      lspPaths: setting('lspPaths', ''),
      exclude: exclude(),
    }),
    javaLsp,
    edits,
  });
  lspMgr.on('status', (e) => ctx.ui.emit('lspStatus', e));
  lspMgr.on('diagnostics', (e) => ctx.ui.emit('lspDiagnostics', e));
  lspMgr.on('installProgress', (e) => ctx.ui.emit('lspInstallProgress', e));

  h('info', () => {
    const last = ctx.storage.get('lastProject', null);
    return {
      settings: ctx.settings.all(),
      projects: projects(),
      lastProject: last,
      state: last ? ctx.storage.get(`state:${last}`, null) : null,
      recent: ctx.storage.get('recent', []),
      keybindings: ctx.storage.get('keybindings', {}),
      lspDismissed: ctx.storage.get('lspDismissed', {}),
      platform: ctx.platform.version,
      sep: path.sep,
    };
  });

  // 專案
  h('addProject', (opts) => addProject(opts));
  h('projects', () => projects());
  h('renameProject', (opts) => renameProject(opts));
  h('removeProject', (id) => removeProject(id));
  h('selectProject', (id) => {
    ctx.storage.set('lastProject', id);
    if (id && setting('backgroundCacheWarmup', true) !== false) {
      const p = projects().find((x) => x.id === id);
      if (p) warmupProject(p.root);
    }
    return id ? ctx.storage.get(`state:${id}`, null) : null;
  });
  h('saveState', ({ id, state }) => {
    if (id) ctx.storage.set(`state:${id}`, state);
    return true;
  });

  // 檔案樹
  h('listDir', ({ id, rel }) => files.listDir(project(id).root, rel || '', exclude()));
  h('listFiles', (arg) => {
    const id = typeof arg === 'object' && arg ? arg.id : arg;
    const rawDir = typeof arg === 'object' && arg ? arg.dir : '';
    const rawDepth = typeof arg === 'object' && arg ? arg.maxDepth : 0;
    const start = C.normalizeSearchDir(rawDir);
    if (start === null) throw new Error('搜尋資料夾必須在專案內');
    const maxDepth = C.normalizeSearchDepth(rawDepth);
    const { links, ...r } = files.listFiles(project(id).root, exclude(), undefined, { start, maxDepth });
    return r;
  });
  h('create', ({ id, dir, name, isDir }) => files.create(project(id).root, dir || '', name, isDir));
  h('rename', ({ id, rel, name }) => files.rename(project(id).root, rel, name));

  // 檔案
  h('read', (file) => {
    const doc = files.readText(file);
    return doc;
  });
  h('write', (doc) => {
    const r = files.writeText(doc);
    const p = doc && doc.file ? projects().find((x) => files.inside(x.root, doc.file)) : null;
    if (p) {
      precompileSoon(p.root, doc.file);
      const client = javaLsp && javaLsp.clientOf(p.root);
      if (client) {
        const base = path.basename(doc.file);
        if (doc.file.endsWith('.java')) client.didSave(doc.file, doc.text);
        else if (/^(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?)$/.test(base)) {
          client.didChangeWatchedFiles([{ file: doc.file, type: 2 }]);
        }
      }
      if (lspMgr) {
        const match = lspCatalog.matchFile(doc.file, { text: doc.text });
        const gc = match.primary && match.primary !== 'java' ? lspMgr.clientOf(p.root, match.primary) : null;
        if (gc && gc.state === 'ready') gc.didSave(doc.file, doc.text);
        const base = path.basename(doc.file);
        if (/^(tsconfig\.json|jsconfig\.json|package\.json|pyproject\.toml|go\.mod|Cargo\.toml|compile_commands\.json|CMakeLists\.txt)$/.test(base)) {
          for (const c of lspMgr.clientsForProject(p.root)) {
            if (c.state === 'ready') c.didChangeWatchedFiles([{ file: doc.file, type: 2 }]);
          }
        }
      }
    }
    return r;
  });
  h('stat', (file) => {
    try { return { mtime: fs.statSync(file).mtimeMs }; } catch { return null; }
  });
  h('rememberRecent', (file) => {
    const recent = [file, ...ctx.storage.get('recent', []).filter((f) => f !== file)].slice(0, 15);
    ctx.storage.set('recent', recent);
    return recent;
  });
  h('reveal', (file) => ctx.shell.showItemInFolder(file));
  // 圖片分頁（png、jpg、gif、webp…）：base64，單張 20 MB
  h('readImage', (file) => preview.readImage(file));
  // PDF 分頁：base64，上限 50 MB
  h('readPdf', (file) => preview.readPdf(file));
  // Markdown 預覽的本機圖片 → data: URL（限制在專案資料夾，或文件所在的資料夾）
  h('previewAsset', ({ id, file, src }) => {
    let root = null;
    try { root = id ? project(id).root : null; } catch { root = null; }
    return preview.assetDataUrl({ file, src, root });
  });
  // 在終端機開啟專案裡的資料夾；rel 是檔案時開它所在的資料夾
  h('openTerminal', ({ id, rel }) => {
    let dir = files.resolveIn(project(id).root, rel || '');
    try { if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir); } catch { throw new Error('資料夾不存在'); }
    return terminal.open(dir, setting('terminal', ''));
  });

  // 自訂快捷鍵：{ 功能 id: [組合鍵…] }，只存和預設不同的
  h('setKeybindings', (map) => {
    const clean = {};
    if (map && typeof map === 'object') {
      for (const [id, list] of Object.entries(map)) {
        if (/^[\w.-]{1,64}$/.test(id) && Array.isArray(list)) clean[id] = list.filter((k) => typeof k === 'string' && k.length <= 64).slice(0, 8);
      }
    }
    ctx.storage.set('keybindings', clean);
    return clean;
  });

  // Java：環境（JDK）、執行／偵錯 main 與 JUnit、附加偵錯器
  startRunner();
  h('javaEnv', async ({ id, refresh }) => {
    const root = project(id).root;
    const list = await listJdks(!!refresh);
    let jdk = null;
    let error = '';
    try { jdk = await projectJdk(root); } catch (e) { error = e.message; }
    return {
      jdks: list, config: javaProps.load(root), jdk, error,
      kind: fs.existsSync(path.join(root, 'pom.xml')) ? 'maven' : 'plain',
      configDir: path.join(root, javaProps.DIR),
    };
  });
  h('javaSetConfig', ({ id, config }) => {
    const root = project(id).root;
    const clean = {};
    for (const k of ['javaHome', ...javaProps.EDITOR_KEYS]) if (config && k in config) clean[k] = String(config[k] ?? '').slice(0, 4000);
    return javaProps.save(root, clean);
  });
  h('javaAddJdk', async (p) => {
    const j = await jdks.inspect(String(p || ''));
    if (!j) throw new Error('這個資料夾不是 JDK（找不到 bin/java）');
    const list = ctx.storage.get('jdks', []).filter((x) => x !== j.home);
    ctx.storage.set('jdks', [j.home, ...list].slice(0, 50));
    return { jdk: j, jdks: await listJdks(true) };
  });
  h('javaRemoveJdk', async (home) => {
    ctx.storage.set('jdks', ctx.storage.get('jdks', []).filter((x) => x !== home));
    return listJdks(true);
  });
  h('javaDownloadJdk', async ({ id, feature } = {}) => {
    if (!ctx.paths || !ctx.paths.data) throw new Error('沒有可用的資料夾存放 JDK');
    if (jdkDownloadPromise) throw new Error('正在下載 JDK，請稍候');
    const ver = Number(feature) || 21;
    jdkDownloadPromise = jdkInstall.downloadJdk({
      dataDir: ctx.paths.data,
      feature: ver,
      onProgress: (p) => ctx.ui.emit('javaJdkDownloadProgress', p),
    }).finally(() => { jdkDownloadPromise = null; });
    const j = await jdkDownloadPromise;
    const list = ctx.storage.get('jdks', []).filter((x) => x !== j.home);
    ctx.storage.set('jdks', [j.home, ...list].slice(0, 50));
    const allJdks = await listJdks(true);
    let envJdk = null;
    if (id) envJdk = await projectJdk(project(id).root).catch(() => null);
    return { jdk: j, jdks: allJdks, currentJdk: envJdk };
  });
  h('cacheInfo', ({ id } = {}) => {
    const projectRoot = id ? (projects().find((x) => x.id === id) || {}).root || null : null;
    return cache.inspect({ dataDir: ctx.paths && ctx.paths.data, projectRoot });
  });
  h('cacheClear', async ({ id, scopes } = {}) => {
    const projectRoot = id ? (projects().find((x) => x.id === id) || {}).root || null : null;
    const res = await cache.clear({
      scopes: scopes || ['all'],
      dataDir: ctx.paths && ctx.paths.data,
      projectRoot,
      hooks: {
        beforeClearSymbols: () => { symbols.close(); if (bgCache) bgCache.resetWarmed(); },
        beforeClearJavacd: () => javacd.stopAll(),
        beforeClearJdtls: () => (javaLsp ? javaLsp.stopAll() : Promise.resolve()),
      },
    });
    return res;
  });
  h('cacheWarmup', ({ id } = {}) => {
    const p = id ? project(id) : null;
    if (!p || !bgCache) return { started: false };
    bgCache.forget(p.root);
    return { started: warmupProject(p.root) };
  });
  h('cachePrune', ({ id } = {}) => {
    const projectRoot = id ? (projects().find((x) => x.id === id) || {}).root || null : null;
    const r = cache.prune({
      dataDir: ctx.paths && ctx.paths.data,
      activeRoots: projects().map((p) => p.root),
    });
    return { ...r, info: cache.inspect({ dataDir: ctx.paths && ctx.paths.data, projectRoot }) };
  });
  // 開啟 Java 檔案時先啟動常駐 javac 並暖機（背景進行，不等待）
  h('javaPrewarm', async ({ id }) => {
    const jdk = await projectJdk(project(id).root).catch(() => null);
    if (jdk) javacd.prewarm(jdk).catch(() => {});
    return !!jdk;
  });
  h('javaRun', ({ id, file, kind, className, method, debug, rebuild }) => {
    if (!/^[\w$.]+$/.test(String(className || ''))) throw new Error('類別名稱不正確');
    if (method && !/^[\w$]+$/.test(String(method))) throw new Error('方法名稱不正確');
    const root = project(id).root;
    // 清除尚未觸發的預編譯計時器，避免重複觸發編譯
    try {
      const lay = javaBuild.layout(root, file);
      const t = precompile.timers.get(lay.root);
      if (t) { clearTimeout(t); precompile.timers.delete(lay.root); }
    } catch { /* 忽略 */ }
    return runner.start({ root, file, kind: kind === 'test' ? 'test' : 'main', className, method: method || '', debug: !!debug, rebuild: !!rebuild });
  });
  h('javaAttach', ({ id, host, port, reattach }) => {
    const root = project(id).root;
    const h0 = String(host || '127.0.0.1');
    const p0 = Number(port) || 5005;
    if (p0 < 1 || p0 > 65535) throw new Error('連接埠不正確');
    return runner.attach({ root, host: h0, port: p0, reattach: reattach !== false, sourceRoots: javaSourceRoots(root) });
  });
  h('javaMavenSync', ({ id, file }) => {
    const root = project(id).root;
    const f = file ? path.resolve(String(file)) : '';
    if (f && !javaPom.inside(root, f)) throw new Error('檔案不在專案裡');
    return runner.syncMaven({ root, file: f });
  });
  h('javaStop', (runId) => runner.stop(runId));
  h('javaInput', ({ runId, text }) => runner.input(runId, String(text)));
  h('javaRuns', () => runner.list());
  h('javaClearRuns', () => runner.clear());
  h('javaBreakpoints', ({ file, lines }) => runner.setBreakpoints(file, lines));
  h('javaDebug', ({ runId, op, ...arg }) => runner.debug(runId, op, arg));

  // Java LSP（Eclipse jdt.ls，選用／背景啟用）
  h('javaLspStatus', ({ id } = {}) => javaLsp.status(id ? project(id).root : ''));
  h('javaLspStart', ({ id, openDocs }) => javaLsp.start(project(id).root, { openDocs: Array.isArray(openDocs) ? openDocs : [] }));
  h('javaLspStop', ({ id }) => javaLsp.stop(project(id).root));
  h('javaLspRestart', ({ id, clean, openDocs }) => javaLsp.restart(project(id).root, { clean: !!clean, openDocs: Array.isArray(openDocs) ? openDocs : [] }));
  h('javaLspDownload', async ({ id } = {}) => {
    const server = await javaLsp.download((p) => ctx.ui.emit('javaLspDownloadProgress', p));
    const st = id ? await javaLsp.status(project(id).root) : null;
    return { server, status: st };
  });
  h('javaLspSync', ({ id, op, file, text }) => {
    const client = javaLsp.clientOf(project(id).root);
    if (!client || !file) return false;
    if (op === 'open') client.didOpen(file, text);
    else if (op === 'change') client.didChange(file, text);
    else if (op === 'save') client.didSave(file, text);
    else if (op === 'close') client.didClose(file);
    return true;
  });
  h('javaLspDefinition', async ({ id, file, line, col }) => {
    const root = project(id).root;
    const locs = await javaLsp.requireReady(root).definition(file, line, col);
    return { items: javaLsp.enrichLocations(root, locs) };
  });
  h('javaLspImplementation', async ({ id, file, line, col }) => {
    const root = project(id).root;
    const locs = await javaLsp.requireReady(root).implementation(file, line, col);
    return { items: javaLsp.enrichLocations(root, locs) };
  });
  h('javaLspTypeDefinition', async ({ id, file, line, col }) => {
    const root = project(id).root;
    const locs = await javaLsp.requireReady(root).typeDefinition(file, line, col);
    return { items: javaLsp.enrichLocations(root, locs) };
  });
  h('javaLspSignatureHelp', ({ id, file, line, col, triggerCharacter }) => (
    javaLsp.requireReady(project(id).root).signatureHelp(file, line, col, triggerCharacter || '')
  ));
  h('javaLspFormat', ({ id, file, range, tabSize, insertSpaces }) => {
    const client = javaLsp.requireReady(project(id).root);
    const opts = { tabSize: tabSize || 4, insertSpaces: insertSpaces !== false };
    if (range) {
      return client.rangeFormatting(file, range.line, range.col, range.endLine, range.endCol, opts);
    }
    return client.formatting(file, opts);
  });
  h('javaLspDocumentSymbols', async ({ id, file }) => {
    const root = project(id).root;
    const syms = await javaLsp.requireReady(root).documentSymbols(file);
    return { items: javaLsp.enrichLocations(root, syms) };
  });
  h('javaLspClassContent', async ({ id, uri }) => {
    const text = await javaLsp.requireReady(project(id).root).classFileContents(uri);
    return { uri, text };
  });
  h('javaLspReferences', async ({ id, file, line, col, includeDeclaration }) => {
    const root = project(id).root;
    const locs = await javaLsp.requireReady(root).references(file, line, col, { includeDeclaration });
    return { items: javaLsp.enrichLocations(root, locs) };
  });
  h('javaLspHover', ({ id, file, line, col }) => javaLsp.requireReady(project(id).root).hover(file, line, col));
  h('javaLspCompletion', ({ id, file, line, col, triggerCharacter }) => javaLsp.requireReady(project(id).root).completion(file, line, col, triggerCharacter || ''));
  h('javaLspCompletionResolve', ({ id, item }) => javaLsp.requireReady(project(id).root).resolveCompletion(item));
  h('javaLspPrepareRename', ({ id, file, line, col }) => javaLsp.requireReady(project(id).root).prepareRename(file, line, col));
  h('javaLspRename', async ({ id, file, line, col, newName, openFiles }) => {
    const root = project(id).root;
    const edit = await javaLsp.requireReady(root).rename(file, line, col, newName);
    return javaLsp.applyWorkspaceEdit(root, edit, { label: `重新命名為 ${newName}`, openFiles: Array.isArray(openFiles) ? openFiles : [] });
  });
  h('javaLspCodeActions', ({ id, file, line, col, endLine, endCol, diagnostics, only }) => (
    javaLsp.requireReady(project(id).root).codeActions(file, line, col, endLine || line, endCol || col, { diagnostics: Array.isArray(diagnostics) ? diagnostics : [], only })
  ));
  h('javaLspCodeActionResolve', ({ id, action }) => (
    javaLsp.requireReady(project(id).root).resolveCodeAction(action)
  ));
  h('javaLspExecuteCommand', async ({ id, command, arguments: args, label, openFiles }) => {
    const root = project(id).root;
    const { result, edits: captured } = await javaLsp.requireReady(root).executeCommand(command, args);
    if (!captured.length) return { result, applied: null };
    const merged = { files: [], renames: [] };
    for (const e of captured) {
      if (e && Array.isArray(e.files)) merged.files.push(...e.files);
      if (e && Array.isArray(e.renames)) merged.renames.push(...e.renames);
    }
    const applied = javaLsp.applyWorkspaceEdit(root, merged, { label: label || command, openFiles: Array.isArray(openFiles) ? openFiles : [] });
    return { result, applied };
  });
  h('javaLspApplyEdit', ({ id, edit, label, openFiles }) => (
    javaLsp.applyWorkspaceEdit(project(id).root, edit, { label: label || '套用快速修正', openFiles: Array.isArray(openFiles) ? openFiles : [] })
  ));
  h('javaLspCallHierarchy', async ({ id, op, file, line, col, item }) => {
    const root = project(id).root;
    const client = javaLsp.requireReady(root);
    if (op === 'prepare') {
      const items = await client.callHierarchyPrepare(file, line, col);
      return { items: javaLsp.enrichLocations(root, items) };
    }
    if (op === 'incoming') {
      const incoming = await client.callHierarchyIncoming(item);
      const froms = javaLsp.enrichLocations(root, incoming.map((c) => c.from));
      return {
        items: incoming.map((c, idx) => ({ from: froms[idx], fromRanges: c.fromRanges })),
      };
    }
    if (op === 'outgoing') {
      const outgoing = await client.callHierarchyOutgoing(item);
      const tos = javaLsp.enrichLocations(root, outgoing.map((c) => c.to));
      return {
        items: outgoing.map((c, idx) => ({ to: tos[idx], fromRanges: c.fromRanges })),
      };
    }
    return { items: [] };
  });
  h('javaLspWorkspaceSymbols', async ({ id, query }) => {
    const root = project(id).root;
    const items = await javaLsp.requireReady(root).workspaceSymbols(query);
    return { items: javaLsp.enrichLocations(root, items) };
  });

  // 通用多語言 LSP 與檔案偵測自動安裝輔助
  h('lspDetect', ({ id } = {}) => lspMgr.detect(id ? project(id).root : ''));
  h('lspForFile', ({ id, file, text }) => lspMgr.recommendForFile(id ? project(id).root : '', file, { text }));
  h('lspInstall', async ({ id, serverId }) => {
    const result = await lspMgr.install(serverId);
    const detection = await lspMgr.detect(id ? project(id).root : '');
    return { result, detection };
  });
  h('lspUninstall', async ({ id, serverId }) => {
    const result = await lspMgr.uninstall(serverId);
    const detection = await lspMgr.detect(id ? project(id).root : '');
    return { result, detection };
  });
  h('lspDismiss', ({ serverId, value }) => {
    const map = { ...(ctx.storage.get('lspDismissed', {}) || {}) };
    if (!serverId) {
      ctx.storage.set('lspDismissed', {});
      return {};
    }
    if (value === false) delete map[serverId];
    else map[serverId] = true;
    ctx.storage.set('lspDismissed', map);
    return map;
  });
  h('lspStart', ({ id, serverId, openDocs }) => (
    lspMgr.start(project(id).root, serverId, { openDocs: Array.isArray(openDocs) ? openDocs : [] })
  ));
  h('lspStop', ({ id, serverId }) => lspMgr.stop(project(id).root, serverId));
  h('lspRestart', ({ id, serverId, openDocs }) => (
    lspMgr.restart(project(id).root, serverId, { openDocs: Array.isArray(openDocs) ? openDocs : [] })
  ));
  h('lspSync', ({ id, serverId, op, file, text }) => {
    const client = lspMgr.clientOf(project(id).root, serverId);
    if (!client || !file) return false;
    if (op === 'open') client.didOpen(file, text);
    else if (op === 'change') client.didChange(file, text);
    else if (op === 'save') client.didSave(file, text);
    else if (op === 'close') client.didClose(file);
    return true;
  });
  h('lspDefinition', async ({ id, serverId, file, line, col }) => {
    const root = project(id).root;
    const locs = await lspMgr.requireReady(root, serverId).definition(file, line, col);
    return { items: lspMgr.enrichLocations(root, locs) };
  });
  h('lspImplementation', async ({ id, serverId, file, line, col }) => {
    const root = project(id).root;
    const locs = await lspMgr.requireReady(root, serverId).implementation(file, line, col);
    return { items: lspMgr.enrichLocations(root, locs) };
  });
  h('lspTypeDefinition', async ({ id, serverId, file, line, col }) => {
    const root = project(id).root;
    const locs = await lspMgr.requireReady(root, serverId).typeDefinition(file, line, col);
    return { items: lspMgr.enrichLocations(root, locs) };
  });
  h('lspReferences', async ({ id, serverId, file, line, col, includeDeclaration }) => {
    const root = project(id).root;
    const locs = await lspMgr.requireReady(root, serverId).references(file, line, col, { includeDeclaration });
    return { items: lspMgr.enrichLocations(root, locs) };
  });
  h('lspHover', ({ id, serverId, file, line, col }) => (
    lspMgr.requireReady(project(id).root, serverId).hover(file, line, col)
  ));
  h('lspCompletion', ({ id, serverId, file, line, col, triggerCharacter }) => (
    lspMgr.requireReady(project(id).root, serverId).completion(file, line, col, triggerCharacter || '')
  ));
  h('lspCompletionResolve', ({ id, serverId, item }) => (
    lspMgr.requireReady(project(id).root, serverId).resolveCompletion(item)
  ));
  h('lspSignatureHelp', ({ id, serverId, file, line, col, triggerCharacter }) => (
    lspMgr.requireReady(project(id).root, serverId).signatureHelp(file, line, col, triggerCharacter || '')
  ));
  h('lspFormat', ({ id, serverId, file, range, tabSize, insertSpaces }) => {
    const client = lspMgr.requireReady(project(id).root, serverId);
    const opts = { tabSize: tabSize || 4, insertSpaces: insertSpaces !== false };
    if (range) return client.rangeFormatting(file, range.line, range.col, range.endLine, range.endCol, opts);
    return client.formatting(file, opts);
  });
  h('lspDocumentSymbols', async ({ id, serverId, file }) => {
    const root = project(id).root;
    const syms = await lspMgr.requireReady(root, serverId).documentSymbols(file);
    return { items: lspMgr.enrichLocations(root, syms) };
  });
  h('lspWorkspaceSymbols', async ({ id, serverId, query }) => {
    const root = project(id).root;
    if (serverId) {
      const items = await lspMgr.requireReady(root, serverId).workspaceSymbols(query);
      return { items: lspMgr.enrichLocations(root, items) };
    }
    const merged = [];
    for (const c of lspMgr.clientsForProject(root)) {
      if (c.state !== 'ready') continue;
      const items = await c.workspaceSymbols(query).catch(() => []);
      merged.push(...lspMgr.enrichLocations(root, items));
    }
    return { items: merged };
  });
  h('lspPrepareRename', ({ id, serverId, file, line, col }) => (
    lspMgr.requireReady(project(id).root, serverId).prepareRename(file, line, col)
  ));
  h('lspRename', async ({ id, serverId, file, line, col, newName, openFiles }) => {
    const root = project(id).root;
    const edit = await lspMgr.requireReady(root, serverId).rename(file, line, col, newName);
    return lspMgr.applyWorkspaceEdit(root, edit, { label: `重新命名為 ${newName}`, openFiles: Array.isArray(openFiles) ? openFiles : [] });
  });
  h('lspCodeActions', ({ id, serverId, file, line, col, endLine, endCol, diagnostics, only }) => (
    lspMgr.requireReady(project(id).root, serverId).codeActions(file, line, col, endLine || line, endCol || col, { diagnostics: Array.isArray(diagnostics) ? diagnostics : [], only })
  ));
  h('lspCodeActionResolve', ({ id, serverId, action }) => (
    lspMgr.requireReady(project(id).root, serverId).resolveCodeAction(action)
  ));
  h('lspExecuteCommand', async ({ id, serverId, command, arguments: args, label, openFiles }) => {
    const root = project(id).root;
    const { result, edits: captured } = await lspMgr.requireReady(root, serverId).executeCommand(command, args);
    if (!captured.length) return { result, applied: null };
    const merged = { files: [], renames: [] };
    for (const e of captured) {
      if (e && Array.isArray(e.files)) merged.files.push(...e.files);
      if (e && Array.isArray(e.renames)) merged.renames.push(...e.renames);
    }
    const applied = lspMgr.applyWorkspaceEdit(root, merged, { label: label || command, openFiles: Array.isArray(openFiles) ? openFiles : [] });
    return { result, applied };
  });
  h('lspApplyEdit', ({ id, edit, label, openFiles }) => (
    lspMgr.applyWorkspaceEdit(project(id).root, edit, { label: label || '套用快速修正', openFiles: Array.isArray(openFiles) ? openFiles : [] })
  ));
  h('lspCallHierarchy', async ({ id, serverId, op, file, line, col, item }) => {
    const root = project(id).root;
    const client = lspMgr.requireReady(root, serverId);
    if (op === 'prepare') {
      const items = await client.callHierarchyPrepare(file, line, col);
      return { items: lspMgr.enrichLocations(root, items) };
    }
    if (op === 'incoming') {
      const incoming = await client.callHierarchyIncoming(item);
      const froms = lspMgr.enrichLocations(root, incoming.map((c) => c.from));
      return { items: incoming.map((c, idx) => ({ from: froms[idx], fromRanges: c.fromRanges })) };
    }
    if (op === 'outgoing') {
      const outgoing = await client.callHierarchyOutgoing(item);
      const tos = lspMgr.enrichLocations(root, outgoing.map((c) => c.to));
      return { items: outgoing.map((c, idx) => ({ to: tos[idx], fromRanges: c.fromRanges })) };
    }
    return { items: [] };
  });

  // Git
  h('gitStatus', (id) => git.status(project(id).root, gitPath()));
  h('gitDiff', async ({ id, top, area, path: rel, orig }) => {
    const p = project(id);
    // top 必須是這個專案所在的儲存庫
    const real = await git.topLevel(p.root, gitPath());
    if (!real || path.resolve(top) !== real) throw new Error('儲存庫已變更，請重新整理');
    return git.diffSides(real, { area, path: rel, orig }, gitPath());
  });

  /** 專案所在的儲存庫；畫面傳來的 top 必須相同（避免切換專案後誤用舊的路徑） */
  const repoOf = async (id, top) => {
    const p = project(id);
    const real = await git.topLevel(p.root, gitPath());
    if (!real || path.resolve(String(top || '')) !== real) throw new Error('儲存庫已變更，請重新整理');
    return { p, top: real };
  };
  const done = (op, extra) => ({ ...extra, undoId: edits.commit(op) });

  // 跨檔案搜尋與取代
  // stream：畫面給的這次搜尋代號，有的話邊搜尋邊以 searchProgress 事件送出結果
  // 同時啟用 Trigram 倒排索引於字面與 Regex 查詢，並享有記憶體內容快取
  h('search', async ({ id, useIgnore, stream, ...opts }) => {
    const root = project(id).root;
    const index = setting('searchIndex', true) !== false ? await symbols.wordFilter(root, searchScope(true)) : null;
    return search.search(root, opts, searchScope(useIgnore !== false),
      stream ? (p) => ctx.ui.emit('searchProgress', { stream, ...p }) : null, index);
  });
  h('cancelSearch', () => { search.cancel(); return true; });
  h('replaceInFiles', ({ id, label, items }) => {
    const op = edits.begin(label || '取代');
    const results = search.replaceInFiles(project(id).root, Array.isArray(items) ? items : [], op);
    const n = results.reduce((s, r) => s + r.count, 0);
    if (n) ctx.log.info(`跨檔案取代：${results.filter((r) => r.ok).length} 個檔案、${n} 處`);
    return done(op, { results });
  });
  h('undo', (undoId) => edits.undo(undoId));

  // 跳到定義（符號索引）
  h('definitions', ({ id, ...o }) => symbols.definitions(project(id).root, searchScope(true), o));
  // 符號搜尋（整個專案、類別成員）與找呼叫者
  h('workspaceSymbols', ({ id, ...o }) => symbols.workspaceSymbols(project(id).root, searchScope(true), o));
  h('callers', ({ id, ...o }) => symbols.callers(project(id).root, searchScope(true), o));

  // .class 反編譯：回傳和 read 相同形狀的文件（唯讀）
  h('decompile', async (file) => {
    const st = fs.statSync(file);
    const r = await decompiler.decompile(file, { javaPath: javaPath() });
    return {
      file, name: path.basename(file), size: st.size, mtime: st.mtimeMs,
      text: r.text, eol: '\n', bom: false, encoding: 'utf8', readOnly: true, decompiled: r.engine, note: r.note,
    };
  });

  // Git 還原與檔案歷史
  h('gitRestore', async ({ id, top, items }) => {
    const r = await repoOf(id, top);
    const op = edits.begin('還原 Git 變更');
    const results = await git.restore(r.top, r.p.root, Array.isArray(items) ? items : [], op, gitPath());
    return done(op, { results });
  });
  h('gitRevertHunk', async ({ id, top, path: rel, hunk }) => {
    const r = await repoOf(id, top);
    const op = edits.begin('還原一段變更');
    const res = await git.revertHunk(r.top, r.p.root, rel, hunk, op, gitPath());
    return done(op, res);
  });
  h('gitLog', async ({ id, top, path: rel }) => {
    const r = await repoOf(id, top);
    return git.fileLog(r.top, r.p.root, rel, gitPath());
  });
  h('gitVersion', async ({ id, top, ...o }) => {
    const r = await repoOf(id, top);
    return git.versionSides(r.top, r.p.root, o, gitPath());
  });
  h('gitRestoreVersion', async ({ id, top, ...o }) => {
    const r = await repoOf(id, top);
    const op = edits.begin('還原成歷史版本');
    const res = await git.restoreVersion(r.top, r.p.root, o, op, gitPath());
    return done(op, res);
  });

  h('takePending', () => {
    const c = pendingCommand;
    pendingCommand = null;
    return c;
  });

  const toView = async (command) => {
    pendingCommand = command;
    await ctx.window.openView('codeEditor.main');
    ctx.ui.emit('command', { command });
  };
  ctx.subscriptions.push(
    ctx.commands.register('codeEditor.open', () => ctx.window.openView('codeEditor.main')),
    ctx.commands.register('codeEditor.addProject', () => toView('addProject')),
    ctx.commands.register('codeEditor.shareFile', () => toView('shareFile')),
    ctx.commands.register('codeEditor.shareProject', () => toView('shareProject')),
    ctx.commands.register('codeEditor.toggleMarkdownPreview', () => toView('toggleMdPreview')),
    ctx.commands.register('codeEditor.openFile', () => toView('openFile')),
    ctx.commands.register('codeEditor.showChanges', () => toView('showChanges')),
    ctx.commands.register('codeEditor.search', () => toView('search')),
    ctx.commands.register('codeEditor.keybindings', () => toView('keybindings')),
    ctx.commands.register('codeEditor.openTerminal', () => toView('openTerminal')),
    ctx.commands.register('codeEditor.lspManager', () => toView('lspManager')),
    ctx.settings.onDidChange((key) => {
      if (key === 'codeEditor.searchCacheMB') {
        const mb = Math.max(0, Number(setting('searchCacheMB', 128)) || 0);
        symbols.configure({ searchCacheBytes: mb * 1024 * 1024 });
      }
      ctx.ui.emit('settingsChanged', { key, settings: ctx.settings.all() });
    }),
  );
};

/** contributes.exchange.imports 的 handler：接收 git-tool.project */
exports.importProject = (context, pkg, info) => {
  if (!ctx) ctx = context;
  return importProject(pkg, info);
};

exports.deactivate = () => {
  pendingCommand = null;
  if (runner) runner.dispose();
  runner = null;
  if (javaLsp) javaLsp.stopAll().catch(() => {});
  javaLsp = null;
  if (lspMgr) lspMgr.stopAll().catch(() => {});
  lspMgr = null;
  if (bgCache) bgCache.dispose();
  bgCache = null;
  for (const t of precompile.timers.values()) clearTimeout(t);
  precompile.timers.clear();
  javacd.stopAll();
  if (javaBuild._resetTrackers) javaBuild._resetTrackers();
  search.cancel();
  symbols.close();
};

// 測試用
exports._internal = { addProject, renameProject, removeProject, importProject, takePending: () => { const c = pendingCommand; pendingCommand = null; return c; }, setContext: (c) => { ctx = c; } };
