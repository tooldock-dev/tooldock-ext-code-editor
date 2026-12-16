'use strict';
/**
 * 測試用的 JDK 8／21 位置：環境變數 TOOLDOCK_TEST_JDK8、TOOLDOCK_TEST_JDK21（或 JDK8_HOME、JDK21_HOME）優先，
 * 其次是 Linux 的 /usr/lib/jvm，macOS 用 /usr/libexec/java_home -v 找。找不到的版本為 null（測試略過）。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const hasJavac = (home) => !!home && fs.existsSync(path.join(home, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac'));

function find(v) {
  const env = process.env[`TOOLDOCK_TEST_JDK${v}`] || process.env[`JDK${v}_HOME`];
  if (env) return hasJavac(env) ? env : null;
  for (const dir of [`/usr/lib/jvm/java-${v}-openjdk-amd64`, `/usr/lib/jvm/java-${v}-openjdk-arm64`, `/usr/lib/jvm/java-${v}-openjdk`]) {
    if (hasJavac(dir)) return dir;
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('/usr/libexec/java_home', ['-v', v === 8 ? '1.8' : String(v)], { encoding: 'utf8' });
    const home = r.status === 0 ? r.stdout.trim() : '';
    // java_home -v 21 在沒有 21 時可能回傳別的版本：確認 release 檔的版本
    if (hasJavac(home)) {
      try {
        const rel = fs.readFileSync(path.join(home, 'release'), 'utf8');
        const m = /JAVA_VERSION="([^"]+)"/.exec(rel);
        const major = m ? (m[1].startsWith('1.') ? Number(m[1].split('.')[1]) : Number(m[1].split('.')[0])) : 0;
        if (major === v) return home;
      } catch { /* 沒有 release 檔：不用 */ }
    }
  }
  return null;
}

const HOMES = { 21: find(21), 8: find(8) };
const have = (v) => !!HOMES[v];

module.exports = { HOMES, have };
