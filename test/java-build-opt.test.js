'use strict';
/* Java 建置加速測試：Bytecode ABI 短路增量編譯、CAS 快取命中、自動 -proc:none 偵測、javacd 直通協定 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const jdks = require('../backend/java/jdks');
const javacd = require('../backend/java/javacd');
const javaBuild = require('../backend/java/build');
const files = require('../backend/files');
const { HOMES } = require('./jdk-homes');

function findAnyJdk() {
  for (const cand of [
    HOMES[21],
    HOMES[8],
    '/Library/Java/JavaVirtualMachines/jdk-18.0.2.jdk/Contents/Home',
    '/Library/Java/JavaVirtualMachines/zulu-18.jdk/Contents/Home',
    process.env.JAVA_HOME,
  ]) {
    if (cand && fs.existsSync(path.join(cand, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'))) {
      return cand;
    }
  }
  return null;
}

const JDK_HOME = findAnyJdk();
const write = (f, t) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, t);
  files.notifyChange(f);
};

test.after(() => {
  javacd.stopAll();
  javaBuild._resetTrackers();
});

test('ABI 增量編譯：只改方法實作不重編相依類別；改簽章或 static final 常數才重編相依類別', { skip: !JDK_HOME }, async () => {
  const jdk = await jdks.inspect(JDK_HOME);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'java-abi-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'java-abi-data-'));
  javacd.configure({ dir: data, disabled: false });
  try {
    const core = path.join(root, 'src', 'demo', 'Core.java');
    const c1 = path.join(root, 'src', 'demo', 'Caller1.java');
    const c2 = path.join(root, 'src', 'demo', 'Caller2.java');
    write(core, 'package demo;\npublic class Core {\n  public static final int VER = 1;\n  public static int compute(int x) { return x + 1; }\n}\n');
    write(c1, 'package demo;\npublic class Caller1 { public int run() { return Core.compute(10) + Core.VER; } }\n');
    write(c2, 'package demo;\npublic class Caller2 { public int run() { return Core.compute(20); } }\n');

    // 首次完整編譯（3 檔）
    let r = await javaBuild.build({ projectRoot: root, file: core, jdk });
    assert.equal(r.compiled, 3);

    // noop 檢查（0 檔）
    r = await javaBuild.build({ projectRoot: root, file: core, jdk });
    assert.equal(r.compiled, 0);

    // 只改方法內容（ABI 不變）→ 只重編 Core.java，不重編 Caller1 / Caller2！
    await new Promise((res) => setTimeout(res, 25));
    write(core, 'package demo;\npublic class Core {\n  public static final int VER = 1;\n  public static int compute(int x) { return x * 2 + 1; }\n}\n');
    r = await javaBuild.build({ projectRoot: root, file: core, jdk });
    assert.equal(r.compiled, 1, '方法實作變更不應重編相依類別');

    // 改 static final 常數（ConstantValue 屬於 ABI）→ 必須重編 Caller1 / Caller2
    await new Promise((res) => setTimeout(res, 25));
    write(core, 'package demo;\npublic class Core {\n  public static final int VER = 2;\n  public static int compute(int x) { return x * 2 + 1; }\n}\n');
    r = await javaBuild.build({ projectRoot: root, file: core, jdk });
    assert.equal(r.compiled, 3, 'static final 常數變更應觸發相依類別重編');

    // 改方法簽章（ABI 變更）→ 呼叫端應重編並抓出編譯錯誤
    await new Promise((res) => setTimeout(res, 25));
    write(core, 'package demo;\npublic class Core {\n  public static final int VER = 2;\n  public static int compute(String s) { return s.length(); }\n}\n');
    await assert.rejects(
      javaBuild.build({ projectRoot: root, file: core, jdk }),
      /編譯失敗/,
      '改簽章必須重編呼叫端並回報錯誤',
    );
  } finally {
    javacd.stopAll();
    javaBuild._resetTrackers();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('CAS 編譯快取：還原舊版原始碼直接命中快取，跳過 javac', { skip: !JDK_HOME }, async () => {
  const jdk = await jdks.inspect(JDK_HOME);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'java-cas-')));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'java-cas-data-'));
  javacd.configure({ dir: data, disabled: false });
  try {
    const f = path.join(root, 'src', 'demo', 'App.java');
    const v1 = 'package demo;\npublic class App { public int v() { return 1; } }\n';
    const v2 = 'package demo;\npublic class App { public int v() { return 2; } }\n';
    write(f, v1);
    const logs = [];
    const log = (line) => logs.push(line);

    await javaBuild.build({ projectRoot: root, file: f, jdk, log });
    await new Promise((r) => setTimeout(r, 25));
    write(f, v2);
    await javaBuild.build({ projectRoot: root, file: f, jdk, log });

    // 還原為 v1：應命中 CAS 快取
    logs.length = 0;
    await new Promise((r) => setTimeout(r, 25));
    write(f, v1);
    await javaBuild.build({ projectRoot: root, file: f, jdk, log });
    assert.ok(logs.some((l) => l.includes('CAS')), `應該命中編譯快取，實際日誌：${logs.join('\n')}`);
  } finally {
    javacd.stopAll();
    javaBuild._resetTrackers();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('自動 -proc:none 偵測：區分一般 JAR 與含 Processor 服務的 JAR', { skip: !JDK_HOME }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'java-proc-'));
  try {
    const jarExe = jdks.exe(JDK_HOME, 'jar');
    // 一般 JAR
    const plainDir = path.join(dir, 'plain');
    write(path.join(plainDir, 'a', 'B.txt'), 'hello');
    const plainJar = path.join(dir, 'plain.jar');
    execFileSync(jarExe, ['cf', plainJar, '-C', plainDir, '.']);
    assert.equal(javaBuild.hasAnnotationProcessors([plainJar]), false);

    // 含 annotation processor service 的 JAR
    const procDir = path.join(dir, 'proc');
    write(path.join(procDir, 'META-INF', 'services', 'javax.annotation.processing.Processor'), 'demo.MyProcessor\n');
    const procJar = path.join(dir, 'proc.jar');
    execFileSync(jarExe, ['cf', procJar, '-C', procDir, '.']);
    assert.equal(javaBuild.hasAnnotationProcessors([plainJar, procJar]), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('javacd.compileDirect：直通協定（含中文、空白路徑、錯誤診斷、cpKey 切換）', { skip: !JDK_HOME }, async () => {
  const jdk = await jdks.inspect(JDK_HOME);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd direct '));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-direct-data-'));
  javacd.configure({ dir: data, disabled: false });
  try {
    const out1 = path.join(dir, 'out one');
    const out2 = path.join(dir, 'out two');
    fs.mkdirSync(out1, { recursive: true });
    fs.mkdirSync(out2, { recursive: true });
    const okSrc = path.join(dir, 'Ok.java');
    const badSrc = path.join(dir, 'Bad.java');
    write(okSrc, 'public class Ok { String s = "中文測試"; }\n');
    write(badSrc, 'public class Bad { int x = "錯誤"; }\n');

    let r = await javacd.compileDirect(jdk, { cpKey: `k1:${out1}`, args: ['-d', out1, '-encoding', 'UTF-8', okSrc] });
    assert.equal(r.code, 0, r.lines.join('\n'));
    assert.ok(fs.existsSync(path.join(out1, 'Ok.class')));

    r = await javacd.compileDirect(jdk, { cpKey: `k2:${out2}`, args: ['-d', out2, '-encoding', 'UTF-8', badSrc] });
    assert.equal(r.code, 1);
    const d = javaBuild.parseDiagnostics(r.lines.join('\n'));
    assert.equal(d.length, 1);
    assert.equal(d[0].line, 1);
    assert.match(r.lines.join('\n'), /"錯誤"/);
  } finally {
    javacd.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(data, { recursive: true, force: true });
  }
});
