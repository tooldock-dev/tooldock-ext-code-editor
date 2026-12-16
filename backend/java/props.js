'use strict';
/**
 * 專案的 Java 設定，都放在專案的 .devloop 資料夾：
 *   .devloop/devloop.properties  javaHome（和 devloop 自動更新工具共用，同一個專案用同一個 JDK）
 *   .devloop/editor.properties   編輯器執行／偵錯用的 vmOptions、programArgs、testVmOptions、env、workDir、fastStart（啟動加速，false 關閉）
 *   .devloop/run/                編譯輸出、classpath 快取（不進版本控制）
 * 寫入時保留檔案裡原有的其他設定與註解。
 */
const fs = require('fs');
const path = require('path');

const DIR = '.devloop';
const DEVLOOP = 'devloop.properties';
const EDITOR = 'editor.properties';
const EDITOR_KEYS = ['vmOptions', 'programArgs', 'testVmOptions', 'env', 'workDir', 'fastStart'];

/** Java properties 格式：處理跳脫、\uXXXX、續行 */
function parse(text) {
  const out = {};
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/^\s+/, '');
    if (!line || line[0] === '#' || line[0] === '!') continue;
    while (/(^|[^\\])(\\\\)*\\$/.test(line) && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i].replace(/^\s+/, '');
    const m = line.match(/^((?:\\.|[^\s=:\\])*)\s*[=:\s]\s*([\s\S]*)$/) || [null, line, ''];
    out[unescape(m[1])] = unescape(m[2]);
  }
  return out;
}

function unescape(s) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c) => {
    if (c[0] === 'u' && c.length === 5) return String.fromCharCode(parseInt(c.slice(1), 16));
    return { t: '\t', n: '\n', r: '\r', f: '\f' }[c] || c;
  });
}

function escape(s, key = false) {
  let out = String(s).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
  if (key) out = out.replace(/([=: #!])/g, '\\$1');
  else out = out.replace(/^([ #!])/, '\\$1');
  return out;
}

/** 更新（或刪除，值為空）檔案中的設定，其他行原樣保留 */
function update(file, values, header) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { text = header ? `# ${header}\n` : ''; }
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const left = new Map(Object.entries(values));
  const out = [];
  for (const line of lines) {
    const t = line.replace(/^\s+/, '');
    const m = !t || t[0] === '#' || t[0] === '!' ? null : t.match(/^((?:\\.|[^\s=:\\])*)/);
    const key = m ? unescape(m[1]) : null;
    if (key !== null && left.has(key)) {
      const v = left.get(key);
      left.delete(key);
      if (v !== undefined && v !== null && v !== '') out.push(`${escape(key, true)}=${escape(v)}`);
      continue;
    }
    out.push(line);
  }
  for (const [k, v] of left) if (v !== undefined && v !== null && v !== '') out.push(`${escape(k, true)}=${escape(v)}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${out.join('\n')}\n`);
}

const read = (file) => { try { return parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };

/** .devloop/.gitignore：run/ 是編譯輸出與快取 */
function ensureGitignore(root) {
  const f = path.join(root, DIR, '.gitignore');
  let t = '';
  try { t = fs.readFileSync(f, 'utf8'); } catch { /* 新的 */ }
  if (!/^run\/?\s*$/m.test(t)) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `${t}${t && !t.endsWith('\n') ? '\n' : ''}run/\n`);
  }
}

/** 專案的 Java 設定 */
function load(root) {
  const d = read(path.join(root, DIR, DEVLOOP));
  const e = read(path.join(root, DIR, EDITOR));
  const out = { javaHome: d.javaHome || '' };
  for (const k of EDITOR_KEYS) out[k] = e[k] || '';
  return out;
}

function save(root, cfg) {
  if ('javaHome' in cfg) update(path.join(root, DIR, DEVLOOP), { javaHome: String(cfg.javaHome || '').trim() }, 'devloop 與程式碼編輯器共用的專案設定');
  const e = {};
  for (const k of EDITOR_KEYS) if (k in cfg) e[k] = String(cfg[k] || '').trim();
  if (Object.keys(e).length) update(path.join(root, DIR, EDITOR), e, '程式碼編輯器：執行與偵錯設定');
  ensureGitignore(root);
  return load(root);
}

/** 命令列參數字串 → 陣列（支援引號） */
function splitArgs(s) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s"']+)/g;
  let m;
  let cur = null;
  const str = String(s || '');
  let last = 0;
  while ((m = re.exec(str))) {
    const piece = m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : m[2] !== undefined ? m[2] : m[3];
    // 相連的片段（例如 -Dx="a b"）合成一個參數
    if (cur !== null && m.index === last) cur += piece;
    else { if (cur !== null) out.push(cur); cur = piece; }
    last = re.lastIndex;
  }
  if (cur !== null) out.push(cur);
  return out;
}

/** 「A=1;B=2」或每行一個 → 物件 */
function parseEnv(s) {
  const out = {};
  for (const part of String(s || '').split(/[;\n]/)) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

module.exports = { DIR, parse, update, load, save, splitArgs, parseEnv, ensureGitignore, EDITOR_KEYS };
