'use strict';
/**
 * 符號與 Trigram 索引的冷建置 worker：
 * 收到一批 [rel, abs, mtime, size, link]，同步讀檔、decodeForSearch、計算 wordBlob、
 * outline（僅程式語言）與 ASCII trigram / CJK bigram 鍵（Uint32Array），整批回傳。
 * 即使 wantText === false（searchCacheMB = 0），仍會回傳已萃取的 trigram keys，
 * 避免停用記憶體快取時誤關 Trigram 倒排索引，同時消除全文 IPC 與主執行緒單執行緒建表瓶頸。
 */
const fs = require('fs');
const { parentPort } = require('worker_threads');
const C = require('../ui/code-core');
const files = require('./files');
const { extractKeysFromText } = require('./trigram-index');

const MAX_FILE = 2 * 1024 * 1024;
const MAX_SYMS_PER_FILE = 5000;
const MAX_TEXT = 160;

parentPort.on('message', ({ id, items, wantText }) => {
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const [rel, abs, mtime, size, link] = items[i];
    const lang = C.langFor(rel);
    const family = C.symbolFamily(lang);
    const entry = {
      rel,
      mtime,
      size,
      family,
      syms: [],
      words: null,
      link: !!link,
      readOnly: '',
      unknown: true,
      text: null,
      asciiKeys: null,
      cjkKeys: null,
      keysOverflow: false,
      parseMs: 0,
    };
    if (size > MAX_FILE) {
      out.push(entry);
      continue;
    }
    let buf;
    try { buf = fs.readFileSync(abs); } catch { out.push(entry); continue; }
    const doc = files.decodeForSearch(buf);
    if (doc.binary) {
      out.push(entry);
      continue;
    }
    const t0 = Date.now();
    entry.words = C.wordBlob(doc.text);
    if (family) {
      entry.syms = C.outline(doc.text, lang).slice(0, MAX_SYMS_PER_FILE)
        .map((s) => [s.name, s.kind, s.line, s.col, s.text.length > MAX_TEXT ? s.text.slice(0, MAX_TEXT) : s.text, s.owner]);
    }
    const keys = extractKeysFromText(doc.text);
    if (keys) {
      if (keys.ascii.size) entry.asciiKeys = Uint32Array.from(keys.ascii);
      if (keys.cjk.size) entry.cjkKeys = Uint32Array.from(keys.cjk);
    } else {
      entry.keysOverflow = true;
    }
    entry.parseMs = Date.now() - t0;
    entry.readOnly = doc.readOnly ? doc.encoding : '';
    entry.unknown = false;
    if (wantText) entry.text = doc.text;
    out.push(entry);
  }
  parentPort.postMessage({ id, out });
});
