'use strict';
// Java 偵錯器：用真的 JVM（JDK 21、JDK 8）測試中斷點、變數、物件展開、集合、步進、執行到游標
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Jdwp } = require('../backend/java/jdwp');
const { Debugger, classNameOf } = require('../backend/java/debugger');

const SRC = `package demo;

import java.util.*;

public class App {
    enum Color { RED, GREEN }
    static int counter = 7;
    private final String name;
    private final List<String> tags = new ArrayList<>();
    private final Map<String, Integer> scores = new HashMap<>();
    private Color color = Color.GREEN;
    private Integer boxed = 42;

    App(String name) { this.name = name; }

    int work(int n) {
        int total = 0;
        for (int i = 0; i < n; i++) {
            total += i;
        }
        return total;
    }

    public static void main(String[] args) {
        App app = new App("hello");
        app.tags.add("a");
        app.tags.add("b");
        app.scores.put("x", 1);
        int[] nums = {3, 1, 4};
        long big = 1234567890123L;
        int r = app.work(3);
        System.out.println("result " + r + " " + nums.length + " " + big);
    }
}
`;
const LINE = (s) => SRC.split('\n').findIndex((l) => l.includes(s)) + 1;

function jdks() {
  const out = [];
  for (const [label, dir] of [['JDK 21', '/usr/lib/jvm/java-21-openjdk-amd64'], ['JDK 8', '/usr/lib/jvm/java-8-openjdk-amd64']]) {
    const home = process.env[label === 'JDK 8' ? 'TEST_JDK8' : 'TEST_JDK21'] || dir;
    if (fs.existsSync(path.join(home, 'bin', 'javac'))) out.push([label, home]);
  }
  return out;
}

function waitFor(emitter, name, pred = () => true, ms = 15000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { emitter.removeListener(name, on); reject(new Error(`等不到 ${name}`)); }, ms);
    function on(e) { if (pred(e)) { clearTimeout(t); emitter.removeListener(name, on); resolve(e); } }
    emitter.on(name, on);
  });
}

test('classNameOf 讀 package 宣告', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-'));
  const f = path.join(dir, 'Foo.java');
  fs.writeFileSync(f, '/* x */\npackage a.b;\nclass Foo {}');
  assert.strictEqual(classNameOf(f), 'a.b.Foo');
  fs.writeFileSync(f, 'class Foo {}');
  assert.strictEqual(classNameOf(f), 'Foo');
});

for (const [label, home] of jdks()) {
  test(`偵錯 ${label}：中斷點、變數、物件、集合、步進`, { timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbg-'));
    const src = path.join(dir, 'src');
    const out = path.join(dir, 'out');
    fs.mkdirSync(path.join(src, 'demo'), { recursive: true });
    fs.mkdirSync(out);
    const file = path.join(src, 'demo', 'App.java');
    fs.writeFileSync(file, SRC);
    execFileSync(path.join(home, 'bin', 'javac'), ['-g', '-encoding', 'UTF-8', '-d', out, file]);

    const ln = await Jdwp.listen();
    const child = spawn(path.join(home, 'bin', 'java'),
      [`-agentlib:jdwp=transport=dt_socket,server=n,suspend=y,address=127.0.0.1:${ln.port}`, '-cp', out, 'demo.App'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    const exited = new Promise((r) => child.on('exit', r));
    try {
      const vm = await ln.accept;
      const dbg = new Debugger({ sourceRoots: [src] });
      dbg.on('error', (e) => { throw e; });
      const lineCall = LINE('int r = app.work(3);');
      await dbg.setBreakpoints(file, [lineCall]);
      const stopped = waitFor(dbg, 'stopped');
      await dbg.attach(vm, { launched: true });
      let s = await stopped;
      assert.strictEqual(s.reason, 'breakpoint');
      assert.strictEqual(s.frames[0].line, lineCall);
      assert.strictEqual(s.frames[0].file, file);
      assert.strictEqual(s.frames[0].name, 'App.main');
      assert.deepStrictEqual(dbg.breakpointState(file), [{ line: lineCall, verified: true }]);

      const vars = await dbg.variables(s.frames[0].handle);
      const v = Object.fromEntries(vars.map((x) => [x.name, x]));
      assert.strictEqual(v.big.value, '1234567890123');
      assert.match(v.nums.value, /int\[3\]/);
      assert.ok(v['靜態欄位']);
      const nums = await dbg.variables(v.nums.handle);
      assert.deepStrictEqual(nums.map((x) => x.value), ['3', '1', '4']);

      // 物件欄位
      const fields = Object.fromEntries((await dbg.variables(v.app.handle)).map((x) => [x.name, x]));
      assert.strictEqual(fields.name.value, '"hello"');
      assert.strictEqual(fields.boxed.value, '42');
      assert.strictEqual(fields.color.value, 'App.Color.GREEN');
      assert.match(fields.tags.value, /ArrayList size = 2/);
      assert.match(fields.scores.value, /HashMap size = 1/);
      const tags = await dbg.variables(fields.tags.handle);
      assert.deepStrictEqual(tags.map((x) => x.value), ['"a"', '"b"']);
      const scores = await dbg.variables(fields.scores.handle);
      assert.strictEqual(scores[0].name, '"x"');
      assert.strictEqual(scores[0].value, '1');
      const statics = await dbg.variables(v['靜態欄位'].handle);
      assert.strictEqual(statics.find((x) => x.name === 'counter').value, '7');

      // 步進：進入 work()，再逐行
      let next = waitFor(dbg, 'stopped');
      await dbg.step('into');
      s = await next;
      assert.strictEqual(s.reason, 'step');
      assert.strictEqual(s.frames[0].name, 'App.work');
      assert.strictEqual(s.frames[0].line, LINE('int total = 0;'));
      next = waitFor(dbg, 'stopped');
      await dbg.step('over');
      s = await next;
      assert.strictEqual(s.frames[0].line, LINE('for (int i = 0'));

      // 執行到游標（迴圈內），看 total 與 i
      next = waitFor(dbg, 'stopped');
      await dbg.runTo(file, LINE('total += i;'));
      s = await next;
      assert.strictEqual(s.frames[0].line, LINE('total += i;'));
      const local = Object.fromEntries((await dbg.variables(s.frames[0].handle)).map((x) => [x.name, x.value]));
      assert.strictEqual(local.n, '3');
      assert.strictEqual(local.i, '0');
      assert.strictEqual(local.total, '0');

      // 跳出回到 main
      next = waitFor(dbg, 'stopped');
      await dbg.step('out');
      s = await next;
      assert.strictEqual(s.frames[0].name, 'App.main');

      // 移除中斷點後繼續，程式正常結束
      await dbg.setBreakpoints(file, []);
      const ended = waitFor(dbg, 'terminated');
      await dbg.resume();
      await ended;
      assert.strictEqual(await exited, 0);
      assert.match(stdout, /result 3 3 1234567890123/);
    } finally {
      ln.close();
      child.kill('SIGKILL');
    }
  });
}

const LOOP = `public class Loop {
    static int tick(int n) {
        int doubled = n * 2;
        return doubled;
    }
    public static void main(String[] args) throws Exception {
        System.out.println("ready");
        for (int n = 0; ; n++) {
            tick(n);
            Thread.sleep(50);
        }
    }
}
`;

for (const [label, home] of jdks()) {
  test(`附加到執行中的程式 ${label}（類別已載入）`, { timeout: 60000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'att-'));
    const file = path.join(dir, 'Loop.java');
    fs.writeFileSync(file, LOOP);
    execFileSync(path.join(home, 'bin', 'javac'), ['-g', '-d', dir, file]);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(path.join(home, 'bin', 'java'),
      [`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${port}`, '-cp', dir, 'Loop'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise((r) => child.stdout.on('data', (d) => { if (/ready/.test(d)) r(); }));
      const vm = await Jdwp.connect('127.0.0.1', port);
      const dbg = new Debugger({ sourceRoots: [dir] });
      await dbg.attach(vm);
      const stopped = waitFor(dbg, 'stopped');
      const bp = await dbg.setBreakpoints(file, [4]);
      assert.deepStrictEqual(bp, [{ line: 4, verified: true }]);
      const s = await stopped;
      assert.strictEqual(s.frames[0].name, 'Loop.tick');
      assert.strictEqual(s.frames[1].name, 'Loop.main');
      const vars = Object.fromEntries((await dbg.variables(s.frames[0].handle)).map((x) => [x.name, x.value]));
      assert.strictEqual(Number(vars.doubled), Number(vars.n) * 2);
      // 中斷連線後程式繼續執行
      await dbg.setBreakpoints(file, []);
      await dbg.stop();
      await new Promise((r) => setTimeout(r, 300));
      assert.strictEqual(child.exitCode, null);
    } finally {
      child.kill('SIGKILL');
    }
  });
}
