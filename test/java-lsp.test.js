'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { PassThrough } = require('stream');

const { LspConnection } = require('../backend/java/lsp-rpc');
const lspInstall = require('../backend/java/lsp-install');
const lspClient = require('../backend/java/lsp-client');
const { JavaLspManager } = require('../backend/java/lsp-manager');
const edits = require('../backend/edits');

const frame = (obj) => {
  const json = JSON.stringify(obj);
  return Buffer.from(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`, 'utf8');
};

function makeTmp(prefix = 'lsp-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeServerLayout(base, { vscode = false, version = '1.50.0' } = {}) {
  const cfgName = lspInstall.platformConfigNames()[0];
  if (vscode) {
    const extDir = path.join(base, `redhat.java-${version}`);
    fs.mkdirSync(path.join(extDir, 'server', 'plugins'), { recursive: true });
    fs.mkdirSync(path.join(extDir, 'server', cfgName), { recursive: true });
    fs.mkdirSync(path.join(extDir, 'jre', '21.0.5', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'server', 'plugins', 'org.eclipse.equinox.launcher_1.6.900.jar'), '');
    fs.writeFileSync(path.join(extDir, 'server', 'plugins', `org.eclipse.jdt.ls.core_${version}.jar`), '');
    fs.writeFileSync(path.join(extDir, 'server', cfgName, 'config.ini'), 'osgi.bundles=');
    fs.writeFileSync(path.join(extDir, 'package.json'), JSON.stringify({ version }));
    fs.writeFileSync(path.join(extDir, 'jre', '21.0.5', 'bin', process.platform === 'win32' ? 'java.exe' : 'java'), '');
    fs.writeFileSync(path.join(extDir, 'jre', '21.0.5', 'release'), 'JAVA_VERSION="21.0.5"\nIMPLEMENTOR="Eclipse Adoptium"\n');
    return extDir;
  }
  fs.mkdirSync(path.join(base, 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(base, cfgName), { recursive: true });
  fs.writeFileSync(path.join(base, 'plugins', 'org.eclipse.equinox.launcher_1.6.900.jar'), '');
  fs.writeFileSync(path.join(base, 'plugins', `org.eclipse.jdt.ls.core_${version}.jar`), '');
  fs.writeFileSync(path.join(base, cfgName, 'config.ini'), 'osgi.bundles=');
  return base;
}

/* ───────────── LspConnection ───────────── */

test('LspConnection：支援多位元組 UTF-8 分框、分段接收、雙向請求與通知', async () => {
  const s2c = new PassThrough();
  const c2s = new PassThrough();
  const client = new LspConnection(s2c, c2s);
  const server = new LspConnection(c2s, s2c);

  const notes = [];
  client.on('notification', (m, p) => notes.push([m, p]));
  client.onRequest('workspace/configuration', (params) => params.items.map((x) => ({ section: x.section, ok: true })));

  server.onRequest('echo', (p) => ({ msg: p.msg, reply: '回應中文' }));

  const reqPromise = client.request('echo', { msg: '你好世界 🚀' });
  const srvReqPromise = server.request('workspace/configuration', { items: [{ section: 'java' }] });

  // 手動寫入逐位元組切片的中文通知
  const rawNote = frame({ jsonrpc: '2.0', method: 'language/status', params: { type: 'Message', message: '正在載入中文專案…' } });
  s2c.write(rawNote.subarray(0, 7));
  s2c.write(rawNote.subarray(7, 25));
  s2c.write(rawNote.subarray(25));

  const [res, srvRes] = await Promise.all([reqPromise, srvReqPromise]);
  assert.deepEqual(res, { msg: '你好世界 🚀', reply: '回應中文' });
  assert.deepEqual(srvRes, [{ section: 'java', ok: true }]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0][1].message, '正在載入中文專案…');

  client.dispose();
  server.dispose();
});

test('LspConnection：逾時與 dispose 會拒絕 pending 請求', async () => {
  const r = new PassThrough();
  const w = new PassThrough();
  const conn = new LspConnection(r, w);

  await assert.rejects(() => conn.request('never', {}, 30), /逾時/);

  const p = conn.request('pending', {}, 5000);
  conn.dispose(new Error('手動關閉'));
  await assert.rejects(() => p, /手動關閉/);
});

/* ───────────── lsp-install ───────────── */

test('lsp-install：偵測標準 jdt.ls、VS Code redhat.java-* 與優先順序', async () => {
  const tmp = makeTmp();
  try {
    const extRoot = path.join(tmp, 'vscode-ext');
    const customDir = makeFakeServerLayout(path.join(tmp, 'custom'), { version: '1.99.0' });
    const managedDir = makeFakeServerLayout(path.join(tmp, 'data', 'jdtls', 'current'), { version: '1.45.0' });
    const vscodeExt = makeFakeServerLayout(extRoot, { vscode: true, version: '1.59.0' });

    const infoVscode = lspInstall.inspectServerDir(vscodeExt, 'vscode');
    assert.ok(infoVscode);
    assert.equal(infoVscode.version, '1.59.0');
    assert.ok(infoVscode.bundledJre);

    const infoJar = lspInstall.inspectServerDir(infoVscode.launcher, 'setting');
    assert.ok(infoJar);
    assert.equal(infoJar.launcher, infoVscode.launcher);

    // 優先順序：custom > managed > vscode > system
    assert.equal(lspInstall.findServer({ customPath: customDir, dataDir: path.join(tmp, 'data'), extDirs: [extRoot], systemDirs: [] }).version, '1.99.0');
    assert.equal(lspInstall.findServer({ dataDir: path.join(tmp, 'data'), extDirs: [extRoot], systemDirs: [] }).version, '1.45.0');
    assert.equal(lspInstall.findServer({ dataDir: path.join(tmp, 'empty-data'), extDirs: [extRoot], systemDirs: [] }).version, '1.59.0');
    assert.equal(managedDir.endsWith('current'), true);

    // findToolingJava：偏好 Java 21+ 且偏好 HotSpot
    const j21Hotspot = await lspInstall.findToolingJava({
      jdksList: [
        { home: '/jdk17', version: '17.0.10', feature: 17, openj9: false, javac: true },
        { home: '/semeru21', version: '21.0.6', feature: 21, openj9: true, javac: true },
        { home: '/temurin21', version: '21.0.5', feature: 21, openj9: false, javac: true },
      ],
    });
    assert.equal(j21Hotspot.home, '/temurin21');
    assert.equal(j21Hotspot.source, 'jdk');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lsp-install：downloadJdtls 可從本機 HTTP 下載並解壓縮驗證', async () => {
  const tmp = makeTmp();
  const fixture = makeFakeServerLayout(path.join(tmp, 'fixture'), { version: '1.60.0' });
  const archive = path.join(tmp, 'jdtls.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', fixture, '.']);
  const data = fs.readFileSync(archive);

  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/jdtls.tar.gz' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': data.length });
    res.end(data);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const phases = [];
  try {
    const installed = await lspInstall.downloadJdtls({
      dataDir: path.join(tmp, 'app-data'),
      url: `http://127.0.0.1:${port}/redirect`,
      onProgress: (p) => phases.push(p.phase),
    });
    assert.equal(installed.source, 'managed');
    assert.equal(installed.version, '1.60.0');
    assert.ok(phases.includes('downloading'));
    assert.ok(phases.includes('extracting'));
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────── lsp-client 純工具函式 ───────────── */

test('lsp-client：純轉換函式（location、hover、snippet、diagnostics、edit、runtimes）', () => {
  const locs = lspClient.normalizeLocations([
    { targetUri: 'jdt://contents/java.base/java.lang/String.class', targetSelectionRange: { start: { line: 9, character: 13 }, end: { line: 9, character: 19 } } },
  ]);
  assert.equal(locs.length, 1);
  assert.equal(locs[0].file, null);
  assert.equal(locs[0].line, 10);
  assert.equal(locs[0].col, 14);

  const hv = lspClient.normalizeHover({ contents: [{ language: 'java', value: 'String getName()' }, '取得名稱'] });
  assert.ok(hv.markdown);
  assert.match(hv.text, /getName/);
  assert.match(hv.text, /取得名稱/);

  assert.deepEqual(lspClient.stripSnippet('foo(${1:bar}, ${2|a,b|})$0'), { text: 'foo(bar, a)', cursorOffset: 11 });
  assert.deepEqual(lspClient.stripSnippet('new ArrayList<>($0)'), { text: 'new ArrayList<>()', cursorOffset: 16 });
  assert.deepEqual(lspClient.stripSnippet('\\$100'), { text: '$100', cursorOffset: 4 });

  const comps = lspClient.normalizeCompletions({
    isIncomplete: true,
    items: [
      { label: 'zeta', sortText: 'b', kind: 2 },
      { label: 'alpha', sortText: 'a', kind: 2, insertTextFormat: 2, insertText: 'alpha($0)' },
    ],
  });
  assert.equal(comps.isIncomplete, true);
  assert.equal(comps.items[0].label, 'alpha');
  assert.equal(comps.items[0].insertText, 'alpha()');
  assert.equal(comps.items[0].cursorOffset, 6);

  const diags = lspClient.normalizeDiagnostics([{ range: { start: { line: 0, character: 2 }, end: { line: 0, character: 5 } }, severity: 1, message: '找不到符號' }]);
  assert.equal(diags[0].severity, 'error');
  assert.equal(diags[0].line, 1);
  assert.equal(diags[0].col, 3);

  const updated = lspClient.applyTextEditsToString('line1\r\nfoo bar\r\nline3\r\n', [
    { line: 2, col: 1, endLine: 2, endCol: 4, newText: 'baz' },
    { line: 2, col: 5, endLine: 2, endCol: 8, newText: 'qux' },
  ]);
  assert.equal(updated, 'line1\r\nbaz qux\r\nline3\r\n');

  const runtimes = lspClient.buildRuntimes(
    { home: '/jdk8', feature: 8 },
    [{ home: '/jdk21', feature: 21 }, { home: '/jdk8-other', feature: 8 }],
  );
  assert.deepEqual(runtimes, [
    { name: 'JavaSE-1.8', path: '/jdk8', default: true },
    { name: 'JavaSE-21', path: '/jdk21' },
  ]);

  assert.equal(lspClient.normalizeSignatureHelp(null), null);
  const sig = lspClient.normalizeSignatureHelp({
    activeSignature: 0,
    activeParameter: 1,
    signatures: [{
      label: 'greet(String name, int times)',
      documentation: { kind: 'markdown', value: '打招呼' },
      parameters: [
        { label: 'String name', documentation: '名稱' },
        { label: [19, 28], documentation: '次數' },
      ],
    }],
  });
  assert.equal(sig.activeParameter, 1);
  assert.equal(sig.signatures[0].documentation, '打招呼');
  assert.deepEqual(sig.signatures[0].parameters[1].label, [19, 28]);
});

/* ───────────── 整合測試（Mock stdio LSP 伺服器） ───────────── */

test('JavaLspManager：完整生命週期、診斷、定義/jdt://、參考、Hover、補完、重構與復原', async () => {
  edits._reset();
  const tmp = makeTmp();
  const projectRoot = path.join(tmp, 'proj');
  const dataDir = path.join(tmp, 'data');
  const srvDir = makeFakeServerLayout(path.join(tmp, 'jdtls'), { version: '1.50.0' });
  fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true });

  const fileA = path.join(projectRoot, 'src', 'App.java');
  const fileB = path.join(projectRoot, 'src', 'Helper.java');
  fs.writeFileSync(fileA, 'class App {\n  void run() { Helper.greet(); }\n}\n');
  fs.writeFileSync(fileB, 'class Helper {\n  static void greet() {}\n}\n');

  const mockScript = path.join(tmp, 'mock-lsp.js');
  fs.writeFileSync(mockScript, `'use strict';
const { pathToFileURL } = require('url');
let buf = Buffer.alloc(0);
const send = (obj) => {
  const s = JSON.stringify(obj);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(s, 'utf8') + '\\r\\n\\r\\n' + s);
};
let helperUri = '';
let appUri = '';
let gotAutobuild = null;
process.stdin.on('data', (d) => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const h = buf.indexOf('\\r\\n\\r\\n');
    if (h < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, h).toString('ascii'));
    const len = m ? Number(m[1]) : 0;
    if (buf.length < h + 4 + len) return;
    const msg = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString('utf8'));
    buf = buf.subarray(h + 4 + len);
    if (msg.method === 'initialize') {
      gotAutobuild = msg.params.initializationOptions.settings.java.autobuild.enabled;
      const root = msg.params.rootPath;
      appUri = pathToFileURL(root + '/src/App.java').href;
      helperUri = pathToFileURL(root + '/src/Helper.java').href;
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { definitionProvider: true } } });
      send({ jsonrpc: '2.0', method: 'language/status', params: { type: 'ServiceReady', message: 'Ready' } });
    } else if (msg.method === 'textDocument/didOpen') {
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: msg.params.textDocument.uri, diagnostics: [{ range: { start: { line: 1, character: 2 }, end: { line: 1, character: 6 } }, severity: 2, message: '測試警告' }] },
      });
    } else if (msg.method === 'textDocument/definition') {
      const col = msg.params.position.character;
      if (col === 25) {
        send({ jsonrpc: '2.0', id: msg.id, result: { uri: 'jdt://contents/java.base/java.lang/String.class', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } } } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: { uri: helperUri, range: { start: { line: 1, character: 14 }, end: { line: 1, character: 19 } } } });
      }
    } else if (msg.method === 'java/classFileContents') {
      send({ jsonrpc: '2.0', id: msg.id, result: 'public final class String {}' });
    } else if (msg.method === 'textDocument/references') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: appUri, range: { start: { line: 1, character: 22 }, end: { line: 1, character: 27 } } }] });
    } else if (msg.method === 'textDocument/hover') {
      send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: 'void greet()' } } });
    } else if (msg.method === 'textDocument/completion') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ label: 'greet', kind: 2, insertTextFormat: 2, insertText: 'greet($0)' }] });
    } else if (msg.method === 'completionItem/resolve') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ...msg.params, detail: 'void Helper.greet()', additionalTextEdits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: 'import java.util.List;\\n' }] } });
    } else if (msg.method === 'textDocument/prepareRename') {
      send({ jsonrpc: '2.0', id: msg.id, result: { range: { start: { line: 1, character: 22 }, end: { line: 1, character: 27 } }, placeholder: 'greet' } });
    } else if (msg.method === 'textDocument/rename') {
      send({ jsonrpc: '2.0', id: msg.id, result: { changes: {
        [appUri]: [{ range: { start: { line: 1, character: 22 }, end: { line: 1, character: 27 } }, newText: msg.params.newName }],
        [helperUri]: [{ range: { start: { line: 1, character: 14 }, end: { line: 1, character: 19 } }, newText: msg.params.newName }],
      } } });
    } else if (msg.method === 'textDocument/codeAction') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ title: '整理 Import', kind: 'source.organizeImports', edit: { changes: {} } }] });
    } else if (msg.method === 'textDocument/prepareCallHierarchy') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'greet', kind: 6, uri: helperUri, detail: 'Helper', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 24 } }, selectionRange: { start: { line: 1, character: 14 }, end: { line: 1, character: 19 } } }] });
    } else if (msg.method === 'callHierarchy/incomingCalls') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ from: { name: 'run', kind: 6, uri: appUri, detail: 'App', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 30 } }, selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 10 } } }, fromRanges: [{ start: { line: 1, character: 22 }, end: { line: 1, character: 27 } }] }] });
    } else if (msg.method === 'callHierarchy/outgoingCalls') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ to: { name: 'greet', kind: 6, uri: helperUri, detail: 'Helper', range: { start: { line: 1, character: 2 }, end: { line: 1, character: 24 } }, selectionRange: { start: { line: 1, character: 14 }, end: { line: 1, character: 19 } } }, fromRanges: [{ start: { line: 1, character: 22 }, end: { line: 1, character: 27 } }] }] });
    } else if (msg.method === 'textDocument/implementation') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: helperUri, range: { start: { line: 1, character: 14 }, end: { line: 1, character: 19 } } }] });
    } else if (msg.method === 'textDocument/typeDefinition') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: helperUri, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 12 } } }] });
    } else if (msg.method === 'textDocument/signatureHelp') {
      send({ jsonrpc: '2.0', id: msg.id, result: { activeSignature: 0, activeParameter: 0, signatures: [{ label: 'greet()', parameters: [] }] } });
    } else if (msg.method === 'textDocument/formatting' || msg.method === 'textDocument/rangeFormatting') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: 'class' }] });
    } else if (msg.method === 'textDocument/documentSymbol') {
      send({ jsonrpc: '2.0', id: msg.id, result: [{ name: 'App', kind: 5, range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } }, selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, children: [{ name: 'run', kind: 6, range: { start: { line: 1, character: 2 }, end: { line: 1, character: 30 } }, selectionRange: { start: { line: 1, character: 7 }, end: { line: 1, character: 10 } } }] }] });
    } else if (msg.method === 'codeAction/resolve') {
      send({ jsonrpc: '2.0', id: msg.id, result: { ...msg.params, edit: { changes: { [appUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '// resolved\\n' }] } } } });
    } else if (msg.method === 'workspace/executeCommand') {
      const cmdId = msg.id;
      send({ jsonrpc: '2.0', id: 999, method: 'workspace/applyEdit', params: { label: 'cmdEdit', edit: { changes: { [appUri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: '// cmd\\n' }] } } } });
      setTimeout(() => send({ jsonrpc: '2.0', id: cmdId, result: { ok: true } }), 10);
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: { autobuild: gotAutobuild } });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`);

  const mgr = new JavaLspManager({
    dataDir,
    getSettings: () => ({ javaLspPath: srvDir, javaLspVmArgs: '-Xmx512m' }),
    resolveJdk: async () => ({ home: '/fake-jdk21', version: '21.0.5', feature: 21 }),
    listJdks: async () => [{ home: '/fake-jdk21', version: '21.0.5', feature: 21, openj9: false, javac: true }],
    edits,
    spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts),
  });

  const diagPromise = new Promise((resolve) => mgr.once('diagnostics', resolve));
  try {
    await mgr.start(projectRoot, { openDocs: [{ file: fileA, text: fs.readFileSync(fileA, 'utf8') }] });
    const client = mgr.clientOf(projectRoot);
    assert.equal(await client.waitReady(5000), true);
    assert.equal(client.javaSettings().autobuild.enabled, false);

    const diagEvent = await diagPromise;
    assert.equal(diagEvent.file, fileA);
    assert.equal(diagEvent.diagnostics[0].severity, 'warning');

    // file:// 與 jdt:// 定義
    const defFile = mgr.enrichLocations(projectRoot, await client.definition(fileA, 2, 23));
    assert.equal(defFile[0].file, fileB);
    assert.equal(defFile[0].rel, 'src/Helper.java');

    const defJdt = mgr.enrichLocations(projectRoot, await client.definition(fileA, 2, 26));
    assert.equal(defJdt[0].virtual, true);
    assert.equal(await client.classFileContents(defJdt[0].uri), 'public final class String {}');

    // references, hover, completion + resolve
    const refs = mgr.enrichLocations(projectRoot, await client.references(fileB, 2, 15));
    assert.equal(refs.length, 1);
    assert.equal(refs[0].rel, 'src/App.java');

    const hv = await client.hover(fileA, 2, 23);
    assert.equal(hv.text, 'void greet()');

    const comp = await client.completion(fileA, 2, 23, '.');
    assert.equal(comp.items[0].label, 'greet');
    const resolved = await client.resolveCompletion(comp.items[0].raw);
    assert.equal(resolved.additionalTextEdits.length, 1);

    // prepareRename + rename（App.java 為開啟中分頁，Helper.java 寫回磁碟並可 undo）
    const prep = await client.prepareRename(fileA, 2, 23);
    assert.equal(prep.placeholder, 'greet');
    const wsEdit = await client.rename(fileA, 2, 23, 'hello');
    const applied = mgr.applyWorkspaceEdit(projectRoot, wsEdit, { label: '重命名', openFiles: [fileA] });
    assert.ok(applied.openEdits[fileA]);
    assert.deepEqual(applied.diskFiles, [fileB]);
    assert.ok(applied.undoId);
    assert.match(fs.readFileSync(fileB, 'utf8'), /void hello\(\)/);

    const undone = edits.undo(applied.undoId);
    assert.deepEqual(undone.restored, [fileB]);
    assert.match(fs.readFileSync(fileB, 'utf8'), /void greet\(\)/);

    // codeActions & callHierarchy
    const actions = await client.organizeImports(fileA);
    assert.equal(actions[0].title, '整理 Import');

    const chItems = await client.callHierarchyPrepare(fileB, 2, 15);
    assert.equal(chItems[0].name, 'greet');
    const incoming = await client.callHierarchyIncoming(chItems[0].raw);
    assert.equal(incoming[0].from.name, 'run');
    const outgoing = await client.callHierarchyOutgoing(incoming[0].from.raw);
    assert.equal(outgoing[0].to.name, 'greet');

    // implementation, typeDefinition, signatureHelp, formatting, documentSymbols, resolveCodeAction, executeCommand
    assert.equal((await client.implementation(fileA, 2, 23))[0].file, fileB);
    assert.equal((await client.typeDefinition(fileA, 2, 23))[0].file, fileB);
    assert.equal((await client.signatureHelp(fileA, 2, 29, '(')).signatures[0].label, 'greet()');
    assert.equal((await client.formatting(fileA)).length, 1);
    assert.equal((await client.rangeFormatting(fileA, 1, 1, 2, 1)).length, 1);
    const docSyms = await client.documentSymbols(fileA);
    assert.deepEqual(docSyms.map((s) => s.name), ['App', 'run']);
    const resolvedAct = await client.resolveCodeAction(actions[0].raw);
    assert.ok(resolvedAct.edit);
    const cmdRes = await client.executeCommand('java.edit.test', []);
    assert.deepEqual(cmdRes.result, { ok: true });
    assert.equal(cmdRes.edits.length, 1);
    assert.equal(cmdRes.edits[0].files[0].edits[0].newText, '// cmd\n');

    await mgr.stop(projectRoot);
    assert.equal(mgr.clientOf(projectRoot), null);
  } finally {
    await mgr.stopAll().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
