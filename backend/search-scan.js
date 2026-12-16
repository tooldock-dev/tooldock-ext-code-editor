'use strict';
/**
 * 跨檔案搜尋的單一檔案處理：讀檔（先讀前段判斷二進位）、解碼（和編輯器相同，換行統一成 LF）、比對。
 * 主執行緒用非同步版本（不卡住其他操作），搜尋 worker（search-worker.js）用同步版本（每個檔案少好幾次往返，比較快）。
 */
const fs = require('fs');
const C = require('../ui/code-core');
const files = require('./files');

const MAX_FILE = 10 * 1024 * 1024; // 超過就不搜尋
const HEAD = 8000; // 判斷二進位檔讀取的前段大小（與 files.isBinary 相同）

/** 前段 head[0..h) 判斷：UTF-16 有 BOM 的檔案本來就有 NUL，交給解碼判斷；其餘有 NUL 就是二進位檔 */
function binaryHead(head, h) {
  const utf16 = h >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
  return !utf16 && files.isBinary(head.subarray(0, h));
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
 * 讀出要搜尋的檔案內容：先讀前 8 KB 判斷是不是二進位檔，是文字檔才讀完整個檔案，
 * 避免把沒被忽略的建置產物、圖片整個讀進來。回傳 { buf, mtime } 或略過原因 { skip }。
 */
async function readCandidateAsync(abs) {
  let fh;
  try { fh = await fs.promises.open(abs, 'r'); } catch { return { skip: 'missing' }; }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { skip: 'missing' };
    if (st.size > MAX_FILE) return { skip: 'large' };
    const head = Buffer.allocUnsafe(Math.min(HEAD, st.size));
    const h = await readIntoAsync(fh, head, 0, head.length, 0);
    if (binaryHead(head, h)) return { skip: 'binary' };
    if (h < head.length || st.size <= HEAD) return { buf: head.subarray(0, h), mtime: st.mtimeMs };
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
    const head = Buffer.allocUnsafe(Math.min(HEAD, st.size));
    const h = readIntoSync(fd, head, 0, head.length, 0);
    if (binaryHead(head, h)) return { skip: 'binary' };
    if (h < head.length || st.size <= HEAD) return { buf: head.subarray(0, h), mtime: st.mtimeMs };
    const buf = Buffer.allocUnsafe(st.size);
    head.copy(buf, 0, 0, h);
    const n = h + readIntoSync(fd, buf, h, st.size - h, h);
    return { buf: buf.subarray(0, n), mtime: st.mtimeMs };
  } finally {
    try { fs.closeSync(fd); } catch { /* 忽略 */ }
  }
}

/** 讀到的內容 → { matches, truncated, mtime, readOnly } 或略過原因 { skip } */
function matchIn(got, re, groups, limit) {
  if (got.skip) return got;
  const doc = files.decodeForSearch(got.buf);
  if (doc.binary) return { skip: 'binary' };
  const r = C.findInText(doc.text, re, { limit, groups });
  return { ...r, mtime: got.mtime, readOnly: doc.readOnly ? doc.encoding : '' };
}

const searchFileAsync = async (abs, re, groups, limit) => matchIn(await readCandidateAsync(abs), re, groups, limit);
const searchFileSync = (abs, re, groups, limit) => matchIn(readCandidateSync(abs), re, groups, limit);

module.exports = { searchFileAsync, searchFileSync, MAX_FILE };
