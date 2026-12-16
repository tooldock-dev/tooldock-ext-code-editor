'use strict';
/**
 * 執行與偵錯：
 *   - 執行／偵錯 main：先編譯有改的檔案，再用專案指定的 JDK 執行；
 *   - 執行／偵錯 JUnit（類別或單一方法）：用 vendor 的 JUnit Platform Console Launcher（支援 JUnit 5，
 *     專案有 junit 4 時也跑 JUnit 4），讀 XML 報表得到每個測試的結果；
 *   - 附加偵錯器到執行中的程式（例如 devloop 啟動的 Spring Boot，127.0.0.1:5005），程式重新啟動後自動重新附加；
 *   - Maven 相依套件同步（mvn）是獨立的工作（kind: maven）：有自己的分頁、輸出與停止，同一個模組同時只跑一個。
 *     執行週期只做 javac＋java；存好的 classpath 不能用（第一次、pom.xml 改過）時才等同步工作完成。
 * classpath 用 CLASSPATH 環境變數傳（JDK 8 的 java 不支援 @argfile，Windows 命令列也有長度限制）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { Jdwp } = require('./jdwp');
const { Debugger } = require('./debugger');
const { build, layout } = require('./build');
const maven = require('./maven');
const { exe } = require('./jdks');
const props = require('./props');

const JUNIT_JAR = path.join(__dirname, '..', '..', 'vendor', 'junit-platform-console-standalone-1.11.4.jar');
const MAX_RUNS = 20;

/** JUnit XML 報表 → [{ className, name, time, status: passed|failed|skipped, message, detail }] */
function parseJUnitXml(xml) {
  const out = [];
  const attr = (s, n) => { const m = s.match(new RegExp(`\\b${n}="([^"]*)"`)); return m ? decodeXml(m[1]) : ''; };
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m;
  while ((m = re.exec(xml))) {
    const a = m[1];
    const body = m[3] || '';
    const t = { className: attr(a, 'classname'), name: attr(a, 'name'), time: Number(attr(a, 'time')) || 0, status: 'passed', message: '', detail: '' };
    const f = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (f) {
      t.status = 'failed';
      t.message = attr(f[2], 'message') || attr(f[2], 'type');
      t.detail = decodeXml((f[3] || '').replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim();
    } else if (/<skipped\b/.test(body)) {
      t.status = 'skipped';
      const s = body.match(/<skipped\b([^>]*)/);
      t.message = s ? attr(s[1], 'message') : '';
    }
    out.push(t);
  }
  return out;
}

/**
 * 主控台一律用 UTF-8：JDK 8–17 看 file.encoding，JDK 18 以後看 stdout.encoding；
 * Linux 的語系不是 UTF-8 時（例如 POSIX），中文參數會變成 ?，改用 C.UTF-8。
 * 使用者自己在 VM 選項指定 file.encoding 時不覆蓋。
 */
function utf8Console(vmOpts, env) {
  const opts = [];
  if (!vmOpts.some((o) => o.startsWith('-Dfile.encoding='))) opts.push('-Dfile.encoding=UTF-8');
  opts.push('-Dsun.stdout.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8', '-Dstdout.encoding=UTF-8', '-Dstderr.encoding=UTF-8');
  if (process.platform === 'linux') {
    const loc = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
    if (!/utf-?8/i.test(loc)) env.LC_ALL = 'C.UTF-8';
  }
  return opts;
}

/**
 * 啟動加速（開發時的執行、偵錯、測試）：
 *   -XX:TieredStopAtLevel=1：只用 C1 編譯器，啟動期間少花 CPU 在 C2 最佳化（Spring Boot 啟動約快 15～30%）；
 *   -XX:+UseSerialGC：小 heap 時啟動較快、記憶體較少。
 * 長時間執行、要量效能時在 Java 環境把「啟動加速」關掉（.devloop/devloop.properties 的 fastStart=false）。
 * 使用者自己在 VM 選項指定了 JIT 或 GC 時不加。
 * 試過但不採用：AppCDS（-XX:+AutoCreateSharedArchive）在 classpath 有類別資料夾時不會建立封存、只印警告，
 * 而且和偵錯用的 jdwp 代理一起使用時 JVM 無法啟動。
 */
function fastStartOpts(vmOpts, cfg) {
  if (/^(false|0|no|off)$/i.test(String(cfg.fastStart || '').trim())) return [];
  const out = [];
  if (!vmOpts.some((o) => o.startsWith('-XX:TieredStopAtLevel') || o === '-XX:-TieredCompilation' || o === '-Xint')) out.push('-XX:TieredStopAtLevel=1');
  if (!vmOpts.some((o) => /^-XX:\+Use\w*GC$/.test(o))) out.push('-XX:+UseSerialGC');
  return out;
}

const decodeXml = (s) => String(s).replace(/&(lt|gt|amp|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (_, e, d, h) => (
  d ? String.fromCodePoint(Number(d)) : h ? String.fromCodePoint(parseInt(h, 16)) : { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e.toLowerCase()]));

/** 結束執行的程序；Maven 同步在自己的程序群組（mvn 殼層指令稿的子程序），整組結束 */
function kill(run) {
  const { child } = run;
  if (process.platform === 'win32') { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); return; }
  if (run.info.kind === 'maven') {
    try { process.kill(-child.pid, 'SIGKILL'); return; } catch { /* 不是群組領導者時改成只結束它自己 */ }
  }
  child.kill('SIGKILL');
}

class JavaRunner extends EventEmitter {
  /**
   * 事件：output { runId, stream, text }、run { runId, ...狀態 }、debug { runId, type, ... }、tests { runId, results }
   * @param {object} o
   * @param {(root: string) => Promise<object>} o.resolveJdk 專案 → JDK（jdks.inspect 的結果）
   */
  constructor({ resolveJdk }) {
    super();
    this.resolveJdk = resolveJdk;
    this.runs = new Map();
    this.nextId = 1;
    this.breakpoints = new Map(); // file → [line]
    this.mavenJobs = new Map(); // 模組資料夾 → { run, promise }
  }

  out(runId, text, stream = 'out') { this.emit('output', { runId, stream, text }); }

  state(run, patch) {
    Object.assign(run.info, patch);
    this.emit('run', { ...run.info });
  }

  list() { return [...this.runs.values()].map((r) => ({ ...r.info })); }

  get(runId) {
    const r = this.runs.get(Number(runId));
    if (!r) throw new Error('找不到這次執行');
    return r;
  }

  newRun(info) {
    const runId = this.nextId++;
    const run = { info: { runId, state: 'building', startedAt: Date.now(), ...info }, child: null, dbg: null };
    this.runs.set(runId, run);
    // 只保留最近的紀錄
    for (const [id, r] of this.runs) {
      if (this.runs.size <= MAX_RUNS) break;
      if (r.info.state === 'exited' || r.info.state === 'failed') this.runs.delete(id);
    }
    this.emit('run', { ...run.info });
    return run;
  }

  /**
   * 執行或偵錯。
   * @param {object} o
   * @param {string} o.root 專案根目錄
   * @param {string} o.file 原始碼檔
   * @param {'main'|'test'} o.kind
   * @param {string} o.className 完整類別名稱（巢狀類別用 $）
   * @param {string} [o.method] 測試方法（只跑一個）
   * @param {boolean} [o.debug]
   * @param {boolean} [o.rebuild]
   */
  async start(o) {
    const title = o.kind === 'test'
      ? `${o.className.split('.').pop()}${o.method ? `.${o.method}` : ''}`
      : o.className.split('.').pop();
    const run = this.newRun({ kind: o.kind, debug: !!o.debug, title, className: o.className, method: o.method || '', file: o.file, root: o.root });
    this.go(run, o).catch((e) => {
      if (e.diagnostics) this.emit('diagnostics', { runId: run.info.runId, diagnostics: e.diagnostics });
      this.out(run.info.runId, `✖ ${e.message}\n`, 'err');
      this.state(run, { state: 'failed', error: e.message, endedAt: Date.now() });
    });
    return { ...run.info };
  }

  async go(run, o) {
    const { runId } = run.info;
    const log = (line, stream) => this.out(runId, `${line}\n`, stream === 'info' ? 'info' : stream);
    const jdk = await this.resolveJdk(o.root);
    if (!jdk) throw new Error('找不到 JDK：請在「Java 環境」指定這個專案的 JDK');
    this.state(run, { jdk: jdk.version });
    const lay = layout(o.root, o.file);
    const deps = lay.kind === 'maven' ? await this.mavenDeps(run, lay, jdk, { refresh: !!o.rebuild }) : null;
    if (run.info.state === 'exited') return; // 等 Maven 同步時按了停止
    const b = await build({ projectRoot: o.root, file: o.file, jdk, tests: o.kind === 'test', rebuild: !!o.rebuild, deps, testLibs: [JUNIT_JAR], log });
    if (run.info.state === 'exited') return; // 編譯中按了停止
    const cfg = props.load(o.root);
    const vmOpts = props.splitArgs(o.kind === 'test' ? (cfg.testVmOptions || cfg.vmOptions) : cfg.vmOptions);
    const env = { ...process.env, ...props.parseEnv(cfg.env), JAVA_HOME: jdk.home };
    const enc = [...fastStartOpts(vmOpts, cfg), ...utf8Console(vmOpts, env)];
    const cwd = cfg.workDir ? path.resolve(o.root, cfg.workDir) : b.layout.root;
    let args;
    let classpath = b.classpath;
    let reports = null;
    if (o.kind === 'test') {
      if (!fs.existsSync(JUNIT_JAR)) throw new Error('擴充缺少 JUnit Console Launcher');
      reports = fs.mkdtempSync(path.join(os.tmpdir(), 'junit-'));
      classpath = [JUNIT_JAR, ...classpath];
      const select = o.method ? ['--select-method', `${o.className}#${o.method}`] : ['--select-class', o.className];
      args = [...enc, ...vmOpts, 'org.junit.platform.console.ConsoleLauncher', 'execute',
        ...select, '--details=tree', '--disable-banner', '--disable-ansi-colors', `--reports-dir=${reports}`];
    } else {
      args = [...enc, ...vmOpts, o.className, ...props.splitArgs(cfg.programArgs)];
    }
    env.CLASSPATH = classpath.join(path.delimiter);

    let listener = null;
    if (o.debug) {
      listener = await Jdwp.listen();
      args.unshift(`-agentlib:jdwp=transport=dt_socket,server=n,suspend=y,address=127.0.0.1:${listener.port}`);
    }
    log(`▶ ${o.debug ? '偵錯' : '執行'} ${o.kind === 'test' ? 'JUnit ' : ''}${run.info.title}（JDK ${jdk.version}）`, 'info');
    const child = spawn(exe(jdk.home, 'java'), args, { cwd, env, windowsHide: true });
    run.child = child;
    this.state(run, { state: 'running', pid: child.pid });
    child.stdout.on('data', (d) => this.out(runId, d.toString('utf8'), 'out'));
    child.stderr.on('data', (d) => this.out(runId, d.toString('utf8'), 'err'));
    child.on('error', (e) => this.out(runId, `✖ ${e.message}\n`, 'err'));
    child.on('close', (code, signal) => {
      if (listener) listener.close();
      if (reports) {
        const results = [];
        try {
          for (const f of fs.readdirSync(reports)) if (f.endsWith('.xml')) results.push(...parseJUnitXml(fs.readFileSync(path.join(reports, f), 'utf8')));
        } catch { /* 沒有報表 */ }
        fs.rmSync(reports, { recursive: true, force: true });
        this.emit('tests', { runId, results });
        const failed = results.filter((t) => t.status === 'failed').length;
        this.state(run, { tests: { total: results.length, failed, skipped: results.filter((t) => t.status === 'skipped').length } });
      }
      this.out(runId, `\n程式結束，結束碼 ${code === null ? signal : code}\n`, 'info');
      this.state(run, { state: 'exited', exitCode: code, endedAt: Date.now() });
    });
    if (listener) {
      const vm = await Promise.race([listener.accept, new Promise((_, rej) => child.once('close', () => rej(new Error('程式在偵錯器連線前就結束了'))))]);
      await this.debugSession(run, vm, b.sourceRoots, { launched: true });
    }
  }

  /**
   * 執行需要的 Maven 相依套件：存好的 classpath 能用就直接用（不跑 mvn）；
   * 不能用（或 refresh）時，等這個模組的同步工作完成（沒有進行中的就啟動一個）。
   */
  async mavenDeps(run, lay, jdk, { refresh = false } = {}) {
    const log = (line) => this.out(run.info.runId, `${line}\n`, 'info');
    const st = maven.status(lay);
    if (st.ready && !refresh) return st.deps;
    const pending = this.mavenJobs.get(lay.root);
    const job = pending || this.mavenJob(run.info.root, lay, jdk, refresh && st.ready ? '重新取得相依套件' : st.reason);
    log(`▶ ${pending ? '等待進行中的' : '啟動'}「${job.run.info.title}」（${job.reason}；mvn 的輸出在那個分頁）`);
    this.state(run, { state: 'waiting' });
    try {
      const deps = await job.promise;
      log('  相依套件已就緒，繼續編譯');
      return deps;
    } catch (e) {
      if (run.info.state === 'exited') return null;
      throw new Error(`Maven 相依套件同步${job.run.stopRequested ? '已停止' : '失敗'}（訊息在「${job.run.info.title}」分頁），沒有執行`);
    } finally {
      if (run.info.state === 'waiting') this.state(run, { state: 'building' });
    }
  }

  /** 啟動（或沿用進行中的）Maven 相依套件同步工作：一次獨立的執行，kind: maven */
  mavenJob(root, lay, jdk, reason = '') {
    const key = lay.root;
    const cur = this.mavenJobs.get(key);
    if (cur) return cur;
    const rel = path.relative(root, lay.root).split(path.sep).join('/');
    const run = this.newRun({ kind: 'maven', title: `Maven 相依套件${rel ? ` · ${rel}` : ''}`, root, module: lay.root, file: lay.pom, jdk: jdk.version });
    this.state(run, { state: 'running' });
    const { runId } = run.info;
    const log = (line, stream) => this.out(runId, `${line}\n`, stream === 'info' ? 'info' : stream);
    if (reason) log(`▶ ${reason}`, 'info');
    const t0 = Date.now();
    const job = { run, reason: reason || '重新取得相依套件' };
    job.promise = maven.sync(lay, jdk, { log, onSpawn: (c) => { run.child = c; if (run.stopRequested) kill(run); }, stopped: () => !!run.stopRequested })
      .then((deps) => {
        log(`\n✔ 取得 ${deps.length} 個相依套件（${Date.now() - t0} ms），之後執行只用 javac 編譯，pom.xml 改了才需要重新同步`, 'info');
        this.state(run, { state: 'exited', exitCode: 0, endedAt: Date.now() });
        return deps;
      }, (e) => {
        this.out(runId, `✖ ${e.message}\n`, 'err');
        this.state(run, run.stopRequested ? { state: 'exited', exitCode: null, endedAt: Date.now() } : { state: 'failed', error: e.message, endedAt: Date.now() });
        throw e;
      })
      .finally(() => { run.child = null; this.mavenJobs.delete(key); });
    job.promise.catch(() => {}); // 沒有執行在等的時候（手動同步）不算未處理的錯誤
    this.mavenJobs.set(key, job);
    return job;
  }

  /**
   * 手動同步 Maven 相依套件（不執行程式）。
   * @param {object} o
   * @param {string} o.root 專案根目錄
   * @param {string} [o.file] 決定模組的檔案（預設是專案的 pom.xml）
   */
  async syncMaven({ root, file }) {
    const lay = layout(root, file || path.join(root, 'pom.xml'));
    if (lay.kind !== 'maven') throw new Error('這不是 Maven 專案（找不到 pom.xml）');
    const pending = this.mavenJobs.get(lay.root);
    if (pending) return { ...pending.run.info };
    const jdk = await this.resolveJdk(root);
    if (!jdk) throw new Error('找不到 JDK：請在「Java 環境」指定這個專案的 JDK');
    return { ...this.mavenJob(root, lay, jdk, '重新取得相依套件').run.info };
  }

  /** 附加到執行中的程式；reattach：中斷後每秒重試（devloop 重新啟動應用程式時） */
  async attach({ root, host = '127.0.0.1', port = 5005, reattach = true, sourceRoots = [] }) {
    const run = this.newRun({ kind: 'attach', debug: true, title: `附加 ${host}:${port}`, root, host, port: Number(port) });
    run.reattach = reattach;
    const connect = async (first) => {
      const deadline = Date.now() + (first ? 0 : 120000);
      for (;;) {
        if (run.info.state === 'exited') return;
        try {
          const vm = await Jdwp.connect(host, Number(port), { timeout: 3000 });
          this.out(run.info.runId, `▶ 已附加到 ${host}:${port}（${vm.version.vmName} ${vm.version.vmVersion}）\n`, 'info');
          this.state(run, { state: 'running' });
          vm.on('close', () => {
            if (run.info.state === 'exited' || !run.reattach) return;
            this.out(run.info.runId, '程式中斷連線，等它重新啟動後自動附加…\n', 'info');
            this.state(run, { state: 'waiting' });
            connect(false).catch(() => {});
          });
          await this.debugSession(run, vm, sourceRoots, { launched: false });
          return;
        } catch (e) {
          if (first || Date.now() > deadline) {
            this.out(run.info.runId, `✖ 無法附加到 ${host}:${port}：${e.message}\n`, 'err');
            this.state(run, { state: 'exited', endedAt: Date.now() });
            return;
          }
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    };
    await connect(true);
    return { ...run.info };
  }

  async debugSession(run, vm, sourceRoots, { launched }) {
    const { runId } = run.info;
    const dbg = new Debugger({ sourceRoots });
    run.dbg = dbg;
    for (const [file, lines] of this.breakpoints) await dbg.setBreakpoints(file, lines);
    const fwd = (type) => (e) => this.emit('debug', { runId, type, ...e });
    dbg.on('stopped', (e) => { this.state(run, { paused: true }); fwd('stopped')(e); });
    dbg.on('continued', (e) => { this.state(run, { paused: false }); fwd('continued')(e); });
    dbg.on('breakpoints', fwd('breakpoints'));
    dbg.on('terminated', (e) => {
      run.dbg = null;
      this.state(run, { paused: false });
      fwd('terminated')(e);
      if (run.info.kind === 'attach' && !run.reattach) this.state(run, { state: 'exited', endedAt: Date.now() });
    });
    dbg.on('error', (e) => this.out(runId, `偵錯器：${e.message}\n`, 'err'));
    await dbg.attach(vm, { launched });
  }

  /** 中斷點（全部的偵錯工作階段共用） */
  async setBreakpoints(file, lines) {
    const f = path.resolve(file);
    const clean = [...new Set((lines || []).map(Number).filter((n) => n > 0))].sort((a, b) => a - b);
    if (clean.length) this.breakpoints.set(f, clean); else this.breakpoints.delete(f);
    const res = [];
    for (const r of this.runs.values()) {
      if (r.dbg && r.dbg.state !== 'terminated') res.push(...await r.dbg.setBreakpoints(f, clean).catch(() => []));
    }
    return res;
  }

  /** 偵錯操作：resume、pause、over、into、out、runTo、variables、frames */
  async debug(runId, op, arg = {}) {
    const run = this.get(runId);
    const d = run.dbg;
    if (!d) throw new Error('這次執行沒有在偵錯');
    switch (op) {
      case 'resume': return d.resume();
      case 'pause': return d.pause();
      case 'over': case 'into': case 'out': return d.step(op);
      case 'runTo': return d.runTo(arg.file, Number(arg.line));
      case 'variables': return d.variables(arg.handle);
      case 'frames': return d.frames(arg.thread);
      case 'threads': return d.threads();
      default: throw new Error(`不支援的偵錯操作 ${op}`);
    }
  }

  /** 停止：結束程式（附加的程式只中斷連線） */
  async stop(runId) {
    const run = this.get(runId);
    if (run.info.state === 'waiting' && run.info.kind !== 'attach') this.out(run.info.runId, '■ 已停止（Maven 相依套件同步不受影響，在自己的分頁繼續）\n', 'info');
    run.reattach = false;
    run.stopRequested = true;
    if (run.dbg) await run.dbg.stop().catch(() => {});
    if (run.child && run.child.exitCode === null) kill(run);
    if (run.info.state !== 'exited' && !run.child) this.state(run, { state: 'exited', endedAt: Date.now() });
    if (['building', 'waiting'].includes(run.info.state) && run.info.kind !== 'maven') this.state(run, { state: 'exited', endedAt: Date.now() });
    return true;
  }

  /** 主控台輸入（給讀 System.in 的程式） */
  input(runId, text) {
    const run = this.get(runId);
    if (!run.child || run.child.exitCode !== null) throw new Error('程式沒有在執行');
    run.child.stdin.write(text);
    return true;
  }

  clear() {
    for (const [id, r] of this.runs) if (r.info.state === 'exited' || r.info.state === 'failed') this.runs.delete(id);
    return this.list();
  }

  dispose() {
    for (const r of this.runs.values()) {
      r.reattach = false;
      if (r.dbg) r.dbg.stop().catch(() => {});
      if (r.child && r.child.exitCode === null) kill(r);
    }
    this.runs.clear();
  }
}

module.exports = { JavaRunner, parseJUnitXml, fastStartOpts, JUNIT_JAR };
