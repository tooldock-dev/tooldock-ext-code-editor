'use strict';
/**
 * 管理每個專案的 Eclipse jdt.ls 實例、下載狀態、位置補充與安全寫回 WorkspaceEdit。
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const files = require('../files');
const lspInstall = require('./lsp-install');
const { JavaLspClient, applyTextEditsToString } = require('./lsp-client');

function parseVmArgs(s) {
  return String(s || '-Xmx1G').trim().split(/\s+/).filter(Boolean);
}

/** 從 jdt:// URI 擷取可讀的類別名稱 */
function labelFromJdtUri(uri) {
  const m = /([^/\\?#]+\.(?:class|java))/i.exec(String(uri || ''));
  return m ? m[1].replace(/\.class$/i, '.java') : 'JDK／函式庫.java';
}

/** 若 file 落在專案 realpath 底下（例如 macOS /var → /private/var 或符號連結），轉回使用者開啟的專案路徑 */
function mapToProjectRoot(root, file) {
  if (!file) return file;
  const absRoot = path.resolve(root);
  const absFile = path.resolve(file);
  if (absFile === absRoot || absFile.startsWith(absRoot + path.sep)) return absFile;
  try {
    const realRoot = fs.realpathSync(absRoot);
    if (absFile === realRoot || absFile.startsWith(realRoot + path.sep)) {
      return path.join(absRoot, path.relative(realRoot, absFile));
    }
  } catch { /* 忽略 */ }
  return absFile;
}

class JavaLspManager extends EventEmitter {
  constructor({ dataDir, getSettings, resolveJdk, listJdks, edits, spawnFn } = {}) {
    super();
    this.dataDir = dataDir || null;
    this.getSettings = getSettings || (() => ({}));
    this.resolveJdk = resolveJdk || (async () => null);
    this.listJdks = listJdks || (async () => []);
    this.edits = edits;
    this.spawnFn = spawnFn;
    this.clients = new Map(); // root -> JavaLspClient
    this.downloadPromise = null;
    this.downloading = false;
  }

  _opts() {
    const s = this.getSettings() || {};
    return {
      autoStart: !!s.javaLspAutoStart,
      customPath: String(s.javaLspPath || '').trim(),
      customJavaPath: String(s.javaLspJavaPath || '').trim(),
      vmArgs: parseVmArgs(s.javaLspVmArgs || '-Xmx1G'),
    };
  }

  async status(root) {
    const opts = this._opts();
    const server = lspInstall.findServer({ customPath: opts.customPath, dataDir: this.dataDir });
    const jdksList = await this.listJdks().catch(() => []);
    const toolingJava = await lspInstall.findToolingJava({
      customJavaPath: opts.customJavaPath,
      server,
      jdksList,
    });
    const absRoot = root ? path.resolve(root) : '';
    const client = absRoot ? this.clients.get(absRoot) : null;
    return {
      root: absRoot,
      state: client ? client.state : 'stopped',
      message: client ? client.message : '',
      error: client ? client.error : '',
      server,
      toolingJava,
      autoStart: opts.autoStart,
      downloading: this.downloading,
      vmArgs: opts.vmArgs.join(' '),
    };
  }

  clientOf(root) {
    return this.clients.get(path.resolve(root)) || null;
  }

  requireReady(root) {
    const client = this.clientOf(root);
    if (!client || client.state !== 'ready' || !client.rpc || client.rpc.closed) {
      throw new Error('Java LSP（jdt.ls）尚未就緒');
    }
    return client;
  }

  async start(root, { openDocs = [] } = {}) {
    const absRoot = path.resolve(root);
    const existing = this.clients.get(absRoot);
    if (existing && ['starting', 'importing', 'ready'].includes(existing.state)) {
      for (const d of openDocs) existing.didOpen(d.file, d.text);
      return this.status(absRoot);
    }
    if (existing) {
      await existing.stop().catch(() => {});
      this.clients.delete(absRoot);
    }
    if (!this.dataDir) throw new Error('沒有可用的資料夾存放 Java LSP workspace');

    const opts = this._opts();
    const server = lspInstall.findServer({ customPath: opts.customPath, dataDir: this.dataDir });
    if (!server) {
      throw new Error('找不到 jdt.ls。請安裝 VS Code 的 Red Hat Java 擴充、Homebrew jdtls，或在「Java 環境」點擊一鍵下載官方 jdt.ls');
    }
    const jdksList = await this.listJdks().catch(() => []);
    const toolingJava = await lspInstall.findToolingJava({
      customJavaPath: opts.customJavaPath,
      server,
      jdksList,
    });
    if (!toolingJava) {
      throw new Error('找不到 Java 21 以上的執行環境（jdt.ls 需要 Java 21+，專案本身仍可使用 JDK 8／11／17）');
    }
    const projectJdk = await this.resolveJdk(absRoot).catch(() => null);

    const client = new JavaLspClient({
      root: absRoot,
      dataDir: this.dataDir,
      server,
      toolingJava,
      projectJdk,
      jdksList,
      vmArgs: opts.vmArgs,
      spawnFn: this.spawnFn,
    });
    this.clients.set(absRoot, client);
    client.on('status', (e) => this.emit('status', e));
    client.on('diagnostics', (e) => this.emit('diagnostics', {
      ...e,
      file: e.file ? mapToProjectRoot(absRoot, e.file) : e.file,
    }));
    await client.start({ openDocs });
    return this.status(absRoot);
  }

  async stop(root) {
    const absRoot = path.resolve(root);
    const client = this.clients.get(absRoot);
    if (!client) return { stopped: true };
    this.clients.delete(absRoot);
    await client.stop();
    this.emit('status', { root: absRoot, state: 'stopped', message: 'Java LSP 已停止', error: '' });
    return { stopped: true };
  }

  async stopAll() {
    const list = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(list.map((c) => c.stop().catch(() => {})));
  }

  async restart(root, { clean = false, openDocs = [] } = {}) {
    const absRoot = path.resolve(root);
    const client = this.clients.get(absRoot);
    if (client) {
      this.clients.delete(absRoot);
      if (clean) await client.cleanWorkspace().catch(() => {});
      else await client.stop().catch(() => {});
    }
    return this.start(absRoot, { openDocs });
  }

  download(onProgress) {
    if (this.downloadPromise) return this.downloadPromise;
    this.downloading = true;
    this.downloadPromise = lspInstall.downloadJdtls({
      dataDir: this.dataDir,
      onProgress,
    }).finally(() => {
      this.downloading = false;
      this.downloadPromise = null;
    });
    return this.downloadPromise;
  }

  /** 為位置加上相對路徑、顯示名稱與該行預覽文字 */
  enrichLocations(root, locs) {
    const absRoot = path.resolve(root);
    const fileCache = new Map();
    const linesOf = (file) => {
      if (fileCache.has(file)) return fileCache.get(file);
      let lines = null;
      try {
        const doc = files.readText(file);
        if (!doc.binary && !doc.tooLarge) lines = doc.text.split('\n');
      } catch { lines = null; }
      fileCache.set(file, lines);
      return lines;
    };
    return (locs || []).map((loc) => {
      if (loc.file) {
        const mapped = mapToProjectRoot(absRoot, loc.file);
        const rel = files.inside(absRoot, mapped)
          ? path.relative(absRoot, mapped).split(path.sep).join('/')
          : mapped;
        const lines = linesOf(mapped);
        const lineText = lines && lines[loc.line - 1] !== undefined ? lines[loc.line - 1] : '';
        return {
          ...loc,
          file: mapped,
          rel,
          fileName: path.basename(mapped),
          name: loc.name || path.basename(mapped),
          text: lineText.trim().slice(0, 200),
          lineText,
        };
      }
      return {
        ...loc,
        rel: labelFromJdtUri(loc.uri),
        fileName: labelFromJdtUri(loc.uri),
        name: loc.name || labelFromJdtUri(loc.uri),
        text: '',
        lineText: '',
        virtual: true,
      };
    });
  }

  /**
   * 套用 WorkspaceEdit：
   *   - 已在編輯器開啟的檔案回傳 openEdits，讓畫面用 ⌘Z 可復原的方式更新；
   *   - 未開啟且在專案內的檔案直接透過 backend/edits.js 原子寫入（保留 EOL/BOM，可復原）。
   */
  applyWorkspaceEdit(root, normalizedEdit, { label = 'Java LSP 重構', openFiles = [] } = {}) {
    const absRoot = path.resolve(root);
    const openSet = new Set(openFiles.map((f) => path.resolve(f)));
    const openEdits = {};
    const diskFiles = [];
    const renamedFiles = [];
    const op = this.edits ? this.edits.begin(label) : null;

    for (const f of (normalizedEdit && normalizedEdit.files) || []) {
      if (!f.file || !f.edits || !f.edits.length) continue;
      const abs = mapToProjectRoot(absRoot, f.file);
      if (openSet.has(abs)) {
        openEdits[abs] = f.edits;
        continue;
      }
      if (!files.inside(absRoot, abs)) continue;
      const doc = files.readText(abs);
      if (doc.binary || doc.tooLarge) continue;
      const nextText = applyTextEditsToString(doc.text, f.edits);
      if (nextText === doc.text) continue;
      const buf = files.encodeText(nextText, doc.eol, doc.bom);
      if (op) op.write(abs, buf);
      else files.writeAtomic(abs, buf);
      diskFiles.push(abs);
    }

    for (const r of (normalizedEdit && normalizedEdit.renames) || []) {
      if (!r.oldFile || !r.newFile) continue;
      const oldAbs = mapToProjectRoot(absRoot, r.oldFile);
      const newAbs = mapToProjectRoot(absRoot, r.newFile);
      if (!files.inside(absRoot, oldAbs) || !files.inside(absRoot, newAbs)) continue;
      if (!fs.existsSync(oldAbs)) continue;
      const buf = fs.readFileSync(oldAbs);
      if (op) {
        op.write(newAbs, buf);
        op.remove(oldAbs);
      } else {
        files.writeAtomic(newAbs, buf);
        fs.rmSync(oldAbs, { force: true });
        files.notifyChange(oldAbs);
      }
      renamedFiles.push({ oldFile: oldAbs, newFile: newAbs });
    }

    const undoId = op ? this.edits.commit(op) : null;
    return { openEdits, diskFiles, renamedFiles, undoId };
  }
}

module.exports = { JavaLspManager, parseVmArgs, labelFromJdtUri };
