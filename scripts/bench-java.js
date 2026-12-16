#!/usr/bin/env node
'use strict';
/**
 * Java 編譯、執行、偵錯的速度評估（用編輯器實際的 build() 與 JavaRunner，量的是按下 ▶ 之後的時間）。
 *
 *   node scripts/bench-java.js [--jdk /usr/lib/jvm/java-21-openjdk-amd64] [--runs 5] [--out report.md] [--project 資料夾]
 *
 * 測試專案（沒有指定 --project 時自動建立）：Spring Boot 3.4.1（web＋actuator）的 Maven 專案，60 個類別；
 * 應用程式啟動完成時印出 READY 後結束。需要 mvn 與本機 Maven 快取或網路（第一次取得相依套件）。
 *
 * 比較兩種設定：
 *   之前：每次另開 javac、JVM 使用預設參數（TOOLDOCK_JAVAC_FORK=1、fastStart=false）
 *   之後：常駐 javac、執行時加上啟動加速參數（-XX:TieredStopAtLevel=1、AppCDS 自動封存）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const jdks = require('../backend/java/jdks');
const props = require('../backend/java/props');
const javacd = require('../backend/java/javacd');
const { build } = require('../backend/java/build');
const { JavaRunner } = require('../backend/java/run');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const RUNS = Number(opt('runs', 5));
const JDK_HOME = opt('jdk', '/usr/lib/jvm/java-21-openjdk-amd64');
const OUT = opt('out', null);
const CLASSES = 60;

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
const lines = [];
const out = (s = '') => { lines.push(s); console.log(s); };

/** 建立 Spring Boot 測試專案 */
function makeProject(dir) {
  write(path.join(dir, 'pom.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.4.1</version></parent>
  <groupId>bench</groupId><artifactId>demo</artifactId><version>1.0</version>
  <properties><java.version>21</java.version></properties>
  <dependencies>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-actuator</artifactId></dependency>
  </dependencies>
</project>
`);
  // 隨機 port：本機 8080 被其他程式佔用時也能啟動
  write(path.join(dir, 'src/main/resources/application.properties'), 'server.port=0\n');
  const pkg = path.join(dir, 'src/main/java/bench');
  write(path.join(pkg, 'DemoApplication.java'), `package bench;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;

@SpringBootApplication
public class DemoApplication {
    public static void main(String[] args) {
        SpringApplication.run(DemoApplication.class, args);
    }

    @EventListener(ApplicationReadyEvent.class)
    public void ready() {
        String marker = "READY";
        System.out.println(marker);
        System.exit(0);
    }
}
`);
  for (let i = 0; i < CLASSES; i++) {
    const dep = i > 0 ? `Service${i - 1}` : null;
    write(path.join(pkg, `Service${i}.java`), `package bench;

import java.util.*;
import org.springframework.stereotype.Service;

@Service
public class Service${i} {
${dep ? `    private final ${dep} dep;\n    public Service${i}(${dep} dep) { this.dep = dep; }\n` : ''}
    public List<String> items(int n) {
        List<String> out = new ArrayList<>();
        for (int k = 0; k < n; k++) out.add("item-" + k + "-${i}");
        return out;
    }

    public Map<String, Integer> count(List<String> xs) {
        Map<String, Integer> m = new HashMap<>();
        for (String x : xs) m.merge(x.substring(0, Math.min(3, x.length())), 1, Integer::sum);
        return m;
    }
}
`);
    if (i % 6 === 0) {
      write(path.join(pkg, `Controller${i}.java`), `package bench;

import java.util.*;
import org.springframework.web.bind.annotation.*;

@RestController
public class Controller${i} {
    private final Service${i} svc;
    public Controller${i}(Service${i} svc) { this.svc = svc; }

    @GetMapping("/c${i}/{n}")
    public Map<String, Integer> get(@PathVariable int n) { return svc.count(svc.items(n)); }
}
`);
    }
  }
}

/** 修改檔案（修改時間為現在：比上次編譯出的 .class 新，但不能是未來，否則編譯後仍然被當成改過） */
async function touchEdit(file, k) {
  await new Promise((r) => setTimeout(r, 30));
  const t = fs.readFileSync(file, 'utf8').replace(/\n\/\/ edit \d+\n$/, '\n');
  fs.writeFileSync(file, `${t}// edit ${k}\n`);
}

/** 執行或偵錯一次，回傳 { ready: 按下到印出 READY 的毫秒, paused?: 到停在中斷點的毫秒, compile } */
function runOnce(runner, root, file, debug) {
  return new Promise((resolve, reject) => {
    const t0 = now();
    let runId = null;
    let paused = null;
    let text = '';
    const onOut = (e) => {
      if (runId !== null && e.runId !== runId) return;
      text += e.text;
      if (/^READY$/m.test(text)) { cleanup(); resolve({ ready: now() - t0, paused, log: text }); }
    };
    const onDbg = (e) => {
      if (e.runId !== runId || e.type !== 'stopped') return;
      paused = now() - t0;
      runner.debug(runId, 'resume').catch(reject);
    };
    const onRun = (e) => { if (e.runId === runId && (e.state === 'failed' || (e.state === 'exited' && !/READY/.test(text)))) { cleanup(); reject(new Error(`${e.error || '程式結束'}\n${text.slice(-3000)}`)); } };
    const cleanup = () => { runner.off('output', onOut); runner.off('debug', onDbg); runner.off('run', onRun); };
    runner.on('output', onOut);
    runner.on('debug', onDbg);
    runner.on('run', onRun);
    runner.start({ root, file, kind: 'main', className: 'bench.DemoApplication', debug }).then((r) => { runId = r.runId; }, reject);
  });
}

(async () => {
  const jdk = await jdks.inspect(JDK_HOME);
  const root = opt('project', null) || fs.mkdtempSync(path.join(os.tmpdir(), 'bench-java-'));
  if (!opt('project', null)) makeProject(root);
  const main = path.join(root, 'src/main/java/bench/DemoApplication.java');
  const svc = path.join(root, 'src/main/java/bench/Service30.java');
  const readyLine = fs.readFileSync(main, 'utf8').split('\n').findIndex((l) => l.includes('String marker')) + 1;
  const quiet = () => {};

  out(`# Java 編譯、執行、偵錯速度：Spring Boot 3.4.1（web＋actuator），${CLASSES + Math.ceil(CLASSES / 6) + 1} 個類別`);
  out();
  out(`- 機器：${os.platform()} ${os.arch()}、${os.cpus().length} 核；JDK ${jdk.version}；每項取 ${RUNS} 次中位數`);
  out('- 時間都是從編輯器收到「執行／偵錯」開始算（含檢查要不要編譯），到應用程式印出 READY（Spring 啟動完成）或停在中斷點。');
  out();
  // 第一次：取得 Maven classpath（兩種設定共用，不列入比較）
  await build({ projectRoot: root, file: main, jdk, log: quiet });

  const results = {};
  for (const mode of ['before', 'after']) {
    const fork = mode === 'before';
    javacd.stopAll();
    javacd.configure({ disabled: fork });
    props.save(root, { fastStart: fork ? 'false' : '' });
    const r = {};
    // 完整編譯（清掉輸出）
    const full = [];
    for (let i = 0; i < Math.min(RUNS, 3); i++) {
      fs.rmSync(path.join(root, 'target', 'classes'), { recursive: true, force: true });
      javacd.stopAll();
      const t0 = now();
      await build({ projectRoot: root, file: main, jdk, log: quiet });
      full.push(now() - t0);
    }
    r.full = median(full);
    // 改一個檔案：第一次（常駐 javac 尚未啟動＝冷）與之後（暖）
    javacd.stopAll();
    let t0 = now();
    await touchEdit(svc, 0);
    await build({ projectRoot: root, file: main, jdk, log: quiet });
    r.editCold = now() - t0;
    const edit = [];
    for (let i = 1; i <= RUNS; i++) {
      await touchEdit(svc, i);
      t0 = now();
      const b = await build({ projectRoot: root, file: main, jdk, log: quiet });
      edit.push(now() - t0);
      r.editFiles = b.compiled;
    }
    r.edit = median(edit);
    // 沒有改動時的檢查
    t0 = now();
    await build({ projectRoot: root, file: main, jdk, log: quiet });
    r.noop = now() - t0;
    // 執行（不改檔），第一次會建立 CDS 封存，另外記錄
    const runner = new JavaRunner({ resolveJdk: async () => jdk });
    const first = await runOnce(runner, root, main, false);
    r.runFirst = first.ready;
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push((await runOnce(runner, root, main, false)).ready);
    r.run = median(runs);
    // 改一個檔後執行
    const editRun = [];
    for (let i = 0; i < RUNS; i++) { await touchEdit(svc, 100 + i); editRun.push((await runOnce(runner, root, main, false)).ready); }
    r.editRun = median(editRun);
    // 改 1 個檔、存檔時已在背景預先編譯（之後的做法；之前沒有這個機制，和上一列相同）
    if (!fork) {
      const pre = [];
      for (let i = 0; i < RUNS; i++) {
        await touchEdit(svc, 200 + i);
        await build({ projectRoot: root, file: svc, jdk, log: quiet }); // 存檔時的背景編譯（不計時）
        pre.push((await runOnce(runner, root, main, false)).ready);
      }
      r.preRun = median(pre);
    } else r.preRun = r.editRun;
    // 偵錯：中斷點在 ready() 裡
    await runner.setBreakpoints(main, [readyLine]);
    const dbg = [];
    const editDbg = [];
    await runOnce(runner, root, main, true);
    for (let i = 0; i < RUNS; i++) dbg.push((await runOnce(runner, root, main, true)).paused);
    r.debugPaused = median(dbg);
    for (let i = 0; i < RUNS; i++) { await touchEdit(svc, 300 + i); editDbg.push((await runOnce(runner, root, main, true)).paused); }
    r.editDebug = median(editDbg);
    await runner.setBreakpoints(main, []);
    runner.dispose();
    results[mode] = r;
  }
  javacd.stopAll();
  props.save(root, { fastStart: '' });
  const b = results.before;
  const a = results.after;
  const f = (x) => `${Math.round(x)} ms`;
  const x = (p, q) => `${(p / q).toFixed(1)}×`;
  out('| 項目 | 之前（每次 javac、預設 JVM 參數） | 之後（常駐 javac、啟動加速） | 加速 |');
  out('|---|---|---|---|');
  out(`| 完整編譯（${CLASSES + Math.ceil(CLASSES / 6) + 1} 個類別，常駐 javac 未啟動） | ${f(b.full)} | ${f(a.full)} | ${x(b.full, a.full)} |`);
  out(`| 改 1 個檔後編譯，第一次（常駐 javac 尚未啟動） | ${f(b.editCold)} | ${f(a.editCold)} | ${x(b.editCold, a.editCold)} |`);
  out(`| 改 1 個檔後編譯（重新編譯 ${a.editFiles} 個檔：改的檔與用到它的類別） | ${f(b.edit)} | ${f(a.edit)} | ${x(b.edit, a.edit)} |`);
  out(`| 沒有改動時的檢查 | ${f(b.noop)} | ${f(a.noop)} | |`);
  out(`| 執行到 Spring 啟動完成（這個設定的第一次） | ${f(b.runFirst)} | ${f(a.runFirst)} | ${x(b.runFirst, a.runFirst)} |`);
  out(`| 執行到 Spring 啟動完成 | ${f(b.run)} | ${f(a.run)} | ${x(b.run, a.run)} |`);
  out(`| 改 1 個檔後執行到啟動完成 | ${f(b.editRun)} | ${f(a.editRun)} | ${x(b.editRun, a.editRun)} |`);
  out(`| 改 1 個檔、存檔時已在背景編譯，執行到啟動完成 | ${f(b.preRun)}（沒有背景編譯） | ${f(a.preRun)} | ${x(b.preRun, a.preRun)} |`);
  out(`| 偵錯：按下到停在中斷點（Spring 啟動完成時的方法） | ${f(b.debugPaused)} | ${f(a.debugPaused)} | ${x(b.debugPaused, a.debugPaused)} |`);
  out(`| 改 1 個檔後偵錯到停在中斷點 | ${f(b.editDebug)} | ${f(a.editDebug)} | ${x(b.editDebug, a.editDebug)} |`);
  if (OUT) fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
  if (!opt('project', null)) fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
