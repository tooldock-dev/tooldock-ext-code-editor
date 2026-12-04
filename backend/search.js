'use strict';
/**
 * 跨檔案搜尋與取代。
 * 搜尋：走過專案檔案（套用檔案樹的排除清單與包含／排除樣式），跳過二進位與過大的檔案，
 * 以和編輯器相同的方式解碼（換行統一成 LF），所以位置可以直接對應到編輯器的內容。
 * 取代：重新讀檔，確認每一處的原文還和搜尋時一樣才寫入，並保留換行字元與 BOM。
 */
const fs = require('fs');
const path = require('path');
const C = require('../ui/code-core');
const files = require('./files');
const { Ignorer, scopeOf } = require('./ignore');

const MAX_FILE = 10 * 1024 * 1024; // 超過就不搜尋
const MAX_MATCHES = 20000; // 全部檔案合計最多列出的筆數
const MAX_SEARCH_FILES = 100000;
const CONCURRENCY = 8; // 同時讀取的檔案數
const tuning = { progressMs: 150 }; // 逐步回報的間隔（測試可調整）

const HEAD = 8000; // 判斷二進位檔讀取的前段大小（與 files.isBinary 相同）

/** 一看副檔名就知道是二進位的檔案，不必開檔（全部小寫比對） */
const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'icns', 'webp', 'tif', 'tiff', 'psd', 'heic',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war', 'ear', 'aar', 'apk', 'ipa', 'dmg', 'iso',
  'class', 'o', 'obj', 'a', 'lib', 'so', 'dylib', 'dll', 'exe', 'pcm', 'swiftmodule', 'pyc', 'pyo', 'wasm',
  'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'wav', 'flac', 'ogg', 'webm',
  'ttf', 'otf', 'woff', 'woff2', 'eot', 'sqlite', 'sqlite3', 'jks', 'keystore', 'p12',
]);

const binaryExt = (rel) => {
  const dot = rel.lastIndexOf('.');
  return dot > rel.lastIndexOf('/') + 1 && BINARY_EXT.has(rel.slice(dot + 1).toLowerCase());
};

let current = 0;

const tick = () => new Promise((r) => setImmediate(r));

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

/**
 * 讀出要搜尋的檔案內容：先讀前 8 KB 判斷是不是二進位檔，是文字檔才讀完整個檔案，
 * 避免把沒被忽略的建置產物、圖片整個讀進來。回傳 { buf, mtime } 或略過原因 { skip }。
 * 非同步讀取，搜尋時可以同時讀好幾個檔案，也不會卡住其他操作。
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
    // UTF-16 有 BOM 的檔案本來就有 NUL，交給 decodeText 判斷
    const utf16 = h >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
    if (!utf16 && files.isBinary(head.subarray(0, h))) return { skip: 'binary' };
    if (h < head.length || st.size <= HEAD) return { buf: head.subarray(0, h), mtime: st.mtimeMs };
    const buf = Buffer.allocUnsafe(st.size);
    head.copy(buf, 0, 0, h);
    const n = h + await readIntoAsync(fh, buf, h, st.size - h, h);
    return { buf: buf.subarray(0, n), mtime: st.mtimeMs };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** 讀到的內容 → { matches, truncated, mtime, readOnly } 或略過原因 { skip } */
function matchIn(got, re, opts, limit) {
  if (got.skip) return got;
  const doc = files.decodeText(got.buf);
  if (doc.binary) return { skip: 'binary' };
  const r = C.findInText(doc.text, re, { limit, groups: !!opts.regex });
  return { ...r, mtime: got.mtime, readOnly: doc.readOnly ? doc.encoding : '' };
}

/** 單一檔案：回傳 { matches, truncated, readOnly } 或略過原因 { skip } */
const searchFileAsync = async (abs, re, opts, limit) => matchIn(await readCandidateAsync(abs), re, opts, limit);

/**
 * 搜尋專案：opts = { query, regex, caseSens, word, include, exclude, skip（不搜尋的相對路徑，例如已在編輯器開啟的檔案）, only（只搜尋這些相對路徑） }
 * scopeArg：檔案樹排除清單字串，或 { exclude, patterns（搜尋排除）, gitignore }（見 ignore.js）。
 * 回傳的 hidden 是 skip 裡落在排除範圍內的路徑（畫面據此不搜尋這些已開啟的分頁），ignored 是被搜尋排除或 .gitignore 略過的項目數。
 * 新的搜尋開始時，還在跑的舊搜尋會停止並回傳 { canceled: true }。
 *
 * onProgress：有傳入時逐步回報。一開始先回報一次 { files: [], hidden }，之後大約每 tuning.progressMs 回報新找到的
 * { files, total, searched }；最後的回傳值只含還沒回報過的 files，並設 streamed: true（畫面要自己累加）。
 * 回傳的 files 依檔案清單順序排列；逐步回報時則依讀完的先後。
 */
async function search(root, opts, scopeArg, onProgress = null) {
  const scope = scopeOf(scopeArg);
  const excludeSetting = scope.exclude;
  const token = ++current;
  let re;
  try { re = C.searchRegex(opts); } catch (err) { throw new Error(`規則運算式有誤：${err.message}`); }
  if (!re) return { files: [], total: 0, searched: 0, skipped: {}, truncated: false, hidden: [], ignored: 0 };
  const keep = C.pathFilter(opts.include, opts.exclude);
  const skipSet = new Set(opts.skip || []);
  const ignore = scope.patterns || scope.gitignore ? new Ignorer(root, scope) : null;
  const skipName = files.excluder(excludeSetting);
  const hidden = Array.isArray(opts.only) ? [] : [...skipSet].filter((rel) => typeof rel === 'string'
    && (rel.split('/').some(skipName) || (ignore && ignore.pathIgnored(rel, false))));
  let list;
  let tooMany = false;
  let ignored = 0;
  // 走訪得到的清單：listFiles 不進入符號連結的資料夾，所以只有本身是符號連結的檔案要檢查是否指到專案外面；
  // 畫面給的 only 全部都要檢查。已知限制：列出之後、讀檔之前若有人把一般檔案換成指到外面的符號連結，
  // 仍會讀到外面（需本機有人刻意操作；本機編輯器可接受，換取每個檔案省一次 realpath）。
  let links = null;
  if (Array.isArray(opts.only)) list = opts.only.filter((r) => typeof r === 'string');
  else ({ files: list, truncated: tooMany, ignored, links } = files.listFiles(root, excludeSetting, MAX_SEARCH_FILES, { ignore }));
  const out = [];
  const skipped = { binary: 0, large: 0 };
  let total = 0;
  let searched = 0;
  let truncated = false;
  const resolve = files.resolver(root);
  const live = () => token === current;
  let sent = 0; // out 裡已經回報過的數量
  let lastFlush = Date.now();
  const strip = ({ i, ...f }) => f; // i 只用來排序，不送出
  const flush = () => {
    lastFlush = Date.now();
    if (!onProgress || !live() || sent === out.length) return;
    const batch = out.slice(sent).map(strip);
    sent = out.length;
    onProgress({ files: batch, total, searched });
  };
  if (onProgress) onProgress({ files: [], hidden, total: 0, searched: 0 });

  let next = 0;
  let stop = false;
  const worker = async () => {
    while (!stop) {
      if (!live()) { stop = true; return; }
      const i = next++;
      if (i >= list.length) return;
      if (i % 40 === 39) await tick(); // 都在快取時讀檔也很快完成，定期讓出給其他工作
      const rel = list[i];
      if (skipSet.has(rel) || (!opts.only && !keep(rel))) continue;
      if (binaryExt(rel)) { skipped.binary++; continue; }
      let abs;
      try { abs = links && !links.has(rel) ? path.join(root, rel) : resolve(rel); } catch { continue; }
      let r;
      try { r = await searchFileAsync(abs, re, opts, Math.max(1, MAX_MATCHES - total)); } catch { continue; }
      if (stop || !live()) return;
      if (r.skip) { if (skipped[r.skip] !== undefined) skipped[r.skip]++; continue; }
      searched++;
      let { matches } = r;
      if (total + matches.length > MAX_MATCHES) { matches = matches.slice(0, MAX_MATCHES - total); truncated = true; }
      if (matches.length) {
        out.push({ rel, file: abs, mtime: r.mtime, readOnly: r.readOnly, matches, i });
        total += matches.length;
      }
      if (r.truncated || total >= MAX_MATCHES) { truncated = true; stop = true; }
      if (Date.now() - lastFlush >= tuning.progressMs) flush();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (!live()) return { canceled: true };
  if (onProgress) {
    return { files: out.slice(sent).map(strip), streamed: true, total, searched, skipped, truncated, tooMany, hidden, ignored };
  }
  out.sort((a, b) => a.i - b.i);
  return { files: out.map(strip), total, searched, skipped, truncated, tooMany, hidden, ignored };
}

function cancel() { current++; }

/**
 * 寫入取代：items = [{ file, reps: [{ start, end, text, replacement }] }]，op 為 edits.begin() 的操作。
 * 回傳每個檔案的結果 { file, ok, count, reason }。
 */
function replaceInFiles(root, items, op) {
  const results = [];
  for (const it of items) {
    const res = { file: it.file, ok: false, count: 0 };
    results.push(res);
    try {
      if (typeof it.file !== 'string' || !path.isAbsolute(it.file) || !files.inside(root, it.file)) throw new Error('檔案不在專案資料夾內');
      const reps = Array.isArray(it.reps) ? it.reps.filter((r) => r && Number.isInteger(r.start) && Number.isInteger(r.end) && typeof r.text === 'string' && typeof r.replacement === 'string') : [];
      if (!reps.length) throw new Error('沒有要取代的內容');
      const doc = files.readText(it.file);
      if (doc.tooLarge || doc.binary) throw new Error('檔案過大或是二進位檔');
      if (doc.readOnly) throw new Error(`${doc.encoding.toUpperCase()} 編碼的檔案不能取代`);
      const text = C.applyReplacements(doc.text, reps);
      if (text === null) throw new Error('檔案在搜尋之後被修改過，請重新搜尋');
      op.write(it.file, files.encodeText(text, doc.eol, doc.bom));
      res.ok = true;
      res.count = reps.length;
    } catch (err) {
      res.reason = err.message;
    }
  }
  return results;
}

module.exports = { search, cancel, replaceInFiles, searchFileAsync, tuning, MAX_FILE, MAX_MATCHES };
