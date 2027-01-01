'use strict';
/**
 * 跨檔案搜尋與取代。
 * 搜尋：走過專案檔案（套用檔案樹的排除清單與包含／排除樣式），跳過二進位與過大的檔案，
 * 以和編輯器相同的方式解碼（換行統一成 LF），所以位置可以直接對應到編輯器的內容。
 * 索引：傳入 opts.index（symbols.wordFilter 的結果）時：
 *   - 範圍相同且支援 Trigram／CJK Bigram 倒排索引時，直接查詢候選檔案（含字面、片語、中文與 Regex！）；
 *   - 1–2 字元查詢或未建 Trigram 時，退回字詞袋（wordNeedles）篩選；
 *   - 命中記憶體內容快取（getContent）時直接於主執行緒用 findLiteralInText／findInText 比對（零 syscall）。
 * 平行處理：未命中記憶體快取的候選檔案夠多時，交給 worker threads（search-worker.js）同步讀檔與比對；
 *   worker 不能用時改回主執行緒的非同步讀檔。
 * 取代：重新讀檔，確認每一處的原文還和搜尋時一樣才寫入，並保留換行字元與 BOM。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../ui/code-core');
const files = require('./files');
const { Ignorer, scopeOf, scopeKey } = require('./ignore');
const { searchFileAsync, findMatches, makeLiteral, MAX_FILE } = require('./search-scan');

const MAX_MATCHES = 20000; // 全部檔案合計最多列出的筆數
const MAX_SEARCH_FILES = 100000;
const CONCURRENCY = 8; // 主執行緒同時讀取的檔案數
const CORES = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
/**
 * progressMs：逐步回報的間隔；workers：worker 數量（0 表示不用 worker）；minWorkerFiles：候選檔案少於這個數量時在主執行緒處理；
 * idleMs：worker 閒置多久後結束。測試可調整。
 */
const tuning = { progressMs: 150, workers: CORES >= 2 ? Math.min(8, CORES) : 0, minWorkerFiles: 64, idleMs: 60000 };

const { binaryExt } = files;

let current = 0;

const tick = () => new Promise((r) => setImmediate(r));

/* ───────────── worker 池 ───────────── */

const pool = { list: [], broken: false, idleTimer: null, seq: 0 };

function stopWorkers() {
  clearTimeout(pool.idleTimer);
  pool.idleTimer = null;
  for (const wk of pool.list.splice(0)) {
    for (const p of wk.pending.values()) p.reject(new Error('worker 已結束'));
    wk.pending.clear();
    wk.w.terminate().catch(() => {});
  }
}

function dropWorker(wk, err) {
  const i = pool.list.indexOf(wk);
  if (i >= 0) pool.list.splice(i, 1);
  for (const p of wk.pending.values()) p.reject(err);
  wk.pending.clear();
  wk.w.terminate().catch(() => {});
}

/** 取得 worker（不夠時建立）；不能用時回傳 null */
function workers() {
  const n = tuning.workers;
  if (pool.broken || n < 1) return null;
  clearTimeout(pool.idleTimer);
  pool.idleTimer = null;
  try {
    const { Worker } = require('worker_threads');
    while (pool.list.length < n) {
      const wk = { w: new Worker(path.join(__dirname, 'search-worker.js')), pending: new Map() };
      wk.w.unref(); // 閒置時不讓程序因為 worker 而不能結束；有工作時 ref
      wk.w.on('message', ({ id, out }) => {
        const p = wk.pending.get(id);
        if (!p) return;
        wk.pending.delete(id);
        if (!wk.pending.size) wk.w.unref();
        p.resolve(out);
      });
      wk.w.on('error', (err) => dropWorker(wk, err));
      wk.w.on('exit', () => dropWorker(wk, new Error('worker 已結束')));
      pool.list.push(wk);
    }
  } catch {
    pool.broken = true;
    stopWorkers();
    return null;
  }
  return pool.list.slice(0, n);
}

/** 所有 worker 都沒有工作時，閒置一段時間後結束 */
function idleSoon() {
  if (pool.idleTimer || pool.list.some((wk) => wk.pending.size)) return;
  pool.idleTimer = setTimeout(stopWorkers, tuning.idleMs);
  if (pool.idleTimer.unref) pool.idleTimer.unref();
}

function runChunk(wk, msg) {
  return new Promise((resolve, reject) => {
    const id = ++pool.seq;
    wk.pending.set(id, { resolve, reject });
    wk.w.ref();
    wk.w.postMessage({ ...msg, id });
  });
}

/* ───────────── 搜尋 ───────────── */

/**
 * 搜尋專案：opts = { query, regex, caseSens, word, dir（限定資料夾，相對路徑）, maxDepth（限制層數，0 不限、1 單層）, include, exclude, skip（不搜尋的相對路徑）, only（只搜尋這些相對路徑） }
 */
async function search(root, opts, scopeArg, onProgress = null, index = null) {
  const scope = scopeOf(scopeArg);
  const excludeSetting = scope.exclude;
  const token = ++current;
  let re;
  try { re = C.searchRegex(opts); } catch (err) { throw new Error(`規則運算式有誤：${err.message}`); }
  if (!re) return { files: [], total: 0, searched: 0, skipped: {}, truncated: false, hidden: [], ignored: 0 };
  const groups = !!opts.regex;
  const literal = makeLiteral(opts);
  const workerLit = literal ? { query: literal.query, caseSens: literal.caseSens, word: literal.word } : null;
  const dirNorm = C.normalizeSearchDir(opts.dir);
  if (dirNorm === null) throw new Error('搜尋資料夾必須在專案內');
  const maxDepth = C.normalizeSearchDepth(opts.maxDepth);
  const keep = C.pathFilter(opts.include, opts.exclude);
  const skipSet = new Set(opts.skip || []);
  const ignore = scope.patterns || scope.gitignore ? new Ignorer(root, scope) : null;
  const skipName = files.excluder(excludeSetting);
  const resolve = files.resolver(root);
  let startDir = dirNorm;
  if (dirNorm && !Array.isArray(opts.only)) {
    let absDir;
    try { absDir = resolve(dirNorm); } catch { throw new Error('搜尋資料夾必須在專案內'); }
    let st;
    try { st = fs.statSync(absDir); } catch { st = null; }
    if (!st || !st.isDirectory()) {
      return { files: [], total: 0, searched: 0, skipped: { binary: 0, large: 0 }, truncated: false, tooMany: false, hidden: [], ignored: 0, pruned: 0, indexed: false, fromIndex: false, missingDir: dirNorm };
    }
    try {
      const realRel = files.toRel(path.relative(fs.realpathSync(root), fs.realpathSync(absDir)));
      if (realRel && realRel.toLowerCase() === dirNorm.toLowerCase()) startDir = realRel;
    } catch { /* 沿用原字串 */ }
  }
  const inScope = C.dirDepthFilter(startDir, maxDepth);
  const hidden = Array.isArray(opts.only) ? [] : [...skipSet].filter((rel) => typeof rel === 'string'
    && (rel.split('/').some(skipName) || (ignore && ignore.pathIgnored(rel, false))));

  let list = null;
  let tooMany = false;
  let ignored = 0;
  let links = null;
  let fromIndex = false;
  let pruned = 0;
  let usedTri = false;
  let needles = null;

  if (Array.isArray(opts.only)) {
    list = opts.only.filter((r) => typeof r === 'string');
  } else if (startDir && (startDir.split('/').some(skipName) || (ignore && ignore.pathIgnored(startDir, true)))) {
    list = [];
    ignored = 1;
  } else if (index && index.list && index.key === scopeKey(scope)) {
    // 優先使用 Trigram／CJK Bigram 倒排索引直接取得候選集合（跳過走訪整份檔案清單）
    let il = null;
    if (!startDir && index.queryCandidates) {
      const tc = index.queryCandidates({ query: opts.query, regex: !!opts.regex });
      if (tc) {
        list = tc.rels;
        links = tc.links;
        tooMany = tc.truncated;
        ignored = tc.ignored;
        pruned = tc.pruned;
        fromIndex = true;
        usedTri = true;
      }
    }
    if (!usedTri) {
      il = index.list();
      if (!startDir || !il.truncated) {
        if (startDir && index.queryCandidates) {
          const tc = index.queryCandidates({ query: opts.query, regex: !!opts.regex });
          if (tc) {
            list = tc.rels;
            links = tc.links;
            tooMany = tc.truncated;
            ignored = tc.ignored;
            pruned = tc.pruned;
            fromIndex = true;
            usedTri = true;
          }
        }
        if (!usedTri) {
          ({ files: list, truncated: tooMany, ignored, links } = il);
          fromIndex = true;
        }
      } else {
        ({ files: list, truncated: tooMany, ignored, links } = files.listFiles(root, excludeSetting, MAX_SEARCH_FILES, { ignore, start: startDir, maxDepth }));
      }
    }
  } else {
    ({ files: list, truncated: tooMany, ignored, links } = files.listFiles(root, excludeSetting, MAX_SEARCH_FILES, { ignore, start: startDir, maxDepth }));
  }

  // 未走 Trigram 時（如 1–2 字元查詢），仍使用 wordBlob 預篩
  if (!usedTri && index) needles = C.wordNeedles(opts);
  const skipped = { binary: 0, large: 0 };
  const live = () => token === current;

  // 1. 挑出要讀／要比對的檔案（區分記憶體快取命中與磁碟讀取）
  const memCand = []; // [序號, 相對路徑, 絕對路徑, cached]
  const diskCand = []; // [序號, 相對路徑, 絕對路徑]
  const canUseMem = !opts.only && fromIndex && index && typeof index.getContent === 'function';
  for (let i = 0; i < list.length; i++) {
    if (i % 5000 === 4999) { await tick(); if (!live()) return { canceled: true }; }
    const rel = list[i];
    if (skipSet.has(rel) || (!opts.only && (!inScope(rel) || !keep(rel)))) continue;
    if (binaryExt(rel)) { skipped.binary++; continue; }
    if (needles && !C.blobMayMatch(index.get(rel), needles)) { pruned++; continue; }
    let abs;
    try { abs = links && !links.has(rel) ? path.join(root, rel) : resolve(rel); } catch { continue; }
    if (canUseMem) {
      const cached = index.getContent(rel);
      if (cached) {
        memCand.push([i, rel, abs, cached]);
        continue;
      }
    }
    diskCand.push([i, rel, abs]);
  }

  // 2. 讀檔與比對：結果依完成的先後交給 take
  const out = [];
  let total = 0;
  let searched = 0;
  let truncated = false;
  let stop = false;
  let sent = 0;
  let lastFlush = Date.now();
  const strip = ({ i, ...f }) => f;
  const flush = () => {
    lastFlush = Date.now();
    if (!onProgress || !live() || sent === out.length) return;
    const batch = out.slice(sent).map(strip);
    sent = out.length;
    onProgress({ files: batch, total, searched });
  };
  if (onProgress) onProgress({ files: [], hidden, total: 0, searched: 0 });

  const take = (c, r) => {
    if (stop) return;
    const [i, rel, abs] = c;
    if (r.skip) { if (skipped[r.skip] !== undefined) skipped[r.skip]++; return; }
    searched++;
    let { matches } = r;
    if (total + matches.length > MAX_MATCHES) { matches = matches.slice(0, MAX_MATCHES - total); truncated = true; }
    if (matches.length) {
      out.push({ rel, file: abs, mtime: r.mtime, readOnly: r.readOnly, matches, i });
      total += matches.length;
    }
    if (r.truncated || total >= MAX_MATCHES) { truncated = true; stop = true; }
    if (Date.now() - lastFlush >= tuning.progressMs) flush();
  };

  // 2a. 記憶體快取命中：直接主執行緒比對（零 syscall、零 worker IPC）
  if (memCand.length) {
    for (let k = 0; k < memCand.length; k++) {
      if (stop) break;
      if (k % 200 === 199) { await tick(); if (!live()) return { canceled: true }; }
      const c = memCand[k];
      const cached = c[3];
      const r = findMatches(cached.text, re, groups, Math.max(1, MAX_MATCHES - total), literal);
      take(c, { ...r, mtime: cached.mtime, readOnly: cached.readOnly || '' });
    }
  }

  // 2b. 未命中快取：走 worker threads 或主執行緒非同步讀檔
  if (!stop && diskCand.length) {
    const canPopulate = fromIndex && index && typeof index.putContent === 'function';
    let next = 0;
    const local = async () => {
      while (!stop) {
        if (!live()) { stop = true; return; }
        const k = next++;
        if (k >= diskCand.length) return;
        if (k % 40 === 39) await tick();
        let r;
        try { r = await searchFileAsync(diskCand[k][2], re, groups, Math.max(1, MAX_MATCHES - total), literal, canPopulate); } catch { continue; }
        if (stop || !live()) return;
        if (canPopulate && r && typeof r.text === 'string') {
          index.putContent(diskCand[k][1], { text: r.text, mtime: r.mtime, readOnly: r.readOnly });
          delete r.text;
        }
        take(diskCand[k], r);
      }
    };
    const ws = diskCand.length >= tuning.minWorkerFiles ? workers() : null;
    if (ws && ws.length) {
      const size = Math.max(4, Math.min(64, Math.ceil(diskCand.length / (ws.length * 8))));
      const msg = { source: re.source, flags: re.flags, groups, literal: workerLit, wantText: canPopulate };
      const drive = async (wk) => {
        while (!stop) {
          if (!live()) { stop = true; return; }
          const from = next;
          if (from >= diskCand.length) return;
          next = Math.min(diskCand.length, from + size);
          const batch = diskCand.slice(from, next);
          let res;
          try {
            res = await runChunk(wk, { ...msg, limit: Math.max(1, MAX_MATCHES - total), items: batch.map((c, k) => [k, c[2]]) });
          } catch {
            pool.broken = true;
            for (const c of batch) {
              if (stop || !live()) return;
              let r;
              try { r = await searchFileAsync(c[2], re, groups, Math.max(1, MAX_MATCHES - total), literal, canPopulate); } catch { continue; }
              if (canPopulate && r && typeof r.text === 'string') {
                index.putContent(c[1], { text: r.text, mtime: r.mtime, readOnly: r.readOnly });
                delete r.text;
              }
              take(c, r);
            }
            return;
          }
          if (!live()) { stop = true; return; }
          for (const [k, r] of res) {
            if (canPopulate && r && typeof r.text === 'string') {
              index.putContent(batch[k][1], { text: r.text, mtime: r.mtime, readOnly: r.readOnly });
              delete r.text;
            }
            take(batch[k], r);
          }
        }
      };
      await Promise.all(ws.map(drive));
      idleSoon();
      if (!stop && live() && next < diskCand.length) await Promise.all(Array.from({ length: CONCURRENCY }, local));
    } else {
      await Promise.all(Array.from({ length: CONCURRENCY }, local));
    }
  }

  if (!live()) return { canceled: true };
  // 索引的略過數量是上次完整掃描時算的，之後才出現的排除資料夾不在裡面。
  // 沒有結果時畫面靠這個數字提示使用者，所以只在這個情況重新走訪一次。
  if (!total && fromIndex && !ignored) {
    ({ ignored } = files.listFiles(root, excludeSetting, MAX_SEARCH_FILES, { ignore, start: startDir, maxDepth }));
  }
  const extra = { skipped, truncated, tooMany, hidden, ignored, pruned, indexed: usedTri || !!needles, fromIndex };
  if (onProgress) {
    return { files: out.slice(sent).map(strip), streamed: true, total, searched, ...extra };
  }
  out.sort((a, b) => a.i - b.i);
  return { files: out.map(strip), total, searched, ...extra };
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

module.exports = { search, cancel, replaceInFiles, stopWorkers, tuning, MAX_FILE, MAX_MATCHES };
