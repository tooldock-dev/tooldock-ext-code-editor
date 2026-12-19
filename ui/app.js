'use strict';
/* 程式碼編輯器畫面：專案、檔案樹、多分頁編輯（高亮）、跳到定義、class 反編譯、跨檔案搜尋與取代、Git 異動清單、差異比對、還原與檔案歷史 */
const td = window.tooldock;
const C = window.CodeCore;
const hljs = window.hljs;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = C.escapeHtml;
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const LARGE_CHARS = 1500000; // 超過就不高亮
const LARGE_LINES = 30000;

const st = {
  info: null,
  projects: [],
  pid: null, // 目前專案 id
  tabs: [], // { id, kind, file, name, preview, view, ... }
  active: null,
  seq: 0,
  untitled: 0,
  tree: { kids: new Map(), expanded: new Set(), sel: '' },
  fileList: null, // 檔名搜尋用（專案內所有檔案）
  git: null,
  gitCollapsed: new Set(),
  gitPick: new Set(), // 「變更」清單中選取的項目（area:path），可一次還原
  gitAnchor: null, // ⇧ 點選範圍的起點
  gitMap: new Map(), // 專案相對路徑 → 狀態字母
  gitDirs: new Map(), // 有異動的資料夾 → 狀態字母
  side: 'files',
  diffMode: 'sbs',
  find: { open: false, caseSens: false, regex: false },
  targets: [], // 能接收 git-tool.project 的其他工具（Git 工具等）
  mdModes: {}, // Markdown 檔案的顯示模式：專案相對路徑（專案外為絕對路徑）→ 'split' | 'preview'；沒有記錄就是 'edit'
};

const project = () => st.projects.find((p) => p.id === st.pid) || null;
const setting = (k, d) => { const v = st.info && st.info.settings[`codeEditor.${k}`]; return v === undefined ? d : v; };
const indentUnit = () => (setting('insertSpaces', true) ? ' '.repeat(Math.max(1, Math.min(8, Number(setting('tabSize', 4)) || 4))) : '\t');
const basename = (p) => String(p || '').split(/[\\/]/).pop();
const dirname = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const store = {
  get: (k, d) => { try { const v = localStorage.getItem(`ce.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(`ce.${k}`, JSON.stringify(v)); } catch { /* 無法保存不影響使用 */ } },
};

/** 專案內的相對路徑（不在專案內時回傳 null） */
function relOf(file) {
  const p = project();
  if (!p || !file) return null;
  const sep = st.info.sep;
  const root = p.root.endsWith(sep) ? p.root : p.root + sep;
  if (!file.startsWith(root)) return null;
  return file.slice(root.length).split(sep).join('/');
}
const absOf = (rel) => { const p = project(); return p.root + st.info.sep + rel.split('/').join(st.info.sep); };

/* ───────────── 提示 ───────────── */

let noticeTimer = null;
function notice(msg, kind = '') {
  const el = $('#stNotice');
  el.textContent = msg;
  el.className = `notice ${kind}`;
  clearTimeout(noticeTimer);
  if (msg) noticeTimer = setTimeout(() => { el.textContent = ''; }, 6000);
}
const fail = (err) => notice(err && err.message ? err.message : String(err), 'err');

/* ───────────── 載入中 ───────────── */
// 啟動、切換專案、重新整理時蓋住畫面並擋下鍵盤，讀取完成前不能操作，避免狀態錯亂。
// 可以巢狀（例如啟動時順便載入上次的專案），全部離開才收起；離開時還原外層的說明文字。
const busy = {
  depth: 1, // index.html 的 #busy 預設就是開著的：初始化完成前都算忙碌中
  stack: [['正在啟動程式碼編輯器…', '']],
  enter(title, detail = '') {
    if (!this.depth) {
      const a = document.activeElement;
      if (a && a !== document.body) a.blur();
      $('#busy').classList.add('on');
    }
    this.depth++;
    this.stack.push([title, detail]);
    this.show();
  },
  /** 更新目前這一層的進度說明 */
  step(detail) {
    const top = this.stack[this.stack.length - 1];
    if (top) { top[1] = detail || ''; this.show(); }
  },
  leave() {
    if (!this.depth) return;
    this.depth--;
    this.stack.pop();
    if (this.depth) { this.show(); return; }
    $('#busy').classList.remove('on');
    const t = codeTab();
    if (t && (!document.activeElement || document.activeElement === document.body)) t.view.focus();
  },
  show() {
    const [title, detail] = this.stack[this.stack.length - 1] || ['', ''];
    const b = $('#busy');
    $('.t', b).textContent = title;
    $('.d', b).textContent = detail;
  },
};
async function withBusy(title, fn) {
  busy.enter(title);
  try { return await fn(); } finally { busy.leave(); }
}
// 忙碌中不接受鍵盤（遮罩已經擋住滑鼠）；用 capture 搶在編輯區與快捷鍵之前
document.addEventListener('keydown', (e) => {
  if (!busy.depth) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
/** 初始化完成（專案、設定都讀好了）；其他工具送來的指令要等這個才執行 */
let markReady;
const ready = new Promise((r) => { markReady = r; });

function banner(msg, actions = []) {
  const b = $('#banner');
  if (!msg) { b.hidden = true; return; }
  $('.msg', b).textContent = msg;
  const acts = $('.acts', b);
  acts.innerHTML = '';
  for (const [label, fn, cls] of actions) {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.className = `sm ${cls || 'secondary'}`;
    btn.onclick = () => { b.hidden = true; fn(); };
    acts.append(btn);
  }
  b.hidden = false;
}

/** 單行輸入對話框（Electron 不支援 window.prompt） */
function ask(title, value = '', { hint = '', select, secret = false } = {}) {
  return new Promise((resolve) => {
    const m = $('#modal');
    const input = $('#modalInput');
    $('#modalTitle').textContent = title;
    $('#modalHint').textContent = hint;
    input.type = secret ? 'password' : 'text';
    input.value = value;
    m.hidden = false;
    input.focus();
    if (select) input.setSelectionRange(select[0], select[1]); else input.select();
    const done = (v) => {
      m.hidden = true;
      input.type = 'text';
      if (secret) input.value = '';
      $('#modalBox').onsubmit = null;
      $('#modalCancel').onclick = null;
      input.onkeydown = null;
      resolve(v);
    };
    $('#modalBox').onsubmit = (e) => { e.preventDefault(); done(input.value); };
    $('#modalCancel').onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(null); } };
  });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); } catch {
    const t = document.createElement('textarea');
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
  notice('已複製');
}

/* ───────────── 選單 ───────────── */

function closeMenus() { for (const m of $$('.menu')) m.hidden = true; }

/** 右鍵選單：items 為 [label, fn] 或 '-'（分隔線） */
function contextMenu(e, items) {
  e.preventDefault();
  closeMenus();
  const m = $('#ctxMenu');
  m.innerHTML = '';
  for (const it of items) {
    if (it === '-') { m.insertAdjacentHTML('beforeend', '<div class="sep"></div>'); continue; }
    const b = document.createElement('button');
    b.className = 'item';
    b.textContent = it[0];
    b.onclick = () => { m.hidden = true; Promise.resolve(it[1]()).catch(fail); };
    m.append(b);
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(e.clientX, innerWidth - r.width - 4)}px`;
  m.style.top = `${Math.min(e.clientY, innerHeight - r.height - 4)}px`;
}

/* ───────────── 高亮 ───────────── */

const LANG_DEPS = { xml: ['css', 'javascript'], php: ['xml', 'css', 'javascript'], markdown: ['xml'] };
const langLoads = new Map();

/** 依需要載入 highlight.js 的語言模組（ES module，各自獨立） */
function ensureLang(id) {
  if (!id || id === 'plaintext') return Promise.resolve(true);
  if (hljs.getLanguage(id)) return Promise.resolve(true);
  if (!langLoads.has(id)) {
    langLoads.set(id, (async () => {
      try {
        const m = await import(`../node_modules/highlight.js/es/languages/${id}.js`);
        hljs.registerLanguage(id, m.default);
        await Promise.all((LANG_DEPS[id] || []).map(ensureLang));
        return true;
      } catch (err) {
        console.warn('載入語言失敗', id, err);
        return false;
      }
    })());
  }
  return langLoads.get(id);
}

function highlightCode(text, lang) {
  if (lang && lang !== 'plaintext' && hljs.getLanguage(lang)) {
    try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch { /* 改用純文字 */ }
  }
  return esc(text);
}

const lineHtml = (l) => (l.replace(/<[^>]*>/g, '') ? l : `${l}<br>`);

/* ───────────── 編輯器 ───────────── */

let measureCtx = null;
function textWidth(s, font) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = font;
  return measureCtx.measureText(s).width;
}

class CodeView {
  constructor(tab) {
    this.tab = tab;
    this.el = document.createElement('div');
    this.el.className = 'view code';
    this.el.innerHTML = '<div class="box"><pre aria-hidden="true"></pre><div class="mc-sel" aria-hidden="true"></div><textarea spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off"></textarea><div class="mc-car" aria-hidden="true"></div></div>';
    this.box = $('.box', this.el);
    this.pre = $('pre', this.el);
    this.ta = $('textarea', this.el);
    this.selLayer = $('.mc-sel', this.el);
    this.carLayer = $('.mc-car', this.el);
    this.curLine = -1;
    this.hitLine = -1;
    this.raf = 0;
    this.lineCount = 0;
    this.sels = null; // 多游標：兩個以上的選取時才有值（見〈多游標與列選取〉）
    this.colBox = null; // 列選取的矩形：{ aLine, aX, hLine, hX }
    bindMulti(this);
    // 行號列（Java：中斷點、執行箭頭）；capture 搶在 textarea 移動游標之前
    this.box.addEventListener('mousedown', (e) => { if (window.JavaUI) window.JavaUI.gutterDown(e, this); }, true);
    this.ta.addEventListener('input', () => this.onInput());
    this.ta.addEventListener('keydown', (e) => onEditorKey(e, this));
    this.ta.addEventListener('select', () => this.onCaret());
    this.ta.addEventListener('click', () => this.onCaret());
    this.ta.addEventListener('keyup', (e) => { if (!e.metaKey && !e.ctrlKey) this.onCaret(true); });
    this.ta.addEventListener('focus', () => this.onCaret());
    // textarea 與 <pre> 一樣大，由外層捲動；它自己若捲動會和高亮錯位
    this.ta.addEventListener('scroll', () => { if (!this.large && (this.ta.scrollTop || this.ta.scrollLeft)) { this.ta.scrollTop = 0; this.ta.scrollLeft = 0; } });
    $('#stage').append(this.el);
    this.applySettings();
  }

  get text() { return this.ta.value; }

  setText(text) {
    this.exitMulti();
    this.ta.value = text;
    this.large = text.length > LARGE_CHARS || (text.match(/\n/g) || []).length > LARGE_LINES;
    this.el.classList.toggle('plain', this.large);
    this.ta.setSelectionRange(0, 0);
    this.el.scrollTop = 0;
    this.el.scrollLeft = 0;
    this.render(true);
  }

  setLang(lang) {
    this.tab.lang = lang;
    ensureLang(lang).then(() => this.render(true));
  }

  setReadOnly(ro) {
    this.ta.readOnly = !!ro;
    this.el.classList.toggle('readonly', !!ro);
  }

  applySettings() {
    const wrap = !!setting('wordWrap', false);
    this.el.classList.toggle('wrap', wrap);
    this.ta.setAttribute('wrap', wrap ? 'soft' : 'off');
    this.render(true);
  }

  onInput() {
    // 不是多游標自己送出的編輯（⌘Z、拖放…）：其他游標的位置已經不準，回到單一游標
    if (this.sels && !this.selfEdit && !this.composing) this.exitMulti();
    if (this.tab.preview) pinTab(this.tab);
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.render());
    updateTab(this.tab);
    scheduleFindCount();
    if (this.tab.md) scheduleMd(this.tab);
    if (window.JavaLspUI) window.JavaLspUI.onChange(this.tab);
    if (window.LspUI) window.LspUI.onChange(this.tab);
  }

  render(force) {
    if (this.large) { this.pre.innerHTML = ''; this.updateStatus(); return; }
    const text = this.ta.value;
    if (!force && text === this.renderedText) return;
    this.renderedText = text;
    const lines = C.splitHtmlLines(highlightCode(text, this.tab.lang));
    this.lineCount = lines.length;
    this.el.style.setProperty('--gut', `calc(${String(lines.length).length}ch + 30px + var(--gx, 0px))`);
    this.pre.innerHTML = lines.map((l) => `<div class="l">${lineHtml(l)}</div>`).join('');
    this.starts = null;
    this.curLine = -1;
    this.hitLine = -1;
    if (window.JavaUI) window.JavaUI.decorate(this);
    if (window.JavaLspUI) window.JavaLspUI.decorate(this);
    if (window.LspUI) window.LspUI.decorate(this);
    this.onCaret();
    this.drawSels();
  }

  caretLine() {
    const t = this.ta.value;
    const pos = this.ta.selectionEnd;
    let n = 0;
    for (let i = t.indexOf('\n'); i >= 0 && i < pos; i = t.indexOf('\n', i + 1)) n++;
    return n;
  }

  onCaret(reveal) {
    if (this.tab !== activeTab()) return;
    const line = this.caretLine();
    if (!this.large && line !== this.curLine) {
      const rows = this.pre.children;
      if (rows[this.curLine]) rows[this.curLine].classList.remove('cur');
      if (rows[line]) rows[line].classList.add('cur');
      this.curLine = line;
    }
    if (reveal) this.reveal();
    this.updateStatus();
  }

  markHit(line) {
    const rows = this.pre.children;
    if (rows[this.hitLine]) rows[this.hitLine].classList.remove('hit');
    this.hitLine = line;
    if (line >= 0 && rows[line]) rows[line].classList.add('hit');
  }

  /** 讓游標所在位置出現在畫面中（外層容器捲動，textarea 本身不捲動） */
  reveal(center) {
    if (this.large) return;
    const sc = this.el;
    const row = this.pre.children[this.caretLine()];
    if (!row) return;
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    const pad = 30;
    if (center) sc.scrollTop = Math.max(0, top - sc.clientHeight / 3);
    else if (top < sc.scrollTop + pad) sc.scrollTop = Math.max(0, top - pad);
    else if (bottom > sc.scrollTop + sc.clientHeight - pad) sc.scrollTop = bottom - sc.clientHeight + pad;
    if (this.el.classList.contains('wrap')) return;
    const t = this.ta.value;
    const pos = this.ta.selectionEnd;
    const ls = t.lastIndexOf('\n', pos - 1) + 1;
    const tab = ' '.repeat(Number(setting('tabSize', 4)) || 4);
    const cs = getComputedStyle(this.ta);
    const gut = parseFloat(cs.paddingLeft);
    const x = gut + textWidth(t.slice(ls, pos).replace(/\t/g, tab), `${cs.fontSize} ${cs.fontFamily}`);
    if (x < sc.scrollLeft + gut + 20) sc.scrollLeft = Math.max(0, x - gut - 60);
    else if (x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = x - sc.clientWidth + 80;
  }

  updateStatus() {
    if (this.tab !== activeTab()) return;
    if (mdMode(this.tab) === 'preview') { $('#stPos').textContent = `${mdKind(this.tab) === 'svg' ? 'SVG' : 'Markdown'} 預覽（唯讀）`; return; }
    const { line, col } = C.cursorInfo(this.ta.value, this.ta.selectionStart);
    if (this.sels) {
      const n = this.sels.reduce((m, s) => m + Math.abs(s.h - s.a), 0);
      $('#stPos').textContent = `${this.sels.length.toLocaleString()} 個游標${n ? `（已選取 ${n.toLocaleString()}）` : ''}，主要在第 ${line} 行，第 ${col} 欄`;
      return;
    }
    const sel = Math.abs(this.ta.selectionEnd - this.ta.selectionStart);
    $('#stPos').textContent = `第 ${line} 行，第 ${col} 欄${sel ? `（已選取 ${sel}）` : ''}`;
  }

  focus() { this.ta.focus({ preventScroll: true }); }

  saveViewState() { return { top: this.el.scrollTop, left: this.el.scrollLeft, s: this.ta.selectionStart, e: this.ta.selectionEnd }; }

  restoreViewState(v) {
    if (!v) return;
    this.exitMulti();
    this.ta.setSelectionRange(v.s || 0, v.e || 0);
    this.el.scrollTop = v.top || 0;
    this.el.scrollLeft = v.left || 0;
  }

  gotoLine(line, col = 1) {
    const pos = Math.min(this.ta.value.length, C.lineStart(this.ta.value, line) + col - 1);
    this.exitMulti();
    this.focus();
    this.ta.setSelectionRange(pos, pos);
    this.onCaret();
    this.reveal(true);
  }

  destroy() { cancelAnimationFrame(this.raf); this.el.remove(); }

  /* ── 多游標 ── */

  /** 原生選取（主要游標）的 { a, h } */
  nativeSel() {
    const ta = this.ta;
    return ta.selectionDirection === 'backward' ? { a: ta.selectionEnd, h: ta.selectionStart } : { a: ta.selectionStart, h: ta.selectionEnd };
  }

  /** 目前所有選取（沒有多游標時只有原生選取） */
  allSels() { return this.sels || [{ ...this.nativeSel(), p: true }]; }

  /** 原生選取仍是主要游標：其他功能（尋找、跳到定義…）移動了原生選取時，多游標就不再適用 */
  inSync() {
    if (!this.sels) return true;
    const p = C.primaryOf(this.sels);
    const n = this.nativeSel();
    return C.selFrom(p) === C.selFrom(n) && C.selTo(p) === C.selTo(n);
  }

  /** 設定所有選取；只剩一個時回到原生的單一游標。keepBox 為 true 時保留列選取的矩形（鍵盤延伸列選取用） */
  setSels(sels, { reveal = true, keepBox = false } = {}) {
    if (!keepBox) this.colBox = null;
    this.wholeWord = false;
    const list = C.normalizeSels(sels);
    if (this.large && list.length > 1) { notice('大型檔案不支援多游標'); list.splice(0, list.length, C.primaryOf(list)); }
    const p = C.primaryOf(list);
    this.sels = list.length > 1 ? list : null;
    this.ta.setSelectionRange(C.selFrom(p), C.selTo(p), p.h < p.a ? 'backward' : 'forward');
    this.el.classList.toggle('multi', !!this.sels);
    this.drawSels();
    this.onCaret(reveal);
  }

  exitMulti() {
    if (!this.sels && !this.colBox) return;
    this.sels = null;
    this.colBox = null;
    this.el.classList.remove('multi');
    this.selLayer.textContent = '';
    this.carLayer.textContent = '';
    if (this.tab === activeTab()) this.updateStatus();
  }

  /** 每行的開頭位置（快取到文字改變為止） */
  lineStarts() {
    const text = this.ta.value;
    if (!this.starts || this.startsText !== text) {
      const s = [0];
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) s.push(i + 1);
      this.starts = s;
      this.startsText = text;
    }
    return this.starts;
  }

  lineOf(pos) {
    const s = this.lineStarts();
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (s[m] <= pos) lo = m; else hi = m - 1; }
    return lo;
  }

  /** 第 line 行裡第 off 個字元在 <pre> 中的文字節點位置 */
  domPoint(line, off) {
    const row = this.pre.children[line];
    if (!row) return null;
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let left = off;
    let last = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      last = n;
      if (left <= n.length) return { node: n, off: left, row };
      left -= n.length;
    }
    return last ? { node: last, off: last.length, row } : { node: null, off: 0, row };
  }

  /** 把其他游標畫在覆蓋層上（主要游標由 textarea 自己畫）；文字改變時在重新高亮之後呼叫 */
  drawSels() {
    if (!this.sels || this.large) { this.selLayer.textContent = ''; this.carLayer.textContent = ''; return; }
    if (this.pre.children.length === 0 || this.renderedText !== this.ta.value) return; // 等 render() 完成後再畫
    const base = this.box.getBoundingClientRect();
    const gut = parseFloat(getComputedStyle(this.ta).paddingLeft) || 0;
    const lh = parseFloat(getComputedStyle(this.pre).lineHeight) || this.pre.children[0].offsetHeight;
    // 文字範圍的高度只有字型本身，畫的時候撐滿整行（和原生選取一樣高）
    const fit = (r) => ({ top: r.top - base.top - (lh - r.height) / 2, h: lh });
    const font = this.font();
    const spaceW = textWidth(' ', font);
    const text = this.ta.value;
    const starts = this.lineStarts();
    const selHtml = [];
    const carHtml = [];
    const range = document.createRange();
    const caretAt = (pos) => {
      const line = this.lineOf(pos);
      const pt = this.domPoint(line, pos - starts[line]);
      if (!pt) return null;
      if (!pt.node) return { x: gut, y: pt.row.getBoundingClientRect().top - base.top, h: lh };
      range.setStart(pt.node, pt.off);
      range.setEnd(pt.node, pt.off);
      const r = range.getClientRects()[0] || range.getBoundingClientRect();
      if (!r.height) return { x: r.left - base.left, y: pt.row.getBoundingClientRect().top - base.top, h: lh };
      const f = fit(r);
      return { x: r.left - base.left, y: f.top, h: f.h };
    };
    const MAX = 3000; // 太多時只畫前面的，避免卡住
    let drawn = 0;
    for (const s of this.sels) {
      if (drawn++ > MAX) break;
      const from = C.selFrom(s);
      const to = C.selTo(s);
      if (from < to && !s.p) {
        for (let line = this.lineOf(from); line <= this.lineOf(to) && line < starts.length; line++) {
          const ls = starts[line];
          const le = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
          const a = Math.max(from, ls) - ls;
          const b = Math.min(to, le) - ls;
          const nl = to > le; // 選取跨過這一行的換行字元
          const pa = this.domPoint(line, a);
          const pb = this.domPoint(line, b);
          if (!pa || !pa.node || !pb.node || a === b) {
            const c = caretAt(ls + a);
            if (c && (nl || a !== b)) selHtml.push(`<i style="left:${c.x}px;top:${c.y}px;width:${spaceW}px;height:${c.h}px"></i>`);
            continue;
          }
          range.setStart(pa.node, pa.off);
          range.setEnd(pb.node, pb.off);
          const rects = [...range.getClientRects()].filter((r) => r.width > 0);
          rects.forEach((r, k) => {
            const w = r.width + (nl && k === rects.length - 1 ? spaceW : 0);
            const f = fit(r);
            selHtml.push(`<i style="left:${r.left - base.left}px;top:${f.top}px;width:${w}px;height:${f.h}px"></i>`);
          });
        }
      }
      if (!s.p) {
        const c = caretAt(s.h);
        if (c) carHtml.push(`<b style="left:${c.x}px;top:${c.y}px;height:${c.h}px"></b>`);
      }
    }
    this.selLayer.innerHTML = selHtml.join('');
    this.carLayer.innerHTML = carHtml.join('');
    // 重新開始閃爍，打字時游標保持顯示
    this.carLayer.classList.remove('blink');
    void this.carLayer.offsetWidth;
    this.carLayer.classList.add('blink');
  }

  font() {
    const cs = getComputedStyle(this.ta);
    return `${cs.fontSize} ${cs.fontFamily}`;
  }

  /** 以像素為單位的欄位度量（列選取、上下移動用），和畫面上的位置一致 */
  metrics() {
    const font = this.font();
    if (this.metricsCache && this.metricsCache.font === font && this.metricsCache.tab === setting('tabSize', 4)) return this.metricsCache.m;
    const widths = new Map();
    const cw = (ch) => { let w = widths.get(ch); if (w === undefined) { w = textWidth(ch, font); widths.set(ch, w); } return w; };
    const tabW = cw(' ') * (Number(setting('tabSize', 4)) || 4);
    const advance = (x, line, i) => {
      const ch = line[i];
      if (ch === '\t') return { x: (Math.floor(x / tabW + 1e-6) + 1) * tabW, n: 1 };
      const pair = /[\uD800-\uDBFF]/.test(ch) && /[\uDC00-\uDFFF]/.test(line[i + 1] || '');
      return { x: x + cw(pair ? line.slice(i, i + 2) : ch), n: pair ? 2 : 1 };
    };
    const m = {
      colOf(line, off) {
        let x = 0;
        for (let i = 0; i < off && i < line.length;) { const r = advance(x, line, i); x = r.x; i += r.n; }
        return x;
      },
      offAt(line, col) {
        let x = 0;
        for (let i = 0; i < line.length;) {
          const r = advance(x, line, i);
          if ((x + r.x) / 2 > col) return { off: i, past: false };
          x = r.x;
          i += r.n;
        }
        return { off: line.length, past: col > x + 1 };
      },
    };
    this.metricsCache = { font, tab: setting('tabSize', 4), m };
    return m;
  }

  /** 滑鼠位置 → { line, x }（x 是相對於文字起點的像素）；自動換行時不支援，回傳 null */
  pointAt(e) {
    if (this.el.classList.contains('wrap') || this.large) return null;
    const rows = this.pre.children;
    if (!rows.length) return null;
    const base = this.pre.getBoundingClientRect();
    const y = e.clientY - base.top;
    let lo = 0;
    let hi = rows.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (rows[mid].offsetTop <= y) lo = mid; else hi = mid - 1; }
    const gut = parseFloat(getComputedStyle(this.ta).paddingLeft) || 0;
    return { line: lo, x: Math.max(0, e.clientX - this.box.getBoundingClientRect().left - gut) };
  }

  /** { line, x } → 文字位置 */
  posAt(pt) {
    const starts = this.lineStarts();
    const ls = starts[pt.line];
    const le = pt.line + 1 < starts.length ? starts[pt.line + 1] - 1 : this.ta.value.length;
    return ls + this.metrics().offAt(this.ta.value.slice(ls, le), pt.x).off;
  }
}

/* ───────────── 多游標與列選取 ───────────── */

/** 一次套用所有游標的編輯（code-core 的 editSels 結果），整段只用一次 insertText，⌘Z 一次復原 */
function applyMulti(view, r) {
  if (!r) return false;
  const ta = view.ta;
  ta.focus({ preventScroll: true });
  view.selfEdit = true;
  try {
    ta.setSelectionRange(r.from, r.to);
    let ok;
    if (r.insert === '') ok = r.from === r.to || document.execCommand('delete');
    else ok = document.execCommand('insertText', false, r.insert);
    if (!ok) {
      ta.setRangeText(r.insert, r.from, r.to, 'end');
      ta.dispatchEvent(new Event('input'));
    }
  } finally {
    view.selfEdit = false;
  }
  view.setSels(r.sels);
  return true;
}

const ARROW = { ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Home: 'Home', End: 'End' };

/** 多游標時的按鍵；有處理時回傳 true */
function multiKey(e, view) {
  const ta = view.ta;
  const modKey = IS_MAC ? e.metaKey : e.ctrlKey;
  const wordKey = IS_MAC ? e.altKey && !e.metaKey && !e.ctrlKey : e.ctrlKey && !e.altKey;
  const text = ta.value;
  const done = () => { e.preventDefault(); return true; };
  if (e.key === 'Escape' && !e.shiftKey && !e.altKey && !modKey) {
    e.stopPropagation(); // 先取消多游標，再按一次才關閉尋找列
    view.setSels([C.primaryOf(view.sels)]);
    return done();
  }
  const dir = ARROW[e.key];
  if (dir) {
    // macOS 的 ⌘←／⌘→ 是行首／行尾；⌘↑／⌘↓（Windows 的 Ctrl+Home／End）回到單一游標
    let key = dir;
    if (IS_MAC && e.metaKey && !e.altKey && !e.ctrlKey) {
      if (dir === 'Left') key = 'Home';
      else if (dir === 'Right') key = 'End';
      else { view.exitMulti(); return false; }
    } else if (!IS_MAC && e.ctrlKey && !e.altKey && (dir === 'Home' || dir === 'End' || dir === 'Up' || dir === 'Down')) { view.exitMulti(); return false; }
    else if ((e.altKey && !IS_MAC) || (e.ctrlKey && IS_MAC) || (e.metaKey && e.altKey)) return false; // 交給快捷鍵（例如加游標、列選取）
    view.setSels(C.moveSels(text, view.sels, key, { extend: e.shiftKey, word: wordKey && (key === 'Left' || key === 'Right'), metrics: view.metrics() }));
    return done();
  }
  if (e.key === 'PageUp' || e.key === 'PageDown') { view.exitMulti(); return false; }
  if (ta.readOnly) return false;
  if (e.key === 'Backspace' || e.key === 'Delete') {
    if (modKey) return false;
    applyMulti(view, C.deleteAtSels(text, view.sels, e.key === 'Delete', wordKey));
    return done();
  }
  if (e.key === 'Enter' && !modKey && !e.altKey) {
    applyMulti(view, C.newlineAtSels(text, view.sels, indentUnit()));
    return done();
  }
  if (e.key === 'Tab' && !modKey && !e.altKey) {
    applyMulti(view, C.indentSels(text, view.sels, indentUnit(), e.shiftKey));
    return done();
  }
  return false;
}

function bindMulti(view) {
  const ta = view.ta;
  // 打字：beforeinput 一次插入到所有游標（按鍵由 keydown 的 multiKey 處理）
  ta.addEventListener('beforeinput', (e) => {
    if (!view.sels || view.selfEdit || view.composing || e.isComposing) return;
    if (!view.inSync()) { view.exitMulti(); return; }
    if (e.inputType === 'insertText' && e.data !== null) {
      e.preventDefault();
      if (!ta.readOnly) applyMulti(view, C.insertAtSels(ta.value, view.sels, e.data));
    } else if (e.inputType === 'insertLineBreak' || e.inputType.startsWith('delete')) {
      e.preventDefault(); // 已由 keydown 處理（例如右鍵選單的刪除）
    } else if (!e.inputType.startsWith('insertFromPaste')) {
      view.exitMulti(); // ⌘Z、拖放…：交給 textarea 自己處理
    }
  });
  // 中文輸入法：組字只在主要游標進行，選字完成後再插入到其他游標
  ta.addEventListener('compositionstart', () => {
    if (!view.sels) return;
    if (!view.inSync()) { view.exitMulti(); return; }
    view.composing = { text: ta.value, sels: view.sels, p: C.primaryOf(view.sels) };
    view.carLayer.textContent = '';
    view.selLayer.textContent = '';
  });
  ta.addEventListener('compositionend', (e) => {
    const c = view.composing;
    if (!c) return;
    setTimeout(() => {
      view.composing = null;
      const data = e.data || '';
      const pFrom = C.selFrom(c.p);
      const pTo = C.selTo(c.p);
      const expected = c.text.slice(0, pFrom) + data + c.text.slice(pTo);
      if (ta.value !== expected || !data) { view.exitMulti(); return; }
      const d = data.length - (pTo - pFrom);
      const cur = c.sels.map((s) => {
        if (s.p) return { a: pFrom + data.length, h: pFrom + data.length, p: true };
        return C.selFrom(s) >= pTo ? { a: s.a + d, h: s.h + d } : { a: s.a, h: s.h };
      });
      view.sels = cur; // 讓 inSync 成立
      const r = C.editSels(ta.value, cur, (t, from, to, i, s) => (s.p ? null : { from, to, insert: data }));
      if (r) applyMulti(view, r); else view.setSels(cur);
    }, 0);
  });
  // 複製、剪下：每個選取一行；貼上：行數和游標數相同時每個游標貼一行
  ta.addEventListener('copy', (e) => {
    if (!view.sels || !view.inSync()) return;
    const parts = C.selectedTexts(ta.value, view.sels);
    if (parts.every((p) => !p)) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', parts.join('\n'));
  });
  ta.addEventListener('cut', (e) => {
    if (!view.sels || !view.inSync() || ta.readOnly) return;
    const parts = C.selectedTexts(ta.value, view.sels);
    if (parts.every((p) => !p)) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', parts.join('\n'));
    applyMulti(view, C.insertAtSels(ta.value, view.sels, ''));
  });
  ta.addEventListener('paste', (e) => {
    if (!view.sels || ta.readOnly) return;
    if (!view.inSync()) { view.exitMulti(); return; }
    const clip = (e.clipboardData.getData('text/plain') || '').replace(/\r\n?/g, '\n');
    e.preventDefault();
    const lines = clip.split('\n');
    const n = view.sels.length;
    const parts = lines.length === n ? lines : lines.length === n + 1 && lines[n] === '' ? lines.slice(0, n) : clip;
    applyMulti(view, C.insertAtSels(ta.value, view.sels, parts));
  });
  ta.addEventListener('mousedown', (e) => onEditorMouseDown(e, view));
  ta.addEventListener('blur', () => view.carLayer.classList.add('idle'));
  ta.addEventListener('focus', () => view.carLayer.classList.remove('idle'));
}

/**
 * 滑鼠：
 * - ⌥＋點擊：加一個游標（點在已有的游標上則移除）
 * - ⌥＋拖曳、⇧⌥＋拖曳，或「列選取模式」下直接拖曳：矩形選取（自動換行時不支援）
 * - 一般點擊：回到單一游標
 */
function onEditorMouseDown(e, view) {
  if (e.button !== 0) return;
  const ta = view.ta;
  const column = e.altKey || (st.colMode && !e.shiftKey && !mod(e));
  if (!column) { if (!mod(e)) view.exitMulti(); return; }
  const start = view.pointAt(e);
  if (!start) {
    // 自動換行時：讓 textarea 放好原生游標，再把它加進多游標
    if (!e.altKey) return;
    const before = view.allSels();
    setTimeout(() => {
      const n = view.nativeSel();
      if (n.a !== n.h) return;
      addOrRemoveCaret(view, before, n.h);
    }, 0);
    return;
  }
  e.preventDefault();
  ta.focus({ preventScroll: true });
  const before = view.allSels();
  const startPos = view.posAt(start);
  let moved = false;
  const onMove = (ev) => {
    const pt = view.pointAt(ev);
    if (!pt) return;
    if (!moved && pt.line === start.line && Math.abs(pt.x - start.x) < 4) return;
    moved = true;
    view.colBox = { aLine: start.line, aX: start.x, hLine: pt.line, hX: pt.x };
    view.setSels(C.columnSels(ta.value, start.line, start.x, pt.line, pt.x, view.metrics()), { reveal: false, keepBox: true });
    autoScroll(view, ev);
  };
  const onUp = () => {
    removeEventListener('mousemove', onMove);
    removeEventListener('mouseup', onUp);
    if (moved) return;
    if (e.altKey) addOrRemoveCaret(view, before, startPos);
    else view.setSels([{ a: startPos, h: startPos, p: true }]);
  };
  addEventListener('mousemove', onMove);
  addEventListener('mouseup', onUp);
}

function addOrRemoveCaret(view, before, pos) {
  const hit = before.find((s) => s.a === s.h && s.h === pos);
  if (hit && before.length > 1) {
    const rest = before.filter((s) => s !== hit).map(({ p, ...s }) => s);
    rest[rest.length - 1].p = true;
    view.setSels(rest, { reveal: false });
  } else {
    view.setSels([...before.map(({ p, ...s }) => s), { a: pos, h: pos, p: true }], { reveal: false });
  }
}

/** 拖曳到邊緣時捲動 */
function autoScroll(view, ev) {
  const r = view.el.getBoundingClientRect();
  if (ev.clientY < r.top + 20) view.el.scrollTop -= 20;
  else if (ev.clientY > r.bottom - 20) view.el.scrollTop += 20;
  if (ev.clientX > r.right - 20) view.el.scrollLeft += 20;
  else if (ev.clientX < r.left + 20) view.el.scrollLeft -= 20;
}

/** 編輯中的程式碼分頁（游標在編輯器裡） */
function editingView() {
  const t = codeTab();
  if (!t) return null;
  if (t.view.sels && !t.view.inSync()) t.view.exitMulti();
  return t.view;
}

const wordAtFor = (view) => (text, pos) => { const w = C.wordAt(text, pos, view.tab.lang); return w && { start: w.start, end: w.end }; };

/** ⌘D：選取游標所在的字，再按一次加入下一個相同的文字 */
function addNextOccurrence() {
  const v = editingView();
  if (!v) return;
  const r = C.nextOccurrence(v.ta.value, v.allSels(), { word: !!v.wholeWord, wordAt: wordAtFor(v) });
  if (!r) { notice(v.sels ? '沒有更多相同的文字' : '游標不在名稱上'); return; }
  v.setSels(r.sels);
  v.wholeWord = r.word;
}

/** 選取所有相同的文字（或游標所在的字） */
function selectAllOccurrences() {
  const v = editingView();
  if (!v) return;
  const sels = C.allOccurrences(v.ta.value, v.allSels(), { word: !!v.wholeWord, wordAt: wordAtFor(v) });
  if (!sels) { notice('游標不在名稱上'); return; }
  v.setSels(sels);
  notice(`已選取 ${sels.length.toLocaleString()} 個相同的文字`);
}

/** 在上一行／下一行加游標 */
function addCursorVertical(dir) {
  const v = editingView();
  if (!v) return;
  if (v.large) { notice('大型檔案不支援多游標'); return; }
  const sels = C.addCaretVertical(v.ta.value, v.allSels(), dir, v.metrics());
  if (sels) v.setSels(sels);
}

/** 選取範圍涵蓋的每一行行尾各放一個游標（多行選取後在每行後面加文字） */
function cursorsToLineEnds() {
  const v = editingView();
  if (!v) return;
  const text = v.ta.value;
  const out = [];
  for (const s of v.allSels()) {
    const from = C.selFrom(s);
    const to = C.selTo(s);
    if (from === to) { out.push({ a: from, h: from }); continue; }
    const first = v.lineOf(from);
    const last = v.lineOf(to > from && text[to - 1] === '\n' ? to - 1 : to);
    for (let line = first; line <= last; line++) {
      const [, end] = C.lineBounds(text, line);
      out.push({ a: end, h: end });
    }
  }
  if (out.length) out[out.length - 1].p = true;
  v.setSels(out);
}

/** 鍵盤延伸列選取：從主要游標開始，往 dir 方向擴大矩形 */
function columnSelect(dir) {
  const v = editingView();
  if (!v) return;
  if (v.large) { notice('大型檔案不支援列選取'); return; }
  if (v.el.classList.contains('wrap')) { notice('自動換行時無法列選取（⌥Z 切換）'); return; }
  const text = v.ta.value;
  const m = v.metrics();
  const starts = v.lineStarts();
  const lineText = (n) => text.slice(starts[n], n + 1 < starts.length ? starts[n + 1] - 1 : text.length);
  if (!v.colBox) {
    const p = C.primaryOf(v.allSels());
    const al = v.lineOf(p.a);
    const hl = v.lineOf(p.h);
    v.colBox = { aLine: al, aX: m.colOf(lineText(al), p.a - starts[al]), hLine: hl, hX: m.colOf(lineText(hl), p.h - starts[hl]) };
  }
  const b = { ...v.colBox };
  if (dir === 'Up') b.hLine = Math.max(0, b.hLine - 1);
  else if (dir === 'Down') b.hLine = Math.min(starts.length - 1, b.hLine + 1);
  else {
    const line = lineText(b.hLine);
    const at = m.offAt(line, b.hX);
    const spaceW = m.colOf(' ', 1);
    if (dir === 'Left') b.hX = at.past ? Math.max(0, b.hX - spaceW) : Math.max(0, m.colOf(line, Math.max(0, at.off - 1)));
    else b.hX = at.off >= line.length ? b.hX + spaceW : m.colOf(line, at.off + 1);
  }
  v.colBox = b;
  v.setSels(C.columnSels(text, b.aLine, b.aX, b.hLine, b.hX, m), { keepBox: true });
}

function toggleColumnMode(on = !st.colMode, { quiet = false } = {}) {
  st.colMode = on;
  store.set('colMode', on);
  $('#stCol').classList.toggle('on', on);
  $('#stCol').title = on ? '列選取模式：開（拖曳選取矩形範圍，⇧＋方向鍵延伸）。點一下關閉' : '列選取模式：關（⌥＋拖曳仍可選取矩形範圍）。點一下開啟';
  document.body.classList.toggle('col-mode', on);
  if (!quiet) notice(on ? '列選取模式：拖曳滑鼠選取矩形範圍，⇧＋方向鍵延伸' : '已關閉列選取模式');
}

/** 每個游標插入遞增的數字（列編輯） */
async function insertSequence() {
  const v = editingView();
  if (!v || v.ta.readOnly) return;
  const n = v.allSels().length;
  const input = await ask(`插入數字序列（${n} 個游標）`, store.get('seqSpec', '1, 1'), { hint: '起始值, 間隔[, 位數]，例如「1, 1」、「10, 10」、「1, 1, 3」→ 001、002…' });
  if (input === null) return;
  const [start, step = 1, pad = 0] = input.split(/[,，\s]+/).filter(Boolean).map(Number);
  if (![start, step, pad].every(Number.isFinite)) { notice('請輸入數字，例如「1, 1」'); return; }
  store.set('seqSpec', input);
  v.focus();
  if (v.sels && !v.inSync()) v.exitMulti();
  applyMulti(v, C.sequenceAtSels(v.ta.value, v.allSels(), { start, step, pad: Math.max(0, Math.min(20, pad)) }));
}

/** 尋找列：選取所有符合的項目，變成多游標 */
function selectAllFindMatches() {
  const t = codeTab();
  if (!t) return;
  const ms = allMatches(t.view.text, findRegex(), 10000);
  if (!ms.length) { refreshFind(); return; }
  const sels = ms.map(([a, h]) => ({ a, h }));
  sels[0].p = true;
  closeFind();
  t.view.setSels(sels);
  notice(`已選取 ${ms.length.toLocaleString()} 個符合的項目`);
}

/* ───────────── 分享檔案（資料交換） ───────────── */

const SHARE_MAX = 9.5 * 1024 * 1024; // 交換包上限 10 MB（docs/EXCHANGE.md〈4〉），留一點給信封
const canShare = (name) => !!td.exchange && C.shareKinds(name).length > 0;

/** 要分享的內容：已開啟的分頁用編輯器裡的文字（含未儲存的修改），否則讀檔 */
async function shareSource(file) {
  const t = st.tabs.find((x) => x.kind === 'file' && x.file === file && !x.unavailable);
  if (t) return { text: t.view.text, dirty: isDirty(t) };
  const doc = await td.invoke('read', file);
  if (doc.binary || doc.tooLarge) throw new Error(`${doc.name || basename(file)} ${doc.binary ? '是二進位檔案' : '太大'}，無法分享`);
  return { text: doc.text, dirty: false };
}

/** 依副檔名建立交換包的內容：{ type, payload, label }；不能轉成表格時只有文字 */
function shareChoices(name, text) {
  const out = [];
  for (const k of C.shareKinds(name)) {
    if (k.kind === 'table') {
      try {
        const ext = name.split('.').pop().toLowerCase();
        const payload = ext === 'json' ? C.jsonToTable(JSON.parse(text)) : C.csvToTable(text, ext === 'tsv' ? '\t' : undefined);
        if (payload) out.push({ type: 'tooldock.table', payload, label: `分享為表格（${payload.columns.length} 欄、${payload.rows.length.toLocaleString()} 列）` });
      } catch (err) {
        if (name.toLowerCase().endsWith('.json')) throw new Error(`JSON 格式錯誤，無法分享：${err.message}`);
      }
    } else {
      out.push({ type: 'tooldock.text', mime: k.mime, payload: { mime: k.mime, text, filename: name }, label: k.mime === 'text/markdown' ? '分享 Markdown' : `分享為文字（${k.mime}）` });
    }
  }
  return out;
}

/**
 * 分享 Markdown／CSV／JSON 給其他工具：Markdown 是文字（例如交給 Markdown 編輯器）；
 * CSV／JSON 可以分享成表格（報表產生器、資料轉換）或原始文字。有兩種方式時先讓使用者選。
 * at：選單出現的位置（滑鼠事件）；沒有時顯示在畫面上方中間。
 */
async function shareFile(file, at) {
  if (!td.exchange) { notice('這個版本的 ToolDock 不支援資料交換，請更新到 1.4.0 以上', 'err'); return; }
  if (!file) { notice('請先儲存檔案再分享'); return; }
  const name = basename(file);
  if (!C.shareKinds(name).length) { notice('只能分享 Markdown、CSV、JSON 檔案', 'err'); return; }
  const src = await shareSource(file);
  if (src.text.length > SHARE_MAX) { notice(`${name} 超過 10 MB，無法分享`, 'err'); return; }
  const choices = shareChoices(name, src.text);
  if (!choices.length) { notice(`${name} 沒有可以分享的內容`, 'err'); return; }
  const go = async (c) => {
    const rel = relOf(file);
    const pkg = await td.exchange.create(c.type, c.payload, { title: name, description: rel || file });
    const r = await td.exchange.share(pkg);
    if (r.status === 'delivered') {
      if (r.result && r.result.status === 'rejected') throw new Error(r.result.message || `${r.receiver ? r.receiver.name : '對方'}無法接收`);
      notice(`已交給${r.receiver ? `「${r.receiver.name}」` : '其他工具'}${src.dirty ? '（含未儲存的修改）' : ''}`);
    } else if (r.status === 'exported') notice(`已存成交換檔：${r.filePath}`);
    else if (r.status === 'no-receiver') notice('沒有可以接收的工具', 'err');
    else if (r.status === 'error') throw new Error(r.message || '分享失敗');
  };
  if (choices.length === 1) { await go(choices[0]); return; }
  // 兩種方式：標出會交給誰
  const items = [];
  for (const c of choices) {
    const rs = await td.exchange.receivers(c.type, 1, c.mime ? { mime: c.mime } : undefined).catch(() => []);
    const who = rs.length ? `：${rs.map((x) => x.name).join('、')}` : '：存成交換檔';
    items.push([`${c.label}${who}`, () => go(c)]);
  }
  const pos = at && at.clientX !== undefined ? at : { clientX: innerWidth / 2 - 140, clientY: 60 };
  contextMenu({ clientX: pos.clientX, clientY: pos.clientY, preventDefault() {} }, items);
}

/** 套用 code-core 的編輯：用 execCommand('insertText') 讓 ⌘Z 可以復原 */
function applyEdit(view, e) {
  if (!e) return false;
  view.exitMulti();
  const ta = view.ta;
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(e.from, e.to);
  let ok;
  if (e.insert === '') ok = e.from === e.to || document.execCommand('delete');
  else ok = document.execCommand('insertText', false, e.insert);
  if (!ok) {
    ta.setRangeText(e.insert, e.from, e.to, 'end');
    ta.dispatchEvent(new Event('input'));
  }
  ta.setSelectionRange(e.selStart, e.selEnd);
  view.onCaret(true);
  return true;
}

function onEditorKey(e, view) {
  if (e.isComposing || e.keyCode === 229) return;
  const ta = view.ta;
  const mod = IS_MAC ? e.metaKey : e.ctrlKey;
  // 列選取模式：⇧＋方向鍵延伸矩形
  if (st.colMode && e.shiftKey && !e.altKey && !mod && !e.ctrlKey && /^Arrow/.test(e.key)) {
    e.preventDefault();
    columnSelect(ARROW[e.key]);
    return;
  }
  if (view.sels && !view.inSync()) view.exitMulti();
  if (view.sels && multiKey(e, view)) return;
  if (window.JavaLspUI && window.JavaLspUI.onKey(e, view)) return;
  if (window.LspUI && window.LspUI.onKey(e, view)) return;
  if (ta.readOnly && !mod) return;
  if (e.key === 'Tab' && !mod && !e.altKey) {
    e.preventDefault();
    applyEdit(view, C.indent(ta.value, ta.selectionStart, ta.selectionEnd, indentUnit(), e.shiftKey));
  } else if (e.key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    applyEdit(view, C.newline(ta.value, ta.selectionStart, ta.selectionEnd, indentUnit()));
  } else if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
    requestAnimationFrame(() => view.onCaret(true));
  }
}

/* ───────────── 分頁 ───────────── */

const activeTab = () => st.tabs.find((t) => t.id === st.active) || null;
const isDirty = (t) => t.kind === 'file' && !t.unavailable && t.view.text !== t.savedText;

function tabIcon(t) {
  if (t.kind === 'diff') return '±';
  if (t.kind === 'history') return '🕘';
  return '';
}

function renderTabs() {
  const box = $('#tabs');
  box.innerHTML = st.tabs.map((t) => `
    <div class="tab${t.id === st.active ? ' on' : ''}${t.preview ? ' preview' : ''}${isDirty(t) ? ' dirty' : ''}" data-id="${t.id}" title="${esc(t.title || t.name)}">
      ${tabIcon(t) ? `<span class="ti">${tabIcon(t)}</span>` : ''}<span class="tn">${esc(t.name)}</span>
      <button class="x" title="關閉"><span>✕</span></button>
    </div>`).join('');
  const on = $('.tab.on', box);
  if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  $('#welcome').hidden = st.tabs.length > 0;
}

/** 只更新單一分頁的髒標記，不重繪整列（打字時呼叫） */
function updateTab(t) {
  const el = $(`.tab[data-id="${t.id}"]`);
  if (!el) return;
  el.classList.toggle('dirty', isDirty(t));
  el.classList.toggle('preview', !!t.preview);
}

function pinTab(t) {
  t.preview = false;
  updateTab(t);
  saveStateSoon();
}

/** 移除內容區裡不屬於任何分頁的畫面（例如關閉時清理失敗的 PDF），免得疊在其他分頁底下透出來 */
function sweepStage() {
  const own = new Set();
  for (const t of st.tabs) { if (t.view) own.add(t.view.el); if (t.md) own.add(t.md.el); }
  for (const el of $$('#stage > .view, #stage > .md-pane')) {
    if (own.has(el)) continue;
    console.warn('移除沒有分頁的畫面', el.className);
    el.remove();
  }
}

function activate(id) {
  st.active = id;
  sweepStage();
  for (const t of st.tabs) layoutTab(t);
  const t = activeTab();
  renderTabs();
  updateStatusBar();
  if (t) {
    if (t.kind === 'file' && !t.unavailable) {
      t.view.render(true);
      if (mdMode(t) === 'preview') t.md.scroll.focus({ preventScroll: true }); else t.view.focus();
      checkExternal(t);
    } else if (t.kind === 'image' || t.kind === 'pdf') {
      t.view.scroll.focus({ preventScroll: true });
      checkExternal(t);
    }
    const rel = t.file ? relOf(t.file) : null;
    if (rel !== null) { st.tree.sel = rel; markTreeSel(); }
  }
  if (st.find.open) { if (mdMode(t) === 'preview') closeFind(); else refreshFind(); }
  if (st.side === 'git') renderGit();
  if (window.LspUI) window.LspUI.onActivate(t);
  saveStateSoon();
}

function addTab(t) {
  t.id = ++st.seq;
  const cur = st.tabs.findIndex((x) => x.id === st.active);
  st.tabs.splice(cur < 0 ? st.tabs.length : cur + 1, 0, t);
  return t;
}

/** 讀取要放進分頁的內容：.class 反編譯，其他檔案照原樣讀取 */
const readDoc = (file) => td.invoke(/\.class$/i.test(file) ? 'decompile' : 'read', file);

/** 開啟檔案；preview 時取代目前的預覽分頁（沒有修改過的才會被取代）。圖片以圖片分頁開啟 */
async function openFile(file, { preview = false, line, col } = {}) {
  if (C.isImageName(file) || C.isPdfName(file)) return openViewer(file, { preview });
  let t = st.tabs.find((x) => x.kind === 'file' && x.file === file);
  if (t) {
    if (!preview && t.preview) pinTab(t);
    activate(t.id);
    if (line) t.view.gotoLine(line, col);
    return t;
  }
  const doc = await readDoc(file);
  t = { kind: 'file', file, name: doc.name, title: file, preview };
  const old = preview ? st.tabs.find((x) => x.preview && !isDirty(x)) : null;
  addTab(t);
  t.view = new CodeView(t);
  t.view.el.hidden = true;
  fillDoc(t, doc);
  if (old) closeTab(old.id, true);
  activate(t.id);
  if (line) t.view.gotoLine(line, col);
  if (relOf(file) === null) td.invoke('rememberRecent', file).then((r) => { st.info.recent = r; renderRecent(); }).catch(() => {});
  if (window.JavaLspUI) window.JavaLspUI.onOpen(t);
  if (window.LspUI) window.LspUI.onOpen(t);
  return t;
}

/** 開啟 jdt:// 等虛擬唯讀 Java 分頁（不寫入磁碟、不檢查外部變更） */
async function openVirtualJava(uri, name, text, line, col) {
  let t = st.tabs.find((x) => x.jdtUri === uri);
  if (t) {
    activate(t.id);
    if (line) t.view.gotoLine(line, col || 1);
    return t;
  }
  t = { kind: 'file', file: null, jdtUri: uri, name: name || 'JDK.java', title: uri, preview: true, eol: '\n', bom: false, encoding: 'utf8', readOnly: true, savedText: text, lang: 'java', langManual: true };
  const old = st.tabs.find((x) => x.preview && !isDirty(x));
  addTab(t);
  t.view = new CodeView(t);
  t.view.el.hidden = true;
  t.view.setReadOnly(true);
  t.view.setText(text);
  ensureLang('java').then(() => t.view.render(true));
  if (old) closeTab(old.id, true);
  activate(t.id);
  if (line) t.view.gotoLine(line, col || 1);
  return t;
}

function fillDoc(t, doc) {
  t.mtime = doc.mtime;
  t.unavailable = doc.binary ? '二進位檔案' : doc.tooLarge ? '檔案超過 50 MB' : '';
  if (t.unavailable) {
    t.savedText = '';
    t.view.setText('');
    t.view.setReadOnly(true);
    t.view.el.classList.add('msg-view');
    t.view.el.innerHTML = `<div>${esc(t.unavailable)}，無法顯示</div><button class="secondary sm">用預設應用程式開啟</button>`;
    $('button', t.view.el).onclick = () => td.shell.openPath(t.file);
    return;
  }
  t.eol = doc.eol;
  t.bom = doc.bom;
  t.encoding = doc.encoding;
  t.readOnly = doc.readOnly;
  t.savedText = doc.text;
  t.decompiled = doc.decompiled || '';
  if (!t.langManual) t.lang = t.decompiled ? 'java' : C.langFor(t.name);
  t.view.tab.lang = t.lang;
  t.view.setReadOnly(t.readOnly);
  t.view.setText(doc.text);
  if (t.md) { t.md.rendered = null; t.md.imgs.clear(); scheduleMd(t, 0); }
  if (t.decompiled) notice(`${t.name}：${doc.note}`);
  else if (t.readOnly) notice(`${t.name} 以 ${t.encoding.toUpperCase()} 開啟，為唯讀`);
  ensureLang(t.lang).then(() => t.view.render(true));
}

function newUntitled(text = '', lang = 'plaintext') {
  const t = addTab({ kind: 'file', file: null, name: `未命名-${++st.untitled}`, eol: '\n', bom: false, encoding: 'utf8', savedText: '', lang });
  t.view = new CodeView(t);
  t.view.el.hidden = true;
  t.view.setText(text);
  activate(t.id);
  return t;
}

async function closeTab(id, silent) {
  const t = st.tabs.find((x) => x.id === id);
  if (!t) return false;
  if (!silent && isDirty(t)) {
    activate(id);
    const r = await td.dialog.message({
      type: 'warning', message: `要儲存對「${t.name}」的變更嗎？`, detail: '不儲存的話，變更會遺失。',
      buttons: ['儲存', '不儲存', '取消'], defaultId: 0, cancelId: 2,
    });
    if (r.response === 2) return false;
    if (r.response === 0 && !(await save(t))) return false;
  }
  const i = st.tabs.indexOf(t);
  if (window.JavaLspUI) window.JavaLspUI.onClose(t);
  if (window.LspUI) window.LspUI.onClose(t);
  st.tabs.splice(i, 1);
  // 清理失敗也一定要把畫面拿掉，否則會留在內容區底層
  try { t.view.destroy(); } catch (err) { console.warn('關閉分頁時清理失敗', err); t.view.el.remove(); }
  if (t.md) { clearTimeout(t.md.timer); if (t.md.blob) URL.revokeObjectURL(t.md.blob); t.md.el.remove(); t.md = null; }
  if (st.active === id) {
    const next = st.tabs[i] || st.tabs[i - 1];
    st.active = null;
    if (next) activate(next.id); else { sweepStage(); renderTabs(); updateStatusBar(); }
  } else { sweepStage(); renderTabs(); }
  saveStateSoon();
  return true;
}

async function closeAll(except) {
  for (const t of [...st.tabs]) if (t.id !== except) if (!(await closeTab(t.id))) return false;
  return true;
}

/* ───────────── 存檔 ───────────── */

async function save(t = activeTab(), as = false) {
  if (!t || t.kind !== 'file' || t.unavailable) return false;
  if (t.decompiled && !as) { notice('反編譯的內容為唯讀，可以「另存新檔」存成 .java'); return false; }
  if (t.jdtUri && !as) { notice('函式庫原始碼為唯讀，可以「另存新檔」'); return false; }
  if (t.readOnly && !t.decompiled) { notice(`${t.encoding.toUpperCase()} 編碼的檔案為唯讀，請另存新檔（會存成 UTF-8）`); if (!as) return false; }
  let file = t.file;
  if (!file || as) {
    const p = project();
    const r = await td.dialog.save({ title: '另存新檔', defaultPath: t.decompiled ? t.file.replace(/\.class$/i, '.java') : t.file || (p ? `${p.root}${st.info.sep}${t.name}` : t.name) });
    if (r.canceled || !r.filePath) return false;
    file = r.filePath;
  }
  const text = t.view.text;
  try {
    const r = await td.invoke('write', { file, text, eol: t.eol, bom: t.bom });
    const renamed = file !== t.file;
    Object.assign(t, { file, name: r.name, title: file, mtime: r.mtime, savedText: text, preview: false, readOnly: false, encoding: 'utf8', decompiled: '' });
    t.view.setReadOnly(false);
    if (renamed) {
      if (!t.langManual) t.view.setLang(C.langFor(r.name));
      const rel = relOf(file);
      if (rel !== null) { st.fileList = null; await refreshDir(dirname(rel)); }
    }
    renderTabs();
    updateStatusBar();
    notice(`已儲存 ${r.name}`);
    refreshGitSoon(300);
    for (const d of st.tabs) if ((d.kind === 'diff' || d.kind === 'history') && d.entry.file === file) d.view.onFileChanged();
    if (window.JavaLspUI) window.JavaLspUI.onSave(t);
    if (window.LspUI) window.LspUI.onSave(t);
    saveStateSoon();
    return true;
  } catch (err) {
    fail(err);
    return false;
  }
}

/** 檔案在外部被修改：沒有修改過就直接重新載入，否則詢問 */
async function checkExternal(t) {
  if (t && (t.kind === 'image' || t.kind === 'pdf') && !t.checking) {
    t.checking = true;
    try {
      const s = await td.invoke('stat', t.file);
      if (s && t.mtime && s.mtime !== t.mtime) { await t.view.load(); notice(`${t.name} 已在外部修改，已重新載入`); }
    } catch { /* 忽略 */ } finally { t.checking = false; }
    return;
  }
  if (!t || t.kind !== 'file' || !t.file || t.checking) return;
  t.checking = true;
  try {
    const s = await td.invoke('stat', t.file);
    if (!s) { if (t.id === st.active) notice(`${t.name} 已不存在（存檔會重新建立）`); return; }
    if (!t.mtime || s.mtime === t.mtime) return;
    if (!isDirty(t)) {
      const vs = t.view.saveViewState();
      fillDoc(t, await readDoc(t.file));
      t.view.restoreViewState(vs);
      notice(`${t.name} 已在外部修改，已重新載入`);
      return;
    }
    if (t.id !== st.active) return;
    banner(`「${t.name}」已在外部修改，但這裡也有尚未儲存的變更。`, [
      ['重新載入（放棄這裡的變更）', async () => { fillDoc(t, await readDoc(t.file)); renderTabs(); }],
      ['保留這裡的版本', () => { t.mtime = s.mtime; }],
    ]);
  } catch { /* 忽略 */ } finally {
    t.checking = false;
  }
}

/* ───────────── 狀態列 ───────────── */

function updateStatusBar() {
  const t = activeTab();
  const isFile = t && t.kind === 'file' && !t.unavailable;
  updateMdBar();
  if (window.JavaUI) window.JavaUI.renderStatus();
  $('#stPath').textContent = t ? (t.file ? (relOf(t.file) ?? t.file) : t.name) : '';
  $('#stPath').title = t && t.file ? t.file : '';
  for (const id of ['#stWrap', '#stCol', '#stIndent', '#stEol', '#stLang']) $(id).hidden = !isFile;
  $('#stEnc').textContent = !isFile ? '' : t.decompiled ? (t.decompiled === 'cfr' ? '反編譯（唯讀）' : '類別結構（唯讀）')
    : t.encoding === 'utf8' ? (t.bom ? 'UTF-8 BOM' : 'UTF-8') : `${t.encoding.toUpperCase()}（唯讀）`;
  if (!isFile) { $('#stPos').textContent = t && (t.kind === 'image' || t.kind === 'pdf') ? t.view.info() : ''; return; }
  $('#stWrap').classList.toggle('on', !!setting('wordWrap', false));
  $('#stIndent').textContent = setting('insertSpaces', true) ? `空格：${setting('tabSize', 4)}` : `Tab：${setting('tabSize', 4)}`;
  $('#stEol').textContent = t.eol === '\r\n' ? 'CRLF' : 'LF';
  $('#stLang').value = t.lang;
  t.view.updateStatus();
}

function applySettings() {
  const root = document.documentElement.style;
  root.setProperty('--fs', `${Math.max(9, Math.min(32, Number(setting('fontSize', 13)) || 13))}px`);
  root.setProperty('--tab', String(Math.max(1, Math.min(8, Number(setting('tabSize', 4)) || 4))));
  for (const t of st.tabs) if (t.kind === 'file' && !t.unavailable) t.view.applySettings();
  updateStatusBar();
}

/* ───────────── 專案 ───────────── */

function renderProjects() {
  const sel = $('#projSel');
  sel.innerHTML = st.projects.length
    ? st.projects.map((p) => `<option value="${esc(p.id)}" title="${esc(p.root)}">${esc(p.name)}</option>`).join('')
    : '<option value="">（尚未建立專案）</option>';
  sel.value = st.pid || '';
  sel.title = project() ? project().root : '';
}

async function addProject() {
  const r = await td.dialog.open({ title: '選擇專案資料夾', properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths.length) return;
  const root = r.filePaths[0];
  const name = await ask('專案名稱', basename(root));
  if (name === null) return;
  const res = await td.invoke('addProject', { root, name });
  st.projects = res.projects;
  if (res.existed) notice(`這個資料夾已經是專案「${res.project.name}」`);
  await switchProject(res.project.id);
}

/** 切換專案：一次只跑一個，連續切換會排隊依序處理，不會兩個專案的資料混在一起 */
let switchChain = Promise.resolve();
function switchProject(id, state) {
  const run = switchChain.then(() => doSwitchProject(id, state));
  switchChain = run.catch(() => { /* 錯誤交給呼叫端 */ });
  return run;
}

async function doSwitchProject(id, state) {
  if (id === st.pid && !state) { renderProjects(); return; }
  if (st.tabs.some(isDirty)) {
    const r = await td.dialog.message({
      type: 'warning', message: '切換專案會關閉目前的分頁，要先儲存變更嗎？',
      buttons: ['全部儲存', '不儲存', '取消'], defaultId: 0, cancelId: 2,
    });
    if (r.response === 2) { renderProjects(); return; }
    if (r.response === 0) for (const t of st.tabs.filter(isDirty)) if (!(await save(t))) { renderProjects(); return; }
  }
  const target = id && st.projects.find((p) => p.id === id);
  await withBusy(target ? `正在載入專案「${target.name}」…` : '正在關閉專案…', () => loadProject(id, state));
}

async function loadProject(id, state) {
  busy.step('儲存目前的狀態');
  await saveState();
  busy.step('關閉分頁');
  for (const t of [...st.tabs]) await closeTab(t.id, true);
  st.pid = id || null;
  st.tree = { kids: new Map(), expanded: new Set(), sel: '' };
  st.fileList = null;
  st.git = null;
  st.gitMap.clear();
  st.gitDirs.clear();
  $('#filter').value = '';
  srch.query = null;
  srch.result = null;
  srch.stream = null;
  srch.undo = null;
  srch.seq++;
  if (srch.running) {
    srch.running = false; // 舊的 runSearch 因 seq 不同不會再重設
    td.invoke('cancelSearch').catch(() => {});
  }
  $('#sDir').value = '';
  srch.maxDepth = 0;
  srch.depthCustom = false;
  syncSearchForm();
  renderSearch();
  renderProjects();
  const s = state !== undefined ? state : await td.invoke('selectProject', st.pid);
  if (window.JavaUI) window.JavaUI.loadState(st.pid && s ? s.breakpoints : null);
  if (window.JavaLspUI) window.JavaLspUI.onProjectSwitch(st.pid);
  if (window.LspUI) window.LspUI.onProjectSwitch(st.pid);
  if (!st.pid) { renderTree(); renderGit(); return; }
  $('#sDir').value = s && typeof s.searchDir === 'string' ? s.searchDir : '';
  srch.maxDepth = C.normalizeSearchDepth(s && s.searchDepth);
  srch.depthCustom = srch.maxDepth > 5;
  syncSearchForm();
  st.mdModes = s && s.mdModes && typeof s.mdModes === 'object' ? { ...s.mdModes } : {};
  if (s && Array.isArray(s.expanded)) for (const r of s.expanded) st.tree.expanded.add(r);
  if (s && s.side) setSide(s.side);
  busy.step('讀取檔案樹');
  await loadTree();
  refreshGit();
  // 還原上次開著的檔案
  if (s && Array.isArray(s.tabs)) {
    let n = 0;
    for (const rel of s.tabs) {
      busy.step(`開啟上次的檔案（${++n}/${s.tabs.length}）：${basename(rel)}`);
      try { await openFile(absOf(rel)); } catch { /* 檔案已不存在 */ }
    }
    const a = s.active && st.tabs.find((t) => t.file === absOf(s.active));
    if (a) activate(a.id);
  }
}

/* ───────────── 圖片分頁（png、jpg、gif、webp、bmp、ico、avif） ───────────── */

const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

class ImageView {
  constructor(tab) {
    this.tab = tab;
    this.zoom = 0; // 0：符合視窗（只縮小，不放大）；其他：倍率
    this.nat = null;
    this.el = document.createElement('div');
    this.el.className = 'view img-view';
    this.el.innerHTML = '<div class="img-bar"><div class="seg"><button data-z="fit">符合視窗</button><button data-z="1">100%</button></div>'
      + '<button class="ib sm" data-z="out" title="縮小（⌘／Ctrl＋滾輪）">−</button><span class="img-pct"></span><button class="ib sm" data-z="in" title="放大（⌘／Ctrl＋滾輪）">＋</button></div>'
      + '<div class="img-scroll" tabindex="-1"><div class="img-box"><img alt=""></div></div>'
      + '<div class="img-msg" hidden><div class="t"></div><button class="secondary sm">用預設應用程式開啟</button></div>';
    this.scroll = $('.img-scroll', this.el);
    this.img = $('img', this.el);
    this.msg = $('.img-msg', this.el);
    $('.img-bar', this.el).addEventListener('click', (e) => {
      const b = e.target.closest('[data-z]');
      if (!b) return;
      const z = b.dataset.z;
      if (z === 'fit') this.setZoom(0);
      else if (z === 'in' || z === 'out') this.step(z === 'in' ? 1 : -1);
      else this.setZoom(Number(z));
    });
    this.scroll.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      this.step(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });
    $('button', this.msg).onclick = () => td.shell.openPath(this.tab.file);
    new ResizeObserver(() => { if (this.zoom === 0) this.apply(); }).observe(this.scroll);
    $('#stage').append(this.el);
  }

  /** 讀取圖片；超過 20 MB、格式錯誤或讀不到時顯示原因與「用預設應用程式開啟」 */
  async load() {
    const t = this.tab;
    let r;
    try { r = await td.invoke('readImage', t.file); } catch (err) { this.message(`無法開啟：${err.message}`); return; }
    t.mtime = r.mtime;
    t.size = r.size;
    if (r.tooLarge) { this.message(`圖片超過 ${Math.round(r.max / 1024 / 1024)} MB（${fmtSize(r.size)}），無法預覽`); return; }
    await new Promise((res) => { this.img.onload = res; this.img.onerror = res; this.img.src = `data:${r.mime};base64,${r.base64}`; });
    if (!this.img.naturalWidth) { this.message('無法顯示這個圖片（格式不支援或檔案損毀）'); return; }
    this.nat = { w: this.img.naturalWidth, h: this.img.naturalHeight };
    this.msg.hidden = true;
    this.scroll.hidden = false;
    this.apply();
    if (t.id === st.active) updateStatusBar();
  }

  message(text) {
    this.nat = null;
    this.img.removeAttribute('src');
    $('.t', this.msg).textContent = text;
    this.msg.hidden = false;
    this.scroll.hidden = true;
    if (this.tab.id === st.active) updateStatusBar();
  }

  /** 目前實際的倍率（符合視窗時依可用空間計算，最多 100%） */
  scale() {
    if (!this.nat) return 1;
    if (this.zoom) return this.zoom;
    const w = this.scroll.clientWidth - 32;
    const h = this.scroll.clientHeight - 32;
    return Math.min(1, w / this.nat.w, h / this.nat.h) || 1;
  }

  setZoom(z) { this.zoom = z; this.apply(); }

  step(dir) {
    const cur = this.scale();
    const next = dir > 0 ? ZOOM_STEPS.find((s) => s > cur + 1e-6) : [...ZOOM_STEPS].reverse().find((s) => s < cur - 1e-6);
    if (next) this.setZoom(next);
  }

  apply() {
    for (const b of $$('.seg button', this.el)) b.classList.toggle('on', b.dataset.z === (this.zoom === 0 ? 'fit' : this.zoom === 1 ? '1' : ''));
    if (!this.nat) { $('.img-pct', this.el).textContent = ''; return; }
    const s = this.scale();
    this.img.style.width = `${Math.max(1, Math.round(this.nat.w * s))}px`;
    this.img.style.height = `${Math.max(1, Math.round(this.nat.h * s))}px`;
    this.img.classList.toggle('pixelated', s >= 2);
    $('.img-pct', this.el).textContent = `${Math.round(s * 100)}%`;
  }

  /** 狀態列：寬 × 高、檔案大小 */
  info() {
    if (!this.nat) return this.tab.size ? fmtSize(this.tab.size) : '';
    return `${this.nat.w.toLocaleString()} × ${this.nat.h.toLocaleString()} px，${fmtSize(this.tab.size || 0)}`;
  }

  destroy() { this.el.remove(); }
}

/** 開啟圖片或 PDF 分頁（ImageView／PdfView，後者在 pdf-view.js）；preview 時取代目前的預覽分頁 */
async function openViewer(file, { preview = false } = {}) {
  const kind = C.isPdfName(file) ? 'pdf' : 'image';
  let t = st.tabs.find((x) => x.kind === kind && x.file === file);
  if (t) {
    if (!preview && t.preview) pinTab(t);
    activate(t.id);
    return t;
  }
  if (!(await td.invoke('stat', file))) throw new Error(`找不到檔案：${file}`);
  t = { kind, file, name: basename(file), title: file, preview };
  const old = preview ? st.tabs.find((x) => x.preview && !isDirty(x)) : null;
  addTab(t);
  t.view = kind === 'pdf' ? new PdfView(t) : new ImageView(t);
  t.view.el.hidden = true;
  if (old) closeTab(old.id, true);
  activate(t.id);
  await t.view.load();
  if (relOf(file) === null) td.invoke('rememberRecent', file).then((r) => { st.info.recent = r; renderRecent(); }).catch(() => {});
  if (window.JavaLspUI) window.JavaLspUI.onOpen(t);
  if (window.LspUI) window.LspUI.onOpen(t);
  return t;
}

/** 開啟 jdt:// 等虛擬唯讀 Java 分頁（不寫入磁碟、不檢查外部變更） */
async function openVirtualJava(uri, name, text, line, col) {
  let t = st.tabs.find((x) => x.jdtUri === uri);
  if (t) {
    activate(t.id);
    if (line) t.view.gotoLine(line, col || 1);
    return t;
  }
  t = { kind: 'file', file: null, jdtUri: uri, name: name || 'JDK.java', title: uri, preview: true, eol: '\n', bom: false, encoding: 'utf8', readOnly: true, savedText: text, lang: 'java', langManual: true };
  const old = st.tabs.find((x) => x.preview && !isDirty(x));
  addTab(t);
  t.view = new CodeView(t);
  t.view.el.hidden = true;
  t.view.setReadOnly(true);
  t.view.setText(text);
  ensureLang('java').then(() => t.view.render(true));
  if (old) closeTab(old.id, true);
  activate(t.id);
  if (line) t.view.gotoLine(line, col || 1);
  return t;
}

/* ───────────── Markdown 預覽（編輯｜分割｜預覽） ───────────── */

const MD_MODES = ['edit', 'split', 'preview'];
let mdLib = null; // Promise<MdRender 解析器>：第一次預覽時才載入 markdown-it

/** 可以切換預覽的檔案：'md'（Markdown）或 'svg'（以圖片顯示，SVG 裡的腳本不會執行）；其他回傳 null */
const mdKind = (t) => (!t || t.kind !== 'file' || t.unavailable || !t.file ? null
  : MdRender.isMarkdown(t.name) ? 'md' : /\.svg$/i.test(t.name) ? 'svg' : null);
const mdCapable = (t) => !!mdKind(t);
const mdMode = (t) => (t && t.md ? t.md.mode : 'edit');
const mdKey = (t) => { const rel = relOf(t.file); return rel !== null ? rel : t.file; };

/** 程式碼區塊的語言名稱 → highlight.js 的語言 id；認不出時回傳 null */
const MD_LANG_ALIAS = {
  shell: 'bash', sh: 'bash', zsh: 'bash', console: 'bash', js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  html: 'xml', vue: 'xml', svg: 'xml', golang: 'go', 'c#': 'csharp', cs: 'csharp', 'c++': 'cpp', kt: 'kotlin', rs: 'rust',
  ps1: 'powershell', ps: 'powershell', yml: 'yaml', toml: 'ini', py: 'python', rb: 'ruby', md: 'markdown', bat: 'dos', cmd: 'dos',
};
function mdLangId(lang) {
  const l = String(lang || '').toLowerCase();
  if (!l) return null;
  if (C.LANG_NAME[l] && l !== 'plaintext') return l;
  if (MD_LANG_ALIAS[l]) return MD_LANG_ALIAS[l];
  const byExt = C.langFor(`x.${l}`);
  return byExt !== 'plaintext' ? byExt : null;
}

function loadMdLib() {
  if (!mdLib) {
    mdLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      // 打包工具會排除任何一層的 dist/，所以 markdown-it 複製一份放在 ui/vendor（npm run vendor）
      s.src = 'vendor/markdown-it.min.js';
      s.onload = () => resolve(MdRender.create(window.markdownit, {
        highlight: (code, lang) => {
          const id = mdLangId(lang);
          if (!id || !hljs.getLanguage(id)) return '';
          try { return hljs.highlight(code, { language: id, ignoreIllegals: true }).value; } catch { return ''; }
        },
      }));
      s.onerror = () => { mdLib = null; s.remove(); reject(new Error('無法載入 Markdown 解析器（markdown-it）')); };
      document.head.append(s);
    });
  }
  return mdLib;
}

/* mermaid：文件裡有 ```mermaid 區塊時才載入（約 5.7 MB），畫成 SVG */
let mermaidLib = null; // Promise<window.mermaid>
let mermaidTheme = ''; // 上次 initialize 用的主題
let mermaidSeq = 0; // render 用的元素 id，避免多張圖、多個分頁互相衝突

function loadMermaid() {
  if (!mermaidLib) {
    mermaidLib = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'vendor/mermaid.min.js'; // 同 markdown-it：dist/ 不會被打包，複製一份放在 ui/vendor
      s.onload = () => resolve(window.mermaid);
      s.onerror = () => { mermaidLib = null; s.remove(); reject(new Error('無法載入 mermaid 圖表元件')); };
      document.head.append(s);
    });
  }
  return mermaidLib;
}

/** ToolDock 目前是否為深色主題：看 --bg 的亮度 */
function isDarkTheme() {
  const el = document.createElement('div');
  el.style.cssText = 'position:absolute;visibility:hidden;background:var(--bg)';
  document.body.append(el);
  const [r, g, b] = (getComputedStyle(el).backgroundColor.match(/[\d.]+/g) || [255, 255, 255]).map(Number);
  el.remove();
  return 0.299 * r + 0.587 * g + 0.114 * b < 128;
}

/** 把預覽中的 .mermaid-src 畫成圖；結果依「主題＋原始碼」快取在分頁上，打字時只重畫改到的圖 */
async function renderMermaid(t, m, seq) {
  const nodes = $$('.mermaid-src', m.doc);
  if (!nodes.length) return;
  const stale = () => seq !== m.seq || t.md !== m;
  let mm;
  try { mm = await loadMermaid(); } catch (err) {
    for (const n of nodes) showMermaidError(n, err.message);
    return;
  }
  const theme = isDarkTheme() ? 'dark' : 'default';
  if (mermaidTheme !== theme) {
    mm.initialize({ startOnLoad: false, securityLevel: 'strict', theme, suppressErrorRendering: true });
    mermaidTheme = theme;
  }
  if (!m.mermaid) m.mermaid = new Map();
  const used = new Set();
  for (const n of nodes) {
    if (stale()) return;
    const src = n.textContent;
    const key = `${theme}\n${src}`;
    used.add(key);
    let r = m.mermaid.get(key);
    if (!r) {
      const id = `mmd-${++mermaidSeq}`;
      try { r = { svg: (await mm.render(id, src)).svg }; } catch (err) {
        r = { error: (err && err.message) || String(err) };
        for (const x of [id, `d${id}`]) { const el = document.getElementById(x); if (el) el.remove(); } // 畫失敗時 mermaid 可能留下暫存元素
      }
      m.mermaid.set(key, r);
    }
    if (stale() || !n.isConnected) return;
    if (r.error) { showMermaidError(n, r.error); continue; }
    const div = document.createElement('div');
    div.className = 'mermaid-svg';
    if (n.dataset.line) div.dataset.line = n.dataset.line;
    div.innerHTML = r.svg;
    // mermaid 預設縮小到內文寬度（字會太小）；改用原尺寸，太寬時由預覽區左右捲動
    const svg = $('svg', div);
    const natural = svg && parseFloat(svg.style.maxWidth);
    if (natural) { svg.removeAttribute('width'); svg.style.width = `${natural}px`; svg.style.maxWidth = 'none'; }
    n.replaceWith(div);
  }
  for (const k of [...m.mermaid.keys()]) if (!used.has(k)) m.mermaid.delete(k);
}

function showMermaidError(n, message) {
  const src = n.textContent;
  n.className = 'mermaid-err';
  n.innerHTML = `<div class="t">mermaid 圖表有誤：${esc(message)}</div><pre>${esc(src)}</pre>`;
}

function createMd(t) {
  const el = document.createElement('div');
  el.className = 'md-pane';
  el.hidden = true;
  el.innerHTML = '<div class="md-split" title="拖曳調整寬度"></div><div class="md-scroll" tabindex="-1"><article class="md-doc"></article></div>';
  $('#stage').append(el);
  t.md = {
    el, scroll: $('.md-scroll', el), doc: $('.md-doc', el),
    mode: st.mdModes[mdKey(t)] || 'edit', back: 'edit', timer: 0, seq: 0, rendered: null, imgs: new Map(),
  };
  el.addEventListener('click', (e) => onMdClick(e, t));
  $('.md-split', el).addEventListener('mousedown', startMdSplit);
}

/** 依模式顯示程式碼與預覽；不是 Markdown 的分頁只依是否為目前分頁顯示 */
function layoutTab(t) {
  const on = t.id === st.active;
  if (on && mdCapable(t) && !t.md) createMd(t);
  if (t.md && !mdCapable(t)) { clearTimeout(t.md.timer); t.md.el.remove(); t.md = null; }
  const mode = mdMode(t);
  t.view.el.hidden = !on || mode === 'preview';
  t.view.el.classList.toggle('md-left', mode === 'split');
  if (t.md) {
    t.md.el.hidden = !on || mode === 'edit';
    t.md.el.classList.toggle('split', mode === 'split');
    if (on && mode !== 'edit') scheduleMd(t, 0);
  }
}

/** 打字停止 150 毫秒後更新預覽（未儲存的修改也會顯示） */
function scheduleMd(t, delay = 150) {
  const m = t.md;
  if (!m || m.mode === 'edit' || t.id !== st.active) return;
  clearTimeout(m.timer);
  m.timer = setTimeout(() => renderMd(t).catch(fail), delay);
}

async function renderMd(t) {
  const m = t.md;
  if (!m || m.mode === 'edit') return;
  const text = t.view.text;
  if (text === m.rendered) return;
  if (mdKind(t) === 'svg') { renderSvg(t, text); return; }
  const seq = ++m.seq;
  let r;
  try { r = await loadMdLib(); } catch (err) { m.doc.innerHTML = `<p class="md-err">${esc(err.message)}</p>`; return; }
  await Promise.all(r.fenceLangs(text).map(mdLangId).filter(Boolean).map((id) => ensureLang(id)));
  if (seq !== m.seq || t.md !== m) return;
  m.doc.innerHTML = r.render(text);
  m.rendered = text;
  for (const img of $$('img[data-local]', m.doc)) loadMdImage(t, img);
  await renderMermaid(t, m, seq);
}

/** SVG 預覽：用 <img> 顯示目前的內容（含未儲存的修改） */
function renderSvg(t, text) {
  const m = t.md;
  if (m.blob) URL.revokeObjectURL(m.blob);
  m.blob = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
  m.doc.innerHTML = '<div class="svg-prev"><img alt=""></div>';
  const img = $('img', m.doc);
  img.onerror = () => { m.doc.innerHTML = '<p class="md-err">無法顯示這個 SVG（格式錯誤？）</p>'; };
  img.src = m.blob;
  m.rendered = text;
}

/** 本機圖片：請後端讀成 data: URL（限制在專案或文件所在的資料夾，單張 20 MB），同一個分頁快取起來 */
function loadMdImage(t, img) {
  const src = img.getAttribute('data-local');
  const cache = t.md.imgs;
  const apply = (v) => {
    if (typeof v === 'string') img.src = v;
    else { img.classList.add('md-broken'); img.title = v.message; }
  };
  const hit = cache.get(src);
  if (hit instanceof Promise) { hit.then(apply); return; }
  if (hit) { apply(hit); return; }
  const p = td.invoke('previewAsset', { id: st.pid, file: t.file, src })
    .catch((err) => new Error((err && err.message) || String(err)));
  cache.set(src, p);
  p.then((v) => { if (cache.get(src) === p) cache.set(src, v); apply(v); });
}

/** 預覽中的連結：http(s) 用瀏覽器開啟；相對路徑在編輯器開啟；其他不處理 */
function onMdClick(e, t) {
  const a = e.target.closest('a[href]');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href');
  if (/^https?:/i.test(href)) { td.shell.openExternal(href); return; }
  if (href.startsWith('#') || (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^[a-z]:[\\/]/i.test(href))) return;
  let rel;
  try { rel = decodeURI(href.replace(/[?#].*$/, '')).replace(/\\/g, '/'); } catch { return; }
  if (!rel) return;
  const win = t.file.includes('\\');
  const dir = t.file.replace(/\\/g, '/').replace(/\/[^/]*$/, '');
  const absolute = rel.startsWith('/') || /^[a-z]:\//i.test(rel);
  let abs = absolute ? rel : C.joinPath(dir, rel);
  if (!absolute && dir.startsWith('/')) abs = `/${abs}`;
  if (win) abs = abs.replace(/\//g, '\\');
  openFile(abs).catch(() => notice(`找不到檔案：${rel}`, 'err'));
}

function setMdMode(t, mode) {
  if (!mdCapable(t) || !MD_MODES.includes(mode)) return;
  if (!t.md) createMd(t);
  const m = t.md;
  if (m.mode === mode) return;
  if (mode === 'preview') m.back = m.mode;
  m.mode = mode;
  const key = mdKey(t);
  if (mode === 'edit') delete st.mdModes[key]; else st.mdModes[key] = mode;
  if (mode === 'preview' && st.find.open) closeFind();
  layoutTab(t);
  if (mode === 'preview') m.scroll.focus({ preventScroll: true });
  else { t.view.render(true); t.view.focus(); }
  updateStatusBar();
  saveStateSoon();
}

/** ⌘⇧V：預覽 ↔ 切換到預覽之前的模式 */
function toggleMdPreview() {
  const t = activeTab();
  if (!mdCapable(t)) { notice('只有 Markdown（.md、.markdown）與 SVG 檔案可以預覽'); return; }
  setMdMode(t, mdMode(t) === 'preview' ? (t.md.back || 'edit') : 'preview');
}

function updateMdBar() {
  updateMdTools();
  const bar = $('#mdBar');
  const t = activeTab();
  bar.hidden = !mdCapable(t);
  if (bar.hidden) return;
  const mode = mdMode(t);
  for (const b of $$('button', bar)) b.classList.toggle('on', b.dataset.md === mode);
}

/** 分割模式的分隔線：拖曳調整左右比例（20%～80%），記住上次的位置 */
function startMdSplit(e) {
  e.preventDefault();
  const stage = $('#stage');
  const r = stage.getBoundingClientRect();
  e.currentTarget.classList.add('drag');
  const handle = e.currentTarget;
  const move = (ev) => {
    const p = Math.max(20, Math.min(80, ((ev.clientX - r.left) / r.width) * 100));
    stage.style.setProperty('--md-split', `${p.toFixed(1)}%`);
  };
  const up = () => {
    handle.classList.remove('drag');
    removeEventListener('mousemove', move);
    removeEventListener('mouseup', up);
    store.set('mdSplit', stage.style.getPropertyValue('--md-split'));
    const t = activeTab();
    if (t && t.kind === 'file' && !t.unavailable) t.view.render(true);
  };
  addEventListener('mousemove', move);
  addEventListener('mouseup', up);
}

function initMdBar() {
  const sp = store.get('mdSplit', '');
  if (sp) $('#stage').style.setProperty('--md-split', sp);
  for (const b of $$('#mdBar button')) b.onclick = () => setMdMode(activeTab(), b.dataset.md);
  initMdTools();
}

/* ───────────── Markdown 編輯工具列 ───────────── */

const MD_KEYS = { bold: 'Mod+B', italic: 'Mod+I' };
const MD_ICONS = {
  bold: '<b>B</b>', italic: '<i>I</i>', strike: '<s>S</s>', code: '&lt;/&gt;', ul: '•≡', ol: '1.', task: '☑', quote: '❝',
  link: '🔗', image: '🖼', table: '⊞', codeblock: '{ }', hr: '―', pagebreak: '⤓',
};
const MD_GROUP_END = new Set(['code', 'quote']); // 這些按鈕後面加分隔線
const mdCmdId = (cmd) => `md${cmd[0].toUpperCase()}${cmd.slice(1)}`;
/** 作用中分頁是 Markdown，且在編輯或分割模式 */
const mdEditable = (t) => !!t && mdKind(t) === 'md' && mdMode(t) !== 'preview';

/** 工具列與快捷鍵：對目前的選取套用 Markdown 格式（一次動作一次復原） */
function mdFormatAtCaret(cmd) {
  const t = codeTab();
  if (!t || mdKind(t) !== 'md') return;
  if (mdMode(t) === 'preview') { notice('請切換到編輯或分割模式'); return; }
  const ta = t.view.ta;
  if (ta.readOnly) return;
  applyEdit(t.view, C.mdFormat(ta.value, ta.selectionStart, ta.selectionEnd, cmd));
}

function initMdTools() {
  const bar = $('#mdTools');
  const heads = [1, 2, 3, 4, 5, 6].map((n) => `<option value="h${n}">標題 ${n}</option>`).join('');
  bar.innerHTML = `<select class="md-h" title="標題"><option value="">標題</option>${heads}</select><span class="sep"></span>`
    + C.MD_TOOLS.map(([cmd]) => `<button class="ib sm" data-md-cmd="${cmd}">${MD_ICONS[cmd] || esc(cmd)}</button>${MD_GROUP_END.has(cmd) ? '<span class="sep"></span>' : ''}`).join('');
  // mousedown 擋掉預設動作，編輯區才不會失去焦點與選取
  bar.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-md-cmd]');
    if (b && !b.disabled) mdFormatAtCaret(b.dataset.mdCmd);
  });
  const sel = $('.md-h', bar);
  sel.addEventListener('change', () => {
    const v = sel.value;
    sel.value = '';
    if (v) mdFormatAtCaret(v);
  });
  refreshMdToolTitles();
}

function refreshMdToolTitles() {
  const title = (id, text) => (keyLabel(id) ? `${text}（${keyLabel(id)}）` : text);
  for (const b of $$('#mdTools button[data-md-cmd]')) {
    const cmd = b.dataset.mdCmd;
    b.title = title(mdCmdId(cmd), (C.MD_TOOLS.find(([c]) => c === cmd) || [])[1] || cmd);
  }
}

function updateMdTools() {
  const bar = $('#mdTools');
  const t = activeTab();
  bar.hidden = !mdEditable(t);
  if (bar.hidden) return;
  const ro = !!t.view.ta.readOnly;
  for (const el of $$('button, select', bar)) el.disabled = ro;
  bar.title = ro ? '唯讀檔案，無法編輯' : '';
}

/* ───────────── 分享專案給其他工具（git-tool.project） ───────────── */

const NO_RECEIVER = '沒有可以接收專案的工具，可以到擴充商店安裝「Git 工具」';

/** 重新查詢能接收專案的工具（Git 工具等），更新選單與 Git 面板的按鈕 */
async function refreshTargets() {
  try {
    st.targets = td.exchange ? await td.exchange.receivers('git-tool.project') : [];
  } catch { st.targets = []; }
  const item = $('#openInItem');
  item.hidden = !st.targets.length || !project();
  item.textContent = targetLabel();
  $('#shareProjItem').hidden = !td.exchange || !project();
  renderGit();
}
const targetLabel = () => (st.targets.length === 1 ? st.targets[0].title || `在${st.targets[0].name}開啟` : '在其他工具開啟…');
const targetName = () => (st.targets.length === 1 ? st.targets[0].name : '其他工具');

/** 「在 Git 工具開啟」（專案選單、「變更」分頁的 🌿）：把目前的專案交給 Git 工具；file 為絕對路徑時一併帶上 */
async function openInFlow({ file, line } = {}) {
  const p = project();
  if (!p || !td.exchange) return;
  const payload = { name: p.name, path: p.root };
  const rel = file ? relOf(file) : null;
  if (rel) { payload.file = rel; if (line) payload.line = line; }
  const pkg = await td.exchange.create('git-tool.project', payload, { title: p.name, description: p.root });
  const r = await td.exchange.share(pkg, { fallback: 'none' });
  if (r.status === 'no-receiver') { notice(NO_RECEIVER, 'err'); refreshTargets(); return; }
  if (r.status === 'error') throw new Error(r.message || '無法交給其他工具');
  if (r.status === 'delivered' && r.result && r.result.status === 'rejected') throw new Error(r.result.message || '對方無法開啟這個專案');
}

/**
 * 把專案交給指定的工具（preferReceiver）。
 * dir：專案裡的資料夾（相對路徑），省略時是整個專案；file、line：目前開著的檔案（絕對路徑）。
 */
async function deliverProject(extId, { dir = '', file, line } = {}) {
  const p = project();
  if (!p || !td.exchange) return;
  const root = dir ? absOf(dir) : p.root;
  const name = dir ? basename(dir) : p.name;
  const rel = !dir && file ? relOf(file) : null;
  const payload = C.projectPayload({ name, root, file: rel, line: rel ? line : undefined });
  const pkg = await td.exchange.create('git-tool.project', payload, { title: name, description: root });
  const r = await td.exchange.share(pkg, { fallback: 'none', preferReceiver: extId });
  if (r.status === 'no-receiver') { notice(NO_RECEIVER, 'err'); refreshTargets(); return; }
  if (r.status === 'error') throw new Error(r.message || '無法交給其他工具');
  if (r.status === 'delivered') {
    if (r.result && r.result.status === 'rejected') throw new Error(r.result.message || '對方無法開啟這個專案');
    notice(`已把「${name}」交給${r.receiver ? `「${r.receiver.name}」` : '其他工具'}`);
  }
}

/**
 * 「分享專案…」：由這裡列出可以接收專案的工具讓使用者選（只有一個也列出，不直接交給 Git 工具），
 * 加上在終端機開啟、在檔案總管顯示、複製路徑。dir 有值時分享專案裡的資料夾，只列接收端。
 * at：選單出現的位置（滑鼠事件或 { clientX, clientY }）；沒有時顯示在畫面上方中間。
 */
async function shareProject(at, { dir = '' } = {}) {
  const p = project();
  if (!p) { notice('請先建立或選擇專案', 'err'); return; }
  if (!td.exchange) { notice('這個版本的 ToolDock 不支援資料交換，請更新到 1.4.0 以上', 'err'); return; }
  await refreshTargets();
  const t = dir ? null : codeTab();
  const cur = t && t.file ? { file: t.file, line: C.cursorInfo(t.view.ta.value, t.view.ta.selectionStart).line } : {};
  const abs = dir ? absOf(dir) : p.root;
  const items = C.shareProjectMenu(st.targets, { mac: IS_MAC, local: !dir }).map((it) => {
    if (it === '-') return it;
    switch (it.kind) {
      case 'receiver': return [it.label, () => deliverProject(it.extId, { dir, ...cur })];
      case 'none': return [it.label, () => notice(NO_RECEIVER, 'err')];
      case 'terminal': return [it.label, () => openTerminalAt(dir)];
      case 'reveal': return [it.label, () => td.invoke('reveal', abs)];
      default: return [it.label, () => copyText(abs)];
    }
  });
  const pos = at && at.clientX !== undefined ? at : { clientX: innerWidth / 2 - 140, clientY: 60 };
  contextMenu({ clientX: pos.clientX, clientY: pos.clientY, preventDefault() {} }, items);
}

/** 其他工具（Git 工具）送來的專案：切換過去，有指定檔案時開啟並跳到該行 */
async function openProjectCommand(c) {
  st.projects = await td.invoke('projects');
  if (st.pid !== c.id) await switchProject(c.id);
  else renderProjects();
  if (st.pid !== c.id) return; // 使用者取消了切換（有未儲存的分頁）
  if (c.file) await openFile(c.file, { line: c.line || undefined });
}

async function renameProject() {
  const p = project();
  if (!p) return;
  const name = await ask('專案名稱', p.name);
  if (name === null) return;
  st.projects = await td.invoke('renameProject', { id: p.id, name });
  renderProjects();
}

async function removeProject() {
  const p = project();
  if (!p) return;
  const r = await td.dialog.message({
    type: 'question', message: `從清單移除專案「${p.name}」？`, detail: `只會從清單移除，不會刪除資料夾：\n${p.root}`,
    buttons: ['移除', '取消'], defaultId: 1, cancelId: 1,
  });
  if (r.response !== 0) return;
  st.projects = await td.invoke('removeProject', p.id);
  await switchProject(st.projects[0] ? st.projects[0].id : null, st.projects[0] ? undefined : null);
}

let stateTimer = null;
function saveStateSoon() { clearTimeout(stateTimer); stateTimer = setTimeout(saveState, 500); }
async function saveState() {
  clearTimeout(stateTimer);
  if (!st.pid) return;
  const a = activeTab();
  const state = {
    expanded: [...st.tree.expanded],
    tabs: st.tabs.filter((t) => (t.kind === 'file' || t.kind === 'image' || t.kind === 'pdf') && t.file && relOf(t.file) !== null && !t.preview).map((t) => relOf(t.file)),
    active: a && a.file ? relOf(a.file) : null,
    side: st.side,
    searchDir: $('#sDir').value.trim(),
    searchDepth: srch.maxDepth,
    // 只記專案裡的檔案（相對路徑），最多 200 筆
    mdModes: Object.fromEntries(Object.entries(st.mdModes).filter(([k]) => !/^(\/|[a-z]:[\\/])/i.test(k)).slice(-200)),
    // Java 中斷點：專案相對路徑 → 行號
    breakpoints: window.JavaUI ? window.JavaUI.stateOf() : undefined,
  };
  try { await td.invoke('saveState', { id: st.pid, state }); } catch { /* 忽略 */ }
}

function renderRecent() {
  const box = $('#recentBox');
  const recent = (st.info && st.info.recent) || [];
  box.innerHTML = recent.length
    ? `<div class="sep"></div><div class="label">最近開啟的檔案（專案外）</div>${recent.slice(0, 8).map((f) => `<button class="item" data-recent="${esc(f)}" title="${esc(f)}"><span class="it">${esc(basename(f))}</span></button>`).join('')}`
    : '';
}

async function openFileDialog() {
  const p = project();
  const r = await td.dialog.open({ title: '開啟檔案', properties: ['openFile', 'multiSelections'], defaultPath: p ? p.root : undefined });
  if (r.canceled) return;
  for (const f of r.filePaths) await openFile(f);
}

/* ───────────── 檔案樹 ───────────── */

const ICONS = {
  js: '🟨', mjs: '🟨', cjs: '🟨', jsx: '⚛️', ts: '🟦', tsx: '⚛️', json: '🧾', md: '📝', html: '🌐', htm: '🌐', css: '🎨', scss: '🎨', less: '🎨',
  py: '🐍', java: '☕', class: '☕', jar: '☕', cs: '#️⃣', go: '🐹', rs: '🦀', rb: '💎', php: '🐘', sql: '🗃', sh: '🐚', bat: '🐚', ps1: '🐚', xml: '📰', yml: '⚙️', yaml: '⚙️',
  png: '🖼', jpg: '🖼', jpeg: '🖼', gif: '🖼', svg: '🖼', webp: '🖼', ico: '🖼', pdf: '📕', zip: '📦', lock: '🔒', txt: '📄', log: '📜', env: '🔑',
};
const iconFor = (name) => ICONS[(name.split('.').pop() || '').toLowerCase()] || '📄';

// 讀取中的資料夾：同一個資料夾只送一次請求；列上顯示轉圈，讀超過 0.3 秒時狀態列也提示，
// 檔案多或後端正忙（建立索引、讀 Git 狀態）時才不會像當機
const dirLoads = new Map();
function loadDir(rel) {
  if (dirLoads.has(rel)) return dirLoads.get(rel);
  const pid = st.pid;
  const row = $(`#tree .row[data-rel="${CSS.escape(rel)}"]`);
  if (row) row.classList.add('loading');
  const msg = `正在讀取資料夾 ${rel || '專案根目錄'}…`;
  const slow = setTimeout(() => notice(msg), 300);
  const p = td.invoke('listDir', { id: pid, rel }).then((list) => {
    if (st.pid === pid) st.tree.kids.set(rel, list);
    return list;
  }).finally(() => {
    clearTimeout(slow);
    if (dirLoads.get(rel) === p) dirLoads.delete(rel);
    const r = $(`#tree .row[data-rel="${CSS.escape(rel)}"]`);
    if (r) r.classList.remove('loading');
    if ($('#stNotice').textContent === msg) notice('');
  });
  dirLoads.set(rel, p);
  return p;
}

async function loadTree() {
  const tree = $('#tree');
  if (!st.pid) { renderTree(); return; }
  try {
    await loadDir('');
    // 已展開的資料夾一併載入；不存在的移除
    const dirs = [...st.tree.expanded].sort((a, b) => a.split('/').length - b.split('/').length);
    for (const d of dirs) {
      const parent = st.tree.kids.get(dirname(d));
      if (!parent || !parent.some((e) => e.dir && e.rel === d)) { st.tree.expanded.delete(d); continue; }
      try { await loadDir(d); } catch { st.tree.expanded.delete(d); }
    }
    renderTree();
  } catch (err) {
    tree.innerHTML = `<div class="empty-msg">無法讀取專案資料夾：${esc(err.message)}<br><button class="secondary sm" data-act="removeProject">從清單移除專案</button></div>`;
  }
}

async function refreshDir(rel) {
  if (!st.tree.kids.has(rel) && rel) return;
  try { await loadDir(rel); } catch { /* 忽略 */ }
  renderTree();
}

function renderTree() {
  const tree = $('#tree');
  if ($('#filter').value.trim()) { renderFilter(); return; }
  if (!st.pid) {
    tree.innerHTML = '<div class="empty-msg">還沒有專案。建立專案後，這裡會顯示資料夾內容。<br><button class="sm" data-act="addProject">＋ 建立專案…</button></div>';
    return;
  }
  const rows = [];
  const walk = (rel, depth) => {
    for (const e of st.tree.kids.get(rel) || []) {
      const open = e.dir && st.tree.expanded.has(e.rel);
      const g = e.dir ? st.gitDirs.get(e.rel) : st.gitMap.get(e.rel);
      const deco = !g ? '' : e.dir ? `<span class="dot g-${esc(g)}"></span>` : `<span class="gs g-${esc(g)}">${g === '?' ? 'U' : esc(g)}</span>`;
      rows.push(`<div class="row${e.rel === st.tree.sel ? ' sel' : ''}${e.link ? ' link' : ''}${e.dir && dirLoads.has(e.rel) ? ' loading' : ''}" data-rel="${esc(e.rel)}" data-dir="${e.dir ? 1 : ''}" title="${esc(e.rel)}" style="--d:${depth}">`
        + `<span class="tw">${e.dir ? (open ? '▾' : '▸') : ''}</span><span class="ic">${e.dir ? (open ? '📂' : '📁') : iconFor(e.name)}</span>`
        + `<span class="nm${g && !e.dir ? ` g-${esc(g)}` : ''}">${esc(e.name)}</span>${deco}</div>`);
      if (open) walk(e.rel, depth + 1);
    }
  };
  walk('', 0);
  tree.innerHTML = rows.join('') || '<div class="empty-msg">資料夾是空的</div>';
}

function markTreeSel() {
  for (const r of $$('#tree .row.sel')) r.classList.remove('sel');
  const row = $(`#tree .row[data-rel="${CSS.escape(st.tree.sel)}"]`);
  if (row) { row.classList.add('sel'); row.scrollIntoView({ block: 'nearest' }); }
}

async function toggleDir(rel, open = !st.tree.expanded.has(rel)) {
  if (open) {
    st.tree.expanded.add(rel);
    if (!st.tree.kids.has(rel)) {
      // 先把箭頭轉成展開，讓使用者知道點到了；內容讀好再畫出來
      const row = $(`#tree .row[data-rel="${CSS.escape(rel)}"]`);
      if (row) { $('.tw', row).textContent = '▾'; $('.ic', row).textContent = '📂'; }
      try { await loadDir(rel); } catch (err) {
        st.tree.expanded.delete(rel);
        renderTree();
        throw new Error(`無法讀取資料夾 ${rel}：${err && err.message ? err.message : err}`);
      }
    }
  } else st.tree.expanded.delete(rel);
  renderTree();
  saveStateSoon();
}

/** 展開到某個檔案並選取 */
async function revealInTree(rel) {
  const parts = rel.split('/');
  for (let i = 1; i < parts.length; i++) {
    const d = parts.slice(0, i).join('/');
    st.tree.expanded.add(d);
    if (!st.tree.kids.has(d)) { try { await loadDir(d); } catch { break; } }
  }
  st.tree.sel = rel;
  setSide('files');
  $('#filter').value = '';
  renderTree();
  markTreeSel();
}

async function onTreeClick(e, dbl) {
  const row = e.target.closest('.row');
  if (!row) return;
  const rel = row.dataset.rel;
  st.tree.sel = rel;
  if (row.dataset.dir) { if (!dbl) await toggleDir(rel); else markTreeSel(); return; }
  markTreeSel();
  await openFile(absOf(rel), { preview: !dbl });
}

function onTreeContext(e) {
  if (!st.pid) return;
  const row = e.target.closest('.row');
  const rel = row ? row.dataset.rel : '';
  const isDir = row ? !!row.dataset.dir : true;
  const dir = isDir ? rel : dirname(rel);
  if (row) { st.tree.sel = rel; markTreeSel(); }
  const items = [];
  if (row && !isDir) items.push(['開啟', () => openFile(absOf(rel))]);
  if (row && !isDir && canShare(rel)) items.push(['分享給其他工具…', () => shareFile(absOf(rel), e)]);
  if (row && !isDir && st.gitMap.has(rel)) items.push(['查看 Git 差異', () => openDiffForRel(rel)]);
  if (row && !isDir && st.git && st.git.repo && !isUntracked(rel)) items.push(['檔案歷史', () => openHistory(absOf(rel))]);
  const rv = row && !isDir ? restorableEntry(rel) : null;
  if (rv) items.push([rv.area === 'untracked' ? '刪除未追蹤的檔案…' : '還原 Git 變更…', () => restoreEntries([rv])]);
  if (row && isDir && td.exchange) items.push(['分享這個資料夾給其他工具…', () => shareProject(e, { dir: rel })]);
  if (items.length) items.push('-');
  items.push(['新增檔案…', () => createIn(dir, false)], ['新增資料夾…', () => createIn(dir, true)]);
  if (row) items.push(['重新命名…', () => renameEntry(rel)]);
  items.push('-', [isDir && rel ? '在這個資料夾中搜尋…' : '在專案中搜尋…', () => openSearch(false, { dir: isDir && rel ? rel : '', maxDepth: 0 })]);
  if (isDir && rel) items.push(['在此資料夾單層搜尋…', () => openSearch(false, { dir: rel, maxDepth: 1 })]);
  else if (row && !isDir && dir) {
    items.push(['在所在資料夾中搜尋…', () => openSearch(false, { dir, maxDepth: 0 })]);
    items.push(['在所在資料夾單層搜尋…', () => openSearch(false, { dir, maxDepth: 1 })]);
  } else items.push(['在專案根目錄單層搜尋…', () => openSearch(false, { dir: '', maxDepth: 1 })]);
  items.push('-');
  const abs = row ? absOf(rel) : project().root;
  items.push(['複製路徑', () => copyText(abs)]);
  if (row) items.push(['複製相對路徑', () => copyText(rel)]);
  items.push([IS_MAC ? '在 Finder 中顯示' : '在檔案總管中顯示', () => td.invoke('reveal', abs)]);
  items.push([row && !isDir ? '在終端機開啟所在資料夾' : '在終端機開啟', () => openTerminalAt(dir)]);
  items.push('-', ['重新整理', () => refreshAll()]);
  contextMenu(e, items);
}

/** 在終端機開啟專案裡的資料夾（rel 為空字串時是專案根目錄） */
async function openTerminalAt(rel = '') {
  if (!project()) { notice('請先建立或選擇專案', 'err'); return; }
  const r = await td.invoke('openTerminal', { id: st.pid, rel });
  notice(`已在終端機開啟 ${r.dir}`);
}

async function createIn(dir, isDir) {
  const name = await ask(isDir ? `新增資料夾（位於 ${dir || '專案根目錄'}）` : `新增檔案（位於 ${dir || '專案根目錄'}）`, '');
  if (!name) return;
  try {
    const r = await td.invoke('create', { id: st.pid, dir, name, isDir });
    if (dir) st.tree.expanded.add(dir);
    st.fileList = null;
    await refreshDir(dir);
    await revealInTree(r.rel);
    if (!isDir) await openFile(r.file);
    refreshGitSoon(300);
  } catch (err) { fail(err); }
}

async function renameEntry(rel) {
  const old = basename(rel);
  const dot = old.lastIndexOf('.');
  const name = await ask('重新命名', old, { select: [0, dot > 0 ? dot : old.length] });
  if (!name || name === old) return;
  try {
    const r = await td.invoke('rename', { id: st.pid, rel, name });
    // 已開啟的分頁跟著改路徑
    const sep = st.info.sep;
    for (const t of st.tabs) {
      if (t.kind !== 'file' || !t.file) continue;
      if (t.file === r.from || t.file.startsWith(r.from + sep)) {
        t.file = r.file + t.file.slice(r.from.length);
        t.name = basename(t.file);
        t.title = t.file;
        if (!t.langManual) t.view.setLang(C.langFor(t.name));
      }
    }
    const fix = (s) => (s === rel || s.startsWith(`${rel}/`) ? r.rel + s.slice(rel.length) : s);
    st.tree.expanded = new Set([...st.tree.expanded].map(fix));
    st.fileList = null;
    await loadTree();
    await revealInTree(r.rel);
    renderTabs();
    updateStatusBar();
    refreshGitSoon(300);
  } catch (err) { fail(err); }
}

async function refreshAll() {
  if (!st.pid) return;
  await withBusy('正在重新整理專案…', async () => {
    st.fileList = null;
    busy.step('讀取檔案樹');
    await loadTree();
    busy.step('讀取 Git 狀態');
    await refreshGit();
  });
  for (const t of st.tabs) checkExternal(t);
}

/* ───────────── 檔名搜尋 ───────────── */

let filterSel = 0;
async function renderFilter() {
  const q = $('#filter').value.trim().toLowerCase();
  const tree = $('#tree');
  if (!q) { renderTree(); return; }
  if (!st.pid) return;
  if (!st.fileList) {
    tree.innerHTML = '<div class="empty-msg">讀取檔案清單…</div>';
    try { st.fileList = await td.invoke('listFiles', st.pid); } catch (err) { tree.innerHTML = `<div class="empty-msg">${esc(err.message)}</div>`; return; }
    if ($('#filter').value.trim().toLowerCase() !== q) return;
  }
  const hits = [];
  for (const rel of st.fileList.files) {
    const s = matchScore(rel, q);
    if (s !== null) hits.push({ rel, s });
  }
  hits.sort((a, b) => a.s - b.s || a.rel.length - b.rel.length);
  const shown = hits.slice(0, 300);
  filterSel = Math.min(filterSel, Math.max(0, shown.length - 1));
  tree.innerHTML = shown.map((h, i) => {
    const name = basename(h.rel);
    const g = st.gitMap.get(h.rel);
    return `<div class="row hit-name${i === filterSel ? ' sel' : ''}" data-rel="${esc(h.rel)}" title="${esc(h.rel)}">`
      + `<span class="ic">${iconFor(name)}</span><span class="nm${g ? ` g-${esc(g)}` : ''}">${markMatch(name, q)}</span><span class="dir">${esc(dirname(h.rel))}</span></div>`;
  }).join('') || '<div class="empty-msg">找不到符合的檔案</div>';
  if (hits.length > shown.length || st.fileList.truncated) {
    tree.insertAdjacentHTML('beforeend', `<div class="empty-msg">${st.fileList.truncated ? '專案檔案太多，只搜尋了前 30,000 個。' : ''}共 ${hits.length.toLocaleString()} 筆，只顯示前 300 筆</div>`);
  }
}

/** 分數越小越符合；不符合回傳 null（檔名包含 < 路徑包含 < 依序出現） */
function matchScore(rel, q) {
  const r = rel.toLowerCase();
  const name = r.slice(r.lastIndexOf('/') + 1);
  let i = name.indexOf(q);
  if (i >= 0) return (i === 0 ? 0 : 1) * 1000 + i;
  i = r.indexOf(q);
  if (i >= 0) return 2000 + i;
  let p = 0;
  for (const ch of q) { if (ch === ' ') continue; p = r.indexOf(ch, p); if (p < 0) return null; p++; }
  return 3000 + p;
}

function markMatch(name, q) {
  const i = name.toLowerCase().indexOf(q);
  if (i < 0) return esc(name);
  return `${esc(name.slice(0, i))}<b>${esc(name.slice(i, i + q.length))}</b>${esc(name.slice(i + q.length))}`;
}

function onFilterKey(e) {
  const rows = $$('#tree .row');
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    filterSel = Math.max(0, Math.min(rows.length - 1, filterSel + (e.key === 'ArrowDown' ? 1 : -1)));
    rows.forEach((r, i) => r.classList.toggle('sel', i === filterSel));
    if (rows[filterSel]) rows[filterSel].scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const r = rows[filterSel];
    if (r) openFile(absOf(r.dataset.rel)).then(() => { if (!e.shiftKey) { $('#filter').value = ''; revealInTree(r.dataset.rel); } }).catch(fail);
  } else if (e.key === 'Escape') {
    $('#filter').value = '';
    renderTree();
    const t = activeTab();
    if (t && t.kind === 'file') t.view.focus();
  }
}

/* ───────────── Git ───────────── */

const GIT_GROUPS = [['conflict', '合併衝突'], ['staged', '已暫存的變更'], ['unstaged', '變更'], ['untracked', '未追蹤']];

let gitTimer = null;
function refreshGitSoon(ms = 1500) { clearTimeout(gitTimer); gitTimer = setTimeout(refreshGit, ms); }
let gitBusy = false;
let gitAgain = false;
async function refreshGit() {
  clearTimeout(gitTimer);
  if (!st.pid) return;
  if (gitBusy) { gitAgain = true; return; }
  gitBusy = true;
  gitAgain = false;
  const pid = st.pid;
  try {
    const g = await td.invoke('gitStatus', pid);
    if (pid !== st.pid) return;
    st.git = g;
  } catch (err) {
    st.git = { repo: false, message: err.message };
  } finally {
    gitBusy = false;
    if (gitAgain) setTimeout(refreshGit, 0);
  }
  buildGitMaps();
  renderGit();
  if ($('#filter').value.trim()) renderFilter(); else renderTree();
}

function buildGitMaps() {
  st.gitMap.clear();
  st.gitDirs.clear();
  const g = st.git;
  if (!g || !g.repo) return;
  // 同一個檔案同時在暫存與工作目錄時，以工作目錄的狀態顯示
  for (const area of ['staged', 'unstaged', 'untracked', 'conflict']) {
    for (const e of g[area]) {
      if (e.rel.startsWith('..')) continue;
      st.gitMap.set(e.rel, e.status);
      const parts = e.rel.split('/');
      for (let i = 1; i < parts.length; i++) {
        const d = parts.slice(0, i).join('/');
        const cur = st.gitDirs.get(d);
        if (!cur || e.status === 'U' || (cur !== 'U' && e.status === 'M')) st.gitDirs.set(d, e.status);
      }
    }
  }
}

function renderGit() {
  const g = st.git;
  const head = $('#gitHead');
  const box = $('#changes');
  const count = $('#gitCount');
  if (!st.pid) {
    head.innerHTML = '';
    box.innerHTML = '<div class="empty-msg">建立專案後，這裡會列出 Git 異動。</div>';
    count.hidden = true;
    return;
  }
  if (!g) { head.innerHTML = ''; box.innerHTML = '<div class="empty-msg">讀取 Git 狀態…</div>'; return; }
  if (!g.repo) {
    head.innerHTML = '';
    box.innerHTML = `<div class="empty-msg">${esc(g.message || '這個專案不是 Git 儲存庫')}<br><button class="secondary sm" data-act="refreshGit">重新檢查</button>`
      + `${st.targets.length ? ` <button class="secondary sm" data-act="openInGit" title="在 ${esc(targetName())}建立儲存庫（git init）">${esc(targetLabel())}</button>` : ''}</div>`;
    count.hidden = true;
    return;
  }
  const total = GIT_GROUPS.reduce((n, [k]) => n + g[k].length, 0);
  count.hidden = !total;
  count.textContent = total > 999 ? '999+' : String(total);
  const ab = [g.ahead ? `↑${g.ahead}` : '', g.behind ? `↓${g.behind}` : ''].filter(Boolean).join(' ');
  head.innerHTML = `<div class="br"><span>⎇</span><span class="name" title="${esc(g.upstream ? `追蹤 ${g.upstream}` : '')}">${esc(g.branch || '（未知分支）')}</span>`
    + `${ab ? `<span class="ab" title="領先 ${g.ahead}、落後 ${g.behind} 個提交">${ab}</span>` : ''}`
    + `${st.targets.length ? `<button class="ib sm" data-act="openInGit" title="${esc(targetLabel())}：提交、推送、拉取、分支線圖">🌿</button>` : ''}<button class="ib sm" data-act="refreshGit" title="重新整理">⟳</button></div>`
    + `<div class="head" title="${esc(g.head)}">${g.noCommits ? '尚未有任何提交' : esc(g.head)}</div>`;
  prunePicks();
  box.classList.toggle('picking', st.gitPick.size > 0);
  if (!total) { box.innerHTML = '<div class="empty-msg">沒有異動，工作目錄是乾淨的 ✓</div>'; return; }
  const rows = [];
  if (st.gitPick.size) {
    rows.push(`<div class="pickbar"><span class="pn">已選取 ${st.gitPick.size} 個檔案</span>`
      + '<button class="sm" data-pact="restore" title="捨棄所選檔案的變更；未追蹤的檔案會被刪除">↶ 還原所選</button>'
      + '<button class="ib sm" data-pact="clear" title="取消選取（Esc）">✕</button></div>');
  }
  for (const [area, title] of GIT_GROUPS) {
    const list = g[area];
    if (!list.length) continue;
    const closed = st.gitCollapsed.has(area);
    const all = area === 'unstaged' ? '<button class="ib xs" data-rvall="1" title="捨棄全部變更">↶</button>' : area === 'untracked' ? '<button class="ib xs" data-rvall="1" title="刪除全部未追蹤的檔案">↶</button>' : '';
    rows.push(`<div class="grp-h" data-grp="${area}"><span class="tw">${closed ? '▸' : '▾'}</span>${title}<span class="n">${list.length}</span><span class="acts">${all}</span></div>`);
    if (closed) continue;
    list.forEach((e, i) => {
      const name = basename(e.rel);
      const dir = dirname(e.rel);
      const sel = activeDiffKey() === `${area}:${e.path}` ? ' sel' : '';
      const pickable = PICK_AREAS.has(area);
      const picked = pickable && st.gitPick.has(pickKey(area, e)) ? ' picked' : '';
      rows.push(`<div class="row${sel}${picked}" data-area="${area}" data-i="${i}" title="${esc(`${e.rel}（${e.label}${e.orig ? `，原為 ${e.orig}` : ''}）`)}" style="padding-left:20px">`
        + (pickable ? `<input type="checkbox" class="pk" tabindex="-1" ${picked ? 'checked' : ''} title="選取（${IS_MAC ? '⌘' : 'Ctrl'} 點選加選、⇧ 點選範圍）">` : '')
        + `<span class="ic">${iconFor(name)}</span><span class="nm g-${esc(e.status)}">${esc(name)}</span><span class="dir">${esc(dir)}</span>`
        + (area === 'unstaged' || area === 'untracked' ? `<span class="acts"><button class="ib xs" data-rv="1" title="${area === 'untracked' ? '刪除未追蹤的檔案' : '捨棄變更（改回暫存區的版本）'}">↶</button></span>` : '')
        + `<span class="gs g-${esc(e.status)}">${e.status === '?' ? 'U' : esc(e.status)}</span></div>`);
    });
  }
  box.innerHTML = rows.join('');
}

const activeDiffKey = () => { const t = activeTab(); return t && t.kind === 'diff' ? `${t.entry.area}:${t.entry.path}` : ''; };

/* 「變更」清單多選：只有工作目錄的變更與未追蹤的檔案可以選（已暫存的不還原） */
const PICK_AREAS = new Set(['unstaged', 'untracked']);
const pickKey = (area, e) => `${area}:${e.path}`;

/** 去掉已經不在清單中的選取（例如還原後、git 狀態改變後） */
function prunePicks() {
  const g = st.git;
  if (!g || !g.repo) { st.gitPick.clear(); return; }
  const alive = new Set();
  for (const area of PICK_AREAS) for (const e of g[area]) alive.add(pickKey(area, e));
  for (const k of [...st.gitPick]) if (!alive.has(k)) st.gitPick.delete(k);
  if (st.gitAnchor && !alive.has(st.gitAnchor)) st.gitAnchor = null;
}

function pickedEntries() {
  const g = st.git;
  if (!g || !g.repo) return [];
  const out = [];
  for (const area of PICK_AREAS) for (const e of g[area]) if (st.gitPick.has(pickKey(area, e))) out.push(e);
  return out;
}

/** 目前畫面上可選的列，依顯示順序 */
const pickRows = () => [...$$('#changes .row[data-area]')].filter((r) => PICK_AREAS.has(r.dataset.area));
const rowKey = (row) => pickKey(row.dataset.area, gitEntry(row));

function togglePick(row) {
  if (!PICK_AREAS.has(row.dataset.area)) { notice('已暫存的變更不能在這裡還原，只能選取「變更」與「未追蹤」中的檔案'); return; }
  const k = rowKey(row);
  if (st.gitPick.has(k)) st.gitPick.delete(k); else st.gitPick.add(k);
  st.gitAnchor = k;
  renderGit();
}

/** ⇧ 點選：從上次點選的列到這一列全部選取 */
function pickRange(row) {
  if (!PICK_AREAS.has(row.dataset.area)) return;
  const rows = pickRows();
  const to = rows.indexOf(row);
  const from = st.gitAnchor ? rows.findIndex((r) => rowKey(r) === st.gitAnchor) : -1;
  if (from < 0) { togglePick(row); return; }
  for (let i = Math.min(from, to); i <= Math.max(from, to); i++) st.gitPick.add(rowKey(rows[i]));
  renderGit();
}

function clearPicks() {
  if (!st.gitPick.size) return false;
  st.gitPick.clear();
  st.gitAnchor = null;
  renderGit();
  return true;
}

function pickAll() {
  for (const r of pickRows()) st.gitPick.add(rowKey(r));
  renderGit();
}

async function restorePicked() {
  const list = pickedEntries();
  if (!list.length) return;
  await restoreEntries(list);
}
const gitEntry = (row) => st.git[row.dataset.area][Number(row.dataset.i)];

function setSide(side) {
  st.side = side;
  for (const b of $$('#sideTabs button')) b.classList.toggle('on', b.dataset.side === side);
  $('#filesPane').hidden = side !== 'files';
  $('#gitPane').hidden = side !== 'git';
  $('#searchPane').hidden = side !== 'search';
  $('#callsPane').hidden = side !== 'calls';
  if (side === 'calls') renderCalls();
  if (side === 'git' && !st.git) refreshGit();
  if (side === 'search') renderSearch();
  saveStateSoon();
}

async function openDiffForRel(rel) {
  const g = st.git;
  if (!g || !g.repo) return;
  for (const area of ['conflict', 'unstaged', 'untracked', 'staged']) {
    const e = g[area].find((x) => x.rel === rel);
    if (e) return openDiff(e);
  }
}

/* ───────────── 差異比對 ───────────── */

/**
 * 差異比對的畫面（標頭、左右標籤、內容），Git 異動與檔案歷史共用。
 * opts：head(pane) 回傳標頭 HTML；onAction(act, btn)；onOpenLine(bLine)；
 *       canRevert() 為 true 時每段變更有「還原此段」按鈕，按下時呼叫 onRevert(hunk)；sameText() 內容相同時的說明
 */
class DiffPane {
  constructor(el, opts) {
    this.el = el;
    this.opts = opts;
    this.expanded = new Set();
    this.data = null;
    el.classList.add('diff');
    el.innerHTML = '<div class="dhead"></div><div class="dlabels"><div></div><div></div></div><div class="dbody"></div>';
    this.head = $('.dhead', el);
    this.body = $('.dbody', el);
    this.body.addEventListener('click', (e) => {
      const rv = e.target.closest('.hrev');
      if (rv) { e.stopPropagation(); Promise.resolve(this.opts.onRevert(this.hunks[Number(rv.dataset.h)])).catch(fail); return; }
      const f = e.target.closest('.fold');
      if (f) { this.expanded.add(Number(f.dataset.start)); this.renderBody(); }
    });
    this.body.addEventListener('dblclick', (e) => {
      if (e.target.closest('.hrev')) return;
      const r = e.target.closest('.dr[data-b]');
      if (r && this.opts.onOpenLine) this.opts.onOpenLine(Number(r.dataset.b) + 1);
    });
    this.head.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.mode) { this.expanded.clear(); st.diffMode = b.dataset.mode; store.set('diffMode', st.diffMode); this.render(); }
      else if (b.dataset.nav) this.nav(Number(b.dataset.nav));
      else if (b.dataset.act && this.opts.onAction) Promise.resolve(this.opts.onAction(b.dataset.act, b)).catch(fail);
    });
  }

  loading() {
    this.body.className = 'dbody';
    this.body.innerHTML = '<div class="dnote">讀取中…</div>';
  }

  error(msg) {
    this.data = null;
    this.head.innerHTML = '';
    $('.dlabels', this.el).hidden = true;
    this.body.className = 'dbody';
    this.body.innerHTML = `<div class="dnote">${esc(msg)}</div>`;
  }

  async setData(d, file) {
    this.lang = C.langFor(file);
    await ensureLang(this.lang);
    this.data = d;
    this.expanded.clear();
    const a = d.left.text.replace(/\r\n?/g, '\n');
    const b = d.right.text.replace(/\r\n?/g, '\n');
    this.a = C.toLines(a);
    this.b = C.toLines(b);
    this.ops = C.diffLines(this.a, this.b);
    this.stats = C.diffStats(this.ops);
    this.hunks = C.hunks(this.ops);
    // 整段高亮後再切行，多行註解與字串才會正確
    this.ha = C.splitHtmlLines(highlightCode(this.a.join('\n'), this.lang));
    this.hb = C.splitHtmlLines(highlightCode(this.b.join('\n'), this.lang));
    this.render();
  }

  /** 標頭共用的部分 */
  statsHtml() {
    const s = this.stats;
    return `<span class="add">+${s.added}</span><span class="del">−${s.removed}</span>`;
  }

  navHtml() {
    return `<div class="seg"><button data-mode="sbs" class="${st.diffMode === 'sbs' ? 'on' : ''}">並排</button><button data-mode="uni" class="${st.diffMode === 'uni' ? 'on' : ''}">行內</button></div>`
      + '<button class="ib sm" data-nav="-1" title="上一個變更">↑</button><button class="ib sm" data-nav="1" title="下一個變更">↓</button>';
  }

  render() {
    const d = this.data;
    if (!d) return;
    this.head.innerHTML = this.opts.head(this);
    const labels = $('.dlabels', this.el);
    labels.hidden = st.diffMode !== 'sbs';
    labels.children[0].textContent = `${d.left.label}${d.left.note ? `（${d.left.note}）` : ''}`;
    labels.children[1].textContent = `${d.right.label}${d.right.note ? `（${d.right.note}）` : ''}`;
    this.renderBody();
  }

  renderBody() {
    const d = this.data;
    if (!d) return;
    this.body.className = 'dbody';
    if (d.left.binary || d.right.binary) { this.body.innerHTML = '<div class="dnote">二進位檔案，無法顯示差異。</div>'; return; }
    if (!this.ops.length) { this.body.innerHTML = '<div class="dnote">檔案是空的。</div>'; return; }
    if (!this.stats.added && !this.stats.removed) {
      this.body.innerHTML = `<div class="dnote">${esc(this.opts.sameText ? this.opts.sameText() : '內容相同（可能只有權限或換行字元不同）。')}</div>`;
      return;
    }
    const sbs = st.diffMode === 'sbs';
    const revert = !!(this.opts.canRevert && this.opts.canRevert());
    this.body.className = `dbody ${sbs ? 'sbs' : 'uni'}`;
    const digits = String(Math.max(this.a.length, this.b.length)).length;
    this.body.style.setProperty('--lnw', `calc(${digits}ch + 16px)`);
    const rows = C.fold(sbs ? C.sideBySide(this.ops) : C.unified(this.ops), 3, this.expanded);
    const A = (i) => lineHtml(this.ha[i] || '');
    const B = (i) => lineHtml(this.hb[i] || '');
    const out = [];
    let prev = 'eq';
    let hunk = -1;
    for (const r of rows) {
      if (r.kind === 'fold') { out.push(`<div class="dr fold" data-start="${r.start}"><span>⋯ 展開 ${r.count} 行未變更的內容</span></div>`); prev = 'eq'; continue; }
      const first = r.kind !== 'eq' && prev === 'eq';
      if (first) hunk++;
      const start = first ? ` data-chg="1" data-h="${hunk}"` : '';
      const bAttr = r.b !== null ? ` data-b="${r.b}"` : '';
      const rv = first && revert ? `<button class="hrev" data-h="${hunk}" title="把這一段改回「${esc(d.left.label)}」的內容">↶ 還原此段</button>` : '';
      prev = r.kind;
      if (sbs) {
        const lk = r.kind === 'eq' ? '' : r.a === null ? 'none' : 'del';
        const rk = r.kind === 'eq' ? '' : r.b === null ? 'none' : 'add';
        out.push(`<div class="dr"${start}${bAttr}><span class="n ${lk}">${r.a !== null ? r.a + 1 : ''}</span><span class="c ${lk}">${r.a !== null ? A(r.a) : ''}</span>`
          + `<span class="n ${rk}">${r.b !== null ? r.b + 1 : ''}</span><span class="c ${rk}">${r.b !== null ? B(r.b) : ''}</span>${rv}</div>`);
      } else {
        const k = r.kind === 'eq' ? '' : r.kind;
        out.push(`<div class="dr"${start}${bAttr}><span class="n ${k}">${r.a !== null ? r.a + 1 : ''}</span><span class="n ${k}">${r.b !== null ? r.b + 1 : ''}</span>`
          + `<span class="s ${k}">${r.kind === 'del' ? '−' : r.kind === 'add' ? '+' : ''}</span><span class="c ${k}">${r.kind === 'del' ? A(r.a) : B(r.b)}</span>${rv}</div>`);
      }
    }
    this.body.innerHTML = out.join('');
  }

  /** 跳到上一個／下一個變更 */
  nav(dir) {
    const chg = $$('.dr[data-chg]', this.body);
    if (!chg.length) return;
    const top = this.body.scrollTop;
    let i;
    if (dir > 0) { i = chg.findIndex((r) => r.offsetTop > top + 40); if (i < 0) i = 0; } else {
      i = -1;
      for (let k = chg.length - 1; k >= 0; k--) if (chg[k].offsetTop < top - 4) { i = k; break; }
      if (i < 0) i = chg.length - 1;
    }
    for (const r of $$('.dr.focus', this.body)) r.classList.remove('focus');
    chg[i].classList.add('focus');
    this.body.scrollTop = Math.max(0, chg[i].offsetTop - 60);
    notice(`第 ${i + 1} / ${chg.length} 處變更`);
  }
}

/** Git 異動的比對分頁 */
class DiffView {
  constructor(tab) {
    this.tab = tab;
    this.el = document.createElement('div');
    this.el.className = 'view';
    $('#stage').append(this.el);
    this.pane = new DiffPane(this.el, {
      head: (p) => this.headHtml(p),
      onAction: (act) => this.action(act),
      onOpenLine: (line) => { if (this.tab.entry.area !== 'staged') openFile(this.tab.entry.file, { line }).catch(fail); },
      canRevert: () => this.tab.entry.area === 'unstaged' && !!this.pane.data && this.pane.data.left.exists && this.pane.data.right.exists,
      onRevert: (h) => revertHunk(this.tab, h),
      sameText: () => (this.tab.entry.status === 'R' ? '內容相同（只有重新命名）。' : '內容相同（可能只有權限或換行字元不同）。'),
    });
  }

  async load() {
    const e = this.tab.entry;
    this.pane.loading();
    try {
      const d = await td.invoke('gitDiff', { id: st.pid, top: st.git.top, area: e.area, path: e.path, orig: e.orig });
      await this.pane.setData(d, e.path);
    } catch (err) {
      this.pane.error(`無法比對：${err.message}`);
    }
  }

  headHtml(p) {
    const e = this.tab.entry;
    const areaName = Object.fromEntries(GIT_GROUPS)[e.area];
    const restore = e.area === 'unstaged' ? '<button class="secondary sm" data-act="restore" title="捨棄工作目錄的變更，改回暫存區的版本">↶ 還原檔案…</button>'
      : e.area === 'untracked' ? '<button class="secondary sm" data-act="restore" title="刪除這個未追蹤的檔案">刪除檔案…</button>' : '';
    return `<span class="p" title="${esc(e.rel)}">${esc(e.rel)}</span><span class="st g-${esc(e.status)}">${esc(areaName)}・${esc(e.label)}</span>`
      + `${p.statsHtml()}<span class="sp"></span>${p.navHtml()}${restore}`
      + `${e.status !== 'D' ? '<button class="secondary sm" data-act="open">開啟檔案</button>' : ''}`
      + `${e.area !== 'untracked' ? '<button class="ib sm" data-act="history" title="檔案歷史">🕘</button>' : ''}<button class="ib sm" data-act="reload" title="重新整理">⟳</button>`;
  }

  action(act) {
    const e = this.tab.entry;
    if (act === 'open') return openFile(e.file);
    if (act === 'reload') return this.load();
    if (act === 'restore') return restoreEntries([e]);
    if (act === 'history') return openHistory(e.file);
    return null;
  }

  onFileChanged() { return this.load(); }
  saveViewState() { return null; }
  destroy() { this.el.remove(); }
}

/** 開啟差異分頁（預覽方式：取代目前的預覽分頁） */
async function openDiff(entry, { preview = true } = {}) {
  const key = `${entry.area}:${entry.path}`;
  let t = st.tabs.find((x) => x.kind === 'diff' && `${x.entry.area}:${x.entry.path}` === key);
  if (t) {
    t.entry = entry;
    if (!preview && t.preview) pinTab(t);
    activate(t.id);
    t.view.load();
    return t;
  }
  t = { kind: 'diff', entry, file: null, name: `${basename(entry.rel)}（${entry.area === 'staged' ? '已暫存' : '差異'}）`, title: `${entry.rel} — ${entry.label}`, preview };
  const old = preview ? st.tabs.find((x) => x.preview && !isDirty(x)) : null;
  addTab(t);
  t.view = new DiffView(t);
  t.view.el.hidden = true;
  if (old) closeTab(old.id, true);
  activate(t.id);
  await t.view.load();
  renderGit();
  return t;
}

/* ───────────── 尋找與取代 ───────────── */

function findRegex() {
  const q = $('#findInput').value;
  if (!q) return null;
  try {
    const src = st.find.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(src, st.find.caseSens ? 'gm' : 'gim');
    $('#findInput').classList.remove('bad');
    return re;
  } catch {
    $('#findInput').classList.add('bad');
    return null;
  }
}

function allMatches(text, re, limit = 20000) {
  const out = [];
  if (!re) return out;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) && out.length < limit) {
    if (m[0] === '') { re.lastIndex++; continue; }
    out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

function codeTab() { const t = activeTab(); return t && t.kind === 'file' && !t.unavailable ? t : null; }

function openFind(replace) {
  const t = codeTab();
  if (!t) { const a = activeTab(); if (a && a.kind === 'pdf' && !replace) a.view.focusFind(); return; }
  if (mdMode(t) === 'preview') { notice('預覽模式不能尋找，請切換到「編輯」或「分割」'); return; }
  st.find.open = true;
  $('#findBar').hidden = false;
  const sel = t.view.ta.value.slice(t.view.ta.selectionStart, t.view.ta.selectionEnd);
  if (sel && !sel.includes('\n')) $('#findInput').value = sel;
  const input = replace ? $('#replaceInput') : $('#findInput');
  input.focus();
  input.select();
  refreshFind();
}

function closeFind() {
  st.find.open = false;
  $('#findBar').hidden = true;
  const t = codeTab();
  if (t) { t.view.markHit(-1); t.view.focus(); }
}

let findTimer = null;
function scheduleFindCount() { if (st.find.open) { clearTimeout(findTimer); findTimer = setTimeout(refreshFind, 200); } }

function refreshFind(current) {
  const t = codeTab();
  if (!t) { $('#findCount').textContent = ''; return; }
  const ms = allMatches(t.view.text, findRegex());
  const q = $('#findInput').value;
  if (!q) { $('#findCount').textContent = ''; return; }
  if (!ms.length) { $('#findCount').textContent = '沒有結果'; return; }
  const i = current === undefined ? -1 : current;
  $('#findCount').textContent = i >= 0 ? `${i + 1} / ${ms.length.toLocaleString()}${ms.length >= 20000 ? '+' : ''}` : `${ms.length.toLocaleString()} 筆`;
}

function findStep(dir) {
  const t = codeTab();
  if (!t) return;
  const ta = t.view.ta;
  const ms = allMatches(ta.value, findRegex());
  if (!ms.length) { refreshFind(); return; }
  let i;
  if (dir > 0) { i = ms.findIndex(([s]) => s >= ta.selectionEnd); if (i < 0) i = 0; } else {
    i = -1;
    for (let k = ms.length - 1; k >= 0; k--) if (ms[k][0] < ta.selectionStart) { i = k; break; }
    if (i < 0) i = ms.length - 1;
  }
  ta.setSelectionRange(ms[i][0], ms[i][1]);
  t.view.onCaret();
  t.view.reveal(true);
  t.view.markHit(t.view.caretLine());
  refreshFind(i);
}

function replaceOne() {
  const t = codeTab();
  if (!t || t.view.ta.readOnly) return;
  const ta = t.view.ta;
  const re = findRegex();
  if (!re) return;
  const ms = allMatches(ta.value, re);
  const hit = ms.find(([s, e]) => s === ta.selectionStart && e === ta.selectionEnd);
  if (hit) {
    const sel = ta.value.slice(hit[0], hit[1]);
    const rep = st.find.regex ? sel.replace(new RegExp(re.source, re.flags.replace('g', '')), $('#replaceInput').value) : $('#replaceInput').value;
    applyEdit(t.view, { from: hit[0], to: hit[1], insert: rep, selStart: hit[0] + rep.length, selEnd: hit[0] + rep.length });
  }
  findStep(1);
}

function replaceAll() {
  const t = codeTab();
  if (!t || t.view.ta.readOnly) return;
  const re = findRegex();
  if (!re) return;
  const text = t.view.text;
  const n = allMatches(text, re, Infinity).length;
  if (!n) { notice('沒有符合的內容'); return; }
  const rep = $('#replaceInput').value;
  const out = st.find.regex ? text.replace(re, rep) : text.replace(re, () => rep);
  applyEdit(t.view, { from: 0, to: text.length, insert: out, selStart: 0, selEnd: 0 });
  notice(`已取代 ${n.toLocaleString()} 處`);
  refreshFind();
}

/* ───────────── 改寫硬碟檔案之後：重新載入與復原 ───────────── */

/** 尚未儲存的分頁不能被取代或還原蓋掉 */
function guardDirty(files) {
  const t = st.tabs.find((x) => x.kind === 'file' && files.includes(x.file) && isDirty(x));
  if (!t) return true;
  activate(t.id);
  notice(`「${t.name}」有尚未儲存的變更，請先儲存或放棄修改再操作`, 'err');
  return false;
}

/** 擴充改寫了硬碟上的檔案：重新載入沒有修改過的分頁、關閉被刪除檔案的分頁，重新整理比對、檔案樹與 Git */
async function afterDiskChange(changed) {
  const set = new Set(changed);
  if (!set.size) return;
  for (const t of [...st.tabs]) {
    if (t.kind !== 'file' || !t.file || !set.has(t.file)) continue;
    const s = await td.invoke('stat', t.file).catch(() => null);
    if (!s) { if (!isDirty(t)) await closeTab(t.id, true); continue; }
    if (isDirty(t)) { checkExternal(t); continue; }
    const vs = t.view.saveViewState && t.view.saveViewState();
    try {
      fillDoc(t, await readDoc(t.file));
      if (vs) t.view.restoreViewState(vs);
    } catch { /* 檔案讀不到時留給下次檢查 */ }
  }
  for (const t of st.tabs) if ((t.kind === 'diff' || t.kind === 'history') && set.has(t.entry.file)) t.view.onFileChanged();
  for (const t of st.tabs) if ((t.kind === 'image' || t.kind === 'pdf') && set.has(t.file)) t.view.load();
  st.fileList = null;
  await loadTree();
  renderTabs();
  updateStatusBar();
  await refreshGit();
}

/** 操作結果的提示列；undoId 有值時附上「復原」 */
function resultBanner(msg, undoId, failures = []) {
  const why = failures.length
    ? `　${failures.length} 個沒有完成：${failures.slice(0, 2).map((f) => `${basename(f.path || f.file)}（${f.reason}）`).join('、')}${failures.length > 2 ? '…' : ''}`
    : '';
  const acts = [];
  if (undoId) acts.push(['↶ 復原', () => undoOp(undoId).catch(fail), 'primary']);
  acts.push(['關閉', () => {}]);
  banner(msg + why, acts);
}

async function undoOp(id) {
  const r = await td.invoke('undo', id);
  if (srch.undo && srch.undo.id === id) srch.undo = null;
  await afterDiskChange(r.restored);
  if (r.skipped.length) resultBanner(`已復原 ${r.restored.length} 個檔案。`, null, r.skipped);
  else { banner(''); notice(`已復原「${r.label}」（${r.restored.length} 個檔案）`); }
  if (srch.query) await runSearch();
  else renderSearchBar();
  return r;
}

/* ───────────── 跨檔案搜尋與取代 ───────────── */

const srch = {
  caseSens: false,
  word: false,
  regex: false,
  showRep: false,
  more: false,
  maxDepth: 0,
  depthCustom: false,
  useIgnore: true, // 套用搜尋排除設定與 .gitignore
  query: null, // 目前結果使用的搜尋條件
  result: null, // { files: [{ rel, file, readOnly, matches: [{ ..., off }], collapsed }], total, truncated, tooMany, error }
  running: false,
  replacing: false, // 取代進行中（避免重複按下）
  seq: 0,
  stream: null, // 進行中搜尋的 { id, o, re, open }：後端以 searchProgress 事件逐步送來結果
  undo: null, // { id, label }
  sel: -1, // 鍵盤選取的列
};
const collator = new Intl.Collator('zh-Hant', { numeric: true, sensitivity: 'base' });
const SEARCH_PREFS = ['caseSens', 'word', 'regex', 'showRep', 'more', 'useIgnore'];

function loadSearchPrefs() {
  const p = store.get('search', {});
  for (const k of SEARCH_PREFS) if (typeof p[k] === 'boolean') srch[k] = p[k];
  $('#sInclude').value = p.include || '';
  $('#sExclude').value = p.exclude || '';
  syncSearchForm();
}

function saveSearchPrefs() {
  const p = { include: $('#sInclude').value, exclude: $('#sExclude').value };
  for (const k of SEARCH_PREFS) p[k] = srch[k];
  store.set('search', p);
}

const depthLabel = (d) => (!d ? '' : d === 1 ? '僅單層' : `最多 ${d} 層`);

function syncSearchForm() {
  $('#sCase').classList.toggle('on', srch.caseSens);
  $('#sWord').classList.toggle('on', srch.word);
  $('#sRegex').classList.toggle('on', srch.regex);
  $('#sRepRow').hidden = !srch.showRep;
  $('#sRepToggle').textContent = srch.showRep ? '▾' : '▸';
  $('#sMore').hidden = !srch.more;
  $('#sUseIgnore').checked = srch.useIgnore;
  const dirVal = $('#sDir').value.trim();
  $('#sDirClear').hidden = !dirVal;
  const d = C.normalizeSearchDepth(srch.maxDepth);
  srch.maxDepth = d;
  if (srch.depthCustom || d > 5) {
    $('#sDepth').value = 'custom';
    $('#sDepthNum').hidden = false;
    $('#sDepthNum').value = String(d || 1);
  } else {
    $('#sDepth').value = String(d);
    $('#sDepthNum').hidden = true;
  }
  const hasScope = !!dirVal || d > 0;
  $('#sScopeBar').hidden = srch.more || !hasScope;
  if (!srch.more && hasScope) {
    const label = `📁 ${dirVal || '整個專案'}${d ? ` · ${depthLabel(d)}` : ''}`;
    $('#sScopeTxt').textContent = label;
    $('#sScopeTxt').title = label;
  }
  const custom = hasScope || $('#sInclude').value || $('#sExclude').value || !srch.useIgnore;
  $('#sMoreBtn').textContent = `${srch.more ? '▾' : '▸'} 搜尋範圍與篩選${!srch.more && custom ? '（使用中）' : ''}`;
}

const searchOpts = () => ({
  query: $('#sQuery').value,
  regex: srch.regex,
  caseSens: srch.caseSens,
  word: srch.word,
  dir: $('#sDir').value.trim(),
  maxDepth: srch.maxDepth,
  include: $('#sInclude').value,
  exclude: $('#sExclude').value,
  useIgnore: srch.useIgnore,
});

/** 專案內已開啟的檔案分頁（以編輯器中的內容搜尋與取代） */
function openFileTabs() {
  const m = new Map();
  for (const t of st.tabs) {
    if (t.kind !== 'file' || !t.file || t.unavailable || t.decompiled) continue;
    const rel = relOf(t.file);
    if (rel !== null) m.set(rel, t);
  }
  return m;
}

function searchBuffer(t, rel, re, regex, limit = 5000) {
  const r = C.findInText(t.view.text, re, { limit, groups: regex });
  return { rel, file: t.file, readOnly: t.readOnly ? t.encoding : '', matches: r.matches };
}

let searchTimer = null;
function runSearchSoon(ms = 350) { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch().catch(fail), ms); }

async function runSearch() {
  clearTimeout(searchTimer);
  const o = searchOpts();
  const seq = ++srch.seq;
  srch.sel = -1;
  srch.stream = null; // 之後才到的舊搜尋事件一律不理
  if (!o.query || !st.pid) {
    srch.query = null;
    srch.result = null;
    srch.running = false;
    $('#sQuery').classList.remove('bad');
    td.invoke('cancelSearch').catch(() => {});
    renderSearch();
    return;
  }
  let re;
  try {
    re = C.searchRegex(o);
    $('#sQuery').classList.remove('bad');
  } catch (err) {
    $('#sQuery').classList.add('bad');
    srch.result = { error: `規則運算式有誤：${err.message}` };
    srch.running = false;
    renderSearch();
    return;
  }
  srch.running = true;
  renderSearchBar();
  const open = openFileTabs();
  const stream = `${Date.now().toString(36)}-${seq}`;
  srch.stream = { id: stream, o, re, open };
  try {
    const r = await td.invoke('search', { id: st.pid, ...o, skip: [...open.keys()], stream });
    if (seq !== srch.seq || r.canceled) return;
    const res = streamResult(r.hidden);
    const picked = selectedSearchItem();
    mergeFound(res, r.files);
    res.files.sort((a, b) => collator.compare(a.rel, b.rel));
    if (picked) srch.sel = searchRowOf(picked);
    const { files: _f, total: _t, streamed: _s, hidden: _h, ...rest } = r;
    Object.assign(res, rest, { done: true });
  } catch (err) {
    if (seq === srch.seq) { srch.result = { error: err.message }; srch.stream = null; }
  } finally {
    if (seq === srch.seq) {
      srch.running = false;
      renderSearch();
    }
  }
}

/**
 * 這次搜尋累加中的結果；第一次呼叫時建立，並先放入已開啟分頁（以編輯器內容搜尋）的結果。
 * hidden：後端回報落在排除範圍內的已開啟分頁，不搜尋。
 */
function streamResult(hidden) {
  const s = srch.stream;
  if (srch.result && srch.result.stream === s.id) return srch.result;
  const keep = C.pathFilter(s.o.include, s.o.exclude);
  const inScope = C.dirDepthFilter(s.o.dir, s.o.maxDepth);
  const hid = new Set(hidden || []);
  const res = { stream: s.id, files: [], total: 0, seen: new Set() };
  srch.query = s.o;
  srch.result = res;
  const local = [];
  for (const [rel, t] of s.open) {
    if (!inScope(rel) || !keep(rel) || hid.has(rel)) continue;
    const f = searchBuffer(t, rel, s.re, s.o.regex);
    if (f.matches.length) local.push(f);
  }
  mergeFound(res, local);
  return res;
}

/**
 * 加入新找到的檔案（同一個檔案只加一次，所以事件與最後回傳的先後不影響結果）。
 * 搜尋中只接在後面，畫面和鍵盤選取才不會跳動；搜尋完成時再依路徑排序。
 */
function mergeFound(res, list) {
  for (const f of list || []) {
    if (res.seen.has(f.rel)) continue;
    res.seen.add(f.rel);
    res.files.push(f);
    res.total += f.matches.length;
  }
}

/** 鍵盤選取的列對應的 { f, m }（m 為 null 表示檔案列）；沒有選取回傳 null */
function selectedSearchItem() {
  const r = srch.result;
  const row = srch.sel >= 0 ? $$('#sResults .row')[srch.sel] : null;
  const f = row && r && r.files ? r.files[Number(row.dataset.f)] : null;
  if (!f) return null;
  return { f, m: row.dataset.m !== undefined ? f.matches[Number(row.dataset.m)] || null : null };
}

/** { f, m } 在目前清單中的列索引（與 renderSearchResults 的列順序相同）；找不到回傳 -1 */
function searchRowOf({ f: want, m: wantM }) {
  let row = 0;
  for (const f of srch.result.files) {
    if (f === want && !wantM) return row;
    row++;
    if (f.collapsed) continue;
    for (const m of f.matches) {
      if (f === want && m === wantM) return row;
      row++;
    }
  }
  return -1;
}

let progressFrame = 0;
/** 後端逐步送來的搜尋結果 */
function onSearchProgress(p) {
  if (!p || !srch.stream || p.stream !== srch.stream.id) return;
  const res = streamResult(p.hidden);
  mergeFound(res, p.files);
  if (!progressFrame) {
    progressFrame = requestAnimationFrame(() => {
      progressFrame = 0;
      if (srch.result === res) renderSearch();
    });
  }
}

/** 重新搜尋單一檔案（取代之後更新清單） */
async function searchOneFile(f) {
  const q = srch.query;
  const t = st.tabs.find((x) => x.kind === 'file' && x.file === f.file && !x.unavailable);
  if (t) return searchBuffer(t, f.rel, C.searchRegex(q), q.regex).matches;
  const r = await td.invoke('search', { id: st.pid, ...q, only: [f.rel] });
  return r.files && r.files[0] ? r.files[0].matches : [];
}

const countAll = () => (srch.result && srch.result.files ? srch.result.files.reduce((n, f) => n + f.matches.length, 0) : 0);
const countSelected = () => (srch.result && srch.result.files ? srch.result.files.reduce((n, f) => n + (f.readOnly ? 0 : f.matches.filter((m) => !m.off).length), 0) : 0);

function renderSearch() {
  renderSearchBar();
  renderSearchResults();
}

function renderSearchBar() {
  const bar = $('#sBar');
  const r = srch.result;
  if (!st.pid) { bar.innerHTML = ''; return; }
  let msg = '';
  const partial = srch.running && r && srch.stream && r.stream === srch.stream.id;
  if (partial) msg = `搜尋中…已在 ${r.files.length.toLocaleString()} 個檔案中找到 ${countAll().toLocaleString()} 筆`;
  else if (srch.running) msg = '搜尋中…';
  else if (r && r.error) msg = `<span class="err">${esc(r.error)}</span>`;
  else if (r) {
    const n = countAll();
    msg = n ? `${r.files.length.toLocaleString()} 個檔案中有 ${n.toLocaleString()} 筆結果` : '沒有結果';
    if (r.missingDir) msg = `<span class="warn">找不到資料夾：${esc(r.missingDir)}</span>`;
    else if (!n && r.ignored) msg += `<br><span class="faint">有 ${r.ignored.toLocaleString()} 個檔案或資料夾依搜尋排除設定與 .gitignore 略過，可在「搜尋範圍與篩選」取消套用</span>`;
    if (r.truncated) msg += `<br><span class="warn">結果太多，只列出前 ${r.total.toLocaleString()} 筆，請縮小搜尋範圍</span>`;
    if (r.tooMany) msg += '<br><span class="warn">專案檔案太多，只搜尋了一部分</span>';
    const sk = r.skipped || {};
    if (sk.large) msg += `<br><span class="faint">略過 ${sk.large} 個超過 10 MB 的檔案</span>`;
  }
  const acts = r && r.files && r.files.length
    ? '<button class="ib sm" data-sact="collapseAll" title="全部收合／展開">⊟</button><button class="ib sm" data-sact="clear" title="清除結果">✕</button>' : '';
  const sel = countSelected();
  let html = msg || acts ? `<div class="sline"><span class="smsg">${msg}</span>${acts}</div>` : '';
  if (srch.showRep && r && r.files && r.files.length) {
    html += `<div class="sline"><button class="sm" data-sact="replaceSel" ${sel && !srch.replacing && !srch.running ? '' : 'disabled'}>${srch.replacing ? '取代中…' : `取代所選（${sel.toLocaleString()}）`}</button>`
      + '<button class="ib sm" data-sact="checkAll" title="全選">☑</button><button class="ib sm" data-sact="checkNone" title="全不選">☐</button></div>';
  }
  if (srch.undo) html += `<div class="sline"><button class="secondary sm" data-sact="undo" title="${esc(srch.undo.label)}">↶ 復原上次取代</button><span class="smsg faint">${esc(srch.undo.label)}</span></div>`;
  bar.innerHTML = html;
}

const oneLine = (s) => String(s).replace(/\n/g, '↵');

function matchPreview(m, rep) {
  const before = m.cut ? `…${m.before}` : m.before.replace(/^\s+/, '');
  const shown = m.multi ? `${m.text.split('\n')[0]}↵…` : m.text;
  const hit = rep === null
    ? `<mark>${esc(shown)}</mark>`
    : `<del>${esc(shown)}</del><ins>${esc(oneLine(C.expandReplacement(rep, m, srch.query.regex)))}</ins>`;
  return `${esc(before)}${hit}${esc(m.after)}`;
}

function renderSearchResults() {
  const box = $('#sResults');
  const r = srch.result;
  if (!st.pid) { box.innerHTML = '<div class="empty-msg">建立專案後，可以在整個專案中搜尋與取代。</div>'; return; }
  if (!r || r.error || !r.files) {
    box.innerHTML = r ? '' : '<div class="empty-msg">輸入要搜尋的文字。<br>展開左邊的 ▸ 可以取代：結果會先列出來，確認後再逐一或勾選取代。</div>';
    return;
  }
  const rep = srch.showRep ? $('#sReplace').value : null;
  const dirty = new Set(st.tabs.filter(isDirty).map((t) => t.file));
  const rows = [];
  let row = 0;
  r.files.forEach((f, fi) => {
    const on = f.matches.filter((m) => !m.off).length;
    const name = basename(f.rel);
    const canRep = srch.showRep && !f.readOnly;
    rows.push(`<div class="row sfile${row++ === srch.sel ? ' sel' : ''}" data-f="${fi}" title="${esc(f.rel)}">`
      + `<span class="tw">${f.collapsed ? '▸' : '▾'}</span>`
      + (srch.showRep ? `<input type="checkbox" class="sck" ${on ? 'checked' : ''} ${f.readOnly ? 'disabled' : ''} data-part="${on && on < f.matches.length ? 1 : ''}">` : '')
      + `<span class="ic">${iconFor(name)}</span><span class="nm">${esc(name)}</span><span class="dir">${esc(dirname(f.rel))}</span>`
      + (f.readOnly ? `<span class="lock" title="${esc(String(f.readOnly).toUpperCase())} 編碼的檔案為唯讀，不能取代">🔒</span>` : '')
      + (dirty.has(f.file) ? '<span class="dmark" title="已開啟且尚未儲存：取代會改在編輯器中，不會寫入硬碟">●</span>' : '')
      + `<span class="cnt">${f.matches.length}</span>`
      + `<span class="acts">${canRep ? `<button class="ib xs" data-sact="repFile" title="取代這個檔案中勾選的項目"${srch.running ? ' disabled' : ''}>⇄</button>` : ''}<button class="ib xs" data-sact="dismissFile" title="從清單移除">✕</button></span></div>`);
    if (f.collapsed) return;
    f.matches.forEach((m, mi) => {
      rows.push(`<div class="row smatch${m.off ? ' off' : ''}${row++ === srch.sel ? ' sel' : ''}" data-f="${fi}" data-m="${mi}" title="第 ${m.line} 行，第 ${m.col} 欄">`
        + (srch.showRep ? `<input type="checkbox" class="sck" ${m.off ? '' : 'checked'} ${f.readOnly ? 'disabled' : ''}>` : '')
        + `<span class="pv">${matchPreview(m, rep)}</span><span class="ln">${m.line}</span>`
        + `<span class="acts">${canRep ? `<button class="ib xs" data-sact="repOne" title="取代這一處"${srch.running ? ' disabled' : ''}>⇄</button>` : ''}<button class="ib xs" data-sact="dismiss" title="從清單移除">✕</button></span></div>`);
    });
  });
  box.innerHTML = rows.join('');
  for (const c of $$('.sck[data-part="1"]', box)) c.indeterminate = true;
}

/** 在編輯器開啟符合的位置並選取 */
async function openMatch(f, m, preview = true) {
  const t = await openFile(f.file, { preview });
  if (!t || t.unavailable) return;
  const ta = t.view.ta;
  if (ta.value.slice(m.start, m.end) === m.text) {
    t.view.focus();
    ta.setSelectionRange(m.start, m.end);
    t.view.onCaret();
    t.view.reveal(true);
    t.view.markHit(t.view.caretLine());
  } else {
    t.view.gotoLine(m.line, m.col);
  }
}

/** 只改變不同的那一段（一個 ⌘Z 就能復原整次取代） */
function applySpanEdit(view, old, out) {
  const max = Math.min(old.length, out.length);
  let s = 0;
  while (s < max && old[s] === out[s]) s++;
  let e = 0;
  while (e < max - s && old[old.length - 1 - e] === out[out.length - 1 - e]) e++;
  const insert = out.slice(s, out.length - e);
  applyEdit(view, { from: s, to: old.length - e, insert, selStart: s, selEnd: s + insert.length });
}

/**
 * 取代：targets = [{ f, ms }]。
 * 已開啟且尚未儲存的檔案改在編輯器中取代（可用 ⌘Z 復原）；其餘寫入硬碟（可按「復原上次取代」還原）。
 */
async function replaceTargets(targets, opts = {}) {
  if (srch.replacing) { notice('正在取代，請稍候'); return; }
  if (srch.running) { notice('搜尋還在進行，請等搜尋完成再取代'); return; }
  srch.replacing = true;
  renderSearchBar();
  try {
    await doReplace(targets, opts);
  } finally {
    srch.replacing = false;
    renderSearchBar();
  }
}

async function doReplace(targets, { confirm = false } = {}) {
  const q = srch.query;
  if (!q) return;
  const rep = $('#sReplace').value;
  targets = targets.map((x) => ({ f: x.f, ms: x.ms })).filter((x) => x.ms.length && !x.f.readOnly);
  const n = targets.reduce((s, x) => s + x.ms.length, 0);
  if (!n) { notice('沒有勾選要取代的項目'); return; }
  if (confirm && (targets.length > 1 || n > 1)) {
    const r = await td.dialog.message({
      type: 'question',
      message: `要在 ${targets.length.toLocaleString()} 個檔案中取代 ${n.toLocaleString()} 處嗎？`,
      detail: `「${oneLine(q.query)}」→「${oneLine(rep)}」\n\n沒有在編輯器中修改過的檔案會直接寫入硬碟，之後可以按「復原上次取代」還原；已開啟且尚未儲存的檔案會改在編輯器中取代，可以用 ${MOD}Z 復原。`,
      buttons: ['取代', '取消'], defaultId: 0, cancelId: 1,
    });
    if (r.response !== 0) return;
  }
  const jobs = targets.map((x) => {
    const reps = x.ms.map((m) => ({ start: m.start, end: m.end, text: m.text, replacement: C.expandReplacement(rep, m, q.regex) }));
    const t = st.tabs.find((tt) => tt.kind === 'file' && tt.file === x.f.file && !tt.unavailable);
    return { ...x, reps, t, inBuffer: !!t && isDirty(t), done: false, reason: '' };
  });
  // 編輯器中：要切到那個分頁才能用 execCommand（才會進入復原記錄）
  const back = st.active;
  for (const j of jobs.filter((x) => x.inBuffer)) {
    const old = j.t.view.text;
    const out = C.applyReplacements(old, j.reps);
    if (out === null) { j.reason = '內容在搜尋之後被修改過，請重新搜尋'; continue; }
    if (st.active !== j.t.id) activate(j.t.id);
    applySpanEdit(j.t.view, old, out);
    j.done = true;
  }
  if (back && st.active !== back && st.tabs.some((t) => t.id === back)) activate(back);
  const disk = jobs.filter((x) => !x.inBuffer);
  if (disk.length) {
    const label = `「${oneLine(q.query)}」→「${oneLine(rep)}」`;
    const r = await td.invoke('replaceInFiles', { id: st.pid, label, items: disk.map((j) => ({ file: j.f.file, reps: j.reps })) });
    r.results.forEach((res, i) => { if (res.ok) disk[i].done = true; else disk[i].reason = res.reason; });
    if (r.undoId) srch.undo = { id: r.undoId, label: `${label}（${r.results.filter((x) => x.ok).length} 個檔案）` };
    await afterDiskChange(disk.filter((j) => j.done).map((j) => j.f.file));
  }
  for (const j of jobs.filter((x) => x.done)) await refreshSearchFile(j.f, j.reps);
  const done = jobs.filter((x) => x.done);
  const count = done.reduce((s, j) => s + j.reps.length, 0);
  const buf = done.filter((j) => j.inBuffer).length;
  const failed = jobs.filter((x) => !x.done).map((j) => ({ file: j.f.file, reason: j.reason }));
  renderSearch();
  if (failed.length) resultBanner(`已取代 ${count.toLocaleString()} 處。`, null, failed);
  else notice(`已取代 ${count.toLocaleString()} 處（${done.length} 個檔案${buf ? `，其中 ${buf} 個在編輯器中、尚未儲存` : ''}）`);
}

/**
 * 取代之後更新那個檔案的結果：重新搜尋，只保留原本還在清單上、沒有被取代的項目（位置依取代的長度調整），
 * 沒有勾選的維持不勾選。
 */
async function refreshSearchFile(f, reps) {
  const r = srch.result;
  if (!r || !r.files) return;
  const sorted = [...reps].sort((a, b) => a.start - b.start);
  const replaced = new Set(sorted.map((x) => x.start));
  const shift = (pos) => {
    let d = 0;
    for (const x of sorted) if (x.start < pos) d += x.replacement.length - (x.end - x.start);
    return pos + d;
  };
  const on = new Set();
  const off = new Set();
  for (const m of f.matches) if (!replaced.has(m.start)) (m.off ? off : on).add(shift(m.start));
  let fresh = [];
  try { fresh = await searchOneFile(f); } catch { /* 讀不到就清掉 */ }
  f.matches = fresh.filter((m) => on.has(m.start) || off.has(m.start));
  for (const m of f.matches) m.off = off.has(m.start);
  if (!f.matches.length) r.files = r.files.filter((x) => x !== f);
}

function searchRowAt(el) {
  const row = el.closest('.row[data-f]');
  if (!row || !srch.result || !srch.result.files) return null;
  const f = srch.result.files[Number(row.dataset.f)];
  if (!f) return null;
  const m = row.dataset.m !== undefined ? f.matches[Number(row.dataset.m)] : null;
  return { row, f, m };
}

function onSearchClick(e, dbl) {
  const hit = searchRowAt(e.target);
  const act = e.target.closest('[data-sact]');
  if (!hit) return;
  const { f, m } = hit;
  srch.sel = $$('#sResults .row').indexOf(hit.row);
  if (e.target.classList.contains('sck')) {
    const v = e.target.checked;
    if (m) m.off = !v; else for (const x of f.matches) x.off = !v;
    renderSearch();
    return;
  }
  if (act) {
    const a = act.dataset.sact;
    if (a === 'repOne') replaceTargets([{ f, ms: [m] }]).catch(fail);
    else if (a === 'repFile') replaceTargets([{ f, ms: f.matches.filter((x) => !x.off) }]).catch(fail);
    else if (a === 'dismiss') { f.matches = f.matches.filter((x) => x !== m); if (!f.matches.length) srch.result.files = srch.result.files.filter((x) => x !== f); renderSearch(); }
    else if (a === 'dismissFile') { srch.result.files = srch.result.files.filter((x) => x !== f); renderSearch(); }
    return;
  }
  if (!m) { f.collapsed = !f.collapsed; renderSearchResults(); return; }
  markSearchSel();
  openMatch(f, m, !dbl).catch(fail);
}

function onSearchBarClick(e) {
  const b = e.target.closest('[data-sact]');
  if (!b || !srch.result) return;
  const a = b.dataset.sact;
  const files = srch.result.files || [];
  if (a === 'clear') { $('#sQuery').value = ''; runSearch().catch(fail); }
  else if (a === 'collapseAll') { const c = !files.every((f) => f.collapsed); for (const f of files) f.collapsed = c; renderSearchResults(); }
  else if (a === 'checkAll' || a === 'checkNone') { for (const f of files) for (const m of f.matches) m.off = a === 'checkNone'; renderSearch(); }
  else if (a === 'replaceSel') replaceTargets(files.map((f) => ({ f, ms: f.matches.filter((m) => !m.off) })), { confirm: true }).catch(fail);
  else if (a === 'undo' && srch.undo) undoOp(srch.undo.id).catch(fail);
}

function markSearchSel() {
  const rows = $$('#sResults .row');
  rows.forEach((r, i) => r.classList.toggle('sel', i === srch.sel));
  if (rows[srch.sel]) rows[srch.sel].scrollIntoView({ block: 'nearest' });
}

function onSearchKey(e) {
  const rows = $$('#sResults .row');
  if (!rows.length) return;
  const cur = rows[srch.sel];
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    srch.sel = Math.max(0, Math.min(rows.length - 1, srch.sel + (e.key === 'ArrowDown' ? 1 : -1)));
    markSearchSel();
    const hit = searchRowAt(rows[srch.sel]);
    if (hit && hit.m) openMatch(hit.f, hit.m, true).then(() => $('#sResults').focus()).catch(fail);
  } else if (cur && e.key === 'Enter') {
    e.preventDefault();
    const hit = searchRowAt(cur);
    if (!hit) return;
    if (hit.m) openMatch(hit.f, hit.m, false).catch(fail);
    else { hit.f.collapsed = !hit.f.collapsed; renderSearchResults(); }
  } else if (cur && e.key === ' ' && srch.showRep) {
    e.preventDefault();
    const hit = searchRowAt(cur);
    if (!hit || hit.f.readOnly) return;
    if (hit.m) hit.m.off = !hit.m.off;
    else { const v = hit.f.matches.some((m) => m.off); for (const m of hit.f.matches) m.off = !v; }
    renderSearch();
  } else if (cur && (e.key === 'Delete' || e.key === 'Backspace')) {
    e.preventDefault();
    const hit = searchRowAt(cur);
    if (!hit) return;
    if (hit.m) { hit.f.matches = hit.f.matches.filter((x) => x !== hit.m); if (!hit.f.matches.length) srch.result.files = srch.result.files.filter((x) => x !== hit.f); }
    else srch.result.files = srch.result.files.filter((x) => x !== hit.f);
    renderSearch();
    srch.sel = Math.min(srch.sel, $$('#sResults .row').length - 1);
    markSearchSel();
  }
}

/** ⌘⇧F／⌘⇧H：切到搜尋分頁，選取的文字（單行）帶入搜尋框；scope 可為字串（include）或 { dir, maxDepth, include } */
function openSearch(replace, scope) {
  setSide('search');
  if (replace && !srch.showRep) { srch.showRep = true; syncSearchForm(); saveSearchPrefs(); renderSearch(); }
  if (scope !== undefined) {
    if (typeof scope === 'string') {
      $('#sInclude').value = scope;
    } else if (scope && typeof scope === 'object') {
      if ('dir' in scope) $('#sDir').value = scope.dir || '';
      if ('maxDepth' in scope) {
        srch.maxDepth = C.normalizeSearchDepth(scope.maxDepth);
        srch.depthCustom = srch.maxDepth > 5;
      }
      if ('include' in scope) $('#sInclude').value = scope.include || '';
    }
    srch.more = true;
    syncSearchForm();
    saveSearchPrefs();
    saveStateSoon();
  }
  const t = codeTab();
  const q = $('#sQuery');
  if (t) {
    const ta = t.view.ta;
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    if (sel && !sel.includes('\n') && sel.length < 200) q.value = srch.regex ? sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : sel;
  }
  const input = replace && q.value ? $('#sReplace') : q;
  input.focus();
  input.select();
  if (q.value && (scope !== undefined || !srch.query || srch.query.query !== q.value)) runSearch().catch(fail);
}

async function pickSearchDir() {
  const p = project();
  if (!p) { notice('請先建立或選擇專案', 'err'); return; }
  const cur = C.normalizeSearchDir($('#sDir').value.trim());
  const defaultPath = cur ? absOf(cur) : p.root;
  const r = await td.dialog.open({ title: '選擇搜尋資料夾', properties: ['openDirectory'], defaultPath });
  if (r.canceled || !r.filePaths || !r.filePaths.length) return;
  const picked = r.filePaths[0];
  const sep = st.info.sep;
  const rootNoSep = p.root.endsWith(sep) ? p.root.slice(0, -sep.length) : p.root;
  let next = null;
  if (picked === rootNoSep || picked === p.root) next = '';
  else next = relOf(picked);
  if (next === null) { notice('請選擇專案內的資料夾', 'err'); return; }
  $('#sDir').value = next;
  syncSearchForm();
  saveStateSoon();
  runSearch().catch(fail);
}

function bindSearch() {
  const q = $('#sQuery');
  q.addEventListener('input', () => runSearchSoon());
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); runSearch().catch(fail); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); $('#sResults').focus(); srch.sel = Math.max(0, srch.sel); markSearchSel(); }
  });
  let rt = null;
  $('#sReplace').addEventListener('input', () => { clearTimeout(rt); rt = setTimeout(renderSearchResults, 120); });
  $('#sReplace').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const files = srch.result && srch.result.files;
    if (files && files.length) replaceTargets(files.map((f) => ({ f, ms: f.matches.filter((m) => !m.off) })), { confirm: true }).catch(fail);
  });
  for (const [id, key] of [['#sCase', 'caseSens'], ['#sWord', 'word'], ['#sRegex', 'regex']]) {
    $(id).onclick = () => { srch[key] = !srch[key]; syncSearchForm(); saveSearchPrefs(); runSearch().catch(fail); };
  }
  $('#sRepToggle').onclick = () => { srch.showRep = !srch.showRep; syncSearchForm(); saveSearchPrefs(); renderSearch(); if (srch.showRep) $('#sReplace').focus(); };
  $('#sMoreBtn').onclick = () => { srch.more = !srch.more; syncSearchForm(); saveSearchPrefs(); if (srch.more) $('#sDir').focus(); };
  $('#sUseIgnore').onchange = () => { srch.useIgnore = $('#sUseIgnore').checked; syncSearchForm(); saveSearchPrefs(); runSearch().catch(fail); };
  $('#sDir').addEventListener('input', () => { syncSearchForm(); saveStateSoon(); runSearchSoon(450); });
  $('#sDir').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch().catch(fail); } });
  $('#sDirClear').onclick = () => { $('#sDir').value = ''; syncSearchForm(); saveStateSoon(); runSearch().catch(fail); };
  $('#sScopeClear').onclick = () => { $('#sDir').value = ''; srch.maxDepth = 0; srch.depthCustom = false; syncSearchForm(); saveStateSoon(); runSearch().catch(fail); };
  $('#sDepth').onchange = () => {
    const val = $('#sDepth').value;
    if (val === 'custom') {
      srch.depthCustom = true;
      srch.maxDepth = Math.max(1, C.normalizeSearchDepth($('#sDepthNum').value) || 2);
      syncSearchForm();
      $('#sDepthNum').focus();
      $('#sDepthNum').select();
    } else {
      srch.depthCustom = false;
      srch.maxDepth = C.normalizeSearchDepth(val);
      syncSearchForm();
    }
    saveStateSoon();
    runSearch().catch(fail);
  };
  const onDepthNum = () => {
    srch.depthCustom = true;
    srch.maxDepth = Math.max(1, C.normalizeSearchDepth($('#sDepthNum').value) || 1);
    syncSearchForm();
    saveStateSoon();
    runSearchSoon(300);
  };
  $('#sDepthNum').addEventListener('input', onDepthNum);
  $('#sDepthNum').addEventListener('change', onDepthNum);
  $('#sDepthNum').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch().catch(fail); } });
  $('#sDirPick').onclick = (e) => {
    const items = [['瀏覽資料夾…', () => pickSearchDir().catch(fail)]];
    const tab = codeTab();
    const tabRel = tab && tab.file ? relOf(tab.file) : null;
    const tabDir = tabRel ? dirname(tabRel) : '';
    const setDir = (d) => { $('#sDir').value = d; syncSearchForm(); saveStateSoon(); runSearch().catch(fail); };
    if (tabDir) items.push([`目前檔案所在：${tabDir}`, () => setDir(tabDir)]);
    const sel = st.tree.sel;
    if (sel) {
      const selRow = $(`#tree .row[data-rel="${CSS.escape(sel)}"]`);
      const selIsDir = selRow ? !!selRow.dataset.dir : false;
      const selDir = selIsDir ? sel : dirname(sel);
      if (selDir && selDir !== tabDir) items.push([`檔案樹選取：${selDir}`, () => setDir(selDir)]);
    }
    if ($('#sDir').value.trim()) items.push('-', ['整個專案（清除資料夾限制）', () => setDir('')]);
    contextMenu(e, items);
  };
  for (const id of ['#sInclude', '#sExclude']) {
    $(id).addEventListener('input', () => { saveSearchPrefs(); runSearchSoon(500); });
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch().catch(fail); } });
  }
  const res = $('#sResults');
  res.addEventListener('click', (e) => onSearchClick(e, false));
  res.addEventListener('dblclick', (e) => { if (!e.target.closest('[data-sact], .sck')) onSearchClick(e, true); });
  res.addEventListener('keydown', onSearchKey);
  res.addEventListener('contextmenu', (e) => {
    const hit = searchRowAt(e.target);
    if (!hit) return;
    const { f, m } = hit;
    const items = [];
    if (m) items.push(['開啟', () => openMatch(f, m, false)]);
    if (srch.showRep && !f.readOnly) {
      if (m) items.push(['取代這一處', () => replaceTargets([{ f, ms: [m] }])]);
      items.push(['取代這個檔案中勾選的項目', () => replaceTargets([{ f, ms: f.matches.filter((x) => !x.off) }])]);
    }
    items.push('-', ['從清單移除', () => {
      if (m) f.matches = f.matches.filter((x) => x !== m);
      if (!m || !f.matches.length) srch.result.files = srch.result.files.filter((x) => x !== f);
      renderSearch();
    }]);
    items.push('-', ['複製路徑', () => copyText(f.file)], ['複製相對路徑', () => copyText(f.rel)]);
    contextMenu(e, items);
  });
  $('#sBar').addEventListener('click', onSearchBarClick);
}

/* ───────────── Git 還原 ───────────── */

/** 檔案在「變更」或「未追蹤」中的項目（可以還原的） */
function restorableEntry(rel) {
  const g = st.git;
  if (!g || !g.repo || rel === null) return null;
  return g.unstaged.find((x) => x.rel === rel) || g.untracked.find((x) => x.rel === rel) || null;
}

const isUntracked = (rel) => !!(st.git && st.git.repo && st.git.untracked.some((x) => x.rel === rel));

/** 捨棄工作目錄的變更（變更 → 暫存區的版本；未追蹤 → 刪除），先確認 */
async function restoreEntries(entries) {
  entries = entries.filter((e) => e && (e.area === 'unstaged' || e.area === 'untracked'));
  if (!entries.length || !st.git || !st.git.repo) return;
  if (!guardDirty(entries.map((e) => e.file))) return;
  const un = entries.filter((e) => e.area === 'untracked').length;
  const tr = entries.length - un;
  const one = entries.length === 1 ? basename(entries[0].rel) : '';
  const onlyDelete = un && !tr;
  const message = one
    ? (un ? `要刪除未追蹤的檔案「${one}」嗎？` : `要捨棄「${one}」的變更嗎？`)
    : onlyDelete ? `要刪除 ${un} 個未追蹤的檔案嗎？` : `要還原 ${entries.length} 個檔案嗎？`;
  const names = entries.length > 1
    ? entries.slice(0, 12).map((e) => `• ${e.rel}${e.area === 'untracked' ? '（未追蹤，刪除）' : ''}`).join('\n') + (entries.length > 12 ? `\n…等 ${entries.length} 個檔案` : '')
    : '';
  const detail = [
    names,
    tr ? '工作目錄的修改會被捨棄，改回暫存區的版本（沒有 git add 過時，就是最近一次提交的版本）。已暫存的變更不受影響。' : '',
    un ? '未追蹤的檔案會被刪除（不會移到垃圾桶）。' : '',
    '還原後可以按「復原」改回來（只在這次開啟 ToolDock 期間有效）。',
  ].filter(Boolean).join('\n\n');
  const ans = await td.dialog.message({ type: 'warning', message, detail, buttons: [onlyDelete ? '刪除' : '還原', '取消'], defaultId: 1, cancelId: 1 });
  if (ans.response !== 0) return;
  const r = await td.invoke('gitRestore', { id: st.pid, top: st.git.top, items: entries.map((e) => ({ area: e.area, path: e.path })) });
  const ok = entries.filter((_, i) => r.results[i] && r.results[i].ok);
  for (const e of ok) {
    const d = st.tabs.find((t) => t.kind === 'diff' && t.entry.area === e.area && t.entry.path === e.path);
    if (d) await closeTab(d.id, true);
  }
  await afterDiskChange(ok.map((e) => e.file));
  const what = ok.length === 1 ? basename(ok[0].rel) : `${ok.length} 個檔案`;
  resultBanner(ok.length ? `已${onlyDelete ? '刪除' : '還原'} ${what}。` : '沒有還原任何檔案。', r.undoId, r.results.filter((x) => !x.ok));
}

/** 比對中的「還原此段」 */
async function revertHunk(tab, h) {
  const e = tab.entry;
  if (!h || !guardDirty([e.file])) return;
  const r = await td.invoke('gitRevertHunk', { id: st.pid, top: st.git.top, path: e.path, hunk: h });
  await afterDiskChange([e.file]);
  resultBanner(`已還原 ${basename(e.rel)} 的一段變更。`, r.undoId);
}

/* ───────────── 檔案歷史 ───────────── */

const fmtTime = (ms) => new Date(ms).toLocaleString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

/** 儲存庫相對路徑（不在儲存庫內時回傳 null） */
function repoRel(file) {
  const top = st.git && st.git.repo ? st.git.top : null;
  if (!top || !file) return null;
  const sep = st.info.sep;
  const root = top.endsWith(sep) ? top : top + sep;
  if (!file.startsWith(root)) return null;
  return file.slice(root.length).split(sep).join('/');
}

async function openHistory(file) {
  if (!st.git) await refreshGit();
  if (!st.git || !st.git.repo) { notice('這個專案不是 Git 儲存庫'); return null; }
  const path = repoRel(file);
  if (path === null) { notice('檔案不在儲存庫內'); return null; }
  let t = st.tabs.find((x) => x.kind === 'history' && x.entry.file === file);
  if (t) { activate(t.id); return t; }
  const rel = relOf(file) ?? path;
  t = addTab({ kind: 'history', file: null, entry: { file, path, rel }, name: `${basename(file)}（歷史）`, title: `${rel} — 檔案歷史`, preview: false });
  t.view = new HistoryView(t);
  t.view.el.hidden = true;
  activate(t.id);
  await t.view.load();
  return t;
}

class HistoryView {
  constructor(tab) {
    this.tab = tab;
    this.commits = [];
    this.idx = 0;
    this.seq = 0;
    this.mode = store.get('histMode', 'commit');
    this.el = document.createElement('div');
    this.el.className = 'view hist';
    this.el.innerHTML = '<div class="hside"><div class="hinfo"></div><div class="hlist list" tabindex="0"></div></div><div class="hmain"></div>';
    $('#stage').append(this.el);
    this.list = $('.hlist', this.el);
    this.pane = new DiffPane($('.hmain', this.el), {
      head: (p) => this.headHtml(p),
      onAction: (act) => this.action(act),
      onOpenLine: (line) => { if (this.mode === 'working') openFile(this.tab.entry.file, { line }).catch(fail); },
      sameText: () => (this.mode === 'working' ? '和目前的檔案內容相同。' : '這次提交沒有改變內容（可能只有重新命名或權限變更）。'),
    });
    this.list.addEventListener('click', (e) => { const r = e.target.closest('.hrow'); if (r) this.select(Number(r.dataset.i)).catch(fail); });
    this.list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      this.select(Math.max(0, Math.min(this.commits.length - 1, this.idx + (e.key === 'ArrowDown' ? 1 : -1)))).catch(fail);
    });
  }

  async load() {
    const e = this.tab.entry;
    const info = $('.hinfo', this.el);
    info.textContent = '讀取提交紀錄…';
    try {
      const r = await td.invoke('gitLog', { id: st.pid, top: st.git.top, path: e.path });
      this.commits = r.commits;
      info.innerHTML = `<b title="${esc(e.rel)}">${esc(basename(e.path))}</b><span>${r.commits.length ? `${r.commits.length}${r.limited ? '+' : ''} 個提交` : ''}</span>`;
      this.renderList();
      if (!this.commits.length) { this.pane.error('這個檔案還沒有提交紀錄。'); return; }
      await this.select(Math.min(this.idx, this.commits.length - 1));
    } catch (err) {
      info.textContent = '';
      this.list.innerHTML = '';
      this.pane.error(`無法讀取檔案歷史：${err.message}`);
    }
  }

  renderList() {
    this.list.innerHTML = this.commits.map((c, i) => {
      const tip = `${c.short} ${c.subject}\n${c.author}　${fmtTime(c.at)}${c.orig ? `\n由 ${c.orig} 重新命名` : ''}`;
      const badge = c.status && c.status !== 'M' ? `<span class="gs g-${esc(c.status)}">${esc(c.status)}</span>` : '';
      return `<div class="hrow${i === this.idx ? ' sel' : ''}" data-i="${i}" title="${esc(tip)}">`
        + `<div class="s1">${esc(c.subject || '（沒有說明）')}</div>`
        + `<div class="s2"><span class="h">${esc(c.short)}</span><span class="a">${esc(c.author)}</span><span>${esc(fmtTime(c.at))}</span>${badge}</div></div>`;
    }).join('');
  }

  async select(i) {
    if (!this.commits[i]) return;
    this.idx = i;
    for (const r of $$('.hrow', this.list)) r.classList.toggle('sel', Number(r.dataset.i) === i);
    const row = $(`.hrow[data-i="${i}"]`, this.list);
    if (row) row.scrollIntoView({ block: 'nearest' });
    await this.loadDiff();
  }

  async loadDiff() {
    const c = this.commits[this.idx];
    if (!c) return;
    const seq = ++this.seq;
    this.pane.loading();
    try {
      const d = await td.invoke('gitVersion', {
        id: st.pid, top: st.git.top, rev: c.hash, path: c.path, orig: c.orig, status: c.status, mode: this.mode, target: this.tab.entry.path,
      });
      if (seq === this.seq) await this.pane.setData(d, c.path);
    } catch (err) {
      if (seq === this.seq) this.pane.error(`無法比對：${err.message}`);
    }
  }

  headHtml(p) {
    const c = this.commits[this.idx];
    return `<span class="p" title="${esc(`${c.hash}\n${c.subject}`)}">${esc(c.short)}　${esc(c.subject)}</span>`
      + `<div class="seg"><button data-act="mode-commit" class="${this.mode === 'commit' ? 'on' : ''}" title="上一版 ↔ 這個提交">這次提交的變更</button>`
      + `<button data-act="mode-working" class="${this.mode === 'working' ? 'on' : ''}" title="這個提交 ↔ 目前的檔案">與目前檔案比較</button></div>`
      + `${p.statsHtml()}<span class="sp"></span>${p.navHtml()}`
      + `${c.status !== 'D' ? '<button class="secondary sm" data-act="restore" title="把目前的檔案改成這個提交的版本">↶ 還原成這個版本…</button>' : ''}`
      + '<button class="ib sm" data-act="copy" title="複製提交編號">⧉</button><button class="ib sm" data-act="reload" title="重新整理">⟳</button>';
  }

  action(act) {
    if (act === 'mode-commit' || act === 'mode-working') {
      this.mode = act.slice(5);
      store.set('histMode', this.mode);
      return this.loadDiff();
    }
    if (act === 'restore') return restoreVersion(this);
    if (act === 'copy') return copyText(this.commits[this.idx].hash);
    if (act === 'reload') return this.load();
    return null;
  }

  onFileChanged() { return this.mode === 'working' ? this.loadDiff() : null; }
  saveViewState() { return null; }
  destroy() { this.el.remove(); }
}

/** 把目前的檔案改成某個提交的版本 */
async function restoreVersion(view) {
  const c = view.commits[view.idx];
  const e = view.tab.entry;
  if (!c || !guardDirty([e.file])) return;
  const ans = await td.dialog.message({
    type: 'warning',
    message: `要把「${basename(e.path)}」改成 ${c.short} 的版本嗎？`,
    detail: `${c.subject}\n${c.author}　${fmtTime(c.at)}${c.path !== e.path ? `\n（當時的路徑：${c.path}）` : ''}\n\n目前檔案的內容會被取代。只會改寫工作目錄中的這個檔案，不會修改暫存區或提交；之後可以按「復原」改回來。`,
    buttons: ['還原', '取消'], defaultId: 1, cancelId: 1,
  });
  if (ans.response !== 0) return;
  const r = await td.invoke('gitRestoreVersion', { id: st.pid, top: st.git.top, rev: c.hash, path: c.path, target: e.path });
  await afterDiskChange([e.file]);
  resultBanner(`已把 ${basename(e.path)} 還原成 ${c.short} 的版本。`, r.undoId);
}

/* ───────────── 跳到定義 ───────────── */

/** 跳轉紀錄：⌃-（Windows 為 Alt+←）回到上一個位置 */
const navHist = { back: [], fwd: [] };

function here() {
  const t = codeTab();
  if (!t || !t.file) return null;
  return { file: t.file, s: t.view.ta.selectionStart, e: t.view.ta.selectionEnd, top: t.view.el.scrollTop };
}

function pushNav() {
  const l = here();
  if (!l) return;
  const last = navHist.back[navHist.back.length - 1];
  if (last && last.file === l.file && last.s === l.s) return;
  navHist.back.push(l);
  if (navHist.back.length > 50) navHist.back.shift();
  navHist.fwd = [];
}

async function goLocation(l) {
  const t = await openFile(l.file);
  if (!t || t.unavailable) return;
  const len = t.view.ta.value.length;
  t.view.focus();
  t.view.ta.setSelectionRange(Math.min(l.s, len), Math.min(l.e, len));
  t.view.onCaret();
  t.view.el.scrollTop = l.top;
}

async function navGo(dir) {
  const from = dir < 0 ? navHist.back : navHist.fwd;
  const to = dir < 0 ? navHist.fwd : navHist.back;
  const l = from.pop();
  if (!l) { notice(dir < 0 ? '沒有上一個位置' : '沒有下一個位置'); return; }
  const cur = here();
  if (cur) to.push(cur);
  await goLocation(l).catch(fail);
}

/** 打開定義所在的檔案並選取名稱 */
async function openDefinition(d) {
  pushNav();
  const t = await openFile(d.file);
  if (!t || t.unavailable) return;
  const text = t.view.ta.value;
  const ls = C.lineStart(text, d.line);
  let s = ls + d.col - 1;
  if (text.slice(s, s + d.name.length) !== d.name) {
    // 檔案在建立索引後改過：在那一行附近找名稱
    const i = text.indexOf(d.name, ls);
    s = i >= 0 && i - ls < 400 ? i : ls;
  }
  t.view.focus();
  t.view.ta.setSelectionRange(s, s + (text.slice(s, s + d.name.length) === d.name ? d.name.length : 0));
  t.view.onCaret();
  t.view.reveal(true);
  t.view.markHit(t.view.caretLine());
}

/** 找名稱的定義：專案索引＋尚未儲存的分頁（以編輯器內容解析） */
async function findDefinitions(name, t) {
  const ci = C.symbolCaseInsensitive(t.lang);
  const same = (n) => (ci ? n.toLowerCase() === name.toLowerCase() : n === name);
  const local = [];
  const skip = [];
  const addLocal = (tab, rel) => {
    for (const s of C.symbolsIn(tab.view.text, tab.lang)) {
      if (same(s.name)) local.push({ ...s, rel, file: tab.file, family: C.symbolFamily(tab.lang) });
    }
  };
  for (const x of st.tabs) {
    if (x.kind !== 'file' || !x.file || x.unavailable || x.decompiled) continue;
    const rel = relOf(x.file);
    if (rel !== null && isDirty(x)) { skip.push(rel); addLocal(x, rel); }
  }
  // 專案外的檔案（用「開啟檔案」開的）：只找它自己
  if (t.file && relOf(t.file) === null && !t.decompiled) addLocal(t, t.file);
  let remote = { items: [] };
  if (st.pid) remote = await td.invoke('definitions', { id: st.pid, name, ci, skip });
  return [...local, ...remote.items];
}

async function goToDefinition(t = codeTab(), pos, at) {
  if (!t || t.unavailable) return;
  if (t.lang === 'java' && window.JavaLspUI && window.JavaLspUI.isReady()) {
    const handled = await window.JavaLspUI.definition(t, pos, at);
    if (handled) return;
  } else if (t.lang !== 'java' && window.LspUI && window.LspUI.isReady(t)) {
    const handled = await window.LspUI.definition(t, pos, at);
    if (handled) return;
  }
  const ta = t.view.ta;
  const w = C.wordAt(ta.value, pos === undefined ? ta.selectionStart : pos, t.lang);
  if (!w) { notice('游標不在名稱上'); return; }
  if (!C.symbolFamily(t.lang)) notice(`${C.LANG_NAME[t.lang] || t.lang} 沒有定義規則，改用名稱比對所有語言`);
  const rel = t.file ? relOf(t.file) ?? t.file : null;
  const timer = setTimeout(() => notice(`尋找「${w.name}」的定義…（第一次會建立索引）`), 300);
  let items;
  try { items = await findDefinitions(w.name, t); } finally { clearTimeout(timer); }
  const cur = C.cursorInfo(ta.value, w.start);
  const self = rel ? { rel, line: cur.line, col: cur.col } : null;
  const hints = C.importHints(ta.value, w.name, t.lang, rel || '');
  const ranked = C.rankDefinitions(items, { rel, family: C.symbolFamily(t.lang), hints, self });
  if (!ranked.length) {
    const isSelf = items.length > 0;
    notice(isSelf ? `這裡就是「${w.name}」的定義，改為尋找所有參考` : `找不到「${w.name}」的定義，改為尋找所有參考`);
    findReferences(w.name, t);
    return;
  }
  notice('');
  if (ranked.length === 1 || (ranked[0].score === 0 && ranked[1].score > 0)) { await openDefinition(ranked[0]); return; }
  showDefPicker(w.name, ranked, at || caretPoint(t));
}

/** ⇧F12：在專案中搜尋整個字（大小寫相符；SQL 等不分大小寫的語言除外） */
function findReferences(name, t = codeTab()) {
  srch.word = true;
  srch.regex = false;
  srch.caseSens = !(t && C.symbolCaseInsensitive(t.lang));
  syncSearchForm();
  saveSearchPrefs();
  $('#sQuery').value = name;
  setSide('search');
  runSearch().catch(fail);
}

/** 游標那一行的螢幕位置（顯示候選清單用） */
function caretPoint(t) {
  const row = t.view.pre.children[t.view.caretLine()];
  const r = (row || t.view.el).getBoundingClientRect();
  return { x: r.left + 60, y: r.bottom + 2 };
}

const defPick = { list: [], sel: 0 };

function showDefPicker(name, list, at) {
  const box = $('#defPick');
  defPick.list = list.slice(0, 100);
  defPick.sel = 0;
  const head = `<div class="label">「${esc(name)}」有 ${list.length} 個定義${list.length > 100 ? '（只列出前 100 個）' : ''}　↑↓ 選擇・Enter 開啟・Esc 關閉</div>`;
  box.innerHTML = head + defPick.list.map((d, i) => `<button class="item dp${i === 0 ? ' on' : ''}" data-i="${i}" title="${esc(`${d.rel}:${d.line}`)}">`
    + `<span class="row1"><span class="kd">${esc(d.kind)}</span><span class="nm">${esc(d.name)}</span><span class="loc">${esc(basename(d.rel))}:${d.line}</span><span class="dir">${esc(dirname(d.rel))}</span></span>`
    + `<span class="pv">${esc(d.text)}</span></button>`).join('');
  box.hidden = false;
  const r = box.getBoundingClientRect();
  box.style.left = `${Math.max(4, Math.min(at.x, innerWidth - r.width - 8))}px`;
  box.style.top = `${at.y + r.height > innerHeight - 8 ? Math.max(4, at.y - r.height - 24) : at.y}px`;
  box.focus();
}

function closeDefPicker(refocus = true) {
  const box = $('#defPick');
  if (box.hidden) return;
  box.hidden = true;
  const t = codeTab();
  if (refocus && t) t.view.focus();
}

function markDefPick() {
  $$('#defPick .dp').forEach((b, i) => b.classList.toggle('on', i === defPick.sel));
  const on = $('#defPick .dp.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function bindDefinitions() {
  const box = $('#defPick');
  box.addEventListener('click', (e) => {
    const b = e.target.closest('.dp');
    if (!b) return;
    const d = defPick.list[Number(b.dataset.i)];
    closeDefPicker(false);
    (d && d.openFn ? d.openFn() : openDefinition(d)).catch(fail);
  });
  box.addEventListener('mousemove', (e) => {
    const b = e.target.closest('.dp');
    if (b && Number(b.dataset.i) !== defPick.sel) { defPick.sel = Number(b.dataset.i); markDefPick(); }
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      defPick.sel = Math.max(0, Math.min(defPick.list.length - 1, defPick.sel + (e.key === 'ArrowDown' ? 1 : -1)));
      markDefPick();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const d = defPick.list[defPick.sel];
      closeDefPicker(false);
      if (d) (d.openFn ? d.openFn() : openDefinition(d)).catch(fail);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeDefPicker();
    }
  });
  box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget)) setTimeout(() => closeDefPicker(false), 0); });
  // 按住 ⌘（Windows 為 Ctrl）時游標變成手指，點名稱就跳到定義
  const modKey = IS_MAC ? 'Meta' : 'Control';
  addEventListener('keydown', (e) => { if (e.key === modKey) document.body.classList.add('mod-down'); });
  addEventListener('keyup', (e) => { if (e.key === modKey) document.body.classList.remove('mod-down'); });
  addEventListener('blur', () => document.body.classList.remove('mod-down'));
  $('#stage').addEventListener('click', (e) => {
    if (!mod(e) || e.shiftKey || e.altKey || e.target.tagName !== 'TEXTAREA') return;
    const t = codeTab();
    if (!t || e.target !== t.view.ta) return;
    e.preventDefault();
    const pos = t.view.ta.selectionStart;
    t.view.ta.setSelectionRange(pos, pos);
    goToDefinition(t, pos, { x: e.clientX, y: e.clientY + 14 }).catch(fail);
  });
}

/* ───────────── 符號搜尋（整個專案／目前檔案） ───────────── */

/**
 * ⌘T：整個專案的符號（名稱模糊比對；「類別.」列出類別的成員，「類別.方法」只找那個類別的方法）
 * ⇧⌘O：目前檔案的大綱（依所在類別縮排）
 * 專案的符號來自後端索引；尚未儲存的分頁以編輯器內容解析。
 */
const symPick = { mode: 'workspace', list: [], sel: 0, seq: 0, timer: null, tab: null };

function dirtyTabs() {
  const out = [];
  for (const x of st.tabs) {
    if (x.kind !== 'file' || !x.file || x.unavailable || x.decompiled) continue;
    const rel = relOf(x.file);
    if (rel !== null && isDirty(x)) out.push({ tab: x, rel });
  }
  return out;
}

function openSymbolPicker(mode) {
  const t = codeTab();
  if (mode === 'file' && !t) { notice('請先開啟檔案'); return; }
  if (mode === 'workspace' && !st.pid) { notice('請先開啟專案'); return; }
  symPick.mode = mode;
  symPick.tab = t;
  const box = $('#symPick');
  box.hidden = false;
  const input = $('#symQuery');
  input.placeholder = mode === 'file'
    ? `${t ? basename(t.file || t.name || '') : ''} 的符號：輸入名稱篩選`
    : '整個專案的符號：名稱、駝峰字首（gU → getUser）、「類別.」列出成員、「類別.方法」';
  input.value = '';
  symPick.list = [];
  symPick.sel = 0;
  renderSymbols(mode === 'file' ? '' : null);
  input.focus();
}

function closeSymbolPicker(refocus = true) {
  const box = $('#symPick');
  if (box.hidden) return;
  box.hidden = true;
  clearTimeout(symPick.timer);
  symPick.seq++;
  const t = codeTab();
  if (refocus && t) t.view.focus();
}

/** 目前檔案的大綱，依查詢篩選；沒有查詢時依位置排列 */
function fileSymbols(t, q) {
  const items = C.outline(t.view.text, t.lang).map((s) => ({ ...s, file: t.file, rel: t.file ? relOf(t.file) ?? basename(t.file) : t.name }));
  if (!q) return withDepth(items);
  const pq = C.parseSymbolQuery(q);
  return items.map((s) => ({ ...s, score: C.symbolScore(s, pq) })).filter((s) => s.score >= 0).sort((a, b) => b.score - a.score || a.line - b.line);
}

/** 大綱的縮排層數（被幾個類別包住）：依位置排序後用堆疊記住目前在哪些類別裡 */
function withDepth(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const stack = [];
  return sorted.map((s) => {
    while (stack.length && stack[stack.length - 1].end < s.end) stack.pop();
    const depth = Math.min(stack.length, 6);
    if (s.kind === '類別' || s.kind === '型別') stack.push(s);
    return { ...s, depth };
  });
}

async function workspaceSymbols(q) {
  const pq = C.parseSymbolQuery(q);
  const local = [];
  const skip = [];
  for (const { tab, rel } of dirtyTabs()) {
    skip.push(rel);
    for (const s of C.outline(tab.view.text, tab.lang)) {
      const score = C.symbolScore(s, pq);
      if (score >= 0) local.push({ ...s, rel, file: tab.file, score });
    }
  }
  const r = await td.invoke('workspaceSymbols', { id: st.pid, query: q, skip });
  let lspItems = [];
  if (window.JavaLspUI && window.JavaLspUI.isReady()) {
    try { lspItems.push(...(await window.JavaLspUI.workspaceSymbols(q))); } catch { /* 忽略 */ }
  }
  if (window.LspUI && window.LspUI.hasAnyReady()) {
    try { lspItems.push(...(await window.LspUI.workspaceSymbols(q))); } catch { /* 忽略 */ }
  }
  const seen = new Set();
  const merged = [];
  for (const it of [...local, ...r.items]) {
    const key = `${it.file || it.uri || ''}:${it.line}:${it.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(it);
  }
  for (const it of lspItems) {
    const key = `${it.file || it.uri || ''}:${it.line}:${it.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ ...it, score: it.score ?? 500 });
  }
  merged.sort((a, b) => (b.score || 0) - (a.score || 0) || a.name.length - b.name.length || String(a.rel || '').length - String(b.rel || '').length);
  return { items: merged, total: Math.max((r.total || 0) + local.length, merged.length), truncated: r.truncated };
}

async function renderSymbols(qArg) {
  const q = qArg === null ? '' : (qArg ?? $('#symQuery').value.trim());
  const list = $('#symList');
  const seq = ++symPick.seq;
  let items;
  let head;
  if (symPick.mode === 'file') {
    const t = symPick.tab;
    if (!t || t.view === undefined) return;
    if (t.lang === 'java' && window.JavaLspUI && window.JavaLspUI.isReady()) {
      let lspSyms = null;
      try { lspSyms = await window.JavaLspUI.documentSymbols(t, q); } catch { lspSyms = null; }
      if (seq !== symPick.seq) return;
      if (Array.isArray(lspSyms) && lspSyms.length) {
        items = lspSyms;
        head = `${items.length} 個符號（Java LSP）`;
      }
    } else if (t.lang !== 'java' && window.LspUI && window.LspUI.isReady(t)) {
      let lspSyms = null;
      try { lspSyms = await window.LspUI.documentSymbols(t, q); } catch { lspSyms = null; }
      if (seq !== symPick.seq) return;
      if (Array.isArray(lspSyms) && lspSyms.length) {
        items = lspSyms;
        head = `${items.length} 個符號（LSP）`;
      }
    }
    if (!items) {
      if (!C.symbolFamily(t.lang)) { list.innerHTML = `<div class="label">${esc(C.LANG_NAME[t.lang] || t.lang)} 沒有定義規則</div>`; return; }
      items = fileSymbols(t, q);
      head = `${items.length} 個符號`;
    }
  } else {
    if (!q) { list.innerHTML = '<div class="label">輸入名稱開始搜尋。↑↓ 選擇・Enter 開啟・Esc 關閉</div>'; symPick.list = []; return; }
    const timer = setTimeout(() => { if (seq === symPick.seq) list.innerHTML = '<div class="label">搜尋中…（第一次會建立索引）</div>'; }, 250);
    let r;
    try { r = await workspaceSymbols(q); } catch (err) { list.innerHTML = `<div class="label">${esc(err.message)}</div>`; return; } finally { clearTimeout(timer); }
    if (seq !== symPick.seq) return;
    items = r.items;
    head = `${r.total} 個符號${r.truncated ? `（列出前 ${items.length} 個）` : ''}`;
  }
  symPick.list = items.slice(0, 300);
  symPick.sel = 0;
  list.innerHTML = `<div class="label">${esc(head)}　↑↓ 選擇・Enter 開啟・Esc 關閉</div>`
    + symPick.list.map((d, i) => `<button class="item dp${i === 0 ? ' on' : ''}" data-i="${i}" title="${esc(`${d.rel}:${d.line}`)}" style="${d.depth ? `padding-left:${10 + d.depth * 14}px` : ''}">`
      + `<span class="row1"><span class="kd">${esc(d.kind)}</span><span class="nm">${esc(d.name)}</span>`
      + `${d.owner && symPick.mode === 'workspace' ? `<span class="ow">${esc(d.owner)}</span>` : ''}`
      + `<span class="loc">${esc(symPick.mode === 'file' ? `${d.line}` : `${basename(d.rel)}:${d.line}`)}</span>`
      + `${symPick.mode === 'workspace' ? `<span class="dir">${esc(dirname(d.rel))}</span>` : ''}</span>`
      + `<span class="pv">${esc(d.text)}</span></button>`).join('');
}

function markSymPick() {
  $$('#symList .dp').forEach((b, i) => b.classList.toggle('on', i === symPick.sel));
  const on = $('#symList .dp.on');
  if (on) on.scrollIntoView({ block: 'nearest' });
}

function bindSymbolPicker() {
  const input = $('#symQuery');
  input.addEventListener('input', () => {
    clearTimeout(symPick.timer);
    if (symPick.mode === 'file') renderSymbols();
    else symPick.timer = setTimeout(() => renderSymbols().catch(fail), 90);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      symPick.sel = Math.max(0, Math.min(symPick.list.length - 1, symPick.sel + (e.key === 'ArrowDown' ? 1 : -1)));
      markSymPick();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const d = symPick.list[symPick.sel];
      closeSymbolPicker(false);
      if (d) (d.openFn ? d.openFn() : openDefinition(d)).catch(fail);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSymbolPicker();
    }
  });
  const list = $('#symList');
  list.addEventListener('mousedown', (e) => e.preventDefault()); // 保持輸入框的焦點
  list.addEventListener('click', (e) => {
    const b = e.target.closest('.dp');
    if (!b) return;
    const d = symPick.list[Number(b.dataset.i)];
    closeSymbolPicker(false);
    if (d) (d.openFn ? d.openFn() : openDefinition(d)).catch(fail);
  });
  input.addEventListener('blur', () => setTimeout(() => { if (!$('#symPick').contains(document.activeElement)) closeSymbolPicker(false); }, 0));
}

/* ───────────── 呼叫階層（誰呼叫了這個方法） ───────────── */

/**
 * 以文字分析（不分析型別）找出呼叫點：同名但屬於其他類別的方法也會被列出，
 * 所以呼叫端檔案沒有提到定義所在類別的結果歸到「可能是其他同名方法」。
 * 節點：{ name, owner, kind, rel, file, line, col, calls, likely, children, open, loading, recursive, depth }
 */
const callsState = { root: null, seq: 0, nodes: [] };

/** 游標所在的名稱與它所在的類別 */
async function callTarget(t) {
  const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
  if (!w) return null;
  const items = C.outline(t.view.text, t.lang);
  // 游標就在定義上：用大綱的 owner
  const self = items.find((s) => s.name === w.name && s.start === w.start);
  if (self) return { name: w.name, owner: self.owner, kind: self.kind, file: t.file, rel: t.file ? relOf(t.file) : null, line: self.line, col: self.col };
  // 在呼叫點上：找定義（排序最前面的）
  let defs = [];
  try { defs = await findDefinitions(w.name, t); } catch { /* 找不到定義也可以找呼叫者 */ }
  const rel = t.file ? relOf(t.file) ?? t.file : null;
  const ranked = C.rankDefinitions(defs, { rel, family: C.symbolFamily(t.lang), hints: C.importHints(t.view.ta.value, w.name, t.lang, rel || '') });
  const d = ranked[0];
  return { name: w.name, owner: d ? d.owner || '' : '', kind: d ? d.kind : '', file: d ? d.file : null, rel: d ? d.rel : null, line: d ? d.line : 0, col: d ? d.col : 0 };
}

async function showCallHierarchy(t = codeTab()) {
  if (!t) { notice('請先開啟檔案'); return; }
  if (t.lang === 'java' && window.JavaLspUI && window.JavaLspUI.isReady()) {
    const ok = await window.JavaLspUI.showCallHierarchy(t).catch(() => false);
    if (ok) return;
  } else if (t.lang !== 'java' && window.LspUI && window.LspUI.isReady(t)) {
    const ok = await window.LspUI.showCallHierarchy(t).catch(() => false);
    if (ok) return;
  }
  const target = await callTarget(t);
  if (!target) { notice('游標不在名稱上'); return; }
  callsState.root = { ...target, children: null, open: true, depth: 0, calls: [] };
  setSide('calls');
  await loadCallers(callsState.root);
}

/** 找節點的呼叫者：專案索引＋尚未儲存的分頁 */
async function loadCallers(node) {
  if (node && node.lsp) {
    if (node.serverId && window.LspUI) { await window.LspUI.loadCallers(node); return; }
    if (window.JavaLspUI) { await window.JavaLspUI.loadCallers(node); return; }
  }
  node.loading = true;
  renderCalls();
  const seq = callsState.seq;
  const ci = node.file ? C.symbolCaseInsensitive(C.langFor(node.file)) : false;
  const local = [];
  const skip = [];
  for (const { tab, rel } of dirtyTabs()) {
    skip.push(rel);
    const sites = C.callSitesIn(tab.view.text, tab.lang, node.name, { ci });
    const likely = !node.owner || new RegExp(`(^|[^\\w$])${node.owner.replace(/\$/g, '\\$')}([^\\w$]|$)`).test(tab.view.text);
    for (const g of C.groupCalls(sites)) local.push({ rel, file: tab.file, likely, ...g });
  }
  let r = { items: [], stats: null };
  try {
    if (st.pid) r = await td.invoke('callers', { id: st.pid, name: node.name, owner: node.owner || '', ci, skip });
  } catch (err) { node.loading = false; node.error = err.message; renderCalls(); return; }
  if (seq !== callsState.seq) return;
  const ancestors = [];
  for (let p = node; p; p = p.parent) ancestors.push(`${p.owner}.${p.name}`);
  node.children = [...local, ...r.items].map((g) => {
    const c = g.caller;
    const key = c ? `${c.owner}.${c.name}` : '';
    return {
      parent: node, depth: node.depth + 1, likely: g.likely, rel: g.rel, file: g.file, calls: g.calls,
      name: c ? c.name : '', owner: c ? c.owner : '', kind: c ? c.kind : '', line: c ? c.line : g.calls[0].line, col: c ? c.col : 1,
      top: !c, recursive: !!c && ancestors.includes(key), children: null, open: false,
    };
  }).sort((a, b) => (b.likely - a.likely) || a.rel.localeCompare(b.rel) || a.line - b.line);
  node.truncated = r.truncated;
  node.stats = r.stats;
  node.loading = false;
  renderCalls();
}

function callLabel(n) {
  if (n.top) return '（檔案最上層）';
  return n.owner ? `${n.owner}.${n.name}` : n.name;
}

function renderCalls() {
  const box = $('#callsList');
  const head = $('#callsHead');
  const root = callsState.root;
  if (!root) {
    head.innerHTML = '';
    box.innerHTML = `<div class="empty-msg">把游標放在方法名稱上，按 ${esc(keyLabel('callHierarchy') || '「呼叫階層」')} 查看誰呼叫它；展開每一層可以繼續往上找。</div>`;
    return;
  }
  const total = root.children ? root.children.reduce((s, c) => s + c.calls.length, 0) : 0;
  const s = root.stats;
  head.innerHTML = `<div class="ch-title">${root.lsp && root.dir === 'outgoing' ? '呼叫了誰' : '誰呼叫'} <b>${esc(callLabel(root))}</b></div>`
    + `<div class="ch-sub">${root.loading ? '搜尋中…' : `${total} 處、${root.children ? root.children.length : 0} 個函式${root.truncated ? '（已達上限）' : ''}`}`
    + `${s ? `・分析 ${s.scanned}／${s.files} 個檔案・${s.ms} ms` : ''}`
    + `${root.lsp ? `　<button class="linkish" data-act="toggleDir">${root.dir === 'outgoing' ? '改看誰呼叫' : '改看呼叫了誰'}</button>` : ''}`
    + `${root.file ? `　<button class="linkish" data-act="def">前往定義</button>` : ''}　<button class="linkish" data-act="refresh">重新整理</button></div>`;
  const rows = [];
  callsState.nodes = [];
  const walk = (n) => {
    if (!n.children) return;
    let otherShown = false;
    for (const c of n.children) {
      if (!c.likely && !otherShown && n.children.some((x) => x.likely)) {
        otherShown = true;
        rows.push(`<div class="ch-sep" style="padding-left:${8 + c.depth * 14}px">可能是其他同名方法：呼叫端沒有提到 ${esc(n.owner || '定義所在的類別')}${n.owner ? '與它的子類別' : ''}</div>`);
      }
      const i = callsState.nodes.push(c) - 1;
      const canOpen = !c.top && !c.recursive && c.depth < 12;
      // 名稱固定顯示；類別名稱與檔案在後面，側欄太窄時截斷（完整位置在提示）
      const where = c.top ? `${basename(c.rel)}:${c.line}` : `${c.owner ? `${c.owner} · ` : ''}${basename(c.rel)}:${c.line}`;
      rows.push(`<div class="row ch-node${c.likely ? '' : ' unlikely'}" data-i="${i}" style="--d:${c.depth}" title="${esc(`${callLabel(c)}\n${c.rel}:${c.line}\n${c.calls.length} 處呼叫`)}">`
        + `<span class="tw">${canOpen ? (c.open ? '▾' : '▸') : ''}</span>`
        + `<span class="nm">${esc(c.top ? '（檔案最上層）' : c.name)}</span>`
        + `${c.recursive ? '<span class="dim">（遞迴）</span>' : ''}`
        + `<span class="loc">${esc(where)}</span><span class="cnt">${c.calls.length}</span></div>`);
      if (c.open) {
        for (let k = 0; k < c.calls.length; k++) {
          const call = c.calls[k];
          rows.push(`<div class="row ch-call" data-i="${i}" data-k="${k}" style="--d:${c.depth + 1}" title="${esc(`${c.rel}:${call.line}`)}">`
            + `<span class="ln">${call.line}</span><span class="pv">${esc(call.text)}</span></div>`);
        }
        if (c.loading) rows.push(`<div class="row dim" style="--d:${c.depth + 1}">搜尋中…</div>`);
        else if (c.error) rows.push(`<div class="row dim" style="--d:${c.depth + 1}">${esc(c.error)}</div>`);
        else if (c.children && !c.children.length) rows.push(`<div class="row dim" style="--d:${c.depth + 1}">沒有找到呼叫者（測試、進入點、框架或反射呼叫）</div>`);
        walk(c);
      }
    }
  };
  walk(root);
  if (root.error) rows.push(`<div class="empty-msg">${esc(root.error)}</div>`);
  else if (root.children && !root.children.length) rows.push('<div class="empty-msg">沒有找到呼叫者（只分析專案中有定義規則的程式檔）</div>');
  box.innerHTML = rows.join('');
}

/** 打開呼叫點並選取名稱 */
async function openCall(n, call) {
  pushNav();
  const t = await openFile(n.file);
  if (!t || t.unavailable) return;
  const text = t.view.ta.value;
  const ls = C.lineStart(text, call.line);
  const name = n.parent ? n.parent.name : '';
  let s = ls + call.col - 1;
  if (text.slice(s, s + name.length) !== name) { const i = text.indexOf(name, ls); s = i >= 0 && i - ls < 400 ? i : ls; }
  t.view.focus();
  t.view.ta.setSelectionRange(s, s + (text.slice(s, s + name.length) === name ? name.length : 0));
  t.view.onCaret();
  t.view.reveal(true);
  t.view.markHit(t.view.caretLine());
}

function bindCalls() {
  $('#callsList').addEventListener('click', (e) => {
    const row = e.target.closest('.row[data-i]');
    if (!row) return;
    const n = callsState.nodes[Number(row.dataset.i)];
    if (!n) return;
    if (row.dataset.k !== undefined) { openCall(n, n.calls[Number(row.dataset.k)]).catch(fail); return; }
    const canOpen = !n.top && !n.recursive && n.depth < 12;
    if (e.target.closest('.tw') || e.detail === 2 || !canOpen) {
      if (canOpen) {
        n.open = !n.open;
        if (n.open && !n.children) loadCallers(n).catch(fail); else renderCalls();
      }
      if (!canOpen || e.detail === 2) openCall(n, n.calls[0]).catch(fail);
      return;
    }
    // 單擊：展開並跳到第一個呼叫點
    if (!n.open) { n.open = true; if (!n.children) loadCallers(n).catch(fail); else renderCalls(); }
    openCall(n, n.calls[0]).catch(fail);
  });
  $('#callsHead').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    const root = callsState.root;
    if (!b || !root) return;
    if (b.dataset.act === 'refresh') { callsState.seq++; root.children = null; loadCallers(root).catch(fail); }
    if (b.dataset.act === 'toggleDir' && root.lsp) {
      callsState.seq++;
      root.dir = root.dir === 'outgoing' ? 'incoming' : 'outgoing';
      root.children = null;
      loadCallers(root).catch(fail);
    }
    if (b.dataset.act === 'def' && root.file) openDefinition({ file: root.file, line: root.line, col: root.col, name: root.name }).catch(fail);
  });
}

/* ───────────── 鍵盤快捷鍵 ───────────── */

/**
 * 可以修改的快捷鍵：mac／win 是預設值（'Mod' 在 macOS 是 ⌘、其他平台是 Ctrl）。
 * editor: true 的功能只在游標位於編輯器時有效。
 */
const KEY_COMMANDS = [
  { id: 'save', group: '檔案', title: '儲存', mac: ['Mod+S'], win: ['Mod+S'], run: () => save(activeTab()) },
  { id: 'saveAs', group: '檔案', title: '另存新檔…', mac: ['Mod+Alt+S'], win: ['Mod+Alt+S'], run: () => save(activeTab(), true) },
  { id: 'newFile', group: '檔案', title: '新增未命名檔案', mac: ['Mod+N'], win: ['Mod+N'], run: () => newUntitled() },
  { id: 'openFile', group: '檔案', title: '開啟檔案…', mac: ['Mod+O'], win: ['Mod+O'], run: () => openFileDialog() },
  { id: 'quickOpen', group: '檔案', title: '搜尋檔名', mac: ['Mod+P'], win: ['Mod+P'], run: () => { setSide('files'); $('#filter').focus(); $('#filter').select(); } },
  { id: 'find', group: '尋找與取代', title: '尋找', mac: ['Mod+F'], win: ['Mod+F'], run: () => openFind(false) },
  { id: 'replace', group: '尋找與取代', title: '取代', mac: ['Mod+Alt+F'], win: ['Mod+H', 'Mod+Alt+F'], run: () => openFind(true) },
  { id: 'findNext', group: '尋找與取代', title: '下一個符合的項目', mac: ['Mod+G', 'F3'], win: ['F3'], run: () => findStep(1) },
  { id: 'findPrev', group: '尋找與取代', title: '上一個符合的項目', mac: ['Mod+Shift+G', 'Shift+F3'], win: ['Shift+F3'], run: () => findStep(-1) },
  { id: 'searchProject', group: '尋找與取代', title: '在專案中搜尋', mac: ['Mod+Shift+F'], win: ['Mod+Shift+F'], run: () => openSearch(false) },
  { id: 'replaceProject', group: '尋找與取代', title: '在專案中取代', mac: ['Mod+Shift+H'], win: ['Mod+Shift+H'], run: () => openSearch(true) },
  { id: 'gotoLine', group: '前往', title: '前往行…', mac: ['Ctrl+G', 'Mod+L'], win: ['Mod+G', 'Mod+L'], run: () => gotoLine() },
  { id: 'definition', group: '前往', title: '跳到定義', mac: ['F12'], win: ['F12'], run: () => goToDefinition() },
  { id: 'references', group: '前往', title: '尋找所有參考', mac: ['Shift+F12'], win: ['Shift+F12'], run: () => referencesAtCaret() },
  { id: 'workspaceSymbol', group: '前往', title: '搜尋符號（整個專案、類別成員）', mac: ['Mod+T'], win: ['Mod+T'], run: () => openSymbolPicker('workspace') },
  { id: 'fileSymbol', group: '前往', title: '目前檔案的符號（大綱）', mac: ['Mod+Shift+O'], win: ['Mod+Shift+O'], run: () => openSymbolPicker('file') },
  { id: 'callHierarchy', group: '前往', title: '呼叫階層（誰呼叫這個方法）', mac: ['Alt+Shift+H'], win: ['Alt+Shift+H'], run: () => showCallHierarchy().catch(fail) },
  { id: 'lspComplete', group: 'LSP 語言伺服器', title: '自動完成', mac: ['Ctrl+Space'], win: ['Ctrl+Space'], editor: true, run: () => (window.LspUI ? window.LspUI.triggerCompletion() : window.JavaLspUI && window.JavaLspUI.triggerCompletion()) },
  { id: 'lspHover', group: 'LSP 語言伺服器', title: '檢視型別與說明（Hover）', mac: ['Alt+I'], win: ['Alt+I'], editor: true, run: () => (window.LspUI ? window.LspUI.showHover() : window.JavaLspUI && window.JavaLspUI.showHover()) },
  { id: 'lspRename', group: 'LSP 語言伺服器', title: '重新命名符號', mac: ['F2'], win: ['F2'], editor: true, run: () => (window.LspUI ? window.LspUI.rename() : window.JavaLspUI && window.JavaLspUI.rename()) },
  { id: 'lspCodeAction', group: 'LSP 語言伺服器', title: '快速修正（Code Action）', mac: ['Mod+.'], win: ['Mod+.'], editor: true, run: () => (window.LspUI ? window.LspUI.codeActions() : window.JavaLspUI && window.JavaLspUI.codeActions()) },
  { id: 'lspOrganizeImports', group: 'LSP 語言伺服器', title: '整理 Import', mac: ['Alt+Shift+O'], win: ['Alt+Shift+O'], editor: true, run: () => (window.LspUI ? window.LspUI.organizeImports() : window.JavaLspUI && window.JavaLspUI.organizeImports()) },
  { id: 'lspImplementation', group: 'LSP 語言伺服器', title: '跳到實作', mac: ['Mod+F12'], win: ['Mod+F12'], editor: true, run: () => (window.LspUI ? window.LspUI.implementation() : window.JavaLspUI && window.JavaLspUI.implementation()) },
  { id: 'lspTypeDefinition', group: 'LSP 語言伺服器', title: '跳到型別定義', mac: ['Alt+F12'], win: ['Alt+F12'], editor: true, run: () => (window.LspUI ? window.LspUI.typeDefinition() : window.JavaLspUI && window.JavaLspUI.typeDefinition()) },
  { id: 'lspSignatureHelp', group: 'LSP 語言伺服器', title: '顯示參數提示', mac: ['Mod+Shift+Space'], win: ['Mod+Shift+Space'], editor: true, run: () => (window.LspUI ? window.LspUI.triggerSignatureHelp() : window.JavaLspUI && window.JavaLspUI.triggerSignatureHelp()) },
  { id: 'lspFormat', group: 'LSP 語言伺服器', title: '格式化程式碼', mac: ['Alt+Shift+F'], win: ['Alt+Shift+F'], editor: true, run: () => (window.LspUI ? window.LspUI.formatDocument() : window.JavaLspUI && window.JavaLspUI.formatDocument()) },
  { id: 'lspProblems', group: 'LSP 語言伺服器', title: '顯示問題清單', mac: ['Mod+Shift+M'], win: ['Mod+Shift+M'], run: () => (window.LspUI ? window.LspUI.openProblems() : window.JavaLspUI && window.JavaLspUI.openProblems()) },
  { id: 'lspNextProblem', group: 'LSP 語言伺服器', title: '跳到下一個錯誤／警告', mac: ['Alt+F8'], win: ['Alt+F8'], run: () => (window.LspUI ? window.LspUI.jumpProblem(1) : window.JavaLspUI && window.JavaLspUI.jumpProblem(1)) },
  { id: 'lspPrevProblem', group: 'LSP 語言伺服器', title: '跳到上一個錯誤／警告', mac: ['Alt+Shift+F8'], win: ['Alt+Shift+F8'], run: () => (window.LspUI ? window.LspUI.jumpProblem(-1) : window.JavaLspUI && window.JavaLspUI.jumpProblem(-1)) },
  { id: 'lspManager', group: 'LSP 語言伺服器', title: 'LSP 語言伺服器與自動安裝輔助…', mac: [], win: [], run: () => window.LspUI && window.LspUI.openPanel() },
  { id: 'navBack', group: '前往', title: '回到上一個位置', mac: ['Ctrl+-'], win: ['Alt+Left'], run: () => navGo(-1) },
  { id: 'navForward', group: '前往', title: '前往下一個位置', mac: ['Ctrl+Shift+-'], win: ['Alt+Right'], run: () => navGo(1) },
  { id: 'toggleComment', group: '編輯', title: '切換行註解', mac: ['Mod+/'], win: ['Mod+/'], editor: true, run: () => toggleCommentAtCaret() },
  { id: 'wordWrap', group: '編輯', title: '切換自動換行', mac: ['Alt+Z'], win: ['Alt+Z'], run: () => td.settings.update('codeEditor.wordWrap', !setting('wordWrap', false)) },
  { id: 'addNextOccurrence', group: '多游標與列編輯', title: '選取字／加入下一個相同的文字', mac: ['Mod+D'], win: ['Mod+D'], editor: true, run: () => addNextOccurrence() },
  { id: 'selectAllOccurrences', group: '多游標與列編輯', title: '選取所有相同的文字', mac: ['Mod+F2'], win: ['Mod+F2'], editor: true, run: () => selectAllOccurrences() },
  { id: 'addCursorAbove', group: '多游標與列編輯', title: '在上一行加游標', mac: ['Mod+Alt+Up'], win: ['Mod+Alt+Up'], editor: true, run: () => addCursorVertical(-1) },
  { id: 'addCursorBelow', group: '多游標與列編輯', title: '在下一行加游標', mac: ['Mod+Alt+Down'], win: ['Mod+Alt+Down'], editor: true, run: () => addCursorVertical(1) },
  { id: 'cursorsToLineEnds', group: '多游標與列編輯', title: '在選取的每一行行尾加游標', mac: ['Alt+Shift+I'], win: ['Alt+Shift+I'], editor: true, run: () => cursorsToLineEnds() },
  { id: 'columnUp', group: '多游標與列編輯', title: '列選取：往上延伸', mac: ['Mod+Alt+Shift+Up'], win: ['Mod+Alt+Shift+Up'], editor: true, run: () => columnSelect('Up') },
  { id: 'columnDown', group: '多游標與列編輯', title: '列選取：往下延伸', mac: ['Mod+Alt+Shift+Down'], win: ['Mod+Alt+Shift+Down'], editor: true, run: () => columnSelect('Down') },
  { id: 'columnLeft', group: '多游標與列編輯', title: '列選取：往左延伸', mac: ['Mod+Alt+Shift+Left'], win: ['Mod+Alt+Shift+Left'], editor: true, run: () => columnSelect('Left') },
  { id: 'columnRight', group: '多游標與列編輯', title: '列選取：往右延伸', mac: ['Mod+Alt+Shift+Right'], win: ['Mod+Alt+Shift+Right'], editor: true, run: () => columnSelect('Right') },
  { id: 'columnMode', group: '多游標與列編輯', title: '切換列選取模式', mac: [], win: [], run: () => toggleColumnMode() },
  { id: 'insertSequence', group: '多游標與列編輯', title: '在每個游標插入數字序列…', mac: [], win: [], editor: true, run: () => insertSequence() },
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ id: `mdH${n}`, group: 'Markdown', title: `標題 ${n}`, mac: [], win: [], editor: true, when: () => mdEditable(codeTab()), run: () => mdFormatAtCaret(`h${n}`) })),
  ...C.MD_TOOLS.map(([cmd, title]) => ({
    id: mdCmdId(cmd), group: 'Markdown', title, mac: MD_KEYS[cmd] ? [MD_KEYS[cmd]] : [], win: MD_KEYS[cmd] ? [MD_KEYS[cmd]] : [],
    editor: true, when: () => mdEditable(codeTab()), run: () => mdFormatAtCaret(cmd),
  })),
  // 執行與偵錯（Java）：Windows／Linux 和 IntelliJ 相同；macOS 用 IntelliJ 的 macOS 鍵盤配置
  { id: 'javaRunAtCaret', group: '執行與偵錯', title: '執行游標所在的 main／測試', mac: ['Ctrl+Shift+R'], win: ['Ctrl+Shift+F10'], run: () => JavaUI.runAtCaret(false) },
  { id: 'javaDebugAtCaret', group: '執行與偵錯', title: '偵錯游標所在的 main／測試', mac: ['Ctrl+Shift+D'], win: ['Ctrl+Shift+F9'], run: () => JavaUI.runAtCaret(true) },
  { id: 'javaRerun', group: '執行與偵錯', title: '重新執行上一次', mac: ['Ctrl+R'], win: ['Shift+F10'], run: () => JavaUI.rerun(false) },
  { id: 'javaRedebug', group: '執行與偵錯', title: '重新偵錯上一次', mac: ['Ctrl+D'], win: ['Shift+F9'], run: () => JavaUI.rerun(true) },
  { id: 'javaStop', group: '執行與偵錯', title: '停止執行／偵錯', mac: ['Shift+F5'], win: ['Shift+F5'], when: () => JavaUI.debugging() || JavaUI._state.runs.size > 0, run: () => JavaUI.stopAll() },
  { id: 'toggleBreakpoint', group: '執行與偵錯', title: '切換中斷點', mac: ['Mod+F8'], win: ['Mod+F8'], editor: true, run: () => JavaUI.toggleBreakpointAtCaret() },
  { id: 'dbgStepOver', group: '執行與偵錯', title: '偵錯：跳過（執行下一行）', mac: ['F8'], win: ['F8', 'F10'], when: () => JavaUI.paused(), run: () => JavaUI.debugOp('over') },
  { id: 'dbgStepInto', group: '執行與偵錯', title: '偵錯：進入方法', mac: ['F7'], win: ['F7', 'F11'], when: () => JavaUI.paused(), run: () => JavaUI.debugOp('into') },
  { id: 'dbgStepOut', group: '執行與偵錯', title: '偵錯：跳出方法', mac: ['Shift+F8'], win: ['Shift+F8', 'Shift+F11'], when: () => JavaUI.paused(), run: () => JavaUI.debugOp('out') },
  { id: 'dbgResume', group: '執行與偵錯', title: '偵錯：繼續執行', mac: ['F9', 'Mod+Alt+R'], win: ['F9'], when: () => JavaUI.paused(), run: () => JavaUI.debugOp('resume') },
  { id: 'dbgRunToCursor', group: '執行與偵錯', title: '偵錯：執行到游標', mac: ['Alt+F9'], win: ['Alt+F9'], when: () => JavaUI.paused(), run: () => JavaUI.debugOp('runTo') },
  { id: 'dbgPause', group: '執行與偵錯', title: '偵錯：暫停程式', mac: [], win: [], when: () => JavaUI.debugging(), run: () => JavaUI.debugOp('pause') },
  { id: 'javaPanel', group: '執行與偵錯', title: '顯示／隱藏執行面板', mac: ['Mod+J'], win: ['Mod+J'], run: () => JavaUI.showPanel() },
  { id: 'javaEnv', group: '執行與偵錯', title: 'Java 環境（JDK、VM 選項、附加偵錯器）…', mac: [], win: [], run: () => JavaUI.openEnv() },
  { id: 'cacheManage', group: '其他', title: '快取與 Java 環境管理…', mac: [], win: [], run: () => JavaUI.openEnv().then(() => { const el = $('#jeCacheField'); if (el) el.scrollIntoView({ block: 'nearest' }); }) },
  { id: 'shareFile', group: '其他', title: '分享目前檔案給其他工具（Markdown、CSV、JSON）', mac: [], win: [], run: () => { const t = codeTab(); return t ? shareFile(t.file) : notice('請先開啟檔案'); } },
  { id: 'toggleMdPreview', group: '其他', title: '切換 Markdown／SVG 預覽', mac: ['Mod+Shift+V'], win: ['Mod+Shift+V'], run: () => toggleMdPreview() },
  { id: 'shareProject', group: '其他', title: '分享專案給其他工具…', mac: [], win: [], run: () => shareProject() },
  { id: 'openTerminal', group: '其他', title: '在終端機開啟專案', mac: ['Mod+Shift+C'], win: ['Mod+Shift+C'], run: () => openTerminalAt('') },
  { id: 'keybindings', group: '其他', title: '鍵盤快捷鍵', mac: ['Mod+K'], win: ['Mod+K'], run: () => openKeysPanel() },
];
const KEY_BY_ID = Object.fromEntries(KEY_COMMANDS.map((c) => [c.id, c]));

/** 不能修改的按鍵（只在面板中列出說明） */
const FIXED_KEYS = [
  ['Tab／Shift+Tab', '縮排／取消縮排（有選取多行時整段）'],
  ['Enter', '換行並延續縮排'],
  [`${IS_MAC ? '⌘' : 'Ctrl'}＋點擊名稱`, '跳到定義'],
  ['Esc', '取消多游標；關閉尋找列、選單、定義清單'],
  [`${IS_MAC ? '⌥' : 'Alt+'}點擊`, '加一個游標（點在游標上則移除）'],
  [`${IS_MAC ? '⌥' : 'Alt+'}拖曳`, '列選取（矩形範圍），每一行一個游標'],
  [`${IS_MAC ? '⌥' : 'Alt+'}Enter`, '尋找列：選取所有符合的項目（變成多游標）'],
  ['Enter／Shift+Enter', '尋找列：下一個／上一個'],
  [`Enter／${IS_MAC ? '⌘' : 'Ctrl'}+Enter`, '尋找列的取代框：取代一個／全部取代'],
  ['↑↓、Enter、空白鍵、Delete', '專案搜尋結果：瀏覽、開啟、勾選、從清單移除'],
  ['↑↓、Enter', '定義清單：選擇、開啟'],
  ['點行號（Java）', '放／取消中斷點；右鍵有更多選項'],
  ['點 ▶（Java）', '執行或偵錯 main、JUnit 測試方法或整個測試類別'],
];

const keys = { overrides: {}, map: null, rec: null };

const defaultsOf = (c) => (IS_MAC ? c.mac : c.win).map((k) => C.normalizeCombo(k, IS_MAC));
const keysOf = (id) => (keys.map && keys.map.keys.get(id)) || [];
/** 功能目前的第一組快捷鍵（顯示用）；沒有時回傳空字串 */
const keyLabel = (id) => (keysOf(id)[0] ? C.comboLabel(keysOf(id)[0], IS_MAC) : '');

function loadKeymap(overrides) {
  keys.overrides = overrides && typeof overrides === 'object' ? overrides : {};
  keys.map = C.resolveKeymap(KEY_COMMANDS, keys.overrides, IS_MAC);
  refreshKeyLabels();
}

/** 畫面上提到快捷鍵的地方：歡迎畫面、選單、提示文字 */
function refreshKeyLabels() {
  for (const el of $$('[data-cmd]')) el.textContent = keyLabel(el.dataset.cmd);
  $('#filter').placeholder = keyLabel('quickOpen') ? `搜尋檔名（${keyLabel('quickOpen')}）` : '搜尋檔名';
  $('#sQuery').placeholder = keyLabel('searchProject') ? `在專案中搜尋（${keyLabel('searchProject')}）` : '在專案中搜尋';
  $('#findNext').title = `下一個（Enter${keyLabel('findNext') ? `、${keyLabel('findNext')}` : ''}）`;
  $('#findPrev').title = `上一個（Shift+Enter${keyLabel('findPrev') ? `、${keyLabel('findPrev')}` : ''}）`;
  $('#stKeys').title = `鍵盤快捷鍵${keyLabel('keybindings') ? `（${keyLabel('keybindings')}）` : ''}`;
  $('#termBtn').title = `在終端機開啟專案${keyLabel('openTerminal') ? `（${keyLabel('openTerminal')}）` : ''}`;
  refreshMdToolTitles();
  $('#mdBar').title = `Markdown 顯示模式${keyLabel('toggleMdPreview') ? `（${keyLabel('toggleMdPreview')} 切換預覽）` : ''}`;
  const shown = [['quickOpen', 'save'], ['find', 'gotoLine'], ['toggleComment', null], ['searchProject', 'replaceProject'], ['definition', 'navBack'], ['keybindings', null]];
  const cell = (id) => (id ? `<td>${esc(keyLabel(id) || '—')}</td><td>${esc(KEY_BY_ID[id].title)}</td>` : '<td></td><td></td>');
  $('#welcomeKeys').innerHTML = shown.map(([a, b]) => `<tr>${cell(a)}${b ? cell(b) : a === 'toggleComment' ? `<td>${IS_MAC ? '⇥ / ⇧⇥' : 'Tab / Shift+Tab'}</td><td>縮排／取消縮排</td>` : cell(null)}</tr>`).join('');
}

/** 全域快捷鍵：找到對應的功能就執行 */
function dispatchKey(e) {
  if (e.isComposing || e.keyCode === 229) return false;
  const combo = C.comboFromEvent(e);
  const id = combo && keys.map && keys.map.index.get(combo);
  if (!id) return false;
  const c = KEY_BY_ID[id];
  if (c.when && !c.when()) return false;
  if (c.editor) {
    const t = codeTab();
    if (!t || document.activeElement !== t.view.ta) return false;
  }
  e.preventDefault();
  Promise.resolve(c.run()).catch(fail);
  return true;
}

function toggleCommentAtCaret() {
  const t = codeTab();
  if (!t || t.view.ta.readOnly) return;
  const ta = t.view.ta;
  const tok = C.lineComment(t.lang);
  if (!tok) { notice(`${C.LANG_NAME[t.lang] || t.lang} 沒有行註解`); return; }
  applyEdit(t.view, C.toggleComment(ta.value, ta.selectionStart, ta.selectionEnd, tok));
}

function referencesAtCaret() {
  const t = codeTab();
  if (!t) return;
  if (t.lang === 'java' && window.JavaLspUI && window.JavaLspUI.isReady()) {
    window.JavaLspUI.references(t).then((ok) => {
      if (!ok) {
        const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
        if (w) findReferences(w.name, t); else notice('游標不在名稱上');
      }
    }).catch(fail);
    return;
  } else if (t.lang !== 'java' && window.LspUI && window.LspUI.isReady(t)) {
    window.LspUI.references(t).then((ok) => {
      if (!ok) {
        const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
        if (w) findReferences(w.name, t); else notice('游標不在名稱上');
      }
    }).catch(fail);
    return;
  }
  const w = C.wordAt(t.view.ta.value, t.view.ta.selectionStart, t.lang);
  if (w) findReferences(w.name, t); else notice('游標不在名稱上');
}

/* 面板 */

function openKeysPanel() {
  closeMenus();
  $('#keysPanel').hidden = false;
  $('#keysFilter').value = '';
  renderKeysPanel();
  $('#keysFilter').focus();
}

function closeKeysPanel() {
  stopRecording();
  $('#keysPanel').hidden = true;
  const t = codeTab();
  if (t) t.view.focus();
}

const kbd = (combo) => `<kbd>${esc(C.comboLabel(combo, IS_MAC))}</kbd>`;

function renderKeysPanel() {
  const q = $('#keysFilter').value.trim().toLowerCase();
  const byKey = keys.filterCombo || null;
  const match = (c) => {
    if (byKey) return keysOf(c.id).includes(byKey);
    if (!q) return true;
    return c.title.toLowerCase().includes(q) || c.group.includes(q) || keysOf(c.id).some((k) => C.comboLabel(k, IS_MAC).toLowerCase().includes(q) || k.toLowerCase().includes(q));
  };
  const rows = [];
  let group = '';
  for (const c of KEY_COMMANDS.filter(match)) {
    if (c.group !== group) { group = c.group; rows.push(`<div class="kgrp">${esc(group)}</div>`); }
    const list = keysOf(c.id);
    const custom = keys.map.custom.has(c.id) && !C.sameKeys(list, defaultsOf(c));
    const rec = keys.rec && keys.rec.id === c.id;
    const chips = rec
      ? `<span class="krec">${esc(keys.rec.msg || '請按下新的組合鍵…（Esc 取消）')}</span>`
      : list.length ? list.map((k) => `<span class="kchip">${kbd(k)}<button class="kx" data-kact="remove" data-key="${esc(k)}" title="移除這組快捷鍵">✕</button></span>`).join('') : '<span class="knone">（未設定）</span>';
    rows.push(`<div class="krow${custom ? ' custom' : ''}${rec ? ' rec' : ''}" data-id="${c.id}">`
      + `<span class="kt">${esc(c.title)}${c.editor ? '<span class="kwhen">編輯器中</span>' : ''}</span>`
      + `<span class="kk">${chips}</span>`
      + `<span class="ka"><button class="ib sm" data-kact="edit" title="修改（改成一組新的快捷鍵）">✎</button><button class="ib sm" data-kact="add" title="再加一組快捷鍵">＋</button>`
      + `${custom ? '<button class="ib sm" data-kact="reset" title="還原預設">↺</button>' : ''}</span>`
      + `${custom ? `<span class="kdef">預設：${defaultsOf(c).map((k) => esc(C.comboLabel(k, IS_MAC))).join('、') || '（未設定）'}</span>` : ''}</div>`);
  }
  if (!byKey && !q) {
    rows.push('<div class="kgrp">固定的按鍵（不能修改）</div>');
    for (const [k, d] of FIXED_KEYS) rows.push(`<div class="krow fixed"><span class="kt">${esc(d)}</span><span class="kk"><kbd>${esc(k)}</kbd></span></div>`);
  }
  $('#keysBody').innerHTML = rows.join('') || `<div class="empty-msg">${byKey ? `${esc(C.comboLabel(byKey, IS_MAC))} 沒有指定給任何功能` : '找不到符合的功能'}</div>`;
  const n = Object.keys(keys.overrides).length;
  $('#keysResetAll').disabled = !n;
  $('#keysByKey').classList.toggle('on', !!byKey || (keys.rec && keys.rec.id === '*'));
  $('#keysByKey').textContent = byKey ? `按鍵：${C.comboLabel(byKey, IS_MAC)} ✕` : keys.rec && keys.rec.id === '*' ? '請按下要查的按鍵…' : '⌨ 以按鍵查詢';
  if (keys.map.conflicts.length) {
    const [k, a, b] = keys.map.conflicts[0];
    $('#keysNote').textContent = `注意：${C.comboLabel(k, IS_MAC)} 同時指定給「${KEY_BY_ID[a].title}」與「${KEY_BY_ID[b].title}」，目前由「${KEY_BY_ID[a].title}」使用`;
  } else {
    $('#keysNote').textContent = `修改後立即生效並自動儲存。ToolDock 選單使用的按鍵（例如 ${IS_MAC ? '⌘W、⇧⌘S、⌘H' : 'Ctrl+W、Ctrl+Shift+S'}）不能使用。`;
  }
}

/** 開始錄製：mode = 'edit'（取代）| 'add'（新增）；id = '*' 表示以按鍵查詢 */
function startRecording(id, mode) {
  stopRecording();
  keys.rec = { id, mode, msg: '' };
  addEventListener('keydown', onRecordKey, true);
  renderKeysPanel();
}

function stopRecording() {
  if (!keys.rec) return;
  keys.rec = null;
  removeEventListener('keydown', onRecordKey, true);
}

function onRecordKey(e) {
  e.preventDefault();
  e.stopPropagation();
  if (e.isComposing) return;
  if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) { stopRecording(); renderKeysPanel(); return; }
  const combo = C.comboFromEvent(e);
  if (!combo) return; // 只按了修飾鍵，繼續等
  const rec = keys.rec;
  if (rec.id === '*') { stopRecording(); keys.filterCombo = combo; renderKeysPanel(); return; }
  const why = C.comboProblem(combo, IS_MAC);
  if (why) { rec.msg = `${C.comboLabel(combo, IS_MAC)}：${why}。請改按其他組合鍵（Esc 取消）`; renderKeysPanel(); return; }
  stopRecording();
  assignKey(rec.id, combo, rec.mode).catch(fail);
}

/** 指定快捷鍵；被其他功能使用時先確認 */
async function assignKey(id, combo, mode) {
  const owner = keys.map.index.get(combo);
  if (owner && owner !== id) {
    const r = await td.dialog.message({
      type: 'question',
      message: `${C.comboLabel(combo, IS_MAC)} 已經是「${KEY_BY_ID[owner].title}」的快捷鍵`,
      detail: `要改給「${KEY_BY_ID[id].title}」嗎？「${KEY_BY_ID[owner].title}」會移除這組快捷鍵。`,
      buttons: ['改用', '取消'], defaultId: 0, cancelId: 1,
    });
    if (r.response !== 0) { renderKeysPanel(); return; }
    setKeys(owner, keysOf(owner).filter((k) => k !== combo));
  }
  const cur = keysOf(id);
  setKeys(id, mode === 'add' ? [...cur.filter((k) => k !== combo), combo] : [combo]);
  await saveKeymap();
  notice(`「${KEY_BY_ID[id].title}」：${C.comboLabel(combo, IS_MAC)}`);
}

/** 設定某個功能的快捷鍵（和預設相同時移除自訂） */
function setKeys(id, list) {
  if (C.sameKeys(list, defaultsOf(KEY_BY_ID[id]))) delete keys.overrides[id];
  else keys.overrides[id] = list;
  keys.map = C.resolveKeymap(KEY_COMMANDS, keys.overrides, IS_MAC);
}

async function saveKeymap() {
  refreshKeyLabels();
  if (!$('#keysPanel').hidden) renderKeysPanel();
  try { await td.invoke('setKeybindings', keys.overrides); } catch (err) { fail(err); }
}

function bindKeysPanel() {
  $('#keysClose').onclick = closeKeysPanel;
  $('#keysPanel').addEventListener('mousedown', (e) => { if (e.target.id === 'keysPanel') closeKeysPanel(); });
  $('#keysFilter').addEventListener('input', () => { keys.filterCombo = null; renderKeysPanel(); });
  $('#keysByKey').onclick = () => {
    if (keys.filterCombo || (keys.rec && keys.rec.id === '*')) { stopRecording(); keys.filterCombo = null; renderKeysPanel(); return; }
    $('#keysFilter').value = '';
    startRecording('*');
  };
  $('#keysResetAll').onclick = async () => {
    const r = await td.dialog.message({ type: 'question', message: '要把所有快捷鍵還原成預設嗎？', buttons: ['全部還原', '取消'], defaultId: 1, cancelId: 1 });
    if (r.response !== 0) return;
    keys.overrides = {};
    keys.map = C.resolveKeymap(KEY_COMMANDS, keys.overrides, IS_MAC);
    await saveKeymap();
    notice('已還原所有快捷鍵');
  };
  $('#keysBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kact]');
    const row = e.target.closest('.krow[data-id]');
    if (!b || !row) return;
    const id = row.dataset.id;
    const act = b.dataset.kact;
    if (act === 'edit' || act === 'add') startRecording(id, act);
    else if (act === 'remove') { setKeys(id, keysOf(id).filter((k) => k !== b.dataset.key)); saveKeymap(); }
    else if (act === 'reset') { setKeys(id, defaultsOf(KEY_BY_ID[id])); saveKeymap(); }
  });
  $('#keysBody').addEventListener('dblclick', (e) => {
    const row = e.target.closest('.krow[data-id]');
    if (row && !e.target.closest('[data-kact]')) startRecording(row.dataset.id, 'edit');
  });
}

/* ───────────── 快捷鍵與事件 ───────────── */

async function gotoLine() {
  const t = codeTab();
  if (!t) return;
  if (mdMode(t) === 'preview') { notice('預覽模式不能前往行，請切換到「編輯」或「分割」'); return; }
  const max = (t.view.text.match(/\n/g) || []).length + 1;
  const v = await ask(`前往行（1–${max.toLocaleString()}，可用「行:欄」）`, '');
  if (!v) { t.view.focus(); return; }
  const m = v.trim().match(/^(\d+)(?:[:,](\d+))?$/);
  if (!m) { notice('請輸入行號'); return; }
  t.view.gotoLine(Math.max(1, Math.min(max, Number(m[1]))), Number(m[2] || 1));
}

function onKeyDown(e) {
  if (!$('#modal').hidden || keys.rec || !$('#javaEnv').hidden) return;
  if ($('#lspPanel') && !$('#lspPanel').hidden) {
    if (e.key === 'Escape') { e.preventDefault(); window.LspUI && window.LspUI.closePanel(); }
    return;
  }
  if (!$('#keysPanel').hidden) {
    if (e.key === 'Escape') { e.preventDefault(); closeKeysPanel(); }
    return;
  }
  if (e.key === 'Escape') {
    if (window.JavaLspUI && window.JavaLspUI.isOpen()) { e.preventDefault(); window.JavaLspUI.closePopups(); return; }
    if (window.LspUI && window.LspUI.isOpen()) { e.preventDefault(); window.LspUI.closePopups(); return; }
    closeMenus();
    if (st.find.open) { e.preventDefault(); closeFind(); }
    return;
  }
  dispatchKey(e);
}

/** 側欄寬度拖曳 */
function initSplitter() {
  const sp = $('#sideSplit');
  const setW = (w) => document.documentElement.style.setProperty('--side-w', `${Math.max(160, Math.min(innerWidth * 0.6, w))}px`);
  setW(store.get('sideW', 260));
  sp.addEventListener('mousedown', (e) => {
    e.preventDefault();
    sp.classList.add('drag');
    const move = (ev) => setW(ev.clientX);
    const up = (ev) => {
      sp.classList.remove('drag');
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      store.set('sideW', Math.max(160, ev.clientX));
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
}

/** 新增檔案的位置：選取的是資料夾就放在裡面，否則放在選取檔案的資料夾 */
function selDir() {
  const sel = st.tree.sel || '';
  if (!sel) return '';
  const row = $(`#tree .row[data-rel="${CSS.escape(sel)}"]`);
  return row && row.dataset.dir ? sel : dirname(sel);
}

const ACTIONS = {
  shareFile: () => { const t = codeTab(); return t ? shareFile(t.file) : notice('請先開啟 Markdown、CSV 或 JSON 檔案'); },
  addProject: () => addProject(),
  renameProject: () => renameProject(),
  removeProject: () => removeProject(),
  revealProject: () => project() && td.invoke('reveal', project().root),
  openTerminal: () => openTerminalAt(''),
  openInGit: () => openInFlow(),
  shareProject: () => { const r = $('#projMenuBtn').getBoundingClientRect(); return shareProject({ clientX: r.right - 300, clientY: r.bottom + 4 }); },
  newFile: () => newUntitled(),
  openFile: () => openFileDialog(),
  newFileIn: () => st.pid && createIn(selDir(), false),
  newFolderIn: () => st.pid && createIn(selDir(), true),
  refresh: () => refreshAll(),
  refreshGit: () => refreshGit(),
  collapse: () => { st.tree.expanded.clear(); renderTree(); saveStateSoon(); },
  lspManager: () => window.LspUI && window.LspUI.openPanel(),
  cacheManage: () => JavaUI.openEnv().then(() => { const el = $('#jeCacheField'); if (el) el.scrollIntoView({ block: 'nearest' }); }),
  keybindings: () => openKeysPanel(),
};

async function runCommand(cmd) {
  if (cmd && typeof cmd === 'object') { if (cmd.command === 'openProject') await openProjectCommand(cmd); return; }
  if (cmd === 'addProject') await addProject();
  else if (cmd === 'openFile') await openFileDialog();
  else if (cmd === 'showChanges') { setSide('git'); await refreshGit(); }
  else if (cmd === 'search') openSearch(false);
  else if (cmd === 'keybindings') openKeysPanel();
  else if (cmd === 'openTerminal') await openTerminalAt('');
  else if (cmd === 'shareFile') { const t = codeTab(); if (t) await shareFile(t.file); else notice('請先開啟 Markdown、CSV 或 JSON 檔案'); }
  else if (cmd === 'shareProject') await shareProject();
  else if (cmd === 'toggleMdPreview') toggleMdPreview();
  else if (cmd === 'lspManager') window.LspUI && window.LspUI.openPanel();
}

async function drainPending() {
  await ready; // 啟動中收到的指令（例如 Git 工具要求開啟專案）等初始化完成再處理
  const c = await td.invoke('takePending');
  if (c) await runCommand(c);
}

let focusTimer = 0;
function onWindowFocus() {
  if (busy.depth || Date.now() - focusTimer < 1500) return;
  focusTimer = Date.now();
  const t = activeTab();
  if (t) checkExternal(t);
  refreshGitSoon(200);
}

function bind() {
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('mousedown', (e) => { if (!e.target.closest('.menu, .menu-wrap')) closeMenus(); });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-act]');
    if (a && ACTIONS[a.dataset.act] && !a.closest('.dhead')) { closeMenus(); Promise.resolve(ACTIONS[a.dataset.act]()).catch(fail); return; }
    const r = e.target.closest('[data-recent]');
    if (r) { closeMenus(); openFile(r.dataset.recent).catch(fail); }
  });

  $('#projSel').onchange = (e) => switchProject(e.target.value).catch(fail);
  $('#addProjBtn').onclick = () => addProject().catch(fail);
  $('#welcomeAdd').onclick = () => addProject().catch(fail);
  $('#welcomeOpen').onclick = () => openFileDialog().catch(fail);
  $('#projMenuBtn').onclick = () => {
    const m = $('#projMenu');
    const show = m.hidden;
    closeMenus();
    m.hidden = !show;
    if (show) refreshTargets();
  };
  for (const b of $$('#sideTabs button')) b.onclick = () => setSide(b.dataset.side);

  const tree = $('#tree');
  tree.addEventListener('click', (e) => onTreeClick(e, false).catch(fail));
  tree.addEventListener('dblclick', (e) => onTreeClick(e, true).catch(fail));
  tree.addEventListener('contextmenu', onTreeContext);
  tree.addEventListener('keydown', (e) => {
    const rows = $$('.row', tree);
    const i = rows.findIndex((r) => r.classList.contains('sel'));
    const cur = rows[i];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (n) { st.tree.sel = n.dataset.rel; markTreeSel(); }
    } else if (cur && (e.key === 'ArrowRight' || e.key === 'ArrowLeft') && cur.dataset.dir) {
      e.preventDefault();
      toggleDir(cur.dataset.rel, e.key === 'ArrowRight').catch(fail);
    } else if (cur && e.key === 'ArrowLeft') {
      const p = dirname(cur.dataset.rel);
      if (p) { st.tree.sel = p; markTreeSel(); }
    } else if (cur && e.key === 'Enter') {
      e.preventDefault();
      if (cur.dataset.dir) toggleDir(cur.dataset.rel).catch(fail);
      else openFile(absOf(cur.dataset.rel)).catch(fail);
    } else if (cur && e.key === 'F2') {
      renameEntry(cur.dataset.rel);
    }
  });

  const filter = $('#filter');
  let ft = null;
  filter.addEventListener('input', () => { filterSel = 0; clearTimeout(ft); ft = setTimeout(() => renderFilter(), 80); });
  filter.addEventListener('keydown', onFilterKey);

  const changes = $('#changes');
  changes.addEventListener('click', (e) => {
    const h = e.target.closest('.grp-h');
    if (h && e.target.closest('[data-rvall]')) { restoreEntries(st.git[h.dataset.grp]).catch(fail); return; }
    if (h) { const g = h.dataset.grp; if (st.gitCollapsed.has(g)) st.gitCollapsed.delete(g); else st.gitCollapsed.add(g); renderGit(); return; }
    const pa = e.target.closest('[data-pact]');
    if (pa) { if (pa.dataset.pact === 'restore') restorePicked().catch(fail); else clearPicks(); return; }
    const row = e.target.closest('.row[data-area]');
    if (row && e.target.closest('[data-rv]')) { restoreEntries([gitEntry(row)]).catch(fail); return; }
    if (row && e.target.closest('.pk')) { togglePick(row); return; }
    if (row && (IS_MAC ? e.metaKey : e.ctrlKey)) { togglePick(row); return; }
    if (row && e.shiftKey) { pickRange(row); return; }
    if (row) {
      st.gitAnchor = PICK_AREAS.has(row.dataset.area) ? rowKey(row) : null;
      if (st.gitPick.size) { st.gitPick.clear(); renderGit(); }
      openDiff(gitEntry(row)).catch(fail);
    }
  });
  // ⇧ 點選不要選到文字
  changes.addEventListener('mousedown', (e) => { if (e.shiftKey && e.target.closest('.row[data-area]')) e.preventDefault(); });
  changes.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && clearPicks()) { e.preventDefault(); e.stopPropagation(); return; }
    if ((IS_MAC ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') { e.preventDefault(); e.stopPropagation(); pickAll(); }
  });
  changes.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.row[data-area]');
    if (!row || e.target.closest('[data-rv], .pk') || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const en = gitEntry(row);
    if (en.status === 'D') openDiff(en, { preview: false }).catch(fail);
    else openFile(en.file).catch(fail);
  });
  changes.addEventListener('contextmenu', (e) => {
    const gh = e.target.closest('.grp-h');
    if (gh && (gh.dataset.grp === 'unstaged' || gh.dataset.grp === 'untracked')) {
      const list = st.git[gh.dataset.grp];
      contextMenu(e, [[gh.dataset.grp === 'untracked' ? `刪除全部未追蹤的檔案（${list.length}）…` : `捨棄全部變更（${list.length}）…`, () => restoreEntries(list)]]);
      return;
    }
    const row = e.target.closest('.row[data-area]');
    if (!row) return;
    const en = gitEntry(row);
    const picked = PICK_AREAS.has(row.dataset.area) && st.gitPick.has(rowKey(row));
    if (picked && st.gitPick.size > 1) {
      contextMenu(e, [[`還原所選的 ${st.gitPick.size} 個檔案…`, () => restorePicked()], ['取消選取', () => clearPicks()]]);
      return;
    }
    const items = [['查看差異', () => openDiff(en, { preview: false })]];
    if (PICK_AREAS.has(row.dataset.area)) items.push([picked ? '取消選取' : '選取（可多選後一次還原）', () => togglePick(row)]);
    if (en.status !== 'D') items.push(['開啟檔案', () => openFile(en.file)]);
    if (!en.rel.startsWith('..') && en.status !== 'D') items.push(['在檔案樹中顯示', () => revealInTree(en.rel)]);
    if (en.area !== 'untracked' && en.status !== 'A') items.push(['檔案歷史', () => openHistory(en.file)]);
    if (en.area === 'unstaged') items.push('-', ['捨棄變更（改回暫存區的版本）…', () => restoreEntries([en])]);
    else if (en.area === 'untracked') items.push('-', ['刪除未追蹤的檔案…', () => restoreEntries([en])]);
    items.push('-', ['複製路徑', () => copyText(en.file)], ['複製相對路徑', () => copyText(en.rel)]);
    if (en.status !== 'D') items.push([IS_MAC ? '在 Finder 中顯示' : '在檔案總管中顯示', () => td.invoke('reveal', en.file)]);
    contextMenu(e, items);
  });

  const tabs = $('#tabs');
  tabs.addEventListener('mousedown', (e) => {
    const el = e.target.closest('.tab');
    if (!el) return;
    if (e.button === 1) { e.preventDefault(); closeTab(Number(el.dataset.id)); return; }
    if (e.button === 0 && !e.target.closest('.x')) activate(Number(el.dataset.id));
  });
  tabs.addEventListener('click', (e) => {
    const x = e.target.closest('.x');
    if (x) closeTab(Number(x.closest('.tab').dataset.id));
  });
  tabs.addEventListener('dblclick', (e) => {
    const el = e.target.closest('.tab');
    const t = el && st.tabs.find((x) => x.id === Number(el.dataset.id));
    if (t) pinTab(t);
  });
  tabs.addEventListener('contextmenu', (e) => {
    const el = e.target.closest('.tab');
    if (!el) return;
    const id = Number(el.dataset.id);
    const t = st.tabs.find((x) => x.id === id);
    const items = [['關閉', () => closeTab(id)], ['關閉其他分頁', () => closeAll(id)], ['全部關閉', () => closeAll()]];
    if (t.file) {
      const rel = relOf(t.file);
      items.push('-', ['複製路徑', () => copyText(t.file)]);
      if (rel !== null) items.push(['在檔案樹中顯示', () => revealInTree(rel)]);
      if (rel !== null && st.gitMap.has(rel)) items.push(['查看 Git 差異', () => openDiffForRel(rel)]);
      if (st.git && st.git.repo && repoRel(t.file) !== null && !isUntracked(rel)) items.push(['檔案歷史', () => openHistory(t.file)]);
      const rv = restorableEntry(rel);
      if (rv) items.push([rv.area === 'untracked' ? '刪除未追蹤的檔案…' : '還原 Git 變更…', () => restoreEntries([rv])]);
    }
    if (t.kind === 'file' && !t.unavailable) items.push('-', ['另存新檔…', () => save(t, true)]);
    if (t.kind === 'file' && !t.unavailable && t.file && canShare(t.name)) items.push(['分享給其他工具…', () => shareFile(t.file, e)]);
    contextMenu(e, items);
  });

  // 尋找列
  $('#findInput').addEventListener('input', () => {
    const t = codeTab();
    if (!t) return;
    // 邊打字邊找：從選取的開頭往後找
    const ta = t.view.ta;
    ta.setSelectionRange(ta.selectionStart, ta.selectionStart);
    findStep(1);
  });
  $('#findInput').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (e.altKey) selectAllFindMatches(); else findStep(e.shiftKey ? -1 : 1);
  });
  $('#replaceInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (mod(e)) replaceAll(); else replaceOne(); } });
  $('#findNext').onclick = () => findStep(1);
  $('#findPrev').onclick = () => findStep(-1);
  $('#findClose').onclick = closeFind;
  $('#replaceOne').onclick = replaceOne;
  $('#replaceAll').onclick = replaceAll;
  $('#findCase').onclick = () => { st.find.caseSens = !st.find.caseSens; $('#findCase').classList.toggle('on', st.find.caseSens); refreshFind(); };
  $('#findRegex').onclick = () => { st.find.regex = !st.find.regex; $('#findRegex').classList.toggle('on', st.find.regex); refreshFind(); };

  // 狀態列
  $('#stLang').innerHTML = C.LANGS.map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('');
  $('#stLang').onchange = (e) => { const t = codeTab(); if (t) { t.langManual = true; t.view.setLang(e.target.value); } };
  $('#stEol').onclick = () => {
    const t = codeTab();
    if (!t || t.readOnly) return;
    t.eol = t.eol === '\r\n' ? '\n' : '\r\n';
    t.savedText = null; // 換行字元改變也算修改
    updateTab(t);
    updateStatusBar();
    notice(`存檔時會使用 ${t.eol === '\r\n' ? 'CRLF' : 'LF'}`);
  };
  $('#stWrap').onclick = () => td.settings.update('codeEditor.wordWrap', !setting('wordWrap', false)).catch(fail);
  $('#stIndent').onclick = () => td.settings.update('codeEditor.insertSpaces', !setting('insertSpaces', true)).catch(fail);
  $('#stKeys').onclick = () => openKeysPanel();
  $('#stCol').onclick = () => toggleColumnMode();

  addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) onWindowFocus(); });
  addEventListener('beforeunload', () => { saveState(); });

  td.on('command', () => drainPending().catch(fail));
  td.on('searchProgress', onSearchProgress);
  td.on('settingsChanged', ({ settings }) => {
    st.info.settings = settings;
    applySettings();
    if (/exclude/.test(Object.keys(settings).join())) { st.fileList = null; }
  });
}
const mod = (e) => (IS_MAC ? e.metaKey : e.ctrlKey);

async function init() {
  try {
    await setup();
  } finally {
    busy.leave(); // 收起 index.html 預設開著的「正在啟動」
    markReady();
  }
  await drainPending();
}

async function setup() {
  st.diffMode = store.get('diffMode', 'sbs');
  toggleColumnMode(!!store.get('colMode', false), { quiet: true });
  initSplitter();
  initMdBar();
  bind();
  bindSearch();
  bindDefinitions();
  bindSymbolPicker();
  bindCalls();
  bindKeysPanel();
  loadSearchPrefs();
  busy.step('讀取設定與專案清單');
  st.info = await td.invoke('info');
  loadKeymap(st.info.keybindings);
  st.projects = st.info.projects;
  applySettings();
  renderRecent();
  renderGit();
  const last = st.projects.find((p) => p.id === st.info.lastProject) ? st.info.lastProject : (st.projects[0] && st.projects[0].id);
  if (last) await switchProject(last, last === st.info.lastProject ? st.info.state : undefined);
  else { renderProjects(); renderTree(); }
  renderTabs();
  updateStatusBar();
  refreshTargets();
}

init().catch((err) => { console.error(err); fail(err); });
