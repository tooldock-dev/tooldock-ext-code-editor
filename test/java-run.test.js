'use strict';
// Java 執行與測試：專案設定檔、JDK 偵測、編譯、執行 main、JUnit、偵錯測試方法（用真的 JDK 8／21）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const props = require('../backend/java/props');
const jdks = require('../backend/java/jdks');
const { build, layout, sourceRootOf, reactorOf } = require('../backend/java/build');
const maven = require('../backend/java/maven');
const { JavaRunner, parseJUnitXml } = require('../backend/java/run');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const { HOMES, have } = require('./jdk-homes');
const hasMvn = (() => { try { execFileSync('mvn', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('專案設定檔：放在 .devloop，保留其他設定與註解，Windows 路徑正確跳脫', () => {
  const root = tmp('props-');
  write(path.join(root, '.devloop', 'devloop.properties'), '# devloop\nquiet=30\nmainClass=demo.App\n');
  const cfg = props.save(root, { javaHome: 'C:\\Program Files\\Java\\jdk1.8.0_392', vmOptions: '-Xmx512m -Dname="a b"', programArgs: '' });
  assert.strictEqual(cfg.javaHome, 'C:\\Program Files\\Java\\jdk1.8.0_392');
  const text = fs.readFileSync(path.join(root, '.devloop', 'devloop.properties'), 'utf8');
  assert.match(text, /^# devloop$/m);
  assert.match(text, /^quiet=30$/m);
  assert.match(text, /^javaHome=C:\\\\Program Files\\\\Java\\\\jdk1\.8\.0_392$/m);
  assert.strictEqual(props.load(root).vmOptions, '-Xmx512m -Dname="a b"');
  assert.deepStrictEqual(fs.readdirSync(root), ['.devloop']);
  assert.match(fs.readFileSync(path.join(root, '.devloop', '.gitignore'), 'utf8'), /^run\/$/m);
  // 清空就刪掉那一行
  props.save(root, { javaHome: '' });
  assert.doesNotMatch(fs.readFileSync(path.join(root, '.devloop', 'devloop.properties'), 'utf8'), /javaHome/);
  assert.match(fs.readFileSync(path.join(root, '.devloop', 'devloop.properties'), 'utf8'), /mainClass=demo\.App/);
});

test('Maven：PATH 沒有 mvn 時找 MAVEN_HOME 等位置；mvnw 優先', () => {
  const root = tmp('mvn-');
  const mvnHome = path.join(root, 'apache-maven');
  const bin = process.platform === 'win32' ? 'mvn.cmd' : 'mvn';
  write(path.join(mvnHome, 'bin', bin), '');
  const proj = path.join(root, 'proj');
  write(path.join(proj, 'pom.xml'), '<project/>');
  assert.strictEqual(maven.mavenCommand(proj, { PATH: '', MAVEN_HOME: mvnHome }).cmd, path.join(mvnHome, 'bin', bin));
  const w = path.join(proj, process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw');
  write(w, '');
  assert.strictEqual(maven.mavenCommand(proj, { PATH: '', MAVEN_HOME: mvnHome }).cmd, w);
});

test('Maven：多模組專案找最上層的 pom（中間資料夾可以沒有 pom）', () => {
  const root = tmp('reactor-');
  write(path.join(root, 'pom.xml'), '<project><modules><module>libs/api</module><module>samples</module><!-- <module>old</module> --></modules></project>');
  write(path.join(root, 'libs', 'api', 'pom.xml'), '<project/>');
  write(path.join(root, 'samples', 'pom.xml'), '<project><modules><module>job</module></modules></project>');
  write(path.join(root, 'samples', 'job', 'pom.xml'), '<project/>');
  write(path.join(root, 'old', 'pom.xml'), '<project/>');
  const R = path.resolve(root);
  assert.strictEqual(reactorOf(path.join(root, 'samples', 'job')), R);
  assert.strictEqual(reactorOf(path.join(root, 'libs', 'api')), R);
  assert.strictEqual(reactorOf(path.join(root, 'old')), path.join(R, 'old'));
  assert.strictEqual(reactorOf(root), R);
});

test('Maven：pom 的 sourceDirectory（父 pom 繼承、屬性、build-helper）與資源資料夾', () => {
  const root = tmp('srcdir-');
  write(path.join(root, 'pom.xml'), `<project><artifactId>top</artifactId><packaging>pom</packaging>
    <properties><shared.dir>src/common</shared.dir></properties>
    <modules><module>mods/core</module><module>samples</module></modules>
    <build><pluginManagement><plugins><plugin><artifactId>build-helper-maven-plugin</artifactId>
      <executions><execution><goals><goal>add-source</goal></goals><configuration><sources><source>nope</source></sources></configuration></execution></executions>
    </plugin></plugins></pluginManagement></build></project>`);
  write(path.join(root, 'mods', 'core', 'pom.xml'), `<project><parent><artifactId>top</artifactId><relativePath>../../pom.xml</relativePath></parent>
    <artifactId>core</artifactId>
    <build>
      <sourceDirectory>\${project.basedir}/../../src/core</sourceDirectory>
      <!-- <sourceDirectory>old</sourceDirectory> -->
      <resources><resource><directory>\${basedir}/../../src/core</directory></resource></resources>
      <plugins><plugin><groupId>org.codehaus.mojo</groupId><artifactId>build-helper-maven-plugin</artifactId>
        <executions><execution><id>a</id><phase>generate-sources</phase><goals><goal>add-source</goal></goals>
          <configuration><sources><source>\${project.basedir}/../../\${shared.dir}</source></sources></configuration></execution>
        <execution><id>b</id><goals><goal>add-test-source</goal></goals><configuration><sources><source>\${project.basedir}/../../test</source></sources></configuration></execution>
        </executions></plugin></plugins>
    </build>
    <profiles><profile><build><sourceDirectory>profile-only</sourceDirectory></build></profile></profiles></project>`);
  write(path.join(root, 'samples', 'pom.xml'), `<project><parent><artifactId>top</artifactId></parent><artifactId>samples</artifactId>
    <modules><module>job</module></modules><build><sourceDirectory>\${project.basedir}/src</sourceDirectory></build></project>`);
  write(path.join(root, 'samples', 'job', 'pom.xml'), '<project><parent><artifactId>samples</artifactId></parent><artifactId>job</artifactId></project>');
  for (const f of ['src/core/a/Core.java', 'src/core/a/page.html', 'src/common/c/Util.java', 'test/t/CoreTest.java', 'samples/job/src/demo/Job.java']) write(path.join(root, f), f.endsWith('.java') ? `package ${f.split('/').slice(-2, -1)[0]};` : 'x');
  const R = path.resolve(root);
  const rel = (l) => ({ root: path.relative(R, l.root), sources: l.sources.map((d) => path.relative(R, d)), testSources: l.testSources.map((d) => path.relative(R, d)), resources: l.resources.map((d) => path.relative(R, d)) });

  // 子模組用 ../../src/core，檔案往上只找得到最上層的彙總 pom，要對應回 mods/core
  for (const f of ['src/core/a/Core.java', 'src/common/c/Util.java', 'test/t/CoreTest.java']) {
    assert.deepStrictEqual(rel(layout(root, path.join(root, f))), {
      root: path.join('mods', 'core'),
      sources: [path.join('src', 'core'), path.join('src', 'common')],
      testSources: ['test'],
      resources: [path.join('src', 'core')],
    }, f);
  }
  // sourceDirectory 從父 pom 繼承，${project.basedir} 是子模組自己
  assert.deepStrictEqual(rel(layout(root, path.join(root, 'samples/job/src/demo/Job.java'))), {
    root: path.join('samples', 'job'), sources: [path.join('samples', 'job', 'src')], testSources: [], resources: [],
  });
});

test('macOS：/usr（/usr/bin/java 轉接程式）換成真正的 JDK', { skip: process.platform !== 'darwin' || !fs.existsSync('/usr/libexec/java_home') }, () => {
  for (const p of ['/usr', '/usr/bin', '/usr/bin/java']) {
    const h = jdks.normalizeHome(p);
    assert.notStrictEqual(h, '/usr');
    assert.ok(fs.existsSync(path.join(h, 'bin', 'javac')), h);
  }
});

test('properties 解析：跳脫、續行、冒號', () => {
  assert.deepStrictEqual(props.parse('a=1\nb : x\\\n  y\nc\\ d=\\u4e2d\n! note\n'), { a: '1', b: 'xy', 'c d': '中' });
});

test('命令列參數與環境變數', () => {
  assert.deepStrictEqual(props.splitArgs('-Xmx1g  -Dx="a b" \'c d\' e'), ['-Xmx1g', '-Dx=a b', 'c d', 'e']);
  assert.deepStrictEqual(props.parseEnv('A=1;B = x=y\nC='), { A: '1', B: 'x=y', C: '' });
});

test('JUnit XML 報表', () => {
  const r = parseJUnitXml(`<testsuite><testcase name="ok()" classname="a.T" time="0.01"/>
<testcase name="bad()" classname="a.T" time="0.2"><failure message="expected: &lt;1&gt; but was: &lt;2&gt;" type="AssertionFailedError">trace
</failure></testcase><testcase name="skip()" classname="a.T"><skipped message="off"/></testcase></testsuite>`);
  assert.deepStrictEqual(r.map((t) => [t.name, t.status]), [['ok()', 'passed'], ['bad()', 'failed'], ['skip()', 'skipped']]);
  assert.strictEqual(r[1].message, 'expected: <1> but was: <2>');
  assert.strictEqual(r[1].detail, 'trace');
});

test('JDK 偵測與路徑正規化', { skip: !have(21) && !have(8) }, async () => {
  const list = await jdks.discover();
  for (const v of [21, 8]) if (have(v)) assert.ok(list.some((j) => j.feature === v && j.javac), `找到 JDK ${v}`);
  assert.strictEqual(jdks.feature('1.8.0_392'), 8);
  assert.strictEqual(jdks.feature('21.0.2'), 21);
  if (have(8)) {
    const j = await jdks.inspect(path.join(HOMES[8], 'jre', 'bin', 'java'));
    assert.strictEqual(j.home, HOMES[8]);
    assert.strictEqual(j.feature, 8);
  }
  const bad = await jdks.discover(['/no/such/jdk']);
  assert.ok(bad.find((j) => j.missing && j.custom));
});

test('原始碼資料夾由 package 推算', () => {
  const root = tmp('sr-');
  write(path.join(root, 'code', 'a', 'b', 'X.java'), 'package a.b; class X {}');
  assert.strictEqual(sourceRootOf(path.join(root, 'code', 'a', 'b', 'X.java')), path.join(root, 'code'));
  const lay = layout(root, path.join(root, 'code', 'a', 'b', 'X.java'));
  assert.strictEqual(lay.kind, 'plain');
  assert.deepStrictEqual(lay.sources, [path.join(root, 'code')]);
  assert.strictEqual(lay.out, path.join(root, '.devloop', 'run', 'classes'));
});

/** 一般專案：src/ 主程式（Java 8 語法），test/ 測試 */
function plainProject() {
  const root = tmp('plain-');
  write(path.join(root, 'src', 'demo', 'Calc.java'), `package demo;

public class Calc {
    public static int add(int a, int b) { return a + b; }
    public static String greet(String n) { return "哈囉 " + n; }
}
`);
  write(path.join(root, 'src', 'demo', 'Main.java'), `package demo;

public class Main {
    public static void main(String[] args) throws Exception {
        System.out.println(Calc.greet(args.length > 0 ? args[0] : "world") + " java=" + System.getProperty("java.specification.version") + " x=" + System.getProperty("x"));
        java.io.BufferedReader in = new java.io.BufferedReader(new java.io.InputStreamReader(System.in, "UTF-8"));
        System.out.println("輸入：" + in.readLine());
    }
}
`);
  write(path.join(root, 'src', 'demo', 'res.txt'), 'x');
  write(path.join(root, 'test', 'demo', 'CalcTest.java'), `package demo;

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class CalcTest {
    @Test
    void adds() {
        int sum = Calc.add(2, 3);
        assertEquals(5, sum);
    }

    @Test
    void broken() {
        assertEquals(6, Calc.add(2, 3), "故意失敗");
    }
}
`);
  return root;
}

function collect(runner, runId) {
  const out = [];
  const results = [];
  let diagnostics = null;
  runner.on('output', (e) => { if (e.runId === runId()) out.push(e.text); });
  runner.on('tests', (e) => { if (e.runId === runId()) results.push(...e.results); });
  runner.on('diagnostics', (e) => { if (e.runId === runId()) diagnostics = e.diagnostics; });
  const done = new Promise((resolve) => runner.on('run', (e) => {
    if (e.runId === runId() && (e.state === 'exited' || e.state === 'failed')) resolve(e);
  }));
  return { text: () => out.join(''), results, done, diagnostics: () => diagnostics };
}

for (const v of [8, 21]) {
  test(`一般專案 JDK ${v}：執行 main（參數、VM 選項、主控台輸入）、JUnit、編譯錯誤`, { skip: !have(v), timeout: 120000 }, async () => {
    const root = plainProject();
    props.save(root, { javaHome: HOMES[v], vmOptions: '-Dx=yes', programArgs: '"小明 同學"' });
    const runner = new JavaRunner({ resolveJdk: async (r) => jdks.inspect(props.load(r).javaHome) });
    let id = 0;
    const c = collect(runner, () => id);
    const info = await runner.start({ root, file: path.join(root, 'src', 'demo', 'Main.java'), kind: 'main', className: 'demo.Main' });
    id = info.runId;
    // 等程式跑起來再輸入
    for (let i = 0; i < 200 && !/哈囉/.test(c.text()); i++) await new Promise((r) => setTimeout(r, 50));
    runner.input(id, '你好\n');
    const end = await c.done;
    assert.strictEqual(end.exitCode, 0, c.text());
    assert.match(c.text(), new RegExp(`哈囉 小明 同學 java=${v === 8 ? '1.8' : '21'} x=yes`));
    assert.match(c.text(), /輸入：你好/);
    assert.ok(fs.existsSync(path.join(root, '.devloop', 'run', 'classes', 'demo', 'Main.class')));
    assert.ok(fs.existsSync(path.join(root, '.devloop', 'run', 'classes', 'demo', 'res.txt')) === false); // src/ 不是資源資料夾

    // JUnit：一個通過、一個失敗
    const r2 = new JavaRunner({ resolveJdk: async () => jdks.inspect(HOMES[v]) });
    let id2 = 0;
    const c2 = collect(r2, () => id2);
    id2 = (await r2.start({ root, file: path.join(root, 'test', 'demo', 'CalcTest.java'), kind: 'test', className: 'demo.CalcTest' })).runId;
    const end2 = await c2.done;
    assert.deepStrictEqual(c2.results.map((t) => [t.name, t.status]).sort(), [['adds()', 'passed'], ['broken()', 'failed']], c2.text());
    assert.match(c2.results.find((t) => t.status === 'failed').message, /故意失敗/);
    assert.deepStrictEqual(end2.tests, { total: 2, failed: 1, skipped: 0 });

    // 只跑一個方法
    const r3 = new JavaRunner({ resolveJdk: async () => jdks.inspect(HOMES[v]) });
    let id3 = 0;
    const c3 = collect(r3, () => id3);
    id3 = (await r3.start({ root, file: path.join(root, 'test', 'demo', 'CalcTest.java'), kind: 'test', className: 'demo.CalcTest', method: 'adds' })).runId;
    const end3 = await c3.done;
    assert.strictEqual(end3.exitCode, 0);
    assert.deepStrictEqual(c3.results.map((t) => t.status), ['passed']);

    // 編譯錯誤：回報檔案與行號，不執行
    const calc = path.join(root, 'src', 'demo', 'Calc.java');
    fs.writeFileSync(calc, fs.readFileSync(calc, 'utf8').replace('return a + b;', 'return a + ;'));
    const r4 = new JavaRunner({ resolveJdk: async () => jdks.inspect(HOMES[v]) });
    let id4 = 0;
    const c4 = collect(r4, () => id4);
    id4 = (await r4.start({ root, file: path.join(root, 'src', 'demo', 'Main.java'), kind: 'main', className: 'demo.Main' })).runId;
    const end4 = await c4.done;
    assert.strictEqual(end4.state, 'failed');
    assert.ok(c4.diagnostics().some((d) => d.file === calc && d.line === 4), JSON.stringify(c4.diagnostics()));
  });
}

test('偵錯 JUnit 測試方法：停在中斷點、看變數、繼續到結束', { skip: !have(21), timeout: 120000 }, async () => {
  const root = plainProject();
  const runner = new JavaRunner({ resolveJdk: async () => jdks.inspect(HOMES[21]) });
  const file = path.join(root, 'test', 'demo', 'CalcTest.java');
  await runner.setBreakpoints(file, [10]);
  let id = 0;
  const c = collect(runner, () => id);
  const stopped = new Promise((resolve) => runner.on('debug', (e) => { if (e.type === 'stopped') resolve(e); }));
  id = (await runner.start({ root, file, kind: 'test', className: 'demo.CalcTest', method: 'adds', debug: true })).runId;
  const s = await stopped;
  assert.strictEqual(s.frames[0].line, 10);
  assert.strictEqual(s.frames[0].file, file);
  const vars = await runner.debug(id, 'variables', { handle: s.frames[0].handle });
  assert.strictEqual(vars.find((x) => x.name === 'sum').value, '5');
  await runner.debug(id, 'resume');
  const end = await c.done;
  assert.strictEqual(end.exitCode, 0);
  assert.deepStrictEqual(c.results.map((t) => t.status), ['passed']);
});

test('Maven 專案：mvn 取得相依套件一次（快取），javac 編譯到 target/，跑 JUnit 5', { skip: !hasMvn || !have(21), timeout: 300000 }, async () => {
  const root = tmp('mvn-');
  write(path.join(root, 'pom.xml'), `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>demo</groupId><artifactId>m</artifactId><version>1</version>
  <properties><maven.compiler.release>17</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
  <dependencies>
    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.4</version><scope>test</scope></dependency>
  </dependencies>
</project>
`);
  write(path.join(root, 'src', 'main', 'java', 'm', 'Box.java'), 'package m;\npublic record Box(int v) { public int twice() { return v * 2; } }\n');
  write(path.join(root, 'src', 'main', 'resources', 'app.txt'), 'hi');
  write(path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), 'package m;\nimport org.junit.jupiter.api.Test;\nimport static org.junit.jupiter.api.Assertions.*;\nclass BoxTest {\n  @Test void twice() { assertEquals(4, new Box(2).twice()); }\n}\n');
  const jdk = await jdks.inspect(HOMES[21]);
  const lay = layout(root, path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'));
  assert.strictEqual(maven.status(lay).ready, false);
  await assert.rejects(build({ projectRoot: root, file: path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), jdk, tests: true }), /同步相依套件/);
  const deps = await maven.sync(lay, jdk);
  assert.deepStrictEqual(maven.status(lay), { ready: true, deps });
  const lines = [];
  const b = await build({ projectRoot: root, file: path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), jdk, tests: true, deps, log: (l) => lines.push(l) });
  assert.strictEqual(b.layout.kind, 'maven');
  assert.ok(b.deps.some((d) => /junit-jupiter-api/.test(d)));
  assert.ok(fs.existsSync(path.join(root, 'target', 'classes', 'm', 'Box.class')));
  assert.ok(fs.existsSync(path.join(root, 'target', 'classes', 'app.txt')));
  assert.ok(fs.existsSync(path.join(root, 'target', 'test-classes', 'm', 'BoxTest.class')));
  assert.ok(fs.existsSync(path.join(root, '.devloop', 'run', 'test.cp')));
  // 第二次：不編譯
  const lines2 = [];
  const b2 = await build({ projectRoot: root, file: path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), jdk, tests: true, deps, log: (l) => lines2.push(l) });
  assert.strictEqual(b2.compiled, 0);
  assert.ok(!lines2.some((l) => /Maven/.test(l)), lines2.join('\n'));
  // 只改了 Box 方法體（ABI 未變）：只重新編譯 Box（1 檔）
  await new Promise((r) => setTimeout(r, 20));
  write(path.join(root, 'src', 'main', 'java', 'm', 'Box.java'), 'package m;\npublic record Box(int v) { public int twice() { return v + v; } }\n');
  const b3 = await build({ projectRoot: root, file: path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), jdk, tests: true, deps });
  assert.strictEqual(b3.compiled, 1);

  // 改了 Box 公開 ABI（新增方法）：Box 與用到它的 BoxTest 都重新編譯（2 檔）
  await new Promise((r) => setTimeout(r, 20));
  write(path.join(root, 'src', 'main', 'java', 'm', 'Box.java'), 'package m;\npublic record Box(int v) { public int twice() { return v + v; } public int triple() { return v * 3; } }\n');
  const b4 = await build({ projectRoot: root, file: path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), jdk, tests: true, deps });
  assert.strictEqual(b4.compiled, 2);

  // 執行：classpath 已同步，不會另外啟動 Maven 同步工作
  const runner = new JavaRunner({ resolveJdk: async () => jdk });
  const kinds = [];
  runner.on('run', (e) => kinds.push(e.kind));
  let id = 0;
  const c = collect(runner, () => id);
  id = (await runner.start({ root, file: path.join(root, 'src', 'test', 'java', 'm', 'BoxTest.java'), kind: 'test', className: 'm.BoxTest' })).runId;
  const end = await c.done;
  assert.strictEqual(end.exitCode, 0, c.text());
  assert.deepStrictEqual(c.results.map((t) => [t.name, t.status]), [['twice()', 'passed']]);
  assert.ok(!kinds.includes('maven'));
});

/** 這台電腦上的任何一個 JDK（有 javac） */
async function anyJdk() {
  for (const v of [21, 8]) if (have(v)) return jdks.inspect(HOMES[v]);
  return (await jdks.discover([])).find((j) => j.javac && !j.missing) || null;
}

/** 假的 mvnw：照 -Dmdep.outputFile 寫出空的 classpath；FAKE_MVN_SLEEP 秒後才完成，FAKE_MVN_FAIL 時失敗 */
function fakeMavenProject() {
  const root = tmp('fakemvn-');
  write(path.join(root, 'pom.xml'), '<project><modelVersion>4.0.0</modelVersion><groupId>d</groupId><artifactId>d</artifactId><version>1</version></project>\n');
  write(path.join(root, 'mvnw'), `#!/bin/sh
echo "fake mvn $*"
echo x >> "$(dirname "$0")/mvn-calls"
sleep "\${FAKE_MVN_SLEEP:-0}"
[ -n "$FAKE_MVN_FAIL" ] && { echo "boom" >&2; exit 1; }
for a in "$@"; do case "$a" in -Dmdep.outputFile=*) printf '' > "\${a#-Dmdep.outputFile=}";; esac; done
`);
  fs.chmodSync(path.join(root, 'mvnw'), 0o755);
  write(path.join(root, 'src', 'main', 'java', 'd', 'App.java'), 'package d;\npublic class App { public static void main(String[] a) { System.out.println("app ok"); } }\n');
  return root;
}

test('Maven 同步是獨立的工作：執行時才等它、同時執行只跑一次 mvn、停止執行不會停掉同步', { skip: process.platform === 'win32', timeout: 120000 }, async (t) => {
  const jdk = await anyJdk();
  if (!jdk) { t.skip('沒有 JDK'); return; }
  const root = fakeMavenProject();
  const file = path.join(root, 'src', 'main', 'java', 'd', 'App.java');
  const calls = () => { try { return fs.readFileSync(path.join(root, 'mvn-calls'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  process.env.FAKE_MVN_SLEEP = '1';
  try {
    const runner = new JavaRunner({ resolveJdk: async () => jdk });
    const runs = new Map();
    const out = new Map();
    runner.on('run', (e) => runs.set(e.runId, e));
    runner.on('output', (e) => out.set(e.runId, (out.get(e.runId) || '') + e.text));
    const ended = (id) => new Promise((resolve) => {
      const f = (e) => { if (e.runId === id && ['exited', 'failed'].includes(e.state)) { runner.off('run', f); resolve(e); } };
      runner.on('run', f);
    });
    // 兩個執行同時開始，第三個馬上停止
    const a = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    const b = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    const c = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    const [ea, eb] = [ended(a.runId), ended(b.runId)];
    for (let i = 0; i < 100 && runs.get(c.runId).state !== 'waiting'; i++) await new Promise((r) => setTimeout(r, 20));
    await runner.stop(c.runId);
    assert.strictEqual(runs.get(c.runId).state, 'exited');
    const [ra, rb] = [await ea, await eb];
    assert.strictEqual(ra.exitCode, 0, out.get(a.runId));
    assert.strictEqual(rb.exitCode, 0, out.get(b.runId));
    assert.match(out.get(a.runId), /app ok/);
    assert.doesNotMatch(out.get(a.runId), /fake mvn/, 'mvn 的輸出不混在執行的主控台');
    const jobs = [...runs.values()].filter((r) => r.kind === 'maven');
    assert.strictEqual(jobs.length, 1);
    assert.strictEqual(jobs[0].exitCode, 0);
    assert.match(out.get(jobs[0].runId), /fake mvn .*dependency:build-classpath/);
    assert.strictEqual(calls(), 1);
    // 再執行：classpath 已同步，不跑 mvn
    const d = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    assert.strictEqual((await ended(d.runId)).exitCode, 0);
    assert.strictEqual(calls(), 1);
    // pom.xml 改了：再同步一次
    fs.appendFileSync(path.join(root, 'pom.xml'), '<!-- x -->\n');
    const e = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    assert.strictEqual((await ended(e.runId)).exitCode, 0);
    assert.strictEqual(calls(), 2);
    // 手動同步；停止同步時，等它的執行失敗並說明
    process.env.FAKE_MVN_SLEEP = '30';
    const job = await runner.syncMaven({ root });
    assert.strictEqual(job.kind, 'maven');
    assert.strictEqual((await runner.syncMaven({ root })).runId, job.runId, '同一個模組只有一個同步工作');
    fs.appendFileSync(path.join(root, 'pom.xml'), '<!-- y -->\n');
    const f = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    const ef = ended(f.runId);
    for (let i = 0; i < 100 && runs.get(f.runId).state !== 'waiting'; i++) await new Promise((r) => setTimeout(r, 20));
    // 等 mvnw 真的在跑（sleep 子程序握著輸出管線）再停止
    for (let i = 0; i < 200 && !/fake mvn/.test(out.get(job.runId) || ''); i++) await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    await runner.stop(job.runId);
    const rf = await ef;
    assert.ok(Date.now() - t0 < 5000, `停止同步要連 mvn 的子程序一起結束（花了 ${Date.now() - t0} ms）`);
    assert.strictEqual(rf.state, 'failed');
    assert.match(rf.error, /同步已停止/);
    // 同步失敗
    process.env.FAKE_MVN_SLEEP = '0';
    process.env.FAKE_MVN_FAIL = '1';
    const g = await runner.start({ root, file, kind: 'main', className: 'd.App' });
    const rg = await ended(g.runId);
    assert.strictEqual(rg.state, 'failed');
    assert.match(rg.error, /同步失敗/);
    runner.dispose();
  } finally {
    delete process.env.FAKE_MVN_SLEEP;
    delete process.env.FAKE_MVN_FAIL;
  }
});

test('換 JDK（21 → 8）時全部重新編譯，舊版 JVM 才讀得了', { skip: !have(21) || !have(8), timeout: 120000 }, async () => {
  const root = plainProject();
  const file = path.join(root, 'src', 'demo', 'Main.java');
  const b1 = await build({ projectRoot: root, file, jdk: await jdks.inspect(HOMES[21]) });
  assert.ok(b1.compiled > 0);
  const major = () => fs.readFileSync(path.join(root, '.devloop', 'run', 'classes', 'demo', 'Main.class')).readUInt16BE(6);
  assert.strictEqual(major(), 65);
  const lines = [];
  const b2 = await build({ projectRoot: root, file, jdk: await jdks.inspect(HOMES[8]), log: (l) => lines.push(l) });
  assert.ok(b2.compiled > 0, lines.join('\n'));
  assert.ok(lines.some((l) => /JDK 或編譯設定改變/.test(l)));
  assert.strictEqual(major(), 52);
  const b3 = await build({ projectRoot: root, file, jdk: await jdks.inspect(HOMES[8]) });
  assert.strictEqual(b3.compiled, 0);
});
