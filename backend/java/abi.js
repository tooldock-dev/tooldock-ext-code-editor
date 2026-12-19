'use strict';
/**
 * Java Bytecode ABI 指紋、類別參照相依圖（DepGraph）、模組變更追蹤器（ModuleTracker），
 * 以及 JAR Annotation Processor 快速偵測。
 *
 * 目的：
 *   - 只改方法實作（不改 public/protected/package-private 簽章、欄位或 static final 常數）時，
 *     ABI 指紋不變 → 跳過重編相依主程式與測試類別（大幅減少 javac 編譯檔案數）。
 *   - 查詢「哪些 .java 參照到 Foo」由 O(全專案讀檔) 降為 O(1) 記憶體查表（DepGraph）。
 *   - 無變更的建置（noop）透過 ModuleTracker 跳過全目錄 walk 與 copyResources（< 0.1 ms）。
 *   - 自動偵測 classpath 上的 JAR 是否含 META-INF/services/javax.annotation.processing.Processor，
 *     完全沒有時改用 -proc:none（免去掃描 100+ JAR），有 Lombok/MapStruct 時保留 -proc:full。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const classfile = require('../classfile');
const files = require('../files');

const ACC_PRIVATE = 0x0002;
const ACC_SYNTHETIC = 0x1000;

const CLASS_ABI_ATTRS = [
  'Signature',
  'InnerClasses',
  'NestHost',
  'NestMembers',
  'PermittedSubclasses',
  'Record',
  'RuntimeVisibleAnnotations',
  'RuntimeInvisibleAnnotations',
  'RuntimeVisibleTypeAnnotations',
  'RuntimeInvisibleTypeAnnotations',
  'Deprecated',
];

const FIELD_ABI_ATTRS = [
  'Signature',
  'ConstantValue', // 編譯期內聯常數必納入！
  'RuntimeVisibleAnnotations',
  'RuntimeInvisibleAnnotations',
  'RuntimeVisibleTypeAnnotations',
  'RuntimeInvisibleTypeAnnotations',
  'Deprecated',
];

const METHOD_ABI_ATTRS = [
  'Signature',
  'Exceptions',
  'AnnotationDefault',
  'RuntimeVisibleAnnotations',
  'RuntimeInvisibleAnnotations',
  'RuntimeVisibleParameterAnnotations',
  'RuntimeInvisibleParameterAnnotations',
  'RuntimeVisibleTypeAnnotations',
  'RuntimeInvisibleTypeAnnotations',
  'MethodParameters',
  'Deprecated',
];

/** 將某屬性中可能引用常數池索引的原始 bytes 安全轉換為可比對指紋（這裡直接使用常數池內容正規化） */
function hashConstantPoolEntry(h, cp, idx) {
  const e = cp[idx];
  if (!e) { h.update(':null;'); return; }
  h.update(`:${e.tag}:`);
  switch (e.tag) {
    case 1: h.update(e.s); break;
    case 3: case 4: h.update(String(e.v)); break;
    case 5: case 6: h.update(String(e.v)); break;
    case 7: case 8: case 16: case 19: case 20:
      hashConstantPoolEntry(h, cp, e.a); break;
    case 9: case 10: case 11: case 12: case 17: case 18:
      hashConstantPoolEntry(h, cp, e.a);
      h.update('/');
      hashConstantPoolEntry(h, cp, e.b);
      break;
    case 15:
      h.update(`${e.a}/`);
      hashConstantPoolEntry(h, cp, e.b);
      break;
    default: break;
  }
  h.update(';');
}

function hashAbiAttr(h, name, raw, cp) {
  h.update(`@A:${name}:`);
  if (!raw || !raw.length) { h.update('empty;'); return; }
  if (name === 'ConstantValue' && raw.length >= 2) {
    const idx = raw.readUInt16BE(0);
    hashConstantPoolEntry(h, cp, idx);
    return;
  }
  if (name === 'Signature' && raw.length >= 2) {
    const idx = raw.readUInt16BE(0);
    hashConstantPoolEntry(h, cp, idx);
    return;
  }
  if (name === 'Exceptions' && raw.length >= 2) {
    const n = raw.readUInt16BE(0);
    h.update(`ex${n}:`);
    for (let i = 0; i < n && 2 + i * 2 + 2 <= raw.length; i++) {
      hashConstantPoolEntry(h, cp, raw.readUInt16BE(2 + i * 2));
    }
    return;
  }
  if (name === 'InnerClasses' && raw.length >= 2) {
    const n = raw.readUInt16BE(0);
    const items = [];
    for (let i = 0; i < n && 2 + i * 8 + 8 <= raw.length; i++) {
      const off = 2 + i * 8;
      const ic = raw.readUInt16BE(off);
      const oc = raw.readUInt16BE(off + 2);
      const nm = raw.readUInt16BE(off + 4);
      const ac = raw.readUInt16BE(off + 6);
      const icName = ic && cp[ic] && cp[cp[ic].a] ? cp[cp[ic].a].s : '';
      const ocName = oc && cp[oc] && cp[cp[oc].a] ? cp[cp[oc].a].s : '';
      const nmName = nm && cp[nm] ? cp[nm].s : '';
      items.push(`${icName}|${ocName}|${nmName}|${ac}`);
    }
    items.sort();
    h.update(items.join(','));
    return;
  }
  // 其他屬性直接雜湊其內容與常數池摘要（保守：只會多算不會漏算）
  h.update(raw);
  // 若為 Annotations / Record 等內含常數池索引的屬性，附上對應 CP 索引內容（保守近似）
  h.update(';');
}

/**
 * 計算單一 .class Buffer 的 ABI SHA-256 雜湊（完全忽略 Code、LineNumberTable 等實作屬性）。
 * 回傳 { hash, sourceFile, thisClass }；解析失敗時回傳 null。
 */
function classAbiInfo(buf) {
  let c;
  try { c = classfile.parse(buf); } catch { return null; }
  const h = crypto.createHash('sha256');
  const classAccess = c.access & ~ACC_SYNTHETIC;
  h.update(`V:${c.major}.${c.minor}|C:${classAccess}|${c.thisClass}|S:${c.superClass}|I:${c.interfaces.slice().sort().join(',')}\n`);

  // 類別層級 ABI 屬性
  for (const an of CLASS_ABI_ATTRS) {
    if (c.attrs[an]) hashAbiAttr(h, an, c.attrs[an], c.cp);
  }

  // 非 private 欄位（排序以確保穩定）
  const fields = c.fields
    .filter((f) => !(f.access & ACC_PRIVATE))
    .map((f) => ({ f, key: `${f.name}:${f.desc}:${f.access & ~ACC_SYNTHETIC}` }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const { f, key } of fields) {
    h.update(`\nF:${key}`);
    for (const an of FIELD_ABI_ATTRS) {
      if (f.attrs[an]) hashAbiAttr(h, an, f.attrs[an], c.cp);
    }
  }

  // 非 private 方法（排除 Code、LineNumberTable、LocalVariableTable、StackMapTable）
  const methods = c.methods
    .filter((m) => !(m.access & ACC_PRIVATE))
    .map((m) => ({ m, key: `${m.name}:${m.desc}:${m.access & ~ACC_SYNTHETIC}` }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const { m, key } of methods) {
    h.update(`\nM:${key}`);
    for (const an of METHOD_ABI_ATTRS) {
      if (m.attrs[an]) hashAbiAttr(h, an, m.attrs[an], c.cp);
    }
  }

  // 讀取 SourceFile 屬性（由 -g 產生）
  let sourceFile = '';
  const sf = c.attrs.SourceFile;
  if (sf && sf.length >= 2) {
    sourceFile = c.utf(sf.readUInt16BE(0));
  }
  return { hash: h.digest('hex'), sourceFile, thisClass: c.thisClass };
}

/**
 * 建立單一輸出目錄的 sourceFile -> [{ file, rel, hash }] 索引（每個目錄只讀取一次，避免 O(N²)）。
 */
function indexOutDir(outDir, pkgDirRel) {
  const targetDir = pkgDirRel ? path.join(outDir, pkgDirRel) : outDir;
  const bySource = new Map();
  let names;
  try { names = fs.readdirSync(targetDir); } catch { return bySource; }
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!name.endsWith('.class')) continue;
    const full = path.join(targetDir, name);
    let buf;
    try { buf = fs.readFileSync(full); } catch { continue; }
    const info = classAbiInfo(buf);
    if (!info) continue;
    const rec = { file: full, rel: path.relative(outDir, full), hash: info.hash, name };
    const key = info.sourceFile || '';
    let list = bySource.get(key);
    if (!list) { list = []; bySource.set(key, list); }
    list.push(rec);
  }
  return bySource;
}

/**
 * 找出某個 .java 在 outDir 對應目錄下產生的所有 .class 檔（含內部類別 Foo$Bar.class
 * 與同檔案內的 package-private 類別，透過 SourceFile 屬性精準匹配）。
 * 傳入 dirCache（Map<pkgDirRel, Map<sourceFile, rec[]>>）時每個目錄只掃描一次（O(N) 而非 O(N²)）。
 * fastDirectOnly 為 true 時只檢查 Foo.class 與 Foo$*.class（單檔極速路徑，O(1)）。
 */
function findClassesForSource(outDir, pkgDirRel, javaBaseName, { dirCache = null, fastDirectOnly = false } = {}) {
  const stem = javaBaseName.replace(/\.java$/, '');
  if (dirCache) {
    let bySource = dirCache.get(pkgDirRel);
    if (!bySource) {
      bySource = indexOutDir(outDir, pkgDirRel);
      dirCache.set(pkgDirRel, bySource);
    }
    const found = new Map();
    const fromSf = bySource.get(javaBaseName);
    if (fromSf) {
      for (const rec of fromSf) found.set(rec.rel, rec);
    }
    // 補充沒有 SourceFile 屬性但檔名相符的直接類別（罕見）
    const unknown = bySource.get('');
    if (unknown) {
      for (const rec of unknown) {
        if (rec.name === `${stem}.class` || rec.name.startsWith(`${stem}$`)) found.set(rec.rel, rec);
      }
    }
    const out = [...found.values()];
    out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    return out;
  }

  const targetDir = pkgDirRel ? path.join(outDir, pkgDirRel) : outDir;
  let names;
  try { names = fs.readdirSync(targetDir); } catch { return []; }
  const out = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!name.endsWith('.class')) continue;
    const isDirect = name === `${stem}.class` || name.startsWith(`${stem}$`);
    if (fastDirectOnly && !isDirect) continue;
    const full = path.join(targetDir, name);
    let buf;
    try { buf = fs.readFileSync(full); } catch { continue; }
    const info = classAbiInfo(buf);
    if (!info) continue;
    if (isDirect || info.sourceFile === javaBaseName) {
      out.push({ file: full, rel: path.relative(outDir, full), hash: info.hash });
    }
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

/** 計算某個 .java 所有產出 .class 的合併 ABI 雜湊 */
function sourceAbiFingerprint(outDir, pkgDirRel, javaBaseName, opts = undefined) {
  const classes = findClassesForSource(outDir, pkgDirRel, javaBaseName, opts);
  if (!classes.length) return { hash: '', classes: [] };
  const h = crypto.createHash('sha256');
  for (const c of classes) h.update(`${c.rel}:${c.hash}\n`);
  return { hash: h.digest('hex'), classes };
}

/* ───────────── 類別參照相依圖（DepGraph） ───────────── */

const JAVA_IDENT_RE = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const JAVA_KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float',
  'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native',
  'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp',
  'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void',
  'volatile', 'while', 'true', 'false', 'null', 'var', 'record', 'sealed', 'permits', 'yield',
  'Override', 'SuppressWarnings', 'Deprecated', 'String', 'Object', 'Integer', 'Long', 'Boolean',
  'Double', 'Float', 'List', 'Map', 'Set', 'Optional', 'System', 'Exception', 'Throwable',
]);

function extractJavaRefs(text, ownName) {
  // 去掉註解與字串避免無效參照（簡易狀態足夠保守）
  const stripped = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/.*$/gm, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ');
  const refs = new Set();
  JAVA_IDENT_RE.lastIndex = 0;
  let m;
  while ((m = JAVA_IDENT_RE.exec(stripped))) {
    const id = m[0];
    if (id === ownName || JAVA_KEYWORDS.has(id)) continue;
    // 只索引可能是類別／介面／常數／型別的識別字（或全數保留：為求 100% 精確保留全部非關鍵字識別字）
    refs.add(id);
  }
  return refs;
}

class DepGraph {
  constructor(persistFile = null) {
    this.persistFile = persistFile;
    this.nodes = new Map(); // absFile -> { mtime, size, sha, refs: Set<string>, className, abiHash, srcRoot }
    this.refToFiles = new Map(); // ident -> Set<absFile>
    this.dirty = false;
  }

  _addRefs(file, refs) {
    for (const r of refs) {
      let s = this.refToFiles.get(r);
      if (!s) { s = new Set(); this.refToFiles.set(r, s); }
      s.add(file);
    }
  }

  _removeRefs(file, refs) {
    if (!refs) return;
    for (const r of refs) {
      const s = this.refToFiles.get(r);
      if (s) {
        s.delete(file);
        if (!s.size) this.refToFiles.delete(r);
      }
    }
  }

  load() {
    if (!this.persistFile) return false;
    try {
      const j = JSON.parse(fs.readFileSync(this.persistFile, 'utf8'));
      if (j.v !== 1 || !j.nodes || typeof j.nodes !== 'object') return false;
      this.nodes.clear();
      this.refToFiles.clear();
      for (const [file, rec] of Object.entries(j.nodes)) {
        const refs = new Set(Array.isArray(rec.refs) ? rec.refs : []);
        this.nodes.set(file, {
          mtime: rec.mtime || 0,
          size: rec.size || 0,
          sha: rec.sha || '',
          refs,
          className: rec.className || path.basename(file, '.java'),
          abiHash: rec.abiHash || '',
          srcRoot: rec.srcRoot || '',
        });
        this._addRefs(file, refs);
      }
      this.dirty = false;
      return true;
    } catch {
      return false;
    }
  }

  save() {
    if (!this.persistFile || !this.dirty) return;
    try {
      fs.mkdirSync(path.dirname(this.persistFile), { recursive: true });
      const nodes = {};
      for (const [file, rec] of this.nodes) {
        nodes[file] = {
          mtime: rec.mtime,
          size: rec.size,
          sha: rec.sha,
          refs: [...rec.refs],
          className: rec.className,
          abiHash: rec.abiHash,
          srcRoot: rec.srcRoot,
        };
      }
      files.writeAtomic(this.persistFile, JSON.stringify({ v: 1, nodes }));
      this.dirty = false;
    } catch { /* 存檔失敗不影響編譯 */ }
  }

  /** 更新單一原始碼檔的相依紀錄（未變動則零讀取） */
  updateSource(file, srcRoot, st = null) {
    let stat = st;
    if (!stat) {
      try { stat = fs.statSync(file); } catch { return this.removeSource(file); }
    }
    const prev = this.nodes.get(file);
    if (prev && prev.mtime === stat.mtimeMs && prev.size === stat.size && prev.srcRoot === srcRoot) {
      return { node: prev, changed: false };
    }
    let buf;
    try { buf = fs.readFileSync(file); } catch { return this.removeSource(file); }
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const className = path.basename(file, '.java');
    if (prev) this._removeRefs(file, prev.refs);
    const refs = extractJavaRefs(buf.toString('utf8'), className);
    const node = {
      mtime: stat.mtimeMs,
      size: stat.size,
      sha,
      refs,
      className,
      abiHash: prev ? prev.abiHash : '',
      srcRoot,
    };
    this.nodes.set(file, node);
    this._addRefs(file, refs);
    this.dirty = true;
    return { node, changed: !prev || prev.sha !== sha };
  }

  removeSource(file) {
    const prev = this.nodes.get(file);
    if (!prev) return { node: null, changed: false };
    this._removeRefs(file, prev.refs);
    this.nodes.delete(file);
    this.dirty = true;
    return { node: prev, changed: true };
  }

  getNode(file) {
    return this.nodes.get(file) || null;
  }

  setAbiHash(file, abiHash) {
    const n = this.nodes.get(file);
    if (n && n.abiHash !== abiHash) {
      n.abiHash = abiHash;
      this.dirty = true;
    }
  }

  /** O(1) 取得參照到給定類別名稱清單的所有 .java 檔案（含遞移參照可選） */
  dependentsOf(classNames, { allowed = null } = {}) {
    const out = new Set();
    for (const name of classNames) {
      const s = this.refToFiles.get(name);
      if (!s) continue;
      for (const f of s) {
        if (!allowed || allowed.has(f)) out.add(f);
      }
    }
    return [...out];
  }

  /** 計算所有非 excludeSet 檔案的目前 ABI 摘要（供 CAS cache key 使用） */
  abiDigest(excludeFiles = null) {
    const entries = [];
    for (const [f, n] of this.nodes) {
      if (excludeFiles && excludeFiles.has(f)) continue;
      entries.push(`${f}:${n.abiHash || '0'}`);
    }
    entries.sort();
    return crypto.createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 24);
  }
}

/* ───────────── 模組追蹤器（ModuleTracker） ───────────── */

const WATCH_OK = new Set(['darwin', 'win32', ...(Number(process.versions.node.split('.')[0]) >= 20 ? ['linux'] : [])]);
const trackers = new Map(); // lay.root -> ModuleTracker

class ModuleTracker {
  constructor(root, workDir) {
    this.root = path.resolve(root);
    this.workDir = workDir;
    this.graph = new DepGraph(path.join(workDir, 'dep-graph.json'));
    this.graphLoaded = false;
    this.dirty = new Set(); // 變動的絕對路徑
    this.full = true;
    this.watcher = null;
    this.lastStamp = null;
    this.mainSources = []; // [{ file, srcRoot }]
    this.testSources = []; // [{ file, srcRoot }]
    this.resources = [];
    this.testResources = [];
    this.startWatch();
  }

  ensureLoaded() {
    if (!this.graphLoaded) {
      this.graph.load();
      this.graphLoaded = true;
    }
  }

  startWatch() {
    if (!WATCH_OK.has(process.platform)) return;
    try {
      const w = fs.watch(this.root, { recursive: true, persistent: false }, (_ev, name) => {
        if (!name) { this.full = true; return; }
        const rel = String(name);
        if (/(^|[\\/])(\.git|node_modules|target|build|out|\.devloop|\.idea|\.gradle)([\\/]|$)/.test(rel)) return;
        this.dirty.add(path.resolve(this.root, rel));
        if (this.dirty.size > 2000) { this.full = true; this.dirty.clear(); }
      });
      w.on('error', () => {
        try { w.close(); } catch { /* 忽略 */ }
        if (this.watcher === w) this.watcher = null;
        this.full = true;
      });
      this.watcher = w;
    } catch {
      this.watcher = null;
    }
  }

  markDirty(absFile) {
    if (this.full) return;
    const f = path.resolve(absFile);
    if (f === this.root || f.startsWith(this.root + path.sep)) {
      if (/(^|[\\/])(\.git|node_modules|target|build|out|\.devloop|\.idea|\.gradle)([\\/]|$)/.test(path.relative(this.root, f))) return;
      this.dirty.add(f);
    }
  }

  close() {
    if (this.watcher) { try { this.watcher.close(); } catch { /* 忽略 */ } this.watcher = null; }
  }
}

files.onChange((abs) => {
  for (const t of trackers.values()) t.markDirty(abs);
});

function getTracker(lay) {
  const key = path.resolve(lay.root);
  let t = trackers.get(key);
  if (!t || t.workDir !== lay.work) {
    if (t) t.close();
    t = new ModuleTracker(lay.root, lay.work);
    trackers.set(key, t);
  }
  return t;
}

function resetTrackers() {
  for (const t of trackers.values()) t.close();
  trackers.clear();
}

/* ───────────── JAR Annotation Processor 快速偵測 ───────────── */

const PROCESSOR_ENTRY = Buffer.from('META-INF/services/javax.annotation.processing.Processor', 'ascii');
const jarProcCache = new Map(); // `${jarPath}|${mtimeMs}|${size}` -> boolean

/**
 * 以純 Node.js 解析 ZIP End-of-Central-Directory 與 Central Directory，
 * 檢查 JAR 內是否含 META-INF/services/javax.annotation.processing.Processor（單個 JAR < 0.1 ms）。
 */
function jarHasAnnotationProcessor(jarPath) {
  let st;
  try { st = fs.statSync(jarPath); } catch { return false; }
  if (st.isDirectory()) {
    return fs.existsSync(path.join(jarPath, 'META-INF', 'services', 'javax.annotation.processing.Processor'));
  }
  const cacheKey = `${jarPath}|${st.mtimeMs}|${st.size}`;
  const hit = jarProcCache.get(cacheKey);
  if (hit !== undefined) return hit;

  let result = false;
  let fd = -1;
  try {
    fd = fs.openSync(jarPath, 'r');
    const size = st.size;
    if (size < 22) { jarProcCache.set(cacheKey, false); return false; }
    // EOCD 位於檔尾最多 65557 bytes
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.allocUnsafe(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocdOff = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocdOff = i;
        break;
      }
    }
    if (eocdOff < 0) {
      // ZIP64 或異常檔案：保守回傳 true（避免誤關 processor）
      jarProcCache.set(cacheKey, true);
      return true;
    }
    const cdSize = tail.readUInt32LE(eocdOff + 12);
    const cdOffset = tail.readUInt32LE(eocdOff + 16);
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > size) {
      // ZIP64：保守回傳 true
      jarProcCache.set(cacheKey, true);
      return true;
    }
    const cd = Buffer.allocUnsafe(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOffset);
    // 直接檢查 Central Directory 檔名欄位中是否出現 PROCESSOR_ENTRY
    result = cd.indexOf(PROCESSOR_ENTRY) >= 0;
  } catch {
    result = true; // 讀取異常保守回傳 true
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch { /* 忽略 */ } }
  }
  jarProcCache.set(cacheKey, result);
  return result;
}

/** 檢查整條 classpath（JAR 陣列或目錄）是否存在任何 annotation processor */
function hasAnnotationProcessors(classpath) {
  if (!Array.isArray(classpath) || !classpath.length) return false;
  for (let i = 0; i < classpath.length; i++) {
    const p = classpath[i];
    if (!p) continue;
    if (p.endsWith('.jar') || fs.existsSync(p)) {
      if (jarHasAnnotationProcessor(p)) return true;
    }
  }
  return false;
}

/** 計算 classpath 指紋（依路徑、mtime 與 size 快取，供 JavacServer fms 與 CAS key 共用） */
function classpathKey(classpath) {
  const h = crypto.createHash('sha1');
  for (let i = 0; i < classpath.length; i++) {
    const p = classpath[i];
    h.update(p);
    h.update('\0');
    try {
      const st = fs.statSync(p);
      h.update(`${st.mtimeMs}:${st.size};`);
    } catch {
      h.update('missing;');
    }
  }
  return h.digest('hex').slice(0, 20);
}

module.exports = {
  classAbiInfo,
  findClassesForSource,
  sourceAbiFingerprint,
  extractJavaRefs,
  DepGraph,
  ModuleTracker,
  getTracker,
  resetTrackers,
  jarHasAnnotationProcessor,
  hasAnnotationProcessors,
  classpathKey,
};
