'use strict';
/**
 * 一鍵下載官方 Eclipse Adoptium Temurin LTS JDK（8 / 11 / 17 / 21 / 25）。
 * 下載至 <dataDir>/jdks/temurin-<feature>，不需管理者權限，也不會動到系統既有 JDK。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const jdks = require('./jdks');

const SUPPORTED_VERSIONS = [21, 17, 11, 8];
const ALLOWED_VERSIONS = new Set([8, 11, 17, 21, 25]);
const MAX_REDIRECTS = 8;

function adoptiumPlatform(platform = process.platform, arch = process.arch) {
  const osName = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux';
  const archName = arch === 'arm64' ? 'aarch64' : 'x64';
  return { osName, archName };
}

function adoptiumUrl(feature, platform = process.platform, arch = process.arch) {
  const { osName, archName } = adoptiumPlatform(platform, arch);
  const tpl = process.env.TOOLDOCK_JDK_URL_TEMPLATE;
  if (tpl) {
    return tpl
      .replace(/\{feature\}/g, String(feature))
      .replace(/\{os\}/g, osName)
      .replace(/\{arch\}/g, archName);
  }
  return `https://api.adoptium.net/v3/binary/latest/${feature}/ga/${osName}/${archName}/jdk/hotspot/normal/eclipse`;
}

function hasJavaAndJavac(dir) {
  return fs.existsSync(jdks.exe(dir, 'java')) && fs.existsSync(jdks.exe(dir, 'javac'));
}

/** 在解壓縮資料夾中找出真正的 JDK HOME（支援 macOS Contents/Home 結構） */
function locateJdkHome(extractDir) {
  if (!extractDir || !fs.existsSync(extractDir)) return null;
  const check = (dir) => {
    if (hasJavaAndJavac(dir)) return dir;
    const mac = path.join(dir, 'Contents', 'Home');
    if (hasJavaAndJavac(mac)) return mac;
    return null;
  };
  const direct = check(extractDir);
  if (direct) return direct;
  let entries = [];
  try { entries = fs.readdirSync(extractDir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const hit = check(path.join(extractDir, e.name));
    if (hit) return hit;
  }
  return null;
}

function detectArchiveType(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(4);
    const n = fs.readSync(fd, head, 0, 4, 0);
    if (n >= 2 && head[0] === 0x50 && head[1] === 0x4b) return 'zip';
    if (n >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'tgz';
  } catch { /* 忽略 */ } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* 忽略 */ }
  }
  return 'tgz';
}

function downloadFile(url, destPath, { feature, onProgress, signal, redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new Error('下載已取消')); return; }
    let parsed;
    try { parsed = new URL(url); } catch { reject(new Error(`JDK 下載網址不正確：${url}`)); return; }
    const mod = parsed.protocol === 'http:' ? http : https;
    let settled = false;
    const done = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    const req = mod.get(parsed, { headers: { 'User-Agent': 'tooldock-code-editor' } }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) {
          done(reject, new Error('JDK 下載重新導向次數過多'));
          return;
        }
        const nextUrl = new URL(res.headers.location, parsed).href;
        downloadFile(nextUrl, destPath, { feature, onProgress, signal, redirects: redirects + 1 }).then(
          (v) => done(resolve, v),
          (e) => done(reject, e),
        );
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        done(reject, new Error(`JDK 下載失敗（HTTP ${code}）`));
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
          onProgress({ phase: 'downloading', feature, received, total, percent });
        }
      });
      res.pipe(out);
      out.on('finish', () => out.close(() => done(resolve, { received, total })));
      out.on('error', (err) => { fs.rmSync(destPath, { force: true }); done(reject, err); });
      res.on('error', (err) => { out.destroy(); fs.rmSync(destPath, { force: true }); done(reject, err); });
    });

    const onAbort = () => {
      req.destroy(new Error('下載已取消'));
      fs.rmSync(destPath, { force: true });
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => { if (signal) signal.removeEventListener('abort', onAbort); });
    req.on('error', (err) => { fs.rmSync(destPath, { force: true }); done(reject, err); });
  });
}

function runExtract(cmd, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`解壓縮 JDK 失敗（${cmd} 代碼 ${code}）${stderr ? `：${stderr.trim()}` : ''}`));
    });
  });
}

async function extractArchive(archivePath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const kind = detectArchiveType(archivePath);
  if (kind === 'zip') {
    if (process.platform === 'win32') {
      await runExtract('tar', ['-xf', archivePath, '-C', destDir]);
    } else {
      await runExtract('unzip', ['-q', '-o', archivePath, '-d', destDir]);
    }
  } else {
    await runExtract('tar', ['-xzf', archivePath, '-C', destDir]);
  }
}

async function downloadJdk({ dataDir, feature = 21, url, onProgress, signal } = {}) {
  const ver = Number(feature);
  if (!ALLOWED_VERSIONS.has(ver)) {
    throw new Error(`不支援下載 JDK ${feature}（支援版本：${[...ALLOWED_VERSIONS].sort((a, b) => a - b).join('、')}）`);
  }
  if (!dataDir) throw new Error('沒有可用的資料夾存放 JDK');

  const dlUrl = url || adoptiumUrl(ver);
  const baseDir = path.join(dataDir, 'jdks');
  const partPath = path.join(baseDir, `download-${ver}.part`);
  const extractDir = path.join(baseDir, `extract-${ver}-${Date.now()}`);
  const targetDir = path.join(baseDir, `temurin-${ver}`);
  const backupDir = path.join(baseDir, `old-${ver}-${Date.now()}`);

  fs.mkdirSync(baseDir, { recursive: true });
  try {
    if (onProgress) onProgress({ phase: 'downloading', feature: ver, received: 0, total: 0, percent: 0 });
    await downloadFile(dlUrl, partPath, { feature: ver, onProgress, signal });
    if (signal && signal.aborted) throw new Error('下載已取消');

    if (onProgress) onProgress({ phase: 'extracting', feature: ver, received: 0, total: 0, percent: 100 });
    await extractArchive(partPath, extractDir);

    const foundHome = locateJdkHome(extractDir);
    if (!foundHome) throw new Error('解壓縮後的 JDK 檔案不完整（找不到 bin/java 或 bin/javac）');
    const inspected = await jdks.inspect(foundHome);
    if (!inspected || !inspected.javac) throw new Error('無法驗證下載的 JDK');

    // 直接搬移 JDK 本體（或 macOS 的 Contents/Home 上層），確保 temurin-<ver> 可被 jdks.discover 直接辨識
    const installSrc = path.basename(foundHome) === 'Home' && path.basename(path.dirname(foundHome)) === 'Contents'
      ? path.dirname(path.dirname(foundHome))
      : foundHome;

    const hadTarget = fs.existsSync(targetDir);
    if (hadTarget) fs.renameSync(targetDir, backupDir);
    try {
      fs.renameSync(installSrc, targetDir);
    } catch (err) {
      if (hadTarget && fs.existsSync(backupDir)) fs.renameSync(backupDir, targetDir);
      throw err;
    }
    if (hadTarget) fs.rmSync(backupDir, { recursive: true, force: true });
    if (fs.existsSync(extractDir)) fs.rmSync(extractDir, { recursive: true, force: true });

    const finalHome = locateJdkHome(targetDir);
    const finalInfo = await jdks.inspect(finalHome);
    if (!finalInfo) throw new Error('安裝後的 JDK 無法讀取');
    return { ...finalInfo, managed: true };
  } catch (err) {
    fs.rmSync(extractDir, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(partPath, { force: true });
  }
}

module.exports = {
  downloadJdk,
  adoptiumUrl,
  locateJdkHome,
  SUPPORTED_VERSIONS,
};
