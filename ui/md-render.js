/**
 * Markdown 預覽的解析規則（與 Markdown 編輯器相同，見平台 docs/RENDER.md〈7.4〉）：
 * - markdown-it：CommonMark＋GFM 表格與刪除線；linkify 開啟、typographer 關閉
 * - html: false：文件裡的 HTML 一律當文字，不會執行
 * - 待辦清單 - [ ]／- [x] 顯示成不能點的核取方塊；獨立一行的 <!-- pagebreak --> 顯示成分頁線
 * - 最上層的區塊加上 data-line（原始行號，從 1 起算），供捲動同步使用
 * - 本機圖片改成 data-local，由畫面請後端讀成 data: URL（畫面在 tbx-ext:// 裡讀不到 file:）
 * 畫面以 <script> 載入（window.MdRender），測試用 require 載入。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MdRender = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  const PAGEBREAK = /^<!--\s*pagebreak\s*-->\s*$/i;
  const TASK = /^\[([ xX])\][ \t]+/;

  const isMarkdown = (name) => /\.(md|markdown)$/i.test(String(name || ''));

  /** 本機圖片：相對路徑、/ 開頭或 Windows 磁碟路徑；有協定（http:、data:…）或 // 開頭的不是 */
  function isLocalSrc(src) {
    if (!src) return false;
    if (/^[a-z]:[\\/]/i.test(src)) return true;
    return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(src);
  }

  /** 獨立一行的 <!-- pagebreak --> */
  function pagebreakRule(state, startLine, endLine, silent) {
    if (state.sCount[startLine] - state.blkIndent >= 4) return false;
    const line = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]);
    if (!PAGEBREAK.test(line)) return false;
    if (silent) return true;
    const t = state.push('pagebreak', 'div', 0);
    t.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  }

  /** 待辦清單：清單項目的第一段以 [ ] 或 [x] 開頭 */
  function taskRule(state) {
    const toks = state.tokens;
    for (let i = 2; i < toks.length; i++) {
      const inl = toks[i];
      if (inl.type !== 'inline' || toks[i - 1].type !== 'paragraph_open' || toks[i - 2].type !== 'list_item_open') continue;
      const m = TASK.exec(inl.content);
      const first = inl.children && inl.children[0];
      if (!m || !first || first.type !== 'text' || !TASK.test(first.content)) continue;
      first.content = first.content.replace(TASK, '');
      const box = new state.Token('task_checkbox', 'input', 0);
      box.meta = { checked: m[1] !== ' ' };
      inl.children.unshift(box);
      toks[i - 2].attrJoin('class', 'task-item');
    }
  }

  /** 最上層的區塊加上 data-line */
  function lineRule(state) {
    for (const t of state.tokens) {
      if (t.map && t.level === 0 && t.nesting !== -1 && t.type !== 'inline') t.attrSet('data-line', String(t.map[0] + 1));
    }
  }

  /**
   * 建立解析器。highlight(code, lang) 回傳上色後的 HTML，認不出的語言回傳空字串。
   * 回傳的物件有 render(text) 與 fenceLangs(text)。
   */
  /** 程式碼區塊的語言（小寫） */
  const fenceLang = (t) => String(t.info || '').trim().split(/\s+/)[0].toLowerCase();

  function create(MarkdownIt, { highlight } = {}) {
    const md = new MarkdownIt({
      html: false,
      linkify: true,
      typographer: false,
      highlight: highlight ? (code, lang) => (lang && highlight(code, lang)) || '' : null,
    });
    md.block.ruler.before('paragraph', 'pagebreak', pagebreakRule, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
    md.core.ruler.push('task_list', taskRule);
    md.core.ruler.push('data_line', lineRule);

    md.renderer.rules.pagebreak = (toks, idx, opts, env, slf) => `<div class="page-break"${slf.renderAttrs(toks[idx])}></div>\n`;
    md.renderer.rules.task_checkbox = (toks, idx) => `<input type="checkbox" disabled${toks[idx].meta.checked ? ' checked' : ''}> `;

    // mermaid：輸出放原始碼的佔位 div，由畫面載入 mermaid 後畫成 SVG
    const fence = md.renderer.rules.fence;
    md.renderer.rules.fence = (toks, idx, opts, env, slf) => {
      const t = toks[idx];
      if (fenceLang(t) === 'mermaid') return `<div class="mermaid-src"${slf.renderAttrs(t)}>${md.utils.escapeHtml(t.content)}</div>\n`;
      return fence(toks, idx, opts, env, slf);
    };

    const image = md.renderer.rules.image;
    md.renderer.rules.image = (toks, idx, opts, env, slf) => {
      const t = toks[idx];
      const src = t.attrGet('src');
      if (isLocalSrc(src)) {
        t.attrs = t.attrs.filter((a) => a[0] !== 'src');
        t.attrs.unshift(['data-local', src]);
      }
      return image(toks, idx, opts, env, slf);
    };

    return {
      render: (text) => md.render(String(text || '')),
      /** 文件用到的程式碼語言（小寫、不重複、依出現順序） */
      fenceLangs(text) {
        const out = [];
        for (const t of md.parse(String(text || ''), {})) {
          if (t.type !== 'fence') continue;
          const lang = fenceLang(t);
          if (lang && lang !== 'mermaid' && !out.includes(lang)) out.push(lang);
        }
        return out;
      },
    };
  }

  return { create, isMarkdown, isLocalSrc };
}));
