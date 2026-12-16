'use strict';
// 常駐 javac 與啟動加速參數（用真的 JDK 8／21）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jdks = require('../backend/java/jdks');
const javacd = require('../backend/java/javacd');
const { parseDiagnostics, forkJvmArgs } = require('../backend/java/build');
const { fastStartOpts } = require('../backend/java/run');

const { HOMES, have } = require('./jdk-homes');
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const argLine = (a) => `"${String(a).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

test.after(() => javacd.stopAll());

for (const v of [21, 8]) {
  test(`常駐 javac（JDK ${v}）：編譯、錯誤格式、classpath 改變、含空白的路徑`, { skip: !have(v) }, async () => {
    const jdk = await jdks.inspect(HOMES[v]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd test '));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-data-'));
    javacd.configure({ dir: data, disabled: false });
    try {
      write(path.join(dir, 'lib', 'p', 'Lib.java'), 'package p; public class Lib { public static int one() { return 1; } }');
      write(path.join(dir, 'src', 'a', 'A.java'), 'package a; public class A { int x = p.Lib.one(); }');
      write(path.join(dir, 'src', 'a', 'Bad.java'), 'package a; public class Bad { int x = "中文"; }');
      // JDK 8 的 javac 要求 -d 的資料夾已經存在（build.js 會先建立）
      for (const d of ['out lib', 'out']) fs.mkdirSync(path.join(dir, d), { recursive: true });
      const args = (name, list) => { const f = path.join(dir, `${name}.args`); fs.writeFileSync(f, list.map(argLine).join('\n')); return f; };
      // 先編譯 lib
      let r = await javacd.compile(jdk, args('lib', ['-d', path.join(dir, 'out lib'), '-encoding', 'UTF-8', path.join(dir, 'lib', 'p', 'Lib.java')]));
      assert.strictEqual(r.code, 0, r.lines.join('\n'));
      // 同一個檔案管理器、沒有 lib 的 classpath：找不到 p.Lib
      r = await javacd.compile(jdk, args('a1', ['-d', path.join(dir, 'out'), '-encoding', 'UTF-8', '-cp', path.join(dir, 'out'), path.join(dir, 'src', 'a', 'A.java')]));
      assert.strictEqual(r.code, 1);
      // classpath 改變（JDK 8 的檔案管理器會記住舊的 classpath，必須換一個）
      r = await javacd.compile(jdk, args('a2', ['-d', path.join(dir, 'out'), '-encoding', 'UTF-8', '-cp', path.join(dir, 'out lib'), path.join(dir, 'src', 'a', 'A.java')]));
      assert.strictEqual(r.code, 0, r.lines.join('\n'));
      assert.ok(fs.existsSync(path.join(dir, 'out', 'a', 'A.class')));
      // 錯誤：和命令列 javac 相同的格式，可以解析出檔案與行號（中文也正確）
      r = await javacd.compile(jdk, args('bad', ['-d', path.join(dir, 'out'), '-encoding', 'UTF-8', path.join(dir, 'src', 'a', 'Bad.java')]));
      assert.strictEqual(r.code, 1);
      const d = parseDiagnostics(r.lines.join('\n'));
      assert.strictEqual(d.length, 1);
      assert.strictEqual(d[0].file, path.join(dir, 'src', 'a', 'Bad.java'));
      assert.strictEqual(d[0].line, 1);
      assert.match(r.lines.join('\n'), /"中文"/);
      // 參數錯誤不會讓常駐程序結束
      r = await javacd.compile(jdk, args('opt', ['--no-such-option', path.join(dir, 'src', 'a', 'A.java')]));
      assert.strictEqual(r.code, 1);
      r = await javacd.compile(jdk, args('a3', ['-d', path.join(dir, 'out'), '-cp', path.join(dir, 'out lib'), path.join(dir, 'src', 'a', 'A.java')]));
      assert.strictEqual(r.code, 0);
    } finally {
      javacd.stopAll();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
}

test('常駐 javac：程序被結束時丟出 daemon 錯誤（呼叫端改用一般 javac），下一次重新啟動', { skip: !have(21) }, async () => {
  const jdk = await jdks.inspect(HOMES[21]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-kill-'));
  javacd.configure({ disabled: false });
  try {
    write(path.join(dir, 'A.java'), 'public class A {}');
    const f = path.join(dir, 'args');
    fs.writeFileSync(f, ['-d', dir, path.join(dir, 'A.java')].map(argLine).join('\n'));
    assert.strictEqual((await javacd.compile(jdk, f)).code, 0);
    const d = javacd._daemons.get(jdk.home);
    d.child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual((await javacd.compile(jdk, f)).code, 0, '重新啟動');
    // 停用時一律丟出 daemon 錯誤
    javacd.configure({ disabled: true });
    await assert.rejects(javacd.compile(jdk, f), (e) => e.daemon === true);
  } finally {
    javacd.configure({ disabled: false });
    javacd.stopAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('常駐 javac 與另開 javac 的 JVM 參數：HotSpot 19 以上用 AppCDS，OpenJ9 用共用類別快取', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-args-'));
  try {
    const noJar = javacd.daemonArgs({ feature: 21, openj9: false }, dir);
    assert.ok(!noJar.some((a) => a.includes('SharedArchive')), '沒有 jar 時不用 AppCDS');
    assert.deepStrictEqual(noJar.slice(-3), ['-cp', dir, 'JavacServer']);
    fs.writeFileSync(path.join(dir, 'javacd.jar'), '');
    const hs = javacd.daemonArgs({ feature: 21, openj9: false }, dir);
    assert.ok(hs.includes('-XX:+AutoCreateSharedArchive'));
    assert.ok(hs.includes(`-XX:SharedArchiveFile=${path.join(dir, 'javacd.jsa')}`));
    assert.ok(hs.includes('-Xlog:disable') && hs.includes('-Xlog:all=warning:stderr'), 'JVM 的訊息不寫到 stdout');
    assert.ok(hs.includes('-XX:+UseSerialGC'));
    assert.ok(!hs.includes('-XX:TieredStopAtLevel=1'), '常駐時保留 C2');
    assert.deepStrictEqual(hs.slice(-3), ['-cp', path.join(dir, 'javacd.jar'), 'JavacServer']);
    assert.ok(!javacd.daemonArgs({ feature: 17, openj9: false }, dir).some((a) => a.includes('SharedArchive')), 'JDK 17 沒有 AutoCreateSharedArchive');
    assert.ok(!javacd.daemonArgs({ feature: 8, openj9: false }, dir).some((a) => a.startsWith('-Xlog')), 'JDK 8 沒有 -Xlog');
    const j9 = javacd.daemonArgs({ feature: 21, openj9: true }, dir);
    assert.ok(j9.some((a) => a.startsWith('-Xshareclasses:name=tooldock-javacd,') && a.endsWith(',nonfatal')));
    assert.ok(j9.includes('-Xquickstart'));
    assert.ok(!j9.some((a) => a.startsWith('-XX:')), 'OpenJ9 不加 HotSpot 的參數');
    assert.deepStrictEqual(forkJvmArgs({ openj9: false }), ['-J-XX:TieredStopAtLevel=1', '-J-XX:+UseSerialGC']);
    assert.deepStrictEqual(forkJvmArgs({ openj9: true }), ['-J-Xshareclasses:name=tooldock-javac,nonfatal', '-J-Xquickstart']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const v of [21, 8]) {
  test(`常駐 javac 的啟動加速（JDK ${v}）：結束後留下封存檔或類別快取，再啟動照常編譯；另開 javac 加上參數也能編譯`, { skip: !have(v) }, async () => {
    const jdk = await jdks.inspect(HOMES[v]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-cds-'));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'javacd-cds-data-'));
    javacd.configure({ dir: data, disabled: false });
    try {
      write(path.join(dir, 'A.java'), 'public class A { java.util.List<String> x = new java.util.ArrayList<>(); }');
      const f = path.join(dir, 'args');
      fs.writeFileSync(f, ['-d', dir, path.join(dir, 'A.java')].map(argLine).join('\n'));
      assert.strictEqual((await javacd.compile(jdk, f)).code, 0);
      const child = javacd._daemons.get(jdk.home).child;
      // 閒置的常駐 javac 不讓 Node 保持存活：等它結束時自己保持事件迴圈
      const keep = setInterval(() => {}, 1000);
      const exited = new Promise((r) => child.once('exit', r));
      javacd.stopAll();
      await exited;
      clearInterval(keep);
      const files = [];
      const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
      walk(data);
      if (jdk.openj9) assert.ok(files.some((p) => p.includes('j9cache')), `OpenJ9 的共用類別快取：${files.join(', ')}`);
      else if (jdk.feature >= 19) assert.ok(files.some((p) => p.endsWith('javacd.jsa')), `AppCDS 封存檔：${files.join(', ')}`);
      fs.rmSync(path.join(dir, 'A.class'), { force: true });
      assert.strictEqual((await javacd.compile(jdk, f)).code, 0, '用封存檔／快取再啟動');
      assert.ok(fs.existsSync(path.join(dir, 'A.class')));
      // 另開 javac
      fs.rmSync(path.join(dir, 'A.class'), { force: true });
      const { execFileSync } = require('child_process');
      execFileSync(jdks.exe(jdk.home, 'javac'), [...forkJvmArgs(jdk), `@${f}`], { stdio: 'pipe' });
      assert.ok(fs.existsSync(path.join(dir, 'A.class')), '另開 javac');
    } finally {
      javacd.stopAll();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
}

test('啟動加速參數：預設加上 C1 與 Serial GC，使用者指定時不加，可以關閉', () => {
  assert.deepStrictEqual(fastStartOpts([], {}), ['-XX:TieredStopAtLevel=1', '-XX:+UseSerialGC']);
  assert.deepStrictEqual(fastStartOpts(['-XX:+UseG1GC'], {}), ['-XX:TieredStopAtLevel=1']);
  assert.deepStrictEqual(fastStartOpts(['-XX:TieredStopAtLevel=4', '-XX:+UseZGC'], {}), []);
  assert.deepStrictEqual(fastStartOpts([], { fastStart: 'false' }), []);
  assert.deepStrictEqual(fastStartOpts([], { fastStart: 'true' }), ['-XX:TieredStopAtLevel=1', '-XX:+UseSerialGC']);
});
