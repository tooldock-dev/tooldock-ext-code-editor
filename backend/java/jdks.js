'use strict';
/**
 * 找電腦上的 JDK：JAVA_HOME、PATH 上的 java、各平台的常見安裝位置（/usr/lib/jvm、
 * /Library/Java/JavaVirtualMachines、Program Files、SDKMAN、IntelliJ 的 ~/.jdks…），加上使用者自己加的路徑。
 * 版本讀 JDK 的 release 檔；沒有的話（部分 JDK 8 套件）執行 java -version。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

const WIN = process.platform === 'win32';
const exe = (home, tool) => path.join(home, 'bin', WIN ? `${tool}.exe` : tool);
const config = { managedDir: null };

function configure({ managedDir } = {}) {
  if (managedDir !== undefined) config.managedDir = managedDir || null;
}

/** 「1.8.0_392」→ 8，「21.0.2」→ 21，「17」→ 17 */
function feature(version) {
  const m = String(version || '').match(/^(\d+)(?:\.(\d+))?/);
  if (!m) return 0;
  return m[1] === '1' && m[2] ? Number(m[2]) : Number(m[1]);
}

/** 使用者給的路徑可以是 JDK 資料夾、bin 資料夾或 java 執行檔：都換成 JDK 資料夾 */
function normalizeHome(p) {
  let h = path.resolve(String(p || '').trim());
  if (/[\\/]bin[\\/]javaw?(\.exe)?$/i.test(h)) h = path.dirname(path.dirname(h));
  else if (/[\\/]bin$/i.test(h)) h = path.dirname(h);
  // macOS 的 JDK 套件：選了 .jdk 資料夾時用 Contents/Home
  if (fs.existsSync(path.join(h, 'Contents', 'Home', 'bin'))) h = path.join(h, 'Contents', 'Home');
  // JDK 8 的 jre 子資料夾 → 上一層才有 javac
  if (path.basename(h) === 'jre' && fs.existsSync(exe(path.dirname(h), 'javac'))) h = path.dirname(h);
  // macOS 的 /usr/bin/java 只是轉接程式：JAVA_HOME=/usr 時它會找自己而卡住（mvn 沒有任何輸出），
  // 換成 /usr/libexec/java_home 回報的真正 JDK
  if (process.platform === 'darwin' && h === '/usr') h = macDefaultJdk() || h;
  return h;
}

let macDefault;
function macDefaultJdk() {
  if (macDefault !== undefined) return macDefault;
  try {
    const env = { ...process.env };
    delete env.JAVA_HOME;
    macDefault = execFileSync('/usr/libexec/java_home', [], { encoding: 'utf8', timeout: 5000, env }).trim() || null;
  } catch { macDefault = null; }
  return macDefault;
}

function readRelease(home) {
  try {
    const out = {};
    for (const line of fs.readFileSync(path.join(home, 'release'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^(\w+)="?(.*?)"?$/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  } catch { return null; }
}

function javaVersion(home) {
  return new Promise((resolve) => {
    execFile(exe(home, 'java'), ['-version'], { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
      const text = `${stderr || ''}${stdout || ''}`;
      const v = text.match(/version "([^"]+)"/);
      const vendor = /OpenJDK/i.test(text) ? 'OpenJDK' : /HotSpot/i.test(text) ? 'Oracle' : '';
      resolve(v ? { version: v[1], vendor, openj9: /OpenJ9/i.test(text) } : null);
    });
  });
}

const cache = new Map(); // home → { mtime, info }

/** 檢查一個 JDK：回傳 { home, version, feature, vendor, javac, openj9（JVM 是 OpenJ9，例如 IBM Semeru） }，不是 Java 就回傳 null */
async function inspect(p) {
  const home = normalizeHome(p);
  let st;
  try { st = fs.statSync(exe(home, 'java')); } catch { return null; }
  const hit = cache.get(home);
  if (hit && hit.mtime === st.mtimeMs) return hit.info;
  const rel = readRelease(home);
  let version = rel && rel.JAVA_VERSION;
  let vendor = (rel && (rel.IMPLEMENTOR || rel.JAVA_VENDOR)) || '';
  let openj9 = !!rel && /openj9/i.test(`${rel.JVM_VARIANT || ''} ${rel.SOURCE || ''}`);
  if (!version) {
    const v = await javaVersion(home);
    if (!v) return null;
    version = v.version;
    vendor = vendor || v.vendor;
    openj9 = openj9 || v.openj9;
  }
  const info = { home, version, feature: feature(version), vendor, openj9, javac: fs.existsSync(exe(home, 'javac')) };
  cache.set(home, { mtime: st.mtimeMs, info });
  return info;
}

const children = (dir, sub = '') => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => path.join(dir, d.name, sub));
  } catch { return []; }
};

/** 可能的 JDK 位置（還沒檢查） */
function candidates() {
  const home = os.homedir();
  const c = [];
  if (config.managedDir) c.push(...children(config.managedDir));
  if (process.env.JAVA_HOME) c.push(process.env.JAVA_HOME);
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const j = path.join(dir, WIN ? 'java.exe' : 'java');
    try { c.push(path.dirname(path.dirname(fs.realpathSync(j)))); } catch { /* 沒有 */ }
  }
  if (process.platform === 'darwin') {
    c.push(...children('/Library/Java/JavaVirtualMachines', 'Contents/Home'));
    c.push(...children(path.join(home, 'Library/Java/JavaVirtualMachines'), 'Contents/Home'));
    c.push(...children('/opt/homebrew/opt').filter((d) => /openjdk/.test(d)).map((d) => path.join(d, 'libexec/openjdk.jdk/Contents/Home')));
  } else if (WIN) {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
      for (const vendor of ['Java', 'Eclipse Adoptium', 'Eclipse Foundation', 'AdoptOpenJDK', 'Zulu', 'Microsoft', 'Amazon Corretto', 'BellSoft', 'OpenJDK', 'Semeru']) {
        c.push(...children(path.join(base, vendor)));
      }
    }
  } else {
    c.push(...children('/usr/lib/jvm'), ...children('/usr/java'), ...children('/opt/java'), ...children('/opt'));
  }
  c.push(...children(path.join(home, '.sdkman', 'candidates', 'java')).filter((d) => path.basename(d) !== 'current'));
  c.push(...children(path.join(home, '.jdks')));
  c.push(...children(path.join(home, '.asdf', 'installs', 'java')));
  return c;
}

/**
 * 找到的所有 JDK（依版本由新到舊）；extra 是使用者加的路徑，一定列出（壞掉的標 missing）。
 */
async function discover(extra = []) {
  const seen = new Set();
  const out = [];
  const add = async (p, custom) => {
    let real;
    try { real = fs.realpathSync(normalizeHome(p)); } catch { real = normalizeHome(p); }
    if (seen.has(real)) { if (custom) { const x = out.find((j) => j.real === real); if (x) x.custom = true; } return; }
    seen.add(real);
    const info = await inspect(real);
    if (info) out.push({ ...info, home: normalizeHome(p), real, custom: !!custom });
    else if (custom) out.push({ home: normalizeHome(p), real, version: '', feature: 0, vendor: '', javac: false, custom: true, missing: true });
  };
  for (const p of extra) await add(p, true);
  for (const p of candidates()) await add(p, false);
  return out.sort((a, b) => b.feature - a.feature || String(b.version).localeCompare(String(a.version), undefined, { numeric: true }))
    .map(({ real, ...j }) => j);
}

module.exports = { discover, inspect, feature, normalizeHome, exe, configure };
