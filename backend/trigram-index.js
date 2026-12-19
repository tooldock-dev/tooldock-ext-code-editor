'use strict';
/**
 * 緊湊型倒排 Trigram（ASCII）＋ Bigram（CJK）索引、保守型 Regex 字面量萃取器、
 * 以及可設定上限的 LRU 記憶體內容快取。
 *
 * 設計目標：
 *   - 查詢：O(最短 posting list 長度)，稀有字與不存在字 < 0.05 ms。
 *   - 增量更新：使用 tombstones（alive 位元組）與小型 dirtyDocs delta，
 *     避免每次改檔重建整張倒排表；dirtyDocs >= 256 或死亡率 > 25% 時自動 compact()。
 *   - 記憶體：compact 後每個 key 的排序後 docId 列表以 delta-varint Uint8Array 儲存，
 *     沒有大量 V8 Set/Object 負擔。
 *   - 正確性：單檔不重複 ASCII trigram 超過 MAX_TRIGRAMS（或被標記 unknown）的檔案
 *     放進 unknownIds，每次查詢一律包含，絕不漏檔。
 *   - 中文查詢：連續兩個 CJK 字元（0x3000..0x9FFF、0xF900..0xFAFF）建立 bigram 倒排表。
 *   - 正規表示式：以保守（sound, zero false-negatives）AST 萃取器找出必出現字面片段。
 */

const MAGIC = 0x54524931; // 'TRI1'
const BINARY_VERSION = 1;
const MAX_TRIGRAMS = 65536;
const MAX_CJK_BIGRAMS = 65536;
const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;
const COMPACT_DIRTY_THRESHOLD = 256;
const COMPACT_DEAD_RATIO = 0.25;
const COMPACT_MIN_DOCS = 64;

const isCjk = (c) => (c >= 0x3000 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff);
const foldAscii = (c) => (c >= 65 && c <= 90 ? c + 32 : c);

/** 將排序後（嚴格遞增）的整數陣列編碼為 delta-varint Uint8Array */
function encodeVarintList(sortedIds) {
  const len = sortedIds.length;
  if (!len) return new Uint8Array(0);
  // 估算最多每項 5 bytes，通常 1~2 bytes
  const tmp = new Uint8Array(len * 5);
  let pos = 0;
  let prev = 0;
  for (let i = 0; i < len; i++) {
    let v = sortedIds[i] - prev;
    prev = sortedIds[i];
    while (v >= 0x80) {
      tmp[pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    tmp[pos++] = v;
  }
  return tmp.slice(0, pos);
}

/** 解碼 delta-varint Uint8Array → 排序後 docId 陣列（若傳入 alive，直接過濾已死亡的 docId） */
function decodeVarintList(bytes, alive = null, out = null) {
  const res = out || [];
  let pos = 0;
  let prev = 0;
  const n = bytes.length;
  while (pos < n) {
    let v = 0;
    let shift = 0;
    for (;;) {
      const b = bytes[pos++];
      v |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    const id = prev + v;
    prev = id;
    if (!alive || alive[id]) res.push(id);
  }
  return res;
}

/** 兩個排序後整數陣列的交集 */
function intersectSorted(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  const al = a.length;
  const bl = b.length;
  while (i < al && j < bl) {
    const va = a[i];
    const vb = b[j];
    if (va === vb) {
      out.push(va);
      i++;
      j++;
    } else if (va < vb) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

/** 兩個排序後整數陣列的聯集 */
function unionSorted(a, b) {
  if (!a.length) return b.slice();
  if (!b.length) return a.slice();
  const out = [];
  let i = 0;
  let j = 0;
  const al = a.length;
  const bl = b.length;
  while (i < al && j < bl) {
    const va = a[i];
    const vb = b[j];
    if (va === vb) {
      out.push(va);
      i++;
      j++;
    } else if (va < vb) {
      out.push(va);
      i++;
    } else {
      out.push(vb);
      j++;
    }
  }
  while (i < al) out.push(a[i++]);
  while (j < bl) out.push(b[j++]);
  return out;
}

/**
 * 從文字抽取不重複的 ASCII trigram（21-bit）與 CJK bigram（32-bit）。
 * 超過上限時回傳 null（表示 unknown，搜尋時一律掃描）。
 */
function extractKeysFromText(text) {
  const ascii = new Set();
  const cjk = new Set();
  const len = text.length;
  let a0 = -1;
  let a1 = -1;
  let prevCjk = -1;
  for (let i = 0; i < len; i++) {
    const raw = text.charCodeAt(i);
    if (raw < 0x80) {
      prevCjk = -1;
      const c = foldAscii(raw);
      if (a0 >= 0 && a1 >= 0) {
        const key = (a0 << 14) | (a1 << 7) | c;
        ascii.add(key);
        if (ascii.size > MAX_TRIGRAMS) return null;
      }
      a0 = a1;
      a1 = c;
    } else {
      a0 = -1;
      a1 = -1;
      if (isCjk(raw)) {
        if (prevCjk >= 0) {
          const key = ((prevCjk << 16) | raw) >>> 0;
          cjk.add(key);
          if (cjk.size > MAX_CJK_BIGRAMS) return null;
        }
        prevCjk = raw;
      } else {
        prevCjk = -1;
      }
    }
  }
  return { ascii, cjk };
}

/** 從一個字面片段抽取必須存在的 ASCII trigram 與 CJK bigram 陣列（若片段太短則兩者皆空） */
function extractKeysFromLiteral(lit) {
  const ascii = new Set();
  const cjk = new Set();
  const len = lit.length;
  let a0 = -1;
  let a1 = -1;
  let prevCjk = -1;
  for (let i = 0; i < len; i++) {
    const raw = lit.charCodeAt(i);
    if (raw < 0x80) {
      prevCjk = -1;
      const c = foldAscii(raw);
      if (a0 >= 0 && a1 >= 0) {
        ascii.add((a0 << 14) | (a1 << 7) | c);
      }
      a0 = a1;
      a1 = c;
    } else {
      a0 = -1;
      a1 = -1;
      if (isCjk(raw)) {
        if (prevCjk >= 0) {
          cjk.add(((prevCjk << 16) | raw) >>> 0);
        }
        prevCjk = raw;
      } else {
        prevCjk = -1;
      }
    }
  }
  return { ascii, cjk };
}

function hasUsableKeys(lit) {
  const k = extractKeysFromLiteral(lit);
  return k.ascii.size > 0 || k.cjk.size > 0;
}

/* ───────────── 保守型 Regex 字面量萃取器 ───────────── */

const ESC_LIT_SET = new Set(['.', '(', ')', '[', ']', '{', '}', '+', '*', '?', '^', '$', '|', '\\', '/', '-', ':', '=', '!', ',', ';', '<', '>', '\'', '"', '`', '~', '@', '#', '%', '&', ' ']);

/**
 * 將一個簡易的 RegExp source 解析為 DNF 必要字面條件：
 *   Array<Array<string>>（外層 OR，內層 AND）
 * 若有任何分支無法保證至少一個 ASCII trigram（長度 >= 3）或 CJK bigram（長度 >= 2），
 * 回傳 null（呼叫端不篩選，保證零漏報）。
 *
 * 例：
 *   "get\\w+Bean"    -> [["get", "bean"]]
 *   "fooBar|bazQux" -> [["foobar"], ["bazqux"]]
 *   "foo|.*"        -> null
 *   "a?bcdef"       -> [["bcdef"]]
 */
function extractRegexQuery(source) {
  if (typeof source !== 'string' || !source) return null;
  let pos = 0;
  const n = source.length;
  const MAX_CLAUSES = 16;

  // 解析一個字元逸出；回傳 { kind: 'lit', ch } | { kind: 'break' }
  const parseEscape = () => {
    if (pos >= n) return { kind: 'break' };
    const c = source[pos++];
    if (c === 'n') return { kind: 'lit', ch: '\n' };
    if (c === 'r') return { kind: 'break' }; // 檔案內容已統一 LF，保守斷開
    if (c === 't') return { kind: 'lit', ch: '\t' };
    if (c === 'f') return { kind: 'lit', ch: '\f' };
    if (c === 'v') return { kind: 'lit', ch: '\v' };
    if (c === '0') {
      if (pos < n && source[pos] >= '0' && source[pos] <= '7') return { kind: 'break' };
      return { kind: 'lit', ch: '\0' };
    }
    if (c === 'x' && pos + 2 <= n) {
      const hex = source.slice(pos, pos + 2);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        pos += 2;
        return { kind: 'lit', ch: String.fromCharCode(parseInt(hex, 16)) };
      }
      return { kind: 'break' };
    }
    if (c === 'u') {
      if (source[pos] === '{') {
        const end = source.indexOf('}', pos + 1);
        if (end > pos) {
          const hex = source.slice(pos + 1, end);
          pos = end + 1;
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            const cp = parseInt(hex, 16);
            if (cp <= 0xffff) return { kind: 'lit', ch: String.fromCharCode(cp) };
          }
        }
        return { kind: 'break' };
      }
      if (pos + 4 <= n) {
        const hex = source.slice(pos, pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          pos += 4;
          return { kind: 'lit', ch: String.fromCharCode(parseInt(hex, 16)) };
        }
      }
      return { kind: 'break' };
    }
    if (c === 'p' || c === 'P') {
      if (source[pos] === '{') {
        const end = source.indexOf('}', pos + 1);
        pos = end >= 0 ? end + 1 : n;
      }
      return { kind: 'break' };
    }
    if (c === 'k' && source[pos] === '<') {
      const end = source.indexOf('>', pos + 1);
      pos = end >= 0 ? end + 1 : n;
      return { kind: 'break' };
    }
    if (c === 'c' && pos < n) {
      pos++;
      return { kind: 'break' };
    }
    // \w \W \d \D \s \S \b \B 與反向參照 \1..\9 一律斷開字面片段
    if (/[wWdDsSbB1-9]/.test(c)) return { kind: 'break' };
    if (ESC_LIT_SET.has(c)) return { kind: 'lit', ch: c };
    // 其他非特殊字元的跳脫（如 \q）在非 unicode 模式下也是字面量
    return { kind: 'lit', ch: c };
  };

  // 跳過字元集合 [...]
  const skipCharClass = () => {
    while (pos < n) {
      const c = source[pos++];
      if (c === '\\' && pos < n) { pos++; continue; }
      if (c === ']') return;
    }
  };

  // 讀量詞，回傳 { min: number, optional: boolean }
  const parseQuantifier = () => {
    if (pos >= n) return { min: 1, optional: false };
    const c = source[pos];
    if (c === '*') {
      pos++;
      if (source[pos] === '?') pos++;
      return { min: 0, optional: true };
    }
    if (c === '?') {
      pos++;
      if (source[pos] === '?') pos++;
      return { min: 0, optional: true };
    }
    if (c === '+') {
      pos++;
      if (source[pos] === '?') pos++;
      return { min: 1, optional: false };
    }
    if (c === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(pos));
      if (m) {
        pos += m[0].length;
        if (source[pos] === '?') pos++;
        const min = Number(m[1]);
        return { min, optional: min === 0 };
      }
    }
    return { min: 1, optional: false };
  };

  /**
   * 每個分支的結果表示為 { literals: string[], exact: string|null }
   * 完整回傳 branches: Array<Branch> | null（null 表示「無法安全推導字面條件，視為萬用」）
   */
  const combineSeq = (leftBranches, rightBranches) => {
    if (!leftBranches || !rightBranches) return null;
    if (leftBranches.length * rightBranches.length > MAX_CLAUSES) {
      // 超過組合數上限時：把兩側合併成單一保守分支（取共同交集，若無則 null）
      const mergeAll = (bs) => {
        if (bs.length === 1) return bs[0].literals;
        return [];
      };
      const l = mergeAll(leftBranches);
      const r = mergeAll(rightBranches);
      if (!l.length && !r.length) return null;
      return [{ literals: [...l, ...r], tail: null }];
    }
    const out = [];
    for (const lb of leftBranches) {
      for (const rb of rightBranches) {
        const lits = lb.literals.slice();
        if (lb.tail && rb.head) {
          // 兩段字面直接相鄰，合併為更長片段
          const joined = lb.tail + rb.head;
          if (lits.length) lits.pop();
          lits.push(joined);
          const rest = rb.literals.slice(1);
          lits.push(...rest);
          out.push({
            literals: lits,
            head: lb.head && lb.literals.length === 1 ? joined : lb.head,
            tail: rb.tail && rb.literals.length === 1 ? joined : rb.tail,
          });
        } else {
          lits.push(...rb.literals);
          out.push({
            literals: lits,
            head: lb.head && lb.literals.length === 1 && !lb.tail ? lb.head : null,
            tail: rb.tail,
          });
        }
      }
    }
    return out;
  };

  // 解析序列：回傳 branches: Array<{ literals: string[], head: string|null, tail: string|null }>
  const parseAlt = (stopAtParen) => {
    let alts = [];
    let tooMany = false;
    for (;;) {
      const seq = parseSeq(stopAtParen);
      if (seq.length === 0) {
        // 空分支代表任何檔案都可能符合
        alts = [];
        tooMany = true;
      } else if (!tooMany) {
        for (const b of seq) {
          if (alts.length >= MAX_CLAUSES) { tooMany = true; break; }
          alts.push(b);
        }
      }
      if (pos < n && source[pos] === '|') {
        pos++;
        continue;
      }
      break;
    }
    if (stopAtParen && pos < n && source[pos] === ')') pos++;
    if (tooMany || !alts.length) return [];
    return alts;
  };

  const makeBreakSeq = () => [{ literals: [], head: null, tail: null }];

  // 解析一個序列，輸出：[{ literals, head, tail }]
  // 注意：為了安全與簡潔，我們用直接 token + 連續字面合併，
  // 每個元素是 { kind: 'lit', ch } | { kind: 'break' } | { kind: 'group', alts }
  const parseSeq = (stopAtParen) => {
    const parts = []; // { type: 'lit', text } | { type: 'break' } | { type: 'alts', alts }
    const flushRun = (run) => {
      if (!run) return;
      parts.push({ type: 'lit', text: run });
    };
    let run = '';
    while (pos < n) {
      const c = source[pos];
      if (c === '|' || (stopAtParen && c === ')')) break;

      if (c === '(') {
        pos++;
        let isLook = false;
        let isGroup = true;
        if (source[pos] === '?') {
          const t = source[pos + 1];
          if (t === ':') { pos += 2; }
          else if (t === '=' || t === '!') { pos += 2; isLook = true; }
          else if (t === '<') {
            if (source[pos + 2] === '=' || source[pos + 2] === '!') { pos += 3; isLook = true; }
            else {
              const gt = source.indexOf('>', pos + 2);
              pos = gt >= 0 ? gt + 1 : n;
            }
          } else if (t === 'i' || t === 'm' || t === 's' || t === 'x' || t === '-') {
            const colon = source.indexOf(':', pos + 1);
            pos = colon >= 0 ? colon + 1 : pos + 1;
          } else {
            isGroup = false;
          }
        }
        const inner = isGroup ? parseAlt(true) : [];
        const q = parseQuantifier();
        if (isLook || q.optional) {
          flushRun(run);
          run = '';
          parts.push({ type: 'break' });
        } else if (inner.length === 1 && inner[0].literals.length === 1 && inner[0].singleLit) {
          // 單一純字面群組 (?:abc)+ 可以無縫接到 run
          run += inner[0].literals[0];
          // 若 q.min > 1 且沒有上限問題，只需保證至少一次即可；+ 表示後面可能重複，
          // 若要嚴格保守，遇到 +/{m,n} 之後要斷開與右側的相鄰拼接！
          const isUnbounded = source[pos - 1] === '+' || source[pos - 1] === '}' || (source[pos - 1] === '?' && pos >= 2 && (source[pos - 2] === '+' || source[pos - 2] === '}'));
          if (isUnbounded) {
            flushRun(run);
            run = '';
            parts.push({ type: 'break' });
          }
        } else {
          flushRun(run);
          run = '';
          if (inner.length) parts.push({ type: 'alts', alts: inner });
          parts.push({ type: 'break' });
        }
        continue;
      }

      if (c === '[') {
        pos++;
        skipCharClass();
        parseQuantifier();
        flushRun(run);
        run = '';
        parts.push({ type: 'break' });
        continue;
      }

      if (c === '.' || c === '^' || c === '$') {
        pos++;
        if (c === '.') parseQuantifier();
        flushRun(run);
        run = '';
        parts.push({ type: 'break' });
        continue;
      }

      let atom;
      if (c === '\\') {
        pos++;
        atom = parseEscape();
      } else {
        pos++;
        atom = { kind: 'lit', ch: c };
      }
      const qStart = pos;
      const q = parseQuantifier();
      const hasQuant = pos !== qStart;

      if (atom.kind === 'break') {
        flushRun(run);
        run = '';
        parts.push({ type: 'break' });
      } else if (q.optional) {
        // 可選字元（a? / a* / a{0,n}）：斷開目前 run 且不保留此字元
        flushRun(run);
        run = '';
        parts.push({ type: 'break' });
      } else if (hasQuant && q.min >= 1) {
        // 至少一次（a+ / a{m,n}）：保留於左側 run（保守：不與右側拼接，因可能重複多次）
        run += atom.ch;
        flushRun(run);
        run = '';
        parts.push({ type: 'break' });
      } else {
        run += atom.ch;
      }
    }
    flushRun(run);

    // 將 parts 展開成 DNF 分支
    if (!parts.length) return [];
    let branches = [{ literals: [], singleLit: false }];
    const hasOnlyOneLit = parts.length === 1 && parts[0].type === 'lit';
    for (const p of parts) {
      if (p.type === 'break') continue;
      if (p.type === 'lit') {
        for (const b of branches) b.literals.push(p.text);
      } else if (p.type === 'alts') {
        const usable = p.alts.filter((a) => a.literals.length > 0);
        if (!usable.length) continue;
        if (branches.length * usable.length > MAX_CLAUSES) {
          // 分支過多時忽略這個子群組（保守：只會多讀不會漏讀）
          continue;
        }
        const next = [];
        for (const b of branches) {
          for (const a of usable) {
            next.push({ literals: [...b.literals, ...a.literals], singleLit: false });
          }
        }
        branches = next;
      }
    }
    if (hasOnlyOneLit && branches.length === 1 && branches[0].literals.length === 1) {
      branches[0].singleLit = true;
    }
    // 確保每個分支都是有效項目（空的代表這個序列無法保證任何字面）
    const out = branches.filter((b) => b.literals.length > 0);
    // 如果原始 branches 中有任何空字面分支（例如 (?:foo|) 展開後），整個 seq 保守視為空
    if (branches.some((b) => b.literals.length === 0)) return [];
    return out;
  };

  // 先檢查若 top-level parse 未消耗完整字串則保守回傳 null
  const rawAlts = parseAlt(false);
  if (pos !== n || !rawAlts.length) return null;

  const dnf = [];
  for (const branch of rawAlts) {
    const usable = branch.literals.filter(hasUsableKeys);
    if (!usable.length) return null; // 任一分支沒有可用的 trigram/bigram，保守不篩選
    // 去重
    const uniq = [...new Set(usable)];
    dnf.push(uniq);
  }
  return dnf.length ? dnf : null;
}

/* ───────────── LRU 記憶體內容快取 ───────────── */

class ContentCache {
  constructor(maxBytes = DEFAULT_MAX_CACHE_BYTES) {
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.bytes = 0;
    this.map = new Map(); // rel -> { text, mtime, readOnly, bytes }
  }

  setMaxBytes(maxBytes) {
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    if (this.maxBytes === 0) this.clear();
    else this._evict();
  }

  get(rel) {
    if (this.maxBytes <= 0) return null;
    const hit = this.map.get(rel);
    if (!hit) return null;
    // LRU：移到最後
    this.map.delete(rel);
    this.map.set(rel, hit);
    return hit;
  }

  set(rel, entry) {
    if (this.maxBytes <= 0 || !entry || typeof entry.text !== 'string') return;
    // V8 單字節 ASCII 字串約 1 byte/char；保守估算含非 ASCII 時約 2 bytes/char
    const b = entry.bytes != null ? entry.bytes : entry.text.length;
    if (b > this.maxBytes) {
      this.delete(rel);
      return;
    }
    const prev = this.map.get(rel);
    if (prev) {
      this.bytes -= prev.bytes;
      this.map.delete(rel);
    }
    const rec = { text: entry.text, mtime: entry.mtime || 0, readOnly: entry.readOnly || '', bytes: b };
    this.map.set(rel, rec);
    this.bytes += b;
    this._evict();
  }

  delete(rel) {
    const prev = this.map.get(rel);
    if (!prev) return;
    this.bytes -= prev.bytes;
    this.map.delete(rel);
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
  }

  _evict() {
    if (this.bytes <= this.maxBytes) return;
    for (const [k, v] of this.map) {
      this.map.delete(k);
      this.bytes -= v.bytes;
      if (this.bytes <= this.maxBytes) break;
    }
  }
}

/* ───────────── TrigramIndex 主類別 ───────────── */

class TrigramIndex {
  constructor({ maxCacheBytes = DEFAULT_MAX_CACHE_BYTES } = {}) {
    this.relById = []; // docId -> rel
    this.idByRel = new Map(); // rel -> docId
    this.alive = new Uint8Array(64);
    this.links = new Uint8Array(64);
    this.aliveCount = 0;
    this.unknownIds = new Set(); // 不知道內容（太大、二進位、trigram 爆量）的 docId，查詢時一律包含
    // 緊湊倒排表：key -> { bytes: Uint8Array, count: number }（已排序 delta-varint）
    this.asciiPostings = new Map();
    this.cjkPostings = new Map();
    // 未壓縮的增量緩衝（避免每次改檔重建整張倒排表）
    this.dirtyAscii = new Map(); // key -> number[] (遞增 docId)
    this.dirtyCjk = new Map();
    this.dirtyDocs = new Map(); // docId -> true (待壓縮的修改/新增文件)
    this.cache = new ContentCache(maxCacheBytes);
  }

  _ensureCap(docId) {
    if (docId < this.alive.length) return;
    let next = this.alive.length;
    while (next <= docId) next *= 2;
    const na = new Uint8Array(next);
    na.set(this.alive);
    this.alive = na;
    const nl = new Uint8Array(next);
    nl.set(this.links);
    this.links = nl;
  }

  /**
   * 新增或更新一個檔案；若傳入 preKeys（worker 已萃取好的 { ascii, cjk }），
   * 即使 text === null 也能建立 Trigram 倒排表，並省去主執行緒重跑 extractKeysFromText。
   * deferCompact 為 true 時不觸發自動 compact()（供批次冷建置結束後一次壓縮）。
   */
  addOrUpdate(rel, {
    text = null,
    mtime = 0,
    readOnly = '',
    link = false,
    unknown = false,
    cacheText = true,
    preKeys = null,
    deferCompact = false,
  } = {}) {
    // 若已存在，標記舊 docId 死亡（tombstone）
    const oldId = this.idByRel.get(rel);
    if (oldId !== undefined) {
      this._killDoc(oldId);
    }
    const docId = this.relById.length;
    this._ensureCap(docId);
    this.relById.push(rel);
    this.idByRel.set(rel, docId);
    this.alive[docId] = 1;
    this.links[docId] = link ? 1 : 0;
    this.aliveCount++;

    if (unknown || (!preKeys && text === null)) {
      this.unknownIds.add(docId);
      if (text === null) this.cache.delete(rel);
      else if (cacheText) this.cache.set(rel, { text, mtime, readOnly });
      return docId;
    }

    const keys = preKeys || extractKeysFromText(text);
    if (!keys) {
      this.unknownIds.add(docId);
    } else {
      const ascii = keys.ascii;
      if (ascii) {
        if (typeof ascii.length === 'number') {
          for (let i = 0; i < ascii.length; i++) {
            const k = ascii[i];
            let arr = this.dirtyAscii.get(k);
            if (!arr) { arr = []; this.dirtyAscii.set(k, arr); }
            arr.push(docId);
          }
        } else {
          for (const k of ascii) {
            let arr = this.dirtyAscii.get(k);
            if (!arr) { arr = []; this.dirtyAscii.set(k, arr); }
            arr.push(docId);
          }
        }
      }
      const cjk = keys.cjk;
      if (cjk) {
        if (typeof cjk.length === 'number') {
          for (let i = 0; i < cjk.length; i++) {
            const k = cjk[i];
            let arr = this.dirtyCjk.get(k);
            if (!arr) { arr = []; this.dirtyCjk.set(k, arr); }
            arr.push(docId);
          }
        } else {
          for (const k of cjk) {
            let arr = this.dirtyCjk.get(k);
            if (!arr) { arr = []; this.dirtyCjk.set(k, arr); }
            arr.push(docId);
          }
        }
      }
      this.dirtyDocs.set(docId, true);
    }

    if (text !== null && cacheText) this.cache.set(rel, { text, mtime, readOnly });
    else if (text === null) this.cache.delete(rel);
    if (!deferCompact) this._maybeCompact();
    return docId;
  }

  _killDoc(docId) {
    if (!this.alive[docId]) return;
    this.alive[docId] = 0;
    this.aliveCount--;
    this.unknownIds.delete(docId);
    this.dirtyDocs.delete(docId);
  }

  remove(rel) {
    const id = this.idByRel.get(rel);
    if (id === undefined) return false;
    this.idByRel.delete(rel);
    this._killDoc(id);
    this.cache.delete(rel);
    this._maybeCompact();
    return true;
  }

  /** 若只更新了 link 旗標而內容沒變 */
  setLink(rel, link) {
    const id = this.idByRel.get(rel);
    if (id !== undefined) this.links[id] = link ? 1 : 0;
  }

  getContent(rel) {
    return this.cache.get(rel);
  }

  putContent(rel, entry) {
    if (!this.idByRel.has(rel)) return;
    this.cache.set(rel, entry);
  }

  getLinksSet() {
    const links = new Set();
    for (let i = 0; i < this.relById.length; i++) {
      if (this.alive[i] && this.links[i]) links.add(this.relById[i]);
    }
    return links;
  }

  _maybeCompact() {
    const total = this.relById.length;
    const dead = total - this.aliveCount;
    if (
      this.dirtyDocs.size >= COMPACT_DIRTY_THRESHOLD
      || (total >= COMPACT_MIN_DOCS && dead / total > COMPACT_DEAD_RATIO)
    ) {
      this.compact();
    }
  }

  /**
   * 壓縮索引：移除已死亡 docId、重新編號為連續 0..N-1，並將所有 posting list
   * 合併編碼為緊湊的 delta-varint Uint8Array。
   */
  compact() {
    const oldLen = this.relById.length;
    const remap = new Int32Array(oldLen);
    remap.fill(-1);
    const newRels = [];
    const newIdByRel = new Map();
    const newCap = Math.max(64, this.aliveCount);
    const newAlive = new Uint8Array(newCap);
    const newLinks = new Uint8Array(newCap);
    const newUnknown = new Set();

    let nextId = 0;
    for (let i = 0; i < oldLen; i++) {
      if (!this.alive[i]) continue;
      const rel = this.relById[i];
      remap[i] = nextId;
      newRels.push(rel);
      newIdByRel.set(rel, nextId);
      newAlive[nextId] = 1;
      newLinks[nextId] = this.links[i];
      if (this.unknownIds.has(i)) newUnknown.add(nextId);
      nextId++;
    }

    const rebuildMap = (baseMap, dirtyMap) => {
      const next = new Map();
      const keys = new Set(baseMap.keys());
      for (const k of dirtyMap.keys()) keys.add(k);
      for (const k of keys) {
        const merged = [];
        const base = baseMap.get(k);
        if (base) {
          const oldIds = decodeVarintList(base.bytes);
          for (let i = 0; i < oldIds.length; i++) {
            const nid = remap[oldIds[i]];
            if (nid >= 0) merged.push(nid);
          }
        }
        const dirt = dirtyMap.get(k);
        if (dirt) {
          for (let i = 0; i < dirt.length; i++) {
            const nid = remap[dirt[i]];
            if (nid >= 0) merged.push(nid);
          }
        }
        if (!merged.length) continue;
        // 確保嚴格遞增且去重
        merged.sort((a, b) => a - b);
        let w = 1;
        for (let r = 1; r < merged.length; r++) {
          if (merged[r] !== merged[w - 1]) merged[w++] = merged[r];
        }
        merged.length = w;
        next.set(k, { bytes: encodeVarintList(merged), count: w });
      }
      return next;
    };

    this.asciiPostings = rebuildMap(this.asciiPostings, this.dirtyAscii);
    this.cjkPostings = rebuildMap(this.cjkPostings, this.dirtyCjk);
    this.dirtyAscii.clear();
    this.dirtyCjk.clear();
    this.dirtyDocs.clear();
    this.relById = newRels;
    this.idByRel = newIdByRel;
    this.alive = newAlive;
    this.links = newLinks;
    this.aliveCount = nextId;
    this.unknownIds = newUnknown;
  }

  /** 讀取單一 key（合併 base + dirty，只保留活著的 docId），回傳已排序且去重的 docId[] */
  _getPostingIds(baseMap, dirtyMap, key) {
    const base = baseMap.get(key);
    const dirt = dirtyMap.get(key);
    if (!base && !dirt) return [];
    const alive = this.alive;
    const out = base ? decodeVarintList(base.bytes, alive) : [];
    if (dirt) {
      for (let i = 0; i < dirt.length; i++) {
        const id = dirt[i];
        if (alive[id]) out.push(id);
      }
      // dirty 通常已經大於 base 的所有 docId，但保險起見若無序才 sort
      if (out.length > 1 && out[out.length - 1] < out[out.length - 2]) {
        out.sort((a, b) => a - b);
      } else {
        // 仍檢查交界
        let sorted = true;
        for (let i = 1; i < out.length; i++) {
          if (out[i] < out[i - 1]) { sorted = false; break; }
        }
        if (!sorted) out.sort((a, b) => a - b);
      }
      // 去重
      let w = 0;
      for (let r = 0; r < out.length; r++) {
        if (w === 0 || out[r] !== out[w - 1]) out[w++] = out[r];
      }
      out.length = w;
    }
    return out;
  }

  _estimateCount(baseMap, dirtyMap, key) {
    const base = baseMap.get(key);
    const dirt = dirtyMap.get(key);
    return (base ? base.count : 0) + (dirt ? dirt.length : 0);
  }

  /** 對一組必須同時出現的字面片段做交集查詢（不含 unknownIds） */
  _queryAndLiterals(literals) {
    const req = []; // [{ isCjk, key, est }]
    const seenAscii = new Set();
    const seenCjk = new Set();
    for (const lit of literals) {
      const k = extractKeysFromLiteral(lit);
      for (const a of k.ascii) {
        if (seenAscii.has(a)) continue;
        seenAscii.add(a);
        const est = this._estimateCount(this.asciiPostings, this.dirtyAscii, a);
        if (est === 0) return []; // 稀有字直接短路！
        req.push({ isCjk: false, key: a, est });
      }
      for (const c of k.cjk) {
        if (seenCjk.has(c)) continue;
        seenCjk.add(c);
        const est = this._estimateCount(this.cjkPostings, this.dirtyCjk, c);
        if (est === 0) return [];
        req.push({ isCjk: true, key: c, est });
      }
    }
    if (!req.length) return null; // 沒有可用 key
    // 依預估長度由短到長做交集（最稀有優先）
    req.sort((x, y) => x.est - y.est);
    let acc = null;
    for (const r of req) {
      const list = r.isCjk
        ? this._getPostingIds(this.cjkPostings, this.dirtyCjk, r.key)
        : this._getPostingIds(this.asciiPostings, this.dirtyAscii, r.key);
      if (!list.length) return [];
      acc = acc === null ? list : intersectSorted(acc, list);
      if (!acc.length) return [];
    }
    return acc;
  }

  /**
   * 查詢候選檔案路徑。
   * opts = { query, regex }
   * 若此查詢無法使用 trigram/bigram 篩選，回傳 null。
   * 否則回傳 { rels: string[], links: Set<string>, pruned: number, indexed: true }。
   */
  query({ query, regex = false } = {}) {
    if (!query || typeof query !== 'string') return null;
    let dnf;
    if (regex) {
      dnf = extractRegexQuery(query);
      if (!dnf) return null;
    } else {
      if (!hasUsableKeys(query)) return null;
      dnf = [[query]];
    }

    let matched = [];
    for (const clause of dnf) {
      const ids = this._queryAndLiterals(clause);
      if (ids === null) return null; // 安全退回
      matched = matched.length ? unionSorted(matched, ids) : ids;
    }

    // 加上 unknownIds（內容未知的檔案一律掃描，確保絕不漏報）
    let finalIds = matched;
    if (this.unknownIds.size) {
      const unk = [...this.unknownIds].sort((a, b) => a - b);
      finalIds = unionSorted(matched, unk);
    }

    const rels = new Array(finalIds.length);
    const links = new Set();
    for (let i = 0; i < finalIds.length; i++) {
      const id = finalIds[i];
      const rel = this.relById[id];
      rels[i] = rel;
      if (this.links[id]) links.add(rel);
    }
    return {
      rels,
      links,
      pruned: Math.max(0, this.aliveCount - rels.length),
      indexed: true,
    };
  }

  clear() {
    this.relById = [];
    this.idByRel.clear();
    this.alive = new Uint8Array(64);
    this.links = new Uint8Array(64);
    this.aliveCount = 0;
    this.unknownIds.clear();
    this.asciiPostings.clear();
    this.cjkPostings.clear();
    this.dirtyAscii.clear();
    this.dirtyCjk.clear();
    this.dirtyDocs.clear();
    this.cache.clear();
  }

  /**
   * 序列化成單一緊湊二進位 Buffer（格式：magic + version + metaJson + postings）。
   * 序列化前會先 compact() 確保格式最小且無 tombstone。
   */
  serialize({ cacheVersion = '', root = '', savedAt = Date.now() } = {}) {
    if (this.dirtyDocs.size || this.relById.length !== this.aliveCount) this.compact();
    const linkIds = [];
    for (let i = 0; i < this.aliveCount; i++) if (this.links[i]) linkIds.push(i);
    const metaObj = JSON.stringify({
      v: cacheVersion,
      root,
      savedAt,
      rels: this.relById,
      linkIds,
      unknownIds: [...this.unknownIds],
    });
    const metaBuf = Buffer.from(metaObj, 'utf8');

    // 計算 postings 總位元組數
    let asciiBytes = 4; // count u32
    for (const entry of this.asciiPostings.values()) asciiBytes += 12 + entry.bytes.length; // key(4) + count(4) + byteLen(4) + bytes
    let cjkBytes = 4;
    for (const entry of this.cjkPostings.values()) cjkBytes += 12 + entry.bytes.length;

    const total = 12 + metaBuf.length + asciiBytes + cjkBytes;
    const buf = Buffer.allocUnsafe(total);
    let off = 0;
    buf.writeUInt32BE(MAGIC, off); off += 4;
    buf.writeUInt32BE(BINARY_VERSION, off); off += 4;
    buf.writeUInt32BE(metaBuf.length, off); off += 4;
    metaBuf.copy(buf, off); off += metaBuf.length;

    const writeMap = (map) => {
      buf.writeUInt32BE(map.size, off); off += 4;
      for (const [key, entry] of map) {
        buf.writeUInt32BE(key >>> 0, off); off += 4;
        buf.writeUInt32BE(entry.count >>> 0, off); off += 4;
        buf.writeUInt32BE(entry.bytes.length >>> 0, off); off += 4;
        buf.set(entry.bytes, off); off += entry.bytes.length;
      }
    };
    writeMap(this.asciiPostings);
    writeMap(this.cjkPostings);
    return buf;
  }

  /** 從 Buffer 反序列化；版本或 root 不符時回傳 false */
  deserialize(buf, { cacheVersion = '', root = '' } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length < 20) return false;
    let off = 0;
    if (buf.readUInt32BE(off) !== MAGIC) return false; off += 4;
    if (buf.readUInt32BE(off) !== BINARY_VERSION) return false; off += 4;
    const metaLen = buf.readUInt32BE(off); off += 4;
    if (off + metaLen > buf.length) return false;
    let meta;
    try { meta = JSON.parse(buf.subarray(off, off + metaLen).toString('utf8')); } catch { return false; }
    off += metaLen;
    if (meta.v !== cacheVersion || meta.root !== root || !Array.isArray(meta.rels)) return false;

    const readMap = () => {
      if (off + 4 > buf.length) return null;
      const count = buf.readUInt32BE(off); off += 4;
      const map = new Map();
      for (let i = 0; i < count; i++) {
        if (off + 12 > buf.length) return null;
        const key = buf.readUInt32BE(off); off += 4;
        const docCount = buf.readUInt32BE(off); off += 4;
        const byteLen = buf.readUInt32BE(off); off += 4;
        if (off + byteLen > buf.length) return null;
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset + off, byteLen).slice();
        off += byteLen;
        map.set(key, { count: docCount, bytes });
      }
      return map;
    };

    const ascii = readMap();
    const cjk = readMap();
    if (!ascii || !cjk) return false;

    this.clear();
    const n = meta.rels.length;
    this.relById = meta.rels.slice();
    this.alive = new Uint8Array(Math.max(64, n));
    this.links = new Uint8Array(Math.max(64, n));
    for (let i = 0; i < n; i++) {
      this.idByRel.set(this.relById[i], i);
      this.alive[i] = 1;
    }
    if (Array.isArray(meta.linkIds)) {
      for (const id of meta.linkIds) if (id >= 0 && id < n) this.links[id] = 1;
    }
    if (Array.isArray(meta.unknownIds)) {
      for (const id of meta.unknownIds) if (id >= 0 && id < n) this.unknownIds.add(id);
    }
    this.aliveCount = n;
    this.asciiPostings = ascii;
    this.cjkPostings = cjk;
    return true;
  }

  stats() {
    let postingBytes = 0;
    for (const e of this.asciiPostings.values()) postingBytes += e.bytes.length;
    for (const e of this.cjkPostings.values()) postingBytes += e.bytes.length;
    return {
      docs: this.aliveCount,
      unknown: this.unknownIds.size,
      asciiKeys: this.asciiPostings.size + this.dirtyAscii.size,
      cjkKeys: this.cjkPostings.size + this.dirtyCjk.size,
      postingBytes,
      cacheBytes: this.cache.bytes,
      cacheEntries: this.cache.map.size,
    };
  }
}

module.exports = {
  TrigramIndex,
  ContentCache,
  extractRegexQuery,
  extractKeysFromText,
  extractKeysFromLiteral,
  encodeVarintList,
  decodeVarintList,
  MAX_TRIGRAMS,
  DEFAULT_MAX_CACHE_BYTES,
};
