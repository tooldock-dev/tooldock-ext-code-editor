'use strict';
/**
 * 檔案系統：專案資料夾的目錄列表、檔名搜尋、讀寫（保留換行字元與 BOM）、新增與重新命名。
 * 目錄與新增／重新命名都限制在專案根目錄底下（以 realpath 檢查，避免符號連結跳出去）。
 */
const fs = require('fs');
const path = require('path');

const MAX_OPEN = 50 * 1024 * 1024; // 可開啟的檔案大小上限
const MAX_LIST = 30000; // 檔名搜尋最多列出的檔案數

/** 排除清單：逗號分隔的名稱，支援 * 萬用字元（例如 node_modules, *.pyc） */
function excluder(spec) {
  const pats = String(spec || '').split(',').map((s) => s.trim()).filter(Boolean).map((p) => {
    if (!p.includes('*')) return (n) => n === p;
    const re = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    return (n) => re.test(n);
  });
  return (name) => pats.some((f) => f(name));
}

/** target 是否在 root 底下（含 root 本身） */
function inside(root, target) {
  return insideReal(fs.realpathSync(root), target);
}

/** 同 inside，但 root 已經是 realpath（大量檢查時省去每次重算） */
function insideReal(r, target) {
  let t;
  try { t = fs.realpathSync(target); } catch { t = path.join(fs.realpathSync(path.dirname(target)), path.basename(target)); }
  return t === r || t.startsWith(r + path.sep);
}

/** 回傳 (rel) => 絕對路徑，檢查規則同 resolveIn；專案根目錄的 realpath 只算一次 */
function resolver(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('專案路徑不正確');
  const r = fs.realpathSync(root);
  return (rel = '') => {
    const target = path.resolve(root, String(rel || ''));
    if (!insideReal(r, target)) throw new Error('路徑不在專案資料夾內');
    return target;
  };
}

function resolveIn(root, rel = '') {
  return resolver(root)(rel);
}

const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });

/** 列出 root/rel 底下一層：資料夾在前，依名稱排序 */
function listDir(root, rel, exclude) {
  const dir = resolveIn(root, rel);
  const skip = excluder(exclude);
  const out = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip(d.name)) continue;
    let isDir = d.isDirectory();
    const link = d.isSymbolicLink();
    if (link) { try { isDir = fs.statSync(path.join(dir, d.name)).isDirectory(); } catch { /* 斷掉的連結當成檔案 */ } }
    out.push({ name: d.name, rel: toRel(rel ? `${rel}/${d.name}` : d.name), dir: isDir, link });
  }
  return out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : collator.compare(a.name, b.name)));
}

const toRel = (p) => String(p).split(path.sep).join('/');

/**
 * 專案內所有檔案的相對路徑；不進入符號連結的資料夾。
 * opts.ignore（ignore.js 的 Ignorer）：略過搜尋排除與 .gitignore 忽略的項目，被忽略的資料夾整個不進去。
 * opts.start：只列出這個資料夾底下（相對路徑）。
 * opts.maxDepth：限制走訪層數（0 不限，1 只列 start 這一層檔案，2 再往下一層，依此類推）。
 * 回傳 { files, truncated, ignored（被忽略而略過的項目數）, links（本身是符號連結的檔案；只有它們可能指到專案外面） }
 */
function listFiles(root, exclude, limit = MAX_LIST, { ignore = null, start = '', maxDepth = 0 } = {}) {
  const skip = excluder(exclude);
  const files = [];
  const links = new Set();
  const limitDepth = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : 0;
  const queue = [[start, 1]];
  let truncated = false;
  let ignored = 0;
  let head = 0;
  while (head < queue.length) {
    const [rel, depth] = queue[head++];
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    ents.sort((a, b) => collator.compare(a.name, b.name));
    const frame = ignore ? ignore.frame(rel, new Set(ents.map((d) => d.name))) : null;
    for (const d of ents) {
      if (skip(d.name)) continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      const isDir = d.isDirectory();
      if (ignore && ignore.ignored(r, isDir, frame)) { ignored++; continue; }
      if (isDir) {
        if (!limitDepth || depth < limitDepth) queue.push([r, depth + 1]);
      } else if (d.isFile() || d.isSymbolicLink()) {
        if (files.length >= limit) { truncated = true; break; }
        files.push(r);
        if (d.isSymbolicLink()) links.add(r);
      }
    }
    if (truncated) break;
  }
  return { files, truncated, ignored, links };
}

/** 檔案異動通知：這個擴充自己寫入、新增、改名、刪除檔案時呼叫，讓符號索引不必等檔案監看的事件 */
const changeListeners = new Set();
function onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); }
function notifyChange(...abs) {
  for (const fn of changeListeners) for (const f of abs) { try { fn(f); } catch { /* 忽略 */ } }
}

/** 前 8 KB 有 NUL 字元就當成二進位檔 */
const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

/** 模組層級共用 TextDecoder（避免每讀一個檔案重新配置實例） */
const { isUtf8 } = require('buffer');
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const UTF16LE = new TextDecoder('utf-16le');
const UTF16BE = new TextDecoder('utf-16be');
const BIG5 = new TextDecoder('big5');

/** Buffer → 原始文字（換行未處理）與編碼；二進位檔回傳 { binary: true } */
function decodeRaw(buf) {
  let encoding = 'utf8';
  let bom = false;
  let text;
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    bom = true;
    text = buf.subarray(3).toString('utf8');
  } else if ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)) {
    encoding = buf[0] === 0xff ? 'utf-16le' : 'utf-16be';
    text = (encoding === 'utf-16le' ? UTF16LE : UTF16BE).decode(buf.subarray(2));
  } else if (isBinary(buf)) {
    return { binary: true };
  } else if (typeof isUtf8 === 'function') {
    if (isUtf8(buf)) {
      text = buf.toString('utf8');
    } else {
      encoding = 'big5';
      text = BIG5.decode(buf);
    }
  } else {
    try {
      text = UTF8_FATAL.decode(buf);
    } catch {
      encoding = 'big5';
      text = BIG5.decode(buf);
    }
  }
  return { text, bom, encoding };
}

/**
 * Buffer → 文字（換行統一成 LF），記住換行字元與 BOM。
 * 不是合法 UTF-8 時改用 Big5 解碼並設為唯讀（Node 沒有 Big5 編碼器，存回去會變亂碼）。
 * 二進位檔回傳 { binary: true }。
 */
function decodeText(buf) {
  const d = decodeRaw(buf);
  if (d.binary) return d;
  const { text, bom, encoding } = d;
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(^|[^\r])\n/g) || []).length;
  return {
    text: text.replace(/\r\n?/g, '\n'),
    eol: crlf > lf ? '\r\n' : '\n',
    bom,
    encoding,
    readOnly: encoding !== 'utf8',
  };
}

/**
 * 搜尋用的解碼：文字與 decodeText 完全相同（位置可以對應到編輯器），但不判斷換行字元
 * （判斷用的兩個規則運算式比解碼本身慢好幾倍）。回傳 { text, encoding, readOnly } 或 { binary: true }。
 */
function decodeForSearch(buf) {
  const d = decodeRaw(buf);
  if (d.binary) return d;
  return {
    text: d.text.includes('\r') ? d.text.replace(/\r\n?/g, '\n') : d.text,
    encoding: d.encoding,
    readOnly: d.encoding !== 'utf8',
  };
}

/** 讀檔：見 decodeText；超過 50 MB 時只回傳 tooLarge */
function readText(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('檔案路徑不正確');
  const st = fs.statSync(file);
  if (st.isDirectory()) throw new Error('這是資料夾');
  const base = { file, name: path.basename(file), size: st.size, mtime: st.mtimeMs };
  if (st.size > MAX_OPEN) return { ...base, tooLarge: true };
  return { ...base, ...decodeText(fs.readFileSync(file)) };
}

/** LF 文字 → 要寫入的 Buffer（換回原本的換行字元，需要時加上 BOM） */
function encodeText(text, eol = '\n', bom = false) {
  const body = String(text).replace(/\r\n?/g, '\n').replace(/\n/g, eol === '\r\n' ? '\r\n' : '\n');
  return Buffer.from((bom ? '\ufeff' : '') + body, 'utf8');
}

/** 先寫暫存檔再改名，避免寫到一半；保留原本的權限（新檔案可指定 mode） */
function writeAtomic(file, data, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  let m = mode;
  try { m = fs.statSync(file).mode; } catch { /* 新檔案 */ }
  try {
    fs.writeFileSync(tmp, data, m ? { mode: m } : undefined);
    if (m) fs.chmodSync(tmp, m & 0o7777);
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    throw err;
  }
  notifyChange(file);
  return fs.statSync(file);
}

function writeText({ file, text, eol = '\n', bom = false }) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('存檔路徑不正確');
  const st = writeAtomic(file, encodeText(text, eol, bom));
  return { file, name: path.basename(file), mtime: st.mtimeMs };
}

const BAD_NAME = /[\\/:*?"<>|\0]/;
function checkName(name) {
  const n = String(name || '').trim();
  if (!n || n === '.' || n === '..' || BAD_NAME.test(n)) throw new Error('名稱不能是空的，也不能包含 \\ / : * ? " < > |');
  return n;
}

/** 在 root/dirRel 底下新增檔案或資料夾 */
function create(root, dirRel, name, isDir) {
  const dir = resolveIn(root, dirRel);
  const target = path.join(dir, checkName(name));
  if (fs.existsSync(target)) throw new Error('已有同名的檔案或資料夾');
  if (isDir) fs.mkdirSync(target);
  else fs.writeFileSync(target, '', { flag: 'wx' });
  notifyChange(target);
  return { file: target, rel: toRel(path.relative(root, target)) };
}

function rename(root, rel, name) {
  const from = resolveIn(root, rel);
  if (from === path.resolve(root)) throw new Error('不能重新命名專案根目錄');
  const to = path.join(path.dirname(from), checkName(name));
  if (to === from) return { file: to, rel: toRel(path.relative(root, to)) };
  if (fs.existsSync(to) && to.toLowerCase() !== from.toLowerCase()) throw new Error('已有同名的檔案或資料夾');
  fs.renameSync(from, to);
  notifyChange(from, to);
  return { from, file: to, rel: toRel(path.relative(root, to)) };
}

/** 一看副檔名就知道是二進位的檔案，不必開檔（全部小寫比對） */
const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'icns', 'webp', 'tif', 'tiff', 'psd', 'heic',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war', 'ear', 'aar', 'apk', 'ipa', 'dmg', 'iso',
  'class', 'o', 'obj', 'a', 'lib', 'so', 'dylib', 'dll', 'exe', 'pcm', 'swiftmodule', 'pyc', 'pyo', 'wasm',
  'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'wav', 'flac', 'ogg', 'webm',
  'ttf', 'otf', 'woff', 'woff2', 'eot', 'sqlite', 'sqlite3', 'jks', 'keystore', 'p12',
]);

function binaryExt(rel) {
  const dot = rel.lastIndexOf('.');
  return dot > rel.lastIndexOf('/') + 1 && BINARY_EXT.has(rel.slice(dot + 1).toLowerCase());
}

module.exports = {
  binaryExt, excluder, inside, resolver, resolveIn, listDir, listFiles, onChange, notifyChange, decodeText, decodeForSearch, readText, encodeText, writeAtomic, writeText, create, rename, isBinary, toRel, MAX_OPEN,
};
