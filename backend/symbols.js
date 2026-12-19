'use strict';
/**
 * 符號索引（跳到定義、符號搜尋、找呼叫者）＋ Trigram／CJK Bigram 倒排索引＋記憶體內容快取。
 * 解析規則在 ui/code-core.js 的 symbolsIn / outline（畫面也用同一份規則解析尚未儲存的分頁）。
 *
 * 保持索引最新的方式：
 *   - 全面檢查：走過專案、比對每個檔案的修改時間與大小，只重新解析有變的（第一次查詢、範圍設定改變、沒有檔案監看時）。
 *     首次大量冷建置（待解析 >= 200 檔且多核心）自動交給 index-worker.js 平行解析（用完即結束，不常駐）。
 *   - 檔案監看（configure({ watch: true })，macOS、Windows，以及 Node 20 以上的 Linux）：記下有變動的路徑，查詢時只處理這些路徑。
 *   - 這個擴充自己寫入的檔案（存檔、取代、還原…）由 files.onChange 直接通知，不必等監看事件。
 * 索引存到 configure({ dataDir }) 底下：
 *   - <sha1>.json：符號與字詞袋快取（保留版本與檢查機制）
 *   - <sha1>.tri：緊湊二進位 Trigram／CJK Bigram 倒排表側車快取
 *
 * O(1) 符號查表：
 *   - symByName: 小寫符號名 → [{ rel, sym, family }]
 *   - symByOwner: 小寫類別名 → [{ rel, sym, family }]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const C = require('../ui/code-core');
const files = require('./files');
const { Ignorer, scopeOf, scopeKey } = require('./ignore');
const { TrigramIndex, DEFAULT_MAX_CACHE_BYTES } = require('./trigram-index');

const MAX_FILE = 2 * 1024 * 1024; // 超過就不解析
const MAX_FILES = 100000;
const MAX_RESULTS = 200;
const MAX_SYMS_PER_FILE = 5000; // 產生出來的檔案（例如 boost 的前置處理標頭）可能有幾萬個，只留前面這些
const MAX_TEXT = 160; // 每個定義記住的那一行文字（顯示用）
const MAX_CACHE = 256 * 1024 * 1024; // 存檔超過這個大小就不存（每次重新啟動後重新建立）
const MAX_DIRTY = 5000; // 監看到的變動超過這麼多就改成全面檢查
const SAVE_DELAY = 3000;
const MIN_WORKER_PARSE = 200;
const CORES = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
// 擴充版本變了就不沿用存檔（解析規則可能改了）
const CACHE_VERSION = `5:${require('../package.json').version}`;
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const WATCH_PLATFORMS = new Set(['darwin', 'win32', ...(NODE_MAJOR >= 20 ? ['linux'] : [])]);

const config = { dataDir: null, watch: false, searchCacheBytes: DEFAULT_MAX_CACHE_BYTES };

/**
 * root → {
 *   files: Map<rel, { mtime, size, family, syms: [name, kind, line, col, text, owner][], words: 字詞袋|null, link: boolean }>,
 *   symByName: Map<lowerName, Array<{ rel, sym, family }>>,
 *   symByOwner: Map<lowerOwner, Array<{ rel, sym, family }>>,
 *   trigram: TrigramIndex,
 *   busy: Promise|null,
 *   listInfo: 上次全面檢查的 { truncated, ignored },
 *   key: 範圍設定（scopeKey）, full: 下次查詢要全面檢查, dirty: Set<rel>,
 *   watcher, skipName / ignore, saveTimer, built, saved
 * }
 */
const indexes = new Map();

const tick = () => new Promise((r) => setImmediate(r));

function configure({ dataDir, watch, searchCacheBytes } = {}) {
  if (dataDir !== undefined) config.dataDir = dataDir || null;
  if (watch !== undefined) config.watch = !!watch;
  if (searchCacheBytes !== undefined) {
    const bytes = Math.max(0, Number(searchCacheBytes) || 0);
    config.searchCacheBytes = bytes;
    for (const idx of indexes.values()) {
      if (idx.trigram) idx.trigram.cache.setMaxBytes(bytes);
    }
  }
}

const stats = { parsedFiles: 0, parseMs: 0 };

/* ───────────── 同步更新 symByName / symByOwner / trigram ───────────── */

/** 改用 Map<lowerKey, Set<rel>>：零 wrapper 物件，每個檔案同名符號只記一筆 rel */
function indexSymbolsForFile(idx, rel, entry) {
  const syms = entry.syms;
  if (!syms || !syms.length) return;
  for (let i = 0; i < syms.length; i++) {
    const sym = syms[i];
    const nk = String(sym[0]).toLowerCase();
    let set = idx.symByName.get(nk);
    if (!set) { set = new Set(); idx.symByName.set(nk, set); }
    set.add(rel);
    const owner = sym[5];
    if (owner) {
      const ok = String(owner).toLowerCase();
      let oset = idx.symByOwner.get(ok);
      if (!oset) { oset = new Set(); idx.symByOwner.set(ok, oset); }
      oset.add(rel);
    }
  }
}

function unindexSymbolsForFile(idx, rel, prev) {
  const syms = prev && prev.syms;
  if (!syms || !syms.length) return;
  for (let i = 0; i < syms.length; i++) {
    const sym = syms[i];
    const nk = String(sym[0]).toLowerCase();
    const set = idx.symByName.get(nk);
    if (set) {
      set.delete(rel);
      if (!set.size) idx.symByName.delete(nk);
    }
    const owner = sym[5];
    if (owner) {
      const ok = String(owner).toLowerCase();
      const oset = idx.symByOwner.get(ok);
      if (oset) {
        oset.delete(rel);
        if (!oset.size) idx.symByOwner.delete(ok);
      }
    }
  }
}

function setFileEntry(idx, rel, entry, { text = null, readOnly = '', unknown = false, updateTrigram = true, preKeys = null, deferCompact = false } = {}) {
  const prev = idx.files.get(rel);
  if (prev) unindexSymbolsForFile(idx, rel, prev);
  idx.files.set(rel, entry);
  indexSymbolsForFile(idx, rel, entry);
  if (updateTrigram) {
    idx.trigram.addOrUpdate(rel, {
      text,
      mtime: entry.mtime,
      readOnly,
      link: !!entry.link,
      unknown,
      cacheText: config.searchCacheBytes > 0,
      preKeys,
      deferCompact,
    });
  }
}

function deleteFileEntry(idx, rel) {
  const prev = idx.files.get(rel);
  if (!prev) return false;
  unindexSymbolsForFile(idx, rel, prev);
  idx.files.delete(rel);
  idx.trigram.remove(rel);
  return true;
}

function parseFile(abs, rel, st, link) {
  const lang = C.langFor(rel);
  const family = C.symbolFamily(lang);
  const entry = { mtime: st.mtimeMs, size: st.size, family, syms: [], words: null, link: !!link };
  if (st.size > MAX_FILE) return { entry, text: null, readOnly: '', unknown: true };
  let doc;
  try { doc = files.decodeForSearch(fs.readFileSync(abs)); } catch { return { entry, text: null, readOnly: '', unknown: true }; }
  if (doc.binary) return { entry, text: null, readOnly: '', unknown: true };
  const t0 = Date.now();
  entry.words = C.wordBlob(doc.text);
  if (family) {
    entry.syms = C.outline(doc.text, lang).slice(0, MAX_SYMS_PER_FILE)
      .map((s) => [s.name, s.kind, s.line, s.col, s.text.length > MAX_TEXT ? s.text.slice(0, MAX_TEXT) : s.text, s.owner]);
  }
  stats.parsedFiles++;
  stats.parseMs += Date.now() - t0;
  return { entry, text: doc.text, readOnly: doc.readOnly ? doc.encoding : '', unknown: false };
}

/** 一看副檔名就知道是二進位的檔案不放進索引（與 search.js 相同的清單） */
const indexable = (rel) => !files.binaryExt(rel);

/* ───────────── 平行解析 workers（首次冷建置用完即結束） ───────────── */

async function parseFilesParallel(items) {
  const n = Math.min(8, Math.max(2, CORES));
  if (items.length < MIN_WORKER_PARSE || CORES < 2) return null;
  let Worker;
  try { ({ Worker } = require('worker_threads')); } catch { return null; }
  const workerPath = path.join(__dirname, 'index-worker.js');
  const wantText = config.searchCacheBytes > 0;
  const size = Math.max(16, Math.min(128, Math.ceil(items.length / (n * 4))));
  const results = [];
  let next = 0;
  let seq = 0;
  const pool = [];
  try {
    for (let i = 0; i < n; i++) {
      pool.push(new Worker(workerPath));
    }
    const drive = async (w) => {
      const pending = new Map();
      w.on('message', ({ id, out }) => {
        const p = pending.get(id);
        if (p) { pending.delete(id); p.resolve(out); }
      });
      w.on('error', (err) => {
        for (const p of pending.values()) p.reject(err);
        pending.clear();
      });
      while (next < items.length) {
        const from = next;
        next = Math.min(items.length, from + size);
        const batch = items.slice(from, next);
        const id = ++seq;
        const out = await new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          w.postMessage({ id, items: batch, wantText });
        });
        for (const r of out) results.push(r);
      }
    };
    await Promise.all(pool.map(drive));
    return results;
  } catch {
    return null;
  } finally {
    await Promise.all(pool.map((w) => w.terminate().catch(() => {})));
  }
}

/* ───────────── 存檔（.json ＋ .tri 側車） ───────────── */

function cacheFile(root) {
  if (!config.dataDir) return null;
  const h = crypto.createHash('sha1').update(root).digest('hex').slice(0, 20);
  return path.join(config.dataDir, 'symbols', `${h}.json`);
}

function triCacheFile(root) {
  const f = cacheFile(root);
  return f ? f.replace(/\.json$/, '.tri') : null;
}

function load(idx, root) {
  const f = cacheFile(root);
  if (!f) return;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (j.v !== CACHE_VERSION || j.root !== root || !Array.isArray(j.files)) return;
    // 嘗試載入 .tri 二進位側車快取
    let triLoaded = false;
    const tf = triCacheFile(root);
    if (tf && fs.existsSync(tf)) {
      try {
        triLoaded = idx.trigram.deserialize(fs.readFileSync(tf), { cacheVersion: CACHE_VERSION, root });
      } catch { triLoaded = false; }
    }
    for (const [rel, mtime, size, family, syms, words, link] of j.files) {
      const entry = { mtime, size, family, syms, words: words ?? null, link: !!link };
      idx.files.set(rel, entry);
      indexSymbolsForFile(idx, rel, entry);
      if (!triLoaded) {
        // 側車遺失或損毀：保守標記為 unknown，待第一次讀取或重建補齊
        idx.trigram.addOrUpdate(rel, { text: null, mtime, link: !!link, unknown: true, cacheText: false });
      }
    }
    if (j.listInfo) idx.listInfo = j.listInfo;
    idx.key = j.key;
    idx.saved = true;
    idx.triReady = triLoaded;
  } catch { /* 沒有存檔或格式不對：重新建立 */ }
}

function save(idx, root) {
  clearTimeout(idx.saveTimer);
  idx.saveTimer = null;
  const f = cacheFile(root);
  if (!f || !indexes.has(root)) return;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const savedAt = Date.now();
    const list = [];
    for (const [rel, e] of idx.files) list.push(e.link ? [rel, e.mtime, e.size, e.family, e.syms, e.words, 1] : [rel, e.mtime, e.size, e.family, e.syms, e.words]);
    const json = JSON.stringify({ v: CACHE_VERSION, root, key: idx.key, savedAt, listInfo: idx.listInfo, files: list });
    const tf = triCacheFile(root);
    if (json.length > MAX_CACHE) {
      fs.rmSync(f, { force: true });
      if (tf) fs.rmSync(tf, { force: true });
      return;
    }
    files.writeAtomic(f, json);
    if (tf && idx.triReady) {
      const triBuf = idx.trigram.serialize({ cacheVersion: CACHE_VERSION, root, savedAt });
      if (triBuf.length <= MAX_CACHE) files.writeAtomic(tf, triBuf);
      else fs.rmSync(tf, { force: true });
    }
  } catch { /* 存不了就算了，下次重新建立 */ }
}

function saveSoon(idx, root) {
  if (!config.dataDir || idx.saveTimer) return;
  idx.saveTimer = setTimeout(() => save(idx, root), SAVE_DELAY);
  if (idx.saveTimer.unref) idx.saveTimer.unref();
}

/* ───────────── 檔案監看 ───────────── */

function markDirty(idx, rel) {
  if (idx.full) return;
  if (idx.dirty.size >= MAX_DIRTY) { idx.full = true; idx.dirty.clear(); return; }
  idx.dirty.add(rel);
}

function onWatch(idx, name) {
  if (name == null) { idx.full = true; return; }
  const rel = String(name).split(path.sep).join('/').replace(/\/+$/, '');
  if (!rel) { idx.full = true; return; }
  const parts = rel.split('/');
  if (idx.skipName && parts.some(idx.skipName)) return;
  if (parts[parts.length - 1] === '.gitignore') { idx.full = true; return; }
  const parent = parts.slice(0, -1).join('/');
  if (parent && idx.ignore && idx.ignore.pathIgnored(parent, true)) return;
  markDirty(idx, rel);
}

function startWatch(idx, root) {
  if (!config.watch || !WATCH_PLATFORMS.has(process.platform)) return;
  try {
    const w = fs.watch(root, { recursive: true, persistent: false }, (_ev, name) => onWatch(idx, name));
    w.on('error', () => {
      try { w.close(); } catch { /* 忽略 */ }
      if (idx.watcher === w) idx.watcher = null;
      idx.full = true;
    });
    idx.watcher = w;
  } catch {
    idx.watcher = null;
  }
}

// 這個擴充自己改了檔案：直接記下來
files.onChange((abs) => {
  for (const [root, idx] of indexes) {
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    markDirty(idx, rel.split(path.sep).join('/'));
  }
});

function getIndex(root) {
  let idx = indexes.get(root);
  if (!idx) {
    idx = {
      files: new Map(),
      symByName: new Map(),
      symByOwner: new Map(),
      trigram: new TrigramIndex({ maxCacheBytes: config.searchCacheBytes }),
      busy: null,
      key: null,
      full: true,
      dirty: new Set(),
      watcher: null,
      skipName: null,
      ignore: null,
      saveTimer: null,
      listInfo: { truncated: false, ignored: 0 },
      triReady: false,
    };
    indexes.set(root, idx);
    load(idx, root);
    startWatch(idx, root);
  }
  return idx;
}

/* ───────────── 更新索引 ───────────── */

/** 檢查一個檔案（link：本身是符號連結）：回傳 1 表示重新解析了 */
function updateFile(idx, root, rel, link) {
  const abs = path.join(root, rel);
  let st;
  try { st = fs.statSync(abs); } catch { st = null; }
  if (!st || !st.isFile()) { deleteFileEntry(idx, rel); return 0; }
  const old = idx.files.get(rel);
  if (old && old.mtime === st.mtimeMs && old.size === st.size) {
    old.link = !!link;
    idx.trigram.setLink(rel, !!link);
    return 0;
  }
  const p = parseFile(abs, rel, st, link);
  setFileEntry(idx, rel, p.entry, { text: p.text, readOnly: p.readOnly, unknown: p.unknown });
  return 1;
}

/** 移除 prefix 本身與底下所有項目；回傳移除的數量 */
function removeUnder(idx, prefix, keep) {
  let n = 0;
  for (const rel of [...idx.files.keys()]) {
    if ((!prefix || rel === prefix || rel.startsWith(`${prefix}/`)) && !(keep && keep.has(rel))) {
      if (deleteFileEntry(idx, rel)) n++;
    }
  }
  return n;
}

/** 走過 start 資料夾（'' 為整個專案）底下，更新改過的檔案、移除不存在或不在範圍內的 */
async function scanDir(idx, root, scope, ignore, start) {
  const { files: list, truncated, ignored, links } = files.listFiles(root, scope.exclude, MAX_FILES, { ignore, start });
  if (!start) idx.listInfo = { truncated, ignored };
  const alive = new Set();
  const toParse = [];
  for (let i = 0; i < list.length; i++) {
    if (i % 500 === 499) await tick();
    const rel = list[i];
    if (!indexable(rel)) continue;
    alive.add(rel);
    const abs = path.join(root, rel);
    const link = links.has(rel);
    let st;
    try { st = fs.statSync(abs); } catch { st = null; }
    if (!st || !st.isFile()) { deleteFileEntry(idx, rel); alive.delete(rel); continue; }
    const old = idx.files.get(rel);
    if (old && old.mtime === st.mtimeMs && old.size === st.size) {
      old.link = link;
      idx.trigram.setLink(rel, link);
      continue;
    }
    toParse.push([rel, abs, st.mtimeMs, st.size, link]);
  }

  let parsed = 0;
  if (toParse.length) {
    const par = await parseFilesParallel(toParse);
    if (par) {
      for (let i = 0; i < par.length; i++) {
        if (i % 200 === 199) await tick();
        const r = par[i];
        const entry = { mtime: r.mtime, size: r.size, family: r.family, syms: r.syms, words: r.words, link: !!r.link };
        stats.parsedFiles++;
        stats.parseMs += r.parseMs;
        const preKeys = r.keysOverflow || r.unknown ? null : { ascii: r.asciiKeys, cjk: r.cjkKeys };
        const isUnknown = r.unknown || r.keysOverflow;
        setFileEntry(idx, r.rel, entry, { text: r.text, readOnly: r.readOnly, unknown: isUnknown, preKeys, deferCompact: true });
        parsed++;
      }
    } else {
      for (let i = 0; i < toParse.length; i++) {
        if (i % 200 === 199) await tick();
        const [rel, abs, mtime, size, link] = toParse[i];
        const p = parseFile(abs, rel, { mtimeMs: mtime, size }, link);
        setFileEntry(idx, rel, p.entry, { text: p.text, readOnly: p.readOnly, unknown: p.unknown, deferCompact: true });
        parsed++;
      }
    }
  }
  const removed = removeUnder(idx, start, alive);
  if (!start) idx.triReady = true;
  if (idx.trigram.dirtyDocs.size || idx.trigram.relById.length !== idx.trigram.aliveCount) idx.trigram.compact();
  return { parsed, removed };
}

/** 只處理監看到的變動 */
async function scanDirty(idx, root, scope, ignore, dirty) {
  let parsed = 0;
  let removed = 0;
  const skipName = files.excluder(scope.exclude);
  for (let i = 0; i < dirty.length; i++) {
    if (i % 200 === 199) await tick();
    const rel = dirty[i];
    if (rel.split('/').some(skipName)) continue;
    let st;
    try { st = fs.lstatSync(path.join(root, rel)); } catch { st = null; }
    if (!st) { removed += removeUnder(idx, rel); continue; }
    const link = st.isSymbolicLink();
    if (link) { try { st = fs.statSync(path.join(root, rel)); } catch { /* 斷掉的連結：updateFile 會移除 */ } }
    if (st.isDirectory()) {
      if (link) { removed += removeUnder(idx, rel); continue; }
      if (ignore && ignore.pathIgnored(rel, true)) { removed += removeUnder(idx, rel); continue; }
      const r = await scanDir(idx, root, scope, ignore, rel);
      parsed += r.parsed;
      removed += r.removed;
    } else if (!indexable(rel) || (ignore && ignore.pathIgnored(rel, false))) {
      if (deleteFileEntry(idx, rel)) removed++;
    } else {
      parsed += updateFile(idx, root, rel, link);
    }
  }
  return { parsed, removed };
}

/**
 * 建立或更新索引。scopeArg：檔案樹排除清單字串，或 { exclude, patterns, gitignore }（見 ignore.js）。
 * 回傳 { files, parsed, removed, mode（full／dirty／none）, ms }
 */
async function refresh(root, scopeArg) {
  const idx = getIndex(root);
  if (idx.busy) return idx.busy;
  idx.busy = (async () => {
    const t0 = Date.now();
    const scope = scopeOf(scopeArg);
    const key = scopeKey(scope);
    if (idx.key !== key) { idx.key = key; idx.full = true; }
    if (!idx.watcher) idx.full = true;
    const ignore = scope.patterns || scope.gitignore ? new Ignorer(root, scope) : null;
    idx.skipName = files.excluder(scope.exclude);
    idx.ignore = ignore;
    let mode = 'none';
    let r = { parsed: 0, removed: 0 };
    if (idx.full) {
      mode = 'full';
      idx.full = false;
      idx.dirty.clear();
      r = await scanDir(idx, root, scope, ignore, '');
    } else if (idx.dirty.size) {
      mode = 'dirty';
      const dirty = [...idx.dirty];
      idx.dirty.clear();
      r = await scanDirty(idx, root, scope, ignore, dirty);
    }
    if (mode === 'full') idx.built = true;
    if (r.parsed || r.removed || (mode === 'full' && !idx.saved)) { saveSoon(idx, root); idx.saved = true; }
    return { files: idx.files.size, parsed: r.parsed, removed: r.removed, mode, ms: Date.now() - t0 };
  })();
  try { return await idx.busy; } finally { idx.busy = null; }
}

/**
 * 找名稱的定義：O(1) 透過 symByName 查詢。
 * opts = { name, ci（不分大小寫）, skip（不查的相對路徑，例如尚未儲存的分頁，由畫面自己解析） }
 */
async function definitions(root, scopeArg, { name, ci = false, skip = [] }) {
  if (typeof name !== 'string' || !name || name.length > 200) return { items: [], stats: null };
  const st = await refresh(root, scopeArg);
  const idx = indexes.get(root);
  const skipSet = new Set(skip);
  const wantLower = name.toLowerCase();
  const relSet = idx.symByName.get(wantLower);
  const items = [];
  if (relSet) {
    for (const rel of relSet) {
      if (skipSet.has(rel)) continue;
      const f = idx.files.get(rel);
      if (!f) continue;
      for (let i = 0; i < f.syms.length; i++) {
        const s = f.syms[i];
        if (ci ? s[0].toLowerCase() !== wantLower : s[0] !== name) continue;
        items.push({ rel, file: path.join(root, rel), name: s[0], kind: s[1], line: s[2], col: s[3], text: s[4], owner: s[5] || '', family: f.family });
        if (items.length >= MAX_RESULTS) return { items, stats: st, truncated: true };
      }
    }
  }
  return { items, stats: st };
}

/**
 * 跨檔案搜尋用的索引篩選器與記憶體內容快取。
 * 索引已經建立過（或從存檔載入）時，先更新索引再回傳篩選器物件；
 * 索引還沒建立時回傳 null，並在背景開始建立（這次搜尋照舊讀每個檔案）。
 */
async function wordFilter(root, scopeArg) {
  const idx = getIndex(root);
  const key = scopeKey(scopeOf(scopeArg));
  const ready = idx.key === key && idx.files.size > 0 && (idx.saved || idx.built);
  if (!ready) {
    refresh(root, scopeArg).then(() => { const i = indexes.get(root); if (i) i.built = true; }).catch(() => {});
    return null;
  }
  const r = await refresh(root, scopeArg);
  return {
    get: (rel) => { const e = idx.files.get(rel); return e ? e.words : undefined; },
    stats: r,
    key,
    /** 索引的檔案清單（已排除二進位副檔名），格式同 files.listFiles */
    list: () => {
      const list = [];
      const links = new Set();
      for (const [rel, e] of idx.files) { list.push(rel); if (e.link) links.add(rel); }
      return { files: list, links, ...idx.listInfo };
    },
    /** 使用 Trigram／CJK Bigram 倒排表篩選候選檔案（支援字面、片語、中文與 Regex） */
    queryCandidates: (opts) => {
      if (!idx.triReady) return null;
      const tri = idx.trigram.query(opts);
      if (tri) return { ...tri, ...idx.listInfo };
      return null;
    },
    /** 記憶體內容快取命中（零 syscall） */
    getContent: (rel) => idx.trigram.getContent(rel),
    /** 將磁碟讀取的內容補回記憶體 LRU 快取 */
    putContent: (rel, entry) => idx.trigram.putContent(rel, entry),
  };
}

/**
 * 符號搜尋（整個專案）：優先使用 symByOwner（類別.方法）或 symByName（依唯一名稱計算一次 fuzzyScore）。
 */
async function workspaceSymbols(root, scopeArg, { query = '', skip = [], limit = MAX_RESULTS, kinds = null } = {}) {
  const pq = C.parseSymbolQuery(query);
  if (!pq.name && !pq.owner) return { items: [], stats: null };
  const st = await refresh(root, scopeArg);
  const idx = indexes.get(root);
  const skipSet = new Set(skip);
  const kindSet = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
  const all = [];

  if (pq.owner) {
    // 先對唯一小寫 owner 鍵做子序列預篩（保留 camelCase 判斷交給精確 fuzzyScore）
    const oLower = pq.owner.toLowerCase();
    const ownerSubseq = (key) => {
      let j = 0;
      for (let i = 0; i < key.length && j < oLower.length; i++) {
        if (key.charCodeAt(i) === oLower.charCodeAt(j)) j++;
      }
      return j === oLower.length;
    };
    const candRels = new Set();
    const matchedOwners = new Set();
    for (const [ownerKey, relSet] of idx.symByOwner) {
      if (!ownerSubseq(ownerKey)) continue;
      matchedOwners.add(ownerKey);
      for (const rel of relSet) if (!skipSet.has(rel)) candRels.add(rel);
    }
    const ownerScoreCache = new Map();
    for (const rel of candRels) {
      const f = idx.files.get(rel);
      if (!f) continue;
      for (let i = 0; i < f.syms.length; i++) {
        const s = f.syms[i];
        if (!s[5] || !matchedOwners.has(s[5].toLowerCase())) continue;
        if (kindSet && !kindSet.has(s[1])) continue;
        let oScore = ownerScoreCache.get(s[5]);
        if (oScore === undefined) {
          oScore = C.fuzzyScore(s[5], pq.owner);
          ownerScoreCache.set(s[5], oScore);
        }
        if (oScore < 600) continue;
        const nm = pq.name ? C.fuzzyScore(s[0], pq.name) : 500;
        if (nm < 0) continue;
        all.push({ rel, s, family: f.family, score: nm + oScore / 10 });
      }
    }
  } else {
    // 先對唯一小寫名稱鍵做模糊快篩（只有可能符合的名稱才展開 rel 與評分）
    const qLower = pq.name.toLowerCase();
    const subseqMatch = (key) => {
      let j = 0;
      for (let i = 0; i < key.length && j < qLower.length; i++) {
        if (key.charCodeAt(i) === qLower.charCodeAt(j)) j++;
      }
      return j === qLower.length;
    };
    const candRels = new Set();
    const matchedNames = new Set();
    for (const [nk, relSet] of idx.symByName) {
      if (!subseqMatch(nk)) continue;
      matchedNames.add(nk);
      for (const rel of relSet) if (!skipSet.has(rel)) candRels.add(rel);
    }
    const scoreByExactName = new Map();
    for (const rel of candRels) {
      const f = idx.files.get(rel);
      if (!f) continue;
      for (let i = 0; i < f.syms.length; i++) {
        const s = f.syms[i];
        if (!matchedNames.has(s[0].toLowerCase())) continue;
        if (kindSet && !kindSet.has(s[1])) continue;
        let score = scoreByExactName.get(s[0]);
        if (score === undefined) {
          score = C.fuzzyScore(s[0], pq.name);
          scoreByExactName.set(s[0], score);
        }
        if (score < 0) continue;
        all.push({ rel, s, family: f.family, score });
      }
    }
  }

  all.sort((a, b) => b.score - a.score || a.s[0].length - b.s[0].length || a.rel.length - b.rel.length);
  const items = all.slice(0, limit).map(({ rel, s, family, score }) => ({
    rel, file: path.join(root, rel), name: s[0], kind: s[1], line: s[2], col: s[3], text: s[4], owner: s[5] || '', family, score,
  }));
  return { items, stats: st, total: all.length, truncated: all.length > limit };
}

const MAX_SUBTYPES = 500;

/** 類別與它的子類別、實作類別的名稱 */
function subtypes(idx, owner) {
  const decl = [];
  for (const f of idx.files.values()) {
    for (const s of f.syms) if (s[1] === '類別' || s[1] === '型別') decl.push(s);
  }
  const out = new Set([owner]);
  let frontier = [owner];
  while (frontier.length && out.size < MAX_SUBTYPES) {
    const re = new RegExp(`(?:\\bextends\\b|\\bimplements\\b|:)[^{]*?(?<![\\w$])(?:${frontier.map((n) => n.replace(/\$/g, '\\$')).join('|')})(?![\\w$])`);
    frontier = [];
    for (const s of decl) {
      if (out.has(s[0])) continue;
      const head = s[4].slice(s[4].indexOf(s[0]) + s[0].length);
      if (re.test(head)) { out.add(s[0]); frontier.push(s[0]); if (out.size >= MAX_SUBTYPES) break; }
    }
  }
  return out;
}

const READ_CONCURRENCY = 8;
const MAX_CALLER_GROUPS = 5000;

/**
 * 找呼叫者：優先用 Trigram 倒排索引挑出候選檔案，再優先命中記憶體內容快取（零 syscall）。
 */
async function callers(root, scopeArg, { name, owner = '', ci = false, skip = [] } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z_$][\w$-]{0,199}$/.test(name)) return { items: [], stats: null };
  const t0 = Date.now();
  const index = await refresh(root, scopeArg);
  const idx = indexes.get(root);
  const skipSet = new Set(skip);
  const needle = `\n${name.toLowerCase()}\n`;
  const ownerNeedles = owner ? [...subtypes(idx, owner)].map((n) => `\n${n.toLowerCase()}\n`) : [];

  const list = [];
  const tri = idx.triReady && name.length >= 3 ? idx.trigram.query({ query: name, regex: false }) : null;
  if (tri) {
    for (let i = 0; i < tri.rels.length; i++) {
      const rel = tri.rels[i];
      if (skipSet.has(rel)) continue;
      const f = idx.files.get(rel);
      if (!f || !f.family) continue;
      if (f.words != null && !f.words.includes(needle)) continue;
      list.push([rel, f]);
    }
  } else {
    for (const [rel, f] of idx.files) {
      if (!f.family || skipSet.has(rel)) continue;
      if (f.words != null && !f.words.includes(needle)) continue;
      list.push([rel, f]);
    }
  }

  const items = [];
  let next = 0;
  let scanned = 0;
  let truncated = false;
  const worker = async () => {
    while (next < list.length) {
      const [rel, f] = list[next++];
      const abs = path.join(root, rel);
      let text;
      const cached = idx.trigram.getContent(rel);
      if (cached) {
        text = cached.text;
      } else {
        let buf;
        try {
          const st = await fs.promises.stat(abs);
          if (st.size > MAX_FILE) continue;
          buf = await fs.promises.readFile(abs);
        } catch { continue; }
        const doc = files.decodeForSearch(buf);
        if (doc.binary) continue;
        text = doc.text;
        idx.trigram.putContent(rel, { text, mtime: f.mtime, readOnly: doc.readOnly ? doc.encoding : '' });
      }
      scanned++;
      const sites = C.callSitesIn(text, C.langFor(rel), name, { ci });
      if (!sites.length) continue;
      const likely = !ownerNeedles.length || f.words == null || ownerNeedles.some((n) => f.words.includes(n));
      for (const g of C.groupCalls(sites)) items.push({ rel, file: abs, family: f.family, likely, ...g });
      if (items.length >= MAX_CALLER_GROUPS) { truncated = true; break; }
    }
  };
  await Promise.all(Array.from({ length: READ_CONCURRENCY }, worker));
  items.sort((a, b) => (b.likely - a.likely) || a.rel.localeCompare(b.rel) || ((a.caller ? a.caller.line : 0) - (b.caller ? b.caller.line : 0)));
  return { items, truncated, stats: { files: idx.files.size, candidates: list.length, scanned, ms: Date.now() - t0, index } };
}

/** 索引的統計（評估用） */
function indexStats(root) {
  const idx = indexes.get(root);
  if (!idx) return null;
  let words = 0, syms = 0, unknown = 0;
  for (const f of idx.files.values()) { if (f.words == null) unknown++; else words += f.words.length; syms += f.syms.length; }
  return {
    files: idx.files.size,
    wordBytes: words,
    syms,
    unknown,
    ...stats,
    trigram: idx.trigram.stats(),
  };
}

function closeIndex(root, idx, purge) {
  if (idx.watcher) { try { idx.watcher.close(); } catch { /* 忽略 */ } }
  clearTimeout(idx.saveTimer);
  if (purge) {
    const f = cacheFile(root);
    if (f) fs.rmSync(f, { force: true });
    const tf = triCacheFile(root);
    if (tf) fs.rmSync(tf, { force: true });
  }
  indexes.delete(root);
}

/** 丟掉索引；purge 時連存檔（.json 與 .tri）一起刪除（移除專案時） */
function forget(root, { purge = false } = {}) {
  if (root) {
    const idx = indexes.get(root);
    if (idx) closeIndex(root, idx, purge);
    else if (purge) {
      const f = cacheFile(root);
      if (f) fs.rmSync(f, { force: true });
      const tf = triCacheFile(root);
      if (tf) fs.rmSync(tf, { force: true });
    }
    return;
  }
  for (const [r, idx] of [...indexes]) closeIndex(r, idx, purge);
}

/** 擴充停止：把還沒存的索引寫進存檔、停止監看 */
function close() {
  for (const [root, idx] of [...indexes]) {
    if (idx.saveTimer) save(idx, root);
    closeIndex(root, idx, false);
  }
}

module.exports = { configure, refresh, definitions, wordFilter, workspaceSymbols, callers, indexStats, forget, close, MAX_FILE, _indexes: indexes, _cacheFile: cacheFile, _triCacheFile: triCacheFile };
