#!/usr/bin/env node
'use strict';
/**
 * 和 VS Code＋Red Hat Java（Language Support for Java）＋Debugger for Java 比較 Java 的啟動與偵錯時間。
 *
 *   node scripts/bench-vscode-java.js --jdk <JDK 資料夾> [--runs 5] [--warm-runs 3] [--ext ~/.vscode/extensions] [--out report.md]
 *
 * 不點畫面，而是直接驅動 VS Code 實際使用的兩個元件，照 VS Code 的做法：
 *   1. 語言伺服器 jdt.ls：用 Red Hat 擴充內建的 JRE、擴充的預設 vmargs 與啟動參數、擴充附的 config 資料夾，
 *      並載入 Debugger for Java 的 java-debug 外掛（和 VS Code 相同的 bundles）。
 *      「開啟到可以執行」= 啟動 jdt.ls 到收到 ServiceReady（VS Code 狀態列的 Java 圖示就緒）。
 *   2. 按 F5／Ctrl+F5：和 Debugger for Java 相同的順序呼叫 jdt.ls 的指令
 *      vscode.java.buildWorkspace → resolveClasspath → resolveJavaExecutable → startDebugSession，
 *      再用 DAP 連到偵錯介面卡：initialize、launch（internalConsole，執行時 noDebug）、setBreakpoints、configurationDone。
 *   改檔：和 VS Code 存檔時相同，送 didChange、didSave 與檔案監看的 didChangeWatchedFiles，然後立刻按 F5。
 *
 * 量到的時間不含 VS Code 畫面本身（延伸主機的訊息往返、偵錯畫面），實際在 VS Code 裡只會更慢。
 * 測試專案和 bench-java.js 相同（scripts/bench-java-project.js），另外建立一份，不和這個編輯器的評估共用 target/。
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');
const { makeProject, CLASSES } = require('./bench-java-project');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const RUNS = Number(opt('runs', 5));
const WARM_RUNS = Number(opt('warm-runs', 3));
const JDK_HOME = opt('jdk', null);
const EXT = opt('ext', path.join(os.homedir(), '.vscode', 'extensions'));
const OUT = opt('out', null);
const TIMEOUT = 300000;
if (!JDK_HOME) { console.error('請用 --jdk 指定執行測試專案的 JDK（和 bench-java.js 相同）'); process.exit(2); }

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const f = (x) => (x == null ? '—' : `${Math.round(x)} ms`);
const lines = [];
const out = (s = '') => { lines.push(s); console.log(s); };
const log = (s) => process.stderr.write(`${s}\n`);
const write = (file, t) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, t); };
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`逾時：${what}`)), ms))]);

/* ───────────── 找擴充 ───────────── */

function latest(prefix) {
  const ver = (n) => n.slice(prefix.length).split('-')[0].split('.').map(Number);
  const list = fs.readdirSync(EXT).filter((n) => n.startsWith(prefix) && fs.existsSync(path.join(EXT, n, 'package.json')));
  list.sort((a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; });
  if (!list.length) throw new Error(`找不到 ${prefix}*（${EXT}）`);
  return path.join(EXT, list[list.length - 1]);
}

const javaExt = latest('redhat.java-');
const debugExt = latest('vscjava.vscode-java-debug-');
const javaPkg = JSON.parse(fs.readFileSync(path.join(javaExt, 'package.json'), 'utf8'));
const debugPkg = JSON.parse(fs.readFileSync(path.join(debugExt, 'package.json'), 'utf8'));
const serverDir = path.join(javaExt, 'server');
const launcher = path.join(serverDir, 'plugins', fs.readdirSync(path.join(serverDir, 'plugins')).find((n) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(n)));
const jreDir = path.join(javaExt, 'jre', fs.readdirSync(path.join(javaExt, 'jre')).find((n) => !n.startsWith('.')));
const toolingJava = path.join(jreDir, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
const toolingVersion = Number((/JAVA_VERSION="(\d+)/.exec(fs.readFileSync(path.join(jreDir, 'release'), 'utf8')) || [])[1] || 0);
const arm = process.arch === 'arm64';
const configName = process.platform === 'darwin' ? (arm ? 'config_mac_arm' : 'config_mac')
  : process.platform === 'win32' ? 'config_win' : (arm ? 'config_linux_arm' : 'config_linux');
const debugJar = path.join(debugExt, 'server', fs.readdirSync(path.join(debugExt, 'server')).find((n) => /^com\.microsoft\.java\.debug\.plugin-.*\.jar$/.test(n)));
const configProps = [].concat(javaPkg.contributes.configuration).reduce((o, c) => Object.assign(o, c.properties || {}), {});
const vmargs = String(configProps['java.jdt.ls.vmargs'].default).split(/\s+/).filter(Boolean);

/* ───────────── JSON-RPC（LSP 與 DAP 都是 Content-Length 分框） ───────────── */

class Framed extends EventEmitter {
  constructor(readable, writable) {
    super();
    this.w = writable;
    this.buf = Buffer.alloc(0);
    readable.on('data', (d) => this.feed(d));
  }

  feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const h = this.buf.indexOf('\r\n\r\n');
      if (h < 0) return;
      const m = /Content-Length: *(\d+)/i.exec(this.buf.subarray(0, h).toString('ascii'));
      const len = m ? Number(m[1]) : 0;
      if (this.buf.length < h + 4 + len) return;
      const body = this.buf.subarray(h + 4, h + 4 + len).toString('utf8');
      this.buf = this.buf.subarray(h + 4 + len);
      try { this.emit('msg', JSON.parse(body)); } catch { /* 忽略 */ }
    }
  }

  send(obj) {
    const s = JSON.stringify(obj);
    this.w.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
  }
}

/* ───────────── jdt.ls ───────────── */

const projectSettings = () => ({
  autobuild: { enabled: true },
  maxConcurrentBuilds: 1,
  import: { maven: { enabled: true }, gradle: { enabled: false }, exclusions: ['**/node_modules/**', '**/.metadata/**', '**/archetype-resources/**', '**/META-INF/maven/**'] },
  configuration: { updateBuildConfiguration: 'automatic', runtimes: [{ name: `JavaSE-${jdkFeature}`, path: JDK_HOME, default: true }] },
  server: { launchMode: 'Standard' },
  debug: { settings: { hotCodeReplace: 'manual' } },
});
let jdkFeature = 21;

class Jdtls extends EventEmitter {
  constructor(root, dataDir, configDir) {
    super();
    this.root = root;
    this.rootUri = pathToFileURL(root).href;
    this.seq = 0;
    this.pending = new Map();
    this.status = [];
    // 和 Red Hat 擴充 prepareExecutable 相同的參數（預設設定時）
    const a = [...vmargs];
    if (toolingVersion >= 24) a.push('-Djdk.xml.maxGeneralEntitySizeLimit=0', '-Djdk.xml.totalEntitySizeLimit=0');
    a.push('--add-modules=ALL-SYSTEM', '--add-opens', 'java.base/java.util=ALL-UNNAMED', '--add-opens', 'java.base/java.lang=ALL-UNNAMED', '--add-opens', 'java.base/sun.nio.fs=ALL-UNNAMED');
    a.push('-Declipse.application=org.eclipse.jdt.ls.core.id1', '-Dosgi.bundles.defaultStartLevel=4', '-Declipse.product=org.eclipse.jdt.ls.core.product');
    a.push('-DDetectVMInstallationsJob.disabled=true');
    a.push('-jar', launcher, '-configuration', configDir, '-data', dataDir);
    this.t0 = now();
    this.proc = spawn(toolingJava, a, { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, syntaxserver: 'false' } });
    this.proc.stderr.on('data', () => {});
    this.exited = new Promise((r) => this.proc.on('exit', r));
    this.rpc = new Framed(this.proc.stdout, this.proc.stdin);
    this.rpc.on('msg', (m) => this.onMsg(m));
  }

  onMsg(m) {
    if (m.id != null && m.method) { // 伺服器的請求
      let result = null;
      if (m.method === 'workspace/configuration') result = (m.params.items || []).map((it) => (it.section === 'java' ? projectSettings() : null));
      this.rpc.send({ jsonrpc: '2.0', id: m.id, result });
      return;
    }
    if (m.id != null) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code })); else p.resolve(m.result);
      return;
    }
      if (process.env.BENCH_DEBUG && m.method) log(`  [${Math.round(now() - this.t0)}] ${m.method} ${JSON.stringify(m.params).slice(0, 300)}`);
    if (m.method === 'language/status') {
      this.status.push([now() - this.t0, m.params.type]);
      this.emit('status', m.params.type);
    }
    this.emit('notify', m.method, m.params);
  }

  request(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.rpc.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) { this.rpc.send({ jsonrpc: '2.0', method, params }); }

  exec(command, ...argv) { return this.request('workspace/executeCommand', { command, arguments: argv }); }

  /** initialize（和 vscode-languageclient 相近的能力宣告與 Red Hat 擴充的 initializationOptions），等到 ServiceReady */
  async start(triggerFile) {
    const ready = new Promise((r) => { const on = (t) => { if (t === 'ServiceReady') { this.off('status', on); r(now() - this.t0); } }; this.on('status', on); });
    await this.request('initialize', {
      processId: process.pid,
      clientInfo: { name: 'Visual Studio Code' },
      rootPath: this.root,
      rootUri: this.rootUri,
      workspaceFolders: [{ uri: this.rootUri, name: path.basename(this.root) }],
      capabilities: {
        workspace: {
          applyEdit: true, configuration: true, workspaceFolders: true,
          workspaceEdit: { documentChanges: true },
          didChangeConfiguration: { dynamicRegistration: true },
          didChangeWatchedFiles: { dynamicRegistration: true },
          executeCommand: { dynamicRegistration: true },
        },
        textDocument: { synchronization: { dynamicRegistration: true, didSave: true, willSave: true }, publishDiagnostics: { relatedInformation: true } },
        window: { workDoneProgress: true },
      },
      initializationOptions: {
        bundles: [debugJar],
        workspaceFolders: [this.rootUri],
        settings: { java: projectSettings() },
        extendedClientCapabilities: {
          progressReportProvider: true, classFileContentsSupport: true, overrideMethodsPromptSupport: true, hashCodeEqualsPromptSupport: true,
          advancedOrganizeImportsSupport: true, generateToStringPromptSupport: true, advancedGenerateAccessorsSupport: true,
          generateConstructorsPromptSupport: true, generateDelegateMethodsPromptSupport: true, advancedExtractRefactoringSupport: true,
          moveRefactoringSupport: true, clientHoverProvider: true, clientDocumentSymbolProvider: true, resolveAdditionalTextEditsSupport: true,
          actionableRuntimeNotificationSupport: true, shouldLanguageServerExitOnShutdown: true, executeClientCommandSupport: true,
        },
        triggerFiles: [pathToFileURL(triggerFile).href],
      },
    });
    this.notify('initialized', {});
    this.notify('workspace/didChangeConfiguration', { settings: { java: projectSettings() } });
    return withTimeout(ready, TIMEOUT, 'jdt.ls ServiceReady');
  }

  rssMB() {
    try { return Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(this.proc.pid)], { encoding: 'utf8' }).trim()) / 1024); } catch { return null; }
  }

  async stop() {
    try { await withTimeout(this.request('shutdown', null), 20000, 'shutdown'); this.notify('exit', null); } catch { /* 改用結束程序 */ }
    const t = setTimeout(() => this.proc.kill('SIGKILL'), 20000);
    await this.exited;
    clearTimeout(t);
  }
}

/* ───────────── 按 F5／Ctrl+F5 ───────────── */

const MAIN = 'bench.DemoApplication';

/**
 * 和 Debugger for Java 相同的流程啟動一次；回傳 { build, prep, ready, paused? }（從按下開始的毫秒）。
 * debug：中斷點在 READY 那一行，停下後繼續，等到 READY。
 */
async function pressF5(ls, projectName, mainFile, line, debug) {
  const t0 = now();
  const r = {};
  await ls.exec('vscode.java.buildWorkspace', JSON.stringify({ mainClass: MAIN, projectName, isFullBuild: false }));
  r.build = now() - t0;
  const [modulePaths, classPaths] = await ls.exec('vscode.java.resolveClasspath', MAIN, projectName, null);
  const javaExec = await ls.exec('vscode.java.resolveJavaExecutable', MAIN, projectName);
  const port = await ls.exec('vscode.java.startDebugSession');
  r.prep = now() - t0;
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  const dap = new Framed(sock, sock);
  let seq = 0;
  const pending = new Map();
  const req = (command, a) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    dap.send({ seq: id, type: 'request', command, arguments: a });
  });
  let text = '';
  const done = new Promise((resolve, reject) => {
    dap.on('msg', (m) => {
      if (m.type === 'response') {
        const p = pending.get(m.request_seq);
        if (!p) return;
        pending.delete(m.request_seq);
        if (m.success) p.resolve(m.body); else p.reject(new Error(`${m.command}：${m.message}`));
        return;
      }
      if (m.type === 'request') { dap.send({ seq: ++seq, type: 'response', request_seq: m.seq, command: m.command, success: true }); return; }
      if (m.type !== 'event') return;
      if (m.event === 'initialized') {
        (async () => {
          if (debug) await req('setBreakpoints', { source: { path: mainFile, name: path.basename(mainFile) }, breakpoints: [{ line }], lines: [line] });
          await req('configurationDone', {});
        })().catch(reject);
      } else if (m.event === 'stopped') {
        if (r.paused == null) r.paused = now() - t0;
        req('continue', { threadId: m.body.threadId }).catch(reject);
      } else if (m.event === 'output') {
        text += m.body.output || '';
        if (r.ready == null && /^READY\r?$/m.test(text)) {
          r.ready = now() - t0;
          if (process.env.BENCH_DEBUG) {
            try { log(execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(MAIN) && !l.includes('ps -ax')).map((l) => `  JVM: ${l.slice(0, 600)}`).join('\n')); } catch { /* 忽略 */ }
            const m2 = /Started DemoApplication in ([\d.]+) seconds \(process running for ([\d.]+)\)/.exec(text);
            log(`  build ${Math.round(r.build)}、prep ${Math.round(r.prep)}、READY ${Math.round(r.ready)}${m2 ? `；Spring 自己報告 ${m2[1]} s（JVM ${m2[2]} s）` : ''}`);
          }
          resolve();
        }
      } else if (m.event === 'terminated' && r.ready == null) {
        reject(new Error(`程式結束，沒有印出 READY\n${text.slice(-3000)}`));
      }
    });
  });
  await req('initialize', { clientID: 'vscode', clientName: 'Visual Studio Code', adapterID: 'java', pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true, supportsVariableType: true, supportsVariablePaging: true, supportsRunInTerminalRequest: false, locale: 'en' });
  req('launch', {
    type: 'java', name: 'bench', request: 'launch', mainClass: MAIN, projectName, cwd: path.dirname(path.dirname(mainFile)),
    console: 'internalConsole', noDebug: !debug, stopOnEntry: false, classPaths, modulePaths, javaExec, vmArgs: '', args: '', env: {},
  }).catch(() => {});
  try {
    await withTimeout(done, TIMEOUT, 'READY');
  } finally {
    // 應用程式印出 READY 後自己結束；等偵錯介面卡結束連線
    await withTimeout(new Promise((res) => { if (sock.destroyed) res(); else sock.once('close', res); req('disconnect', { terminateDebuggee: true }).catch(() => {}); }), 10000, 'disconnect').catch(() => sock.destroy());
  }
  return r;
}

/** 和 VS Code 存檔時相同：didChange、didSave、檔案監看事件 */
let version = 1;
function editAndSave(ls, file, k) {
  const t = fs.readFileSync(file, 'utf8').replace(/\n\/\/ edit \d+\n$/, '\n');
  const text = `${t}// edit ${k}\n`;
  fs.writeFileSync(file, text);
  const uri = pathToFileURL(file).href;
  ls.notify('textDocument/didChange', { textDocument: { uri, version: ++version }, contentChanges: [{ text }] });
  ls.notify('textDocument/didSave', { textDocument: { uri }, text });
  ls.notify('workspace/didChangeWatchedFiles', { changes: [{ uri, type: 2 }] });
}

/* ───────────── 主程式 ───────────── */

(async () => {
  jdkFeature = Number((/JAVA_VERSION="(?:1\.)?(\d+)/.exec(fs.readFileSync(path.join(JDK_HOME, 'release'), 'utf8')) || [])[1] || 21);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-vscode-java-'));
  const root = path.join(work, 'demo');
  // pom 的 java.version 和指定的 JDK 相同：否則 jdt.ls 會自己挑一個符合 JavaSE-21 的 JDK（例如本機別的 JDK 21），兩邊就不是同一個 JVM
  makeProject(root, { javaVersion: jdkFeature });
  let projectName = null;
  /** 和 VS Code 相同，用 resolveMainClass 取得主類別所在的專案名稱（相當於已經有 launch.json，不計時） */
  const resolveProject = async (ls) => {
    let hit = null;
    const t = now();
    for (let i = 0; i < 120 && !hit; i++) {
      const list = await ls.exec('vscode.java.resolveMainClass');
      hit = (list || []).find((x) => x.mainClass === MAIN);
      if (!hit) await new Promise((r) => setTimeout(r, 500));
    }
    if (!hit) throw new Error(`找不到 ${MAIN}`);
    log(`  resolveMainClass ${Math.round(now() - t)} ms → ${hit.projectName}`);
    projectName = hit.projectName;
  };
  const mainFile = path.join(root, 'src/main/java/bench/DemoApplication.java');
  const svc = path.join(root, 'src/main/java/bench/Service30.java');
  const line = fs.readFileSync(mainFile, 'utf8').split('\n').findIndex((l) => l.includes('String marker')) + 1;
  // VS Code 把擴充附的 config 複製到 globalStorage 後重複使用；這裡也複製一份，整個評估共用
  const configDir = path.join(work, 'config');
  fs.cpSync(path.join(serverDir, configName), configDir, { recursive: true });
  const dataDir = path.join(work, 'jdt_ws');

  out(`# 和 VS Code 比較：Spring Boot 3.4.1（web＋actuator），${CLASSES + Math.ceil(CLASSES / 6) + 1} 個類別`);
  out();
  out(`- 機器：${os.platform()} ${os.arch()}、${os.cpus().length} 核；專案的 JDK：${JDK_HOME}（JavaSE-${jdkFeature}）`);
  out(`- Red Hat Java ${javaPkg.version}（jdt.ls，內建 JRE ${toolingVersion}，vmargs：\`${vmargs.join(' ')}\`）、Debugger for Java ${debugPkg.version}`);
  out(`- 執行與偵錯各 ${RUNS} 次、重新開啟 ${WARM_RUNS} 次，取中位數；時間從按下開始，到應用程式印出 READY 或停在中斷點`);
  out();

  // 1. 第一次開啟（新的 workspace：匯入 Maven 專案、建置）
  log('第一次開啟（匯入專案）…');
  let ls = new Jdtls(root, dataDir, configDir);
  const coldReady = await ls.start(mainFile);
  await resolveProject(ls);
  const cold = await pressF5(ls, projectName, mainFile, line, false);
  log(`  ServiceReady ${Math.round(coldReady)} ms，之後執行到 READY ${Math.round(cold.ready)} ms`);
  await ls.stop();

  // 2. 重新開啟（workspace 已經存在，和平常關掉 VS Code 再打開相同）
  const warm = [];
  for (let i = 0; i < WARM_RUNS; i++) {
    log(`重新開啟 ${i + 1}/${WARM_RUNS}…`);
    ls = new Jdtls(root, dataDir, configDir);
    const ready = await ls.start(mainFile);
    await resolveProject(ls);
    const run = await pressF5(ls, projectName, mainFile, line, false);
    warm.push({ ready, run: run.ready, total: ready + run.ready });
    if (i < WARM_RUNS - 1) await ls.stop();
  }

  // 3. 開著 VS Code 時：執行、偵錯、改檔後執行／偵錯
  const uri = pathToFileURL(svc).href;
  ls.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'java', version, text: fs.readFileSync(svc, 'utf8') } });
  log('暖身…');
  await pressF5(ls, projectName, mainFile, line, false);
  await pressF5(ls, projectName, mainFile, line, true);
  const res = { run: [], debug: [], debugPaused: [], editRun: [], editBuild: [], editDebug: [], editDebugPaused: [] };
  for (let i = 0; i < RUNS; i++) {
    log(`第 ${i + 1}/${RUNS} 次…`);
    let r = await pressF5(ls, projectName, mainFile, line, false);
    res.run.push(r.ready);
    r = await pressF5(ls, projectName, mainFile, line, true);
    res.debug.push(r.ready); res.debugPaused.push(r.paused);
    editAndSave(ls, svc, i * 2);
    r = await pressF5(ls, projectName, mainFile, line, false);
    res.editRun.push(r.ready); res.editBuild.push(r.build);
    editAndSave(ls, svc, i * 2 + 1);
    r = await pressF5(ls, projectName, mainFile, line, true);
    res.editDebug.push(r.ready); res.editDebugPaused.push(r.paused);
  }
  const rss = ls.rssMB();
  await ls.stop();

  const m = (k) => median(res[k]);
  out('| 項目 | VS Code＋Red Hat Java |');
  out('|---|---|');
  out(`| 第一次開啟專案到可以執行（ServiceReady：啟動 jdt.ls、匯入 Maven 專案） | ${f(coldReady)} |`);
  out(`| 　接著執行到 Spring 啟動完成（含第一次建置） | ${f(cold.ready)} |`);
  out(`| 重新開啟專案到可以執行（ServiceReady） | ${f(median(warm.map((w) => w.ready)))} |`);
  out(`| 　接著執行到 Spring 啟動完成 | ${f(median(warm.map((w) => w.run)))} |`);
  out(`| 　重新開啟到 Spring 啟動完成（合計） | ${f(median(warm.map((w) => w.total)))} |`);
  out(`| 執行到 Spring 啟動完成（Ctrl+F5） | ${f(m('run'))} |`);
  out(`| 改 1 個檔、存檔後立刻執行到啟動完成 | ${f(m('editRun'))}（其中等建置 ${f(m('editBuild'))}） |`);
  out(`| 偵錯：按下到停在中斷點（F5） | ${f(m('debugPaused'))} |`);
  out(`| 偵錯：按下到 Spring 啟動完成（停下後繼續） | ${f(m('debug'))} |`);
  out(`| 改 1 個檔、存檔後立刻偵錯到停在中斷點 | ${f(m('editDebugPaused'))} |`);
  out(`| jdt.ls 常駐記憶體（RSS） | ${rss == null ? '—' : `${rss} MB`} |`);
  out();
  fs.rmSync(work, { recursive: true, force: true });
  if (OUT) write(OUT, `${lines.join('\n')}\n`);
})().catch((e) => { console.error(e); process.exit(1); });
