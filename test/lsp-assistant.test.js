'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');

const catalog = require('../backend/lsp/catalog');
const installer = require('../backend/lsp/installer');
const { LspManager } = require('../backend/lsp/manager');
const { GenericLspClient } = require('../backend/lsp/client');
const edits = require('../backend/edits');
const cache = require('../backend/cache');

function makeTmp(prefix = 'lsp-assist-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBin(dir, name, content = '#!/bin/sh\necho ok\n') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : name);
  fs.writeFileSync(file, content, 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  return file;
}

/* ───────────── catalog.js ───────────── */

test('catalog：單檔偵測支援副檔名、特殊檔名、shebang 與 C/C++ .h 內容判斷', () => {
  assert.equal(catalog.CATALOG.length, 12);

  const tsx = catalog.matchFile('/proj/src/App.tsx');
  assert.equal(tsx.primary, 'typescript');
  assert.equal(tsx.languageId, 'typescriptreact');

  const jsx = catalog.matchFile('/proj/src/App.jsx');
  assert.equal(jsx.primary, 'typescript');
  assert.equal(jsx.languageId, 'javascriptreact');

  const vue = catalog.matchFile('/proj/src/Hello.vue');
  assert.equal(vue.primary, 'vue');
  assert.equal(vue.languageId, 'vue');

  const scss = catalog.matchFile('/proj/src/main.scss');
  assert.equal(scss.primary, 'css');
  assert.equal(scss.languageId, 'scss');

  const tsconfig = catalog.matchFile('/proj/tsconfig.json');
  assert.equal(tsconfig.primary, 'json');
  assert.equal(tsconfig.languageId, 'jsonc');

  const pyShebang = catalog.matchFile('/proj/bin/tool', { text: '#!/usr/bin/env python3\nprint(1)\n' });
  assert.equal(pyShebang.primary, 'python');
  assert.equal(pyShebang.languageId, 'python');

  const bashShebang = catalog.matchFile('/proj/scripts/deploy', { text: '#!/bin/bash\necho hi\n' });
  assert.equal(bashShebang.primary, 'bash');
  assert.equal(bashShebang.languageId, 'shellscript');

  const nodeShebang = catalog.matchFile('/proj/bin/cli', { text: '#!/usr/bin/env node\nconsole.log(1)\n' });
  assert.equal(nodeShebang.primary, 'typescript');
  assert.equal(nodeShebang.languageId, 'javascript');

  const cHeader = catalog.matchFile('/proj/inc/foo.h', { text: '#pragma once\nint add(int a, int b);\n' });
  assert.equal(cHeader.primary, 'clangd');
  assert.equal(cHeader.languageId, 'c');

  const cppHeader = catalog.matchFile('/proj/inc/foo.h', { text: '#pragma once\nnamespace demo {\nclass Foo {};\n}\n' });
  assert.equal(cppHeader.primary, 'clangd');
  assert.equal(cppHeader.languageId, 'cpp');
  assert.match(cppHeader.reason, /C\+\+/);

  const cargo = catalog.matchFile('/proj/Cargo.toml');
  assert.equal(cargo.primary, 'rust');

  const goMod = catalog.matchFile('/proj/go.mod');
  assert.equal(goMod.primary, 'go');

  const pom = catalog.matchFile('/proj/pom.xml');
  assert.equal(pom.primary, 'java');

  const unknown = catalog.matchFile('/proj/README.txt');
  assert.equal(unknown.primary, null);
});

test('catalog：專案掃描結合特徵檔、package.json 相依、檔案統計與排除目錄', () => {
  const root = makeTmp('lsp-proj-');
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      dependencies: { vue: '^3.5.0' },
      devDependencies: { typescript: '^5.6.0' },
    }));
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(root, 'go.mod'), 'module example.com/app\n');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'App.vue'), '<template></template>');
    fs.writeFileSync(path.join(root, 'src', 'main.ts'), 'export const x = 1;');
    fs.writeFileSync(path.join(root, 'src', 'main.go'), 'package main');
    // 應被排除的資料夾
    fs.mkdirSync(path.join(root, 'node_modules', 'fake'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'fake', 'ignored.py'), 'x = 1');

    const res = catalog.detectProject(root);
    const ids = res.map((r) => r.id);
    assert.ok(ids.includes('vue'));
    assert.ok(ids.includes('typescript'));
    assert.ok(ids.includes('go'));
    assert.ok(ids.includes('json'));
    assert.ok(!ids.includes('python'), 'node_modules 裡的 .py 不應被偵測');

    const vueHit = res.find((r) => r.id === 'vue');
    assert.equal(vueHit.confidence, 'high');
    assert.equal(vueHit.primary, true);
    assert.match(vueHit.reason, /vue/);

    const jsonHit = res.find((r) => r.id === 'json');
    assert.equal(jsonHit.primary, false);
    // primary 語言一定排在 non-primary (json) 前面
    assert.ok(ids.indexOf('go') < ids.indexOf('json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('catalog：單一 Makefile 不誤推 C/C++，有 C/C++ 原始檔或 CMakeLists 才推薦', () => {
  const root = makeTmp('lsp-make-');
  try {
    fs.writeFileSync(path.join(root, 'Makefile'), 'all:\n\techo ok\n');
    assert.ok(!catalog.detectProject(root).some((r) => r.id === 'clangd'));
    fs.writeFileSync(path.join(root, 'main.c'), 'int main() { return 0; }\n');
    assert.ok(catalog.detectProject(root).some((r) => r.id === 'clangd'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ───────────── installer.js ───────────── */

test('installer：本機偵測優先順序 setting > managed > project > venv > system', () => {
  const tmp = makeTmp('lsp-det-');
  try {
    const dataDir = path.join(tmp, 'data');
    const projRoot = path.join(tmp, 'proj');
    const sysDir = path.join(tmp, 'sys');

    const sysBin = makeFakeBin(sysDir, 'pyright-langserver');
    const dSys = installer.detectServer('python', { dataDir, projectRoot: projRoot, systemBinDirs: [sysDir] });
    assert.equal(dSys.installed, true);
    assert.equal(dSys.source, 'system');
    assert.equal(dSys.command, sysBin);

    const venvSub = process.platform === 'win32' ? 'Scripts' : 'bin';
    const venvBin = makeFakeBin(path.join(projRoot, '.venv', venvSub), 'pyright-langserver');
    const dVenv = installer.detectServer('python', { dataDir, projectRoot: projRoot, systemBinDirs: [sysDir] });
    assert.equal(dVenv.source, 'venv');
    assert.equal(dVenv.command, venvBin);

    const projBin = makeFakeBin(path.join(projRoot, 'node_modules', '.bin'), 'pyright-langserver');
    const dProj = installer.detectServer('python', { dataDir, projectRoot: projRoot, systemBinDirs: [sysDir] });
    assert.equal(dProj.source, 'project');
    assert.equal(dProj.command, projBin);

    const mgBin = makeFakeBin(path.join(dataDir, 'lsp', 'python', 'node_modules', '.bin'), 'pyright-langserver');
    const dMg = installer.detectServer('python', { dataDir, projectRoot: projRoot, systemBinDirs: [sysDir] });
    assert.equal(dMg.source, 'managed');
    assert.equal(dMg.command, mgBin);

    const customBin = makeFakeBin(path.join(tmp, 'custom'), 'pyright-langserver');
    const dCustom = installer.detectServer('python', {
      dataDir,
      projectRoot: projRoot,
      customPaths: JSON.stringify({ python: customBin }),
      systemBinDirs: [sysDir],
    });
    assert.equal(dCustom.source, 'setting');
    assert.equal(dCustom.command, customBin);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('installer：mock npm / go / github-release(.gz) 隔離安裝與移除', async () => {
  const tmp = makeTmp('lsp-inst-');
  const dataDir = path.join(tmp, 'data');
  try {
    const fakeSpawn = (cmd, args, opts) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      setImmediate(() => {
        if (String(cmd).includes('npm')) {
          makeFakeBin(path.join(opts.cwd, 'node_modules', '.bin'), 'typescript-language-server');
          fs.mkdirSync(path.join(opts.cwd, 'node_modules', 'typescript-language-server'), { recursive: true });
          fs.writeFileSync(path.join(opts.cwd, 'node_modules', 'typescript-language-server', 'package.json'), JSON.stringify({ version: '4.3.3' }));
        } else if (String(cmd).includes('go')) {
          makeFakeBin(opts.env.GOBIN, 'gopls');
        }
        proc.emit('close', 0);
      });
      return proc;
    };

    const tsRes = await installer.installServer('typescript', { dataDir, spawnFn: fakeSpawn });
    assert.equal(tsRes.source, 'managed');
    assert.equal(tsRes.version, '4.3.3');
    assert.ok(fs.existsSync(tsRes.command));

    const goRes = await installer.installServer('go', { dataDir, spawnFn: fakeSpawn });
    assert.equal(goRes.source, 'managed');
    assert.ok(fs.existsSync(goRes.command));

    // GitHub Release .gz（rust-analyzer）
    const gzBytes = zlib.gzipSync(Buffer.from('#!/bin/sh\necho rust-analyzer\n'));
    const raAsset = installer.pickGithubAsset(catalog.CATALOG_BY_ID.rust, {
      assets: [
        { name: 'rust-analyzer-aarch64-apple-darwin.gz', browser_download_url: 'https://example.test/ra-arm64.gz' },
        { name: 'rust-analyzer-x86_64-apple-darwin.gz', browser_download_url: 'https://example.test/ra-x64.gz' },
        { name: 'rust-analyzer-aarch64-unknown-linux-gnu.gz', browser_download_url: 'https://example.test/ra-lin-arm64.gz' },
        { name: 'rust-analyzer-x86_64-unknown-linux-gnu.gz', browser_download_url: 'https://example.test/ra-lin-x64.gz' },
        { name: 'rust-analyzer-x86_64-pc-windows-msvc.zip', browser_download_url: 'https://example.test/ra-win.zip' },
        { name: 'rust-analyzer-aarch64-pc-windows-msvc.zip', browser_download_url: 'https://example.test/ra-win-arm64.zip' },
      ],
    });
    assert.ok(raAsset);

    const progress = [];
    const rsRes = await installer.installServer('rust', {
      dataDir,
      onProgress: (p) => progress.push(p.phase),
      fetchJsonFn: async () => ({ tag_name: '2026-12-15', assets: [raAsset] }),
      downloadFn: async (_url, dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, gzBytes);
      },
    });
    assert.equal(rsRes.source, 'managed');
    assert.equal(rsRes.version, '2026-12-15');
    assert.ok(fs.existsSync(rsRes.command));
    assert.ok(progress.includes('downloading') && progress.includes('extracting') && progress.includes('done'));

    const un = installer.uninstallServer('typescript', { dataDir });
    assert.equal(un.removed, true);
    assert.ok(!fs.existsSync(tsRes.command));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ───────────── client.js & manager.js (mock LSP 子程序) ───────────── */

function writeMockLspScript(dir) {
  const script = path.join(dir, 'mock-lsp.js');
  fs.writeFileSync(script, `'use strict';
const fs = require('fs');
let buf = Buffer.alloc(0);
const send = (obj) => {
  const json = JSON.stringify(obj);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json, 'utf8') + '\\r\\n\\r\\n' + json);
};
let lastOpen = null;
const handle = (msg) => {
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          definitionProvider: true,
          hoverProvider: true,
          completionProvider: { triggerCharacters: ['.'] },
          documentFormattingProvider: true,
          renameProvider: { prepareProvider: true },
        },
      },
    });
    return;
  }
  if (msg.method === 'textDocument/didOpen') {
    lastOpen = msg.params.textDocument;
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: lastOpen.uri,
        diagnostics: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          severity: 2,
          message: '測試警告：' + lastOpen.languageId,
        }],
      },
    });
    return;
  }
  if (msg.method === 'textDocument/definition') {
    send({ jsonrpc: '2.0', id: msg.id, result: { uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } } });
    return;
  }
  if (msg.method === 'textDocument/hover') {
    send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: '**lang**: ' + (lastOpen ? lastOpen.languageId : '') } } });
    return;
  }
  if (msg.method === 'textDocument/completion') {
    send({ jsonrpc: '2.0', id: msg.id, result: [{ label: 'hello', kind: 2, insertText: 'hello()' }] });
    return;
  }
  if (msg.method === 'textDocument/formatting') {
    send({ jsonrpc: '2.0', id: msg.id, result: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, newText: 'let' }] });
    return;
  }
  if (msg.method === 'textDocument/prepareRename') {
    send({ jsonrpc: '2.0', id: msg.id, result: { range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } }, placeholder: 'foo' } });
    return;
  }
  if (msg.method === 'textDocument/rename') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        changes: {
          [msg.params.textDocument.uri]: [{ range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } }, newText: msg.params.newName }],
        },
      },
    });
    return;
  }
  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') process.exit(0);
};
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, end).toString('ascii'));
    if (!m) { buf = buf.subarray(end + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < end + 4 + len) return;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString('utf8'));
    buf = buf.subarray(end + 4 + len);
    handle(msg);
  }
});
`);
  return script;
}

test('LspManager & GenericLspClient：完整多語言生命週期、未支援能力保護、Rename/Undo 與群組安裝去重', async () => {
  const tmp = makeTmp('lsp-mgr-');
  const dataDir = path.join(tmp, 'data');
  const projRoot = path.join(tmp, 'proj');
  fs.mkdirSync(projRoot, { recursive: true });
  const tsFile = path.join(projRoot, 'app.tsx');
  fs.writeFileSync(tsFile, 'var foo = 1;\n', 'utf8');
  const mockScript = writeMockLspScript(tmp);

  let installCalls = 0;
  const mgr = new LspManager({
    dataDir,
    getSettings: () => ({ lspAutoSuggest: true, lspAutoStart: true, lspPaths: JSON.stringify({ typescript: process.execPath }) }),
    edits,
    spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [mockScript], opts),
    installFn: async (id) => {
      installCalls++;
      await new Promise((r) => setTimeout(r, 30));
      return { id, source: 'managed' };
    },
  });

  try {
    // 測試 html / css / json 共用 vscode-langservers-extracted 群組去重
    await Promise.all([mgr.install('html'), mgr.install('css'), mgr.install('json')]);
    assert.equal(installCalls, 1, '共用 install.group 的安裝應去重為 1 次');

    const diagsPromise = new Promise((resolve) => mgr.once('diagnostics', resolve));
    const st = await mgr.start(projRoot, 'typescript', { openDocs: [{ file: tsFile, text: 'var foo = 1;\n' }] });
    assert.equal(st.state, 'ready');

    const diagEvt = await diagsPromise;
    assert.equal(diagEvt.serverId, 'typescript');
    assert.equal(diagEvt.diagnostics[0].message, '測試警告：typescriptreact');

    const client = mgr.requireReady(projRoot, 'typescript');
    const defs = await client.definition(tsFile, 1, 5);
    assert.equal(defs.length, 1);

    const hv = await client.hover(tsFile, 1, 5);
    assert.match(hv.text, /typescriptreact/);

    const comp = await client.completion(tsFile, 1, 5, '.');
    assert.equal(comp.items[0].label, 'hello');

    const fmt = await client.formatting(tsFile);
    assert.equal(fmt[0].newText, 'let');

    // 未宣告支援的能力應安全回傳空陣列／null，不拋錯
    assert.deepEqual(await client.implementation(tsFile, 1, 1), []);
    assert.deepEqual(await client.workspaceSymbols('foo'), []);
    assert.equal(await client.signatureHelp(tsFile, 1, 1), null);
    assert.deepEqual(await client.callHierarchyPrepare(tsFile, 1, 1), []);

    // 重新命名並寫回硬碟 + 支援復原
    const edit = await client.rename(tsFile, 1, 5, 'bar');
    const applied = mgr.applyWorkspaceEdit(projRoot, edit, { label: 'rename foo -> bar' });
    assert.equal(applied.diskFiles.length, 1);
    assert.equal(fs.readFileSync(tsFile, 'utf8'), 'var bar = 1;\n');
    edits.undo(applied.undoId);
    assert.equal(fs.readFileSync(tsFile, 'utf8'), 'var foo = 1;\n');

    await mgr.stopAll();
    assert.equal(mgr.clientOf(projRoot, 'typescript'), null);
  } finally {
    await mgr.stopAll().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cache：inspect 統計 downloads.lspServers 且 prune 僅清理殘留暫存檔', () => {
  const dataDir = makeTmp('lsp-cache-');
  try {
    const keepDir = path.join(dataDir, 'lsp', 'typescript', 'node_modules');
    fs.mkdirSync(keepDir, { recursive: true });
    fs.writeFileSync(path.join(keepDir, 'ok.js'), 'module.exports = 1;');
    fs.writeFileSync(path.join(dataDir, 'lsp', 'rust', 'download.gz.part') && (() => {
      fs.mkdirSync(path.join(dataDir, 'lsp', 'rust'), { recursive: true });
      return path.join(dataDir, 'lsp', 'rust', 'download.gz.part');
    })(), 'partial');
    fs.mkdirSync(path.join(dataDir, 'lsp', 'clangd', 'extract-12345'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'lsp', 'clangd', 'extract-12345', 'tmp.bin'), 'tmp');

    const before = cache.inspect({ dataDir });
    assert.ok(before.downloads.lspServers.bytes > 0);

    const pruned = cache.prune({ dataDir, activeRoots: [] });
    assert.ok(pruned.removed >= 2);
    assert.ok(fs.existsSync(path.join(keepDir, 'ok.js')), '已安裝的 LSP 本體不應被清理');
    assert.ok(!fs.existsSync(path.join(dataDir, 'lsp', 'rust', 'download.gz.part')));
    assert.ok(!fs.existsSync(path.join(dataDir, 'lsp', 'clangd', 'extract-12345')));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('GenericLspClient：實例存在時可讀取預設屬性', () => {
  const c = new GenericLspClient({
    spec: catalog.CATALOG_BY_ID.typescript,
    root: os.tmpdir(),
    serverInfo: { command: process.execPath, args: [] },
  });
  assert.equal(c.state, 'stopped');
  assert.equal(c.id, 'typescript');
});
