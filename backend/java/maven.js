'use strict';
/**
 * Maven 相依套件同步：用 mvn dependency:build-classpath 取得相依套件的 classpath（test 範圍，含 provided），
 * 存在模組的 .devloop/run/test.cp，並記下 pom.xml 的雜湊（test.cp.sha）。
 *
 * 和「執行」分開：執行（build.js 的 javac＋java）只讀這裡存好的 classpath，不會自己跑 mvn。
 * 什麼時候要同步、同步的輸出放哪裡、能不能停止，由呼叫的一方（run.js 的 Maven 同步工作）決定。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { exec, reactorOf, splitCp } = require('./build');

const WIN = process.platform === 'win32';

/** 可能放 mvn 的資料夾：PATH、MAVEN_HOME／M2_HOME，以及各平台常見的安裝位置（打包後的 App 不一定有使用者的 PATH） */
function mavenDirs(env = process.env) {
  const home = os.homedir();
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const k of ['MAVEN_HOME', 'M2_HOME']) if (env[k]) dirs.push(path.join(env[k], 'bin'));
  dirs.push(path.join(home, '.sdkman', 'candidates', 'maven', 'current', 'bin'));
  if (WIN) {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\']) {
      if (!base) continue;
      try {
        for (const d of fs.readdirSync(base)) if (/maven/i.test(d)) dirs.push(path.join(base, d, 'bin'));
      } catch { /* 沒有 */ }
    }
    if (env.ChocolateyInstall) dirs.push(path.join(env.ChocolateyInstall, 'bin'));
    dirs.push(path.join(home, 'scoop', 'shims'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/local/bin', '/usr/share/maven/bin', '/opt/maven/bin');
  }
  return [...new Set(dirs)];
}

function mavenCommand(mod, env = process.env) {
  // 專案的 mvnw 優先
  for (let d = mod, i = 0; i < 6; i++, d = path.dirname(d)) {
    const w = path.join(d, WIN ? 'mvnw.cmd' : 'mvnw');
    if (fs.existsSync(w)) return { cmd: w, shell: WIN };
    if (path.dirname(d) === d) break;
  }
  const name = WIN ? 'mvn.cmd' : 'mvn';
  for (const dir of mavenDirs(env)) {
    const f = path.join(dir, name);
    try { if (fs.statSync(f).isFile()) return { cmd: f, shell: WIN }; } catch { /* 沒有 */ }
  }
  return { cmd: name, shell: WIN };
}

const sha = (f) => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return ''; } };
const files = (lay) => ({ cp: path.join(lay.work, 'test.cp'), sha: path.join(lay.work, 'test.cp.sha') });

/**
 * 存好的 classpath 能不能直接用。
 * @returns {{ ready: true, deps: string[] } | { ready: false, reason: string }}
 */
function status(lay) {
  const f = files(lay);
  if (!fs.existsSync(f.cp)) return { ready: false, reason: '還沒有取得過相依套件' };
  let saved = '';
  try { saved = fs.readFileSync(f.sha, 'utf8').trim(); } catch { /* 沒有 */ }
  if (saved !== sha(lay.pom)) return { ready: false, reason: 'pom.xml 改過了' };
  try { return { ready: true, deps: splitCp(fs.readFileSync(f.cp, 'utf8')) }; } catch { return { ready: false, reason: '讀不到存好的 classpath' }; }
}

/**
 * 執行 mvn 取得相依套件並存起來。
 * @param {object} lay build.layout 的結果（kind 必須是 maven）
 * @param {object} jdk mvn 用的 JDK（JAVA_HOME）
 * @param {object} o
 * @param {(line: string, stream: string) => void} [o.log]
 * @param {(child) => void} [o.onSpawn] 每次啟動 mvn 程序時呼叫（讓呼叫的一方可以停止它）
 * @param {() => boolean} [o.stopped] 已經被停止時不再重試
 * @returns {Promise<string[]>} 相依套件
 */
async function sync(lay, jdk, { log = () => {}, onSpawn, stopped = () => false } = {}) {
  if (lay.kind !== 'maven') throw new Error('不是 Maven 專案');
  const f = files(lay);
  const hash = sha(lay.pom);
  fs.mkdirSync(lay.work, { recursive: true });
  const { cmd, shell } = mavenCommand(lay.root);
  log(`▶ ${path.isAbsolute(cmd) ? cmd : path.basename(cmd)} dependency:build-classpath（${lay.root}，JDK ${jdk.version}）`, 'info');
  // mvn 是殼層指令稿，用到的 java 和其他指令也要找得到：把 JDK 和 mvn 所在的資料夾放到 PATH 前面
  const extra = [path.join(jdk.home, 'bin'), path.isAbsolute(cmd) ? path.dirname(cmd) : ''].filter(Boolean);
  const env = { ...process.env, JAVA_HOME: jdk.home, PATH: [...extra, process.env.PATH || ''].filter(Boolean).join(path.delimiter) };
  // 本機 Maven repository 存在時，優先嘗試離線模式（-o）跳過遠端 metadata 檢查；失敗再退回線上模式
  const localRepo = path.join(os.homedir(), '.m2', 'repository');
  const tryOffline = fs.existsSync(localRepo);
  const baseArgs = ['-B', '-q', 'dependency:build-classpath', '-Dmdep.includeScope=test', `-Dmdep.outputFile=${f.cp}`];
  try { fs.rmSync(f.cp, { force: true }); } catch { /* 沒有 */ }
  const run = async (cwd, a, onLine) => {
    if (stopped()) throw new Error('已停止');
    try {
      // mvn／mvnw 是殼層指令稿，會再啟動 java、curl 等子程序：放在自己的程序群組，停止時整組結束
      return await exec(cmd, a, { cwd, env, shell, onLine, onSpawn, detached: true });
    } catch (e) {
      throw new Error(e.code === 'ENOENT' ? '找不到 mvn：請安裝 Maven 並加入 PATH，或在專案放 mvnw' : e.message);
    }
  };
  // 多模組專案的子模組相依其他子模組時，單獨在子模組執行找不到它們（還沒 install 到 ~/.m2）：
  // 改在最上層執行 -T 1C -pl 模組 -am compile，其他子模組會平行先編譯，classpath 指向它們的 target/classes
  const reactor = reactorOf(lay.root);
  const inReactor = reactor !== path.resolve(lay.root);
  let r = null;
  if (tryOffline) {
    r = await run(lay.root, ['-o', ...baseArgs], inReactor ? null : (l) => log(l, 'out'));
  }
  if (!r || r.code !== 0) {
    // 子模組先照一般方式試，失敗才改在最上層執行，所以第一次的錯誤訊息不顯示
    if (!stopped()) r = await run(lay.root, baseArgs, inReactor ? null : (l) => log(l, 'out'));
  }
  if (r.code !== 0 && inReactor && !stopped()) {
    const rel = path.relative(reactor, lay.root).split(path.sep).join('/');
    log(`  ${rel} 相依同專案的其他模組，改在 ${reactor} 執行（先編譯相依的模組）：-T 1C -pl ${rel} -am compile`, 'info');
    if (tryOffline) {
      r = await run(reactor, ['-o', '-T', '1C', ...baseArgs.slice(0, 2), '-pl', rel, '-am', 'compile', ...baseArgs.slice(2)], null);
    }
    if (r.code !== 0 && !stopped()) {
      r = await run(reactor, ['-T', '1C', ...baseArgs.slice(0, 2), '-pl', rel, '-am', 'compile', ...baseArgs.slice(2)], (l) => log(l, 'out'));
    }
  }
  if (stopped()) throw new Error('已停止');
  if (r.code !== 0) throw new Error('mvn 取得相依套件失敗（訊息在上方）');
  fs.writeFileSync(f.sha, hash);
  return splitCp(fs.readFileSync(f.cp, 'utf8'));
}

module.exports = { status, sync, mavenCommand, mavenDirs };
