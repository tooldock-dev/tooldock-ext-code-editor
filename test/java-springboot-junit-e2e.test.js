'use strict';
/**
 * 真實 Spring Boot 3.4.1 + JUnit 5（@SpringBootTest）+ Eclipse jdt.ls + javacd + JDWP 端對端測試。
 * 涵蓋：
 *   1. Maven 相依同步（spring-boot-starter / spring-boot-starter-test）
 *   2. 執行 Spring Boot main（CommandLineRunner 輸出）
 *   3. 執行 @SpringBootTest JUnit 5 類別（全部測試通過）
 *   4. 偵錯單一 @SpringBootTest 方法（停在中斷點、檢查變數、繼續到結束）
 *   5. 啟動真實 jdt.ls：Spring / JUnit jar 的 jdt:// 定義、實作、跨 src/main + src/test 參考、Hover、補完、即時診斷
 *   6. 跨 src/main + src/test 型別精確 Rename 後重跑 @SpringBootTest 全部通過 + 復原硬碟變更
 *   7. 快取檢視與全部清除（停止 LSP、清光快取、保留 .devloop/devloop.properties）
 *
 * 缺少 mvn、jdt.ls、JDK 21+ 或本地 ~/.m2 快取的 Spring Boot 3.4.1 時自動略過。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const lspInstall = require('../backend/java/lsp-install');
const jdks = require('../backend/java/jdks');
const javacd = require('../backend/java/javacd');
const { applyTextEditsToString } = require('../backend/java/lsp-client');

const hasMvn = (() => {
  try { execFileSync('mvn', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

const hasBootCache = (() => {
  const m2 = path.join(os.homedir(), '.m2', 'repository', 'org', 'springframework', 'boot');
  return fs.existsSync(path.join(m2, 'spring-boot-starter-parent', '3.4.1'))
    && fs.existsSync(path.join(m2, 'spring-boot-starter-test', '3.4.1'));
})();

function posOf(text, needle, occurrence = 0) {
  let idx = -1;
  let from = 0;
  for (let i = 0; i <= occurrence; i++) {
    idx = text.indexOf(needle, from);
    if (idx < 0) throw new Error(`找不到字串：${needle}（第 ${occurrence} 次）`);
    from = idx + needle.length;
  }
  const lines = text.slice(0, idx).split('\n');
  return { line: lines.length, col: lines[lines.length - 1].length + 1, idx };
}

async function waitFor(fn, { timeoutMs = 30000, intervalMs = 200, what = '條件' } = {}) {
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
      get: (k, d) => (k === 'codeEditor.backgroundCacheWarmup' ? false : d),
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

function createSpringBootProject(root) {
  const mainPkg = path.join(root, 'src', 'main', 'java', 'com', 'demo');
  const testPkg = path.join(root, 'src', 'test', 'java', 'com', 'demo');
  const resDir = path.join(root, 'src', 'main', 'resources');
  fs.mkdirSync(mainPkg, { recursive: true });
  fs.mkdirSync(testPkg, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });

  const pom = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>org.springframework.boot</groupId>
    <artifactId>spring-boot-starter-parent</artifactId>
    <version>3.4.1</version>
  </parent>
  <groupId>com.demo</groupId>
  <artifactId>boot-lsp-e2e</artifactId>
  <version>1.0.0</version>
  <properties>
    <java.version>21</java.version>
  </properties>
  <dependencies>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter</artifactId>
    </dependency>
    <dependency>
      <groupId>org.springframework.boot</groupId>
      <artifactId>spring-boot-starter-test</artifactId>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>
`;

  const service = `package com.demo;

public interface GreetingService {
    String greet(String name);
}
`;

  const impl = `package com.demo;

import org.springframework.stereotype.Service;

@Service
public class DefaultGreetingService implements GreetingService {
    @Override
    public String greet(String name) {
        return "Hello, " + name + "!";
    }
}
`;

  const app = `package com.demo;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
public class DemoApplication {
    @Bean
    CommandLineRunner runner(GreetingService greetingService) {
        return args -> System.out.println("BOOT_READY:" + greetingService.greet("Spring"));
    }

    public static void main(String[] args) {
        SpringApplication.run(DemoApplication.class, args);
    }
}
`;

  const testCode = `package com.demo;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

import static org.junit.jupiter.api.Assertions.assertEquals;

@SpringBootTest
class DemoApplicationTest {
    @Autowired
    GreetingService greetingService;

    @Test
    void contextLoadsAndGreets() {
        assertEquals("Hello, JUnit!", greetingService.greet("JUnit"));
    }

    @Test
    void directServiceCheck() {
        assertEquals("Hello, Boot!", greetingService.greet("Boot"));
    }
}
`;

  fs.writeFileSync(path.join(root, 'pom.xml'), pom);
  fs.writeFileSync(path.join(resDir, 'application.properties'), 'spring.main.banner-mode=off\n');
  fs.writeFileSync(path.join(mainPkg, 'GreetingService.java'), service);
  fs.writeFileSync(path.join(mainPkg, 'DefaultGreetingService.java'), impl);
  fs.writeFileSync(path.join(mainPkg, 'DemoApplication.java'), app);
  fs.writeFileSync(path.join(testPkg, 'DemoApplicationTest.java'), testCode);

  return {
    serviceFile: path.join(mainPkg, 'GreetingService.java'),
    implFile: path.join(mainPkg, 'DefaultGreetingService.java'),
    appFile: path.join(mainPkg, 'DemoApplication.java'),
    testFile: path.join(testPkg, 'DemoApplicationTest.java'),
    service,
    impl,
    app,
    testCode,
  };
}

test('真實 Spring Boot 3.4.1 + JUnit 5（@SpringBootTest）+ Eclipse jdt.ls + JDWP E2E', { timeout: 240000 }, async (t) => {
  if (process.env.TOOLDOCK_SKIP_LSP_E2E === '1') { t.skip('TOOLDOCK_SKIP_LSP_E2E=1'); return; }
  if (!hasMvn) { t.skip('未安裝 mvn'); return; }
  if (!hasBootCache && process.env.TOOLDOCK_ALLOW_ONLINE_MVN !== '1') { t.skip('本地 ~/.m2 無 Spring Boot 3.4.1 快取'); return; }
  const detectedServer = lspInstall.findServer();
  if (!detectedServer) { t.skip('本機未偵測到 jdt.ls'); return; }
  const jdkList = await jdks.discover();
  const toolingJava = await lspInstall.findToolingJava({ server: detectedServer, jdksList: jdkList });
  if (!toolingJava) { t.skip('本機未偵測到 Java 21+ 執行環境'); return; }
  const projectJdk = jdkList
    .filter((j) => j && !j.missing && j.javac && j.feature >= 21)
    .sort((a, b) => (Number(!!a.openj9) - Number(!!b.openj9)) || (a.feature - b.feature))[0] || null;
  if (!projectJdk) { t.skip('本機未偵測到含 javac 的 JDK 21+'); return; }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tooldock-boot-e2e-'));
  const dataDir = path.join(tmp, 'data');
  const projectRoot = path.join(tmp, 'boot-demo');
  const files = createSpringBootProject(projectRoot);
  const harness = createHarness(dataDir);

  const runs = new Map();
  const outputs = new Map();
  const testResults = new Map();
  const debugEvents = new Map();
  const diagsByFile = new Map();
  let lspStatus = null;

  harness.on('javaRun', (e) => runs.set(e.runId, e));
  harness.on('javaOutput', ({ runId, text }) => outputs.set(runId, (outputs.get(runId) || '') + text));
  harness.on('javaTests', ({ runId, results }) => testResults.set(runId, results));
  harness.on('javaDebug', (e) => {
    if (!debugEvents.has(e.runId)) debugEvents.set(e.runId, []);
    debugEvents.get(e.runId).push(e);
  });
  harness.on('javaLspStatus', (e) => {
    if (e && e.root === path.resolve(projectRoot)) lspStatus = e;
  });
  harness.on('javaLspDiagnostics', (e) => {
    if (e && e.file) diagsByFile.set(path.resolve(e.file), e.diagnostics || []);
  });

  const waitRunDone = (runId, what, timeoutMs = 120000) => waitFor(() => {
    const r = runs.get(runId);
    return r && (r.state === 'exited' || r.state === 'failed') ? r : null;
  }, { timeoutMs, intervalMs: 150, what });

  let pid = null;
  try {
    // 1. 建立專案、指定 JDK、Maven 相依同步
    const added = await harness.invoke('addProject', { root: projectRoot, name: 'boot-demo' });
    pid = added.project.id;
    await harness.invoke('javaSetConfig', { id: pid, config: { javaHome: projectJdk.home } });

    const syncJob = await harness.invoke('javaMavenSync', { id: pid, file: files.appFile });
    const syncDone = await waitRunDone(syncJob.runId, 'Maven 相依同步', 180000);
    assert.equal(syncDone.exitCode, 0, `Maven 同步失敗：\n${outputs.get(syncJob.runId) || ''}`);
    t.diagnostic('1. Maven 相依同步完成');

    // 2. 執行 Spring Boot main
    const mainJob = await harness.invoke('javaRun', {
      id: pid, file: files.appFile, kind: 'main', className: 'com.demo.DemoApplication', debug: false,
    });
    const mainDone = await waitRunDone(mainJob.runId, 'Spring Boot main 執行');
    assert.equal(mainDone.exitCode, 0, `Spring Boot 啟動失敗：\n${outputs.get(mainJob.runId) || ''}`);
    assert.match(outputs.get(mainJob.runId) || '', /BOOT_READY:Hello, Spring!/);
    t.diagnostic('2. Spring Boot main 啟動成功');

    // 3. 執行 @SpringBootTest JUnit 5 類別
    const testJob = await harness.invoke('javaRun', {
      id: pid, file: files.testFile, kind: 'test', className: 'com.demo.DemoApplicationTest', debug: false,
    });
    const testDone = await waitRunDone(testJob.runId, '@SpringBootTest 類別執行');
    assert.equal(testDone.exitCode, 0, `@SpringBootTest 執行失敗：\n${outputs.get(testJob.runId) || ''}`);
    const tList = testResults.get(testJob.runId) || [];
    assert.equal(tList.length, 2, `預期 2 個測試，實際：${JSON.stringify(tList)}`);
    assert.ok(tList.every((x) => x.status === 'passed'), `測試未全數通過：${JSON.stringify(tList)}`);
    t.diagnostic(`3. @SpringBootTest 2/2 通過`);

    // 4. 偵錯單一 @SpringBootTest 方法（contextLoadsAndGreets；CommandLineRunner 會先經過同一個 Bean，resume 後進測試）
    const bpLine = posOf(files.impl, 'return "Hello, "').line;
    await harness.invoke('javaBreakpoints', { file: files.implFile, lines: [bpLine] });
    const dbgJob = await harness.invoke('javaRun', {
      id: pid, file: files.testFile, kind: 'test', className: 'com.demo.DemoApplicationTest', method: 'contextLoadsAndGreets', debug: true,
    });
    const seenNames = [];
    let handledCount = 0;
    for (let i = 0; i < 4; i++) {
      const stopped = await waitFor(() => {
        const list = (debugEvents.get(dbgJob.runId) || []).filter((e) => e.type === 'stopped');
        return list.length > handledCount ? list[handledCount] : null;
      }, { timeoutMs: 60000, intervalMs: 150, what: `偵錯停在 DefaultGreetingService 中斷點（#${i + 1}）` });
      handledCount++;
      const vars = await harness.invoke('javaDebug', { runId: dbgJob.runId, op: 'variables', handle: stopped.frames[0].handle });
      const nameVar = vars.find((v) => v.name === 'name');
      if (nameVar) seenNames.push(nameVar.value);
      await harness.invoke('javaDebug', { runId: dbgJob.runId, op: 'resume' });
      if (nameVar && nameVar.value.includes('JUnit')) break;
    }
    assert.ok(seenNames.some((v) => v.includes('JUnit')), `中斷點變數應出現 "JUnit"，實際：${JSON.stringify(seenNames)}`);
    const dbgDone = await waitRunDone(dbgJob.runId, '偵錯 @SpringBootTest 繼續到結束');
    assert.equal(dbgDone.exitCode, 0, `偵錯測試失敗：\n${outputs.get(dbgJob.runId) || ''}`);
    const dbgTests = testResults.get(dbgJob.runId) || [];
    assert.equal(dbgTests.length, 1);
    assert.equal(dbgTests[0].status, 'passed');
    await harness.invoke('javaBreakpoints', { file: files.implFile, lines: [] });
    t.diagnostic(`4. @SpringBootTest 單一方法偵錯通過（觀察到變數：${seenNames.join(' → ')}）`);

    // 5. 啟動真實 jdt.ls
    await harness.invoke('javaLspStart', {
      id: pid,
      openDocs: [
        { file: files.appFile, text: files.app },
        { file: files.testFile, text: files.testCode },
      ],
    });
    await waitFor(
      () => lspStatus && (lspStatus.state === 'ready' || lspStatus.state === 'error'),
      { timeoutMs: 120000, intervalMs: 300, what: 'jdt.ls Spring Boot ServiceReady' },
    );
    assert.equal(lspStatus.state, 'ready', `jdt.ls 啟動失敗：${lspStatus.error || lspStatus.message}`);
    t.diagnostic('5. jdt.ls 已匯入 Spring Boot 專案並就緒');

    // 6. jdt:// 定義：SpringBootApplication 與 SpringBootTest
    const sbaPos = posOf(files.app, '@SpringBootApplication');
    const sbaDef = await harness.invoke('javaLspDefinition', { id: pid, file: files.appFile, line: sbaPos.line, col: sbaPos.col + 2 });
    assert.ok(sbaDef.items[0] && sbaDef.items[0].uri.startsWith('jdt:'), `預期 jdt://，實際：${JSON.stringify(sbaDef)}`);
    const sbaSrc = await harness.invoke('javaLspClassContent', { id: pid, uri: sbaDef.items[0].uri });
    assert.match(sbaSrc.text, /interface SpringBootApplication/);

    const sbtPos = posOf(files.testCode, '@SpringBootTest');
    const sbtDef = await harness.invoke('javaLspDefinition', { id: pid, file: files.testFile, line: sbtPos.line, col: sbtPos.col + 2 });
    assert.ok(sbtDef.items[0] && sbtDef.items[0].uri.startsWith('jdt:'), `預期 jdt://，實際：${JSON.stringify(sbtDef)}`);
    const sbtSrc = await harness.invoke('javaLspClassContent', { id: pid, uri: sbtDef.items[0].uri });
    assert.match(sbtSrc.text, /interface SpringBootTest/);

    // 實作跳轉：GreetingService#greet → DefaultGreetingService.java
    await harness.invoke('javaLspSync', { id: pid, op: 'open', file: files.serviceFile, text: files.service });
    const greetDecl = posOf(files.service, 'greet(');
    const impls = await waitFor(async () => {
      const r = await harness.invoke('javaLspImplementation', { id: pid, file: files.serviceFile, line: greetDecl.line, col: greetDecl.col + 1 });
      return r.items && r.items.length ? r : null;
    }, { timeoutMs: 20000, intervalMs: 300, what: 'GreetingService.greet 實作' });
    assert.ok(impls.items.some((x) => path.resolve(x.file || '') === path.resolve(files.implFile)));

    // 跨 src/main + src/test 參考
    const refs = await waitFor(async () => {
      const r = await harness.invoke('javaLspReferences', { id: pid, file: files.serviceFile, line: greetDecl.line, col: greetDecl.col + 1, includeDeclaration: false });
      const paths = (r.items || []).map((x) => path.resolve(x.file || ''));
      return paths.includes(path.resolve(files.appFile)) && paths.includes(path.resolve(files.testFile)) ? r : null;
    }, { timeoutMs: 20000, intervalMs: 300, what: '跨 src/main 與 src/test 參考' });
    assert.ok(refs.items.length >= 3);

    // JUnit 測試檔 Hover 與自動完成
    const testGreetPos = posOf(files.testCode, 'greetingService.greet("JUnit")');
    const hv = await harness.invoke('javaLspHover', { id: pid, file: files.testFile, line: testGreetPos.line, col: testGreetPos.col + 'greetingService.'.length + 1 });
    assert.ok(hv && hv.text.includes('greet') && hv.text.includes('String'));

    const dotTest = files.testCode.replace(
      'assertEquals("Hello, JUnit!", greetingService.greet("JUnit"));',
      'assertEquals("Hello, JUnit!", greetingService.greet("JUnit"));\n        greetingService.',
    );
    const dotPos = posOf(dotTest, 'greetingService.\n');
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.testFile, text: dotTest });
    await waitFor(async () => {
      const c = await harness.invoke('javaLspCompletion', { id: pid, file: files.testFile, line: dotPos.line, col: dotPos.col + 'greetingService.'.length, triggerCharacter: '.' });
      return c && c.items && c.items.some((it) => it.label.startsWith('greet'));
    }, { timeoutMs: 20000, intervalMs: 300, what: 'JUnit 測試檔自動完成' });
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.testFile, text: files.testCode });

    // JUnit 測試檔即時診斷
    const brokenTest = files.testCode.replace('void directServiceCheck() {', 'void directServiceCheck() {\n        int bad = "oops";');
    diagsByFile.delete(path.resolve(files.testFile));
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.testFile, text: brokenTest });
    await waitFor(() => (diagsByFile.get(path.resolve(files.testFile)) || []).some((d) => d.severity === 'error'), {
      timeoutMs: 20000, intervalMs: 200, what: 'JUnit 測試檔即時錯誤診斷',
    });
    await harness.invoke('javaLspSync', { id: pid, op: 'change', file: files.testFile, text: files.testCode });
    await waitFor(() => (diagsByFile.get(path.resolve(files.testFile)) || []).filter((d) => d.severity === 'error').length === 0, {
      timeoutMs: 20000, intervalMs: 200, what: 'JUnit 測試檔錯誤修復歸零',
    });

    // 跨 src/main + src/test 型別精確 Rename 後重跑 @SpringBootTest
    const renameRes = await harness.invoke('javaLspRename', {
      id: pid,
      file: files.serviceFile,
      line: greetDecl.line,
      col: greetDecl.col + 1,
      newName: 'welcome',
      openFiles: [files.appFile, files.testFile],
    });
    assert.ok(renameRes.openEdits[path.resolve(files.appFile)], '應回傳 DemoApplication.java openEdits');
    assert.ok(renameRes.openEdits[path.resolve(files.testFile)], '應回傳 DemoApplicationTest.java openEdits');
    assert.match(fs.readFileSync(files.serviceFile, 'utf8'), /String welcome\(/);
    assert.match(fs.readFileSync(files.implFile, 'utf8'), /String welcome\(/);

    fs.writeFileSync(files.appFile, applyTextEditsToString(files.app, renameRes.openEdits[path.resolve(files.appFile)]));
    fs.writeFileSync(files.testFile, applyTextEditsToString(files.testCode, renameRes.openEdits[path.resolve(files.testFile)]));

    const retestJob = await harness.invoke('javaRun', {
      id: pid, file: files.testFile, kind: 'test', className: 'com.demo.DemoApplicationTest', debug: false,
    });
    const retestDone = await waitRunDone(retestJob.runId, 'Rename 後重跑 @SpringBootTest');
    assert.equal(retestDone.exitCode, 0, `Rename 後測試失敗：\n${outputs.get(retestJob.runId) || ''}`);
    const retestList = testResults.get(retestJob.runId) || [];
    assert.equal(retestList.length, 2);
    assert.ok(retestList.every((x) => x.status === 'passed'));

    // 復原磁碟變更
    assert.ok(renameRes.undoId);
    await harness.invoke('undo', renameRes.undoId);
    assert.match(fs.readFileSync(files.serviceFile, 'utf8'), /String greet\(/);
    assert.match(fs.readFileSync(files.implFile, 'utf8'), /String greet\(/);
    t.diagnostic('6. Spring Boot + JUnit LSP 全流程與 Rename 重跑驗證通過');

    // 7. 快取檢視與全部清除（保留 .devloop/devloop.properties）
    const infoBefore = await harness.invoke('cacheInfo', { id: pid });
    assert.ok(infoBefore.totalBytes > 0 && infoBefore.jdtls.bytes > 0, `快取大小應大於 0：${JSON.stringify(infoBefore)}`);
    const cleared = await harness.invoke('cacheClear', { id: pid, scopes: ['all'] });
    assert.equal(cleared.info.totalBytes, 0);
    assert.equal((await harness.invoke('javaLspStatus', { id: pid })).state, 'stopped');
    assert.equal(fs.existsSync(path.join(projectRoot, '.devloop', 'devloop.properties')), true);
    t.diagnostic(`7. 快取清除成功（釋放 ${cleared.freedBytes} bytes）`);
  } finally {
    if (pid) await harness.invoke('javaLspStop', { id: pid }).catch(() => {});
    harness.backend.deactivate();
    await Promise.resolve(javacd.stopAll()).catch(() => {});
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 忽略清理 */ }
  }
});
