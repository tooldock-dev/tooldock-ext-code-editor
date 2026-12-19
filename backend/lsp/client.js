'use strict';
/**
 * 通用多語言 LSP 用戶端。
 * 複用 LspConnection（Content-Length JSON-RPC 2.0）與 backend/lsp/protocol.js。
 */
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { LspConnection } = require('../java/lsp-rpc');
const P = require('./protocol');

function isMethodUnsupportedError(err) {
  if (!err) return false;
  return err.code === -32601 || err.code === -32602 && /not supported/i.test(String(err.message || ''));
}

class GenericLspClient extends EventEmitter {
  constructor({
    spec,
    root,
    dataDir = null,
    serverInfo,
    spawnFn = spawn,
  }) {
    super();
    this.spec = spec;
    this.id = spec.id;
    this.root = path.resolve(root);
    this.rootUri = P.fileToUri(this.root);
    this.dataDir = dataDir;
    this.serverInfo = serverInfo;
    this.spawnFn = spawnFn;

    this.state = 'stopped'; // stopped | starting | ready | error
    this.message = '';
    this.error = '';
    this.proc = null;
    this.rpc = null;
    this.versions = new Map(); // uri -> version
    this.openQueue = [];
    this.capabilities = {};
    this.stopping = false;
    this._exited = null;
  }

  _setStatus(state, message = '', error = '') {
    this.state = state;
    this.message = message;
    this.error = error;
    this.emit('status', {
      root: this.root,
      serverId: this.id,
      state,
      message,
      error,
    });
  }

  _configSection(section) {
    const settings = this.spec.settings || {};
    if (!section) return settings;
    const parts = String(section).split('.');
    let cur = settings;
    for (const p of parts) {
      if (cur && typeof cur === 'object' && p in cur) cur = cur[p];
      else return null;
    }
    return cur;
  }

  _hasCap(name) {
    const caps = this.capabilities;
    if (!caps || typeof caps !== 'object') return true;
    if (!(name in caps)) return false;
    const v = caps[name];
    return v !== false && v !== null && v !== undefined;
  }

  async _safeRequest(method, params, fallback) {
    if (!this.rpc || this.rpc.closed) return fallback;
    try {
      return await this.rpc.request(method, params);
    } catch (err) {
      if (isMethodUnsupportedError(err)) return fallback;
      throw err;
    }
  }

  async start({ openDocs = [] } = {}) {
    if (this.state === 'starting' || this.state === 'ready') return this;
    this.stopping = false;
    this._setStatus('starting', `正在啟動 ${this.spec.name} LSP…`);

    const cmd = this.serverInfo.command;
    const args = Array.isArray(this.serverInfo.args) ? this.serverInfo.args : (this.spec.args || []);
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd);

    let proc;
    try {
      proc = this.spawnFn(cmd, args, {
        cwd: this.root,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: useShell,
        env: { ...process.env },
      });
    } catch (err) {
      this._setStatus('error', `啟動 ${this.spec.name} LSP 失敗`, err.message);
      throw err;
    }

    this.proc = proc;
    this._exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
    let stderrBuf = '';
    if (proc.stderr) {
      proc.stderr.on('data', (d) => {
        stderrBuf += d.toString('utf8');
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-2000);
      });
    }
    proc.on('error', (err) => {
      if (!this.stopping) this._setStatus('error', `${this.spec.name} LSP 發生錯誤`, err.message);
    });
    proc.on('exit', (code) => {
      if (this.rpc) this.rpc.dispose(new Error(`${this.spec.name} LSP 已結束（代碼 ${code}）`));
      this.proc = null;
      if (!this.stopping && this.state !== 'error') {
        const msg = stderrBuf.trim().split('\n').pop() || `代碼 ${code}`;
        this._setStatus('error', `${this.spec.name} LSP 已意外結束`, msg);
      }
    });

    const rpc = new LspConnection(proc.stdout, proc.stdin);
    this.rpc = rpc;
    rpc.on('error', () => { /* 由 exit 處理 */ });
    rpc.onRequest('workspace/configuration', (params) => (
      (params && Array.isArray(params.items) ? params.items : []).map((it) => this._configSection(it && it.section))
    ));
    rpc.onRequest('client/registerCapability', () => null);
    rpc.onRequest('client/unregisterCapability', () => null);
    rpc.onRequest('window/workDoneProgress/create', () => null);
    rpc.onRequest('workspace/workspaceFolders', () => ([{ uri: this.rootUri, name: path.basename(this.root) }]));
    rpc.onRequest('workspace/applyEdit', (params) => {
      const edit = params && params.edit ? P.normalizeWorkspaceEdit(params.edit) : { files: [], renames: [] };
      if (typeof this._captureApplyEdit === 'function') {
        this._captureApplyEdit(edit);
      } else {
        this.emit('applyEdit', { root: this.root, serverId: this.id, label: String((params && params.label) || ''), edit });
      }
      return { applied: true };
    });
    rpc.on('notification', (method, params) => this._onNotification(method, params));

    const initializationOptions = this.spec.buildInitOptions
      ? this.spec.buildInitOptions({ root: this.root, dataDir: this.dataDir })
      : {};

    try {
      const initResult = await rpc.request('initialize', {
        processId: process.pid,
        clientInfo: { name: 'ToolDock Code Editor' },
        rootPath: this.root,
        rootUri: this.rootUri,
        workspaceFolders: [{ uri: this.rootUri, name: path.basename(this.root) }],
        capabilities: {
          workspace: {
            applyEdit: true,
            configuration: true,
            workspaceFolders: true,
            workspaceEdit: { documentChanges: true, resourceOperations: ['rename'] },
            didChangeConfiguration: { dynamicRegistration: true },
            didChangeWatchedFiles: { dynamicRegistration: true },
            executeCommand: { dynamicRegistration: true },
            symbol: { dynamicRegistration: true },
          },
          textDocument: {
            synchronization: { dynamicRegistration: true, didSave: true, willSave: false, willSaveWaitUntil: false },
            publishDiagnostics: { relatedInformation: true, versionSupport: false },
            definition: { linkSupport: true },
            implementation: { linkSupport: true },
            typeDefinition: { linkSupport: true },
            references: {},
            hover: { contentFormat: ['markdown', 'plaintext'] },
            signatureHelp: {
              contextSupport: true,
              signatureInformation: {
                documentationFormat: ['markdown', 'plaintext'],
                parameterInformation: { labelOffsetSupport: true },
              },
            },
            formatting: {},
            rangeFormatting: {},
            completion: {
              completionItem: {
                snippetSupport: true,
                documentationFormat: ['markdown', 'plaintext'],
                resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
              },
            },
            rename: { prepareSupport: true },
            codeAction: {
              codeActionLiteralSupport: {
                codeActionKind: { valueSet: ['quickfix', 'refactor', 'source', 'source.organizeImports'] },
              },
              resolveSupport: { properties: ['edit'] },
            },
            callHierarchy: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          },
          window: { workDoneProgress: true },
        },
        initializationOptions,
      }, 30000);

      this.capabilities = initResult && initResult.capabilities ? initResult.capabilities : {};
      rpc.notify('initialized', {});
      if (this.spec.settings && Object.keys(this.spec.settings).length) {
        rpc.notify('workspace/didChangeConfiguration', { settings: this.spec.settings });
      }
      this._setStatus('ready', `${this.spec.name} LSP 就緒`);

      for (const doc of openDocs) this.didOpen(doc.file, doc.text);
      for (const doc of this.openQueue.splice(0)) this.didOpen(doc.file, doc.text);
    } catch (err) {
      this._setStatus('error', `${this.spec.name} LSP 初始化失敗`, err.message);
      await this.stop();
      throw err;
    }
    return this;
  }

  _onNotification(method, params) {
    if (method === '$/progress' && params && params.value) {
      const v = params.value;
      if (v.kind === 'begin' || v.kind === 'report') {
        const msg = [v.title, v.message].filter(Boolean).join('：');
        if (msg && this.state === 'starting') this._setStatus('starting', msg);
      }
      return;
    }
    if (method === 'textDocument/publishDiagnostics' && params && params.uri) {
      const file = P.uriToFile(params.uri);
      this.emit('diagnostics', {
        root: this.root,
        serverId: this.id,
        uri: params.uri,
        file,
        diagnostics: P.normalizeDiagnostics(params.diagnostics, this.spec.shortLabel || this.id).map((d) => ({
          ...d,
          serverId: this.id,
        })),
      });
    }
  }

  /* ───────────── 文件同步 ───────────── */

  didOpen(file, text = '') {
    if (!this.rpc || this.rpc.closed) {
      if (this.state === 'starting') this.openQueue.push({ file, text });
      return;
    }
    const uri = P.fileToUri(file);
    if (this.versions.has(uri)) {
      this.didChange(file, text);
      return;
    }
    const languageId = this.spec.languageIdFor ? this.spec.languageIdFor(file, text) : this.id;
    this.versions.set(uri, 1);
    this.rpc.notify('textDocument/didOpen', {
      textDocument: { uri, languageId, version: 1, text: String(text || '') },
    });
  }

  didChange(file, text = '') {
    if (!this.rpc || this.rpc.closed) return;
    const uri = P.fileToUri(file);
    if (!this.versions.has(uri)) {
      this.didOpen(file, text);
      return;
    }
    const next = (this.versions.get(uri) || 0) + 1;
    this.versions.set(uri, next);
    this.rpc.notify('textDocument/didChange', {
      textDocument: { uri, version: next },
      contentChanges: [{ text: String(text || '') }],
    });
  }

  didSave(file, text) {
    if (!this.rpc || this.rpc.closed) return;
    const uri = P.fileToUri(file);
    this.rpc.notify('textDocument/didSave', {
      textDocument: { uri },
      ...(text !== undefined ? { text: String(text) } : {}),
    });
    this.didChangeWatchedFiles([{ uri, type: 2 }]);
  }

  didClose(file) {
    if (!this.rpc || this.rpc.closed) return;
    const uri = P.fileToUri(file);
    if (!this.versions.has(uri)) return;
    this.versions.delete(uri);
    this.rpc.notify('textDocument/didClose', { textDocument: { uri } });
  }

  didChangeWatchedFiles(changes) {
    if (!this.rpc || this.rpc.closed || !Array.isArray(changes) || !changes.length) return;
    this.rpc.notify('workspace/didChangeWatchedFiles', {
      changes: changes.map((c) => ({ uri: c.uri || P.fileToUri(c.file), type: c.type || 2 })),
    });
  }

  /* ───────────── 語言功能請求 ───────────── */

  async definition(file, line, col) {
    if (!this._hasCap('definitionProvider')) return [];
    const res = await this._safeRequest('textDocument/definition', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
    }, null);
    return P.normalizeLocations(res);
  }

  async implementation(file, line, col) {
    if (!this._hasCap('implementationProvider')) return [];
    const res = await this._safeRequest('textDocument/implementation', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
    }, null);
    return P.normalizeLocations(res);
  }

  async typeDefinition(file, line, col) {
    if (!this._hasCap('typeDefinitionProvider')) return [];
    const res = await this._safeRequest('textDocument/typeDefinition', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
    }, null);
    return P.normalizeLocations(res);
  }

  async references(file, line, col, { includeDeclaration = false } = {}) {
    if (!this._hasCap('referencesProvider')) return [];
    const res = await this._safeRequest('textDocument/references', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
      context: { includeDeclaration: !!includeDeclaration },
    }, null);
    return P.normalizeLocations(res);
  }

  async hover(file, line, col) {
    if (!this._hasCap('hoverProvider')) return null;
    const res = await this._safeRequest('textDocument/hover', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
    }, null);
    return P.normalizeHover(res);
  }

  async completion(file, line, col, triggerCharacter = '') {
    if (!this._hasCap('completionProvider')) return { isIncomplete: false, items: [] };
    const res = await this._safeRequest('textDocument/completion', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
      context: triggerCharacter
        ? { triggerKind: 2, triggerCharacter }
        : { triggerKind: 1 },
    }, null);
    return P.normalizeCompletions(res);
  }

  async resolveCompletion(rawItem) {
    if (!this.capabilities || !this.capabilities.completionProvider || !this.capabilities.completionProvider.resolveProvider) {
      return P.normalizeCompletionItem(rawItem || {});
    }
    const res = await this._safeRequest('completionItem/resolve', rawItem, rawItem);
    return P.normalizeCompletionItem(res || rawItem);
  }

  async signatureHelp(file, line, col, triggerCharacter = '') {
    if (!this._hasCap('signatureHelpProvider')) return null;
    const res = await this._safeRequest('textDocument/signatureHelp', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
      context: triggerCharacter
        ? { triggerKind: 2, triggerCharacter, isRetrigger: false }
        : { triggerKind: 1, isRetrigger: false },
    }, null);
    return P.normalizeSignatureHelp(res);
  }

  async formatting(file, { tabSize = 4, insertSpaces = true } = {}) {
    if (!this._hasCap('documentFormattingProvider')) return [];
    const res = await this._safeRequest('textDocument/formatting', {
      textDocument: { uri: P.fileToUri(file) },
      options: { tabSize: Number(tabSize) || 4, insertSpaces: !!insertSpaces },
    }, []);
    return P.normalizeTextEdits(res);
  }

  async rangeFormatting(file, line, col, endLine, endCol, { tabSize = 4, insertSpaces = true } = {}) {
    if (!this._hasCap('documentRangeFormattingProvider')) return [];
    const res = await this._safeRequest('textDocument/rangeFormatting', {
      textDocument: { uri: P.fileToUri(file) },
      range: { start: P.posToLsp(line, col), end: P.posToLsp(endLine, endCol) },
      options: { tabSize: Number(tabSize) || 4, insertSpaces: !!insertSpaces },
    }, []);
    return P.normalizeTextEdits(res);
  }

  async prepareRename(file, line, col) {
    if (!this._hasCap('renameProvider')) return null;
    const rp = this.capabilities.renameProvider;
    if (typeof rp === 'object' && !rp.prepareProvider) return null;
    const res = await this._safeRequest('textDocument/prepareRename', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
    }, null);
    if (!res) return null;
    if (res.range) return { ...P.rangeFromLsp(res.range), placeholder: String(res.placeholder || '') };
    if (res.start && res.end) return { ...P.rangeFromLsp(res), placeholder: '' };
    return null;
  }

  async rename(file, line, col, newName) {
    if (!this._hasCap('renameProvider')) return { files: [], renames: [] };
    const res = await this._safeRequest('textDocument/rename', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
      newName: String(newName),
    }, null);
    return P.normalizeWorkspaceEdit(res);
  }

  async codeActions(file, line, col, endLine = line, endCol = col, { diagnostics = [], only = null } = {}) {
    if (!this._hasCap('codeActionProvider')) return [];
    const context = { diagnostics: diagnostics.map((d) => (d && d.raw ? d.raw : d)) };
    if (Array.isArray(only) && only.length) context.only = only;
    const res = await this._safeRequest('textDocument/codeAction', {
      textDocument: { uri: P.fileToUri(file) },
      range: { start: P.posToLsp(line, col), end: P.posToLsp(endLine, endCol) },
      context,
    }, []);
    if (!Array.isArray(res)) return [];
    return res.map((a) => ({
      title: String(a.title || ''),
      kind: String(a.kind || ''),
      isPreferred: !!a.isPreferred,
      edit: a.edit ? P.normalizeWorkspaceEdit(a.edit) : null,
      command: a.command || null,
      raw: a,
    }));
  }

  async resolveCodeAction(rawAction) {
    const a = await this._safeRequest('codeAction/resolve', rawAction, null);
    if (!a || typeof a !== 'object') return null;
    return {
      title: String(a.title || ''),
      kind: String(a.kind || ''),
      isPreferred: !!a.isPreferred,
      edit: a.edit ? P.normalizeWorkspaceEdit(a.edit) : null,
      command: a.command || null,
      raw: a,
    };
  }

  async executeCommand(command, args = []) {
    const edits = [];
    const prev = this._captureApplyEdit;
    this._captureApplyEdit = (edit) => edits.push(edit);
    try {
      const result = await this._safeRequest('workspace/executeCommand', {
        command: String(command),
        arguments: Array.isArray(args) ? args : [],
      }, null);
      return { result, edits };
    } finally {
      this._captureApplyEdit = prev;
    }
  }

  async callHierarchyPrepare(file, line, col) {
    if (!this._hasCap('callHierarchyProvider')) return [];
    const res = await this._safeRequest('textDocument/prepareCallHierarchy', {
      textDocument: { uri: P.fileToUri(file) },
      position: P.posToLsp(line, col),
    }, []);
    if (!Array.isArray(res)) return [];
    return res.map(P.normalizeCallHierarchyItem).filter(Boolean);
  }

  async callHierarchyIncoming(item) {
    if (!this._hasCap('callHierarchyProvider')) return [];
    const res = await this._safeRequest('callHierarchy/incomingCalls', { item }, []);
    if (!Array.isArray(res)) return [];
    return res.map((c) => ({
      from: P.normalizeCallHierarchyItem(c.from),
      fromRanges: Array.isArray(c.fromRanges) ? c.fromRanges.map(P.rangeFromLsp) : [],
    })).filter((c) => c.from);
  }

  async callHierarchyOutgoing(item) {
    if (!this._hasCap('callHierarchyProvider')) return [];
    const res = await this._safeRequest('callHierarchy/outgoingCalls', { item }, []);
    if (!Array.isArray(res)) return [];
    return res.map((c) => ({
      to: P.normalizeCallHierarchyItem(c.to),
      fromRanges: Array.isArray(c.fromRanges) ? c.fromRanges.map(P.rangeFromLsp) : [],
    })).filter((c) => c.to);
  }

  async workspaceSymbols(query) {
    if (!this._hasCap('workspaceSymbolProvider')) return [];
    const res = await this._safeRequest('workspace/symbol', { query: String(query || '') }, []);
    if (!Array.isArray(res)) return [];
    return res.map(P.normalizeSymbolItem);
  }

  async documentSymbols(file) {
    if (!this._hasCap('documentSymbolProvider')) return [];
    const res = await this._safeRequest('textDocument/documentSymbol', {
      textDocument: { uri: P.fileToUri(file) },
    }, []);
    if (!Array.isArray(res)) return [];
    const flat = [];
    const walk = (items, owner = '') => {
      for (const s of items) {
        if (!s) continue;
        if (s.location) {
          flat.push(P.normalizeSymbolItem(s));
        } else {
          const r = P.rangeFromLsp(s.selectionRange || s.range);
          flat.push({
            name: String(s.name || ''),
            kind: P.SYMBOL_KIND_MAP[s.kind] || '符號',
            owner,
            uri: P.fileToUri(file),
            file: path.resolve(file),
            ...r,
          });
          if (Array.isArray(s.children)) walk(s.children, String(s.name || ''));
        }
      }
    };
    walk(res);
    return flat;
  }

  /* ───────────── 生命週期 ───────────── */

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    const rpc = this.rpc;
    const proc = this.proc;
    this.versions.clear();
    if (rpc && !rpc.closed) {
      try {
        await rpc.request('shutdown', null, 4000);
        rpc.notify('exit', null);
      } catch { /* 改用結束程序 */ }
      rpc.dispose(new Error(`${this.spec.name} LSP 已停止`));
    }
    if (proc) {
      try { proc.kill('SIGTERM'); } catch { /* 已結束 */ }
      const exited = this._exited || Promise.resolve();
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* 已結束 */ }
      }, 2500);
      if (killTimer.unref) killTimer.unref();
      await exited;
      clearTimeout(killTimer);
    }
    this.proc = null;
    this.rpc = null;
    this._setStatus('stopped', `${this.spec.name} LSP 已停止`);
  }
}

module.exports = { GenericLspClient };
