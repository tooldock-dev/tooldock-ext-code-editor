'use strict';
/**
 * Content-Addressed 編譯產物快取（CAS）：
 *   - 存放於 <lay.work>/cas/（位於 .devloop/run/，已被 .gitignore 忽略且 cache.clear(['projectRun']) 會自動清理）
 *   - 附模組內小型記憶體 LRU（預設上限 32 MB，磁碟上限 64 MB）
 *   - 命中時直接還原 .class（若磁碟已存在且位元組相同甚至跳過寫入），完全跳過 javac（< 1～2 ms！）
 *   - 快取鍵涵蓋：JDK 識別、編譯選項、classpath 指紋、每個待編譯 .java 的相對路徑與內容 SHA-256、
 *     以及模組內其他類別的 ABI 摘要。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_MEM_BYTES = 32 * 1024 * 1024;
const DEFAULT_DISK_BYTES = 64 * 1024 * 1024;

function computeKey({ jdkId, optsKey, cpKey, sourcesWithSha, depAbiDigest = '' }) {
  const h = crypto.createHash('sha256');
  h.update(`v1|jdk:${jdkId}|opts:${optsKey}|cp:${cpKey}|dep:${depAbiDigest}\n`);
  const sorted = sourcesWithSha.slice().sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const s of sorted) h.update(`${s.rel}:${s.sha}\n`);
  return h.digest('hex');
}

class BuildCache {
  constructor(workDir, { maxMemBytes = DEFAULT_MEM_BYTES, maxDiskBytes = DEFAULT_DISK_BYTES } = {}) {
    this.dir = path.join(workDir, 'cas');
    this.maxMemBytes = maxMemBytes;
    this.maxDiskBytes = maxDiskBytes;
    this.mem = new Map(); // key -> { bytes, files: [{ rel, buf }], diagnostics }
    this.memBytes = 0;
  }

  _entryPath(key) {
    return path.join(this.dir, key.slice(0, 2), `${key}.bin`);
  }

  _memSet(key, rec) {
    if (this.maxMemBytes <= 0 || rec.bytes > this.maxMemBytes) return;
    const prev = this.mem.get(key);
    if (prev) { this.memBytes -= prev.bytes; this.mem.delete(key); }
    this.mem.set(key, rec);
    this.memBytes += rec.bytes;
    if (this.memBytes > this.maxMemBytes) {
      for (const [k, v] of this.mem) {
        this.mem.delete(k);
        this.memBytes -= v.bytes;
        if (this.memBytes <= this.maxMemBytes) break;
      }
    }
  }

  /** 查詢快取；回傳 { files: [{ rel, buf }], diagnostics } 或 null */
  get(key) {
    const m = this.mem.get(key);
    if (m) {
      this.mem.delete(key);
      this.mem.set(key, m);
      return m;
    }
    const p = this._entryPath(key);
    let buf;
    try { buf = fs.readFileSync(p); } catch { return null; }
    const rec = deserializeEntry(buf);
    if (!rec) {
      try { fs.rmSync(p, { force: true }); } catch { /* 忽略 */ }
      return null;
    }
    this._memSet(key, rec);
    return rec;
  }

  /** 寫入編譯產物：files = [{ rel, buf }] */
  put(key, { files, diagnostics = [] }) {
    if (!Array.isArray(files) || !files.length) return;
    let totalBytes = 0;
    for (const f of files) totalBytes += f.buf.length;
    const rec = { bytes: totalBytes, files, diagnostics };
    this._memSet(key, rec);
    try {
      const p = this._entryPath(key);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const data = serializeEntry(files, diagnostics);
      if (data.length <= this.maxDiskBytes) {
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, p);
        this._maybePruneDisk();
      }
    } catch { /* 快取寫入失敗不影響建置 */ }
  }

  /** 將快取項目還原到 outDir；若磁碟檔案已存在且內容完全相同則跳過寫入 */
  restore(rec, outDir) {
    let written = 0;
    for (const f of rec.files) {
      const target = path.join(outDir, f.rel);
      let same = false;
      try {
        const existing = fs.readFileSync(target);
        if (existing.equals(f.buf)) same = true;
      } catch { /* 不存在 */ }
      if (!same) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.buf);
        written++;
      } else {
        // 即使內容相同，更新 mtime 為現在避免下次被視為比 .java 舊
        try {
          const now = new Date();
          fs.utimesSync(target, now, now);
        } catch { /* 忽略 */ }
      }
    }
    return written;
  }

  _maybePruneDisk() {
    let entries = [];
    let total = 0;
    try {
      for (const sub of fs.readdirSync(this.dir)) {
        const sd = path.join(this.dir, sub);
        let list;
        try { list = fs.readdirSync(sd); } catch { continue; }
        for (const name of list) {
          if (!name.endsWith('.bin')) continue;
          const full = path.join(sd, name);
          try {
            const st = fs.statSync(full);
            total += st.size;
            entries.push({ full, size: st.size, mtime: st.mtimeMs });
          } catch { /* 忽略 */ }
        }
      }
    } catch { return; }
    if (total <= this.maxDiskBytes) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const e of entries) {
      try { fs.rmSync(e.full, { force: true }); total -= e.size; } catch { /* 忽略 */ }
      if (total <= this.maxDiskBytes * 0.75) break;
    }
  }
}

const ENTRY_MAGIC = 0x43415331; // 'CAS1'

function serializeEntry(files, diagnostics) {
  const meta = JSON.stringify({
    files: files.map((f) => [f.rel, f.buf.length]),
    diagnostics,
  });
  const metaBuf = Buffer.from(meta, 'utf8');
  let dataLen = 0;
  for (const f of files) dataLen += f.buf.length;
  const out = Buffer.allocUnsafe(8 + metaBuf.length + dataLen);
  out.writeUInt32BE(ENTRY_MAGIC, 0);
  out.writeUInt32BE(metaBuf.length, 4);
  metaBuf.copy(out, 8);
  let off = 8 + metaBuf.length;
  for (const f of files) {
    f.buf.copy(out, off);
    off += f.buf.length;
  }
  return out;
}

function deserializeEntry(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.readUInt32BE(0) !== ENTRY_MAGIC) return null;
  const metaLen = buf.readUInt32BE(4);
  if (8 + metaLen > buf.length) return null;
  let meta;
  try { meta = JSON.parse(buf.subarray(8, 8 + metaLen).toString('utf8')); } catch { return null; }
  if (!Array.isArray(meta.files)) return null;
  let off = 8 + metaLen;
  const files = [];
  let bytes = 0;
  for (const [rel, len] of meta.files) {
    if (typeof rel !== 'string' || !Number.isInteger(len) || len < 0 || off + len > buf.length) return null;
    const fbuf = Buffer.from(buf.subarray(off, off + len));
    off += len;
    bytes += len;
    files.push({ rel, buf: fbuf });
  }
  return { bytes, files, diagnostics: Array.isArray(meta.diagnostics) ? meta.diagnostics : [] };
}

const caches = new Map(); // workDir -> BuildCache

function cacheFor(workDir) {
  let c = caches.get(workDir);
  if (!c) { c = new BuildCache(workDir); caches.set(workDir, c); }
  return c;
}

function resetCaches() {
  caches.clear();
}

module.exports = {
  BuildCache,
  computeKey,
  cacheFor,
  resetCaches,
};
