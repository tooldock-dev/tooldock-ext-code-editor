'use strict';
/**
 * Eclipse jdt.ls 偵測、Java 21+ 執行環境選擇，以及官方 jdt.ls 一鍵下載安裝。
 *
 * 偵測順序：
 *   1. 設定 codeEditor.javaLspPath
 *   2. 擴充自行下載的 <dataDir>/jdtls/current
 *   3. 本機 VS Code / Insiders / Cursor / VSCodium 的 Red Hat Java 擴充（redhat.java-*）
 *   4. 系統／Homebrew 安裝的 jdtls
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const jdks = require('./jdks');

const DEFAULT_DOWNLOAD_URL = 'https://download.eclipse.org/jdtls/snapshots/jdt-language-server-latest.tar.gz';
const MIN_JAVA_FEATURE = 21;
const LAUNCHER_RE = /^org\.eclipse\.equinox\.launcher_.*\.jar$/;
const CORE_JAR_RE = /^org\.eclipse\.jdt\.ls\.core_(\d+\.\d+\.\d+).*\.jar$/;
const MAX_REDIRECTS = 5;

function platformConfigNames(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') return arch === 'arm64' ? ['config_mac_arm', 'config_mac'] : ['config_mac'];
  if (platform === 'win32') return ['config_win'];
  return arch === 'arm64' ? ['config_linux_arm', 'config_linux'] : ['config_linux'];
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function compareSemver(a, b) {
  const pa = String(a || '').split('-')[0].split('.').map((n) => Number(n) || 0);
  const pb = String(b || '').split('-')[0].split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function findLauncherInPlugins(pluginsDir) {
  if (!isDir(pluginsDir)) return null;
  let list = [];
  try { list = fs.readdirSync(pluginsDir); } catch { return null; }
  const launcherName = list.find((n) => LAUNCHER_RE.test(n));
  if (!launcherName) return null;
  let version = '';
  const coreName = list.find((n) => CORE_JAR_RE.test(n));
  if (coreName) {
    const m = CORE_JAR_RE.exec(coreName);
    if (m) version = m[1];
  }
  return { launcher: path.join(pluginsDir, launcherName), version };
}

function findConfigDir(serverRoot, configNames) {
  for (const name of configNames) {
    const p = path.join(serverRoot, name);
    if (isDir(p)) return p;
  }
  return null;
}

function findBundledJre(extRoot) {
  const jreBase = path.join(extRoot, 'jre');
  if (!isDir(jreBase)) return null;
  let entries = [];
  try { entries = fs.readdirSync(jreBase).filter((n) => !n.startsWith('.')).sort().reverse(); } catch { return null; }
  for (const name of entries) {
    const candidate = path.join(jreBase, name);
    if (isDir(candidate) && isFile(jdks.exe(candidate, 'java'))) return candidate;
    const macHome = path.join(candidate, 'Contents', 'Home');
    if (isDir(macHome) && isFile(jdks.exe(macHome, 'java'))) return macHome;
  }
  return null;
}

/**
 * 檢查一個路徑是否為可用的 jdt.ls 安裝：
 * 支援：launcher jar 本身、plugins/ 資料夾、VS Code redhat.java-* 擴充資料夾、或標準 jdt.ls 根目錄。
 */
function inspectServerDir(inputPath, source = 'custom', configNames = platformConfigNames()) {
  if (!inputPath) return null;
  const target = path.resolve(String(inputPath));
  if (!fs.existsSync(target)) return null;

  let serverRoot = null;
  let launcher = null;
  let version = '';
  let bundledJre = null;

  if (isFile(target) && LAUNCHER_RE.test(path.basename(target))) {
    launcher = target;
    const pluginsDir = path.dirname(target);
    serverRoot = path.dirname(pluginsDir);
    const info = findLauncherInPlugins(pluginsDir);
    if (info && info.version) version = info.version;
  } else if (isDir(target)) {
    // 1. 直接傳入 plugins/ 資料夾
    if (path.basename(target) === 'plugins') {
      const info = findLauncherInPlugins(target);
      if (info) {
        launcher = info.launcher;
        version = info.version;
        serverRoot = path.dirname(target);
      }
    }
    // 2. 標準 jdt.ls 根目錄（底下有 plugins/）
    if (!launcher) {
      const info = findLauncherInPlugins(path.join(target, 'plugins'));
      if (info) {
        launcher = info.launcher;
        version = info.version;
        serverRoot = target;
        // 可能是 redhat.java/server，上一層可能有 jre 與 package.json
        const parent = path.dirname(target);
        if (!bundledJre && isDir(path.join(parent, 'jre'))) bundledJre = findBundledJre(parent);
        if (!version && isFile(path.join(parent, 'package.json'))) {
          try { version = String(JSON.parse(fs.readFileSync(path.join(parent, 'package.json'), 'utf8')).version || ''); } catch { /* 忽略 */ }
        }
      }
    }
    // 3. VS Code redhat.java-* 擴充目錄（底下有 server/plugins/）
    if (!launcher) {
      const serverSub = path.join(target, 'server');
      const info = findLauncherInPlugins(path.join(serverSub, 'plugins'));
      if (info) {
        launcher = info.launcher;
        version = info.version;
        serverRoot = serverSub;
        bundledJre = findBundledJre(target);
        if (isFile(path.join(target, 'package.json'))) {
          try {
            const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
            if (pkg && pkg.version) version = String(pkg.version);
          } catch { /* 忽略 */ }
        }
      }
    }
    // 4. Homebrew jdtls 根目錄（底下有 libexec/plugins/）
    if (!launcher) {
      const libexec = path.join(target, 'libexec');
      const info = findLauncherInPlugins(path.join(libexec, 'plugins'));
      if (info) {
        launcher = info.launcher;
        version = info.version;
        serverRoot = libexec;
      }
    }
  }

  if (!launcher || !serverRoot) return null;
  const configDir = findConfigDir(serverRoot, configNames);
  if (!configDir) return null;
  return {
    source,
    root: serverRoot,
    launcher,
    configDir,
    bundledJre: bundledJre || null,
    version: version || '',
  };
}

function defaultExtDirs() {
  const home = os.homedir();
  return [
    path.join(home, '.vscode', 'extensions'),
    path.join(home, '.vscode-insiders', 'extensions'),
    path.join(home, '.cursor', 'extensions'),
    path.join(home, '.vscode-oss', 'extensions'),
  ];
}

function findVscodeJavaExts(extDirs = defaultExtDirs()) {
  const found = [];
  for (const dir of extDirs) {
    if (!isDir(dir)) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!name.startsWith('redhat.java-')) continue;
      const full = path.join(dir, name);
      if (!isDir(full)) continue;
      const ver = name.slice('redhat.java-'.length);
      found.push({ path: full, ver });
    }
  }
  found.sort((a, b) => compareSemver(b.ver, a.ver));
  return found.map((x) => x.path);
}

function pathJdtlsCandidates() {
  const out = [];
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const bin = path.join(dir, process.platform === 'win32' ? 'jdtls.cmd' : 'jdtls');
    try {
      const real = fs.realpathSync(bin);
      const root = path.dirname(path.dirname(real));
      out.push(path.join(root, 'libexec'), root);
    } catch { /* 不存在 */ }
  }
  return out;
}

function defaultSystemDirs() {
  return [
    '/opt/homebrew/opt/jdtls/libexec',
    '/usr/local/opt/jdtls/libexec',
    '/usr/share/java/jdtls',
    '/opt/jdtls',
    ...pathJdtlsCandidates(),
  ];
}

function findServer({ customPath = '', dataDir = null, extDirs, systemDirs } = {}) {
  const configNames = platformConfigNames();
  const custom = String(customPath || '').trim();
  if (custom) {
    const info = inspectServerDir(custom, 'setting', configNames);
    if (info) return info;
  }
  if (dataDir) {
    const managed = inspectServerDir(path.join(dataDir, 'jdtls', 'current'), 'managed', configNames);
    if (managed) return managed;
  }
  for (const ext of findVscodeJavaExts(extDirs)) {
    const info = inspectServerDir(ext, 'vscode', configNames);
    if (info) return info;
  }
  for (const sys of (systemDirs || defaultSystemDirs())) {
    const info = inspectServerDir(sys, 'system', configNames);
    if (info) return info;
  }
  return null;
}

/**
 * 找出用來啟動 jdt.ls 的 Java 21+ 執行環境。
 * 偏好順序：自訂路徑 → VS Code 擴充內建 JRE → 系統 JDK（優先 HotSpot 與較新版本）。
 */
async function findToolingJava({ customJavaPath = '', server = null, jdksList = null } = {}) {
  const custom = String(customJavaPath || '').trim();
  if (custom) {
    const info = await jdks.inspect(custom);
    if (info && info.feature >= MIN_JAVA_FEATURE) {
      return { ...info, java: jdks.exe(info.home, 'java'), source: 'setting' };
    }
  }
  if (server && server.bundledJre) {
    const info = await jdks.inspect(server.bundledJre);
    if (info && info.feature >= MIN_JAVA_FEATURE) {
      return { ...info, java: jdks.exe(info.home, 'java'), source: 'vscode-jre' };
    }
  }
  const list = Array.isArray(jdksList) ? jdksList : await jdks.discover();
  const candidates = list
    .filter((j) => j && !j.missing && j.feature >= MIN_JAVA_FEATURE)
    .sort((a, b) => (Number(!!a.openj9) - Number(!!b.openj9)) || (b.feature - a.feature));
  if (candidates.length) {
    const j = candidates[0];
    return { ...j, java: jdks.exe(j.home, 'java'), source: 'jdk' };
  }
  return null;
}

function downloadFile(url, destPath, { onProgress, signal, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new Error('下載已取消')); return; }
    let parsed;
    try { parsed = new URL(url); } catch { reject(new Error(`下載網址不正確：${url}`)); return; }
    const mod = parsed.protocol === 'http:' ? http : https;
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    const req = mod.get(parsed, { headers: { 'User-Agent': 'tooldock-code-editor' } }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) {
          done(reject, new Error('下載重新導向次數過多'));
          return;
        }
        const nextUrl = new URL(res.headers.location, parsed).href;
        downloadFile(nextUrl, destPath, { onProgress, signal, redirects: redirects + 1 }).then(
          (v) => done(resolve, v),
          (e) => done(reject, e),
        );
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        done(reject, new Error(`下載失敗（HTTP ${code}）`));
        return;
      }
      const total = Number(res.headers['content-length'] || 0);
      let received = 0;
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const out = fs.createWriteStream(destPath);
      let lastReport = 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (onProgress && (now - lastReport >= 120 || (total && received >= total))) {
          lastReport = now;
          const percent = total ? Math.min(100, Math.round((received / total) * 100)) : null;
          onProgress({ phase: 'downloading', received, total, percent });
        }
      });
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => done(resolve, { received, total }));
      });
      out.on('error', (err) => {
        fs.rmSync(destPath, { force: true });
        done(reject, err);
      });
      res.on('error', (err) => {
        out.destroy();
        fs.rmSync(destPath, { force: true });
        done(reject, err);
      });
    });

    const onAbort = () => {
      req.destroy(new Error('下載已取消'));
      fs.rmSync(destPath, { force: true });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
    req.on('error', (err) => {
      fs.rmSync(destPath, { force: true });
      done(reject, err);
    });
  });
}

function extractTarGz(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const proc = spawn('tar', ['-xzf', archivePath, '-C', destDir], { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`解壓縮 jdt.ls 失敗（代碼 ${code}）${stderr ? `：${stderr.trim()}` : ''}`));
    });
  });
}

async function downloadJdtls({ dataDir, url, onProgress, signal } = {}) {
  if (!dataDir) throw new Error('沒有可用的資料夾存放 jdt.ls');
  const dlUrl = url || process.env.TOOLDOCK_JDTLS_URL || DEFAULT_DOWNLOAD_URL;
  const baseDir = path.join(dataDir, 'jdtls');
  const partPath = path.join(baseDir, 'download.tar.gz.part');
  const extractDir = path.join(baseDir, `extract-${Date.now()}`);
  const currentDir = path.join(baseDir, 'current');
  const backupDir = path.join(baseDir, `old-${Date.now()}`);

  fs.mkdirSync(baseDir, { recursive: true });
  try {
    if (onProgress) onProgress({ phase: 'downloading', received: 0, total: 0, percent: 0 });
    await downloadFile(dlUrl, partPath, { onProgress, signal });
    if (signal && signal.aborted) throw new Error('下載已取消');
    if (onProgress) onProgress({ phase: 'extracting', received: 0, total: 0, percent: 100 });
    await extractTarGz(partPath, extractDir);
    const inspected = inspectServerDir(extractDir, 'managed');
    if (!inspected) throw new Error('下載的壓縮檔裡找不到有效的 jdt.ls（缺少 launcher jar 或 config_*）');

    const hadCurrent = fs.existsSync(currentDir);
    if (hadCurrent) fs.renameSync(currentDir, backupDir);
    try {
      fs.renameSync(extractDir, currentDir);
    } catch (err) {
      if (hadCurrent && fs.existsSync(backupDir)) fs.renameSync(backupDir, currentDir);
      throw err;
    }
    if (hadCurrent) fs.rmSync(backupDir, { recursive: true, force: true });
    return inspectServerDir(currentDir, 'managed');
  } catch (err) {
    fs.rmSync(extractDir, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(partPath, { force: true });
  }
}

module.exports = {
  findServer,
  findToolingJava,
  findVscodeJavaExts,
  inspectServerDir,
  downloadJdtls,
  platformConfigNames,
  DEFAULT_DOWNLOAD_URL,
  MIN_JAVA_FEATURE,
};
