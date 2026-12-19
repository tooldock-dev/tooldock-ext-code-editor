/**
 * 程式碼編輯器核心：語言判斷、高亮結果分行、行差異比對（Myers）、並排／行內比對的列。
 * 全部是純函式；畫面以 <script> 載入（window.CodeCore），npm test 直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CodeCore = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  /* ───────────── 語言 ───────────── */

  /** 語言選單：[highlight.js 語言 id, 顯示名稱]；id 對應 node_modules/highlight.js/es/languages/<id>.js */
  const LANGS = [
    ['plaintext', '純文字'], ['bash', 'Shell'], ['c', 'C'], ['cpp', 'C++'], ['csharp', 'C#'], ['clojure', 'Clojure'],
    ['cmake', 'CMake'], ['css', 'CSS'], ['dart', 'Dart'], ['diff', 'Diff'], ['dockerfile', 'Dockerfile'], ['dos', 'Batch'],
    ['elixir', 'Elixir'], ['erlang', 'Erlang'], ['fsharp', 'F#'], ['go', 'Go'], ['gradle', 'Gradle'], ['graphql', 'GraphQL'],
    ['groovy', 'Groovy'], ['haskell', 'Haskell'], ['ini', 'INI / TOML'], ['java', 'Java'], ['javascript', 'JavaScript'],
    ['json', 'JSON'], ['julia', 'Julia'], ['kotlin', 'Kotlin'], ['latex', 'LaTeX'], ['less', 'Less'], ['lua', 'Lua'],
    ['makefile', 'Makefile'], ['markdown', 'Markdown'], ['matlab', 'MATLAB'], ['nginx', 'Nginx'], ['objectivec', 'Objective-C'],
    ['perl', 'Perl'], ['php', 'PHP'], ['powershell', 'PowerShell'], ['properties', 'Properties'], ['protobuf', 'Protobuf'],
    ['python', 'Python'], ['r', 'R'], ['ruby', 'Ruby'], ['rust', 'Rust'], ['scala', 'Scala'], ['scss', 'SCSS'], ['sql', 'SQL'],
    ['swift', 'Swift'], ['typescript', 'TypeScript'], ['vbnet', 'VB.NET'], ['vbscript', 'VBScript'], ['verilog', 'Verilog'],
    ['vhdl', 'VHDL'], ['x86asm', 'x86 組合語言'], ['xml', 'HTML / XML'], ['yaml', 'YAML'],
  ];
  const LANG_NAME = Object.fromEntries(LANGS);

  const BY_EXT = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    json: 'json', jsonc: 'json', json5: 'json', ipynb: 'json', webmanifest: 'json',
    html: 'xml', htm: 'xml', xhtml: 'xml', xml: 'xml', svg: 'xml', vue: 'xml', xaml: 'xml', xsd: 'xml', xsl: 'xml',
    csproj: 'xml', vbproj: 'xml', props: 'xml', targets: 'xml', plist: 'xml', config: 'xml', resx: 'xml', jsp: 'xml', aspx: 'xml', cshtml: 'xml',
    css: 'css', scss: 'scss', sass: 'scss', less: 'less',
    py: 'python', pyw: 'python', pyi: 'python', java: 'java', cs: 'csharp', csx: 'csharp',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', ino: 'cpp',
    go: 'go', rs: 'rust', php: 'php', rb: 'ruby', erb: 'ruby', sql: 'sql', pks: 'sql', pkb: 'sql', prc: 'sql', fnc: 'sql', trg: 'sql',
    sh: 'bash', bash: 'bash', zsh: 'bash', ksh: 'bash', env: 'bash', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
    bat: 'dos', cmd: 'dos', yml: 'yaml', yaml: 'yaml', ini: 'ini', cfg: 'ini', conf: 'ini', toml: 'ini', editorconfig: 'ini',
    properties: 'properties', md: 'markdown', markdown: 'markdown', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
    m: 'objectivec', mm: 'objectivec', dart: 'dart', lua: 'lua', pl: 'perl', pm: 'perl', r: 'r', scala: 'scala', sc: 'scala',
    groovy: 'groovy', gradle: 'gradle', vb: 'vbnet', vbs: 'vbscript', diff: 'diff', patch: 'diff', graphql: 'graphql', gql: 'graphql',
    proto: 'protobuf', cmake: 'cmake', hs: 'haskell', ex: 'elixir', exs: 'elixir', erl: 'erlang', clj: 'clojure', cljs: 'clojure',
    fs: 'fsharp', fsx: 'fsharp', jl: 'julia', tex: 'latex', asm: 'x86asm', s: 'x86asm', v: 'verilog', sv: 'verilog', vhd: 'vhdl', vhdl: 'vhdl',
  };
  const BY_NAME = {
    dockerfile: 'dockerfile', containerfile: 'dockerfile', makefile: 'makefile', gnumakefile: 'makefile', 'cmakelists.txt': 'cmake',
    gemfile: 'ruby', rakefile: 'ruby', jenkinsfile: 'groovy', '.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash',
    '.bash_profile': 'bash', '.env': 'bash', '.gitignore': 'bash', '.npmrc': 'ini', '.gitconfig': 'ini', 'nginx.conf': 'nginx',
  };

  /** 依檔名判斷語言；認不出時為 plaintext */
  function langFor(filename) {
    const name = String(filename || '').split(/[\\/]/).pop().toLowerCase();
    if (BY_NAME[name]) return BY_NAME[name];
    if (/^dockerfile\./.test(name)) return 'dockerfile';
    if (/^\.env\./.test(name)) return 'bash';
    const dot = name.lastIndexOf('.');
    return (dot >= 0 && BY_EXT[name.slice(dot + 1)]) || 'plaintext';
  }

  const SLASH = ['javascript', 'typescript', 'java', 'csharp', 'c', 'cpp', 'go', 'rust', 'php', 'kotlin', 'swift', 'dart', 'scala', 'groovy', 'gradle', 'objectivec', 'fsharp', 'protobuf', 'less', 'scss', 'verilog', 'json'];
  const HASH = ['python', 'bash', 'ruby', 'perl', 'r', 'yaml', 'powershell', 'elixir', 'dockerfile', 'makefile', 'cmake', 'properties', 'julia', 'nginx', 'graphql'];
  const DASH = ['sql', 'lua', 'haskell', 'vhdl'];
  /** 行註解符號（⌘/ 切換註解）；沒有行註解的語言回傳 null */
  function lineComment(lang) {
    if (SLASH.includes(lang)) return '//';
    if (HASH.includes(lang)) return '#';
    if (DASH.includes(lang)) return '--';
    if (lang === 'vbnet' || lang === 'vbscript') return "'";
    if (lang === 'ini' || lang === 'clojure' || lang === 'x86asm') return ';';
    if (lang === 'latex' || lang === 'matlab' || lang === 'erlang') return '%';
    if (lang === 'dos') return 'REM ';
    return null;
  }

  /* ───────────── 文字 ───────────── */

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ESC[c]);

  /**
   * 把 highlight.js 的結果（只含 <span class> 與 </span>）切成每行一段：
   * 跨行的 span（多行註解、字串）在行尾補上結束標籤，下一行開頭再重新開啟，讓每行都是完整的 HTML。
   */
  function splitHtmlLines(html) {
    const lines = [];
    const stack = [];
    let cur = '';
    let last = 0;
    const re = /<span[^>]*>|<\/span>|\n/g;
    let m;
    while ((m = re.exec(html))) {
      cur += html.slice(last, m.index);
      last = re.lastIndex;
      if (m[0] === '\n') {
        lines.push(cur + '</span>'.repeat(stack.length));
        cur = stack.join('');
      } else if (m[0] === '</span>') {
        stack.pop();
        cur += m[0];
      } else {
        stack.push(m[0]);
        cur += m[0];
      }
    }
    lines.push(cur + html.slice(last));
    return lines;
  }

  function cursorInfo(text, pos) {
    const before = text.slice(0, pos);
    const line = (before.match(/\n/g) || []).length + 1;
    return { line, col: pos - before.lastIndexOf('\n') };
  }

  /** 第 line 行（從 1 起算）的開頭位置 */
  function lineStart(text, line) {
    let pos = 0;
    for (let i = 1; i < line; i++) {
      const n = text.indexOf('\n', pos);
      if (n < 0) return pos;
      pos = n + 1;
    }
    return pos;
  }

  /** 選取範圍涵蓋的整行 [from, to)（不含最後的換行）；選取結尾剛好在行首時不含那一行 */
  function lineRange(text, s, e) {
    const end = e > s && text[e - 1] === '\n' ? e - 1 : e;
    const from = text.lastIndexOf('\n', s - 1) + 1;
    let to = text.indexOf('\n', end);
    if (to < 0) to = text.length;
    return [from, to];
  }

  const edit = (from, to, insert, selStart, selEnd = selStart) => ({ from, to, insert, selStart, selEnd });

  /** Tab / Shift+Tab：有跨行選取時整段縮排或取消縮排；否則在游標插入縮排 */
  function indent(text, s, e, unit, outdent) {
    const multi = text.slice(s, e).includes('\n');
    if (!multi && !outdent) {
      if (unit === '\t') return edit(s, e, '\t', s + 1);
      const col = s - (text.lastIndexOf('\n', s - 1) + 1);
      const n = unit.length - (col % unit.length);
      return edit(s, e, ' '.repeat(n), s + n);
    }
    const [from, to] = lineRange(text, s, e);
    const lines = text.slice(from, to).split('\n');
    let firstDelta = 0;
    const out = lines.map((l, i) => {
      if (!outdent) { if (i === 0) firstDelta = unit.length; return l ? unit + l : l; }
      const m = l.match(unit === '\t' ? /^(\t| {1,4})/ : new RegExp(`^( {1,${unit.length}}|\\t)`));
      const cut = m ? m[0].length : 0;
      if (i === 0) firstDelta = -cut;
      return l.slice(cut);
    }).join('\n');
    if (out === text.slice(from, to)) return null;
    const lineStartOfS = text.lastIndexOf('\n', s - 1) + 1;
    const newS = multi ? from : Math.max(lineStartOfS, s + firstDelta);
    return edit(from, to, out, newS, multi ? from + out.length : Math.max(lineStartOfS, e + firstDelta));
  }

  /** Enter：延續上一行的縮排；行尾是 { ( [ : 時多縮一層 */
  function newline(text, s, e, unit) {
    const ls = text.lastIndexOf('\n', s - 1) + 1;
    const line = text.slice(ls, s);
    let ind = (line.match(/^[ \t]*/) || [''])[0];
    const prev = line.trimEnd();
    const next = text[e];
    if (/[{[(]$/.test(prev)) {
      const close = { '{': '}', '[': ']', '(': ')' }[prev.slice(-1)];
      if (next === close) {
        const ins = `\n${ind}${unit}\n${ind}`;
        return edit(s, e, ins, s + 1 + ind.length + unit.length);
      }
      ind += unit;
    } else if (/:$/.test(prev) && /^\s*(if|elif|else|for|while|def|class|try|except|finally|with|case|match)\b/.test(line)) {
      ind += unit;
    }
    return edit(s, e, `\n${ind}`, s + 1 + ind.length);
  }

  /** ⌘/：所有非空白行都已註解時取消註解，否則加上註解 */
  function toggleComment(text, s, e, token) {
    if (!token) return null;
    const [from, to] = lineRange(text, s, e);
    const lines = text.slice(from, to).split('\n');
    const t = token.trimEnd();
    const body = lines.filter((l) => l.trim());
    if (!body.length) return null;
    const commented = body.every((l) => l.trimStart().startsWith(t));
    const minInd = Math.min(...body.map((l) => l.match(/^[ \t]*/)[0].length));
    let delta0 = 0;
    const out = lines.map((l, i) => {
      if (!l.trim()) return l;
      if (commented) {
        const ind = l.match(/^[ \t]*/)[0].length;
        const rest = l.slice(ind + t.length);
        const cut = t.length + (rest.startsWith(' ') ? 1 : 0);
        if (i === 0) delta0 = -cut;
        return l.slice(0, ind) + l.slice(ind + cut);
      }
      if (i === 0) delta0 = token.length + (token.endsWith(' ') ? 0 : 1);
      return `${l.slice(0, minInd)}${token}${token.endsWith(' ') ? '' : ' '}${l.slice(minInd)}`;
    }).join('\n');
    const single = !text.slice(s, e).includes('\n');
    if (single) return edit(from, to, out, Math.max(from, s + delta0), Math.max(from, e + delta0));
    return edit(from, to, out, from, from + out.length);
  }

  /* ───────────── Markdown 格式化（編輯工具列） ───────────── */

  /** 工具列按鈕（依顯示順序）；標題另外用 h1～h6 */
  const MD_TOOLS = [
    ['bold', '粗體'], ['italic', '斜體'], ['strike', '刪除線'], ['code', '行內程式碼'],
    ['ul', '項目清單'], ['ol', '編號清單'], ['task', '待辦清單'], ['quote', '引用'],
    ['link', '連結'], ['image', '圖片'], ['table', '表格'], ['codeblock', '程式碼區塊'],
    ['hr', '水平線'], ['pagebreak', '分頁（PDF 從這裡換頁）'],
  ];
  const MD_INLINE = { bold: '**', italic: '*', strike: '~~', code: '`' };
  const MD_LINE = {
    ul: { re: /^([ \t]*)[-*+] (?!\[[ xX]\] )/, list: true },
    task: { re: /^([ \t]*)[-*+] \[[ xX]\] /, list: true, prefix: '- [ ] ' },
    ol: { re: /^([ \t]*)\d+[.)] /, list: true },
    quote: { re: /^([ \t]*)> ?/ },
  };
  const MD_ANY_LIST = /^([ \t]*)(?:[-*+] \[[ xX]\] |[-*+] |\d+[.)] )/;

  /** 符號是否成立：* 要分辨斜體（1 或 3 個）和粗體（2 或 3 個），其他符號數量夠就算 */
  function mdHasMark(run, mark) {
    if (mark[0] !== '*') return run >= mark.length;
    return mark.length === 1 ? run === 1 || run === 3 : run === 2 || run === 3;
  }
  function mdRunBefore(text, i, ch) { let n = 0; while (i - n > 0 && text[i - n - 1] === ch) n++; return n; }
  function mdRunAfter(text, i, ch) { let n = 0; while (i + n < text.length && text[i + n] === ch) n++; return n; }

  /** 粗體、斜體、刪除線、行內程式碼：已有符號時取消，否則包起來 */
  function mdInline(text, s, e, mark) {
    const L = mark.length;
    const ch = mark[0];
    if (mdHasMark(mdRunBefore(text, s, ch), mark) && mdHasMark(mdRunAfter(text, e, ch), mark)) {
      return edit(s - L, e + L, text.slice(s, e), s - L, e - L);
    }
    // 游標緊貼在結尾符號後面（例如打完 **word** 再按 Ctrl+B）：不再插入一對符號
    if (s === e && mdHasMark(mdRunBefore(text, s, ch), mark)) return null;
    const inner = text.slice(s, e);
    if (inner.length >= 2 * L && mdHasMark(mdRunAfter(inner, 0, ch), mark) && mdHasMark(mdRunBefore(inner, inner.length, ch), mark)) {
      const body = inner.slice(L, -L);
      return edit(s, e, body, s, s + body.length);
    }
    return edit(s, e, mark + inner + mark, s + L, e + L);
  }

  /** 標題、清單、待辦、引用：作用在選取涵蓋的每一行（空白行略過）；全部都有時取消 */
  function mdLines(text, s, e, cmd) {
    const [from, to] = lineRange(text, s, e);
    const lines = text.slice(from, to).split('\n');
    let targets = lines.map((l, i) => i).filter((i) => lines[i].trim());
    if (!targets.length) targets = lines.length === 1 ? [0] : [];
    if (!targets.length) return null;
    const level = /^h[1-6]$/.test(cmd) ? Number(cmd[1]) : 0;
    const spec = level ? { re: new RegExp(`^()#{${level}} `) } : MD_LINE[cmd];
    const all = targets.every((i) => spec.re.test(lines[i]));
    let n = 0;
    let delta0 = 0;
    const out = lines.map((l, i) => {
      if (!targets.includes(i)) return l;
      let next;
      if (all) next = l.replace(spec.re, '$1');
      else if (level) next = `${'#'.repeat(level)} ${l.replace(/^#{1,6} /, '')}`;
      else if (spec.list) {
        const m = l.match(MD_ANY_LIST);
        const ind = m ? m[1] : l.match(/^[ \t]*/)[0];
        const rest = m ? l.slice(m[0].length) : l.slice(ind.length);
        next = ind + (cmd === 'ol' ? `${++n}. ` : spec.prefix || '- ') + rest;
      } else next = `> ${l}`;
      if (i === 0) delta0 = next.length - l.length;
      return next;
    }).join('\n');
    if (lines.length === 1) return edit(from, to, out, Math.max(from, s + delta0), Math.max(from, e + delta0));
    return edit(from, to, out, from, from + out.length);
  }

  /** 表格、水平線、分頁：在新的段落插入；sel 是區塊內要選取的 [起, 迄]，沒有時游標放在區塊後 */
  function mdBlock(text, s, block, sel) {
    const ls = text.lastIndexOf('\n', s - 1) + 1;
    let le = text.indexOf('\n', s);
    if (le < 0) le = text.length;
    const empty = !text.slice(ls, le).trim();
    // 上一行是段落時要多空一行，否則 --- 會把上一行變成標題（setext）、表格會被當成段落的一部分
    const prev = ls > 0 ? text.slice(text.lastIndexOf('\n', ls - 2) + 1, ls - 1) : '';
    const pre = !empty ? '\n\n' : prev.trim() ? '\n' : '';
    const at = empty ? ls : le;
    const insert = `${pre}${block}\n`;
    const base = at + pre.length;
    // 空白行：取代這一行；否則接在行尾
    if (sel) return edit(at, le, insert, base + sel[0], base + sel[1]);
    return edit(at, le, insert, at + insert.length);
  }

  /**
   * 編輯工具列：回傳 edit 物件（from、to 之間換成 insert，之後選取 selStart～selEnd）；不認得的 cmd 回傳 null。
   * cmd：h1～h6、bold、italic、strike、code、ul、ol、task、quote、link、image、table、codeblock、hr、pagebreak
   */
  function mdFormat(text, s, e, cmd) {
    if (MD_INLINE[cmd]) return mdInline(text, s, e, MD_INLINE[cmd]);
    if (MD_LINE[cmd] || /^h[1-6]$/.test(cmd)) return mdLines(text, s, e, cmd);
    if (cmd === 'link' || cmd === 'image') {
      const bang = cmd === 'image' ? '!' : '';
      if (s < e) {
        const sel = text.slice(s, e);
        const insert = `${bang}[${sel}]()`;
        return edit(s, e, insert, s + insert.length - 1);
      }
      const [label, url] = cmd === 'image' ? ['圖片說明', '圖片網址'] : ['連結文字', 'https://'];
      const at = s + bang.length + 1;
      return edit(s, e, `${bang}[${label}](${url})`, at, at + label.length);
    }
    if (cmd === 'codeblock') {
      const [from, to] = lineRange(text, s, e);
      const body = text.slice(from, to);
      return edit(from, to, `\`\`\`\n${body}\n\`\`\``, from + 3);
    }
    if (cmd === 'table') {
      const block = '| 欄位1 | 欄位2 | 欄位3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |';
      return mdBlock(text, s, block, [2, 5]);
    }
    if (cmd === 'hr') return mdBlock(text, s, '---');
    if (cmd === 'pagebreak') return mdBlock(text, s, '<!-- pagebreak -->');
    return null;
  }

  /* ───────────── 差異比對 ───────────── */

  /** 文字 → 行陣列；結尾的換行不另算一行（與 git 相同） */
  function toLines(text) {
    if (!text) return [];
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /**
   * Myers O(ND) 差異：回傳 [{ t: '=', a, b } | { t: '-', a } | { t: '+', b }]（a / b 為行索引）。
   * 先去掉相同的開頭與結尾；差異超過 maxD 時，中間整段視為刪除後新增（避免大檔案耗盡記憶體）。
   */
  function diffLines(a, b, maxD = 2000) {
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length, eb = b.length;
    while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
    const ops = [];
    for (let i = 0; i < s; i++) ops.push({ t: '=', a: i, b: i });
    for (const op of myers(a.slice(s, ea), b.slice(s, eb), maxD)) {
      if (op.t === '=') ops.push({ t: '=', a: op.a + s, b: op.b + s });
      else if (op.t === '-') ops.push({ t: '-', a: op.a + s });
      else ops.push({ t: '+', b: op.b + s });
    }
    for (let i = 0; i < a.length - ea; i++) ops.push({ t: '=', a: ea + i, b: eb + i });
    return ops;
  }

  function myers(A, B, maxD) {
    const N = A.length, M = B.length;
    const replaceAll = () => [...A.map((_, a) => ({ t: '-', a })), ...B.map((_, b) => ({ t: '+', b }))];
    if (!N || !M) return replaceAll();
    // 行轉成整數比較較快
    const ids = new Map();
    const id = (l) => { let v = ids.get(l); if (v === undefined) { v = ids.size; ids.set(l, v); } return v; };
    const a = Int32Array.from(A, id), b = Int32Array.from(B, id);
    const max = N + M;
    const V = new Int32Array(2 * max + 3);
    const off = max + 1;
    const trace = [];
    let D = -1;
    for (let d = 0; d <= Math.min(max, maxD); d++) {
      trace.push(V.slice(off - d - 1, off + d + 2)); // 這一步之前的狀態，k ∈ [-d-1, d+1]
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && a[x] === b[y]) { x++; y++; }
        V[off + k] = x;
        if (x >= N && y >= M) { D = d; break; }
      }
      if (D >= 0) break;
    }
    if (D < 0) return replaceAll();
    const ops = [];
    let x = N, y = M;
    for (let d = D; d > 0; d--) {
      const P = trace[d];
      const get = (k) => P[k + d + 1];
      const k = x - y;
      const prevK = k === -d || (k !== d && get(k - 1) < get(k + 1)) ? k + 1 : k - 1;
      const prevX = get(prevK), prevY = prevX - prevK;
      while (x > prevX && y > prevY) { x--; y--; ops.push({ t: '=', a: x, b: y }); }
      if (x === prevX) { y--; ops.push({ t: '+', b: y }); } else { x--; ops.push({ t: '-', a: x }); }
      x = prevX; y = prevY;
    }
    while (x > 0 && y > 0) { x--; y--; ops.push({ t: '=', a: x, b: y }); }
    return ops.reverse();
  }

  /** 把連續的刪除與新增整理成一組（先刪後增） */
  function blocks(ops) {
    const out = [];
    let i = 0;
    while (i < ops.length) {
      if (ops[i].t === '=') { out.push({ eq: ops[i] }); i++; continue; }
      const del = [], add = [];
      while (i < ops.length && ops[i].t !== '=') { (ops[i].t === '-' ? del : add).push(ops[i]); i++; }
      out.push({ del, add });
    }
    return out;
  }

  /** 並排比對的列：{ kind: 'eq'|'mod'|'del'|'add', a, b }（a / b 為行索引或 null） */
  function sideBySide(ops) {
    const rows = [];
    for (const blk of blocks(ops)) {
      if (blk.eq) { rows.push({ kind: 'eq', a: blk.eq.a, b: blk.eq.b }); continue; }
      const n = Math.max(blk.del.length, blk.add.length);
      for (let i = 0; i < n; i++) {
        const d = blk.del[i], p = blk.add[i];
        rows.push({ kind: d && p ? 'mod' : d ? 'del' : 'add', a: d ? d.a : null, b: p ? p.b : null });
      }
    }
    return rows;
  }

  /** 行內比對的列：{ kind: 'eq'|'del'|'add', a, b } */
  function unified(ops) {
    const rows = [];
    for (const blk of blocks(ops)) {
      if (blk.eq) { rows.push({ kind: 'eq', a: blk.eq.a, b: blk.eq.b }); continue; }
      for (const d of blk.del) rows.push({ kind: 'del', a: d.a, b: null });
      for (const p of blk.add) rows.push({ kind: 'add', a: null, b: p.b });
    }
    return rows;
  }

  /**
   * 摺疊沒有變更的長段落，前後各留 context 行：回傳列與 { kind: 'fold', start, count }（start 為原列索引）。
   * expanded 是已展開的 fold start 集合。
   */
  function fold(rows, context = 3, expanded = new Set()) {
    const out = [];
    let i = 0;
    while (i < rows.length) {
      if (rows[i].kind !== 'eq') { out.push(rows[i]); i++; continue; }
      let j = i;
      while (j < rows.length && rows[j].kind === 'eq') j++;
      const head = i === 0 ? 0 : context;
      const tail = j === rows.length ? 0 : context;
      const hidden = j - i - head - tail;
      if (hidden > 1 && !expanded.has(i + head)) {
        for (let k = i; k < i + head; k++) out.push(rows[k]);
        out.push({ kind: 'fold', start: i + head, count: hidden });
        for (let k = j - tail; k < j; k++) out.push(rows[k]);
      } else {
        for (let k = i; k < j; k++) out.push(rows[k]);
      }
      i = j;
    }
    return out;
  }

  function diffStats(ops) {
    let added = 0, removed = 0;
    for (const o of ops) { if (o.t === '+') added++; else if (o.t === '-') removed++; }
    return { added, removed };
  }

  /** 每一段變更：{ aStart, aLen, bStart, bLen }（與 blocks 的分段相同，順序也相同） */
  function hunks(ops) {
    const out = [];
    let ai = 0, bi = 0, cur = null;
    for (const o of ops) {
      if (o.t === '=') { cur = null; ai = o.a + 1; bi = o.b + 1; continue; }
      if (!cur) { cur = { aStart: ai, aLen: 0, bStart: bi, bLen: 0 }; out.push(cur); }
      if (o.t === '-') { cur.aLen++; ai = o.a + 1; } else { cur.bLen++; bi = o.b + 1; }
    }
    return out;
  }

  /** 把右側（b）的一段變更改回左側（a）的內容，回傳新的 b 行陣列 */
  function revertHunk(a, b, h) {
    return [...b.slice(0, h.bStart), ...a.slice(h.aStart, h.aStart + h.aLen), ...b.slice(h.bStart + h.bLen)];
  }

  const sameHunk = (x, y) => !!x && !!y && x.aStart === y.aStart && x.aLen === y.aLen && x.bStart === y.bStart && x.bLen === y.bLen;

  /* ───────────── 跨檔案搜尋與取代 ───────────── */

  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * 搜尋條件 → RegExp（g、m 旗標；不分大小寫時加 i）。query 是空的回傳 null；規則運算式寫錯會丟出錯誤。
   * word：整個字相符（前後不能是英數字或底線）。
   */
  function searchRegex({ query, regex = false, caseSens = false, word = false } = {}) {
    if (!query) return null;
    let src = regex ? String(query) : escapeRe(query);
    if (word) src = `(?<![\\w])(?:${src})(?![\\w])`;
    return new RegExp(src, caseSens ? 'gm' : 'gim');
  }

  const PREVIEW_BEFORE = 50;
  const PREVIEW_AFTER = 120;

  /**
   * 在文字（換行已統一成 \n）中找出所有符合處：
   *   { line, col（從 1 起算）, start, end（字元位置）, text, before, after, cut（before 前面還有內容）, multi（跨行）, g?, ng? }
   * groups 為 true 時附上擷取群組（取代時展開 $1、$<name> 用）。最多 limit 筆，超過時 truncated。
   */
  function findInText(text, re, { limit = 10000, groups = false } = {}) {
    const matches = [];
    if (!re) return { matches, truncated: false };
    re.lastIndex = 0;
    let line = 0, ls = 0, scan = 0, m, truncated = false;
    while ((m = re.exec(text))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      if (matches.length >= limit) { truncated = true; break; }
      for (let i = text.indexOf('\n', scan); i >= 0 && i < m.index; i = text.indexOf('\n', i + 1)) { line++; ls = i + 1; }
      scan = m.index;
      let le = text.indexOf('\n', m.index);
      if (le < 0) le = text.length;
      const end = m.index + m[0].length;
      const from = Math.max(ls, m.index - PREVIEW_BEFORE);
      const multi = end > le; // 跨行的符合只顯示第一行
      const hit = {
        line: line + 1, col: m.index - ls + 1, start: m.index, end, text: m[0],
        before: text.slice(from, m.index), cut: from > ls,
        after: multi ? '' : text.slice(end, Math.min(le, end + PREVIEW_AFTER)),
        multi,
      };
      if (groups) {
        hit.g = m.slice(1).map((x) => (x === undefined ? null : x));
        if (m.groups) hit.ng = { ...m.groups };
      }
      matches.push(hit);
    }
    return { matches, truncated };
  }

  const isWordCharCode = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

  /**
   * 純字面搜尋（非規則運算式）：輸出格式與 findInText 完全相同（不含擷取群組）。
   * 比 RegExp.exec 快 5×～10×；遇 Unicode 特殊大小寫折疊（長度變化）時回傳 null，讓呼叫端退回 findInText。
   */
  function findLiteralInText(text, { query, caseSens = false, word = false, limit = 10000 } = {}) {
    if (!query) return { matches: [], truncated: false };
    const q = String(query);
    let hay = text;
    let needle = q;
    if (!caseSens) {
      hay = text.toLowerCase();
      needle = q.toLowerCase();
      if (hay.length !== text.length || needle.length !== q.length) return null;
    }
    const qlen = needle.length;
    const tlen = text.length;
    const matches = [];
    let line = 0;
    let ls = 0;
    let scan = 0;
    let pos = 0;
    let truncated = false;
    while (pos <= tlen - qlen) {
      const idx = hay.indexOf(needle, pos);
      if (idx < 0) break;
      const end = idx + qlen;
      if (word) {
        if ((idx > 0 && isWordCharCode(text.charCodeAt(idx - 1)))
          || (end < tlen && isWordCharCode(text.charCodeAt(end)))) {
          pos = idx + 1;
          continue;
        }
      }
      if (matches.length >= limit) { truncated = true; break; }
      for (let i = text.indexOf('\n', scan); i >= 0 && i < idx; i = text.indexOf('\n', i + 1)) { line++; ls = i + 1; }
      scan = idx;
      let le = text.indexOf('\n', idx);
      if (le < 0) le = tlen;
      const from = Math.max(ls, idx - PREVIEW_BEFORE);
      const multi = end > le;
      matches.push({
        line: line + 1, col: idx - ls + 1, start: idx, end,
        text: caseSens ? q : text.slice(idx, end),
        before: text.slice(from, idx), cut: from > ls,
        after: multi ? '' : text.slice(end, Math.min(le, end + PREVIEW_AFTER)),
        multi,
      });
      pos = end;
    }
    return { matches, truncated };
  }

  /**
   * 取代字串：一般模式照原樣；規則運算式模式支援 $1…$99、$<name>、$&（或 $0）、$$，以及 \n、\t、\\。
   */
  function expandReplacement(rep, match, regex) {
    rep = String(rep);
    if (!regex) return rep;
    const g = match.g || [];
    let out = '';
    for (let i = 0; i < rep.length; i++) {
      const c = rep[i];
      const n = rep[i + 1];
      if (c === '\\' && n !== undefined) {
        if (n === 'n') { out += '\n'; i++; continue; }
        if (n === 't') { out += '\t'; i++; continue; }
        if (n === '\\') { out += '\\'; i++; continue; }
      } else if (c === '$' && n !== undefined) {
        if (n === '$') { out += '$'; i++; continue; }
        if (n === '&') { out += match.text; i++; continue; }
        if (n === '<' && match.ng) {
          const e = rep.indexOf('>', i + 2);
          if (e > 0) { const v = match.ng[rep.slice(i + 2, e)]; out += v == null ? '' : v; i = e; continue; }
        }
        if (n >= '0' && n <= '9') {
          const two = rep.slice(i + 1, i + 3);
          if (/^\d\d$/.test(two) && Number(two) >= 1 && Number(two) <= g.length) { out += g[Number(two) - 1] ?? ''; i += 2; continue; }
          const k = Number(n);
          if (k === 0) { out += match.text; i++; continue; }
          if (k <= g.length) { out += g[k - 1] ?? ''; i++; continue; }
        }
      }
      out += c;
    }
    return out;
  }

  /**
   * 套用取代：reps 為 [{ start, end, text, replacement }]。
   * 每一處的原文都必須和 text 相同、彼此不能重疊，否則回傳 null（檔案在搜尋之後被改過）。
   */
  function applyReplacements(text, reps) {
    const list = [...reps].sort((a, b) => a.start - b.start);
    let out = '';
    let pos = 0;
    for (const r of list) {
      if (r.start < pos || r.end < r.start || text.slice(r.start, r.end) !== r.text) return null;
      out += text.slice(pos, r.start) + r.replacement;
      pos = r.end;
    }
    return out + text.slice(pos);
  }

  /** 逗號分隔的清單；大括號裡的逗號不算（*.{js,ts}） */
  function splitList(spec) {
    const out = [];
    let cur = '', depth = 0;
    for (const ch of String(spec || '')) {
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(0, depth - 1);
      if (ch === ',' && !depth) { out.push(cur); cur = ''; } else cur += ch;
    }
    out.push(cur);
    return out.map((s) => s.trim()).filter(Boolean);
  }

  /**
   * 檔案篩選樣式 → RegExp（比對專案相對路徑，分隔字元為 /）：
   *   沒有 / 的樣式比對任何一層名稱：*.js、test、*.min.*
   *   有 / 的樣式從專案根目錄比對：src/、src/**\/*.ts、docs/a.md
   *   支援 *、**、?、{a,b}；比對到資料夾時，裡面的檔案都算
   */
  function globRegex(pattern) {
    let s = String(pattern).trim().replace(/\\/g, '/');
    if (s.startsWith('./')) s = s.slice(2);
    const anchored = s.replace(/\/+$/, '').includes('/') || s.startsWith('/');
    s = s.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!s) return null;
    let re = '';
    let brace = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '*') {
        if (s[i + 1] === '*') {
          if (s[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i++; }
        } else re += '[^/]*';
      } else if (c === '?') re += '[^/]';
      else if (c === '{') { re += '(?:'; brace++; } else if (c === '}' && brace) { re += ')'; brace--; } else if (c === ',' && brace) re += '|';
      else re += escapeRe(c);
    }
    re += ')'.repeat(brace);
    return new RegExp(anchored ? `^${re}(?:/.*)?$` : `(?:^|/)${re}(?:/|$)`, 'i');
  }

  /** 包含／排除樣式 → (rel) => 是否要搜尋 */
  function pathFilter(include, exclude) {
    const inc = splitList(include).map(globRegex).filter(Boolean);
    const exc = splitList(exclude).map(globRegex).filter(Boolean);
    return (rel) => (!inc.length || inc.some((r) => r.test(rel))) && !exc.some((r) => r.test(rel));
  }

  /**
   * 整理搜尋限定資料夾（相對專案根目錄，分隔字元為 /）；空字串代表專案根目錄。
   * 含有 ..（試圖跳出專案）時回傳 null。
   */
  function normalizeSearchDir(dir) {
    const raw = String(dir || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
    if (!raw) return '';
    const parts = raw.split('/').filter((s) => s && s !== '.');
    if (parts.some((s) => s === '..')) return null;
    return parts.join('/');
  }

  /** 整理搜尋層數限制：0 代表不限，1 代表僅單層，2 以上代表最多幾層（上限 99） */
  function normalizeSearchDepth(depth) {
    const n = Number(depth);
    if (!Number.isFinite(n) || n < 1) return 0;
    return Math.min(99, Math.floor(n));
  }

  /** 資料夾與層數限制 → (rel) => 是否在範圍內 */
  function dirDepthFilter(dir, maxDepth) {
    const d = normalizeSearchDir(dir);
    if (d === null) return () => false;
    const depth = normalizeSearchDepth(maxDepth);
    if (!d && !depth) return () => true;
    const prefix = d ? `${d}/` : '';
    return (rel) => {
      const r = String(rel || '').replace(/\\/g, '/');
      if (prefix && !r.startsWith(prefix)) return false;
      const sub = prefix ? r.slice(prefix.length) : r;
      if (!sub) return false;
      if (!depth) return true;
      let slashes = 0;
      for (let i = 0; i < sub.length; i++) if (sub.charCodeAt(i) === 47 && ++slashes >= depth) return false;
      return true;
    };
  }

  /* ───────────── 符號（跳到定義） ───────────── */

  /**
   * 不分析型別，只用各語言的定義寫法（function、class、def、方法簽章…）找出「名稱在哪裡被定義」。
   * 同名的定義可能有很多個，由 rankDefinitions 依 import、同檔案、同資料夾、同語言排序。
   */
  const ID = '[A-Za-z_$][\\w$]*';
  const N = `(${ID})`;
  const JMODS = '(?:(?:public|private|protected|internal|static|final|abstract|synchronized|native|virtual|override|async|sealed|partial|extern|unsafe|new|default|strictfp|transient|volatile|readonly|const|open|inline|suspend|operator|infix|tailrec|data|inner|lateinit|implicit|lazy)\\s+)';
  const JTYPE = '([\\w$.]+(?:<[^;(){}=]*?>)?(?:\\[\\])*\\??)';
  const NOT_NAME = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'do', 'else', 'new', 'throw', 'typeof', 'sizeof', 'using', 'lock', 'with', 'await', 'yield', 'delete', 'in', 'of', 'super', 'this', 'foreach', 'elseif', 'elif', 'until', 'unless']);
  const NOT_TYPE = new Set(['return', 'new', 'else', 'throw', 'await', 'case', 'goto', 'yield', 'if', 'for', 'while', 'switch', 'catch', 'do', 'using', 'lock', 'delete', 'typeof', 'sizeof', 'in', 'of', 'is', 'as', 'echo', 'print', 'not', 'and', 'or', 'instanceof', 'import', 'package', 'export', 'from', 'assert', 'raise', 'with', 'when', 'match', 'var', 'val', 'let', 'const']);

  const MODIFIER = /^(?:public|private|protected|internal)$/;
  const rule = (src, kind, opts = {}) => ({ re: new RegExp(src, opts.ci ? 'gimd' : 'gmd'), kind, type: opts.type });

  const RULES_JS = [
    rule(`^[ \\t]*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?function\\s*\\*?\\s*${N}`, '函式'),
    rule(`\\bclass\\s+${N}`, '類別'),
    rule(`^[ \\t]*(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+${N}\\s*(?::[^=\\n]+)?=`, '變數'),
    rule(`^[ \\t]*(?:export\\s+)?(?:declare\\s+)?(?:abstract\\s+)?(?:interface|type|enum|namespace)\\s+${N}`, '型別'),
    rule(`^[ \\t]*(?:(?:public|private|protected|static|async|get|set|readonly|override|abstract|declare)\\s+)*\\*?\\s*#?${N}\\s*(?:<[^>()\\n]*>)?\\s*\\([^()\\n]*(?:\\([^()\\n]*\\)[^()\\n]*)*\\)\\s*(?::\\s*[^{;=\\n]+)?\\{`, '方法'),
    rule(`^[ \\t]*(?:(?:public|private|protected|static|readonly|override|declare)\\s+)*#?${N}\\s*[?!]?\\s*(?::[^=;\\n]+)?=\\s*(?:async\\s*)?(?:function\\b|\\([^)\\n]*\\)\\s*(?::[^=\\n]+)?=>|${ID}\\s*=>)`, '方法'),
    rule(`^[ \\t]*${N}\\s*:\\s*(?:async\\s*)?(?:function\\b|\\([^)\\n]*\\)\\s*=>)`, '方法'),
    rule(`\\b(?:module\\.)?exports\\.${N}\\s*=(?!=)`, '匯出'),
  ];

  const RULES_JVM = [
    rule(`\\b(?:class|interface|enum|record|struct|object|trait|@interface)\\s+${N}`, '類別'),
    rule(`^[ \\t]*${JMODS}*(?:<[^>\\n]*>\\s+)?${JTYPE}\\s+${N}\\s*\\(`, '方法', { type: 1 }),
    rule(`^[ \\t]*(?:@\\w+(?:\\([^)\\n]*\\))?\\s+)*(?:public|private|protected)\\s+${N}\\s*\\(`, '建構子'),
    rule(`^[ \\t]*(?:@\\w+(?:\\([^)\\n]*\\))?\\s+)*${JMODS}+${JTYPE}\\s+${N}\\s*(?:[=;,]|\\{|=>|$)`, '欄位', { type: 1 }),
    rule(`\\bfun\\s+(?:<[^>\\n]*>\\s*)?(?:${ID}\\.)*${N}\\s*[(<]`, '函式'),
    rule(`^[ \\t]*${JMODS}*(?:val|var)\\s+${N}\\b`, '屬性'),
    rule(`\\bdef\\s+${N}`, '方法'),
    rule(`\\b(?:namespace|delegate\\s+[\\w<>.]+)\\s+${N}`, '型別'),
  ];

  const RULES_C = [
    rule(`^(?:[\\w$:<>,]+[ \\t*&]+)+(?:${ID}::)*~?${N}\\s*\\([^;\\n]*$`, '函式', { type: 'line' }),
    rule(`^[ \\t]*#[ \\t]*define\\s+${N}`, '巨集'),
    rule(`\\b(?:struct|class|union|enum(?:\\s+class)?|namespace)\\s+${N}\\b(?!\\s*;)`, '型別'),
    rule(`\\btypedef\\b[^;{]*?\\b${N}\\s*;`, '型別'),
    rule(`@(?:interface|implementation|protocol)\\s+${N}`, '類別'),
    rule(`^[-+]\\s*\\([^)\\n]*\\)\\s*${N}`, '方法'),
  ];

  const RULES = {
    js: RULES_JS,
    jvm: RULES_JVM,
    cs: RULES_JVM,
    dart: [...RULES_JVM, rule(`\\b(?:mixin|extension|typedef)\\s+${N}`, '型別')],
    c: RULES_C,
    py: [
      rule(`^[ \\t]*(?:async\\s+)?def\\s+${N}`, '函式'),
      rule(`^[ \\t]*class\\s+${N}`, '類別'),
      rule(`^${N}\\s*(?::[^=\\n]+)?=(?!=)`, '變數'),
      rule(`\\bself\\.${N}\\s*(?::[^=\\n]+)?=(?!=)`, '屬性'),
    ],
    go: [
      rule(`^func\\s+(?:\\([^)\\n]*\\)\\s*)?${N}`, '函式'),
      rule(`^[ \\t]*type\\s+${N}`, '型別'),
      rule(`^\\t${N}\\s+(?:struct|interface)\\b`, '型別'),
      rule(`^(?:var|const)\\s+${N}`, '變數'),
    ],
    rs: [
      rule(`\\bfn\\s+${N}`, '函式'),
      rule(`\\b(?:struct|enum|trait|type|mod|union)\\s+${N}`, '型別'),
      rule(`\\b(?:const|static)\\s+(?:mut\\s+)?${N}\\s*:`, '常數'),
      rule(`\\bmacro_rules!\\s*${N}`, '巨集'),
    ],
    php: [
      rule('\\bfunction\\s+&?([A-Za-z_]\\w*)', '函式'),
      rule('\\b(?:class|interface|trait|enum)\\s+([A-Za-z_]\\w*)', '類別'),
      rule('\\b(?:public|private|protected|var)\\s+(?:static\\s+)?(?:readonly\\s+)?(?:\\??[\\w\\\\]+\\s+)?\\$([A-Za-z_]\\w*)', '屬性'),
      rule('\\bconst\\s+([A-Za-z_]\\w*)\\s*=', '常數'),
      rule('\\bdefine\\(\\s*[\'"]([A-Za-z_]\\w*)[\'"]', '常數'),
    ],
    rb: [
      rule('\\bdef\\s+(?:self\\.)?([A-Za-z_]\\w*[?!=]?)', '方法'),
      rule('\\b(?:class|module)\\s+(?:\\w+::)*([A-Z]\\w*)', '類別'),
    ],
    sql: [
      rule('\\b(?:procedure|function|package(?:\\s+body)?|view|table|trigger|type(?:\\s+body)?|sequence|synonym|materialized\\s+view)\\s+(?:(?:"[^"\\n]+"|\\w+)\\.)?"?([A-Za-z_][\\w$#]*)"?', '物件', { ci: true }),
    ],
    sh: [
      rule('^[ \\t]*(?:function\\s+)?([A-Za-z_][\\w-]*)\\s*\\(\\s*\\)', '函式'),
      rule('^[ \\t]*function\\s+([A-Za-z_][\\w-]*)', '函式'),
      rule('^[ \\t]*(?:export\\s+|local\\s+|readonly\\s+|declare\\s+(?:-\\w+\\s+)?)?([A-Za-z_]\\w*)=', '變數'),
    ],
    lua: [
      rule(`\\bfunction\\s+(?:[\\w.]+[.:])?${N}`, '函式'),
      rule(`^[ \\t]*local\\s+${N}\\s*=`, '變數'),
    ],
    swift: [
      rule(`\\bfunc\\s+${N}`, '函式'),
      rule(`\\b(?:class|struct|enum|protocol|extension|actor|typealias)\\s+${N}`, '型別'),
      rule(`^[ \\t]*(?:(?:public|private|fileprivate|internal|open|static|final|lazy|weak|override)\\s+)*(?:let|var)\\s+${N}`, '屬性'),
    ],
    perl: [rule(`\\bsub\\s+${N}`, '函式'), rule('\\bpackage\\s+([\\w:]+)', '套件')],
    ps: [rule('\\bfunction\\s+([\\w-]+)', '函式', { ci: true }), rule(`\\bclass\\s+${N}`, '類別', { ci: true })],
    vb: [rule(`\\b(?:Sub|Function|Property|Class|Module|Structure|Interface|Enum)\\s+${N}`, '定義', { ci: true })],
  };

  /** 語言 → 語言群組（同一群組的檔案可以互相參照） */
  const FAMILY = {
    javascript: 'js', typescript: 'js', java: 'jvm', kotlin: 'jvm', scala: 'jvm', groovy: 'jvm', gradle: 'jvm',
    csharp: 'cs', dart: 'dart', c: 'c', cpp: 'c', objectivec: 'c', python: 'py', go: 'go', rust: 'rs', php: 'php',
    ruby: 'rb', sql: 'sql', bash: 'sh', lua: 'lua', swift: 'swift', perl: 'perl', powershell: 'ps', vbnet: 'vb', vbscript: 'vb',
  };
  const symbolFamily = (lang) => FAMILY[lang] || null;
  /** 名稱不分大小寫的語言 */
  const symbolCaseInsensitive = (lang) => ['sql', 'vb', 'ps'].includes(FAMILY[lang]);

  /** 每行開頭的位置（行號查詢用） */
  function lineStarts(text) {
    const out = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) out.push(i + 1);
    return out;
  }
  function lineOf(starts, pos) {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; }
    return lo;
  }

  /** 第一個型別字是不是關鍵字（return foo(…)、new Foo(…) 不是定義） */
  function badType(type) {
    const first = String(type || '').trim().split(/[\s.<[]/)[0];
    return NOT_TYPE.has(first);
  }

  /**
   * 文字中的定義：[{ name, kind, line, col（從 1 起算）, text（那一行，去掉前後空白，最多 160 字） }]
   * 不支援的語言回傳空陣列。
   */
  function symbolsIn(text, lang) {
    const rules = RULES[FAMILY[lang]];
    if (!rules || !text) return [];
    const starts = lineStarts(text);
    const seen = new Set();
    const out = [];
    for (const r of rules) {
      r.re.lastIndex = 0;
      let m;
      while ((m = r.re.exec(text))) {
        if (m[0] === '') { r.re.lastIndex++; continue; }
        const gi = m.length - 1; // 名稱一律是最後一個群組
        const name = m[gi];
        if (!name || !m.indices[gi]) continue;
        if (NOT_NAME.has(name)) continue;
        if (r.type === 1 && badType(m[1])) continue;
        const kind = r.type === 1 && MODIFIER.test(m[1]) ? '建構子' : r.kind; // public Foo(…)
        if (r.type === 'line' && badType(m[0])) continue;
        const pos = m.indices[gi][0];
        const ln = lineOf(starts, pos);
        const key = `${ln}:${pos}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const le = text.indexOf('\n', starts[ln]);
        const line = text.slice(starts[ln], le < 0 ? text.length : le).trim();
        out.push({ name, kind, line: ln + 1, col: pos - starts[ln] + 1, text: line.length > 160 ? `${line.slice(0, 160)}…` : line });
      }
    }
    return out.sort((a, b) => a.line - b.line || a.col - b.col);
  }

  /** 游標所在的名稱：{ name, start, end }；不在名稱上時回傳 null */
  function wordAt(text, pos, lang) {
    const fam = FAMILY[lang];
    const ch = fam === 'sh' || fam === 'ps' ? /[\w-]/ : fam === 'php' ? /\w/ : /[\w$]/;
    let s = pos, e = pos;
    while (s > 0 && ch.test(text[s - 1])) s--;
    while (e < text.length && ch.test(text[e])) e++;
    if (fam === 'rb' && (text[e] === '?' || text[e] === '!')) e++;
    if (s === e) return null;
    const name = text.slice(s, e);
    if (/^\d/.test(name)) return null;
    return { name, start: s, end: e };
  }

  /** 正規化相對路徑（a/./b/../c → a/c） */
  function joinPath(dir, rel) {
    const parts = (dir ? dir.split('/') : []).concat(rel.split('/'));
    const out = [];
    for (const p of parts) {
      if (!p || p === '.') continue;
      if (p === '..') out.pop(); else out.push(p);
    }
    return out.join('/');
  }

  /**
   * 從目前檔案的 import／require 猜名稱來自哪個檔案：回傳路徑（不含副檔名）陣列。
   *   JS／TS：import { name } from './x'、const { name } = require('./x')（只處理相對路徑）
   *   Python：from a.b import name、from .x import name
   *   Java 類：import a.b.Name;
   */
  function importHints(text, name, lang, fileRel) {
    const fam = FAMILY[lang];
    const dir = fileRel && fileRel.includes('/') ? fileRel.slice(0, fileRel.lastIndexOf('/')) : '';
    const has = (s) => new RegExp(`(^|[^\\w$])${name.replace(/[$]/g, '\\$')}([^\\w$]|$)`).test(s);
    const out = [];
    let m;
    if (fam === 'js') {
      const re = /\bimport\s+([^;]*?)\s+from\s+['"]([^'"]+)['"]|(?:const|let|var)\s+([^=;]+?)=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
      while ((m = re.exec(text))) {
        const names = m[1] || m[3];
        const spec = m[2] || m[4];
        if (spec.startsWith('.') && has(names)) out.push(joinPath(dir, spec).replace(/\.(m?[jt]sx?|cjs|mjs)$/, ''));
      }
    } else if (fam === 'py') {
      const re = /^[ \t]*from\s+(\.*)([\w.]*)\s+import\s+([^\n#]+)/gm;
      while ((m = re.exec(text))) {
        if (!has(m[3])) continue;
        const mod = m[2].split('.').filter(Boolean).join('/');
        if (m[1]) {
          let base = dir;
          for (let i = 1; i < m[1].length; i++) base = base.includes('/') ? base.slice(0, base.lastIndexOf('/')) : '';
          out.push(joinPath(base, mod || '__init__'));
        } else out.push(mod);
      }
    } else if (fam === 'jvm' || fam === 'cs' || fam === 'dart') {
      const re = /^[ \t]*import\s+(?:static\s+)?([\w.]+)\.(\w+)\s*;?/gm;
      while ((m = re.exec(text))) {
        if (m[2] === name) out.push(m[1].split('.').concat(name).join('/'));
        else if (m[1].split('.').pop() === name) out.push(m[1].split('.').join('/')); // import static a.b.Cls.member
      }
    }
    return out;
  }

  const stripExt = (rel) => rel.replace(/\.[^./]+$/, '');

  /**
   * 排序候選的定義（items: [{ rel, line, col, family }]），回傳 [{ ...item, score }]，score 越小越可能：
   *   0 來自 import 的檔案　1 同一個檔案　2 同語言、同資料夾　3 同語言　4 其他語言
   * 游標正好在定義本身時（self）排除那一筆。
   */
  function rankDefinitions(items, { rel, family, hints = [], self = null }) {
    const dir = rel && rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const hinted = (r) => {
      const p = stripExt(r);
      return hints.some((h) => p === h || p.endsWith(`/${h}`) || p === `${h}/index` || p === `${h}/__init__` || p.endsWith(`/${h}/index`));
    };
    return items
      .filter((it) => !(self && it.rel === self.rel && it.line === self.line && it.col <= self.col && self.col <= it.col + it.name.length))
      .map((it) => {
        const itDir = it.rel.includes('/') ? it.rel.slice(0, it.rel.lastIndexOf('/')) : '';
        let score = 4;
        if (hints.length && hinted(it.rel)) score = 0;
        else if (it.rel === rel) score = 1;
        else if (family && it.family === family && itDir === dir) score = 2;
        else if (family && it.family === family) score = 3;
        return { ...it, score };
      })
      .sort((a, b) => a.score - b.score || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0) || a.line - b.line);
  }

  /* ───────────── 快捷鍵 ───────────── */

  /**
   * 組合鍵的字串格式：修飾鍵依 Ctrl、Alt、Shift、Meta 的順序，加上按鍵，例如 'Meta+Shift+F'、'Ctrl+-'、'F12'。
   * 按鍵依實體位置（KeyboardEvent.code）判斷，不受輸入法與 Shift 影響（Shift+- 仍是 '-'）。
   */
  const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
  const CODE_KEY = {
    Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/', Backquote: '`', IntlBackslash: '\\', Space: 'Space', Enter: 'Enter', NumpadEnter: 'Enter',
    Tab: 'Tab', Escape: 'Escape', Backspace: 'Backspace', Delete: 'Delete', Insert: 'Insert', Home: 'Home', End: 'End',
    PageUp: 'PageUp', PageDown: 'PageDown', ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down',
    NumpadAdd: '+', NumpadSubtract: '-', NumpadMultiply: '*', NumpadDivide: '/', NumpadDecimal: '.',
  };
  const MODIFIER_CODES = /^(Shift|Control|Alt|Meta|OS|CapsLock|Fn)(Left|Right)?$/;

  /** KeyboardEvent（或同樣欄位的物件）→ 組合鍵字串；只按修飾鍵或認不出的鍵時回傳 null */
  function comboFromEvent(e) {
    const code = e.code || '';
    if (!code || MODIFIER_CODES.test(code)) return null;
    let key = CODE_KEY[code];
    if (!key) {
      let m;
      if ((m = code.match(/^Key([A-Z])$/))) key = m[1];
      else if ((m = code.match(/^(?:Digit|Numpad)(\d)$/))) key = m[1];
      else if (/^F\d{1,2}$/.test(code)) key = code;
      else return null;
    }
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Meta');
    return [...mods, key].join('+');
  }

  /** 整理成標準順序；'Mod' 代表 macOS 的 Meta、其他平台的 Ctrl */
  function normalizeCombo(combo, mac) {
    const parts = String(combo || '').split('+');
    // 按鍵本身是 '+' 時（例如 'Ctrl++'）
    let key = parts.pop();
    if (key === '' && parts[parts.length - 1] === '') { parts.pop(); key = '+'; }
    const mods = new Set(parts.map((p) => (p === 'Mod' ? (mac ? 'Meta' : 'Ctrl') : p === 'Cmd' ? 'Meta' : p === 'Control' ? 'Ctrl' : p === 'Option' ? 'Alt' : p)));
    return [...MOD_ORDER.filter((m) => mods.has(m)), key].join('+');
  }

  const splitCombo = (combo) => {
    const parts = combo.split('+');
    let key = parts.pop();
    if (key === '' && parts[parts.length - 1] === '') { parts.pop(); key = '+'; }
    return { mods: parts, key };
  };

  const MAC_MOD = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
  const MAC_KEY = { Left: '←', Right: '→', Up: '↑', Down: '↓', Enter: '↩', Escape: 'Esc', Backspace: '⌫', Delete: '⌦', Tab: '⇥', Space: '空白鍵', PageUp: 'PgUp', PageDown: 'PgDn' };
  const WIN_KEY = { Left: '←', Right: '→', Up: '↑', Down: '↓', Escape: 'Esc', Space: '空白鍵', PageUp: 'PgUp', PageDown: 'PgDn', Delete: 'Del' };

  /** 顯示用：macOS ⌃⌥⇧⌘F，其他平台 Ctrl+Shift+F */
  function comboLabel(combo, mac) {
    if (!combo) return '';
    const { mods, key } = splitCombo(combo);
    if (mac) return mods.map((m) => MAC_MOD[m] || m).join('') + (MAC_KEY[key] || key);
    return [...mods, WIN_KEY[key] || key].join('+');
  }

  /**
   * ToolDock 視窗選單與系統使用的組合鍵：按下時選單會先處理，擴充畫面收不到。
   * 對照 ToolDock 的 main.js buildMenu（檔案、編輯、檢視、視窗選單）。
   */
  const RESERVED_MAC = {
    'Meta+W': '關閉分頁', 'Shift+Meta+W': '關閉視窗', 'Meta+Q': '結束 ToolDock', 'Meta+H': '隱藏 ToolDock', 'Alt+Meta+H': '隱藏其他應用程式',
    'Meta+M': '縮到最小', 'Meta+Z': '還原', 'Shift+Meta+Z': '重做', 'Meta+X': '剪下', 'Meta+C': '拷貝', 'Meta+V': '貼上', 'Meta+A': '全選',
    'Shift+Meta+P': '命令面板', 'Shift+Meta+X': '擴充管理', 'Shift+Meta+S': '擴充商店', 'Shift+Meta+L': '生命週期', 'Shift+Meta+U': '輸出面板',
    'Meta+R': '重新載入', 'Alt+Meta+I': '開發者工具', 'Meta+0': '實際大小', 'Meta+=': '放大', 'Shift+Meta+=': '放大', 'Meta+-': '縮小', 'Ctrl+Meta+F': '全螢幕',
  };
  const RESERVED_WIN = {
    'Ctrl+W': '關閉分頁', 'Ctrl+Z': '還原', 'Ctrl+Y': '重做', 'Ctrl+Shift+Z': '重做', 'Ctrl+X': '剪下', 'Ctrl+C': '複製', 'Ctrl+V': '貼上', 'Ctrl+A': '全選',
    'Ctrl+Shift+P': '命令面板', 'Ctrl+Shift+X': '擴充管理', 'Ctrl+Shift+S': '擴充商店', 'Ctrl+Shift+L': '生命週期', 'Ctrl+Shift+U': '輸出面板',
    'Ctrl+R': '重新載入', 'Ctrl+Shift+I': '開發者工具', 'Ctrl+0': '實際大小', 'Ctrl+=': '放大', 'Ctrl+Shift+=': '放大', 'Ctrl+-': '縮小', F11: '全螢幕', 'Alt+F4': '結束',
  };
  const reservedBy = (combo, mac) => (mac ? RESERVED_MAC : RESERVED_WIN)[combo] || null;

  /**
   * 檢查能不能當快捷鍵：回傳 null 表示可以，否則回傳原因。
   * 沒有修飾鍵（或只有 Shift）的一般按鍵會擋住打字，只有 F1–F12 可以單獨使用。
   */
  function comboProblem(combo, mac) {
    if (!combo) return '請按下組合鍵';
    const { mods, key } = splitCombo(combo);
    const fkey = /^F\d{1,2}$/.test(key);
    if (!fkey && !mods.some((m) => m !== 'Shift')) return `單獨的按鍵或只加 ${mac ? '⇧' : 'Shift'} 會影響打字，請加上 ${mac ? '⌘、⌃ 或 ⌥' : 'Ctrl 或 Alt'}，或使用 F1–F12`;
    if (['Tab', 'Escape'].includes(key) && !mods.some((m) => m !== 'Shift')) return 'Tab 與 Esc 是編輯器固定使用的按鍵';
    const r = reservedBy(combo, mac);
    if (r) return `這組按鍵是 ToolDock 選單的「${r}」，按下時選單會先處理，在這裡不會生效`;
    return null;
  }

  /**
   * 合併預設與使用者的設定：commands = [{ id, mac: [...], win: [...] }]，overrides = { id: [組合鍵…] }（空陣列表示不設定）。
   * 回傳 { keys: Map<id, [組合鍵]>, index: Map<組合鍵, id>, conflicts: [[組合鍵, id, id]] }；
   * 同一組按鍵被兩個功能使用時，使用者設定的優先，否則先列的優先。
   */
  function resolveKeymap(commands, overrides, mac) {
    const keys = new Map();
    const index = new Map();
    const conflicts = [];
    const custom = new Set();
    for (const c of commands) {
      const own = overrides && Object.prototype.hasOwnProperty.call(overrides, c.id) && Array.isArray(overrides[c.id]);
      if (own) custom.add(c.id);
      const list = (own ? overrides[c.id] : (mac ? c.mac : c.win) || []).map((k) => normalizeCombo(k, mac));
      keys.set(c.id, [...new Set(list)]);
    }
    const order = [...commands.filter((c) => custom.has(c.id)), ...commands.filter((c) => !custom.has(c.id))];
    for (const c of order) {
      for (const k of keys.get(c.id)) {
        if (index.has(k)) { conflicts.push([k, index.get(k), c.id]); continue; }
        index.set(k, c.id);
      }
    }
    for (const c of commands) keys.set(c.id, keys.get(c.id).filter((k) => index.get(k) === c.id));
    return { keys, index, conflicts, custom };
  }

  /** 和預設相同的設定不必保存 */
  function sameKeys(a, b) {
    return a.length === b.length && a.every((k, i) => k === b[i]);
  }

  /* ───────────── 多游標與列選取 ─────────────
   * 選取以 { a, h, p?, col? } 表示：a 是錨點、h 是游標所在（head），p 為 true 的是主要游標（textarea 原生的選取），
   * col 是上下移動時要回到的欄位。所有函式都不改動傳入的陣列，回傳新的選取。
   */

  const selFrom = (s) => Math.min(s.a, s.h);
  const selTo = (s) => Math.max(s.a, s.h);

  /** 依位置排序，合併重疊的選取（以及落在同一點的游標）；剛好保留一個主要游標 */
  function normalizeSels(sels) {
    const list = sels.map((s) => ({ ...s })).sort((x, y) => selFrom(x) - selFrom(y) || selTo(x) - selTo(y));
    const out = [];
    for (const s of list) {
      const prev = out[out.length - 1];
      const overlap = prev && (selFrom(s) < selTo(prev) || (selFrom(s) === selTo(prev) && (s.a === s.h || prev.a === prev.h)));
      if (!overlap) { out.push(s); continue; }
      const from = selFrom(prev);
      const to = Math.max(selTo(prev), selTo(s));
      const back = prev.h < prev.a; // 保留原本的方向
      out[out.length - 1] = { a: back ? to : from, h: back ? from : to, ...(prev.p || s.p ? { p: true } : {}) };
    }
    let seen = false;
    for (const s of out) { if (s.p && seen) delete s.p; else if (s.p) seen = true; }
    if (out.length && !seen) out[out.length - 1].p = true;
    return out;
  }

  const primaryOf = (sels) => sels.find((s) => s.p) || sels[sels.length - 1];

  /**
   * 對每個選取套用一段編輯：fn(text, from, to, i, sel) 回傳 { from, to, insert, a?, h? }（a、h 是新游標相對於 from 的位移，
   * 省略時游標放在插入文字的後面）或 null（不改這個選取）。編輯範圍和前一個重疊時略過（例如同一行的兩個游標都要取消縮排）。
   * 回傳 { from, to, insert, sels, text }：把原文的 [from, to) 換成 insert 就是結果 text（只要一次 insertText，⌘Z 一次復原）。
   */
  function editSels(text, sels, fn) {
    const list = normalizeSels(sels);
    const parts = [];
    const out = [];
    let last = 0;
    let delta = 0;
    let lo = Infinity;
    let hi = -1;
    list.forEach((s, i) => {
      const r = fn(text, selFrom(s), selTo(s), i, s);
      if (!r || r.from < last) { out.push({ a: s.a + delta, h: s.h + delta, ...(s.p ? { p: true } : {}) }); return; }
      parts.push(text.slice(last, r.from), r.insert);
      const base = r.from + delta;
      const ca = r.a !== undefined ? r.a : r.insert.length;
      const ch = r.h !== undefined ? r.h : ca;
      out.push({ a: base + ca, h: base + ch, ...(s.p ? { p: true } : {}) });
      delta += r.insert.length - (r.to - r.from);
      last = r.to;
      lo = Math.min(lo, r.from);
      hi = Math.max(hi, r.to);
    });
    if (hi < 0) return null;
    parts.push(text.slice(last));
    const next = parts.join('');
    return { from: lo, to: hi, insert: next.slice(lo, hi + delta), sels: normalizeSels(out), text: next };
  }

  /** 每個選取換成 insert；insert 是陣列時第 i 個選取用第 i 個字串（貼上與選取數量相同的多行文字） */
  function insertAtSels(text, sels, insert) {
    return editSels(text, sels, (t, from, to, i) => ({ from, to, insert: Array.isArray(insert) ? (insert[i] === undefined ? '' : insert[i]) : insert }));
  }

  /** 往前（Backspace）或往後（Delete）刪除；word 為 true 時刪到字的邊界 */
  function deleteAtSels(text, sels, forward, word) {
    return editSels(text, sels, (t, from, to) => {
      if (from < to) return { from, to, insert: '' };
      if (forward) {
        if (from >= t.length) return null;
        const end = word ? wordBoundary(t, from, 1) : from + charLen(t, from, 1);
        return { from, to: end, insert: '' };
      }
      if (from <= 0) return null;
      const start = word ? wordBoundary(t, from, -1) : from - charLen(t, from, -1);
      return { from: start, to: from, insert: '' };
    });
  }

  /** Enter：每個游標都延續所在行的縮排 */
  function newlineAtSels(text, sels, unit) {
    return editSels(text, sels, (t, from, to) => {
      const e = newline(t, from, to, unit);
      return { from: e.from, to: e.to, insert: e.insert, a: e.selStart - e.from };
    });
  }

  /** Tab／Shift+Tab：同一行有好幾個游標時只縮排一次 */
  function indentSels(text, sels, unit, outdent) {
    return editSels(text, sels, (t, from, to) => {
      const e = indent(t, from, to, unit, outdent);
      if (!e) return null;
      return { from: e.from, to: e.to, insert: e.insert, a: e.selStart - e.from, h: e.selEnd - e.from };
    });
  }

  /** 從 pos 往 dir（±1）跨過一個字元的長度（surrogate pair 算一個字） */
  function charLen(text, pos, dir) {
    if (dir < 0) return pos >= 2 && /[\uDC00-\uDFFF]/.test(text[pos - 1]) && /[\uD800-\uDBFF]/.test(text[pos - 2]) ? 2 : 1;
    return /[\uD800-\uDBFF]/.test(text[pos] || '') && /[\uDC00-\uDFFF]/.test(text[pos + 1] || '') ? 2 : 1;
  }

  const WORD_CH = /[\p{L}\p{N}_$]/u;
  /** ⌥←／⌥→（Windows 是 Ctrl）：先跳過空白，再跳過同一類的字元；在行首／行尾時跨過換行 */
  function wordBoundary(text, pos, dir) {
    let p = pos;
    const at = (i) => text[dir < 0 ? i - 1 : i];
    const inRange = (i) => (dir < 0 ? i > 0 : i < text.length);
    while (inRange(p) && /[ \t]/.test(at(p))) p += dir;
    if (inRange(p) && at(p) === '\n') return p === pos ? p + dir : p;
    if (!inRange(p)) return p;
    const word = WORD_CH.test(at(p));
    while (inRange(p) && at(p) !== '\n' && !/[ \t]/.test(at(p)) && WORD_CH.test(at(p)) === word) p += dir;
    return p;
  }

  const lineStartAt = (text, pos) => text.lastIndexOf('\n', pos - 1) + 1;
  const lineEndAt = (text, pos) => { const n = text.indexOf('\n', pos); return n < 0 ? text.length : n; };

  /** 顯示欄位：Tab 跳到下一個定位點，全形字算兩欄 */
  const WIDE = /^(?:[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\uD840-\uD87F][\uDC00-\uDFFF])/;
  function visualCol(line, off, tabSize = 4) {
    let col = 0;
    for (let i = 0; i < off && i < line.length; i++) {
      const ch = line[i];
      if (ch === '\t') col += tabSize - (col % tabSize);
      else if (/[\uDC00-\uDFFF]/.test(ch) && i > 0 && /[\uD800-\uDBFF]/.test(line[i - 1])) continue;
      else col += WIDE.test(ch + (line[i + 1] || '')) ? 2 : 1;
    }
    return col;
  }

  /** 顯示欄位 col 對應的字元位置（取最近的字元邊界）；past 表示 col 超出行尾 */
  function offsetAtCol(line, col, tabSize = 4) {
    let c = 0;
    for (let i = 0; i < line.length; i++) {
      const next = visualCol(line, i + 1, tabSize);
      const w = next - c;
      if (w === 0) continue;
      if (c + w / 2 > col) return { off: i, past: false };
      c = next;
    }
    return { off: line.length, past: col > c };
  }

  /** 預設的欄位度量（顯示欄位）；畫面改用像素，讓全形字、比例字型也對齊 */
  const colMetrics = (tabSize = 4) => ({ colOf: (line, off) => visualCol(line, off, tabSize), offAt: (line, col) => offsetAtCol(line, col, tabSize) });

  /** 第 n 行（從 0 起算）的 [開頭, 結尾) */
  function lineBounds(text, n) {
    const s = lineStart(text, n + 1);
    return [s, lineEndAt(text, s)];
  }

  /** pos 在第幾行（從 0 起算） */
  const lineIndexAt = (text, pos) => { let n = 0; for (let i = text.indexOf('\n'); i >= 0 && i < pos; i = text.indexOf('\n', i + 1)) n++; return n; };

  /**
   * 列選取（矩形）：從 (aLine, aCol) 到 (hLine, hCol)，每一行一個選取。col 的單位由 metrics 決定。
   * 有寬度的矩形略過太短的行（行尾在矩形左邊）；寬度為 0 時每一行都放游標（行太短就放在行尾），方便在每行同一欄插入文字。
   * 主要游標在 hLine。
   */
  function columnSels(text, aLine, aCol, hLine, hCol, metrics = colMetrics()) {
    const total = (text.match(/\n/g) || []).length + 1;
    const clampLine = (n) => Math.max(0, Math.min(total - 1, n));
    aLine = clampLine(aLine);
    hLine = clampLine(hLine);
    const minCol = Math.min(aCol, hCol);
    const sels = [];
    const step = hLine >= aLine ? 1 : -1;
    for (let n = aLine; ; n += step) {
      const [s, e] = lineBounds(text, n);
      const line = text.slice(s, e);
      const short = aCol !== hCol && metrics.colOf(line, line.length) <= minCol;
      if (!short || n === hLine) {
        sels.push({ a: s + metrics.offAt(line, aCol).off, h: s + metrics.offAt(line, hCol).off, ...(n === hLine ? { p: true } : {}) });
      }
      if (n === hLine) break;
    }
    return normalizeSels(sels);
  }

  /**
   * 移動所有游標：key 是 Left／Right／Up／Down／Home／End，extend 為 true 時延伸選取，word 為 true 時以字為單位。
   * 上下移動保留目標欄位（sel.col，單位由 metrics 決定）。
   */
  function moveSels(text, sels, key, { extend = false, word = false, metrics = colMetrics() } = {}) {
    const out = sels.map((s) => {
      const empty = s.a === s.h;
      let h = s.h;
      let col;
      if (!extend && !empty && !word && (key === 'Left' || key === 'Right')) {
        h = key === 'Left' ? selFrom(s) : selTo(s);
      } else if (key === 'Left') h = word ? wordBoundary(text, s.h, -1) : Math.max(0, s.h - charLen(text, s.h, -1));
      else if (key === 'Right') h = word ? wordBoundary(text, s.h, 1) : Math.min(text.length, s.h + charLen(text, s.h, 1));
      else if (key === 'Home') {
        const ls = lineStartAt(text, s.h);
        const first = ls + (text.slice(ls, lineEndAt(text, s.h)).match(/^[ \t]*/) || [''])[0].length;
        h = s.h === first ? ls : first;
      } else if (key === 'End') h = lineEndAt(text, s.h);
      else if (key === 'Up' || key === 'Down') {
        const ls = lineStartAt(text, s.h);
        const goal = s.col !== undefined ? s.col : metrics.colOf(text.slice(ls, s.h), s.h - ls);
        col = goal;
        if (key === 'Up') {
          if (ls === 0) h = 0;
          else { const ps = lineStartAt(text, ls - 1); h = ps + metrics.offAt(text.slice(ps, ls - 1), goal).off; }
        } else {
          const le = lineEndAt(text, s.h);
          if (le >= text.length) h = text.length;
          else { const ns = le + 1; h = ns + metrics.offAt(text.slice(ns, lineEndAt(text, ns)), goal).off; }
        }
      }
      return { a: extend ? s.a : h, h, ...(s.p ? { p: true } : {}), ...(col !== undefined ? { col } : {}) };
    });
    // 合併時會丟掉 col：只有沒合併的選取保留
    const merged = normalizeSels(out);
    return merged.map((m) => { const o = out.find((x) => x.a === m.a && x.h === m.h && x.col !== undefined); return o ? { ...m, col: o.col } : m; });
  }

  /** ⌥⌘↑／⌥⌘↓：在最上面（或最下面）的游標的上一行（下一行）同一欄加一個游標，成為主要游標；已到頭時回傳 null */
  function addCaretVertical(text, sels, dir, metrics = colMetrics()) {
    const list = normalizeSels(sels);
    const edge = dir < 0 ? list[0] : list[list.length - 1];
    const src = sels.find((s) => s.a === edge.a && s.h === edge.h && s.col !== undefined);
    const ls = lineStartAt(text, edge.h);
    const col = src ? src.col : metrics.colOf(text.slice(ls, edge.h), edge.h - ls);
    let pos;
    if (dir < 0) {
      if (ls === 0) return null;
      const ps = lineStartAt(text, ls - 1);
      pos = ps + metrics.offAt(text.slice(ps, ls - 1), col).off;
    } else {
      const le = lineEndAt(text, edge.h);
      if (le >= text.length) return null;
      const ns = le + 1;
      pos = ns + metrics.offAt(text.slice(ns, lineEndAt(text, ns)), col).off;
    }
    const out = normalizeSels([...list.map(({ p: _p, ...s }) => s), { a: pos, h: pos, p: true }]);
    return out.map((s) => (s.a === pos && s.h === pos ? { ...s, col } : s));
  }

  const isWordAt = (text, from, to) => !(from > 0 && WORD_CH.test(text[from - 1])) && !(to < text.length && WORD_CH.test(text[to]));

  /**
   * ⌘D：主要游標沒有選取時選取游標所在的字（之後只找整個字相符的）；已有選取時再選下一個相同的文字（到結尾會從頭找）。
   * wordAt(text, pos) 回傳 { start, end } 或 null。回傳 { sels, word }，找不到更多時回傳 null。
   */
  function nextOccurrence(text, sels, { word = false, wordAt: wa } = {}) {
    const list = normalizeSels(sels);
    const p = primaryOf(list);
    if (p.a === p.h) {
      if (list.length > 1) return null;
      const w = wa ? wa(text, p.h) : null;
      if (!w) return null;
      return { sels: [{ a: w.start, h: w.end, p: true }], word: true };
    }
    const needle = text.slice(selFrom(p), selTo(p));
    const taken = (i) => list.some((s) => selFrom(s) < i + needle.length && selTo(s) > i);
    const ok = (i) => !taken(i) && (!word || isWordAt(text, i, i + needle.length));
    let found = -1;
    for (let i = text.indexOf(needle, selTo(p)); i >= 0; i = text.indexOf(needle, i + 1)) if (ok(i)) { found = i; break; }
    if (found < 0) for (let i = text.indexOf(needle); i >= 0 && i < selFrom(p); i = text.indexOf(needle, i + 1)) if (ok(i)) { found = i; break; }
    if (found < 0) return null;
    return { sels: normalizeSels([...list.map(({ p: _p, ...s }) => s), { a: found, h: found + needle.length, p: true }]), word };
  }

  /** ⇧⌘L：選取所有和主要選取相同的文字（或游標所在的字，整個字相符）；最多 limit 個 */
  function allOccurrences(text, sels, { word = false, wordAt: wa, limit = 10000 } = {}) {
    const list = normalizeSels(sels);
    const p = primaryOf(list);
    let from = selFrom(p);
    let to = selTo(p);
    if (from === to) {
      const w = wa ? wa(text, p.h) : null;
      if (!w) return null;
      from = w.start; to = w.end; word = true;
    }
    const needle = text.slice(from, to);
    const out = [];
    for (let i = text.indexOf(needle); i >= 0 && out.length < limit; i = text.indexOf(needle, i + needle.length)) {
      if (!word || isWordAt(text, i, i + needle.length)) out.push({ a: i, h: i + needle.length, ...(i === from ? { p: true } : {}) });
    }
    return out.length ? normalizeSels(out) : null;
  }

  /** 每個選取的文字（依位置排序） */
  const selectedTexts = (text, sels) => normalizeSels(sels).map((s) => text.slice(selFrom(s), selTo(s)));

  /** 插入數字序列：第 i 個游標（依位置排序）插入 start + i * step，pad 為補零後的最小位數 */
  function sequenceAtSels(text, sels, { start = 1, step = 1, pad = 0 } = {}) {
    const nums = normalizeSels(sels).map((_, i) => {
      const n = start + i * step;
      const s = String(Math.abs(n)).padStart(pad, '0');
      return n < 0 ? `-${s}` : s;
    });
    return insertAtSels(text, sels, nums);
  }

  /* ───────────── 分享：CSV／JSON 轉成表格 ───────────── */

  /** 猜分隔字元：第一行（引號外）出現最多的 , \t ; | */
  function guessDelimiter(text) {
    const nl = text.indexOf('\n');
    const head = text.slice(0, nl < 0 ? text.length : nl).replace(/"[^"]*"/g, '');
    let best = ',';
    let max = 0;
    for (const d of [',', '\t', ';', '|']) {
      const n = head.split(d).length - 1;
      if (n > max) { max = n; best = d; }
    }
    return best;
  }

  /** RFC 4180 CSV：支援引號、引號內換行、"" 跳脫、CRLF、BOM；略過結尾的空行 */
  function parseCsv(text, delimiter) {
    const src = String(text).replace(/^﻿/, '');
    const d = delimiter || guessDelimiter(src);
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"') {
          if (src[i + 1] === '"') { cell += '"'; i += 2; continue; }
          quoted = false; i++; continue;
        }
        cell += ch; i++; continue;
      }
      if (ch === '"' && cell === '') { quoted = true; i++; continue; }
      if (ch === d) { row.push(cell); cell = ''; i++; continue; }
      if (ch === '\r' || ch === '\n') {
        row.push(cell); rows.push(row); row = []; cell = '';
        i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      cell += ch; i++;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every((c) => c === '')) rows.pop();
    return { rows, delimiter: d };
  }

  /** 欄位名稱：空白時用「欄位 N」，重複時加上序號 */
  function uniqueNames(names) {
    const used = new Set();
    return names.map((raw, i) => {
      const base = String(raw == null ? '' : raw).trim() || `欄位 ${i + 1}`;
      let n = base;
      for (let k = 2; used.has(n); k++) n = `${base} (${k})`;
      used.add(n);
      return n;
    });
  }

  /** CSV → tooldock.table 的 payload（第一列是標題；值一律是字串，不猜型別，避免 00123、金額失真） */
  function csvToTable(text, delimiter) {
    const { rows } = parseCsv(text, delimiter);
    if (!rows.length) throw new Error('CSV 沒有內容');
    const width = Math.max(...rows.map((r) => r.length));
    const names = uniqueNames(Array.from({ length: width }, (_, i) => rows[0][i]));
    return {
      columns: names.map((name) => ({ name, type: 'string' })),
      rows: rows.slice(1).map((r) => Array.from({ length: width }, (_, i) => (r[i] === undefined ? null : r[i]))),
    };
  }

  const jsonCell = (v) => {
    if (v === undefined || v === null) return null;
    if (typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isInteger(v) && !Number.isSafeInteger(v) ? { type: 'bigint', value: String(v) } : v;
    return { type: 'json', value: v };
  };

  /**
   * JSON → tooldock.table 的 payload；不是表格的形狀時回傳 null。
   * 接受：物件陣列（欄位是所有鍵的聯集，依出現順序）、第一列是標題的二維陣列、或只有一個陣列屬性的物件（例如 { data: [...] }）。
   */
  function jsonToTable(value) {
    let v = value;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const arrays = Object.values(v).filter(Array.isArray);
      if (arrays.length !== 1) return null;
      v = arrays[0];
    }
    if (!Array.isArray(v) || !v.length) return null;
    if (v.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
      const keys = [];
      const seen = new Set();
      for (const r of v) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); keys.push(k); }
      if (!keys.length) return null;
      return { columns: uniqueNames(keys).map((name) => ({ name })), rows: v.map((r) => keys.map((k) => jsonCell(r[k]))) };
    }
    if (v.every(Array.isArray) && v[0].length && v[0].every((c) => typeof c === 'string' || typeof c === 'number')) {
      const width = Math.max(...v.map((r) => r.length));
      const names = uniqueNames(Array.from({ length: width }, (_, i) => v[0][i]));
      return { columns: names.map((name) => ({ name })), rows: v.slice(1).map((r) => Array.from({ length: width }, (_, i) => jsonCell(r[i]))) };
    }
    return null;
  }

  /** 檔案可以怎麼分享：回傳 [{ kind: 'table' | 'text', mime? }]，第一個是建議的方式；不支援的副檔名回傳 [] */
  function shareKinds(filename) {
    const ext = (String(filename || '').split('.').pop() || '').toLowerCase();
    if (ext === 'md' || ext === 'markdown') return [{ kind: 'text', mime: 'text/markdown' }];
    if (ext === 'csv') return [{ kind: 'table' }, { kind: 'text', mime: 'text/csv' }];
    if (ext === 'tsv') return [{ kind: 'table' }, { kind: 'text', mime: 'text/tab-separated-values' }];
    if (ext === 'json') return [{ kind: 'table' }, { kind: 'text', mime: 'application/json' }];
    return [];
  }

  /* ───────────── 圖片分頁 ───────────── */

  /** 以圖片分頁開啟的副檔名（SVG 是文字，以編輯器開啟並可切換預覽） */
  const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'];
  const isImageName = (name) => {
    const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
    return !!m && IMAGE_EXTS.includes(m[1].toLowerCase());
  };

  /* ───────────── PDF 分頁 ───────────── */

  const isPdfName = (name) => /\.pdf$/i.test(String(name || ''));
  const PDF_ZOOMS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8];
  const clampZoom = (s) => Math.max(0.1, Math.min(8, s));

  /**
   * PDF 的顯示倍率：mode 為 'width'（符合寬度）、'page'（符合頁面）或數字（固定倍率）。
   * pageW／pageH 是第一頁的尺寸（pt，已套用旋轉），boxW／boxH 是可用空間（px，已扣掉邊距）。
   */
  function pdfScale(mode, pageW, pageH, boxW, boxH) {
    if (typeof mode === 'number') return clampZoom(mode);
    if (!(pageW > 0) || !(pageH > 0)) return 1;
    const s = mode === 'page' ? Math.min(boxW / pageW, boxH / pageH) : boxW / pageW;
    return clampZoom(s);
  }

  /** 放大（dir 1）／縮小（dir -1）到下一個固定倍率；已在兩端時不變 */
  function pdfZoomStep(cur, dir) {
    const eps = 1e-6;
    const next = dir > 0 ? PDF_ZOOMS.find((z) => z > cur + eps) : [...PDF_ZOOMS].reverse().find((z) => z < cur - eps);
    return next === undefined ? cur : next;
  }

  /**
   * 在各頁文字中找下一個（dir 1）或上一個（dir -1）符合的位置，不分大小寫，找到底會繞回。
   * from：{ page, index }（index -1 表示從該頁開頭找起）。回傳 { page, index, count }，沒有時回傳 null。
   */
  function findInPages(pages, query, from, dir = 1) {
    const q = String(query || '').toLowerCase();
    if (!q) return null;
    const hits = [];
    pages.forEach((text, page) => {
      const s = String(text || '').toLowerCase();
      for (let i = s.indexOf(q); i >= 0; i = s.indexOf(q, i + 1)) hits.push({ page, index: i });
    });
    if (!hits.length) return null;
    const after = (h) => h.page > from.page || (h.page === from.page && h.index > from.index);
    const before = (h) => h.page < from.page || (h.page === from.page && h.index < from.index);
    const hit = dir > 0 ? hits.find(after) || hits[0] : [...hits].reverse().find(before) || hits[hits.length - 1];
    return { ...hit, count: hits.length };
  }

  /* ───────────── 分享專案（git-tool.project） ───────────── */

  /** 程式碼編輯器自己的擴充 id：分享時不列出自己 */
  const SELF_ID = 'code-editor';

  /**
   * 「分享專案…」選單的內容：每個接收端一行（只有一個也列出，讓使用者自己選），接著是本機動作。
   * 回傳 { kind: 'receiver' | 'none' | 'terminal' | 'reveal' | 'copyPath', label, extId? } 或 '-'（分隔線）。
   * local: false 時不加本機動作（檔案樹的右鍵選單本來就有）。
   */
  function shareProjectMenu(receivers, { mac = false, local = true } = {}) {
    const out = [];
    for (const r of receivers || []) {
      if (!r || !r.extId || r.extId === SELF_ID) continue;
      const name = r.name || r.extId;
      const label = `${r.icon ? `${r.icon} ` : ''}${name}${r.title ? `：${r.title}` : ''}`;
      out.push({ kind: 'receiver', extId: r.extId, label });
    }
    if (!out.length) out.push({ kind: 'none', label: '沒有可以接收專案的工具（可以到擴充商店安裝 Git 工具）' });
    if (!local) return out;
    out.push('-',
      { kind: 'terminal', label: '在終端機開啟' },
      { kind: 'reveal', label: mac ? '在 Finder 中顯示' : '在檔案總管中顯示' },
      { kind: 'copyPath', label: '複製專案路徑' });
    return out;
  }

  /** git-tool.project v1 的 payload：file 是相對於 root 的路徑，有檔案時才帶行號 */
  function projectPayload({ name, root, file, line }) {
    const p = { name, path: root };
    if (file) {
      p.file = file;
      if (Number.isInteger(line) && line > 0) p.line = line;
    }
    return p;
  }

  /* ───────────── Java：可以執行的目標 ───────────── */

  /** 把註解、字串、字元換成空白（保留換行與位置），方便找宣告 */
  function blankJava(text) {
    const out = text.split('');
    const n = text.length;
    const blank = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
    let i = 0;
    while (i < n) {
      const c = text[i];
      const d = text[i + 1];
      if (c === '/' && d === '/') { const e = text.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; } else if (c === '/' && d === '*') { const e = text.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; } else if (c === '"' && text.startsWith('"""', i)) { const e = text.indexOf('"""', i + 3); const end = e < 0 ? n : e + 3; blank(i, end); i = end; } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
        blank(i, Math.min(n, j + 1));
        i = j + 1;
      } else i++;
    }
    return out.join('');
  }

  const TEST_ANNOTATIONS = new Set(['Test', 'ParameterizedTest', 'RepeatedTest', 'TestFactory', 'TestTemplate']);
  const NOT_METHOD = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'return', 'new', 'throw', 'super', 'this', 'try', 'else', 'do', 'assert', 'yield']);

  /**
   * Java 原始碼中可以執行的目標（行號列的 ▶）：
   *   main 方法（static void main(String[] args)，以及 Java 25 的 void main()）、
   *   JUnit 測試方法（@Test、@ParameterizedTest…）與含有測試的類別（含 @Nested 內部類別）。
   * @returns {{ line: number, kind: 'main'|'test'|'testClass', className: string, method?: string }[]} line 從 1 起算
   */
  function javaRunTargets(text) {
    const src = blankJava(String(text));
    const starts = [0];
    for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) starts.push(i + 1);
    const lineOf = (pos) => { let lo = 0; let hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= pos) lo = m; else hi = m - 1; } return lo + 1; };
    const pkgM = src.match(/^\s*package\s+([\w.]+)\s*;/m);
    const pkg = pkgM ? `${pkgM[1]}.` : '';
    const stack = []; // { name|null, depth, decl }
    let depth = 0;
    let pendingClass = null;
    let pendingTest = false;
    let declStart = 0; // 目前宣告的開頭（上一個 ; { } 之後）
    const out = [];
    const classes = new Map(); // className → { line, tests }
    const re = /[{};]|@\s*([A-Za-z_$][\w$.]*)|\b(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)|\b([A-Za-z_$][\w$]*)\s*\(/g;
    let m;
    const owner = () => { for (let k = stack.length - 1; k >= 0; k--) if (stack[k].name) return stack[k]; return null; };
    const fullName = () => stack.filter((s) => s.name).map((s) => s.name).join('$');
    while ((m = re.exec(src))) {
      const tok = m[0];
      if (tok === '{') {
        depth++;
        if (pendingClass) { stack.push({ name: pendingClass.name, depth, line: pendingClass.line }); pendingClass = null; } else stack.push({ name: null, depth });
        declStart = re.lastIndex;
      } else if (tok === '}') {
        if (stack.length && stack[stack.length - 1].depth === depth) stack.pop();
        depth = Math.max(0, depth - 1);
        declStart = re.lastIndex;
      } else if (tok === ';') {
        declStart = re.lastIndex;
        pendingTest = false;
      } else if (m[1] !== undefined) {
        const name = m[1].split('.').pop();
        if (TEST_ANNOTATIONS.has(name)) pendingTest = true;
        // 跳過註解的參數 @X(...)，裡面的 { } 不是區塊
        let j = re.lastIndex;
        while (j < src.length && /\s/.test(src[j])) j++;
        if (src[j] === '(') {
          let lvl = 0;
          for (; j < src.length; j++) { if (src[j] === '(') lvl++; else if (src[j] === ')' && --lvl === 0) break; }
          re.lastIndex = j + 1;
        }
        declStart = re.lastIndex; // 宣告的修飾字從註解之後算
      } else if (m[2]) {
        pendingClass = { name: m[3], line: lineOf(m.index) };
        pendingTest = false;
        // record 的元件清單 (…) 不是方法
        if (m[2] === 'record') {
          let j = re.lastIndex;
          while (j < src.length && /\s/.test(src[j])) j++;
          if (src[j] === '<') { let lvl = 0; for (; j < src.length; j++) { if (src[j] === '<') lvl++; else if (src[j] === '>' && --lvl === 0) break; } j++; while (j < src.length && /\s/.test(src[j])) j++; }
          if (src[j] === '(') { let lvl = 0; for (; j < src.length; j++) { if (src[j] === '(') lvl++; else if (src[j] === ')' && --lvl === 0) break; } re.lastIndex = j + 1; }
        }
      } else if (m[4]) {
        const name = m[4];
        const cls = owner();
        const top = stack[stack.length - 1];
        // 只看直接寫在類別本體裡的方法宣告
        if (NOT_METHOD.has(name) || !cls || !top || top !== cls) continue;
        const head = src.slice(declStart, m.index);
        if (/[=.]/.test(head.replace(/<[^<>]*>/g, ''))) continue; // 欄位初始值、方法呼叫
        const className = pkg + fullName();
        if (name === 'main' && /\bvoid\s*$/.test(head)) {
          // 參數：String[] x、String... x、String x[]，或沒有參數（Java 25）
          let j = re.lastIndex;
          let lvl = 1;
          const from = j;
          for (; j < src.length && lvl; j++) { if (src[j] === '(') lvl++; else if (src[j] === ')') lvl--; }
          const params = src.slice(from, j - 1).trim();
          const okParams = !params || /^(final\s+)?(java\.lang\.)?String\s*(\[\s*\]|\.\.\.)\s*[\w$]+$|^(final\s+)?(java\.lang\.)?String\s+[\w$]+\s*\[\s*\]$/.test(params);
          if (okParams && (/\bstatic\b/.test(head) || !params || stack.filter((s) => s.name).length === 1)) {
            out.push({ line: lineOf(m.index), kind: 'main', className });
          }
        } else if (pendingTest) {
          out.push({ line: lineOf(m.index), kind: 'test', className, method: name });
          const c = classes.get(className) || { line: cls.line, tests: 0 };
          c.tests++;
          classes.set(className, c);
        }
        pendingTest = false;
      }
    }
    for (const [className, c] of classes) out.push({ line: c.line, kind: 'testClass', className });
    return out.sort((a, b) => a.line - b.line || (a.kind === 'testClass' ? -1 : 1));
  }

  /* ───────────── 程式碼導覽：字詞索引、大綱、呼叫者 ───────────── */

  /**
   * 字詞（索引用）：連續的 [A-Za-z0-9_]，與搜尋「整個字相符」的 \w 相同。
   * 非 ASCII 字元一律當作分隔字元，所以小寫轉換不會改變長度，不分大小寫的比對也和 RegExp 的 i 一致。
   */
  const WORD_RUN = /[A-Za-z0-9_]+/g;
  const MAX_WORDS = 60000;

  /**
   * 檔案內容 → 字詞袋：'\n' + 不重複的小寫字詞（以 \n 分隔）+ '\n'。
   * 用 blob.includes('\nfoo\n') 判斷檔案有沒有 foo 這個字（字首、字尾、子字串分別少掉一邊或兩邊的 \n）。
   * 字詞太多（產生出來的檔案）時回傳 null，表示「不知道」，搜尋時一律讀檔。
   */
  function wordBlob(text) {
    const set = new Set();
    WORD_RUN.lastIndex = 0;
    let m;
    while ((m = WORD_RUN.exec(text))) {
      set.add(m[0].toLowerCase());
      if (set.size > MAX_WORDS) return null;
    }
    return set.size ? `\n${[...set].join('\n')}\n` : '\n';
  }

  /**
   * 搜尋條件 → 字詞袋必須包含的字串（全部都要有）；不能用索引篩選時回傳 null（規則運算式、沒有英數字）。
   * 正確性：查詢字串中的每一段英數字，在檔案裡一定落在同一個字詞內；
   *   左右兩邊在查詢裡是分隔字元（或整個字相符）時，檔案裡那一邊也一定是字詞的邊界。
   */
  function wordNeedles({ query, regex = false, word = false } = {}) {
    if (regex || !query) return null;
    const q = String(query);
    const out = [];
    WORD_RUN.lastIndex = 0;
    let m;
    while ((m = WORD_RUN.exec(q))) {
      const s = m.index;
      const e = s + m[0].length;
      out.push(`${s > 0 || word ? '\n' : ''}${m[0].toLowerCase()}${e < q.length || word ? '\n' : ''}`);
    }
    if (!out.length) return null;
    // 越長越能排除檔案，先比對
    return out.sort((a, b) => b.length - a.length);
  }

  /** 字詞袋是否可能含有符合的內容（blob 為 null／undefined 表示不知道，一律回傳 true） */
  const blobMayMatch = (blob, needles) => blob == null || !needles || needles.every((n) => blob.includes(n));

  const BRACE_FAMILIES = new Set(['js', 'jvm', 'cs', 'c', 'go', 'rs', 'php', 'swift', 'dart']);
  const HASH_COMMENT = new Set(['py', 'rb', 'sh', 'perl', 'ps']);
  const FUNC_KINDS = new Set(['函式', '方法', '建構子']);
  const TYPE_KINDS = new Set(['類別', '型別']);

  /**
   * 把註解與字串換成空白（保留換行與位置），之後的分析不會被註解、字串裡的文字騙到。
   * 支援 // 與 /* *\/（大括號語言）、#（Python、Ruby、shell…）、-- （SQL、Lua）、各種引號與 Python 的三引號、JS 的 `樣板字串`。
   */
  function blankCode(text, lang) {
    const fam = FAMILY[lang];
    const src = String(text);
    const n = src.length;
    const parts = [];
    let from = 0;
    const blank = (a, b) => {
      parts.push(src.slice(from, a));
      parts.push(src.slice(a, b).replace(/[^\n]/g, ' '));
      from = b;
    };
    const slash = BRACE_FAMILIES.has(fam);
    const hash = HASH_COMMENT.has(fam) || (fam === 'php');
    const dash = fam === 'sql' || fam === 'lua';
    let i = 0;
    while (i < n) {
      const c = src[i];
      const d = src[i + 1];
      if (slash && c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
      if ((slash || fam === 'sql') && c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
      if (hash && c === '#' && !(fam === 'sh' && i > 0 && /[\w$]/.test(src[i - 1]))) { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
      if (dash && c === '-' && d === '-') { const e = src.indexOf('\n', i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
      if (c === '"' || c === "'" || (c === '`' && (fam === 'js' || fam === 'go'))) {
        const triple = (fam === 'py' || fam === 'jvm' || fam === 'swift' || fam === 'dart') && src.startsWith(c + c + c, i);
        if (triple) { const e = src.indexOf(c + c + c, i + 3); const end = e < 0 ? n : e + 3; blank(i, end); i = end; continue; }
        // Rust 的生命週期 'a、泛型 <'a> 不是字元
        if (c === "'" && fam === 'rs' && !(src[i + 2] === "'" || (d === '\\'))) { i++; continue; }
        const multi = c === '`';
        let j = i + 1;
        while (j < n && src[j] !== c && (multi || src[j] !== '\n')) j += src[j] === '\\' ? 2 : 1;
        const end = Math.min(n, j + 1);
        blank(i, end);
        i = end;
        continue;
      }
      i++;
    }
    parts.push(src.slice(from));
    return parts.join('');
  }

  /** 從 at 開始找名稱之後的本體範圍 [start, end)：大括號語言找 { … }（遇到 ; 表示沒有本體） */
  function braceBody(b, at) {
    const n = b.length;
    const lim = Math.min(n, at + 4000);
    let paren = 0;
    for (let i = at; i < lim; i++) {
      const c = b[i];
      if (c === '(' || c === '[') paren++;
      else if (c === ')' || c === ']') paren = Math.max(0, paren - 1);
      else if (paren === 0 && c === ';') return [at, i + 1];
      else if (paren === 0 && c === '{') {
        let depth = 0;
        for (let j = i; j < n; j++) {
          if (b[j] === '{') depth++;
          else if (b[j] === '}' && --depth === 0) return [at, j + 1];
        }
        return [at, n];
      }
    }
    const e = b.indexOf('\n', at);
    return [at, e < 0 ? n : e];
  }

  /** Python 等以縮排表示區塊：從定義那一行之後，到下一個縮排不比它深的非空白行 */
  function indentBody(b, starts, line0) {
    const n = b.length;
    const lineText = (k) => b.slice(starts[k], k + 1 < starts.length ? starts[k + 1] - 1 : n);
    const ind = (s) => s.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
    const base = ind(lineText(line0));
    let k = line0 + 1;
    // 定義跨多行（參數換行）：先跳到結尾的冒號那一行
    while (k < starts.length && !/:\s*$/.test(lineText(k - 1)) && k - line0 < 20) k++;
    let last = k - 1;
    for (; k < starts.length; k++) {
      const t = lineText(k);
      if (!t.trim()) continue;
      if (ind(t) <= base) break;
      last = k;
    }
    return [starts[line0], last + 1 < starts.length ? starts[last + 1] - 1 : n];
  }

  /**
   * 檔案大綱：symbolsIn 的結果再加上
   *   owner（所在的類別／型別名稱，最內層）、start／end（定義的範圍，找呼叫者時用來判斷呼叫點在哪個函式裡）。
   * @returns {{ name, kind, line, col, text, owner, start, end }[]}
   */
  function outline(text, lang) {
    const syms = symbolsIn(text, lang);
    if (!syms.length) return [];
    const fam = FAMILY[lang];
    const src = String(text);
    const b = blankCode(src, lang);
    const starts = lineStarts(src);
    const out = syms.map((s) => {
      const pos = starts[s.line - 1] + s.col - 1;
      let range;
      if (BRACE_FAMILIES.has(fam) && (FUNC_KINDS.has(s.kind) || TYPE_KINDS.has(s.kind))) range = braceBody(b, pos + s.name.length);
      else if ((fam === 'py' || fam === 'rb' || fam === 'lua') && (FUNC_KINDS.has(s.kind) || TYPE_KINDS.has(s.kind))) range = indentBody(b, starts, s.line - 1);
      else { const e = b.indexOf('\n', pos); range = [pos, e < 0 ? b.length : e]; }
      return { ...s, owner: '', start: pos, end: range[1] };
    });
    // 沒有大括號／縮排資訊的語言（Ruby、Lua 用 end 結尾）：函式到下一個函式或類別之前
    if (!BRACE_FAMILIES.has(fam) && fam !== 'py') {
      const heads = out.filter((s) => FUNC_KINDS.has(s.kind) || TYPE_KINDS.has(s.kind));
      for (let k = 0; k < heads.length; k++) {
        if (FUNC_KINDS.has(heads[k].kind)) heads[k].end = Math.max(heads[k].end, k + 1 < heads.length ? heads[k + 1].start - 1 : src.length);
      }
    }
    const types = out.filter((s) => TYPE_KINDS.has(s.kind));
    for (const s of out) {
      let best = null;
      for (const t of types) {
        if (t === s || t.start > s.start || t.end < s.end) continue;
        if (!best || t.start >= best.start) best = t;
      }
      if (best) s.owner = best.name;
    }
    return out;
  }

  /** 位置所在的最內層函式（大綱中的函式、方法、建構子），找不到時回傳最內層的類別或 null */
  function enclosingAt(items, pos) {
    let fn = null;
    let ty = null;
    for (const s of items) {
      if (s.start > pos || s.end < pos) continue;
      if (FUNC_KINDS.has(s.kind)) { if (!fn || s.start >= fn.start) fn = s; } else if (TYPE_KINDS.has(s.kind)) { if (!ty || s.start >= ty.start) ty = s; }
    }
    return fn || ty;
  }

  /**
   * 呼叫 name 的地方：name(…)、name<T>(…)、new Name(…)、Java／Kotlin 的 ::name 方法參照。
   * 跳過註解、字串與定義本身。每一處附上所在的函式（caller）。
   * @returns {{ line, col, start, text, caller: { name, kind, line, col, owner } | null }[]}
   */
  function callSitesIn(text, lang, name, { ci = false, items = null } = {}) {
    if (!name || !/^[A-Za-z_$][\w$-]*$/.test(name)) return [];
    const src = String(text);
    const b = blankCode(src, lang);
    const fam = FAMILY[lang];
    const esc = name.replace(/[$]/g, '\\$');
    const ref = fam === 'jvm' || fam === 'cs' ? `|::\\s*(${esc})(?![\\w$])` : '';
    const re = new RegExp(`(?<![\\w$])(${esc})\\s*(?:<[^<>()\\n;]*(?:<[^<>()\\n;]*>[^<>()\\n;]*)*>\\s*)?(?:\\?\\.)?\\(${ref}`, ci ? 'gi' : 'g');
    const list = items || outline(src, lang);
    const defs = new Set(list.map((s) => s.start));
    const starts = lineStarts(src);
    const out = [];
    let m;
    while ((m = re.exec(b))) {
      const pos = m.index + (m[1] !== undefined ? 0 : m[0].indexOf(m[2]));
      if (defs.has(pos)) continue;
      // def foo(、function foo(、fun foo(、func foo( 是定義（symbolsIn 沒抓到的寫法）
      const before = b.slice(Math.max(0, pos - 12), pos);
      if (/\b(?:def|function|fun|func|fn|sub)\s+$/.test(before)) continue;
      const ln = lineOf(starts, pos);
      const le = src.indexOf('\n', starts[ln]);
      const line = src.slice(starts[ln], le < 0 ? src.length : le).trim();
      const c = enclosingAt(list, pos);
      out.push({
        line: ln + 1, col: pos - starts[ln] + 1, start: pos,
        text: line.length > 160 ? `${line.slice(0, 160)}…` : line,
        caller: c ? { name: c.name, kind: c.kind, line: c.line, col: c.col, owner: c.owner } : null,
      });
      if (out.length >= 2000) break;
    }
    return out;
  }

  /** 呼叫點依所在函式分組：[{ caller, calls: [{ line, col, text }] }]，在檔案最上層的呼叫 caller 為 null */
  function groupCalls(sites) {
    const map = new Map();
    for (const s of sites) {
      const key = s.caller ? `${s.caller.line}:${s.caller.col}` : '-';
      let g = map.get(key);
      if (!g) { g = { caller: s.caller, calls: [] }; map.set(key, g); }
      g.calls.push({ line: s.line, col: s.col, text: s.text });
    }
    return [...map.values()];
  }

  /**
   * 符號名稱的模糊比對分數（越大越好；不符合回傳 -1）：
   *   完全相同 1000、字首 800、駝峰字首（gU → getUser）600、子字串 400、依序出現的字母 100 以下。
   * 大小寫完全相符再加分。
   */
  function fuzzyScore(name, query) {
    if (!query) return 1;
    const n = String(name);
    const q = String(query);
    const nl = n.toLowerCase();
    const ql = q.toLowerCase();
    const bonus = n.includes(q) ? 50 : 0;
    if (nl === ql) return 1000 + bonus;
    if (nl.startsWith(ql)) return 800 + bonus - Math.min(100, n.length - q.length);
    // 駝峰／底線的字首
    const caps = n.replace(/^[_$]+/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_$]+/g, ' ').split(' ').filter(Boolean).map((w) => w[0].toLowerCase()).join('');
    if (caps.startsWith(ql)) return 600 + bonus - Math.min(100, caps.length - ql.length);
    const at = nl.indexOf(ql);
    if (at >= 0) return 400 + bonus - Math.min(100, at);
    let j = 0;
    let gaps = 0;
    for (let i = 0; i < nl.length && j < ql.length; i++) {
      if (nl[i] === ql[j]) j++; else if (j > 0) gaps++;
    }
    return j === ql.length ? Math.max(1, 100 - gaps) : -1;
  }

  /**
   * 符號搜尋的查詢：'Cls.meth'、'Cls#meth'、'Cls::meth' → { owner: 'Cls', name: 'meth' }；
   * 'Cls.' → 列出 Cls 的所有成員；其他 → { owner: null, name }
   */
  function parseSymbolQuery(q) {
    const s = String(q || '').trim();
    const m = s.match(/^([\w$]+)\s*(?:\.|#|::)\s*([\w$]*)$/);
    if (m) return { owner: m[1], name: m[2] };
    return { owner: null, name: s };
  }

  /** 符號是否符合查詢，回傳分數（-1 不符合）；s = { name, owner } */
  function symbolScore(s, pq) {
    if (pq.owner) {
      if (!s.owner) return -1;
      const o = fuzzyScore(s.owner, pq.owner);
      if (o < 600) return -1; // 類別名稱要相同、字首或駝峰字首
      const nm = pq.name ? fuzzyScore(s.name, pq.name) : 500;
      return nm < 0 ? -1 : nm + o / 10;
    }
    return fuzzyScore(s.name, pq.name);
  }

  return {
    MD_TOOLS, mdFormat, javaRunTargets,
    wordBlob, wordNeedles, blobMayMatch, blankCode, outline, enclosingAt, callSitesIn, groupCalls, fuzzyScore, parseSymbolQuery, symbolScore,
    shareProjectMenu, projectPayload, IMAGE_EXTS, isImageName, isPdfName, PDF_ZOOMS, pdfScale, pdfZoomStep, findInPages,
    LANGS, LANG_NAME, langFor, lineComment, escapeHtml, splitHtmlLines, cursorInfo, lineStart, lineRange,
    indent, newline, toggleComment, toLines, diffLines, sideBySide, unified, fold, diffStats,
    hunks, revertHunk, sameHunk,
    searchRegex, findInText, findLiteralInText, expandReplacement, applyReplacements, splitList, globRegex, pathFilter,
    normalizeSearchDir, normalizeSearchDepth, dirDepthFilter,
    symbolsIn, symbolFamily, symbolCaseInsensitive, wordAt, importHints, rankDefinitions, joinPath,
    comboFromEvent, normalizeCombo, comboLabel, comboProblem, reservedBy, resolveKeymap, sameKeys,
    selFrom, selTo, normalizeSels, primaryOf, editSels, insertAtSels, deleteAtSels, newlineAtSels, indentSels,
    wordBoundary, visualCol, offsetAtCol, colMetrics, lineBounds, lineIndexAt, columnSels, moveSels, addCaretVertical,
    nextOccurrence, allOccurrences, selectedTexts, sequenceAtSels,
    guessDelimiter, parseCsv, csvToTable, jsonToTable, shareKinds,
  };
}));
