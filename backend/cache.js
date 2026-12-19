'use strict';
/**
 * 編輯器背景快取管理與清理：
 *   - 符號索引快取：<dataDir>/symbols/
 *   - 常駐 javac / AppCDS：<dataDir>/javacd/
 *   - Java LSP（jdt.ls）workspace 與設定快取：<dataDir>/jdtls/workspaces/、<dataDir>/jdtls/config/
 *   - 專案編譯快取：<projectRoot>/.devloop/run/
 *
 * 注意：清除快取一律保留使用者下載的 JDK（<dataDir>/jdks/）、官方 jdt.ls 程式本體（<dataDir>/jdtls/current/）
 * 以及專案設定檔（.devloop/devloop.properties、.devloop/editor.properties）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha1Prefix = (s, len) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, len);

function dirStats(dir) {
  if (!dir || !fs.existsSync(dir)) return { bytes: 0, files: 0, exists: false };
  let bytes = 0;
  let files = 0;
  const walk = (p) => {
    let entries;
    try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(p, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        walk(full);
      } else if (e.isFile()) {
        files++;
        try { bytes += fs.statSync(full).size; } catch { /* 忽略 */ }
      }
    }
  };
  try {
    const st = fs.statSync(dir);
    if (st.isFile()) return { bytes: st.size, files: 1, exists: true };
  } catch { return { bytes: 0, files: 0, exists: false }; }
  walk(dir);
  return { bytes, files, exists: true };
}

function removeDirContents(dir, { keep = new Set() } = {}) {
  if (!dir || !fs.existsSync(dir)) return { freedBytes: 0, removed: 0 };
  let freedBytes = 0;
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return { freedBytes: 0, removed: 0 }; }
  for (const name of entries) {
    if (keep.has(name)) continue;
    const full = path.join(dir, name);
    const st = dirStats(full);
    try {
      fs.rmSync(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      freedBytes += st.bytes;
      removed++;
    } catch { /* 忽略使用中或無權限的檔案 */ }
  }
  return { freedBytes, removed };
}

function removeDirWhole(dir) {
  if (!dir || !fs.existsSync(dir)) return { freedBytes: 0, removed: 0 };
  const st = dirStats(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return { freedBytes: st.bytes, removed: st.files || 1 };
  } catch {
    return { freedBytes: 0, removed: 0 };
  }
}

function cachePaths(dataDir, projectRoot) {
  return {
    symbols: dataDir ? path.join(dataDir, 'symbols') : null,
    javacd: dataDir ? path.join(dataDir, 'javacd') : null,
    jdtlsWorkspaces: dataDir ? path.join(dataDir, 'jdtls', 'workspaces') : null,
    jdtlsConfig: dataDir ? path.join(dataDir, 'jdtls', 'config') : null,
    jdtlsBin: dataDir ? path.join(dataDir, 'jdtls', 'current') : null,
    lspServers: dataDir ? path.join(dataDir, 'lsp') : null,
    jdks: dataDir ? path.join(dataDir, 'jdks') : null,
    projectRun: projectRoot ? path.join(projectRoot, '.devloop', 'run') : null,
  };
}

function inspect({ dataDir = null, projectRoot = null } = {}) {
  const p = cachePaths(dataDir, projectRoot);
  const symbols = dirStats(p.symbols);
  const javacd = dirStats(p.javacd);
  const ws = dirStats(p.jdtlsWorkspaces);
  const cfg = dirStats(p.jdtlsConfig);
  const jdtls = { bytes: ws.bytes + cfg.bytes, files: ws.files + cfg.files, exists: ws.exists || cfg.exists };
  const projectRun = dirStats(p.projectRun);
  const totalBytes = symbols.bytes + javacd.bytes + jdtls.bytes + projectRun.bytes;
  return {
    symbols,
    javacd,
    jdtls,
    projectRun,
    totalBytes,
    downloads: {
      jdtlsBin: dirStats(p.jdtlsBin),
      lspServers: dirStats(p.lspServers),
      jdks: dirStats(p.jdks),
    },
  };
}

async function clear({ scopes = ['all'], dataDir = null, projectRoot = null, hooks = {} } = {}) {
  const list = Array.isArray(scopes) ? scopes : [scopes];
  const expanded = list.includes('all') ? ['symbols', 'javacd', 'jdtls', 'projectRun'] : [...new Set(list)];
  const p = cachePaths(dataDir, projectRoot);
  let freedBytes = 0;
  const cleared = [];

  for (const scope of expanded) {
    if (scope === 'symbols' && p.symbols) {
      if (hooks.beforeClearSymbols) await hooks.beforeClearSymbols();
      const r = removeDirContents(p.symbols);
      freedBytes += r.freedBytes;
      cleared.push('symbols');
    } else if (scope === 'javacd' && p.javacd) {
      if (hooks.beforeClearJavacd) await hooks.beforeClearJavacd();
      const r = removeDirContents(p.javacd);
      freedBytes += r.freedBytes;
      cleared.push('javacd');
    } else if (scope === 'jdtls' && (p.jdtlsWorkspaces || p.jdtlsConfig)) {
      if (hooks.beforeClearJdtls) await hooks.beforeClearJdtls();
      const r1 = removeDirContents(p.jdtlsWorkspaces);
      const r2 = removeDirContents(p.jdtlsConfig);
      freedBytes += r1.freedBytes + r2.freedBytes;
      cleared.push('jdtls');
    } else if (scope === 'projectRun' && p.projectRun) {
      if (hooks.beforeClearProjectRun) await hooks.beforeClearProjectRun(projectRoot);
      const r = removeDirWhole(p.projectRun);
      freedBytes += r.freedBytes;
      cleared.push('projectRun');
    }
  }

  return {
    cleared,
    freedBytes,
    info: inspect({ dataDir, projectRoot }),
  };
}

const ORPHAN_RE = /(\.part$|\.tmp$|^(?:extract|old)-)/i;

/** 背景清理：移除中斷殘留暫存檔，以及超過 maxAgeDays 且不再屬於任何專案的舊快取 */
function prune({ dataDir = null, activeRoots = [], maxAgeDays = 30, now = Date.now() } = {}) {
  if (!dataDir) return { removed: 0, freedBytes: 0 };
  const p = cachePaths(dataDir, null);
  const cutoff = now - maxAgeDays * 86400 * 1000;
  let removed = 0;
  let freedBytes = 0;

  // 1. 清理殘留的暫存檔與舊解壓縮目錄（含 <dataDir>/lsp/<group>/ 底下殘留）
  const orphanDirs = [p.jdks, path.join(dataDir, 'jdtls'), p.javacd, p.symbols];
  if (p.lspServers && fs.existsSync(p.lspServers)) {
    orphanDirs.push(p.lspServers);
    try {
      for (const e of fs.readdirSync(p.lspServers, { withFileTypes: true })) {
        if (e.isDirectory()) orphanDirs.push(path.join(p.lspServers, e.name));
      }
    } catch { /* 忽略 */ }
  }
  for (const dir of orphanDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!ORPHAN_RE.test(name)) continue;
      const full = path.join(dir, name);
      const r = removeDirWhole(full);
      removed += r.removed;
      freedBytes += r.freedBytes;
    }
  }

  // 2. 清理已移除專案且超過期限的符號索引（.json 與 .tri 側車）與 jdt.ls workspace
  const symKeep = new Set();
  for (const r of activeRoots) {
    const h = sha1Prefix(r, 20);
    symKeep.add(`${h}.json`);
    symKeep.add(`${h}.tri`);
  }
  const wsKeep = new Set(activeRoots.map((r) => sha1Prefix(r, 16)));

  const pruneStale = (dir, keepSet) => {
    if (!dir || !fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { return; }
    for (const name of entries) {
      if (keepSet.has(name)) continue;
      const full = path.join(dir, name);
      let mtime = now;
      try { mtime = fs.statSync(full).mtimeMs; } catch { continue; }
      if (mtime < cutoff) {
        const r = removeDirWhole(full);
        removed += r.removed;
        freedBytes += r.freedBytes;
      }
    }
  };
  pruneStale(p.symbols, symKeep);
  pruneStale(p.jdtlsWorkspaces, wsKeep);

  return { removed, freedBytes };
}

class BackgroundCache {
  constructor() {
    this.timers = new Set();
    this.warmed = new Set();
  }

  _schedule(fn, delayMs) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      Promise.resolve().then(fn).catch(() => {});
    }, delayMs);
    if (t.unref) t.unref();
    this.timers.add(t);
    return t;
  }

  /** 在背景預熱單一專案的符號索引與常駐 javac（同一專案不重複執行） */
  warmup(root, { symbolsRefresh, prewarmJavacd, force = false, delayMs = 300 } = {}) {
    if (!root) return false;
    const key = path.resolve(root);
    if (!force && this.warmed.has(key)) return false;
    this.warmed.add(key);
    this._schedule(async () => {
      if (symbolsRefresh) await Promise.resolve(symbolsRefresh(key)).catch(() => {});
      if (prewarmJavacd) await Promise.resolve(prewarmJavacd(key)).catch(() => {});
    }, delayMs);
    return true;
  }

  forget(root) {
    if (root) this.warmed.delete(path.resolve(root));
  }

  resetWarmed() {
    this.warmed.clear();
  }

  schedulePrune(fn, delayMs = 15000) {
    return this._schedule(fn, delayMs);
  }

  dispose() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.warmed.clear();
  }
}

module.exports = {
  inspect,
  clear,
  prune,
  dirStats,
  BackgroundCache,
};
