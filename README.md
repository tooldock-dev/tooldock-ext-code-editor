# 💻 程式碼編輯器

ToolDock 擴充：像記事本一樣輕巧的程式碼編輯器。建立專案、瀏覽資料夾、語法高亮編輯、多游標與列編輯、跳到定義、符號搜尋、呼叫階層（誰呼叫這個方法）、跨檔案搜尋與取代（字詞索引加速）、反編譯 .class，並查看 Git 異動與差異比對、還原變更、瀏覽檔案歷史。

ToolDock 1.4.0 以上可以從擴充商店安裝。ToolDock 1.8.x 曾經內建這個擴充，1.9.0 起改由商店提供；從 1.8.x 升級的使用者安裝後，原本的專案與設定都還在。

## 功能

- **專案**：選一個資料夾建立專案，用下拉選單切換；可以重新命名或從清單移除（不會刪除資料夾）。每個專案會記住上次開著的檔案與展開的資料夾。
- **檔案樹**：
  - 瀏覽專案底下的每一層資料夾，資料夾展開時才讀取。
  - `⌘P`（Windows 為 `Ctrl+P`）以檔名搜尋整個專案，方向鍵選擇、Enter 開啟。
  - 右鍵可以新增檔案或資料夾、重新命名、複製路徑或相對路徑、在 Finder／檔案總管中顯示。
  - 設定 `codeEditor.exclude` 可以排除不想看到的檔案，預設排除 `node_modules`、`.git` 等。
- **在終端機開啟**：檔案樹上方的 `>_`、專案選單「⋯」的「在終端機開啟」、`⌘⇧C`（Windows 為 `Ctrl+Shift+C`），或命令面板「程式碼編輯器：在終端機開啟專案」，會另開一個工作目錄是專案資料夾的終端機視窗。檔案樹的資料夾右鍵可以開那個資料夾，檔案右鍵開它所在的資料夾。
  - macOS 預設用「終端機」，Windows 依序用 Windows Terminal、PowerShell、cmd，Linux 用 `x-terminal-emulator`（找不到時試 gnome-terminal、konsole、xfce4-terminal、kitty、alacritty、xterm）。
  - 想用別的終端機，在設定 `codeEditor.terminal` 填入：macOS 填 App 名稱（例如 `iTerm`、`Warp`、`Ghostty`）或 `.app` 的路徑；其他平台填執行檔路徑（Windows 也可以是 `.cmd`／`.bat`）。
- **語法高亮**：使用 [highlight.js](https://highlightjs.org/)，支援 50 多種語言，依副檔名自動判斷，也可以在狀態列切換。語言模組依需要載入。
- **編輯**：
  - 多分頁。單擊檔案以「預覽分頁」開啟（斜體），點下一個檔案時會被取代，方便一路瀏覽；開始編輯或雙擊就會固定。
  - 行號、目前行標示；Enter 延續縮排、Tab／Shift+Tab 整段縮排、`⌘/` 切換行註解。
  - `⌘F` 尋找、`⌥⌘F`（Windows 為 `Ctrl+H`）取代（可區分大小寫、使用規則運算式）、`⌃G` 前往行（可輸入「行:欄」）。
  - 狀態列可以切換自動換行、縮排方式（空格／Tab）與換行字元（LF／CRLF）。
  - 存檔時保留原本的換行字元與 BOM。
  - 檔案在外部被修改時自動重新載入；這裡也有未儲存的修改時，會先詢問。
- **Markdown 預覽**：
  - `.md`、`.markdown` 分頁的右上角有「編輯｜分割｜預覽」；`⌘⇧V`（Windows 為 `Ctrl+Shift+V`）在預覽與原本的模式之間切換，也可以在快捷鍵面板改按鍵，或用命令面板「程式碼編輯器：切換 Markdown／SVG 預覽」。
  - 新開的檔案是「編輯」；每個檔案會記住自己的模式。分割時可以拖曳中間的分隔線調整寬度。
  - 打字停止後立即更新預覽，尚未儲存的修改也看得到。預覽模式是唯讀的，不能尋找、取代或前往行。
  - 支援 GFM 表格、刪除線、自動連結、待辦清單（`- [ ]`）、`<!-- pagebreak -->` 分頁線，程式碼區塊依語言上色。文件裡的 HTML 一律當成文字顯示，不會執行。
  - 本機圖片（相對路徑或絕對路徑）只能讀取專案資料夾裡的圖片，不在專案裡的檔案則限制在文件所在的資料夾；單張上限 20 MB。網路圖片照常顯示。
  - 點連結：`http`／`https` 用瀏覽器開啟，相對路徑（例如 `docs/guide.md`）在編輯器開啟。
- **圖片預覽**：
  - `png`、`jpg`、`gif`、`webp`、`bmp`、`ico`、`avif` 以圖片分頁開啟（唯讀），用棋盤格背景顯示透明的地方。
  - 預設「符合視窗」（大圖縮小、小圖維持原尺寸）；「100%」、`−`／`＋` 或 `⌘`（Windows 為 `Ctrl`）＋滾輪縮放。狀態列顯示寬高與檔案大小。
  - 檔案在外部被修改時自動重新載入。超過 20 MB 或格式損毀時顯示原因，可以改用預設應用程式開啟。
  - SVG 以文字開啟，和 Markdown 一樣可以切換「編輯｜分割｜預覽」；預覽以圖片顯示，SVG 裡的腳本不會執行。
- **PDF 預覽**（使用附帶的 [pdf.js](https://mozilla.github.io/pdf.js/)，不需要另外安裝）：
  - `.pdf` 以 PDF 分頁開啟（唯讀），頁面直向排列，只畫出捲動到的頁面附近。
  - 工具列：上一頁／下一頁、輸入頁碼前往；縮放（符合寬度、符合頁面、10%～800%，或 `⌘`／`Ctrl`＋滾輪）；順時針旋轉。狀態列顯示頁碼與檔案大小。
  - 文字可以選取、複製；`⌘F`（Windows 為 `Ctrl+F`）跳到工具列的搜尋框，跨頁搜尋（不分大小寫），Enter 下一個、Shift+Enter 上一個。
  - PDF 裡的網址連結用瀏覽器開啟；不執行 PDF 裡的 JavaScript。有密碼的 PDF 會詢問密碼。
  - 上限 50 MB；超過或檔案損毀時顯示原因，可以改用預設應用程式開啟。檔案在外部被修改時自動重新載入。
- **多游標**：
  - `⌥` 點擊（Windows 為 `Alt`）加一個游標，點在已有的游標上則移除；`⌥⌘↑`／`⌥⌘↓`（`Ctrl+Alt+↑／↓`）在上一行／下一行同一欄加游標。
  - `⌘D`（`Ctrl+D`）選取游標所在的字，再按一次加入下一個相同的字（只找整個字相符的，例如選 `foo` 不會選到 `food`）；先選好文字再按則找相同的文字。`⌘F2`（`Ctrl+F2`）一次選取全部；尋找列按 `⌥Enter`（`Alt+Enter`）選取所有符合的項目。
  - 打字、Backspace／Delete（`⌥` 以字為單位）、Enter（延續縮排）、Tab／Shift+Tab 同時套用到每個游標；方向鍵、Home／End、`⇧` 延伸選取也一起移動。`⌘Z` 一次復原整個操作。
  - 複製、剪下時每個選取一行；貼上的行數和游標數相同時，每個游標各貼一行（例如複製一欄後貼到另一欄）。
  - 用輸入法打中文時，組字在主要游標進行，選字完成後插入到每個游標。
  - `Esc` 回到單一游標；狀態列顯示游標數與選取的字數。
- **列編輯（矩形選取）**：
  - `⌥` 拖曳選取矩形範圍，每一行一個選取；矩形寬度為 0 時每一行都放游標（行太短就放在行尾），可以在每一行的同一欄插入文字。依畫面上的位置對齊，全形字與 Tab 也對得齊。
  - 鍵盤：`⇧⌥⌘` 加方向鍵（`Ctrl+Shift+Alt` 加方向鍵）擴大矩形。
  - **列選取模式**：狀態列的「列選取」切換，開啟後直接拖曳就是矩形選取，`⇧` 加方向鍵延伸矩形；會記住上次的狀態。
  - `⌥⇧I`（`Alt+Shift+I`）在選取的每一行行尾放游標（多行選取後在每行後面加文字）。
  - 「在每個游標插入數字序列…」（快捷鍵面板可以指定按鍵）：輸入「起始值, 間隔[, 位數]」，例如 `1, 1, 3` 依序插入 `001`、`002`…
  - 自動換行時不能拖曳或用鍵盤做矩形選取（`⌥` 點擊加游標仍可使用）；超過 1.5 MB 或 3 萬行、不做語法高亮的大型檔案不支援多游標。
- **分享檔案給其他工具**（ToolDock 資料交換）：
  - Markdown、CSV、TSV、JSON 檔案在分頁或檔案樹的右鍵有「分享給其他工具…」，也可以用專案選單「⋯」、命令面板「程式碼編輯器：分享目前檔案給其他工具」。
  - Markdown 以文字（`text/markdown`）分享，例如交給 Markdown 編輯器。
  - CSV／TSV 可以分享成**表格**（`tooldock.table`，第一列是欄位名稱，值都當成文字，不會把 `00123` 變成數字）交給報表產生器、資料轉換工具，或分享原始文字。選單會列出每種方式會交給哪些工具。
  - JSON 是物件陣列（或第一列是標題的二維陣列、或像 `{ "data": [...] }` 只包一個陣列）時也可以分享成表格，欄位是所有物件的鍵；巢狀的值以 JSON 傳過去。其他形狀的 JSON 直接以文字分享；格式錯誤時不分享並說明原因。
  - 分享的是編輯器裡目前的內容，**尚未儲存的修改也會送出**（提示會註明）。有好幾個工具可以接收時由平台讓你選；沒有可以接收的工具時可以存成 `.tdx` 交換檔。上限 10 MB。
- **鍵盤快捷鍵**（`⌘K`，Windows 為 `Ctrl+K`；也可以從專案選單「⋯」或狀態列的 ⌨ 開啟）：
  - 列出所有功能目前的快捷鍵，可以用功能名稱搜尋，或按「以按鍵查詢」直接按下組合鍵，看它被哪個功能使用。
  - 點 ✎（或雙擊一列）後按下新的組合鍵就會換掉；＋ 再加一組；✕ 移除；↺ 還原這個功能的預設；「全部還原預設」一次還原。修改立即生效並自動儲存。
  - 組合鍵已經被別的功能使用時，會詢問是否改用（原本的功能會移除這組按鍵）。
  - ToolDock 選單使用的按鍵（例如 `⌘W` 關閉分頁、`⇧⌘S` 擴充商店、`⌘H` 隱藏 ToolDock）按下時會先被選單處理，不能指定；單獨的字母鍵會影響打字，也不能指定（F1–F12 可以）。
  - Tab、Enter、Esc、`⌘` 點擊等編輯器內建的按鍵固定不能修改，面板最後有列表。
- **跳到定義**：
  - 按住 `⌘`（Windows 為 `Ctrl`）點方法、函式、類別或屬性的名稱，或把游標放在名稱上按 `F12`，會開啟定義所在的檔案並選取名稱；`⇧F12` 在專案中搜尋這個名稱的所有參考。
  - `⌃-`（Windows 為 `Alt+←`）回到跳轉前的位置，`⌃⇧-`（`Alt+→`）再往前。
  - 不分析型別，而是依各語言的定義寫法（`function`、`class`、`def`、方法簽章、`CREATE PROCEDURE`…）建立專案的符號索引。同名的定義有好幾個時會列出清單（↑↓ 選擇、Enter 開啟），依序是：`import`／`require` 指到的檔案、同一個檔案、同語言同資料夾、同語言、其他語言；能從 `import` 確定來源時直接跳過去。
  - 支援 JavaScript／TypeScript、Java、Kotlin、Scala、Groovy、C#、C／C++／Objective-C、Python、Go、Rust、PHP、Ruby、Swift、Dart、Lua、Perl、PowerShell、VB、Shell，以及 SQL／PL-SQL（不分大小寫）。
  - 第一次使用時建立索引，存在擴充的資料夾裡；重新啟動 ToolDock 後只要檢查一次哪些檔案改過，不用重新解析整個專案。之後監看專案資料夾（macOS、Windows，以及 Node 20 以上的 Linux），只處理有變動的檔案（不能監看時每次查詢時檢查修改時間）。尚未儲存的分頁以編輯器中的內容為準。找不到定義，或游標就在定義上時，改為尋找所有參考。
  - 和跨檔案搜尋一樣不看「搜尋排除」設定與 `.gitignore` 忽略的檔案。
- **反編譯 .class**：
  - 在檔案樹開啟 `.class` 檔，會以附帶的 [CFR](https://www.benf.org/other/cfr/) 反編譯成 Java 原始碼，在唯讀分頁中語法高亮顯示；同一個資料夾中的內部類別（`Outer$Inner.class`）會一起還原。可以「另存新檔」存成 `.java`。
  - 需要 Java 執行環境（8 以上）：依序使用設定 `codeEditor.javaPath`、`JAVA_HOME`、macOS 的 `/usr/libexec/java_home`、`PATH` 上的 `java`。找不到 Java 時改為只顯示類別結構（類別、欄位、方法的宣告，不含方法內容）。
  - 請只反編譯你有權使用的程式。
- **符號搜尋與類別成員**：
  - `⌘T`（Windows 為 `Ctrl+T`）搜尋整個專案的方法、函式、類別、欄位：輸入名稱的任何一段、駝峰字首（`gU` → `getUser`）或依序出現的字母；`類別.` 列出那個類別的所有成員（例如 `UserService.`），`類別.方法` 只找那個類別的方法（也可以寫 `類別#方法`、`類別::方法`）。結果顯示所在的類別、檔案與那一行。
  - `⇧⌘O`（`Ctrl+Shift+O`）列出目前檔案的大綱，依所在類別縮排；輸入文字篩選。
  - 和跳到定義共用同一份索引，尚未儲存的分頁以編輯器中的內容為準。
- **呼叫階層（誰呼叫這個方法）**：
  - 游標放在方法名稱上（定義或呼叫的地方都可以）按 `⌥⇧H`（`Alt+Shift+H`），側欄「呼叫」分頁列出每個呼叫它的方法、所在類別與呼叫次數；點一下跳到呼叫的那一行，按 ▸ 展開繼續找「誰呼叫這個呼叫者」，一層一層往上找到進入點。遞迴呼叫會標示出來，不會無限展開。
  - 會找到 `name(…)`、`obj.name(…)`、`name<T>(…)`、`new Name(…)` 與 Java 的方法參照 `::name`；註解與字串裡的文字不算。
  - 不分析型別，同名的其他方法也可能被列出：呼叫端的檔案提到定義所在的類別或它的子類別（`extends`、`implements`）時排在前面，其他的歸到「可能是其他同名方法」。
  - 只讀含有這個名稱的檔案（由索引判斷），大型專案也只要幾百毫秒；見[設計文件](docs/design/2026-12-16-code-navigation-index.md)的評估。
- **跨檔案搜尋與取代**（側欄「搜尋」分頁，`⌘⇧F` 搜尋、`⌘⇧H` 取代）：
  - 可區分大小寫、整個字相符、使用規則運算式；「檔案篩選」可以指定要包含或排除的檔案（`*.js, src/`、`test, *.min.js`，支援 `*`、`**`、`{a,b}`）。檔案樹的排除設定也會套用。
  - 大型專案只搜尋原始碼：略過設定 `codeEditor.searchExclude` 列出的資料夾（預設有 `Pods`、`DerivedData`、`.build`（SwiftPM）、`.expo`、`.next`、`.gradle`、`venv`、`*.min.js` 等），以及 git 專案中被 `.gitignore`（含巢狀的 `.gitignore` 與 `.git/info/exclude`）忽略的檔案，這些資料夾整個不會走進去。檔案樹照常顯示它們。「檔案篩選」裡取消勾選「套用搜尋排除設定與 .gitignore」就會連這些檔案一起搜尋。
  - 結果依檔案分組列出每一處的行號與前後文；點一下開啟並選取那一處，方向鍵可以一路瀏覽。檔案樹的資料夾右鍵有「在這個資料夾中搜尋…」。
  - 展開取代後，清單會顯示取代前後的對照（刪除線／新增），**先檢查再取代**：可以逐一取代、取代一個檔案，或勾選後「取代所選」；不想取代的項目取消勾選或從清單移除。
  - 規則運算式的取代字串可以用 `$1`、`$<名稱>`、`$&`，以及 `\n`、`\t`。
  - **索引加速**（設定 `codeEditor.searchIndex`，預設開啟）：和跳到定義共用的索引記住每個文字檔有哪些字，搜尋時先排除一定不含查詢字詞的檔案，只讀可能符合的檔案，也直接沿用索引的檔案清單、不再走一次資料夾；大型專案（1 萬多個檔案）一般查詢在 70 毫秒以內，比 VS Code 的 ripgrep 快（見設計文件），結果完全相同。規則運算式不篩選檔案（仍沿用檔案清單）。索引第一次建立時（例如剛開啟專案）照常讀每個檔案，同時在背景建立索引。
  - 要讀的檔案多時，分給多個 worker threads 平行讀檔與比對（最多 8 個，閒置 1 分鐘後結束）。
  - 取代前會確認每一處的原文還和搜尋時一樣，檔案在搜尋之後被改過就不取代，並列出沒有完成的檔案。
  - 沒有在編輯器中修改過的檔案直接寫入硬碟（保留換行字元與 BOM），可以按「復原上次取代」還原；已開啟且尚未儲存的檔案改在編輯器中取代，用 `⌘Z` 復原。
- **Git 異動清單**：
  - 「變更」分頁顯示目前分支、領先／落後的提交數與最近一次提交。
  - 異動分成合併衝突、已暫存、變更、未追蹤四組；檔案樹也會標示有異動的檔案與資料夾。
  - 專案是儲存庫的子資料夾時，只列出這個資料夾內的異動。
- **分享專案給其他工具**（在本機把專案交給另一個工具；需要 ToolDock 1.4.0 以上）：
  - 專案選單「⋯」的「分享專案…」，或命令面板「程式碼編輯器：分享專案給其他工具…」：列出所有可以接收專案的工具（例如 [Git 工具](https://github.com/tooldock-dev/tooldock-ext-git) 1.1.0 以上），由你選擇要交給誰；只有一個工具時也會先列出來，不會直接送出。選單也有在終端機開啟、在 Finder／檔案總管中顯示、複製專案路徑。要直接交給 Git 工具時，用下方的「在 Git 工具開啟」。
  - 正在編輯檔案時會一併帶上這個檔案與游標所在的行，對方可以直接開到同一個地方。
  - 檔案樹的資料夾右鍵「分享這個資料夾給其他工具…」：把這個資料夾當成專案交出去。
  - 沒有可以接收的工具時，選單會提示到擴充商店安裝 Git 工具。專案交換包裡的是本機路徑，所以不提供存成 `.tdx` 交換檔。
  - 其他擴充只要在 `contributes.exchange.imports` 宣告接收 `git-tool.project`（格式見 Git 工具 README〈專案交換格式〉），就會出現在這個選單。
- **和 Git 工具共享專案**（需要安裝 Git 工具 1.1.0 以上）：
  - 專案選單「⋯」的「在 Git 工具開啟」，或「變更」分頁的 🌿：把目前的專案交給 Git 工具提交、推送、拉取與看分支線圖。Git 工具會自動找到儲存庫的根目錄；專案還不是儲存庫時，會在 Git 工具詢問是否建立。
  - 在 Git 工具按「在程式碼編輯器開啟」（儲存庫選單，或變更清單的檔案右鍵）時，這裡會切換到同一個專案，沒有的話自動建立；指定了檔案就直接開啟。已經有包含那個檔案的子資料夾專案時，使用那個專案。
  - 沒有安裝 Git 工具時不顯示這些按鈕。
- **Git 還原**：
  - 「變更」中的檔案：滑過時的 `↶`、右鍵或比對畫面的「還原檔案…」會捨棄工作目錄的修改，改回暫存區的版本（沒有 `git add` 過就是最近一次提交的版本）；被刪除的檔案會重新建立。群組標題的 `↶` 可以一次還原全部。
  - 「未追蹤」的檔案：還原就是刪除檔案。
  - 指定好幾個檔案一次還原：在「變更」或「未追蹤」的檔案上 `⌘` 點選（Windows 為 `Ctrl`）加選、`⇧` 點選選取一段範圍，或勾選列左邊的勾選框；清單有焦點時 `⌘A` 全選、`Esc` 取消。清單頂端會出現「已選取 N 個檔案」與「↶ 還原所選」，右鍵也有「還原所選的 N 個檔案…」。確認時會列出要還原的檔案。已暫存的變更不能選取。
  - 比對畫面中每一段變更都有「↶ 還原此段」，只把那一段改回暫存區的內容。
  - 還原之後提示列有「復原」，可以把檔案改回來（保留最近 10 次操作，關閉 ToolDock 或停用擴充後就沒有了）。
  - 只改寫工作目錄中的檔案，**不修改暫存區、分支與提交**；已暫存與衝突的變更請用 Git 工具處理。檔案有尚未儲存的修改時不能還原。
- **檔案歷史**（檔案樹、分頁、異動清單的右鍵，或比對畫面的 🕘）：
  - 列出修改過這個檔案的提交（跟著重新命名往前找，最多 300 筆），可以切換「這次提交的變更」（上一版 ↔ 這一版）與「與目前檔案比較」。
  - 「還原成這個版本…」會把目前的檔案改成那個提交的內容，一樣可以復原。
- **差異比對**：
  - 點異動的檔案就開啟比對，可以切換「並排」與「行內」，兩側都有語法高亮。
  - 沒有變動的段落會摺疊（點一下展開），`↑`／`↓` 跳到上一處／下一處變更；雙擊某一行會開啟檔案並跳到那一行。
  - 已暫存：HEAD ↔ 暫存區；變更：暫存區 ↔ 工作目錄；未追蹤：整個檔案視為新增；合併衝突：HEAD ↔ 含衝突標記的工作目錄。
- **Java 執行與偵錯**（Java 檔案）：
  - **▶ 執行／偵錯**：`main` 方法（含 Java 25 的 `void main()`）、JUnit 測試方法（`@Test`、`@ParameterizedTest`…）與測試類別（含 `@Nested`）的行號旁有 ▶，點了選「執行」或「偵錯」。游標所在的目標也可以用快捷鍵執行（見下方表格）。執行前會先儲存修改過的檔案。
  - **更快的編譯與啟動**：javac 由常駐的編譯服務執行（每個 JDK 一個，閒置 10 分鐘後結束），改一個檔案後的編譯不用再等 JVM 與 javac 啟動；常駐服務第一次啟動也用 AppCDS 封存檔（HotSpot JDK 19 以上）或 OpenJ9 的共享類別快取加速；開啟 Java 檔案時就在背景先啟動並暖機，已經執行過的專案存檔時也會在背景先編譯，按下 ▶ 時通常不需要再編譯。執行、偵錯、測試預設加上「啟動加速」（`-XX:TieredStopAtLevel=1 -XX:+UseSerialGC`，VM 選項已指定 JIT 或 GC 時不加），可以在 Java 環境關閉。實測見[設計文件](docs/design/2026-12-16-code-navigation-index.md)。
  - **Maven 相依套件同步**：和執行分開，是獨立的「📦 Maven 相依套件」工作（在執行面板有自己的分頁、輸出與停止按鈕），用 `mvn dependency:build-classpath` 取得相依套件，存在 `.devloop/run/test.cp`；同一個模組同時只跑一個。第一次或 `pom.xml` 改過時，執行會自動啟動（或等待進行中的）同步工作完成後再編譯；也可以從 ▶ 選單或「Java 環境」手動同步。有 `mvnw` 時優先使用。
  - **編譯**：Maven 專案（往上找得到 `pom.xml`）不跑 mvn，只用上面同步好的 classpath 和 javac 編譯改過的檔案與用到它們的檔案，輸出到 `target/classes`、`target/test-classes`。一般專案的原始碼資料夾由 `package` 推算，`lib/`、`libs/` 的 jar 加入 classpath，輸出到 `.devloop/run/`。換了 JDK 會全部重新編譯。編譯錯誤可以點，直接跳到那一行。
  - **JUnit**：用內附的 JUnit Platform Console Launcher 1.11.4 執行（JUnit 5；專案有 JUnit 4 時也能跑），面板的「測試」列出每個測試的通過／失敗／略過、時間與失敗原因，點了跳到測試方法。
  - **中斷點**：點行號放／取消（右鍵有更多選項），編輯時跟著行移動，依專案記住。偵錯中沒有綁定成功的中斷點顯示為空心。
  - **偵錯**：停下來時開啟那個檔案並標示目前的行；面板的「偵錯」可以切換執行緒、點堆疊的每一層，變數樹可以展開 `this`、區域變數、靜態欄位、物件欄位（含父類別）、陣列，以及 `List`、`Set`、`Map` 的內容（顯示 `size`，展開列出元素或 key／value）；字串、包裝型別、列舉直接顯示值。未處理的例外也會停下來。
  - **主控台**：顯示程式輸出（stderr 為紅色），可以輸入文字給 `System.in`；堆疊（`at a.b.C.m(C.java:12)`）可以點。
  - **Java 環境**（狀態列的 ☕，或面板的 ☕）：每個專案可以指定 JDK，例如舊專案用 JDK 8、新專案用 JDK 21；會自動找 `JAVA_HOME`、PATH、`/usr/lib/jvm`、`/Library/Java/JavaVirtualMachines`、`Program Files` 下各家的 JDK、SDKMAN、`~/.jdks`，也可以「加入 JDK…」。另外可以設定 VM 選項、程式參數、測試的 VM 選項、環境變數與工作資料夾。設定存在專案的 `.devloop/` 資料夾：JDK 寫在 `devloop.properties`（和 java-devloop 共用），其他寫在 `editor.properties`；`.devloop/run/` 自動加入 `.devloop/.gitignore`。
  - **附加偵錯器**：在 Java 環境輸入主機與連接埠（預設 `127.0.0.1:5005`，就是 java-devloop 啟動 Spring Boot 時開的偵錯埠），程式重新啟動後會自動重新附加。
- **Java LSP（Eclipse jdt.ls，選用／背景啟用）**：
  - 維持開啟專案即用與原本的 `javacd`／JDWP 編譯偵錯；在狀態列 `⚡ LSP` 或「Java 環境」可手動啟動，或開啟 `codeEditor.javaLspAutoStart` 在背景自動啟動。
  - 自動偵測本機 VS Code／Insiders／Cursor／VSCodium 的 Red Hat Java 擴充、Homebrew `jdtls`、自訂路徑，也支援一鍵下載官方 `jdt.ls`。執行 `jdt.ls` 需要 Java 21+（與專案 JDK 獨立）。
  - 提供即時診斷與問題面板、型別精確跳到定義（含 `jdt://` 函式庫與 JDK 原始碼唯讀分頁）、跳到實作、跳到型別定義、尋找參考、雙向呼叫階層（incoming／outgoing）、工作區符號與檔案大綱整合、自動完成（含 auto-import）、參數提示（Signature Help）、Markdown 懸停說明、跨檔案重新命名（`F2`）、快速修正（支援 `codeAction/resolve` 與 `workspace/executeCommand`）、整理 Import 與程式碼格式化。
- **多語言 LSP 與檔案偵測自動安裝輔助**：
  - 支援 **TypeScript／JavaScript、Vue（Volar）、HTML、CSS／SCSS／Less、JSON／JSONC、Python（Pyright）、Go（`gopls`）、Java（`jdt.ls`）、Bash、YAML、Rust（`rust-analyzer`）、C／C++（`clangd`）** 共 12 種常見語言伺服器。
  - 切換專案或開啟檔案時，依副檔名、特殊檔名、shebang、C/C++ 標頭檔語法與專案特徵檔（`tsconfig.json`、`package.json`、`pyproject.toml`、`go.mod`、`Cargo.toml`、`CMakeLists.txt`、`pom.xml` 等）自動猜測適用的 LSP，並優先沿用本機既有安裝（自訂路徑 → 擴充隔離安裝 → 專案 `node_modules/.bin` → `.venv` → 系統 `PATH`／Homebrew）。
  - 缺少時於狀態列與橫幅提示一鍵安裝（安裝於擴充資料夾 `<dataDir>/lsp/`，不影響系統環境）；也可從專案選單「⋯」→「LSP 語言伺服器與自動安裝輔助…」開啟管理面板，檢視偵測理由、一鍵安裝全部建議、啟停／移除或複製手動安裝指令。
  - 與 Java LSP 共用問題面板（合併多語言錯誤與警告）、即時診斷標示、自動完成、參數提示、Hover、跳到定義／實作／型別定義、尋找參考、呼叫階層、重新命名、快速修正與格式化。見[設計文件](docs/design/2026-12-19-lsp-auto-install.md)。
- **一鍵下載 JDK 與背景快取管理**：
  - 「Java 環境」可一鍵下載官方 Eclipse Adoptium Temurin LTS JDK（`21`、`17`、`11`、`8`），解壓縮並自動註冊於擴充資料夾內，不會改動系統既有 JDK。
  - 切換專案時在背景自動預熱符號索引與常駐 `javac`，啟動時背景清理中斷殘留暫存檔與超過 30 天的舊快取（設定 `codeEditor.backgroundCacheWarmup` 可開關）。
  - 透過專案選單「⋯」→「快取與 Java 環境管理…」、狀態列 `⚡ LSP` 選單或「Java 環境」可檢視各類快取大小並分項／全部清除；清除時一律保留已下載的 JDK、官方 `jdt.ls` 程式本體與專案 `.devloop/*.properties` 設定檔。

## 會讀寫的檔案與執行的程式

- **讀寫**：只讀寫你建立的專案資料夾，以及你用「開啟檔案」或「另存新檔」選擇的檔案。新增、重新命名都限制在專案資料夾內（會解析符號連結，避免跳到專案外）。
  跨檔案取代與 Git 還原也只會寫入專案資料夾內的檔案。符號索引（定義的名稱、行號與那一行的文字）存在擴充的資料夾裡，移除專案時一併刪除。為了「復原」，改寫前的內容會暫時留在記憶體中（不寫到磁碟），關閉後就清除。
- **擴充資料**：專案清單、各專案開著的檔案與展開的資料夾、最近開啟的檔案、自訂的快捷鍵，存在擴充的資料夾（`ctx.storage`）。
- **外部程式**：Git 功能會執行 `git`（`rev-parse`、`status`、`log`、`cat-file`、`ls-files`），**都是只讀取的指令，不會修改暫存區、分支與提交**；還原時由擴充自己寫入工作目錄的檔案，內容以 `git cat-file --filters` 取得，會套用換行轉換與 Git LFS 等過濾器，和 `git checkout` 寫出的內容相同。`status` 以 `GIT_OPTIONAL_LOCKS=0` 執行，不會和你自己的 git 指令搶鎖。找不到 git 時依序嘗試常見的安裝位置，也可以在設定 `codeEditor.gitPath` 指定。
- **反編譯**：開啟 `.class` 時執行 `java -jar vendor/cfr-0.152.jar <檔案> --silent true`（找 Java 時會執行 `java -version`，macOS 另外執行 `/usr/libexec/java_home`）；結果只顯示在分頁中，不寫入任何檔案。
- **終端機**：按「在終端機開啟」時才執行，只開到專案資料夾內的資料夾。macOS 執行 `open -a <App> <資料夾>`；其他平台以那個資料夾為工作目錄啟動終端機程式（見「在終端機開啟」）。設定 `codeEditor.terminal` 填了執行檔路徑時，直接執行那個程式，不帶參數。
- **Java 執行與偵錯**：按 ▶ 或快捷鍵時才執行。用專案指定的 JDK 執行 `javac`、`java`；Maven 專案第一次（或 `pom.xml` 改了）執行 `mvn dependency:build-classpath`（以那個 JDK 為 `JAVA_HOME`），會從 Maven 設定的儲存庫下載相依套件。編譯輸出寫到 `target/`（Maven）或 `.devloop/run/`；設定寫在專案的 `.devloop/`。偵錯時由擴充在 `127.0.0.1` 開一個隨機埠等程式連進來（JDWP），附加時只連到你輸入的主機與連接埠。JUnit 報表寫在暫存資料夾，讀完就刪除。
- **網路**：除了 Maven 下載相依套件，以及使用者主動點擊下載官方 `jdt.ls` 或 Eclipse Adoptium Temurin JDK 之外不連網。
- **其他擴充**：分享 Markdown／CSV／JSON 時，把檔案內容（`tooldock.text`）或轉換後的表格（`tooldock.table`）交給你選的工具，交換包裡另外帶檔名與專案內的相對路徑。和 Git 工具互相開啟專案時透過平台的資料交換，格式是 Git 工具定義的 `git-tool.project`；交給 Git 工具的只有專案名稱與資料夾路徑。從 `.tdx` 交換檔收到的專案（別人分享的）不會在這裡開啟，請先用 Git 工具複製。

## 限制

- 檔案超過 50 MB，或前 8 KB 有 NUL 字元（二進位檔）時不顯示內容，可以改用預設應用程式開啟。
- 超過 1.5 MB 或 3 萬行的檔案不做語法高亮，以純文字編輯。
- 不是合法 UTF-8 的檔案以 Big5 解碼並設為唯讀（Node.js 沒有 Big5 編碼器，存回去會變亂碼）；另存新檔會存成 UTF-8。UTF-16 檔案同樣為唯讀。
- 差異比對超過 2,000 處差異時，中間整段視為刪除後新增。
- 符號搜尋與呼叫階層同樣不分析型別：`repo.save()` 也會被當成呼叫任何一個叫 `save` 的方法（依呼叫端有沒有提到定義所在的類別或子類別分成兩組）；透過介面、反射、lambda 變數或框架（例如 Spring 的 `@EventListener`）呼叫的不會被找到。各語言用定義規則找方法，寫在一行裡的短方法（`void x() { … }` 不在行首）可能不被當成呼叫者，改列在所在的類別下。
- 跳到定義是依名稱比對，不懂型別：`a.save()` 會列出所有叫 `save` 的定義（同檔案與 import 的檔案排在前面）。超過 2 MB 的檔案不建立索引；寫在註解裡的定義寫法也可能被列出。
- 反編譯只處理單一 `.class` 檔，不能直接瀏覽 `.jar`；反編譯的結果不一定能重新編譯。
- 跨檔案搜尋不搜尋超過 10 MB 的檔案與二進位檔，最多列出 2 萬筆結果、搜尋 10 萬個檔案。Big5、UTF-16 等唯讀編碼的檔案可以搜尋，但不能取代。
- 不提供暫存、提交、取消暫存等會修改暫存區或分支的 Git 操作，請使用 Git 工具擴充（可以從專案選單直接開啟同一個專案）。
- Java 執行只支援 Maven 與一般專案（`lib/` 放 jar），還不支援 Gradle 的相依套件；Maven 多模組專案中，模組相依的其他模組需要先 `mvn install`。增量編譯只重新編譯改過的檔案與直接用到它們的檔案，改了常數或介面而影響到更遠的檔案時，請刪除 `target/classes`（一般專案是 `.devloop/run/classes`）後再執行，會全部重新編譯。
- 偵錯時變數只能看、不能修改，也還不支援條件中斷點與運算式求值；`List`／`Map` 的內容是呼叫 `toArray()`／`entrySet()` 取得的，只對 `java.util` 的集合這樣做（不會執行你自己的程式碼）。
- 切換專案時 Git 工具不會自動跟著切換，需要用「在 Git 工具開啟」。符號連結與子模組不能在這裡還原。

## 預設快捷鍵

macOS 以 `⌘`、Windows／Linux 以 `Ctrl` 表示。都可以在「鍵盤快捷鍵」面板修改。

| 功能 | macOS | Windows／Linux |
|---|---|---|
| 儲存／另存新檔 | `⌘S`／`⌥⌘S` | `Ctrl+S`／`Ctrl+Alt+S` |
| 新增未命名檔案／開啟檔案 | `⌘N`／`⌘O` | `Ctrl+N`／`Ctrl+O` |
| 搜尋檔名 | `⌘P` | `Ctrl+P` |
| 尋找／取代 | `⌘F`／`⌥⌘F` | `Ctrl+F`／`Ctrl+H`、`Ctrl+Alt+F` |
| 下一個／上一個符合的項目 | `⌘G`、`F3`／`⇧⌘G`、`⇧F3` | `F3`／`Shift+F3` |
| 在專案中搜尋／取代 | `⇧⌘F`／`⇧⌘H` | `Ctrl+Shift+F`／`Ctrl+Shift+H` |
| 前往行 | `⌃G`、`⌘L` | `Ctrl+G`、`Ctrl+L` |
| 跳到定義／尋找所有參考 | `F12`／`⇧F12` | `F12`／`Shift+F12` |
| 搜尋符號（整個專案、類別成員）／目前檔案的符號 | `⌘T`／`⇧⌘O` | `Ctrl+T`／`Ctrl+Shift+O` |
| 呼叫階層（誰呼叫這個方法） | `⌥⇧H` | `Alt+Shift+H` |
| Java LSP：自動完成／參數提示 | `⌃Space`／`⇧⌘Space` | `Ctrl+Space`／`Ctrl+Shift+Space` |
| Java LSP：檢視型別與說明（Hover） | `⌥I` | `Alt+I` |
| Java LSP：跳到實作／型別定義 | `⌘F12`／`⌥F12` | `Ctrl+F12`／`Alt+F12` |
| Java LSP：重新命名符號／快速修正 | `F2`／`⌘.` | `F2`／`Ctrl+.` |
| Java LSP：整理 Import／格式化 | `⌥⇧O`／`⌥⇧F` | `Alt+Shift+O`／`Alt+Shift+F` |
| Java LSP：問題面板／上一個・下一個問題 | `⇧⌘M`／`⌥⇧F8`・`⌥F8` | `Ctrl+Shift+M`／`Alt+Shift+F8`・`Alt+F8` |
| 回到上一個／前往下一個位置 | `⌃-`／`⌃⇧-` | `Alt+←`／`Alt+→` |
| 切換行註解 | `⌘/` | `Ctrl+/` |
| 切換自動換行 | `⌥Z` | `Alt+Z` |
| 選取字／加入下一個相同的文字 | `⌘D` | `Ctrl+D` |
| 選取所有相同的文字 | `⌘F2` | `Ctrl+F2` |
| 在上一行／下一行加游標 | `⌥⌘↑`／`⌥⌘↓` | `Ctrl+Alt+↑`／`Ctrl+Alt+↓` |
| 列選取（往上下左右擴大） | `⇧⌥⌘` + 方向鍵 | `Ctrl+Shift+Alt` + 方向鍵 |
| 在選取的每一行行尾加游標 | `⌥⇧I` | `Alt+Shift+I` |
| 鍵盤快捷鍵 | `⌘K` | `Ctrl+K` |
| 執行／偵錯游標所在的 main 或測試 | `⌃⇧R`／`⌃⇧D` | `Ctrl+Shift+F10`／`Ctrl+Shift+F9` |
| 重新執行／重新偵錯上一次 | `⌃R`／`⌃D` | `Shift+F10`／`Shift+F9` |
| 停止 | `⇧F5` | `Shift+F5` |
| 切換中斷點 | `⌘F8` | `Ctrl+F8` |
| 偵錯：跳過（下一行） | `F8` | `F8`、`F10` |
| 偵錯：進入方法／跳出方法 | `F7`／`⇧F8` | `F7`、`F11`／`Shift+F8`、`Shift+F11` |
| 偵錯：繼續執行 | `F9`、`⌥⌘R` | `F9` |
| 偵錯：執行到游標 | `⌥F9` | `Alt+F9` |
| 顯示／隱藏執行面板 | `⌘J` | `Ctrl+J` |

> 執行與偵錯的快捷鍵和 IntelliJ IDEA 相同（macOS 用 IntelliJ 的 macOS 配置）；偵錯的按鍵只在程式暫停時有作用，其他時候不攔截。macOS 的 F7～F9 可能是媒體鍵，需要同時按 `fn`，或在系統設定改成標準功能鍵。

> 1.0.0 的「另存新檔 `⇧⌘S`」與 macOS 的「取代 `⌘H`」其實會被 ToolDock 選單攔截（分別開啟擴充商店、隱藏 ToolDock），所以預設改為 `⌥⌘S` 與 `⌥⌘F`。

## 設定

| 設定 | 預設 | 說明 |
|---|---|---|
| `codeEditor.fontSize` | 13 | 字級（像素） |
| `codeEditor.tabSize` | 4 | Tab 寬度 |
| `codeEditor.insertSpaces` | true | 按 Tab 時插入空白 |
| `codeEditor.wordWrap` | false | 自動換行 |
| `codeEditor.exclude` | `node_modules, .git, .svn, .hg, .DS_Store, Thumbs.db, __pycache__` | 檔案樹排除，逗號分隔，可用 `*` |
| `codeEditor.searchExclude` | `Pods, DerivedData, .build, .expo, .next, .nuxt, .gradle, .dart_tool, .venv, venv, bower_components, coverage, *.min.js, *.min.css, *.map` | 跨檔案搜尋與跳到定義不看的檔案或資料夾，逗號分隔，語法同 `.gitignore`（名稱比對任何一層，含 `/` 的路徑從專案根目錄算起） |
| `codeEditor.searchUseGitignore` | true | 跨檔案搜尋與跳到定義略過 `.gitignore` 忽略的檔案 |
| `codeEditor.searchIndex` | true | 跨檔案搜尋使用字詞索引，先排除一定不含查詢字詞的檔案（規則運算式不適用） |
| `codeEditor.gitPath` | （空白） | git 執行檔，留空時自動尋找 |
| `codeEditor.javaPath` | （空白） | 反編譯用的 java 執行檔或 JDK 資料夾，留空時自動尋找；有設定時只用這個路徑 |
| `codeEditor.javaLspAutoStart` | false | 開啟 Java 檔案時在背景自動啟動 Java LSP（`jdt.ls`） |
| `codeEditor.javaLspPath` | （空白） | `jdt.ls` 安裝路徑（資料夾、VS Code `redhat.java-*` 或 launcher jar），留空時自動偵測 |
| `codeEditor.javaLspJavaPath` | （空白） | 啟動 `jdt.ls` 用的 Java 執行環境（需 Java 21+），留空時自動尋找 |
| `codeEditor.javaLspVmArgs` | `-Xmx1G` | 啟動 `jdt.ls` 的 JVM 參數 |
| `codeEditor.lspAutoSuggest` | true | 開啟專案或檔案時自動偵測並提示安裝缺少的常見語言 LSP |
| `codeEditor.lspAutoStart` | true | 開啟檔案時自動在背景啟動已安裝的語言伺服器（Java 由 `javaLspAutoStart` 獨立控制） |
| `codeEditor.lspAutoInstall` | false | 缺少支援的 LSP 時在背景自動安裝至擴充隔離目錄（預設為提示後由使用者點擊確認） |
| `codeEditor.lspPaths` | （空白） | 自訂各語言 LSP 執行檔路徑的 JSON 物件，留空時自動偵測 |
| `codeEditor.backgroundCacheWarmup` | true | 切換專案時在背景預熱索引與常駐 `javac`，並定期清理過期或殘留快取 |

## 測試

```bash
npm test
```

測試編輯核心（語言判斷、高亮分行、縮排、註解、Myers 差異比對與摺疊、變更分段、搜尋與取代字串、檔案篩選樣式、各語言的定義規則、import 來源與定義排序）、符號索引（增量更新、排除、不分大小寫）、class 檔大綱與 CFR 反編譯（需要 JDK，沒有時略過）、檔案讀寫（CRLF、BOM、二進位、Big5、路徑限制）、跨檔案搜尋與取代（排除、取消、原文檢查、復原、worker 平行處理的結果與單執行緒相同），以及在暫存的 Git 儲存庫中實際執行異動清單、三種比對、整檔與逐段還原、檔案歷史與還原成歷史版本；從其他工具開啟專案（路徑檢查、拒絕交換檔、選擇現有專案）。需要安裝 git。

另外測試程式碼導覽（字詞索引的篩選不會漏掉結果、大綱、呼叫點與呼叫者分組、子類別判斷、符號搜尋與類別成員、有無索引的搜尋結果相同）與常駐 javac（JDK 8 與 21，位置自動尋找，也可以用環境變數 `TOOLDOCK_TEST_JDK8`、`TOOLDOCK_TEST_JDK21` 指定：編譯、錯誤格式、classpath 改變、程序結束後重新啟動）。

效能評估（不在 `npm test` 裡）：

```bash
node scripts/bench-index.js <專案資料夾>   # 索引：建立時間、搜尋有無索引、找呼叫者、符號搜尋，系統有 rg 時一併對照（--rg 指定路徑，例如 VS Code 內建的 rg）
node scripts/bench-java.js                # Java：編譯、執行、偵錯（建立 Spring Boot 測試專案，需要 mvn）
node scripts/bench-vscode-java.js --jdk <JDK>   # 和 VS Code＋Red Hat Java＋Debugger for Java 比較（直接驅動已安裝擴充的 jdt.ls 與 java-debug）
node scripts/bench-compile.js --jdk <JDK> [--vendors <JDK>,<JDK>] [--ecj <ecj.jar>]   # 編譯器本身：javac 參數、ECJ、JVM 啟動參數、不同廠牌的 JDK
```

## 開發

需要先安裝 ToolDock 和 Node.js 18 以上。

| 指令 | 說明 |
|---|---|
| `npm run dev` | 以開發模式啟動 ToolDock 並載入這個擴充。存檔後會自動重新載入後端和畫面 |
| `npm run debug` | 同上，並開啟後端偵錯埠 `127.0.0.1:9229` |
| `npm run validate` | 檢查 manifest、檔案和相依套件 |
| `npm run pack` | 打包成 `dist/code-editor-<版本>.tbx`，只含正式相依 |
| `npm run install-local` | 打包並安裝到本機的 ToolDock |

開發模式使用獨立的資料目錄（`ToolDock-ExtDev`），可以和平常使用的 ToolDock 同時開啟。

> 1.9.0 起這個 repo 是唯一的原始碼。ToolDock repo 的自我測試會從平台 repo 旁的這個資料夾以連結方式安裝，測試畫面與 Git 比對，修改後可以在 ToolDock repo 執行 `npm run selftest` 一併確認。

## 發佈

推送 `v*` tag 後，GitHub Actions（`.github/workflows/release.yml`）會自動驗證、執行測試、打包、簽章，並建立 GitHub Release。ToolDock 商店會從 Release 下載並驗證簽章。

```bash
npm version patch        # 或 minor / major；會更新 package.json 並建立 v<版本> tag
git push --follow-tags
```

需要的設定（repo → Settings → Secrets and variables → Actions）：

| 種類 | 名稱 | 內容 |
|---|---|---|
| Secret | `TOOLDOCK_SIGNING_KEY` | ToolDock 發佈金鑰的私鑰（PEM 檔完整內容） |
| Variable | `TOOLDOCK_PUBLIC_KEY` | 公鑰字串，CI 發佈前會再驗證一次 |

Release 會附上 `code-editor-<版本>.tbx`、`.tbx.sha256`、`.tbx.sig`。詳見 ToolDock 的 [docs/RELEASE.md](https://github.com/tooldock-dev/tooldock-releases/blob/main/docs/RELEASE.md)。

## 專案結構

```
backend/
  index.js      啟用、專案清單、畫面呼叫的方法、指令
  files.js      目錄列表、檔名搜尋、讀寫、新增與重新命名
  search.js     跨檔案搜尋與取代（可用索引先篩選檔案）、搜尋 worker 池
  search-scan.js  搜尋單一檔案：讀檔、判斷二進位、解碼、比對（主執行緒與 worker 共用）
  search-worker.js  搜尋 worker：一次處理一批檔案
  ignore.js     搜尋範圍：搜尋排除設定與 .gitignore 規則
  edits.js      改寫檔案前的備份與復原
  cache.js      背景快取預熱、殘留與過期清理、分項／全部清除快取
  symbols.js    索引：定義（跳到定義、符號搜尋）、每個檔案的字詞（搜尋篩選、找呼叫者）
  decompile.js  .class 反編譯（CFR），找 Java
  classfile.js  .class 解析，沒有 Java 時顯示類別結構
  git.js        git status 解析、比對兩側的內容、還原、檔案歷史
  project.js    接收 Git 工具的專案交換格式 git-tool.project
  lsp/
    protocol.js 共用 LSP JSON-RPC 資料結構轉換工具
    catalog.js  12 種常見語言伺服器目錄與檔案／專案偵測引擎
    installer.js 跨平台本機偵測、前置檢查與隔離目錄一鍵安裝／移除
    client.js   通用多語言 LSP 用戶端
    manager.js  多語言 LSP 生命週期管理、安裝去重與安全寫回 WorkspaceEdit
  java/
    jdks.js     找電腦上的 JDK、讀版本
    jdk-install.js  一鍵下載官方 Eclipse Adoptium Temurin LTS JDK
    props.js    專案的 .devloop 設定（JDK、VM 選項、程式參數）
    build.js    javac 增量編譯（不執行 mvn）
    maven.js    Maven 相依套件同步（mvn dependency:build-classpath 與快取）
    javacd.js   常駐 javac（每個 JDK 一個 JavacServer 程序）、預先暖機
    JavacServer.java  常駐 javac 的 Java 端（第一次使用時用專案的 JDK 編譯）
    run.js      執行 main 與 JUnit、偵錯啟動、附加、主控台
    jdwp.js     JDWP 協定用戶端（不依賴套件）
    debugger.js 中斷點、步進、堆疊、變數與物件展開
    lsp-rpc.js  LSP JSON-RPC 2.0 分框連線
    lsp-install.js  Eclipse jdt.ls 偵測、Java 21+ 選擇與一鍵下載
    lsp-client.js   jdt.ls 用戶端與 LSP 轉換工具
    lsp-manager.js  專案 LSP 生命週期、路徑正規化與安全寫回 WorkspaceEdit
ui/
  index.html    畫面
  app.css       樣式（含深淺色語法顏色與差異配色）
  app.js        專案、檔案樹、編輯器、分頁、尋找取代、跨檔案搜尋、符號搜尋、呼叫階層、Git、差異比對、還原與檔案歷史
  java.js       Java 行號列（▶、中斷點）、執行面板（主控台、偵錯、測試、問題）、Java 環境與快取管理
  java-lsp.js   Java LSP 介面（診斷、定義／實作／型別定義、補完、參數提示、Hover、重構、格式化、問題面板）
  lsp.js        多語言 LSP 管理面板、自動偵測提示、一鍵安裝輔助與編輯器整合
  code-core.js  純函式：語言判斷、高亮分行、縮排、註解、Myers 差異比對、搜尋與取代、檔案篩選樣式、定義規則與排序
vendor/
  cfr-0.152.jar CFR 反編譯器（MIT 授權，見 vendor/README.md 與 CFR-LICENSE.txt）
  junit-platform-console-standalone-1.11.4.jar  JUnit Console Launcher（EPL-2.0，見 JUNIT-LICENSE.md）
test/
```

## Java 自動更新工具（java-devloop）

`java-devloop/` 是獨立的 Java 工具，不屬於這個擴充，也不會打包進 `.tbx`。它是給 Spring Boot 專案用的本機常駐服務：第一次用 mvn 建置，之後的異動用 javac 增量編譯並打包成新 jar；最後一次異動後 30 秒沒有新異動，才交換 jar、重啟子程序。另外提供父子程序管理、偵錯埠、JUnit、設定檔與網頁介面。使用方式見 [java-devloop/README.md](java-devloop/README.md)，設計與性能評估見 [docs/design/2026-12-15-java-devloop.md](docs/design/2026-12-15-java-devloop.md)。

## 授權

使用的 highlight.js 採 BSD-3-Clause 授權，授權條款隨套件附在 `node_modules/highlight.js/LICENSE`。

附帶的 CFR 0.152（Lee Benfield）採 MIT 授權，未經修改，取自 Maven Central；來源、SHA-1／SHA-256 與授權條款見 `vendor/README.md`、`vendor/CFR-LICENSE.txt`。
