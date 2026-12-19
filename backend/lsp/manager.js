'use strict';
/**
 * 多語言 LSP 管理器：
 *   - 依專案與語言管理多個 GenericLspClient（key = `${absRoot}::${serverId}`）
 *   - 整合既有 JavaLspManager 狀態至統一偵測與推薦介面
 *   - 安裝工作依 install.group 去重（例如 html / css / json 共用 vscode-langservers-extracted）
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const files = require('../files');
const catalog = require('./catalog');
const installer = require('./installer');
const P = require('./protocol');
const { GenericLspClient } = require('./client');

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

class LspManager extends EventEmitter {
  constructor({ dataDir, getSettings, javaLsp, edits, spawnFn, installFn } = {}) {
    super();
    this.dataDir = dataDir || null;
    this.getSettings = getSettings || (() => ({}));
    this.javaLsp = javaLsp || null;
    this.edits = edits || null;
    this.spawnFn = spawnFn;
    this.installFn = installFn || installer.installServer;
    this.clients = new Map(); // `${absRoot}::${serverId}` -> GenericLspClient
    this.installs = new Map(); // group -> Promise
  }

  _key(root, serverId) {
    return `${path.resolve(root)}::${serverId}`;
  }

  _opts() {
    const s = this.getSettings() || {};
    return {
      autoSuggest: s.lspAutoSuggest !== false,
      autoStart: s.lspAutoStart !== false,
      autoInstall: !!s.lspAutoInstall,
      customPaths: installer.parseCustomPaths(s.lspPaths || ''),
      exclude: s.exclude || '',
    };
  }

  _clientState(root, serverId, javaStatus) {
    if (serverId === 'java') {
      return {
        state: javaStatus ? javaStatus.state : 'stopped',
        message: javaStatus ? (javaStatus.message || '') : '',
        error: javaStatus ? (javaStatus.error || '') : '',
      };
    }
    const c = root ? this.clients.get(this._key(root, serverId)) : null;
    return {
      state: c ? c.state : 'stopped',
      message: c ? (c.message || '') : '',
      error: c ? (c.error || '') : '',
    };
  }

  async _serverStatusEntry(spec, root, { customPaths, javaStatus, detection = null } = {}) {
    const det = installer.detectServer(spec, {
      dataDir: this.dataDir,
      projectRoot: root,
      customPaths,
      javaStatus,
    });
    const run = this._clientState(root, spec.id, javaStatus);
    const group = (spec.install && spec.install.group) || spec.id;
    const installing = this.installs.has(group) || (spec.id === 'java' && !!(javaStatus && javaStatus.downloading));
    return {
      ...det,
      ...run,
      installing,
      triggerChars: spec.triggerChars || ['.'],
      ...(detection || {
        detected: false,
        fileCount: 0,
        markers: [],
        pkgDeps: [],
        confidence: '',
        reason: '',
      }),
    };
  }

  /** 偵測專案中所有語言伺服器狀態，回傳 { root, recommended, others, all, settings } */
  async detect(root) {
    const absRoot = root ? path.resolve(root) : '';
    const opts = this._opts();
    const javaStatus = this.javaLsp ? await this.javaLsp.status(absRoot).catch(() => null) : null;
    const projectHits = absRoot ? catalog.detectProject(absRoot, { exclude: opts.exclude }) : [];
    const hitById = new Map(projectHits.map((h) => [h.id, h]));

    const all = [];
    for (const spec of catalog.CATALOG) {
      const hit = hitById.get(spec.id);
      const entry = await this._serverStatusEntry(spec, absRoot, {
        customPaths: opts.customPaths,
        javaStatus,
        detection: hit
          ? {
            detected: true,
            fileCount: hit.fileCount,
            markers: hit.markers,
            pkgDeps: hit.pkgDeps,
            confidence: hit.confidence,
            reason: hit.reason,
          }
          : null,
      });
      all.push(entry);
    }

    const hitOrder = new Map(projectHits.map((h, i) => [h.id, i]));
    const recommended = all
      .filter((x) => x.detected)
      .sort((a, b) => (hitOrder.get(a.id) ?? 999) - (hitOrder.get(b.id) ?? 999));
    const others = all.filter((x) => !x.detected);

    return {
      root: absRoot,
      recommended,
      others,
      all,
      settings: {
        autoSuggest: opts.autoSuggest,
        autoStart: opts.autoStart,
        autoInstall: opts.autoInstall,
      },
    };
  }

  /** 依開啟的單一檔案推薦最適合的 LSP */
  async recommendForFile(root, file, { text = '' } = {}) {
    const absRoot = root ? path.resolve(root) : '';
    const match = catalog.matchFile(file, { text });
    if (!match.primary) return { server: null, languageId: '', reason: '', companions: [] };
    const spec = catalog.CATALOG_BY_ID[match.primary];
    const opts = this._opts();
    const javaStatus = (spec.id === 'java' && this.javaLsp)
      ? await this.javaLsp.status(absRoot).catch(() => null)
      : null;
    const server = await this._serverStatusEntry(spec, absRoot, {
      customPaths: opts.customPaths,
      javaStatus,
      detection: {
        detected: true,
        fileCount: 1,
        markers: [],
        pkgDeps: [],
        confidence: spec.primary ? 'high' : 'low',
        reason: match.reason,
      },
    });
    return {
      server,
      languageId: match.languageId,
      reason: match.reason,
      companions: match.companions,
      settings: {
        autoSuggest: opts.autoSuggest,
        autoStart: opts.autoStart,
        autoInstall: opts.autoInstall,
      },
    };
  }

  clientOf(root, serverId) {
    if (!root || !serverId) return null;
    return this.clients.get(this._key(root, serverId)) || null;
  }

  clientsForProject(root) {
    if (!root) return [];
    const prefix = `${path.resolve(root)}::`;
    const out = [];
    for (const [k, c] of this.clients) {
      if (k.startsWith(prefix)) out.push(c);
    }
    return out;
  }

  readyClientForFile(root, file, text = '') {
    const m = catalog.matchFile(file, { text });
    if (!m.primary || m.primary === 'java') return null;
    const c = this.clientOf(root, m.primary);
    return (c && c.state === 'ready' && c.rpc && !c.rpc.closed) ? c : null;
  }

  requireReady(root, serverId) {
    const c = this.clientOf(root, serverId);
    if (!c || c.state !== 'ready' || !c.rpc || c.rpc.closed) {
      const spec = catalog.CATALOG_BY_ID[serverId];
      throw new Error(`${spec ? spec.name : serverId} LSP 尚未就緒`);
    }
    return c;
  }

  async start(root, serverId, { openDocs = [] } = {}) {
    if (serverId === 'java') {
      if (!this.javaLsp) throw new Error('Java LSP 尚未初始化');
      return this.javaLsp.start(root, { openDocs });
    }
    const spec = catalog.CATALOG_BY_ID[serverId];
    if (!spec) throw new Error(`不支援的 LSP 伺服器：${serverId}`);
    const absRoot = path.resolve(root);
    const key = this._key(absRoot, serverId);
    const existing = this.clients.get(key);
    if (existing && ['starting', 'ready'].includes(existing.state)) {
      for (const d of openDocs) existing.didOpen(d.file, d.text);
      return this._serverStatusEntry(spec, absRoot, { customPaths: this._opts().customPaths });
    }
    if (existing) {
      await existing.stop().catch(() => {});
      this.clients.delete(key);
    }

    const opts = this._opts();
    const serverInfo = installer.detectServer(spec, {
      dataDir: this.dataDir,
      projectRoot: absRoot,
      customPaths: opts.customPaths,
    });
    if (!serverInfo.installed) {
      throw new Error(`找不到 ${spec.name} LSP，請先一鍵安裝或於系統安裝`);
    }

    const client = new GenericLspClient({
      spec,
      root: absRoot,
      dataDir: this.dataDir,
      serverInfo,
      spawnFn: this.spawnFn,
    });
    this.clients.set(key, client);
    client.on('status', (e) => this.emit('status', e));
    client.on('diagnostics', (e) => this.emit('diagnostics', {
      ...e,
      file: e.file ? mapToProjectRoot(absRoot, e.file) : e.file,
    }));
    await client.start({ openDocs });
    return this._serverStatusEntry(spec, absRoot, { customPaths: opts.customPaths });
  }

  async stop(root, serverId) {
    if (serverId === 'java' && this.javaLsp) return this.javaLsp.stop(root);
    const absRoot = path.resolve(root);
    const key = this._key(absRoot, serverId);
    const client = this.clients.get(key);
    if (!client) return { stopped: true };
    this.clients.delete(key);
    await client.stop();
    return { stopped: true };
  }

  async restart(root, serverId, { openDocs = [] } = {}) {
    await this.stop(root, serverId);
    return this.start(root, serverId, { openDocs });
  }

  async stopProject(root) {
    const absRoot = path.resolve(root);
    const prefix = `${absRoot}::`;
    const list = [];
    for (const [k, c] of [...this.clients]) {
      if (k.startsWith(prefix)) {
        this.clients.delete(k);
        list.push(c);
      }
    }
    await Promise.all(list.map((c) => c.stop().catch(() => {})));
  }

  async stopAll() {
    const list = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(list.map((c) => c.stop().catch(() => {})));
  }

  async install(serverId, { onProgress, signal } = {}) {
    if (serverId === 'java') {
      if (!this.javaLsp) throw new Error('Java LSP 尚未初始化');
      return this.javaLsp.download((p) => {
        const evt = { id: 'java', group: 'jdtls', ...p };
        if (onProgress) onProgress(evt);
        this.emit('installProgress', evt);
      });
    }
    const spec = catalog.CATALOG_BY_ID[serverId];
    if (!spec) throw new Error(`不支援的 LSP 伺服器：${serverId}`);
    const group = (spec.install && spec.install.group) || serverId;
    if (this.installs.has(group)) return this.installs.get(group);

    const promise = Promise.resolve().then(() => this.installFn(serverId, {
      dataDir: this.dataDir,
      signal,
      onProgress: (p) => {
        if (onProgress) onProgress(p);
        this.emit('installProgress', p);
      },
    })).finally(() => {
      this.installs.delete(group);
    });
    this.installs.set(group, promise);
    return promise;
  }

  async uninstall(serverId) {
    const spec = catalog.CATALOG_BY_ID[serverId];
    if (!spec) throw new Error(`不支援的 LSP 伺服器：${serverId}`);
    const group = (spec.install && spec.install.group) || serverId;
    // 停止共用同一個群組的執行中客戶端
    const targets = catalog.CATALOG.filter((s) => ((s.install && s.install.group) || s.id) === group);
    const toStop = [];
    for (const [k, c] of [...this.clients]) {
      if (targets.some((t) => t.id === c.id) && c.serverInfo && c.serverInfo.source === 'managed') {
        this.clients.delete(k);
        toStop.push(c);
      }
    }
    await Promise.all(toStop.map((c) => c.stop().catch(() => {})));
    if (serverId === 'java' && this.javaLsp) await this.javaLsp.stopAll().catch(() => {});
    return installer.uninstallServer(serverId, { dataDir: this.dataDir });
  }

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
        rel: loc.uri || '',
        fileName: loc.uri || '',
        name: loc.name || loc.uri || '',
        text: '',
        lineText: '',
        virtual: true,
      };
    });
  }

  applyWorkspaceEdit(root, normalizedEdit, { label = 'LSP 重構', openFiles = [] } = {}) {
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
      const nextText = P.applyTextEditsToString(doc.text, f.edits);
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

module.exports = { LspManager };
