'use strict';
/**
 * 多語言 LSP 本機偵測與隔離目錄（<dataDir>/lsp/）一鍵安裝／移除。
 *
 * 偵測順序：
 *   1. 設定 codeEditor.lspPaths（JSON 物件：{ "typescript": "/path/to/bin" }）
 *   2. 擴充隔離安裝目錄 <dataDir>/lsp/<group|id>
 *   3. 專案 node_modules/.bin（npm 類）
 *   4. 專案 Python 虛擬環境（.venv / venv）
 *   5. 系統 PATH 與常見安裝目錄（Homebrew、~/go/bin、~/.cargo/bin、~/.local/bin、LLVM 等）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { CATALOG_BY_ID } = require('./catalog');
const javaLspInstall = require('../java/lsp-install');

const MAX_REDIRECTS = 8;

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isExecutableFile(p) {
  if (!isFile(p)) return false;
  if (process.platform === 'win32') return true;
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseCustomPaths(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string' && v.trim()) out[String(k)] = v.trim();
    }
    return out;
  }
  const s = String(raw).trim();
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parseCustomPaths(parsed);
  } catch { /* 忽略格式錯誤的 JSON */ }
  return {};
}

function exeCandidates(name, platform = process.platform) {
  const n = String(name || '');
  if (!n) return [];
  if (platform === 'win32') {
    if (/\.(exe|cmd|bat)$/i.test(n)) return [n];
    return [`${n}.cmd`, `${n}.exe`, `${n}.bat`, n];
  }
  return [n];
}

function findExecutableInDirs(names, dirs, { platform = process.platform } = {}) {
  const list = Array.isArray(names) ? names : [names];
  for (const dir of dirs) {
    if (!dir || !isDir(dir)) continue;
    for (const name of list) {
      for (const cand of exeCandidates(name, platform)) {
        const full = path.join(dir, cand);
        if (isExecutableFile(full)) return full;
      }
    }
  }
  return null;
}

function defaultSystemBinDirs() {
  const home = os.homedir();
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const extras = [
    path.join(home, '.local', 'bin'),
    path.join(home, 'go', 'bin'),
    path.join(home, '.cargo', 'bin'),
  ];
  if (process.platform === 'darwin') {
    extras.push(
      '/opt/homebrew/bin',
      '/opt/homebrew/opt/llvm/bin',
      '/opt/homebrew/opt/go/bin',
      '/usr/local/bin',
      '/usr/local/opt/llvm/bin',
      '/usr/local/go/bin',
    );
  } else if (process.platform === 'linux') {
    extras.push('/usr/local/bin', '/usr/local/go/bin', '/usr/bin');
  } else if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) extras.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'LLVM', 'bin'));
    extras.push('C:\\Program Files\\LLVM\\bin', 'C:\\Program Files\\Go\\bin');
  }
  const seen = new Set();
  const out = [];
  for (const d of [...pathDirs, ...extras]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out;
}

function findExecutable(names, extraDirs = [], opts = {}) {
  const first = findExecutableInDirs(names, extraDirs, opts);
  if (first) return first;
  return findExecutableInDirs(names, defaultSystemBinDirs(), opts);
}

function managedGroupDir(spec, dataDir) {
  if (!dataDir || !spec || !spec.install) return null;
  const group = spec.install.group || spec.id;
  if (spec.id === 'java') return path.join(dataDir, 'jdtls', 'current');
  return path.join(dataDir, 'lsp', group);
}

function managedBinDirs(spec, dataDir) {
  const dir = managedGroupDir(spec, dataDir);
  if (!dir) return [];
  const strategy = spec.install && spec.install.strategy;
  if (strategy === 'npm') return [path.join(dir, 'node_modules', '.bin')];
  if (strategy === 'go') return [path.join(dir, 'bin')];
  if (strategy === 'github-release') {
    return [
      path.join(dir, 'current', 'bin'),
      path.join(dir, 'current'),
    ];
  }
  return [dir];
}

function projectVenvDirs(projectRoot) {
  if (!projectRoot) return [];
  const sub = process.platform === 'win32' ? 'Scripts' : 'bin';
  return [
    path.join(projectRoot, '.venv', sub),
    path.join(projectRoot, 'venv', sub),
  ];
}

function checkPrerequisites(spec, { javaStatus = null, extraDirs = [] } = {}) {
  const strategy = spec.install && spec.install.strategy;
  if (strategy === 'npm') {
    const npm = findExecutable(['npm'], extraDirs);
    const node = findExecutable(['node'], extraDirs);
    if (!npm || !node) {
      return { prerequisite: 'Node.js / npm', missingPrerequisite: true, tool: !node ? 'node' : 'npm' };
    }
    return { prerequisite: 'Node.js / npm', missingPrerequisite: false, tool: npm };
  }
  if (strategy === 'go') {
    const go = findExecutable(['go'], extraDirs);
    if (!go) {
      return { prerequisite: 'Go 工具鏈（go）', missingPrerequisite: true, tool: 'go' };
    }
    return { prerequisite: 'Go 工具鏈（go）', missingPrerequisite: false, tool: go };
  }
  if (strategy === 'jdtls') {
    const hasJava21 = !!(javaStatus && javaStatus.toolingJava);
    return {
      prerequisite: 'Java 21+',
      missingPrerequisite: !hasJava21,
      tool: hasJava21 ? javaStatus.toolingJava.java : null,
    };
  }
  return { prerequisite: '', missingPrerequisite: false, tool: null };
}

function detectServer(spec, {
  dataDir = null,
  projectRoot = null,
  customPaths = {},
  javaStatus = null,
  systemBinDirs = null,
} = {}) {
  const s = typeof spec === 'string' ? CATALOG_BY_ID[spec] : spec;
  if (!s) return null;
  const customMap = parseCustomPaths(customPaths);
  const manualCommands = s.manualCommands ? s.manualCommands(process.platform) : [];
  const managedDir = managedGroupDir(s, dataDir);

  if (s.id === 'java') {
    const srv = javaStatus && javaStatus.server ? javaStatus.server : javaLspInstall.findServer({ dataDir });
    const hasJava = !!(javaStatus && javaStatus.toolingJava);
    const installed = !!srv;
    return {
      id: s.id,
      name: s.name,
      shortLabel: s.shortLabel,
      category: s.category,
      primary: s.primary,
      installed,
      source: srv ? srv.source : '',
      command: srv ? srv.launcher : '',
      args: [],
      managedDir,
      version: srv ? (srv.version || '') : '',
      canAutoInstall: true,
      prerequisite: 'Java 21+',
      missingPrerequisite: !hasJava,
      manualCommands,
    };
  }

  const prereq = checkPrerequisites(s, { javaStatus });
  const binNames = s.binaries && s.binaries.length ? s.binaries : [s.id];

  // 1. 自訂設定路徑
  if (customMap[s.id]) {
    const target = path.resolve(customMap[s.id]);
    if (isExecutableFile(target)) {
      return {
        id: s.id,
        name: s.name,
        shortLabel: s.shortLabel,
        category: s.category,
        primary: s.primary,
        installed: true,
        source: 'setting',
        command: target,
        args: s.args || [],
        managedDir,
        version: '',
        canAutoInstall: true,
        prerequisite: prereq.prerequisite,
        missingPrerequisite: prereq.missingPrerequisite,
        manualCommands,
      };
    }
  }

  // 2. 擴充隔離安裝目錄
  const managed = findExecutableInDirs(binNames, managedBinDirs(s, dataDir));
  if (managed) {
    return {
      id: s.id,
      name: s.name,
      shortLabel: s.shortLabel,
      category: s.category,
      primary: s.primary,
      installed: true,
      source: 'managed',
      command: managed,
      args: s.args || [],
      managedDir,
      version: readManagedVersion(s, managedDir),
      canAutoInstall: true,
      prerequisite: prereq.prerequisite,
      missingPrerequisite: prereq.missingPrerequisite,
      manualCommands,
    };
  }

  // 3. 專案 node_modules/.bin
  if (projectRoot) {
    const projBin = findExecutableInDirs(binNames, [path.join(projectRoot, 'node_modules', '.bin')]);
    if (projBin) {
      return {
        id: s.id,
        name: s.name,
        shortLabel: s.shortLabel,
        category: s.category,
        primary: s.primary,
        installed: true,
        source: 'project',
        command: projBin,
        args: s.args || [],
        managedDir,
        version: '',
        canAutoInstall: true,
        prerequisite: prereq.prerequisite,
        missingPrerequisite: prereq.missingPrerequisite,
        manualCommands,
      };
    }
  }

  // 4. 專案 Python venv
  if (s.id === 'python' && projectRoot) {
    const venvBin = findExecutableInDirs(binNames, projectVenvDirs(projectRoot));
    if (venvBin) {
      return {
        id: s.id,
        name: s.name,
        shortLabel: s.shortLabel,
        category: s.category,
        primary: s.primary,
        installed: true,
        source: 'venv',
        command: venvBin,
        args: s.args || [],
        managedDir,
        version: '',
        canAutoInstall: true,
        prerequisite: prereq.prerequisite,
        missingPrerequisite: prereq.missingPrerequisite,
        manualCommands,
      };
    }
  }

  // 5. 系統 PATH 與常見目錄
  const sysDirs = systemBinDirs || defaultSystemBinDirs();
  const sysBin = findExecutableInDirs(binNames, sysDirs);
  if (sysBin) {
    return {
      id: s.id,
      name: s.name,
      shortLabel: s.shortLabel,
      category: s.category,
      primary: s.primary,
      installed: true,
      source: 'system',
      command: sysBin,
      args: s.args || [],
      managedDir,
      version: '',
      canAutoInstall: true,
      prerequisite: prereq.prerequisite,
      missingPrerequisite: prereq.missingPrerequisite,
      manualCommands,
    };
  }

  return {
    id: s.id,
    name: s.name,
    shortLabel: s.shortLabel,
    category: s.category,
    primary: s.primary,
    installed: false,
    source: '',
    command: '',
    args: s.args || [],
    managedDir,
    version: '',
    canAutoInstall: true,
    prerequisite: prereq.prerequisite,
    missingPrerequisite: prereq.missingPrerequisite,
    manualCommands,
  };
}

function readManagedVersion(spec, dir) {
  if (!dir || !spec || !spec.install) return '';
  if (spec.install.strategy === 'npm') {
    const mainPkg = spec.install.packages && spec.install.packages[0];
    if (!mainPkg) return '';
    try {
      const p = path.join(dir, 'node_modules', ...mainPkg.split('/'), 'package.json');
      if (isFile(p)) return String(JSON.parse(fs.readFileSync(p, 'utf8')).version || '');
    } catch { /* 忽略 */ }
  }
  const meta = path.join(dir, 'meta.json');
  if (isFile(meta)) {
    try { return String(JSON.parse(fs.readFileSync(meta, 'utf8')).version || ''); } catch { /* 忽略 */ }
  }
  return '';
}

function runCommand(cmd, args, { cwd, env, signal, spawnFn = spawn, onData } = {}) {
  return new Promise((resolve, reject) => {
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);
    let proc;
    try {
      proc = spawnFn(cmd, args, {
        cwd,
        env: env || process.env,
        windowsHide: true,
        shell: useShell,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    let output = '';
    const collect = (d) => {
      const s = d.toString('utf8');
      output += s;
      if (output.length > 8000) output = output.slice(-4000);
      if (onData) onData(s);
    };
    if (proc.stdout) proc.stdout.on('data', collect);
    if (proc.stderr) proc.stderr.on('data', collect);

    const onAbort = () => {
      try { proc.kill('SIGTERM'); } catch { /* 已結束 */ }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    proc.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (code === 0) resolve(output);
      else reject(new Error(`執行失敗（代碼 ${code}）${output.trim() ? `：${output.trim().split('\n').pop()}` : ''}`));
    });
  });
}

function defaultFetchJson(url, { redirects = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch { reject(new Error(`網址不正確：${url}`)); return; }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get(parsed, {
      headers: {
        'User-Agent': 'tooldock-code-editor',
        Accept: 'application/vnd.github+json',
      },
    }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) { reject(new Error('重新導向次數過多')); return; }
        defaultFetchJson(new URL(res.headers.location, parsed).href, { redirects: redirects + 1 }).then(resolve, reject);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        reject(new Error(`取得版本資訊失敗（HTTP ${code}）`));
        return;
      }
      let body = '';
      res.on('data', (c) => { body += c.toString('utf8'); });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function defaultDownloadFile(url, destPath, { onProgress, signal, redirects = 0 } = {}) {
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
        if (redirects >= MAX_REDIRECTS) { done(reject, new Error('下載重新導向次數過多')); return; }
        defaultDownloadFile(new URL(res.headers.location, parsed).href, destPath, { onProgress, signal, redirects: redirects + 1 })
          .then((v) => done(resolve, v), (e) => done(reject, e));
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

function pickGithubAsset(spec, release, platform = process.platform, arch = process.arch) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  if (!assets.length) return null;

  if (spec.id === 'rust') {
    const target = platform === 'darwin'
      ? (arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin')
      : platform === 'win32'
        ? (arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc')
        : (arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu');
    const ext = platform === 'win32' ? '.zip' : '.gz';
    return assets.find((a) => a.name && a.name.includes(target) && a.name.endsWith(ext) && !a.name.endsWith('.vsix')) || null;
  }

  if (spec.id === 'clangd') {
    const osKey = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux';
    return assets.find((a) => a.name && a.name.includes(`clangd-${osKey}-`) && a.name.endsWith('.zip')) || null;
  }

  return null;
}

async function extractArchive(archivePath, destDir, { binName, spawnFn = spawn } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const lower = archivePath.toLowerCase().replace(/\.part$/, '');

  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    await runCommand('tar', ['-xzf', archivePath, '-C', destDir], { spawnFn });
    return;
  }
  if (lower.endsWith('.gz')) {
    const outFile = path.join(destDir, process.platform === 'win32' && !binName.endsWith('.exe') ? `${binName}.exe` : binName);
    await pipeline(
      fs.createReadStream(archivePath),
      zlib.createGunzip(),
      fs.createWriteStream(outFile),
    );
    if (process.platform !== 'win32') fs.chmodSync(outFile, 0o755);
    return;
  }
  if (lower.endsWith('.zip')) {
    if (process.platform === 'win32') {
      await runCommand('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`], { spawnFn });
    } else {
      await runCommand('unzip', ['-q', '-o', archivePath, '-d', destDir], { spawnFn });
    }
    return;
  }
  throw new Error(`不支援的壓縮格式：${path.basename(archivePath)}`);
}

function flattenSingleSubdir(extractDir) {
  let entries = [];
  try { entries = fs.readdirSync(extractDir).filter((n) => !n.startsWith('.') && n !== '__MACOSX'); } catch { return extractDir; }
  if (entries.length === 1) {
    const only = path.join(extractDir, entries[0]);
    if (isDir(only)) return only;
  }
  return extractDir;
}

function chmodBins(dir, binNames) {
  if (process.platform === 'win32') return;
  for (const sub of [dir, path.join(dir, 'bin')]) {
    if (!isDir(sub)) continue;
    for (const name of binNames) {
      const p = path.join(sub, name);
      if (isFile(p)) {
        try { fs.chmodSync(p, 0o755); } catch { /* 忽略 */ }
      }
    }
  }
}

async function installServer(id, {
  dataDir,
  onProgress,
  signal,
  spawnFn = spawn,
  fetchJsonFn = defaultFetchJson,
  downloadFn = defaultDownloadFile,
} = {}) {
  const spec = CATALOG_BY_ID[id];
  if (!spec) throw new Error(`不支援的 LSP 伺服器：${id}`);
  if (!dataDir) throw new Error('沒有可用的資料夾存放 LSP 伺服器');

  const emit = (p) => { if (onProgress) onProgress({ id, group: spec.install.group || id, ...p }); };
  const strategy = spec.install.strategy;

  if (strategy === 'jdtls') {
    return javaLspInstall.downloadJdtls({
      dataDir,
      onProgress: (p) => emit(p),
      signal,
    });
  }

  const baseDir = managedGroupDir(spec, dataDir);
  fs.mkdirSync(baseDir, { recursive: true });

  if (strategy === 'npm') {
    const npm = findExecutable(['npm']);
    if (!npm && spawnFn === spawn) throw new Error('找不到 npm（請先安裝 Node.js 18 以上，或使用手動指令安裝）');
    const pkgJson = path.join(baseDir, 'package.json');
    if (!isFile(pkgJson)) {
      fs.writeFileSync(pkgJson, JSON.stringify({ name: `tooldock-lsp-${spec.install.group}`, private: true }, null, 2));
    }
    emit({ phase: 'installing', message: `正在安裝 ${spec.install.packages.join('、')}…`, percent: null });
    await runCommand(npm || 'npm', ['install', '--no-audit', '--no-fund', '--prefix', baseDir, ...spec.install.packages], {
      cwd: baseDir,
      signal,
      spawnFn,
      onData: () => emit({ phase: 'installing', message: `正在安裝 ${spec.name}…`, percent: null }),
    });
    const bin = findExecutableInDirs(spec.binaries, managedBinDirs(spec, dataDir));
    if (!bin) throw new Error(`安裝完成後找不到執行檔：${spec.binaries.join(' / ')}`);
    emit({ phase: 'done', message: `${spec.name} 安裝完成`, percent: 100 });
    return { id, source: 'managed', command: bin, version: readManagedVersion(spec, baseDir), managedDir: baseDir };
  }

  if (strategy === 'go') {
    const go = findExecutable(['go']);
    if (!go && spawnFn === spawn) throw new Error('找不到 Go 工具鏈（請先安裝 Go，或使用手動指令安裝）');
    const gobin = path.join(baseDir, 'bin');
    fs.mkdirSync(gobin, { recursive: true });
    emit({ phase: 'installing', message: `正在執行 go install ${spec.install.package}…`, percent: null });
    await runCommand(go || 'go', ['install', spec.install.package], {
      cwd: baseDir,
      env: { ...process.env, GOBIN: gobin },
      signal,
      spawnFn,
      onData: () => emit({ phase: 'installing', message: '正在編譯並安裝 gopls…', percent: null }),
    });
    const bin = findExecutableInDirs(spec.binaries, managedBinDirs(spec, dataDir));
    if (!bin) throw new Error('安裝完成後找不到 gopls 執行檔');
    emit({ phase: 'done', message: `${spec.name} 安裝完成`, percent: 100 });
    return { id, source: 'managed', command: bin, version: 'latest', managedDir: baseDir };
  }

  if (strategy === 'github-release') {
    const envKey = `TOOLDOCK_LSP_URL_${id.toUpperCase()}`;
    const overrideUrl = process.env[envKey];
    let dlUrl = overrideUrl || '';
    let version = '';
    let archiveExt = '';

    if (dlUrl) {
      const m = /\.(tar\.gz|tgz|zip|gz)(?:\?|#|$)/i.exec(dlUrl);
      archiveExt = m ? `.${m[1].toLowerCase()}` : '.zip';
    } else {
      emit({ phase: 'fetching', message: `正在查詢 ${spec.name} 最新版本…`, percent: 0 });
      const apiUrl = `https://api.github.com/repos/${spec.install.repo}/releases/latest`;
      const release = await fetchJsonFn(apiUrl);
      const asset = pickGithubAsset(spec, release);
      if (!asset || !asset.browser_download_url) {
        throw new Error(`找不到適用於目前平台（${process.platform}/${process.arch}）的 ${spec.name} 下載檔，請改用手動指令安裝`);
      }
      dlUrl = asset.browser_download_url;
      version = String((release && (release.tag_name || release.name)) || '');
      const m = /\.(tar\.gz|tgz|zip|gz)$/i.exec(asset.name || '');
      archiveExt = m ? `.${m[1].toLowerCase()}` : '.zip';
    }

    const partPath = path.join(baseDir, `download${archiveExt}.part`);
    const extractDir = path.join(baseDir, `extract-${Date.now()}`);
    const currentDir = path.join(baseDir, 'current');
    const backupDir = path.join(baseDir, `old-${Date.now()}`);

    try {
      emit({ phase: 'downloading', message: `正在下載 ${spec.name}…`, percent: 0 });
      await downloadFn(dlUrl, partPath, {
        signal,
        onProgress: (p) => emit({ ...p, message: `正在下載 ${spec.name}…` }),
      });
      if (signal && signal.aborted) throw new Error('下載已取消');

      emit({ phase: 'extracting', message: `正在解壓縮 ${spec.name}…`, percent: 100 });
      await extractArchive(partPath, extractDir, { binName: spec.install.bin, spawnFn });
      const payloadDir = flattenSingleSubdir(extractDir);
      chmodBins(payloadDir, spec.binaries);

      const hadCurrent = fs.existsSync(currentDir);
      if (hadCurrent) fs.renameSync(currentDir, backupDir);
      try {
        fs.renameSync(payloadDir, currentDir);
      } catch (err) {
        if (hadCurrent && fs.existsSync(backupDir)) fs.renameSync(backupDir, currentDir);
        throw err;
      }
      if (hadCurrent) fs.rmSync(backupDir, { recursive: true, force: true });
      fs.rmSync(extractDir, { recursive: true, force: true });

      if (version) {
        try { fs.writeFileSync(path.join(baseDir, 'meta.json'), JSON.stringify({ version, installedAt: Date.now() }, null, 2)); } catch { /* 忽略 */ }
      }
      const bin = findExecutableInDirs(spec.binaries, managedBinDirs(spec, dataDir));
      if (!bin) throw new Error(`解壓縮後找不到 ${spec.name} 執行檔`);
      emit({ phase: 'done', message: `${spec.name} 安裝完成`, percent: 100 });
      return { id, source: 'managed', command: bin, version, managedDir: baseDir };
    } catch (err) {
      fs.rmSync(extractDir, { recursive: true, force: true });
      throw err;
    } finally {
      fs.rmSync(partPath, { force: true });
    }
  }

  throw new Error(`不支援的安裝策略：${strategy}`);
}

function uninstallServer(id, { dataDir } = {}) {
  const spec = CATALOG_BY_ID[id];
  if (!spec) throw new Error(`不支援的 LSP 伺服器：${id}`);
  if (!dataDir) return { removed: false };
  const dir = managedGroupDir(spec, dataDir);
  if (!dir || !fs.existsSync(dir)) return { removed: false };
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  return { removed: true, dir };
}

module.exports = {
  parseCustomPaths,
  findExecutable,
  findExecutableInDirs,
  defaultSystemBinDirs,
  managedGroupDir,
  managedBinDirs,
  checkPrerequisites,
  detectServer,
  installServer,
  uninstallServer,
  pickGithubAsset,
};
