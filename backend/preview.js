'use strict';
/**
 * 預覽用的本機圖片：畫面在 tbx-ext:// 頁面裡讀不到 file:，由這裡讀檔後轉成 data: URL。
 * - 只允許圖片格式，單張上限 20 MB（同 Markdown 編輯器，平台 docs/RENDER.md〈7.4〉）
 * - 檔案在專案裡時限制在專案資料夾底下；不在專案裡（最近開啟的檔案）時限制在檔案所在的資料夾
 * - 以 realpath 比對，用符號連結跳出去的也會被擋下
 * - 結果快取到檔案修改時間改變為止
 */
const fs = require('fs');
const path = require('path');
const files = require('./files');

const MAX_ASSET = 20 * 1024 * 1024;
const CACHE_MAX = 64;

const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif',
};

const cache = new Map(); // abs → { mtime, size, url }

const mimeOf = (p) => IMAGE_MIME[path.extname(p).slice(1).toLowerCase()] || null;

function decodeSrc(src) {
  const s = String(src || '').replace(/[?#].*$/, '');
  try { return decodeURI(s); } catch { return s; }
}

/** 圖片 → data: URL；不允許或讀不到時丟出例外（訊息給使用者看） */
function assetDataUrl({ file, src, root, max = MAX_ASSET }) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('檔案路徑不正確');
  const rel = decodeSrc(src);
  if (!rel) throw new Error('沒有圖片路徑');
  const abs = path.resolve(path.dirname(file), rel);
  const mime = mimeOf(abs);
  if (!mime) throw new Error(`不支援的圖片格式：${path.basename(abs)}`);
  const base = root && path.isAbsolute(root) && safeInside(root, file) ? root : path.dirname(file);
  let st;
  try { st = fs.statSync(abs); } catch { throw new Error(`找不到圖片：${rel}`); }
  if (!safeInside(base, abs)) throw new Error(`圖片不在${base === root ? '專案' : '文件所在的'}資料夾內：${rel}`);
  if (!st.isFile()) throw new Error(`找不到圖片：${rel}`);
  if (st.size > max) throw new Error(`圖片超過 ${Math.round(max / 1024 / 1024)} MB：${rel}`);
  const hit = cache.get(abs);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.url;
  const url = `data:${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
  cache.delete(abs);
  cache.set(abs, { mtime: st.mtimeMs, size: st.size, url });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return url;
}

function safeInside(root, target) {
  try { return files.inside(root, target); } catch { return false; }
}

/**
 * 圖片分頁：讀取使用者開啟的圖片（和開啟文字檔一樣不限資料夾）。
 * 回傳 { name, mtime, size, mime, base64 }；超過上限時不讀內容，只回傳 { tooLarge: true, ... }。
 */
function readImage(file, { max = MAX_ASSET } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('檔案路徑不正確');
  const mime = mimeOf(file);
  if (!mime) throw new Error(`不支援的圖片格式：${path.basename(file)}`);
  let st;
  try { st = fs.statSync(file); } catch { throw new Error(`找不到檔案：${file}`); }
  if (!st.isFile()) throw new Error(`找不到檔案：${file}`);
  const base = { name: path.basename(file), mtime: st.mtimeMs, size: st.size, mime };
  if (st.size > max) return { ...base, tooLarge: true, max };
  return { ...base, base64: fs.readFileSync(file).toString('base64') };
}

const MAX_PDF = 50 * 1024 * 1024;

/** PDF 分頁：和 readImage 相同，上限 50 MB（與可開啟的文字檔相同） */
function readPdf(file, { max = MAX_PDF } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('檔案路徑不正確');
  if (path.extname(file).toLowerCase() !== '.pdf') throw new Error(`不是 PDF 檔案：${path.basename(file)}`);
  let st;
  try { st = fs.statSync(file); } catch { throw new Error(`找不到檔案：${file}`); }
  if (!st.isFile()) throw new Error(`找不到檔案：${file}`);
  const base = { name: path.basename(file), mtime: st.mtimeMs, size: st.size, mime: 'application/pdf' };
  if (st.size > max) return { ...base, tooLarge: true, max };
  return { ...base, base64: fs.readFileSync(file).toString('base64') };
}

module.exports = { assetDataUrl, readImage, readPdf, mimeOf, IMAGE_MIME, MAX_ASSET, MAX_PDF, _reset: () => cache.clear() };
