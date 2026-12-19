'use strict';
/**
 * 真實 Java + 真實 Eclipse jdt.ls 端對端（E2E）測試：
 * 透過真正的 backend/index.js handler 驅動本機偵測到的 jdt.ls 與真實 JDK（javacd／javaBuild／java），
 * 驗證啟動、與 javacd 並存、即時診斷、定義（原始碼與 jdt://）、參考、呼叫階層、Hover、
 * 自動完成、工作區符號、整理 Import、重新命名與復原、以及正常停止。
 *
 * 環境沒有 jdt.ls 或 Java 21+，或設定 TOOLDOCK_SKIP_LSP_E2E=1 時自動略過。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const lspInstall = require('../backend/java/lsp-install');
const jdks = require('../backend/java/jdks');
const javaBuild = require('../backend/java/build');
const javacd = require('../backend/java/javacd');
const { applyTextEditsToString } = require('../backend/java/lsp-client');

function posOf(text, needle, occurrence = 0) {
  let idx = -1;
  let from = 0;
  for (let i = 0; i <= occurrence; i++) {
    idx = text.indexOf(needle, from);
    if (idx < 0) throw new Error(`找不到字串：${needle}（第 ${occurrence} 次）`);
    from = idx + needle.length;
  }
  const before = text.slice(0, idx);
  const lines = before.split('\n');
  return { line: lines.length, col: lines[lines.length - 1].length + 1, idx };
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 200, what = '條件' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待逾時（${timeoutMs} ms）：${what}${lastErr ? `（最後錯誤：${lastErr.message}）` : ''}`);
}

function createHarness(dataDir) {
  const handlers = new Map();
  const store = new Map();
  const listeners = new Map();
  const ctx = {
    ui: {
      handle: (name, fn) => handlers.set(name, fn),
      emit: (ev, data) => {
        for (const fn of (listeners.get(ev) || [])) fn(data);
      },
    },
    storage: {
      get: (k, d) => (store.has(k) ? store.get(k) : d),
      set: (k, v) => store.set(k, v),
      delete: (k) => store.delete(k),
    },
    settings: {
      get: (k, d) => d,
      all: () => ({}),
      onDidChange: () => ({ dispose() {} }),
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    paths: { data: dataDir },
    platform: { version: 'test' },
    commands: { register: () => ({ dispose() {} }) },
    subscriptions: { push() {} },
    window: { openView() {}, toast: async () => {} },
    shell: { showItemInFolder() {} },
  };
  const backendPath = require.resolve('../backend/index.js');
  delete require.cache[backendPath];
  const backend = require(backendPath);
  backend.activate(ctx);
  return {
    backend,
    invoke: async (name, arg) => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`沒有註冊 handler：${name}`);
      return fn(arg);
    },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
  };
}

function createJavaProject(root, javaVersion) {
  const pkgDir = path.join(root, 'src', 'main', 'java', 'demo');
  fs.mkdirSync(pkgDir, { recursive: true });

  const pom = `<project xmlns="http://maven.apache.org/POM/4.0.0"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId>
  <artifactId>lsp-e2e</artifactId>
  <version>1.0.0</version>
  <properties>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
    <maven.compiler.source>${javaVersion}</maven.compiler.source>
    <maven.compiler.target>${javaVersion}</maven.compiler.target>
  </properties>
</project>
`;

  const greeter = `package demo;

public interface Greeter {
    /** Produce a greeting message for the given target name. */
    String greet(String name);
}
`;

  const formal = `package demo;

public class FormalGreeter implements Greeter {
    @Override
    public String greet(String name) {
        return "Hello, " + name + ".";
    }
}
`;

  const casual = `package demo;

public class CasualGreeter implements Greeter {
    @Override
    public String greet(String name) {
        return "Hi " + name + "!";
    }
}
`;

  const other = `package demo;

public class Other {
    public String greet(String x) {
        return "Other: " + x;
    }

    public String callOther() {
        return new Other().greet("Z");
    }
}
`;

  const app = `package demo;

import java.util.Date;
import java.util.List;

public class App {
    public String run(Greeter greeter) {
        List<String> names = List.of("World");
        String msg = greeter.greet(names.get(0));
        String ignored = new Other().greet("X");
        return msg + " (" + ignored + ")";
    }

    public static void main(String[] args) {
        App app = new App();
        System.out.println(app.run(new FormalGreeter()));
    }
}
`;

  fs.writeFileSync(path.join(root, 'pom.xml'), pom);
  fs.writeFileSync(path.join(pkgDir, 'Greeter.java'), greeter);
  fs.writeFileSync(path.join(pkgDir, 'FormalGreeter.java'), formal);
  fs.writeFileSync(path.join(pkgDir, 'CasualGreeter.java'), casual);
  fs.writeFileSync(path.join(pkgDir, 'Other.java'), other);
  fs.writeFileSync(path.join(pkgDir, 'App.java'), app);

  return {
    greeterFile: path.join(pkgDir, 'Greeter.java'),
    formalFile: path.join(pkgDir, 'FormalGreeter.java'),
    casualFile: path.join(pkgDir, 'CasualGreeter.java'),
    otherFile: path.join(pkgDir, 'Other.java'),
    appFile: path.join(pkgDir, 'App.java'),
    greeter,
    formal,
    casual,
    other,
    app,
  };
}

test('真實 Java + Eclipse jdt.ls E2E 完整流程', { timeout: 180000 }, async (t) => {
  if (process.env.TOOLDOCK_SKIP_LSP_E2E === '1') {
    t.skip('TOOLDOCK_SKIP_LSP_E2E=1');
    return;
  }
  const detectedServer = lspInstall.findServer();
  if (!detectedServer) {
    t.skip('本機未偵測到 jdt.ls');
    return;
  }
  const jdkList = await jdks.discover();
  const toolingJava = await lspInstall.findToolingJava({ server: detectedServer, jdksList: jdkList });
  if (!toolingJava) {
    t.skip('本機未偵測到 Java 21+ 執行環境');
    return;
  }
  const projectJdk = jdkList
    .filter((j) => j && !j.missing && j.javac && j.feature >= 21)
    .sort((a, b) => (Number(!!a.openj9) - Number(!!b.openj9)) || (a.feature - b.feature))[0] || null;
  if (!projectJdk) {
    t.skip('本機未偵測到含 javac 的 JDK 21+');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tooldock-lsp-e2e-'));
  const dataDir = path.join(tmp, 'data');
  const projectRoot = path.join(tmp, 'demo-proj');
  const files = createJavaProject(projectRoot, Math.min(21, projectJdk.feature));
  const harness = createHarness(dataDir);

  let latestStatus = null;
  const diagsByFile = new Map();
  harness.on('javaLspStatus', (e) => {
    if (e && e.root === path.resolve(projectRoot)) latestStatus = e;
  });
  harness.on('javaLspDiagnostics', (e) => {
    if (e && e.file) {
      diagsByFile.set(path.resolve(e.file), e.diagnostics || []);
      t.diagnostic(`diag event: ${e.file} (${(e.diagnostics || []).map((d) => `${d.severity}@${d.line}:${d.message}`).join('; ')})`);
    }
  });

  try {
    // 1. 建立專案並啟動真實 jdt.ls
    const added = await harness.invoke('addProject', { root: projectRoot, name: 'demo-proj' });
    const pid = added.project.id;

    // 指定專案 JDK（避免 OpenJ9 或隨機選擇）
    await harness.invoke('javaSetConfig', { id: pid, config: { javaHome: projectJdk.home } });

    const initialStatus = await harness.invoke('javaLspStatus', { id: pid });
    assert.ok(initialStatus.server, '應該偵測到 jdt.ls');
    assert.ok(initialStatus.toolingJava, '應該偵測到 Java 21+');
    assert.equal(initialStatus.state, 'stopped');

    await harness.invoke('javaLspStart', {
      id: pid,
      openDocs: [{ file: files.appFile, text: files.app }],
    });

    await waitFor(
      () => latestStatus && (latestStatus.state === 'ready' || latestStatus.state === 'error'),
      { timeoutMs: 90000, intervalMs: 250, what: 'jdt.ls ServiceReady' },
    );
    assert.equal(latestStatus.state, 'ready', `jdt.ls 啟動失敗：${latestStatus.error || latestStatus.message}`);
    t.diagnostic(`jdt.ls ${initialStatus.server.version} (${initialStatus.server.source}) + Java ${initialStatus.toolingJava.version} 就緒`);

    // 2. 與 javacd / javaBuild 並存並實際執行
    const buildRes = await javaBuild.build({
      projectRoot,
      file: files.appFile,
      jdk: projectJdk,
      tests: false,
      deps: [],
    });
    assert.ok(buildRes.compiled >= 1 || fs.existsSync(path.join(projectRoot, 'target', 'classes', 'demo', 'App.class')));
    const lay = javaBuild.layout(projectRoot, files.appFile);
    const stdout = execFileSync(jdks.exe(projectJdk.home, 'java'), ['-cp', lay.out, 'demo.App'], { encoding: 'utf8' });
    assert.match(stdout, /Hello, World\./);

    // 3. 即時診斷（製造錯誤 → 收到 error → 還原 → error 清零）
    const brokenApp = files.app.replace('App app = new App();', 'int broken = "not-an-int";\n        App app = new App();');
    const brokenLine = posOf(brokenApp, 'int broken').line;
    diagsByFile.delete(path.resolve(files.appFile));
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.appFile, text: brokenApp });
    const errDiags = await waitFor(() => {
      const list = diagsByFile.get(path.resolve(files.appFile)) || [];
      return list.some((d) => d.severity === 'error' && d.line === brokenLine) ? list : null;
    }, { timeoutMs: 20000, intervalMs: 200, what: '即時編譯錯誤診斷' });
    assert.ok(errDiags.some((d) => d.severity === 'error'), '應包含 error 診斷');

    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.appFile, text: files.app });
    await waitFor(() => {
      if (!diagsByFile.has(path.resolve(files.appFile))) return false;
      const list = diagsByFile.get(path.resolve(files.appFile)) || [];
      return list.filter((d) => d.severity === 'error').length === 0;
    }, { timeoutMs: 20000, intervalMs: 200, what: '錯誤修復後診斷清零' });

    // 4. 跳到定義（原始碼 Greeter.java + JDK jdt:// String.class）
    const greetCallPos = posOf(files.app, 'greeter.greet');
    const defSrc = await harness.invoke('javaLspDefinition', {
      id: pid,
      file: files.appFile,
      line: greetCallPos.line,
      col: greetCallPos.col + 'greeter.'.length,
    });
    assert.ok(defSrc.items.length >= 1, `找不到 greeter.greet 定義：${JSON.stringify(defSrc)}`);
    assert.equal(path.resolve(defSrc.items[0].file), path.resolve(files.greeterFile));
    assert.equal(defSrc.items[0].line, posOf(files.greeter, 'String greet').line);

    const stringPos = posOf(files.app, 'String msg');
    const defJdk = await harness.invoke('javaLspDefinition', {
      id: pid,
      file: files.appFile,
      line: stringPos.line,
      col: stringPos.col + 1,
    });
    assert.ok(defJdk.items.length >= 1, '應找到 String 定義');
    assert.ok(defJdk.items[0].uri.startsWith('jdt:'), `預期 jdt:// URI，實際為 ${defJdk.items[0].uri}`);
    const classContent = await harness.invoke('javaLspClassContent', { id: pid, uri: defJdk.items[0].uri });
    assert.match(classContent.text, /class String\b/, 'java/classFileContents 應回傳 String 原始碼');

    // 5. 型別精確尋找參考（應包含 App.java，不應包含 Other.java）
    await harness.invoke('javaLspSync', { id: pid, op: 'open', file: files.greeterFile, text: files.greeter });
    const greeterMethodPos = posOf(files.greeter, 'greet(');
    const refs = await waitFor(async () => {
      const r = await harness.invoke('javaLspReferences', {
        id: pid,
        file: files.greeterFile,
        line: greeterMethodPos.line,
        col: greeterMethodPos.col + 1,
        includeDeclaration: false,
      });
      return r.items && r.items.length > 0 ? r : null;
    }, { timeoutMs: 20000, intervalMs: 300, what: 'Greeter.greet 參考清單' });
    const refFiles = refs.items.map((x) => path.resolve(x.file || ''));
    assert.ok(refFiles.includes(path.resolve(files.appFile)), `參考應包含 App.java，實際：${JSON.stringify(refFiles)}`);
    assert.ok(!refFiles.includes(path.resolve(files.otherFile)), `參考不應包含 Other.java，實際：${JSON.stringify(refFiles)}`);

    // 6. 型別精確呼叫階層（incoming 應包含 App#run、排除 Other#callOther；outgoing 應包含 greet）
    const chPrepare = await harness.invoke('javaLspCallHierarchy', {
      id: pid,
      op: 'prepare',
      file: files.greeterFile,
      line: greeterMethodPos.line,
      col: greeterMethodPos.col + 1,
    });
    assert.ok(chPrepare.items.length >= 1, 'callHierarchy prepare 應回傳項目');
    const incoming = await harness.invoke('javaLspCallHierarchy', {
      id: pid,
      op: 'incoming',
      item: chPrepare.items[0].raw,
    });
    const callerNames = incoming.items.map((x) => x.from.name);
    assert.ok(callerNames.some((n) => n.startsWith('run')), `呼叫階層應包含 run，實際：${JSON.stringify(callerNames)}`);
    assert.ok(!callerNames.some((n) => n.startsWith('callOther')), `呼叫階層不應包含 callOther，實際：${JSON.stringify(callerNames)}`);

    const runCaller = incoming.items.find((x) => x.from.name.startsWith('run'));
    const outgoing = await harness.invoke('javaLspCallHierarchy', {
      id: pid,
      op: 'outgoing',
      item: runCaller.from.raw,
    });
    assert.ok(outgoing.items.some((x) => x.to.name.startsWith('greet')), `outgoing 應包含 greet，實際：${JSON.stringify(outgoing.items.map((x) => x.to.name))}`);

    // 6b. 跳到實作（Greeter#greet → FormalGreeter + CasualGreeter，排除 Other）
    const impls = await harness.invoke('javaLspImplementation', {
      id: pid,
      file: files.greeterFile,
      line: greeterMethodPos.line,
      col: greeterMethodPos.col + 1,
    });
    const implFiles = impls.items.map((x) => path.resolve(x.file || ''));
    assert.ok(implFiles.includes(path.resolve(files.formalFile)), `implementation 應包含 FormalGreeter.java，實際：${JSON.stringify(implFiles)}`);
    assert.ok(implFiles.includes(path.resolve(files.casualFile)), `implementation 應包含 CasualGreeter.java，實際：${JSON.stringify(implFiles)}`);
    assert.ok(!implFiles.includes(path.resolve(files.otherFile)), `implementation 不應包含 Other.java，實際：${JSON.stringify(implFiles)}`);

    // 6c. 跳到型別定義（App.java 中的 greeter → Greeter.java）
    const greeterVarPos = posOf(files.app, 'greeter.greet');
    const typeDef = await harness.invoke('javaLspTypeDefinition', {
      id: pid,
      file: files.appFile,
      line: greeterVarPos.line,
      col: greeterVarPos.col + 1,
    });
    assert.ok(typeDef.items.length >= 1, 'typeDefinition 應回傳項目');
    assert.equal(path.resolve(typeDef.items[0].file), path.resolve(files.greeterFile));

    // 6d. 參數提示（Signature Help）
    const sigHelp = await harness.invoke('javaLspSignatureHelp', {
      id: pid,
      file: files.appFile,
      line: greetCallPos.line,
      col: greetCallPos.col + 'greeter.greet('.length,
      triggerCharacter: '(',
    });
    assert.ok(sigHelp && sigHelp.signatures && sigHelp.signatures.length >= 1, `signatureHelp 應回傳簽章，實際：${JSON.stringify(sigHelp)}`);
    assert.match(sigHelp.signatures[0].label, /greet\(/);

    // 6e. 文件大綱（Document Symbols）
    const docSyms = await harness.invoke('javaLspDocumentSymbols', { id: pid, file: files.appFile });
    assert.ok(docSyms.items.some((s) => s.name === 'App'), 'documentSymbols 應含 App');
    assert.ok(docSyms.items.some((s) => s.name.startsWith('run')), 'documentSymbols 應含 run');
    assert.ok(docSyms.items.some((s) => s.name.startsWith('main')), 'documentSymbols 應含 main');

    // 6f. 格式化（Formatting）
    const messy = files.app.replace('App app = new App();', 'App   app=new   App();');
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.appFile, text: messy });
    const fmtEdits = await harness.invoke('javaLspFormat', { id: pid, file: files.appFile, tabSize: 4, insertSpaces: true });
    assert.ok(Array.isArray(fmtEdits) && fmtEdits.length >= 1, 'formatting 應回傳編輯');
    const formatted = applyTextEditsToString(messy, fmtEdits);
    assert.match(formatted, /App app = new App\(\);/);
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.appFile, text: files.app });

    // 7. Hover 型別與說明
    const hv = await harness.invoke('javaLspHover', {
      id: pid,
      file: files.appFile,
      line: greetCallPos.line,
      col: greetCallPos.col + 'greeter.'.length,
    });
    assert.ok(hv && hv.text, 'Hover 應回傳說明文字');
    assert.match(hv.text, /greet/);
    assert.match(hv.text, /String/);

    // 8. 自動完成（在 greeter. 後觸發）
    const dotApp = files.app.replace(
      'String msg = greeter.greet(names.get(0));',
      'String msg = greeter.greet(names.get(0));\n        greeter.',
    );
    const dotLinePos = posOf(dotApp, 'greeter.\n');
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.appFile, text: dotApp });
    const comp = await waitFor(async () => {
      const r = await harness.invoke('javaLspCompletion', {
        id: pid,
        file: files.appFile,
        line: dotLinePos.line,
        col: dotLinePos.col + 'greeter.'.length,
        triggerCharacter: '.',
      });
      return r && Array.isArray(r.items) && r.items.some((it) => it.label.startsWith('greet')) ? r : null;
    }, { timeoutMs: 20000, intervalMs: 300, what: 'greeter. 自動完成包含 greet' });
    assert.ok(comp.items.some((it) => it.label.startsWith('greet')));
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.appFile, text: files.app });

    // 9. Workspace Symbols
    const wsSyms = await waitFor(async () => {
      const r = await harness.invoke('javaLspWorkspaceSymbols', { id: pid, query: 'FormalGreeter' });
      return r.items.some((it) => it.name === 'FormalGreeter') ? r : null;
    }, { timeoutMs: 20000, intervalMs: 300, what: 'workspace/symbol 找到 FormalGreeter' });
    const formalSym = wsSyms.items.find((it) => it.name === 'FormalGreeter');
    assert.equal(path.resolve(formalSym.file), path.resolve(files.formalFile));

    // 10. Organize Imports（移除未使用的 java.util.Date）
    const orgActions = await harness.invoke('javaLspCodeActions', {
      id: pid,
      file: files.appFile,
      line: 1,
      col: 1,
      endLine: 1,
      endCol: 1,
      only: ['source.organizeImports'],
    });
    t.diagnostic(`organizeImports actions: ${JSON.stringify(orgActions.map((a) => ({ title: a.title, kind: a.kind, hasEdit: !!a.edit, command: a.command && a.command.command })))}`);
    assert.ok(orgActions.length >= 1, '應回傳 organizeImports 動作');
    const orgAction = orgActions[0];
    assert.ok(orgAction.edit, `預期 organizeImports 含 edit，實際為：${JSON.stringify(orgAction)}`);
    const orgApplied = await harness.invoke('javaLspApplyEdit', {
      id: pid,
      edit: orgAction.edit,
      label: '整理 Import',
      openFiles: [files.appFile],
    });
    const appAfterOrg = orgApplied.openEdits[path.resolve(files.appFile)]
      ? applyTextEditsToString(files.app, orgApplied.openEdits[path.resolve(files.appFile)])
      : fs.readFileSync(files.appFile, 'utf8');
    assert.ok(!appAfterOrg.includes('java.util.Date'), `整理 Import 後應移除 java.util.Date，實際：\n${appAfterOrg}`);
    assert.ok(appAfterOrg.includes('java.util.List'), '整理 Import 後應保留 java.util.List');

    // 11. 型別精確 Rename（Greeter#greet → sayHello，不應動到 Other#greet）+ 重新編譯 + Undo
    const prep = await harness.invoke('javaLspPrepareRename', {
      id: pid,
      file: files.greeterFile,
      line: greeterMethodPos.line,
      col: greeterMethodPos.col + 1,
    });
    assert.ok(prep, 'prepareRename 應回傳有效範圍');

    const renameRes = await harness.invoke('javaLspRename', {
      id: pid,
      file: files.greeterFile,
      line: greeterMethodPos.line,
      col: greeterMethodPos.col + 1,
      newName: 'sayHello',
      openFiles: [files.appFile],
    });
    assert.ok(renameRes.openEdits[path.resolve(files.appFile)], 'openEdits 應包含開啟中的 App.java');
    const diskSet = new Set(renameRes.diskFiles.map((f) => path.resolve(f)));
    assert.ok(diskSet.has(path.resolve(files.greeterFile)), 'diskFiles 應包含 Greeter.java');
    assert.ok(diskSet.has(path.resolve(files.formalFile)), 'diskFiles 應包含 FormalGreeter.java');
    assert.ok(diskSet.has(path.resolve(files.casualFile)), 'diskFiles 應包含 CasualGreeter.java');
    assert.ok(!diskSet.has(path.resolve(files.otherFile)), 'diskFiles 不應包含 Other.java');

    assert.match(fs.readFileSync(files.greeterFile, 'utf8'), /String sayHello\(/);
    assert.match(fs.readFileSync(files.formalFile, 'utf8'), /String sayHello\(/);
    assert.match(fs.readFileSync(files.casualFile, 'utf8'), /String sayHello\(/);
    assert.match(fs.readFileSync(files.otherFile, 'utf8'), /String greet\(/, 'Other.greet 不得被改名');

    // 把 openEdits 套用到 App.java 並用真實 javac 重新編譯＋執行
    const renamedApp = applyTextEditsToString(files.app, renameRes.openEdits[path.resolve(files.appFile)]);
    assert.match(renamedApp, /greeter\.sayHello\(/);
    assert.match(renamedApp, /new Other\(\)\.greet\(/);
    fs.writeFileSync(files.appFile, renamedApp);
    await javaBuild.build({ projectRoot, file: files.appFile, jdk: projectJdk, tests: false, deps: [] });
    const stdoutAfterRename = execFileSync(jdks.exe(projectJdk.home, 'java'), ['-cp', lay.out, 'demo.App'], { encoding: 'utf8' });
    assert.match(stdoutAfterRename, /Hello, World\./);

    // 復原磁碟變更
    assert.ok(renameRes.undoId, 'Rename 應回傳 undoId');
    const undoRes = await harness.invoke('undo', renameRes.undoId);
    assert.ok(undoRes.restored.length >= 3);
    fs.writeFileSync(files.appFile, files.app);
    assert.match(fs.readFileSync(files.greeterFile, 'utf8'), /String greet\(/);
    assert.match(fs.readFileSync(files.formalFile, 'utf8'), /String greet\(/);
    assert.match(fs.readFileSync(files.casualFile, 'utf8'), /String greet\(/);

    // 12. 正常停止
    await harness.invoke('javaLspStop', { id: pid });
    const stoppedStatus = await harness.invoke('javaLspStatus', { id: pid });
    assert.equal(stoppedStatus.state, 'stopped');
  } finally {
    await harness.invoke('javaLspStop', { id: (await harness.invoke('projects'))[0]?.id }).catch(() => {});
    harness.backend.deactivate();
    await Promise.resolve(javacd.stopAll()).catch(() => {});
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 忽略清理 */ }
  }
});
