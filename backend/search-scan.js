'use strict';
/**
 * 跨檔案搜尋的單一檔案處理：讀檔（小檔一次讀完、大檔先讀前段判斷二進位）、
 * 原始 Buffer 預檢（純 ASCII 區分大小寫字面查詢用 C++ SIMD indexOf）、
 * 解碼（和編輯器相同，換行統一成 LF）、快速字面／正則比對。
 * 主執行緒用非同步版本（不卡住其他操作），搜尋 worker（search-worker.js）用同步版本（每個檔案少好幾次往返，比較快）。
 */
const fs = require('fs');
const C = require('../ui/code-core');
const files = require('./files');

const MAX_FILE = 10 * 1024 * 1024; // 超過就不搜尋
const HEAD = 8000; // 判斷二進位檔讀取的前段大小（與 files.isBinary 相同）
const SMALL_FILE = 65536; // <= 64 KB 一次讀完，砍半 syscall 與 Buffer copy

const isUtf16Bom = (buf, len) => len >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));

/** 前段 head[0..h) 判斷：UTF-16 有 BOM 的檔案本來就有 NUL，交給解碼判斷；其餘有 NUL 就是二進位檔 */
function binaryHead(head, h) {
  return !isUtf16Bom(head, h) && files.isBinary(head.subarray(0, h));
}

/** 從 fh 的 pos 位置讀滿 len 個位元組到 buf[at..]；遇到檔尾提早結束，回傳實際讀到的數量 */
async function readIntoAsync(fh, buf, at, len, pos) {
  let n = 0;
  while (n < len) {
    const { bytesRead } = await fh.read(buf, at + n, len - n, pos + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return n;
}

function readIntoSync(fd, buf, at, len, pos) {
  let n = 0;
  while (n < len) {
    const got = fs.readSync(fd, buf, at + n, len - n, pos + n);
    if (!got) break;
    n += got;
  }
  return n;
}

/**
 * 讀出要搜尋的檔案內容：
 *   - 檔案 <= 64 KB：單次讀完整個檔案後檢查前 8 KB，省一次 read syscall 與 copy。
 *   - 檔案 > 64 KB：先讀前 8 KB 判斷二進位檔，是文字檔才讀完整個檔案，避免讀入大型建置產物或圖片。
 * 回傳 { buf, mtime } 或略過原因 { skip }。
 */
async function readCandidateAsync(abs) {
  let fh;
  try { fh = await fs.promises.open(abs, 'r'); } catch { return { skip: 'missing' }; }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { skip: 'missing' };
    if (st.size > MAX_FILE) return { skip: 'large' };
    if (st.size <= SMALL_FILE) {
      const buf = Buffer.allocUnsafe(st.size);
      const n = await readIntoAsync(fh, buf, 0, st.size, 0);
      if (binaryHead(buf, Math.min(HEAD, n))) return { skip: 'binary' };
      return { buf: n === st.size ? buf : buf.subarray(0, n), mtime: st.mtimeMs };
    }
    const head = Buffer.allocUnsafe(HEAD);
    const h = await readIntoAsync(fh, head, 0, HEAD, 0);
    if (binaryHead(head, h)) return { skip: 'binary' };
    if (h < HEAD) return { buf: head.subarray(0, h), mtime: st.mtimeMs };
    const buf = Buffer.allocUnsafe(st.size);
    head.copy(buf, 0, 0, h);
    const n = h + await readIntoAsync(fh, buf, h, st.size - h, h);
    return { buf: buf.subarray(0, n), mtime: st.mtimeMs };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** readCandidateAsync 的同步版本（worker 用） */
function readCandidateSync(abs) {
  let fd;
  try { fd = fs.openSync(abs, 'r'); } catch { return { skip: 'missing' }; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { skip: 'missing' };
    if (st.size > MAX_FILE) return { skip: 'large' };
    if (st.size <= SMALL_FILE) {
      const buf = Buffer.allocUnsafe(st.size);
      const n = readIntoSync(fd, buf, 0, st.size, 0);
      if (binaryHead(buf, Math.min(HEAD, n))) return { skip: 'binary' };
      return { buf: n === st.size ? buf : buf.subarray(0, n), mtime: st.mtimeMs };
    }
    const head = Buffer.allocUnsafe(HEAD);
    const h = readIntoSync(fd, head, 0, HEAD, 0);
    if (binaryHead(head, h)) return { skip: 'binary' };
    if (h < HEAD) return { buf: head.subarray(0, h), mtime: st.mtimeMs };
    const buf = Buffer.allocUnsafe(st.size);
    head.copy(buf, 0, 0, h);
    const n = h + readIntoSync(fd, buf, h, st.size - h, h);
    return { buf: buf.subarray(0, n), mtime: st.mtimeMs };
  } finally {
    try { fs.closeSync(fd); } catch { /* 忽略 */ }
  }
}

/** 在已解碼的文字中搜尋：優先使用字面搜尋 findLiteralInText，必要時退回 RegExp findInText */
function findMatches(text, re, groups, limit, literal) {
  if (literal && !groups) {
    const fast = C.findLiteralInText(text, {
      query: literal.query,
      caseSens: !!literal.caseSens,
      word: !!literal.word,
      limit,
    });
    if (fast !== null) return fast;
  }
  return C.findInText(text, re, { limit, groups });
}

/** 讀到的內容 → { matches, truncated, mtime, readOnly } 或略過原因 { skip } */
function matchIn(got, re, groups, limit, literal = null, wantText = false) {
  if (got.skip) return got;
  // 原始 Buffer 預檢：僅在區分大小寫、純 ASCII、無換行且非 UTF-16 BOM 時安全跳過解碼
  if (!wantText && literal && literal.utf8Buf && literal.caseSens && !isUtf16Bom(got.buf, got.buf.length)) {
    if (got.buf.indexOf(literal.utf8Buf) < 0) {
      return { matches: [], truncated: false, mtime: got.mtime, readOnly: '' };
    }
  }
  const doc = files.decodeForSearch(got.buf);
  if (doc.binary) return { skip: 'binary' };
  const r = findMatches(doc.text, re, groups, limit, literal);
  const res = { ...r, mtime: got.mtime, readOnly: doc.readOnly ? doc.encoding : '' };
  if (wantText) res.text = doc.text;
  return res;
}

const searchFileAsync = async (abs, re, groups, limit, literal = null, wantText = false) => (
  matchIn(await readCandidateAsync(abs), re, groups, limit, literal, wantText)
);
const searchFileSync = (abs, re, groups, limit, literal = null, wantText = false) => (
  matchIn(readCandidateSync(abs), re, groups, limit, literal, wantText)
);

/** 建立純字面搜尋的預檢輔助（utf8Buf 僅在純 ASCII 且無換行時建立，避開 CRLF/Big5/UTF-16 邊界） */
function makeLiteral(opts) {
  if (!opts || opts.regex || !opts.query) return null;
  const query = String(opts.query);
  let pureAsciiNoNl = true;
  for (let i = 0; i < query.length; i++) {
    const c = query.charCodeAt(i);
    if (c >= 0x80 || c === 10 || c === 13) { pureAsciiNoNl = false; break; }
  }
  return {
    query,
    caseSens: !!opts.caseSens,
    word: !!opts.word,
    utf8Buf: opts.caseSens && pureAsciiNoNl ? Buffer.from(query, 'ascii') : null,
  };
}

module.exports = { searchFileAsync, searchFileSync, findMatches, makeLiteral, MAX_FILE };
