'use strict';
/**
 * 跨檔案搜尋的 worker：收到一批檔案就同步讀檔、解碼、比對，整批回傳。
 * 訊息：{ id, source, flags, groups, limit, literal?, wantText?, items: [[序號, 絕對路徑], …] }
 *   → { id, out: [[序號, 結果], …] }
 * 結果與 search-scan.searchFileSync 相同：{ matches, truncated, mtime, readOnly, text? } 或 { skip }。
 */
const { parentPort } = require('worker_threads');
const { searchFileSync, makeLiteral } = require('./search-scan');

let last = { key: '', re: null };
let lastLit = { key: '', val: null };

parentPort.on('message', ({ id, source, flags, groups, limit, literal, wantText, items }) => {
  const key = `${flags}/${source}`;
  if (last.key !== key) last = { key, re: new RegExp(source, flags) };
  let lit = null;
  if (literal && literal.query) {
    const lk = `${literal.caseSens ? 1 : 0}:${literal.word ? 1 : 0}:${literal.query}`;
    if (lastLit.key !== lk) lastLit = { key: lk, val: makeLiteral(literal) };
    lit = lastLit.val;
  }
  const out = [];
  for (const [i, abs] of items) {
    let r;
    try { r = searchFileSync(abs, last.re, groups, limit, lit, !!wantText); } catch { r = { skip: 'error' }; }
    out.push([i, r]);
  }
  parentPort.postMessage({ id, out });
});
