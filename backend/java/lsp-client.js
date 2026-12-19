'use strict';
/**
 * Eclipse jdt.ls 用戶端與純轉換工具函式。
 * 故意設定 java.autobuild.enabled = false，避免 ECJ 寫入 target/classes 和 javacd 衝突。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { LspConnection } = require('./lsp-rpc');
const protocol = require('../lsp/protocol');
const {
  fileToUri,
  uriToFile,
  posToLsp,
  rangeFromLsp,
  normalizeLocations,
  normalizeHover,
  stripSnippet,
  normalizeCompletionItem,
  normalizeCompletions,
  normalizeWorkspaceEdit,
  applyTextEditsToString,
  normalizeSymbolItem,
  normalizeSignatureHelp,
  normalizeTextEdits,
  normalizeCallHierarchyItem,
  SYMBOL_KIND_MAP,
} = protocol;
const normalizeDiagnostics = (diags) => protocol.normalizeDiagnostics(diags, 'jdt.ls');

/**
 * 產生 jdt.ls 的 java.configuration.runtimes 設定。
 * Eclipse JDT 要求 Java 8 使用 "JavaSE-1.8"（不能寫 "JavaSE-8"）。
 */
function buildRuntimes(projectJdk, jdksList = []) {
  const runtimeName = (feature) => (feature === 8 ? 'JavaSE-1.8' : `JavaSE-${feature}`);
  const byName = new Map();
  const list = [];
  if (projectJdk && projectJdk.home && projectJdk.feature) {
    list.push({ jdk: projectJdk, isDefault: true });
  }
  for (const j of (Array.isArray(jdksList) ? jdksList : [])) {
    if (j && !j.missing && j.home && j.feature) list.push({ jdk: j, isDefault: false });
  }
  for (const { jdk, isDefault } of list) {
    const name = runtimeName(jdk.feature);
    if (byName.has(name)) {
      if (isDefault) byName.get(name).default = true;
      continue;
    }
    const entry = { name, path: jdk.home };
    if (isDefault) entry.default = true;
    byName.set(name, entry);
  }
  return [...byName.values()];
}

const DEFAULT_VM_ARGS = ['-Xmx1G'];

class JavaLspClient extends EventEmitter {
  constructor({
    root,
    dataDir,
    server,
    toolingJava,
    projectJdk = null,
    jdksList = [],
    vmArgs = DEFAULT_VM_ARGS,
    spawnFn = spawn,
  }) {
    super();
    this.root = path.resolve(root);
    this.rootUri = fileToUri(this.root);
    this.dataDir = dataDir;
    this.server = server;
    this.toolingJava = toolingJava;
    this.projectJdk = projectJdk;
    this.jdksList = jdksList;
    this.vmArgs = Array.isArray(vmArgs) && vmArgs.length ? vmArgs : DEFAULT_VM_ARGS;
    this.spawnFn = spawnFn;

    this.state = 'stopped'; // stopped | starting | importing | ready | error
    this.message = '';
    this.error = '';
    this.proc = null;
    this.rpc = null;
    this.versions = new Map(); // uri -> version
    this.openQueue = []; // 尚未 ready 前排隊的 didOpen
    this.workspaceDir = null;
    this.configDir = null;
    this.capabilities = null;
    this.stopping = false;
    this._readyResolve = null;
    this._exited = null;
  }

  _setStatus(state, message = '', error = '') {
    this.state = state;
    this.message = message;
    this.error = error;
    this.emit('status', { root: this.root, state, message, error });
  }

  javaSettings() {
    return {
      autobuild: { enabled: false }, // 關閉 ECJ 自動建置，避免和 javacd 搶寫 target/classes
      maxConcurrentBuilds: 1,
      import: {
        maven: { enabled: true },
        gradle: { enabled: true },
        exclusions: ['**/node_modules/**', '**/.metadata/**', '**/archetype-resources/**', '**/META-INF/maven/**'],
      },
      configuration: {
        updateBuildConfiguration: 'automatic',
        runtimes: buildRuntimes(this.projectJdk, this.jdksList),
      },
      server: { launchMode: 'Standard' },
      completion: { overwrite: false, guessMethodArguments: false },
      signatureHelp: { enabled: true, description: { enabled: true } },
    };
  }

  _prepareDirs() {
    const hash = crypto.createHash('sha1').update(this.root).digest('hex').slice(0, 16);
    const cfgHash = crypto.createHash('sha1').update(this.server.launcher).digest('hex').slice(0, 12);
    const base = path.join(this.dataDir, 'jdtls');
    this.workspaceDir = path.join(base, 'workspaces', hash);
    this.configDir = path.join(base, 'config', cfgHash);
    fs.mkdirSync(this.workspaceDir, { recursive: true });
    // 複製唯讀的 config_* 目錄，避免 VS Code / Homebrew 安裝資料夾無法寫入 OSGi 快取
    if (this.server.configDir && fs.existsSync(this.server.configDir) && !fs.existsSync(path.join(this.configDir, 'config.ini'))) {
      fs.mkdirSync(path.dirname(this.configDir), { recursive: true });
      fs.cpSync(this.server.configDir, this.configDir, { recursive: true });
    } else {
      fs.mkdirSync(this.configDir, { recursive: true });
    }
  }

  _buildArgs() {
    const args = [...this.vmArgs];
    if (this.toolingJava && this.toolingJava.feature >= 24) {
      args.push('-Djdk.xml.maxGeneralEntitySizeLimit=0', '-Djdk.xml.totalEntitySizeLimit=0');
    }
    args.push(
      '--add-modules=ALL-SYSTEM',
      '--add-opens', 'java.base/java.util=ALL-UNNAMED',
      '--add-opens', 'java.base/java.lang=ALL-UNNAMED',
      '--add-opens', 'java.base/sun.nio.fs=ALL-UNNAMED',
      '-Declipse.application=org.eclipse.jdt.ls.core.id1',
      '-Dosgi.bundles.defaultStartLevel=4',
      '-Declipse.product=org.eclipse.jdt.ls.core.product',
      '-DDetectVMInstallationsJob.disabled=true',
      '-jar', this.server.launcher,
      '-configuration', this.configDir,
      '-data', this.workspaceDir,
    );
    return args;
  }

  async start({ openDocs = [] } = {}) {
    if (this.state === 'starting' || this.state === 'importing' || this.state === 'ready') return this;
    this.stopping = false;
    this._setStatus('starting', '正在啟動 Java LSP（jdt.ls）…');
    this._prepareDirs();
    const args = this._buildArgs();
    let proc;
    try {
      proc = this.spawnFn(this.toolingJava.java, args, {
        cwd: this.root,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, syntaxserver: 'false' },
      });
    } catch (err) {
      this._setStatus('error', '啟動 jdt.ls 失敗', err.message);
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
      if (!this.stopping) this._setStatus('error', 'Java LSP 程序發生錯誤', err.message);
    });
    proc.on('exit', (code) => {
      if (this.rpc) this.rpc.dispose(new Error(`jdt.ls 已結束（代碼 ${code}）`));
      this.proc = null;
      if (!this.stopping && this.state !== 'error') {
        const msg = stderrBuf.trim().split('\n').pop() || `代碼 ${code}`;
        this._setStatus('error', 'Java LSP 已意外結束', msg);
      }
      if (this._readyResolve) { this._readyResolve(false); this._readyResolve = null; }
    });

    const rpc = new LspConnection(proc.stdout, proc.stdin);
    this.rpc = rpc;
    rpc.on('error', () => { /* 由 exit 處理 */ });
    rpc.onRequest('workspace/configuration', (params) => (
      (params && Array.isArray(params.items) ? params.items : []).map((it) => (it && it.section === 'java' ? this.javaSettings() : null))
    ));
    rpc.onRequest('client/registerCapability', () => null);
    rpc.onRequest('client/unregisterCapability', () => null);
    rpc.onRequest('window/workDoneProgress/create', () => null);
    rpc.onRequest('workspace/applyEdit', (params) => {
      const edit = params && params.edit ? normalizeWorkspaceEdit(params.edit) : { files: [], renames: [] };
      if (typeof this._captureApplyEdit === 'function') {
        this._captureApplyEdit(edit);
      } else {
        this.emit('applyEdit', { root: this.root, label: String((params && params.label) || ''), edit });
      }
      return { applied: true };
    });
    rpc.on('notification', (method, params) => this._onNotification(method, params));

    const triggerFiles = openDocs.map((d) => fileToUri(d.file));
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
        initializationOptions: {
          workspaceFolders: [this.rootUri],
          settings: { java: this.javaSettings() },
          extendedClientCapabilities: {
            progressReportProvider: true,
            classFileContentsSupport: true,
            shouldLanguageServerExitOnShutdown: true,
            resolveAdditionalTextEditsSupport: true,
          },
          triggerFiles,
        },
      }, 60000);
      this.capabilities = initResult && initResult.capabilities ? initResult.capabilities : {};
      rpc.notify('initialized', {});
      rpc.notify('workspace/didChangeConfiguration', { settings: { java: this.javaSettings() } });
      if (this.state !== 'ready' && this.state !== 'error') {
        this._setStatus('importing', '正在匯入 Java 專案…');
      }

      for (const doc of openDocs) this.didOpen(doc.file, doc.text);
      for (const doc of this.openQueue.splice(0)) this.didOpen(doc.file, doc.text);
    } catch (err) {
      this._setStatus('error', 'Java LSP 初始化失敗', err.message);
      await this.stop();
      throw err;
    }
    return this;
  }

  _onNotification(method, params) {
    if (method === 'language/status' && params) {
      const { type, message } = params;
      if (type === 'ServiceReady') {
        this._setStatus('ready', 'Java LSP 就緒');
        if (this._readyResolve) { this._readyResolve(true); this._readyResolve = null; }
      } else if (type === 'Error') {
        this._setStatus('error', 'Java LSP 錯誤', String(message || ''));
      } else if (type === 'Starting' || type === 'ProjectStatus' || type === 'Message') {
        if (this.state !== 'ready') this._setStatus('importing', String(message || '正在匯入 Java 專案…'));
      }
      return;
    }
    if (method === '$/progress' && params && params.value) {
      const v = params.value;
      if (this.state !== 'ready' && (v.title || v.message)) {
        this._setStatus('importing', [v.title, v.message].filter(Boolean).join('：'));
      }
      return;
    }
    if (method === 'textDocument/publishDiagnostics' && params && params.uri) {
      const file = uriToFile(params.uri);
      this.emit('diagnostics', {
        root: this.root,
        uri: params.uri,
        file,
        diagnostics: normalizeDiagnostics(params.diagnostics),
      });
    }
  }

  waitReady(timeoutMs = 120000) {
    if (this.state === 'ready') return Promise.resolve(true);
    if (this.state === 'error' || this.state === 'stopped') return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this._readyResolve === onDone) this._readyResolve = null;
        resolve(false);
      }, timeoutMs);
      if (timer.unref) timer.unref();
      const onDone = (ok) => { clearTimeout(timer); resolve(ok); };
      this._readyResolve = onDone;
    });
  }

  /* ───────────── 文件同步 ───────────── */

  didOpen(file, text) {
    if (!this.rpc || this.rpc.closed) {
      if (this.state === 'starting') this.openQueue.push({ file, text });
      return;
    }
    const uri = fileToUri(file);
    if (this.versions.has(uri)) {
      this.didChange(file, text);
      return;
    }
    this.versions.set(uri, 1);
    this.rpc.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'java', version: 1, text: String(text || '') },
    });
  }

  didChange(file, text) {
    if (!this.rpc || this.rpc.closed) return;
    const uri = fileToUri(file);
    const next = (this.versions.get(uri) || 0) + 1;
    if (!this.versions.has(uri)) {
      this.didOpen(file, text);
      return;
    }
    this.versions.set(uri, next);
    this.rpc.notify('textDocument/didChange', {
      textDocument: { uri, version: next },
      contentChanges: [{ text: String(text || '') }],
    });
  }

  didSave(file, text) {
    if (!this.rpc || this.rpc.closed) return;
    const uri = fileToUri(file);
    this.rpc.notify('textDocument/didSave', {
      textDocument: { uri },
      ...(text !== undefined ? { text: String(text) } : {}),
    });
    this.didChangeWatchedFiles([{ uri, type: 2 }]);
  }

  didClose(file) {
    if (!this.rpc || this.rpc.closed) return;
    const uri = fileToUri(file);
    if (!this.versions.has(uri)) return;
    this.versions.delete(uri);
    this.rpc.notify('textDocument/didClose', { textDocument: { uri } });
  }

  didChangeWatchedFiles(changes) {
    if (!this.rpc || this.rpc.closed || !Array.isArray(changes) || !changes.length) return;
    this.rpc.notify('workspace/didChangeWatchedFiles', {
      changes: changes.map((c) => ({ uri: c.uri || fileToUri(c.file), type: c.type || 2 })),
    });
  }

  /* ───────────── 語言功能請求 ───────────── */

  async definition(file, line, col) {
    const res = await this.rpc.request('textDocument/definition', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
    });
    return normalizeLocations(res);
  }

  async implementation(file, line, col) {
    const res = await this.rpc.request('textDocument/implementation', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
    });
    return normalizeLocations(res);
  }

  async typeDefinition(file, line, col) {
    const res = await this.rpc.request('textDocument/typeDefinition', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
    });
    return normalizeLocations(res);
  }

  async signatureHelp(file, line, col, triggerCharacter = '') {
    const res = await this.rpc.request('textDocument/signatureHelp', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
      context: triggerCharacter
        ? { triggerKind: 2, triggerCharacter, isRetrigger: false }
        : { triggerKind: 1, isRetrigger: false },
    });
    return normalizeSignatureHelp(res);
  }

  async formatting(file, { tabSize = 4, insertSpaces = true } = {}) {
    const res = await this.rpc.request('textDocument/formatting', {
      textDocument: { uri: fileToUri(file) },
      options: { tabSize: Number(tabSize) || 4, insertSpaces: !!insertSpaces },
    });
    return normalizeTextEdits(res);
  }

  async rangeFormatting(file, line, col, endLine, endCol, { tabSize = 4, insertSpaces = true } = {}) {
    const res = await this.rpc.request('textDocument/rangeFormatting', {
      textDocument: { uri: fileToUri(file) },
      range: { start: posToLsp(line, col), end: posToLsp(endLine, endCol) },
      options: { tabSize: Number(tabSize) || 4, insertSpaces: !!insertSpaces },
    });
    return normalizeTextEdits(res);
  }

  async classFileContents(uri) {
    const text = await this.rpc.request('java/classFileContents', { uri });
    return typeof text === 'string' ? text : '';
  }

  async references(file, line, col, { includeDeclaration = false } = {}) {
    const res = await this.rpc.request('textDocument/references', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
      context: { includeDeclaration: !!includeDeclaration },
    });
    return normalizeLocations(res);
  }

  async hover(file, line, col) {
    const res = await this.rpc.request('textDocument/hover', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
    });
    return normalizeHover(res);
  }

  async completion(file, line, col, triggerCharacter = '') {
    const params = {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
      context: triggerCharacter
        ? { triggerKind: 2, triggerCharacter }
        : { triggerKind: 1 },
    };
    const res = await this.rpc.request('textDocument/completion', params);
    return normalizeCompletions(res);
  }

  async resolveCompletion(rawItem) {
    const res = await this.rpc.request('completionItem/resolve', rawItem);
    return normalizeCompletionItem(res || rawItem);
  }

  async prepareRename(file, line, col) {
    const res = await this.rpc.request('textDocument/prepareRename', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
    });
    if (!res) return null;
    if (res.range) return { ...rangeFromLsp(res.range), placeholder: String(res.placeholder || '') };
    if (res.start && res.end) return { ...rangeFromLsp(res), placeholder: '' };
    return null;
  }

  async rename(file, line, col, newName) {
    const res = await this.rpc.request('textDocument/rename', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
      newName: String(newName),
    });
    return normalizeWorkspaceEdit(res);
  }

  async codeActions(file, line, col, endLine = line, endCol = col, { diagnostics = [], only = null } = {}) {
    const context = { diagnostics: diagnostics.map((d) => (d && d.raw ? d.raw : d)) };
    if (Array.isArray(only) && only.length) context.only = only;
    const res = await this.rpc.request('textDocument/codeAction', {
      textDocument: { uri: fileToUri(file) },
      range: { start: posToLsp(line, col), end: posToLsp(endLine, endCol) },
      context,
    });
    if (!Array.isArray(res)) return [];
    return res.map((a) => ({
      title: String(a.title || ''),
      kind: String(a.kind || ''),
      isPreferred: !!a.isPreferred,
      edit: a.edit ? normalizeWorkspaceEdit(a.edit) : null,
      command: a.command || null,
      raw: a,
    }));
  }

  async resolveCodeAction(rawAction) {
    const a = await this.rpc.request('codeAction/resolve', rawAction);
    if (!a || typeof a !== 'object') return null;
    return {
      title: String(a.title || ''),
      kind: String(a.kind || ''),
      isPreferred: !!a.isPreferred,
      edit: a.edit ? normalizeWorkspaceEdit(a.edit) : null,
      command: a.command || null,
      raw: a,
    };
  }

  async executeCommand(command, args = []) {
    const edits = [];
    const prev = this._captureApplyEdit;
    this._captureApplyEdit = (edit) => edits.push(edit);
    try {
      const result = await this.rpc.request('workspace/executeCommand', {
        command: String(command),
        arguments: Array.isArray(args) ? args : [],
      });
      return { result, edits };
    } finally {
      this._captureApplyEdit = prev;
    }
  }

  async organizeImports(file) {
    return this.codeActions(file, 1, 1, 1, 1, { only: ['source.organizeImports'] });
  }

  async callHierarchyPrepare(file, line, col) {
    const res = await this.rpc.request('textDocument/prepareCallHierarchy', {
      textDocument: { uri: fileToUri(file) },
      position: posToLsp(line, col),
    });
    if (!Array.isArray(res)) return [];
    return res.map(normalizeCallHierarchyItem).filter(Boolean);
  }

  async callHierarchyIncoming(item) {
    const res = await this.rpc.request('callHierarchy/incomingCalls', { item });
    if (!Array.isArray(res)) return [];
    return res.map((c) => ({
      from: normalizeCallHierarchyItem(c.from),
      fromRanges: Array.isArray(c.fromRanges) ? c.fromRanges.map(rangeFromLsp) : [],
    })).filter((c) => c.from);
  }

  async callHierarchyOutgoing(item) {
    const res = await this.rpc.request('callHierarchy/outgoingCalls', { item });
    if (!Array.isArray(res)) return [];
    return res.map((c) => ({
      to: normalizeCallHierarchyItem(c.to),
      fromRanges: Array.isArray(c.fromRanges) ? c.fromRanges.map(rangeFromLsp) : [],
    })).filter((c) => c.to);
  }

  async workspaceSymbols(query) {
    const res = await this.rpc.request('workspace/symbol', { query: String(query || '') });
    if (!Array.isArray(res)) return [];
    return res.map(normalizeSymbolItem);
  }

  async documentSymbols(file) {
    const res = await this.rpc.request('textDocument/documentSymbol', {
      textDocument: { uri: fileToUri(file) },
    });
    if (!Array.isArray(res)) return [];
    const flat = [];
    const walk = (items, owner = '') => {
      for (const s of items) {
        if (!s) continue;
        if (s.location) {
          flat.push(normalizeSymbolItem(s));
        } else {
          const r = rangeFromLsp(s.selectionRange || s.range);
          flat.push({
            name: String(s.name || ''),
            kind: SYMBOL_KIND_MAP[s.kind] || '符號',
            owner,
            uri: fileToUri(file),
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
        await rpc.request('shutdown', null, 5000);
        rpc.notify('exit', null);
      } catch { /* 改用結束程序 */ }
      rpc.dispose(new Error('Java LSP 已停止'));
    }
    if (proc) {
      try { proc.kill('SIGTERM'); } catch { /* 已結束 */ }
      const exited = this._exited || Promise.resolve();
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* 已結束 */ }
      }, 3000);
      if (killTimer.unref) killTimer.unref();
      await exited;
      clearTimeout(killTimer);
    }
    this.proc = null;
    this.rpc = null;
    this._setStatus('stopped', 'Java LSP 已停止');
  }

  async cleanWorkspace() {
    await this.stop();
    if (this.workspaceDir && fs.existsSync(this.workspaceDir)) {
      fs.rmSync(this.workspaceDir, { recursive: true, force: true });
    }
  }
}

module.exports = {
  JavaLspClient,
  fileToUri,
  uriToFile,
  posToLsp,
  rangeFromLsp,
  normalizeLocations,
  normalizeHover,
  normalizeSignatureHelp,
  stripSnippet,
  normalizeCompletions,
  normalizeDiagnostics,
  normalizeWorkspaceEdit,
  applyTextEditsToString,
  buildRuntimes,
};
