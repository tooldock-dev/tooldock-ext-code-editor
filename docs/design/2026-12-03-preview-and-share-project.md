# 程式碼編輯器：Markdown 預覽、PDF／圖片預覽、分享專案（設計）

- 狀態：已確認（2026-12-03），待實作
- 對象版本：程式碼編輯器 1.5.0（目前 1.4.1）
- **限制：不修改 ToolDock 平台**。只用平台 1.4.0 起已經提供的 API，`engine` 維持 `^1.4.0`。
- **參考平台版本：v1.10.0**（Electron 45）。v1.11.0（Tauri／Rust 改寫）已經退版，本設計不以它為準。

## 0. 參考

| 項目 | 參考位置（平台 repo `tooldock`，tag `v1.10.0`） | 確認的內容 |
|---|---|---|
| 平台版本 | `package.json` | `1.10.0`，`electron ^45.3.4` |
| 擴充畫面的協定 | `src/main/protocol.js` | `tbx-ext://<id>/` 提供擴充自己的檔案；`MIME` 有 `.mjs`→`text/javascript`、`.wasm`→`application/wasm`；回應沒有 CSP 標頭 |
| 主視窗設定 | `src/main/main.js` `createWindow` | `sandbox: true`，**沒有** `plugins: true`（不能用瀏覽器內建的 PDF 檢視器） |
| 擴充後端行程 | `src/main/extension-host.js` | 每個擴充一個 `utilityProcess`，用 `postMessage` 傳 RPC |
| 畫面 SDK | `src/sdk/ui-sdk.js` | `td.invoke` 透過 `window.parent.postMessage` 送到工作台 |
| 資料交換 | `docs/EXCHANGE.md` 5.1、7.3、8.1 | 可以產生別人定義的格式；`receivers()`、`share({ fallback, preferReceiver })`；只有一個接收端時直接交付 |
| Markdown 預覽規則 | `docs/RENDER.md` 7.4 | markdown-it 設定、`html: false`、本機圖片轉 `data:` URL、20 MB 上限 |
| 程式碼編輯器現況 | 本 repo 1.4.1：`backend/files.js`、`backend/project.js`、`ui/app.js`（`fillDoc`、`refreshTargets`、`openInFlow`） | 二進位判斷、專案交換包的驗證、目前的「在 Git 工具開啟」流程 |
| 專案交換格式 | [tooldock-ext-git](https://github.com/tooldock-dev/tooldock-ext-git) README〈專案交換格式〉 | `git-tool.project` v1：`name`、`path`、`file`、`line` |

## 1. 目標

| # | 需求 | 現況 |
|---|---|---|
| 1 | Markdown 可以在「編輯／預覽」之間切換 | `.md` 只有語法高亮的原始文字，要看排版得分享給 Markdown 編輯器 |
| 2 | PDF、圖片可以預覽 | 前 8 KB 有 NUL 字元就判斷成二進位檔（`backend/files.js` `isBinary`），只顯示「二進位檔案，無法顯示」和「用預設應用程式開啟」 |
| 3 | 分享時不要直接交給 Git，改成「分享專案」 | 專案選單的文字取自接收端的標題，只裝了 Git 工具時就是「在 Git 工具開啟」；沒有接收端時整個項目隱藏；只有一個接收端時平台會直接交付，使用者沒有選擇的機會 |

## 2. 不改平台的評估

### 2.1 平台現有的能力（已經對照原始碼與文件確認）

| 能力 | 現況 | 出處 | 對本設計的影響 |
|---|---|---|---|
| 畫面載入擴充自己的 `node_modules` | 可以，highlight.js 就是這樣載入 | `ui/index.html`、`.tbxignore` | markdown-it、pdf.js 照同樣方式載入，不用改平台 |
| `.mjs`、`.wasm` 的 MIME | `tbx-ext://` 對應成 `text/javascript`、`application/wasm` | `tooldock/src/main/protocol.js` `MIME` | pdf.js（ESM）和它的 worker 能用 `import()` 和 `new Worker()` 載入 |
| 擴充畫面的 CSP | `tbx-ext://` 的回應沒有加 CSP 標頭 | `protocol.js` `serveFile` | `data:`／`blob:` 圖片、同源 worker 都可以用 |
| 畫面讀取 `file:` | 不行，畫面在 `tbx-ext://` 頁面裡 | RENDER.md 7.4「本機圖片」 | 本機檔案一律由後端讀取後傳給畫面 |
| `td.invoke` 傳二進位資料 | 要經過擴充後端（`utilityProcess.postMessage`）→ 主程序 → 工作台 → iframe（`postMessage`）。每一段理論上都是 structured clone，但整條路徑能不能保留 `Uint8Array`**還沒實測** | `src/main/extension-host.js`、`src/sdk/ui-sdk.js` | **先用 base64 字串傳**，並訂出大小上限（2.2）；實作時實測能直接傳 `Uint8Array` 的話，再改掉 base64 |
| 瀏覽器內建的 PDF 檢視器 | Electron 主視窗沒有開 `plugins: true`，用 iframe 嵌 PDF 不會顯示 | `tooldock/src/main/main.js` `createWindow` | **不能用**，改用擴充內附的 pdf.js |
| `exchange.receivers(type)` | 回傳 `{ extId, name, title, icon }[]` | EXCHANGE.md 7.3 | 擴充可以自己列出接收端，做自己的選單 |
| `exchange.share(pkg, { preferReceiver })` | 「優先交給這個擴充」，對方能接收時直接交付 | EXCHANGE.md 7.3 | 使用者在擴充的選單裡選好之後，指定交給誰 |
| 產生別人定義的格式 | 允許（「其他擴充可以接收、也可以產生別人定義的格式」） | EXCHANGE.md 5.1 | 繼續使用 `git-tool.project`，不新增平台標準格式 |

### 2.2 不改平台帶來的取捨

| 項目 | 取捨 | 處理方式 |
|---|---|---|
| 大檔案預覽 | base64 會讓資料變大約 4/3，而且整份檔案都要放進記憶體 | 上限：圖片 20 MB、PDF 50 MB（同 `MAX_OPEN`）；超過時保留「用預設應用程式開啟」 |
| PDF 引擎 | 要內附 pdf.js，套件會變大幾 MB | 只打包 `build/pdf.min.mjs`、`build/pdf.worker.min.mjs`、`cmaps/`、`standard_fonts/`、`wasm/`、`iccs/`，其餘（含選用的原生套件 `@napi-rs/canvas`）寫進 `.tbxignore`；實際打包後套件從 2.7 MB 增加到 5.2 MB。`cmaps/`、`standard_fonts/` 要保留，否則中文和非嵌入字型的 PDF 會缺字 |
| 平台標準格式 `tooldock.project` | 做不到，因為標準格式只能由平台新增 | 繼續使用 `git-tool.project` v1。格式本身沒有綁 Git（欄位只有 `name`、`path`、`file`、`line`），其他擴充也能接收；在 README 寫明這件事，讓其他工具知道怎麼接 |
| 平台的接收端選擇器 | 只有一個接收端時，平台不會跳出選擇器 | **由擴充自己顯示「分享專案」選單**，選了之後用 `preferReceiver` 交付（4.2） |
| 沒有接收端時的「到商店尋找」 | 平台只會在 `fallback: 'export'` 時顯示，但專案交換包不能存成 `.tdx`（3.3） | 用 `fallback: 'none'`，自己提示「可以到擴充商店安裝 Git 工具等可以接收專案的工具」 |

**結論**：三項都可以在不改平台的情況下完成，`engine` 維持 `^1.4.0`。代價是 PDF 要內附 pdf.js、預覽有大小上限、專案格式繼續沿用 `git-tool.project`。

## 3. 設計

### 3.1 Markdown 編輯／預覽切換

**介面**

- 只有 `.md`、`.markdown` 分頁會在編輯區右上角出現切換鈕「編輯｜分割｜預覽」。
- 每個檔案記住自己的模式，存在專案的 `state`，和已開啟的分頁放在一起。新開的 Markdown 檔預設是「編輯」，不改變現在的習慣。
- 快捷鍵面板新增「切換 Markdown 預覽」，預設 `⌘⇧V`（Windows 為 `Ctrl+Shift+V`），使用者可以改；命令面板也加入同名指令。
- **預覽**模式：唯讀。尋找、取代、多游標、列選取、跳到定義等編輯功能都停用，狀態列顯示「預覽」。按 `⌘F` 時提示「請切換到編輯模式」。
- **分割**模式：左邊編輯、右邊預覽，中間可以拖曳調整寬度。打字停止 150 ms 後更新預覽，**未儲存的修改也看得到**。

**解析**（沿用 Markdown 編輯器的規則，RENDER.md 7.4）

- 使用 `markdown-it`：CommonMark 加上 GFM 表格和刪除線；`linkify` 開啟、`typographer` 關閉。
- **`html: false`**：文件裡的 HTML 一律當成文字顯示，不會執行文件裡的 HTML 或腳本。
- 程式碼區塊用現有的 highlight.js（`ensureLang`）上色。
- 待辦清單 `- [ ]`／`- [x]` 顯示成只能看的核取方塊；`<!-- pagebreak -->` 顯示成分隔線。
- **連結**：`http`／`https` 用 `td.shell.openExternal` 開啟；相對路徑指到專案裡的檔案時，在編輯器中開啟；其他連結不處理。
- **本機圖片**：後端新增 `previewAsset(file, src)`，把圖片讀成 `data:` URL。只允許專案資料夾底下的檔案（沿用 `files.inside`），單張 20 MB 以內，結果快取到檔案修改時間改變為止。網路圖片照常顯示。
- 樣式用擴充自帶的 `ui/markdown.css`：**跟著 ToolDock 的深色／淺色主題**（和編輯區一致，程式碼區塊沿用編輯器的語法顏色），閱讀寬度最多 860 px。Markdown 編輯器的白底紙張是為了和 PDF 輸出一致，這裡只做檢視，所以不採用。
- 切換鈕放在分頁列右側（`#tabRow`），不會蓋住程式碼。

**載入**

- 在 `package.json` 的 `dependencies` 加入 `markdown-it`。
- 第一次切換到預覽時才用 `<script src="../node_modules/markdown-it/dist/markdown-it.min.js">` 載入，不影響啟動速度。

**捲動同步**（第二步再做）：區塊帶 `token.map` 的行號，預覽元素加上 `data-line`，分割模式下兩邊同步捲動。

### 3.2 圖片預覽

- **支援格式**：`png`、`jpg`／`jpeg`、`gif`、`webp`、`bmp`、`ico`、`avif`，依副檔名判斷。
- 開啟時改走新的分頁種類 `kind: 'image'`（唯讀），不再進入 `CodeView`。
- 後端新增 `readBinary(file, { max })`，回傳 `{ name, mtime, size, mime, base64 }`，超過上限時回傳 `tooLarge`。
- **畫面**：棋盤格背景（看得出透明區域）。工具列有「符合視窗」（預設）、「100%」，以及縮放 `−`／`＋`（`⌘` 加滾輪也可以）。狀態列顯示「寬 × 高 px、檔案大小」。
- **SVG**：維持用文字開啟，另外套用 3.1 的「編輯｜分割｜預覽」切換。預覽用 `<img src="blob:…">`（`URL.createObjectURL`，不必每次打字都轉 base64；關閉分頁時釋放），用 `<img>` 顯示時 SVG 裡的腳本不會執行。
- 檔案在外部被修改時自動重新載入，沿用現有的 `onChange` 機制。
- 單擊時一樣以預覽分頁開啟，沿用現有的預覽分頁行為。

### 3.3 PDF 預覽

- **引擎**：擴充內附 `pdfjs-dist` 6.x。平台 v1.10.0 是 Electron 45（新版 Chromium），用 `build/` 就可以，不需要 `legacy/build/`。`tbx-ext://` 已註冊為 `standard`、`secure`、`supportFetchAPI`，worker 與字型、CMap 都能從同源載入。檢視器放在 `ui/pdf-view.js`。
- **資料流**：後端 `readPdf(file)`（上限 50 MB） 傳回 base64，畫面轉成 `Uint8Array` 交給 `pdfjsLib.getDocument({ data })`。worker 從 `../node_modules/pdfjs-dist/build/pdf.worker.min.mjs` 以同源方式載入。
- **畫面**：
  - 頁面直向排列，只畫出捲動到的頁面附近幾頁
  - 工具列：頁碼「3 / 12」（可以輸入頁碼跳頁）、縮放（符合寬度、符合頁面、百分比）、旋轉
  - `⌘F` 在 PDF 裡搜尋文字（用 pdf.js 的文字層），有文字層時可以選取和複製文字
- **安全性**：pdf.js 6 已移除 `isEvalSupported`，也不執行 PDF 裡的 JavaScript（沒有開啟 scripting）；PDF 裡的連結只開 `http(s)`，而且用 `openExternal` 開啟。
- **錯誤處理**：有密碼的 PDF 先詢問密碼；檔案損毀或解析失敗時，顯示錯誤原因和「用預設應用程式開啟」。
- 打包時用 `.tbxignore` 排除 `pdfjs-dist` 用不到的檔案，例如 `web/`、`types/`、`*.map`、沒有用到的那一份 build。

### 3.4 分享專案

**入口**

| 位置 | 現在 | 改成 |
|---|---|---|
| 專案選單「⋯」 | 「在 Git 工具開啟」（只裝了一個接收端時）；沒有接收端時隱藏 | **保留「在 Git 工具開啟」，名稱與運作方式都不改**；另外**新增「分享專案…」**：有專案而且平台支援資料交換時固定顯示 |
| 命令面板 | 無 | 「程式碼編輯器：分享專案…」 |
| 檔案樹的資料夾右鍵 | 無 | 「分享這個資料夾…」：以這個資料夾作為專案路徑 |
| 「變更」分頁的 🌿 | 交給 Git 工具 | **不改**：維持現在的做法（`openInFlow`） |

**「分享專案…」選單**（由擴充自己顯示，不使用平台的選擇器，所以只有一個接收端時也會出現）

```
分享專案「tooldock」
───────────────────────────
🌿  Git 工具　　　　　在 Git 工具開啟          ← receivers('git-tool.project')，每個接收端一行
📦  其他接收專案的工具 …                       ← 有幾個就列幾個
───────────────────────────
>_  在終端機開啟                              ← 現有功能
📂  在 Finder／檔案總管中顯示                   ← td.shell.openPath
📋  複製專案路徑
───────────────────────────
（沒有接收端時：「沒有可以接收專案的工具，可以到擴充商店安裝 Git 工具」）
```

- 接收端那幾行來自 `td.exchange.receivers('git-tool.project')`，顯示 `icon`、`name`、`title`。
- 選了某個接收端時：`td.exchange.share(pkg, { fallback: 'none', preferReceiver: extId })`。結果的處理沿用 `openInFlow` 現有的邏輯（`no-receiver`、`error`、`rejected`）。
- 正在編輯檔案時，交換包帶上目前檔案的 `file` 和 `line`（沿用現有做法），對方可以直接開到同一個檔案。
- **不提供「存成 .tdx」**：專案交換包裡的是本機路徑，`backend/project.js` 從檔案匯入時會直接拒絕，存成檔案給別人也打不開。

**格式**：繼續使用 `git-tool.project` v1，不改格式。在 README 加一段「接收程式碼編輯器分享的專案」，說明其他擴充只要在 `imports` 宣告 `git-tool.project` 就能出現在這個選單。

## 4. 修改範圍

| 檔案 | 修改 |
|---|---|
| `package.json` | `dependencies` 加入 `markdown-it`、`pdfjs-dist`；新增指令 `codeEditor.shareProject`、`codeEditor.toggleMarkdownPreview`；版本 1.5.0 |
| `.tbxignore` | 排除 markdown-it、pdfjs-dist 用不到的檔案 |
| `backend/files.js` | `readBinary(file, { max })`、副檔名轉 MIME 的對照表 |
| `backend/index.js` | handler：`readBinary`、`previewAsset`；註冊新指令 |
| `ui/app.js` | Markdown 模式切換與預覽面板；`kind: 'image'`、`kind: 'pdf'` 分頁；「分享專案…」選單取代 `openInItem` |
| `ui/index.html`、`ui/app.css`、新增 `ui/markdown.css` | 切換鈕、預覽樣式、圖片和 PDF 的工具列 |
| `test/*.test.js` | Markdown 解析規則（`html: false`、圖片路徑不能跳出專案）、`readBinary` 的上限、副檔名判斷、分享選單的項目組成 |
| `README.md` | 功能說明、分享專案的格式說明 |

## 5. 實作順序

1. **分享專案**：改動最小，可以馬上解決「直接分享到 Git」的問題。
2. **Markdown 預覽**：先做編輯和預覽兩種模式，再加分割模式和捲動同步。
3. **圖片預覽**，SVG 一併套用編輯／預覽切換。
4. **PDF 預覽**：先在平台 v1.10.0（Windows、macOS）上確認 pdf.js 和 worker 能動，再做工具列和搜尋。

## 6. 已確認的決定（2026-12-03）

| 項目 | 決定 |
|---|---|
| 「在 Git 工具開啟」 | **名稱與運作方式維持不變**（平台 v1.10.0 自我測試也依賴它）；「分享專案…」是另外新增的項目 |
| 「分享專案」的範圍 | **只做在本機交給其他工具**。分享給其他人（打包成 zip、附 Git 遠端網址）不在這次範圍 |
| Markdown 新開時預設的模式 | **編輯**。每個檔案記住自己切換過的模式（3.1） |
| PDF 預覽的上限 | **50 MB**，超過時顯示「用預設應用程式開啟」 |
