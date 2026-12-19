'use strict';
/**
 * 常駐 javac（每個 JDK 一個 JavacServer 程序）。
 *
 * 每次另開 javac 要付出 JVM 啟動、載入 javac、讀相依 jar 目錄的時間（約 1 秒），而且 javac 每次都在還沒 JIT 的狀態下執行。
 * 常駐服務把這些成本只付一次：改一個檔案後的編譯從約 1 秒降到 0.1～0.3 秒（見 docs/design/2026-12-16-code-navigation-index.md）。
 *
 *   - JavacServer.java 第一次使用時用該 JDK 的 javac 編譯，放在 configure({ dir }) 底下（每個 JDK 一份）；
 *   - 一次只編譯一個請求（排隊）；閒置 IDLE_MS 後結束程序，釋放記憶體；
 *   - 程序無法啟動、中途結束：compile() 丟出 err.daemon，呼叫端改用一般的 javac。
 *   - 啟動加速（daemonArgs）：HotSpot 19 以上用 AppCDS（JavacServer 打包成 jar，第一次結束時把載入過的 javac 類別存成封存檔，
 *     之後啟動直接對應進記憶體）；OpenJ9（IBM Semeru）用共用類別快取與 -Xquickstart。
 *     JVM 自己的訊息一律導到 stderr，不干擾 stdout 的協定。實測見設計文件「編譯速度」。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { exe } = require('./jdks');

const SRC = path.join(__dirname, 'JavacServer.java');
const IDLE_MS = 10 * 60 * 1000;
const MAX_COMPILES = 300; // 編譯這麼多次後換一個新的程序（註解處理器每次建立新的類別載入器）
const config = { dir: path.join(os.tmpdir(), 'tooldock-javacd'), disabled: process.env.TOOLDOCK_JAVAC_FORK === '1' };
const daemons = new Map(); // jdk.home → Daemon

function configure({ dir, disabled } = {}) {
  if (dir) config.dir = dir;
  if (disabled !== undefined) config.disabled = !!disabled;
}

const daemonErr = (msg) => Object.assign(new Error(msg), { daemon: true });

// 資料夾內容的版本：內容改變（例如加了直通協定）時換一個資料夾，不沿用舊版留下的
const LAYOUT = 'jar2';

/** 用這個 JDK 編譯 JavacServer.java（已經編譯過就直接用） */
async function serverClasses(jdk) {
  const src = fs.readFileSync(SRC);
  const key = crypto.createHash('sha1').update(src).update(jdk.home).update(String(jdk.version)).update(LAYOUT).digest('hex').slice(0, 16);
  const dir = path.join(config.dir, key);
  if (fs.existsSync(path.join(dir, 'JavacServer.class'))) return dir;
  const tmp = `${dir}.${process.pid}.tmp`;
  fs.mkdirSync(tmp, { recursive: true });
  const target = jdk.feature >= 9 ? ['--release', '8'] : ['-source', '1.8', '-target', '1.8'];
  await new Promise((resolve, reject) => {
    execFile(exe(jdk.home, 'javac'), [...target, '-nowarn', '-Xlint:none', '-encoding', 'UTF-8', '-d', tmp, SRC], { windowsHide: true }, (err, _o, e) => {
      if (err) reject(daemonErr(`無法編譯常駐 javac：${String(e || err.message).trim()}`)); else resolve();
    });
  });
  // AppCDS 的 classpath 只能有 jar：打包一份（沒有 jar 工具時照舊用資料夾，不使用 AppCDS）
  await new Promise((resolve) => {
    execFile(exe(jdk.home, 'jar'), ['cf', path.join(tmp, JAR), '-C', tmp, 'JavacServer.class'], { windowsHide: true }, () => resolve());
  });
  try { fs.renameSync(tmp, dir); } catch { fs.rmSync(tmp, { recursive: true, force: true }); } // 其他程序已經建立
  return dir;
}

const JAR = 'javacd.jar';

/**
 * 常駐 javac 的 JVM 參數。dir：serverClasses 的資料夾（有 javacd.jar 時用它當 classpath）。
 * 編譯器需要 C2 才跑得快，不限制 JIT（只用 C1 時第一次快約 20%，但常駐後改檔編譯慢 30%～80%）。
 */
function daemonArgs(jdk, dir) {
  const jar = path.join(dir, JAR);
  const hasJar = fs.existsSync(jar);
  const a = ['-Xms32m', '-Xss2m', '-Dfile.encoding=UTF-8'];
  if (jdk.openj9) {
    // OpenJ9：共用類別快取（第二次起不用重新載入、驗證 javac 的類別）＋ -Xquickstart（啟動時少做 JIT）；實測第一次編譯 1.8 → 1.0 秒
    a.push(`-Xshareclasses:name=tooldock-javacd,cacheDir=${path.join(config.dir, 'j9cache')},nonfatal`, '-Xquickstart');
  } else {
    // Serial GC 與較小的空閒 heap 讓常駐的記憶體少一些
    a.push('-XX:+UseSerialGC', '-XX:MinHeapFreeRatio=10', '-XX:MaxHeapFreeRatio=30');
    if (jdk.feature >= 19 && hasJar) {
      // AppCDS：第一次結束時建立封存檔，之後啟動到第一次編譯完成快約 15%；JDK 或 classpath 改變時 JVM 自動重建
      a.push('-XX:+AutoCreateSharedArchive', `-XX:SharedArchiveFile=${path.join(dir, 'javacd.jsa')}`);
    }
    if (jdk.feature >= 9) a.push('-Xlog:disable', '-Xlog:all=warning:stderr');
  }
  a.push('-cp', hasJar ? jar : dir, 'JavacServer');
  return a;
}

class Daemon {
  constructor(jdk) {
    this.jdk = jdk;
    this.child = null;
    this.ready = null;
    this.queue = Promise.resolve();
    this.compiles = 0;
    this.idle = null;
    this.pending = null; // { resolve, reject, lines }
    this.buf = '';
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const args = daemonArgs(this.jdk, await serverClasses(this.jdk));
      const child = spawn(exe(this.jdk.home, 'java'), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.child = child;
      this.buf = '';
      // 程序結束後再寫入會產生 EPIPE：交給 exit 事件處理，不讓錯誤變成未處理的例外
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      let stderr = '';
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
      await new Promise((resolve, reject) => {
        const onData = (d) => {
          this.buf += d;
          const i = this.buf.indexOf('\n');
          if (i < 0) return;
          const first = this.buf.slice(0, i).trim();
          this.buf = this.buf.slice(i + 1);
          child.stdout.off('data', onData);
          child.stdout.on('data', (x) => this.onData(x));
          if (first === '\u0001READY') { resolve(); return; }
          reject(daemonErr(first === '\u0001NOJAVAC' ? `${this.jdk.home} 沒有內建編譯器` : `常駐 javac 啟動失敗：${first}`));
          try { child.kill(); } catch { /* 已結束 */ }
        };
        child.stdout.on('data', onData);
        child.on('error', (e) => reject(daemonErr(`常駐 javac 啟動失敗：${e.message}`)));
        child.on('exit', (code) => {
          const e = daemonErr(`常駐 javac 結束了（${code}）${stderr.trim() ? `：${stderr.trim().split('\n').pop()}` : ''}`);
          reject(e);
          if (this.pending) { this.pending.reject(e); this.pending = null; }
          if (this.child === child) { this.child = null; this.ready = null; }
        });
      });
      this.hold(false);
      return this;
    })();
    this.ready.catch(() => { this.ready = null; });
    return this.ready;
  }

  /** 編譯中保持 Node 程序存活；閒置時不阻止 Node 結束（測試、擴充停止時不會卡住） */
  hold(on) {
    const c = this.child;
    if (!c) return;
    for (const x of [c, c.stdin, c.stdout, c.stderr]) {
      if (!x) continue;
      if (on && typeof x.ref === 'function') x.ref();
      if (!on && typeof x.unref === 'function') x.unref();
    }
  }

  onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (!this.pending) continue;
      const m = line.match(/^\u0001DONE (\d+)$/);
      if (m) {
        const p = this.pending;
        this.pending = null;
        p.resolve({ code: Number(m[1]), lines: p.lines });
      } else {
        this.pending.lines.push(line);
        if (this.pending.onLine) this.pending.onLine(line);
      }
    }
  }

  /** 編譯一個 javac 參數檔或直通指令列；回傳 { code, lines } */
  sendLine(payload, onLine) {
    const job = this.queue.then(async () => {
      await this.start();
      clearTimeout(this.idle);
      const r = await new Promise((resolve, reject) => {
        this.pending = { resolve, reject, lines: [], onLine };
        this.hold(true);
        this.child.stdin.write(`${payload}\n`);
      }).finally(() => this.hold(false));
      this.compiles++;
      if (this.compiles >= MAX_COMPILES) this.stop();
      else {
        this.idle = setTimeout(() => this.stop(), IDLE_MS);
        if (this.idle.unref) this.idle.unref();
      }
      return r;
    });
    this.queue = job.catch(() => {});
    return job;
  }

  compile(argfile, onLine) {
    return this.sendLine(argfile, onLine);
  }

  compileDirect(cpKey, args, onLine) {
    return this.sendLine(formatDirectLine(cpKey, args), onLine);
  }

  stop() {
    clearTimeout(this.idle);
    const c = this.child;
    this.child = null;
    this.ready = null;
    this.compiles = 0;
    if (!c) return;
    // 關掉 stdin 讓 JavacServer 自己結束（AppCDS 在正常結束時才寫封存檔）；幾秒內沒結束才強制結束
    try { c.stdin.end(); } catch { /* 已結束 */ }
    const t = setTimeout(() => { try { c.kill(); } catch { /* 已結束 */ } }, 3000);
    if (t.unref) t.unref();
    c.once('exit', () => clearTimeout(t));
  }
}

function daemonFor(jdk) {
  let d = daemons.get(jdk.home);
  if (!d) { d = new Daemon(jdk); daemons.set(jdk.home, d); }
  return d;
}

const escDirect = (s) => String(s).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
const formatDirectLine = (cpKey, args) => `\u0002${[escDirect(cpKey || ''), ...args.map(escDirect)].join('\t')}`;

/** 用常駐 javac 編譯；不能用時丟出 err.daemon（呼叫端改用一般的 javac） */
async function compile(jdk, argfile, onLine) {
  if (config.disabled) throw daemonErr('已停用常駐 javac');
  return daemonFor(jdk).compile(argfile, onLine);
}

/** 直通協定編譯：免去磁碟 argfile I/O，並以 cpKey 直接對應 StandardJavaFileManager 快取 */
async function compileDirect(jdk, { cpKey = '', args = [] }, onLine) {
  if (config.disabled) throw daemonErr('已停用常駐 javac');
  return daemonFor(jdk).compileDirect(cpKey, args, onLine);
}

/**
 * 預先啟動並暖機：背景編譯 6 次極小的類別，讓 C2 JIT 提前編譯熱點，
 * 每次之間讓出佇列，不阻塞使用者真正的編譯請求。
 */
async function prewarm(jdk) {
  if (config.disabled || !jdk || !jdk.javac) return false;
  const d = daemonFor(jdk);
  if (d.warmed) return true;
  d.warmed = true;
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-warm-'));
    const src = path.join(dir, 'Warm.java');
    fs.writeFileSync(src, 'import java.util.*;\npublic class Warm { List<String> a = new ArrayList<>(); String f(Map<String, Integer> m) { return a.toString() + m; } }\n');
    for (let i = 0; i < 6; i++) {
      await d.compileDirect('warm', ['-d', dir, src]);
      await new Promise((r) => setImmediate(r));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    d.warmed = false;
    return false;
  }
}

function stopAll() { for (const d of daemons.values()) d.stop(); daemons.clear(); }

module.exports = { configure, compile, compileDirect, prewarm, stopAll, daemonArgs, formatDirectLine, _daemons: daemons };
