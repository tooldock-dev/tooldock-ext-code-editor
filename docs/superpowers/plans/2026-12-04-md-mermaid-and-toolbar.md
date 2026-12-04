# Markdown：mermaid 預覽與編輯工具列 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Markdown 預覽把 ```` ```mermaid ```` 畫成圖；編輯 `.md` 時在分頁列下方提供插入語法的工具列與 Ctrl/⌘+B、I 快捷鍵。

**Architecture:** 工具列的文字變換是 `ui/code-core.js` 的純函式 `mdFormat`（Node 可測），畫面用既有的 `applyEdit` 套用（可復原）。mermaid 由 `ui/md-render.js` 輸出佔位 `<div class="mermaid-src">`，`ui/app.js` 的 `renderMd` 在有佔位時才載入 `ui/vendor/mermaid.min.js` 並逐一畫成 SVG。

**Tech Stack:** 原生 JS（無框架）、markdown-it 14、mermaid 12（瀏覽器 UMD）、node:test。

**Spec:** `docs/design/2026-12-04-md-mermaid-and-toolbar.md`

## Global Constraints

- 不從網路載入任何資源；mermaid 放在 `ui/vendor/`，由 `npm run vendor` 從 node_modules 複製（打包工具排除任何一層的 `dist/`）。
- `mermaid`、`markdown-it` 都是 devDependencies；正式打包只帶 `ui/vendor` 的檔案。
- mermaid 設定：`startOnLoad: false`、`securityLevel: 'strict'`；主題 `dark`／`default` 依 `--bg` 亮度。
- 工具列只在作用中分頁是 Markdown（`mdKind(t) === 'md'`）且模式為 edit／split 時顯示；唯讀時按鈕停用。
- 每個工具列動作只呼叫一次 `applyEdit`（一次復原）。多游標時 `applyEdit` 已會 `exitMulti()`，只作用在主要選取。
- 快捷鍵：`mdBold` Mod+B、`mdItalic` Mod+I，群組「Markdown」，`editor: true`；非 Markdown 分頁時不攔截按鍵。
- 分頁語法沿用 `<!-- pagebreak -->`。
- 所有介面文字、註解用繁體中文。

## Review Focus

- 選取整行時連同結尾換行一起選（三擊選行）→ 行首樣式不應作用到下一行（空的那一行）。（Task 1 測試 `行首樣式：選取包含結尾換行時不動到下一行`）
- 選取的文字在 `**…**` 內側（只選 `word`，兩側有 `**`）→ 再按粗體應取消，而不是變成 `****word****`。（Task 1 測試 `行內樣式：選取在符號內側時取消`）
- 粗體與斜體共用 `*`：對 `**word**` 按斜體應變成 `***word***`，不是誤判成已斜體而取消。（Task 1 測試 `斜體不會把粗體誤判成斜體`）
- mermaid 原始碼含 `<script>` 或 HTML → 佔位 div 中必須是跳脫後的文字。（Task 3 測試 `mermaid 區塊：原始碼跳脫`）
- 兩個分頁同時預覽 mermaid、或同一份文件有多張圖 → render id 不衝突，每張圖各自出現。（Task 3 手動驗證步驟）

---

### Task 1: code-core 的 Markdown 格式化純函式

**Files:**
- Modify: `ui/code-core.js`（新增區段「Markdown 格式化」，加入匯出清單）
- Test: `test/md-format.test.js`（新檔）

**Interfaces:**
- Consumes: code-core 既有的 `edit(from, to, insert, selStart, selEnd)` 物件格式、`lineRange(text, s, e)`。
- Produces: `mdFormat(text: string, s: number, e: number, cmd: string) => { from, to, insert, selStart, selEnd } | null`
  - `cmd`：`'h1'…'h6' | 'bold' | 'italic' | 'strike' | 'code' | 'ul' | 'ol' | 'task' | 'quote' | 'link' | 'image' | 'table' | 'codeblock' | 'hr' | 'pagebreak'`
  - 不認得的 cmd 回傳 `null`。
  - 匯出常數 `MD_TOOLS`：`[[cmd, 標題文字], …]` 依工具列順序（標題下拉不在其中，另用 h1–h6），供 app.js 產生按鈕與快捷鍵清單。

- [ ] **Step 1: 寫失敗的測試** `test/md-format.test.js`，以 helper `run(text, cmd)` 讀取 text 中的 `|`（游標）或 `[`…`]`（選取）標記、套用 edit 後回傳帶標記的結果字串。案例（輸入 → 輸出）：
  - 行內：`a [word] b`, bold → `a **[word]** b`；`a | b`, bold → `a **|** b`；`a **[word]** b`, bold → `a [word] b`（行內樣式：選取在符號內側時取消）；`a [**word**] b`, bold → `a [word] b`
  - `[**word**]`, italic → `[***word***]`（斜體不會把粗體誤判成斜體）；strike 用 `~~`；code 用 `` ` ``
  - 行首：`[a\nb]`, ul → `[- a\n- b]`；再按一次 → 取消；`[a\nb]`, ol → `[1. a\n2. b]`；task → `- [ ] `；quote → `> `
  - 標題：`## |x`, h3 → `### |x`；`### |x`, h3 → `|x`（同層級取消）
  - 行首樣式：選取包含結尾換行時不動到下一行：`[a\n]b`, ul → `[- a\n]b`
  - 空白行在多行選取中保持不變：`[a\n\nb]`, ul → `[- a\n\n- b]`
  - link：`[文字]` → `[文字](|)`（游標在網址）；`|` → `[[連結文字]](url)` 選取「連結文字」；image 同理用 `![…]`
  - codeblock：`|`（空行）→ ```` ```|\n\n``` ````；有選取多行時包住並游標停在語言位置
  - table：在行中間時先換新行再插入 3 欄 2 列範本
  - hr：`abc|` → `abc\n\n---\n|`；pagebreak 同理插入 `<!-- pagebreak -->`
  - 不認得的 cmd → `null`

- [ ] **Step 2: 執行確認失敗**
  Run: `node --test test/md-format.test.js`
  Expected: FAIL（`C.mdFormat is not a function`）

- [ ] **Step 3: 實作 `mdFormat` 與 `MD_TOOLS`**（`ui/code-core.js`）。行內樣式先檢查選取兩側、再檢查選取本身首尾是否為符號；斜體判斷時符號數需恰為 1 或 3（避免把 `**` 當成 `*`）。行首樣式用 `lineRange`，若 `e > s` 且 `text[e-1] === '\n'` 先把 `e` 退一格。

- [ ] **Step 4: 執行確認通過**
  Run: `node --test test/md-format.test.js test/core.test.js`
  Expected: 全部 PASS

- [ ] **Step 5: Commit**
  ```bash
  git add ui/code-core.js test/md-format.test.js
  git commit -m "程式碼編輯器：Markdown 格式化純函式（粗體、清單、標題、連結、表格…）"
  ```

### Task 2: 編輯工具列與快捷鍵

**Files:**
- Modify: `ui/index.html`（`#tabRow` 之後加 `<div id="mdTools" hidden></div>`）
- Modify: `ui/app.js`（`updateMdBar` 一併更新工具列；KEY_COMMANDS 加 Markdown 群組；`renderMdTools()`、`mdFormatAtCaret(cmd)`）
- Modify: `ui/markdown.css`（`#mdTools` 樣式）
- Test: `test/handlers.test.js` 既有測試需仍通過

**Interfaces:**
- Consumes: `C.mdFormat`、`C.MD_TOOLS`（Task 1）；既有 `applyEdit(view, edit)`、`codeTab()`、`mdKind(t)`、`mdMode(t)`、`updateMdBar()`、KEY_COMMANDS 的 `{ id, group, title, mac, win, editor, run }`。
- Produces: `mdFormatAtCaret(cmd: string): void`；KEY_COMMANDS 的 id `mdBold`、`mdItalic` 與其餘 `md<Cmd>`（無預設鍵）。

- [ ] **Step 1: 加 `mdFormatAtCaret(cmd)`**：沒有 codeTab、不是 Markdown、唯讀或預覽模式時不動作（預覽模式提示「請切換到編輯或分割模式」）；否則 `applyEdit(t.view, C.mdFormat(ta.value, ta.selectionStart, ta.selectionEnd, cmd))`。

- [ ] **Step 2: 工具列**：`renderMdTools()` 依 `C.MD_TOOLS` 產生按鈕（`data-md-cmd`，title 附快捷鍵 `keyLabel(id)`），標題為下拉（H1–H6）；點擊用 `mousedown` + `preventDefault` 避免編輯區失焦。顯示條件寫在 `updateMdBar()` 內：`mdKind(t) === 'md' && mdMode(t) !== 'preview'`；`t.view.ta.readOnly` 時加 `disabled`。

- [ ] **Step 3: 快捷鍵**：KEY_COMMANDS 新增群組「Markdown」，`mdBold`（Mod+B）、`mdItalic`（Mod+I）與其他工具（`mac: [], win: []`），`editor: true`，`run: () => mdFormatAtCaret(cmd)`。確認非 Markdown 檔按 Ctrl+B 不攔截（命令派送處若 `run` 判斷不適用要讓按鍵照常傳下去；若既有派送無此機制，在 run 中非 md 時直接 return 即可，Ctrl+B/I 在 textarea 中無預設行為）。

- [ ] **Step 4: 驗證**
  Run: `node --check ui/app.js && node --test test/handlers.test.js test/md-format.test.js`
  Expected: PASS
  手動（`npm run install-local` 後在 ToolDock）：開 `.md`，工具列出現；切預覽消失；開 `.js` 不出現；選字按 Ctrl+B 加粗、再按取消、Ctrl+Z 一次復原；快捷鍵面板有「Markdown」群組。

- [ ] **Step 5: Commit**
  ```bash
  git add ui/index.html ui/app.js ui/markdown.css
  git commit -m "程式碼編輯器：Markdown 編輯工具列、Ctrl+B／Ctrl+I"
  ```

### Task 3: mermaid 預覽

**Files:**
- Modify: `package.json`（devDependencies 加 `mermaid`；`vendor` script 一併複製 `mermaid/dist/mermaid.min.js` → `ui/vendor/mermaid.min.js`、LICENSE → `ui/vendor/mermaid.LICENSE`）
- Create: `ui/vendor/mermaid.min.js`、`ui/vendor/mermaid.LICENSE`（由 `npm run vendor` 產生並提交）
- Modify: `ui/md-render.js`（fence 規則：lang 為 `mermaid` 時輸出 `<div class="mermaid-src" data-line…>跳脫後原始碼</div>`）
- Modify: `ui/app.js`（`loadMermaid()`、`renderMermaid(t)`，於 `renderMd` 設定 innerHTML 之後呼叫）
- Modify: `ui/markdown.css`（`.mermaid-src`、`.mermaid-svg`、`.mermaid-err`）
- Test: `test/markdown.test.js`、`test/pack.test.js`

**Interfaces:**
- Consumes: `R.create(MarkdownIt, opts).render(text)`；既有 `loadMdLib()` 的 `<script>` 載入模式。
- Produces: md-render 輸出 `<div class="mermaid-src">`（內容為跳脫後的原始碼，保留 `data-line` 屬性）；`fenceLangs` 不回傳 `mermaid`（不需要 highlight.js 語言）。

- [ ] **Step 1: 寫失敗的測試**
  - `test/markdown.test.js`：`mermaid 區塊：輸出佔位 div` — render ```` ```mermaid\ngraph TD\nA-->B\n``` ```` 結果含 `class="mermaid-src"` 與 `A--&gt;B`，不含 `<pre>`；`mermaid 區塊：原始碼跳脫` — 原始碼 `<script>x</script>` 輸出為 `&lt;script&gt;`；`fenceLangs 不含 mermaid`。
  - `test/pack.test.js`：動態資源清單加 `ui/vendor/mermaid.min.js`；新增 `ui/vendor/mermaid.min.js 與安裝的 mermaid 版本一致`（比照 markdown-it 的測試）。

- [ ] **Step 2: 執行確認失敗**
  Run: `node --test test/markdown.test.js test/pack.test.js`
  Expected: FAIL（沒有 mermaid-src、找不到 vendor 檔）

- [ ] **Step 3: 安裝與複製**
  Run: `npm install -D mermaid@^12 && npm run vendor`
  Expected: `ui/vendor/mermaid.min.js` 存在（約 3 MB）

- [ ] **Step 4: 實作 md-render 與畫面**
  - md-render：覆寫 `md.renderer.rules.fence`，`mermaid` 走佔位 div，其他交回原規則。
  - app.js：`loadMermaid()` 以 `<script src="vendor/mermaid.min.js">` 載入一次並 `mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme })`；主題變更（`--bg` 亮度結果與上次不同）時重新 initialize 並清快取。`renderMermaid(t)`：逐一處理 `.mermaid-src`，以原始碼為鍵查 `t.md.mermaid`（Map）快取；未命中時 `await mermaid.render('mmd-' + (++mermaidSeq), src)` 取得 svg；每次 await 後檢查 `seq` 與 `t.md` 未變再寫入 DOM。失敗時改成 `.mermaid-err`：錯誤訊息＋`<pre>` 原始碼。
  - 關閉分頁時快取隨 `t.md` 一起釋放（不需額外處理）。

- [ ] **Step 5: 驗證**
  Run: `npm test 2>&1 | grep -E "^not ok|^# (pass|fail)"`
  Expected: 只剩既有的 3 個環境相關失敗（目錄列表符號連結、Git、Ignorer），新測試全 PASS。
  Run: `npx tooldock-ext pack --out <暫存資料夾>`，`unzip -l` 確認含 `code-editor/ui/vendor/mermaid.min.js`。
  手動：同一份文件兩張圖、兩個分頁各有圖，都正確顯示；故意寫錯語法只該區塊顯示錯誤；切換深淺主題後重新預覽顏色正確；沒有 mermaid 的文件不載入 mermaid（DevTools Network 無 mermaid.min.js）。

- [ ] **Step 6: Commit**
  ```bash
  git add package.json package-lock.json ui/vendor ui/md-render.js ui/app.js ui/markdown.css test/markdown.test.js test/pack.test.js
  git commit -m "程式碼編輯器：Markdown 預覽畫出 mermaid 圖表"
  ```
