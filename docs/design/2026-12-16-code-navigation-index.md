# 程式碼導覽與索引：搜尋檔案、查找方法、找呼叫者；Java 編譯、執行、偵錯速度

日期：2026-12-16

## 目的

- 大型專案裡要能快速找到檔案、找到某個類別有哪些方法、找到某個方法是誰呼叫的（一層一層往上追到進入點）。
- 評估「建立索引」能不能讓搜尋變快、快多少、代價是什麼，用實際的大型專案量測。
- 比較對象是 VS Code＋Red Hat Java 擴充（Language Support for Java）＋Debugger for Java：Java 的編譯、啟動執行、啟動偵錯要比它快。

## 範圍

| 功能 | 操作 | 說明 |
|---|---|---|
| 搜尋檔名 | `⌘P`（已有） | 檔案清單只讀一次放在記憶體，模糊比對；不需要另外的索引 |
| 搜尋符號（整個專案） | `⌘T` | 方法、函式、類別、欄位；名稱片段、駝峰字首（`gU` → `getUser`）、依序出現的字母 |
| 類別的成員（查找物件的方法） | `⌘T` 輸入 `類別.`、`類別.方法` | 例如 `UserService.` 列出所有成員；`#`、`::` 也可以 |
| 目前檔案的大綱 | `⇧⌘O` | 依所在類別縮排，輸入篩選 |
| 呼叫階層（誰呼叫這個方法） | `⌥⇧H`，側欄「呼叫」 | 每個呼叫者、所在類別、次數；展開繼續往上找；遞迴標示 |
| 跨檔案搜尋 | `⇧⌘F`（已有） | 新增：用索引先排除一定不含查詢字詞的檔案（`codeEditor.searchIndex`） |
| Java 編譯／執行／偵錯 | ▶（已有） | 新增：常駐 javac、開檔時預先暖機、存檔時背景預先編譯、啟動加速參數 |

## 和 VS Code（Red Hat Java）的做法比較

| | VS Code＋Red Hat Java | 這個編輯器 |
|---|---|---|
| 程式碼理解 | Eclipse JDT 語言伺服器（jdt.ls），完整的型別分析 | 不分析型別：各語言的定義規則＋文字分析 |
| 開啟專案後可以用 | jdt.ls 啟動並匯入 Maven／Gradle 專案、建置 workspace 之後 | 立刻可以；第一次查詢時建立索引（spring-framework 3～4.3 秒），之後重新啟動只要載入存檔（0.4～0.6 秒） |
| 常駐記憶體 | jdt.ls 是另一個 JVM（預設 `-Xmx2G`） | 索引在擴充的 Node 程序裡（spring-framework：字詞袋 13 MB、存檔 32 MB）；常駐 javac 每個 JDK 一個 JVM，閒置 10 分鐘結束 |
| 跨檔案搜尋 | ripgrep（原生程式、多執行緒、沒有索引） | 字詞索引篩選＋沿用索引的檔案清單＋worker threads 平行讀檔比對 |
| 呼叫階層 | 精確（依型別） | 依名稱，加上「呼叫端有沒有提到定義所在的類別或子類別」排序分組 |
| 編譯 | jdt.ls 內的 ECJ，存檔時自動增量編譯 | 專案指定 JDK 的 javac（和 Maven 相同的編譯器），常駐服務＋存檔時背景編譯 |
| 執行與偵錯 | 由 jdt.ls 解析 main 類別與 classpath，再經 java-debug 啟動 JVM | 自己的 JDWP 用戶端；classpath 快取在 `.devloop/run/` |

結論：VS Code 的優點是型別精確，代價是一定要先等語言伺服器啟動與匯入專案。這裡選擇「不需要等待」：導覽功能不分析型別，但用索引把速度做到幾百毫秒以內，並如實標示哪些結果可能是同名的其他方法。

## 設計

### 索引：一份索引、三種用途

沿用跳到定義的符號索引（`backend/symbols.js`），每個檔案多記兩樣東西：

1. **字詞袋**（`code-core.wordBlob`）：檔案中所有不重複的字詞（連續的 `[A-Za-z0-9_]`）轉小寫，以 `\n` 串成一個字串 `"\nfoo\nbar\n"`。判斷檔案有沒有某個字就是 `blob.includes("\nfoo\n")`。
   - 為什麼不用倒排索引（字詞 → 檔案清單）：每個字詞一個 `Set` 在 V8 上很佔記憶體（spring-framework 約 300 萬個項目），而且增量更新時要逐一移除舊的項目。字詞袋是一個字串，更新時整個換掉；逐檔 `includes` 對 1 萬多個檔案只要幾毫秒到十幾毫秒，相對於讀檔可以忽略。
   - 字詞超過 6 萬個的檔案（產生出來的檔案）、超過 2 MB、二進位檔記為「不知道」，搜尋時照常讀檔。
   - 所有文字檔都有字詞袋（不只程式檔），所以 Markdown、XML、YAML 的搜尋也受惠。
2. **大綱**（`code-core.outline`）：定義（`symbolsIn` 的結果）加上所在的類別 `owner`。範圍的判斷：大括號語言找 `{ … }`（先把註解與字串換成空白，`blankCode`），Python 依縮排，Ruby／Lua 到下一個定義為止。

保持最新的方式和原本相同（修改時間與大小、檔案監看、擴充自己寫入時直接通知、存檔在擴充資料夾）。另外 Linux 在 Node 20 以上也開啟遞迴監看：沒有監看時每次查詢前要檢查每個檔案的修改時間（spring-framework 約 90 ms），有監看時是 0。監看發生錯誤（例如超過 inotify 上限）時自動改回每次檢查。

### 搜尋的預先篩選為什麼不會漏掉結果

查詢字串（非規則運算式）切成英數字段落，例如 `repo.findById(x` → `repo`、`findById`、`x`。檔案裡任何一處符合的文字中：

- 每個段落一定落在檔案的同一個字詞內（段落內都是字詞字元）；
- 段落在查詢中左邊是分隔字元（或開啟「整個字相符」）時，檔案裡那個位置左邊也一定是分隔字元，也就是字詞的開頭；右邊同理。

所以中間的段落必須是完整的字詞（`\nfindbyid\n`），開頭的段落是某個字詞的結尾（`repo\n`），最後的段落是某個字詞的開頭（`\nx`），只有一段時是某個字詞的子字串。檔案的字詞袋不包含其中任何一個，這個檔案就不可能符合，可以不讀。
大小寫：字詞袋與查詢都轉小寫，只會多讀（區分大小寫的比對在讀檔後進行）。只有 ASCII 英數字當作字詞字元，非 ASCII 字元一律是分隔字元，小寫轉換不會改變長度，也和 RegExp 的 `i` 一致。
測試（`test/code-nav.test.js`）以多種文字×查詢×整個字×大小寫組合驗證「有符合的檔案一定通過篩選」，並在真實專案上比對有無索引的結果筆數相同（`scripts/bench-index.js` 不同時會中止）。

索引還沒建立時（剛開啟專案的第一次搜尋），照常讀每個檔案，同時在背景建立索引，不讓第一次搜尋多等。

### 找呼叫者

1. 從索引挑出字詞袋含有方法名稱的程式檔（不知道的檔案也讀）。
2. 每個候選檔案：`blankCode` 去掉註解與字串，找 `name(`、`name<T>(`、`name?.(`、Java／C# 的 `::name`；排除定義本身（大綱裡的位置）與 `def name(`、`function name(` 等寫法。
3. 每個呼叫點以大綱的範圍找出所在的函式（最內層）與類別，依函式分組。
4. 判斷「很可能是呼叫這個方法」：呼叫端的檔案提到定義所在的類別，或它的子類別、實作類別（從索引中類別宣告那一行的 `extends`／`implements`／`:` 往下找，最多 500 個）。其餘歸到「可能是其他同名方法」。
5. 畫面展開一個呼叫者時，用它的名稱與類別再做一次，形成呼叫階層；祖先中出現過的標示「遞迴」不再展開，最多 12 層。

尚未儲存的分頁由畫面用同一套函式分析編輯器內容，後端略過這些檔案。

### 符號搜尋與類別成員

索引裡每個定義都有 `owner`，查詢 `類別.方法` 時類別名稱要相同、字首或駝峰字首（分數 ≥ 600），方法名稱模糊比對；`類別.` 列出所有成員。分數：完全相同 1000、字首 800、駝峰字首 600、子字串 400、依序出現的字母 100 以下；大小寫完全相符加分，同分時名稱短、路徑短的在前。

## 索引評估（實測）

`node scripts/bench-index.js <專案> --runs 3`，專案為 spring-framework（淺層 clone，11,474 個檔案，其中 9,302 個 `.java`，94 MB）。

- 機器：linux x64、4 核、Node v22.23.5；每項取 3 次中位數（已暖身，檔案在作業系統快取中）
- 檔案：11368 個進入索引（6 個太大或二進位，搜尋時照常讀檔），符號 141291 個

#### 建立與維護索引

| 項目 | 時間 | 備註 |
|---|---|---|
| 第一次建立（讀取＋解析每個檔案） | 4334 ms | 解析（字詞袋＋大綱）佔 2655 ms |
| 重新啟動：載入存檔＋全面檢查 | 566 ms | 存檔 32.0 MB；字詞袋 13.2 MB |
| 沒有變動時更新索引（有檔案監看：只處理變動） | 0.0 ms | 每次查詢前都會做 |
| 記憶體（整個 Node 程序） | heap 181 MB、RSS 304 MB | |

#### 跨檔案搜尋：每次讀檔 vs 字詞索引篩選

| 查詢 | 符合 | 讀檔（無索引） | 讀檔（索引） | 無索引 | 索引 | 加速 | ripgrep（VS Code） |
|---|---|---|---|---|---|---|---|
| 少見的名稱 `ConfigurableListableBeanFactory` | 281 | 11362 | 94 | 1131 ms | 79.5 ms | 14.2× | 35.6 ms |
| 中等 `getBean`（整個字） | 5016 | 11362 | 610 | 1315 ms | 153 ms | 8.6× | 45.1 ms |
| 常見 `String`（整個字） | 20000（上限） | 3680 | 1965 | 489 ms | 304 ms | 1.6× | 138 ms |
| 片語 `.getBean(` | 4654 | 11362 | 610 | 1253 ms | 162 ms | 7.7× | 42.6 ms |
| 字首 `Reactive`（不分大小寫） | 5759 | 11362 | 1219 | 1228 ms | 217 ms | 5.7× | 48.1 ms |
| 不存在 `zzqqNotThere` | 0 | 11362 | 0 | 1199 ms | 60.3 ms | 19.9× | 35.8 ms |
| 規則運算式 `get\w+Bean`（不適用索引） | 1738 | 11362 | 11362 | 1324 ms | 1372 ms | 1.0× | 53.0 ms |

「索引」欄的時間包含每次查詢前的更新索引。「（上限）」表示達到 20000 筆的列出上限，提早停止。

#### 程式碼導覽

| 功能 | 查詢 | 結果 | 時間 | 備註 |
|---|---|---|---|---|
| 找呼叫者（索引） | `getBean` | 4737 處、2705 個函式 | 481 ms | 分析 587／11368 個檔案；不用索引 4877 ms |
| 找呼叫者（索引） | `refresh` | 894 處、855 個函式 | 246 ms | 分析 313／11368 個檔案；不用索引 4779 ms |
| 找呼叫者（索引） | `resolveEmbeddedValue` | 20 處、17 個函式 | 35.0 ms | 分析 17／11368 個檔案；不用索引 4988 ms |
| 符號搜尋 | `BeanFactory` | 687 個 | 128 ms | |
| 符號搜尋 | `gBN` | 3662 個 | 129 ms | |
| 符號搜尋 | `AbstractApplicationContext.` | 139 個 | 99.7 ms | |
| 符號搜尋 | `DefaultListableBeanFactory.getBean` | 69 個 | 116 ms | |
| 跳到定義 | `getBean` | 53 個 | 8.5 ms | |
| 跳到定義 | `BeanFactory` | 1 個 | 5.9 ms | |

### 結論：要建立索引

- **跨檔案搜尋**：一般的名稱、片語查詢快 5.7～20 倍（1.1～1.3 秒 → 60～220 毫秒），查詢越少見越快；結果和不用索引完全相同。很常見的字（例如 `String`）候選檔案多，只快約 1.6 倍；規則運算式不適用。
- **找呼叫者**：只需要分析含有名稱的檔案，快 10～140 倍（約 5 秒 → 35～480 毫秒）。沒有索引時這個功能在大型專案上幾乎不能用。
- **跳到定義、符號搜尋**：在記憶體裡比對，6～130 毫秒。
- **代價**：第一次建立 3～4.3 秒（之後重新啟動 0.4～0.6 秒）、存檔 32 MB、記憶體裡的字詞袋約 13 MB。和跳到定義共用同一份索引，不另外多讀一次檔案。
- **和 VS Code 的 ripgrep 相比**：上表（Linux 雲端環境）時 ripgrep 仍快 1.7～4.5 倍。之後做了下一節的三項改進，在 macOS 上用索引的搜尋已經比 VS Code 內建的 rg 快 4～38 倍（規則運算式 1.3 倍，見下一節）。

## 跨檔案搜尋追上 ripgrep（1.8.0）

### 時間花在哪裡

在 macOS（Apple Silicon，10 核）上量 spring-framework 每個階段（一次走完 11,410 個檔案，毫秒）：

| 階段 | 時間 | 說明 |
|---|---|---|
| 走資料夾、套用 .gitignore（`listFiles`） | 117～163 | 每次搜尋都做；索引裡其實已經有同一份清單 |
| 同步讀所有檔案 | 354～385 | macOS 開檔比 Linux 慢；主執行緒的非同步讀檔每個檔案要往返 4 次 |
| `decodeText` | 140～188 | 其中解碼只佔 12～16；其餘是判斷換行字元的兩個規則運算式（搜尋用不到） |
| 比對 `getBean`（整個字） | 36～42 | |

### 改進

1. **搜尋用的解碼**（`files.decodeForSearch`）：文字和 `decodeText` 完全相同（位置仍對應編輯器），但不判斷換行字元；沒有 `\r` 時也不做取代。
2. **沿用索引的檔案清單**：`symbols.wordFilter` 回傳的篩選器多了 `key`（範圍）與 `list()`。搜尋範圍和索引相同時（預設的「套用搜尋排除與 .gitignore」）直接用索引的清單，不再走資料夾；索引在查詢前已經更新過（檔案監看或全面檢查），新增、刪除的檔案都在裡面。索引多記每個檔案是不是符號連結，指到專案外面的檢查照舊。規則運算式不篩選檔案，但也沿用清單。
3. **worker threads**（`backend/search-worker.js`、`search-scan.js`）：主執行緒先挑出要讀的檔案（排除、篩選、字詞袋），超過 64 個時分批交給 worker（最多 8 個、依核心數），每批 4～64 個檔案，worker 同步讀檔、解碼、比對後整批回傳。主執行緒照舊處理 20000 筆上限、逐步回報與取消（新搜尋開始時舊的不再派送）。worker 閒置 1 分鐘後結束；建立失敗或當掉時改回主執行緒的非同步讀檔，結果相同（測試比對兩種方式的結果完全一致）。

沒有採用「系統有 `rg` 時交給它」：要把位元組位置換算成字元位置、處理 Big5／UTF-16 與 CRLF，`.gitignore` 與搜尋排除的規則也要和檔案樹完全一致；而且使用者的電腦不一定有 rg。上面三項已經比 rg 快。

### 實測（macOS）

`node scripts/bench-index.js ~/bench/spring-framework --runs 5 --rg "<VS Code>/Contents/Resources/app/node_modules.asar.unpacked/@vscode/ripgrep-universal/bin/darwin-arm64/rg"`

- 機器：darwin arm64、10 核、Node v22.22.2；搜尋 worker 8 個；ripgrep 15.0.0（VS Code 內建）；每項 5 次中位數
- 「之前」是 1.7.0 的程式（commit 67b5f80）在同一台機器上的結果

| 查詢 | 無索引（之前） | 無索引（之後） | 索引（之前） | 索引（之後） | ripgrep（VS Code） |
|---|---|---|---|---|---|
| 少見的名稱 `ConfigurableListableBeanFactory` | 877 ms | 381 ms | 154 ms | **14.1 ms** | 188 ms |
| 中等 `getBean`（整個字） | 752 ms | 308 ms | 195 ms | **30.3 ms** | 206 ms |
| 常見 `String`（整個字，到 20000 筆上限） | 327 ms | 234 ms | 316 ms | **63.4 ms** | 275 ms |
| 片語 `.getBean(` | 839 ms | 545 ms | 196 ms | **62.8 ms** | 270 ms |
| 字首 `Reactive`（不分大小寫） | 897 ms | 357 ms | 224 ms | **45.7 ms** | 203 ms |
| 不存在 `zzqqNotThere` | 803 ms | 366 ms | 121 ms | **5.2 ms** | 199 ms |
| 規則運算式 `get\w+Bean`（不篩選檔案） | 822 ms | 305 ms | 753 ms | **176 ms** | 221 ms |

- 使用索引（預設）時快 3～23 倍，**比 VS Code 的 rg 快 1.3～38 倍**；規則運算式不篩選檔案，但省下走資料夾的時間，也比 rg 快。
- rg 的時間是直接執行 `rg --json`，不含 VS Code 搜尋畫面本身的處理，實際在 VS Code 裡更慢。
- 沒有索引時（剛開啟專案的第一次搜尋）也快 1.4～2.7 倍，和 rg 同一個等級。
- 這台機器上建立索引 5.9 秒、重新啟動 0.5 秒；找呼叫者、符號搜尋、跳到定義的數字和 Linux 相近（35～470 ms、110～130 ms、4 ms）。

## Java 編譯、執行、偵錯速度

### VS Code 的時間花在哪裡

VS Code＋Red Hat Java 按下 Run／Debug 前，以下步驟必須完成（架構上的必經步驟）：

1. 啟動 jdt.ls（一個 JVM）並匯入 Maven／Gradle 專案：每次開啟 VS Code 都要做，大型專案要數十秒到數分鐘；匯入完成前不能執行。
2. jdt.ls 以 ECJ 建置 workspace（存檔時增量編譯，這一步很快）。
3. Debugger for Java 透過 jdt.ls 解析 main 類別與 classpath，再啟動 JVM（「執行」也走偵錯介面卡）。

Linux 雲端環境沒有 VS Code，下面 Linux 的「之前」是這個編輯器原本的做法；和 VS Code 的比較在 macOS 上量（見本節最後）。

### 這裡的做法

| 做法 | 省下的時間 | 說明 |
|---|---|---|
| 不需要語言伺服器 | 開啟專案到可以執行之間的匯入時間 | Maven 的 classpath 第一次取得後快取在 `.devloop/run/test.cp`，`pom.xml` 沒改就不再執行 mvn |
| 常駐 javac（`backend/java/javacd.js`、`JavacServer.java`） | 每次編譯的 JVM 啟動、javac 載入與 JIT、讀相依 jar 目錄（改 1 個檔：約 0.7 秒 → 0.07 秒） | 每個 JDK 一個程序，用的是專案指定 JDK 的 javac（JDK 8 也可以），閒置 10 分鐘或編譯 300 次後結束；檔案管理器依選項＋jar 修改時間分別保留（JDK 8 的檔案管理器會記住第一次的 classpath）。不能用時自動改回每次另開 javac |
| 開啟 Java 檔案時預先暖機 | 第一次按 ▶ 時的常駐 javac 啟動 | 背景啟動並編譯三次很小的類別 |
| 存檔時背景預先編譯 | 按 ▶ 時的編譯（只剩檢查修改時間） | 只對已經執行過的模組、Maven 快取有效時；不會在背景執行 mvn；同一個模組的編譯依序進行 |
| 啟動加速參數 | Spring Boot 啟動約 15～25% | `-XX:TieredStopAtLevel=1 -XX:+UseSerialGC`；使用者指定 JIT／GC 時不加；Java 環境可以關閉（要量效能、長時間執行時） |

執行應用程式時試過但不採用：**AppCDS**（`-XX:+AutoCreateSharedArchive -XX:SharedArchiveFile=…`，JDK 19 以上；常駐 javac 有採用，見「編譯速度」）。classpath 有類別資料夾（`target/classes`）時不會建立封存檔、只在主控台印出警告；和偵錯用的 jdwp 代理一起使用時 JVM 直接無法啟動（`CDS dumping does not support native JVMTI agent`）。

手動量測 JVM 參數（同一個 Spring Boot 專案，直接執行 `java`，各 5 次，毫秒）：

| 參數 | 啟動到完成 |
|---|---|
| 預設 | 1750～1997 |
| `-XX:TieredStopAtLevel=1` | 1710～1878 |
| `-XX:TieredStopAtLevel=1 -XX:+UseSerialGC`（採用） | 1558～1665 |
| 加上 `-XX:-UsePerfData` | 1590～1995（沒有穩定改善，不採用） |
| jdwp 代理（偵錯）＋採用的參數 | 2073～2347 |
| jdwp 代理（偵錯），預設 | 2266～2512 |

### 實測

`node scripts/bench-java.js --runs 5`：Spring Boot 3.4.1（web＋actuator）Maven 專案，用編輯器實際的 `build()` 與 `JavaRunner`；時間從收到「執行／偵錯」開始算（含檢查要不要編譯），到應用程式印出 READY（Spring 啟動完成）或停在中斷點。

- 機器：linux x64、4 核；JDK 21.0.13.1；每項取 5 次中位數

| 項目 | 之前（每次 javac、預設 JVM 參數） | 之後（常駐 javac、啟動加速） | 加速 |
|---|---|---|---|
| 完整編譯（71 個類別，常駐 javac 未啟動） | 1052 ms | 880 ms | 1.2× |
| 改 1 個檔後編譯，第一次（常駐 javac 尚未啟動） | 712 ms | 551 ms | 1.3× |
| 改 1 個檔後編譯（重新編譯 3 個檔：改的檔與用到它的類別） | 699 ms | 73 ms | 9.6× |
| 沒有改動時的檢查 | 1 ms | 1 ms | |
| 執行到 Spring 啟動完成（這個設定的第一次） | 2070 ms | 1570 ms | 1.3× |
| 執行到 Spring 啟動完成 | 2211 ms | 1658 ms | 1.3× |
| 改 1 個檔後執行到啟動完成 | 2710 ms | 1901 ms | 1.4× |
| 改 1 個檔、存檔時已在背景編譯，執行到啟動完成 | 2710 ms（沒有背景編譯） | 1629 ms | 1.7× |
| 偵錯：按下到停在中斷點（Spring 啟動完成時的方法） | 1806 ms | 1840 ms | 1.0× |
| 改 1 個檔後偵錯到停在中斷點 | 2976 ms | 1784 ms | 1.7× |

- 「之前」：這個編輯器原本的做法（每次另開 javac、JVM 預設參數）；「之後」：本次的常駐 javac、啟動加速、存檔時背景編譯。
- 改 1 個檔時重新編譯 3 個檔：改的檔，以及原始碼中提到它的類別名稱的檔（避免方法簽章改了而呼叫端的 .class 過期）。
- 沒有改檔時的偵錯（第 9 列）幾乎沒有差別：時間幾乎都是 Spring 在 jdwp 代理下的啟動；機器是 4 核共用環境，同一組數字的上下波動約 ±10%。

### 實測（macOS）

`node scripts/bench-java.js --jdk <OpenJDK 24.0.2> --runs 5`（評估專案改用隨機 port，`server.port=0`，本機 8080 被佔用時也能跑）

- 機器：darwin arm64（Apple Silicon）、10 核；JDK 24.0.2（HotSpot）；每項取 5 次中位數
- 本機的 JDK 21 是 IBM Semeru（OpenJ9），`-XX:TieredStopAtLevel=1`、`-XX:+UseSerialGC` 是 HotSpot 的參數，所以改用 HotSpot 的 JDK 24 量

| 項目 | 之前（每次 javac、預設 JVM 參數） | 之後（常駐 javac、啟動加速） | 加速 |
|---|---|---|---|
| 完整編譯（71 個類別，常駐 javac 未啟動） | 977 ms | 864 ms | 1.1× |
| 改 1 個檔後編譯，第一次（常駐 javac 尚未啟動） | 887 ms | 652 ms | 1.4× |
| 改 1 個檔後編譯（重新編譯 3 個檔：改的檔與用到它的類別） | 618 ms | 77 ms | 8.0× |
| 沒有改動時的檢查 | 1 ms | 1 ms | |
| 執行到 Spring 啟動完成（這個設定的第一次） | 1791 ms | 1586 ms | 1.1× |
| 執行到 Spring 啟動完成 | 1901 ms | 1480 ms | 1.3× |
| 改 1 個檔後執行到啟動完成 | 2321 ms | 2048 ms | 1.1× |
| 改 1 個檔、存檔時已在背景編譯，執行到啟動完成 | 2321 ms（沒有背景編譯） | 1765 ms | 1.3× |
| 偵錯：按下到停在中斷點（Spring 啟動完成時的方法） | 2439 ms | 1809 ms | 1.3× |
| 改 1 個檔後偵錯到停在中斷點 | 2611 ms | 1882 ms | 1.4× |

- 啟動服務（執行到 Spring 啟動完成）：1.9 秒 → 1.5 秒；改檔後、存檔時已在背景編譯：2.3 秒 → 1.8 秒。
- 偵錯到停在中斷點：2.4 秒 → 1.8 秒；改檔後偵錯：2.6 秒 → 1.9 秒。在 Linux 上沒改檔直接偵錯幾乎沒有差別，在 macOS 上快了 1.3 倍。
- 改 1 個檔後編譯：618 ms → 77 ms（常駐 javac）。

### 和 VS Code 比較（macOS 實測）

`node scripts/bench-vscode-java.js --jdk <OpenJDK 24.0.2> --runs 5 --warm-runs 3`

不點畫面，而是直接驅動 VS Code 實際使用的元件，照 VS Code 的做法：

- **語言伺服器**：Red Hat Java 1.59.0 的 jdt.ls，用擴充內建的 JRE 25、擴充的預設 vmargs 與啟動參數，並載入 Debugger for Java 0.60.0 的 java-debug 外掛。「開啟到可以執行」算到 jdt.ls 回報 ServiceReady，也就是狀態列的 Java 圖示就緒。
- **按 F5／Ctrl+F5**：照 Debugger for Java 的順序呼叫 `vscode.java.buildWorkspace` → `resolveClasspath` → `resolveJavaExecutable` → `startDebugSession`，再用 DAP 連到偵錯介面卡啟動 JVM（internalConsole；執行時是 noDebug）。
- **改檔**：和 VS Code 存檔時一樣送 didChange、didSave 與 didChangeWatchedFiles，然後立刻按 F5。
- 專案名稱用 `vscode.java.resolveMainClass` 取得，相當於已經有 launch.json，不計時。
- 測試專案和 bench-java.js 相同，但 pom 的 `java.version` 設成指定 JDK 的版本。否則 jdt.ls 會自己挑一個符合 JavaSE-21 的 JDK（這台會挑到 IBM Semeru 21，執行約慢一倍），兩邊就不是同一個 JVM。
- 不含 VS Code 畫面本身的處理（延伸主機的訊息往返、偵錯畫面），實際在 VS Code 裡只會更慢。
- 這個編輯器的數字來自上一節的 bench-java.js（同一台機器、同一個 JDK 24）。「第一次開啟」是另外量的：全新的專案、沒有 `.devloop` 快取，按 ▶ 到 READY，包含第一次執行 mvn 取得 classpath 與完整編譯，3 次取中位數。

機器：darwin arm64、10 核；兩邊都用 OpenJDK 24.0.2（HotSpot）執行應用程式。

| 項目 | VS Code＋Red Hat Java | 這個編輯器 | 比較 |
|---|---|---|---|
| 第一次開啟專案到 Spring 啟動完成 | 5739 ms（jdt.ls 匯入專案 3714＋執行 2025） | 3851 ms（含 mvn 取得 classpath 與完整編譯） | 快 1.5× |
| 重新開啟專案到 Spring 啟動完成 | 4298 ms（jdt.ls 就緒 1885＋執行 2414） | 1586 ms（不需要語言伺服器，開檔就能按 ▶） | 快 2.7× |
| 執行到 Spring 啟動完成 | 1704 ms | 1480 ms | 快 1.15× |
| 改 1 個檔、存檔後立刻執行 | 2023 ms（其中等建置 138 ms） | 1765 ms（存檔時已在背景編譯） | 快 1.15× |
| 偵錯：按下到停在中斷點 | 1852 ms | 1809 ms | 差不多 |
| 改 1 個檔後偵錯到停在中斷點 | 1947 ms | 1882 ms | 差不多 |
| 常駐記憶體 | jdt.ls 241 MB（RSS；`-Xmx2G`） | 常駐 javac 約 100 MB（閒置 10 分鐘結束） | |

結論：

- **差別主要在開啟專案的時候**。VS Code 每次開啟都要先等 jdt.ls 啟動並載入專案，第一次還要匯入 Maven 專案。這裡不需要語言伺服器：重新開啟到服務啟動完成快 2.7 倍，第一次開啟快 1.5 倍。
- **VS Code 已經開著、jdt.ls 就緒之後，執行和偵錯幾乎一樣快**。jdt.ls 存檔時就用 ECJ 增量編譯，按下時只剩不到 0.2 秒的建置。執行快 15%，主要來自啟動加速參數（`-XX:TieredStopAtLevel=1 -XX:+UseSerialGC`；之前不加時是 1901 ms，和 VS Code 相近）。偵錯在誤差範圍內：VS Code 也不加這組參數，但時間幾乎都花在 Spring 在 jdwp 代理下的啟動。
- jdt.ls 就緒後，還會在背景替相依的 jar 建立搜尋索引（這個專案約 10 秒）。剛開啟就執行時會互相搶 CPU，「重新開啟後的第一次執行」（2414 ms）比平常（1704 ms）慢，就是這個原因。

## 要不要改用 jdt.ls（Eclipse JDT 語言伺服器）

這裡把「改用 jdt.ls」（VS Code Red Hat Java 的核心）和目前做法放在一起比較。數字來自上一節的 macOS 實測，以及已安裝的 Red Hat Java 1.59.0 擴充。

### 缺點

| 缺點 | 實際影響 |
|---|---|
| 開啟專案要等 | 每次開啟都要啟動 jdt.ls、載入專案，就緒前不能執行，也不能做精確導覽。這次的小專案重新開啟要 1.9 秒，第一次匯入 3.7 秒；大型專案通常要數十秒到幾分鐘 |
| 背景工作搶 CPU | 就緒後還會替相依的 jar 建索引（小專案約 10 秒）；剛開啟就執行時，啟動時間從 1.7 秒變成 2.4 秒 |
| 記憶體大 | 小專案常駐 241 MB，預設上限 `-Xmx2G`，大型專案常常吃到 1～2 GB；目前只有常駐 javac 約 100 MB，閒置 10 分鐘後結束 |
| 體積大 | Red Hat 擴充 182 MB（內建 JRE 124 MB、jdt.ls 52 MB），大約是這個擴充 .tbx 的十倍 |
| 執行 jdt.ls 本身需要新版 Java | jdt.ls 要 Java 21 以上才能跑，所以擴充才內建 JRE；目前做法只要有專案用的 JDK 就行，JDK 8 也可以 |
| 編譯器和 Maven 不同 | jdt.ls 用 ECJ，不是 javac；annotation processor（Lombok、MapStruct）、編譯參數、少數泛型推斷的情況，可能和 `mvn` 結果不一致（「VS Code 沒報錯、mvn 編譯失敗」或反過來）。目前做法用專案 JDK 的 javac，和 Maven 相同 |
| 專案匯入狀態容易出問題 | 依賴 m2e／Buildship 匯入；pom 有錯或下載失敗時整個專案會變成「不是 Java 專案」（實測時也遇到 `The project 'demo' is not a valid java project`），常要「Clean Java Language Server Workspace」；workspace 資料也會累積（實測的電腦上 VS Code workspaceStorage 有 367 MB） |
| JDK 選擇不透明 | jdt.ls 依 pom 的 Java 版本自己挑 JDK；實測時挑到 IBM Semeru 21，執行時間大約變成兩倍，使用者不容易發現 |
| 整合成本高 | 要實作完整的 LSP 客戶端：初始化參數、伺服器回頭發的請求、進度與狀態通知、檔案同步、重啟與錯誤恢復；也要跟上擴充的版本更新，jdt.ls 的 delegate 指令（`vscode.java.*`）不是穩定的公開 API |

### 優點（目前做法做不到的）

| 優點 | 目前做法 |
|---|---|
| 依型別的精確導覽：參考、呼叫階層會分辨介面、覆寫、同名方法 | 只看名稱，同名的方法分組列出；透過介面、lambda、反射的呼叫找不到 |
| 重新命名、自動完成、即時錯誤標示、快速修正、整理 import | 沒有，存檔編譯時才看到錯誤 |
| 存檔時增量編譯，開著時按 F5 只剩約 0.14 秒建置 | 存檔時背景用常駐 javac 預先編譯，效果接近（執行 1480 vs 1704 ms） |
| 偵錯功能完整：運算式求值、條件中斷點、熱替換程式碼（HCR） | 只有中斷點、變數、逐步執行 |
| 支援 Gradle（Buildship） | 只支援 Maven 與一般專案（`lib/` 底下的 jar） |

### 結論

- **不改用**。jdt.ls 就緒後，執行與偵錯的速度和目前做法差不多，速度不是換過去的理由。
- 它的主要缺點（開啟要等、記憶體與體積大、ECJ 和 Maven 結果可能不一致、匯入出錯時不好處理）正好和這個編輯器「像記事本一樣輕巧、打開就能用」的定位衝突。
- 真正換得到的是精確的參考與重新命名、自動完成、即時錯誤，以及偵錯的求值、條件中斷點、熱替換。
- **可以考慮的折衷**：jdt.ls 當成選用功能，只在使用者要「精確尋找參考、重新命名、自動完成」時才在背景啟動；執行、偵錯和編譯仍然走目前的路徑，不必等它就緒，也不受 ECJ 影響。代價是使用者要另外有 Java 21 以上的執行環境（或下載內建 JRE），第一次使用精確功能時要等匯入完成。

## 編譯速度：有沒有比 javac 更快的方式

`node scripts/bench-compile.js --jdk <JDK> [--vendors <JDK>,<JDK>…] [--ecj <ecj.jar>]`：同一個 Spring Boot 專案（71 個類別），直接在一個 JVM 裡用 `javax.tools`（或 ECJ）反覆編譯。javac 的時間不含編輯器與通訊，量的是編譯器本身與 JVM 參數的差別。

- **冷**：從啟動 java 到第一次完整編譯完成。每次另開 javac、常駐 javac 的第一次編譯都屬於這種。
- **暖**：同一個 JVM 之後的編譯，也就是常駐 javac。
- **改 1 個檔**：重新編譯改的檔與用到它的 2 個檔，輸出資料夾放在 classpath。
- 機器：darwin arm64、10 核。每個設定開 3 個 JVM，每個 JVM 完整編譯 8 次、改檔編譯 15 次，取中位數。

### 同一個 JDK（OpenJDK 24.0.2，HotSpot）

| 設定 | 冷：啟動到第一次編譯完成 | 完整編譯（暖） | 改 1 個檔（暖） |
|---|---|---|---|
| javac：目前的參數 | 872 ms | 154 ms | 37 ms |
| javac：`-proc:none`（不找 annotation processor） | 806 ms | 170 ms | 38 ms |
| javac：`-proc:none`、不加 `-sourcepath` | 825 ms | 156 ms | 34 ms |
| ECJ 3.47（Eclipse 編譯器，jdt.ls 用的） | 852 ms | 124 ms | 62 ms |
| javac＋G1（JVM 預設 GC） | 849 ms | 172 ms | 28 ms |
| javac＋`-XX:TieredStopAtLevel=1`（只用 C1） | 677 ms | 142 ms | 40 ms |
| javac＋AppCDS（javac 的類別存成封存檔） | 701 ms | 159 ms | 36 ms |
| javac＋C1＋AppCDS | 593 ms | 128 ms | 38 ms |
| ECJ＋AppCDS | 783 ms | 141 ms | 63 ms |

跑久一點（每個 JVM 完整編譯 20 次、改檔 60 次）：G1 是 882 / 117 / 22 ms，只用 C1 是 699 / 126 / 40 ms，AppCDS 是 731 / 126 / 30 ms。C2 編好熱點之後，改檔編譯 G1／C2 最快，只用 C1 則一直停在 40 ms 左右。

### 不同廠牌的 JDK（javac，`-proc:none`）

| JDK | 冷：啟動到第一次編譯完成 | 完整編譯（暖） | 改 1 個檔（暖） |
|---|---|---|---|
| OpenJDK 24.0.2（HotSpot） | 867 ms | 159 ms | 36 ms |
| OpenJDK 22.0.1（HotSpot） | 957 ms | 192 ms | 56 ms |
| IBM Semeru 21.0.6（OpenJ9） | 1836 ms | 219 ms | 39 ms |
| IBM Semeru 21.0.6（OpenJ9）＋`-Xshareclasses -Xquickstart` | 953 ms | 149 ms | 40 ms |
| OpenJDK 18.0.2（HotSpot） | 793 ms | 211 ms | 53 ms |
| Oracle JDK 18.0.2（HotSpot） | 893 ms | 185 ms | 51 ms |
| Azul Zulu 18.0.2（HotSpot） | 764 ms | 175 ms | 50 ms |

JDK 11、15 不能編譯 Spring Boot 3（需要 17 以上），所以沒有列出。

### 結論

- **常駐 javac 暖機後，沒有明顯更快的編譯器**。改 1 個檔只要 30～40 ms，換什麼都只差幾 ms。
- **ECJ**：完整編譯（暖）快約 20%，但改檔時反而慢（62 ms 對 37 ms）。它的錯誤訊息、警告與部分泛型推斷也和 Maven 用的 javac 不同，可能這裡能過、`mvn` 卻失敗，所以不採用。
- **換廠牌**：差別都在誤差和版本差異之內，同為 HotSpot 時越新的版本越快。OpenJ9 冷啟動慢一倍，但加上 `-Xshareclasses -Xquickstart` 就和 HotSpot 差不多。不需要要求使用者換 JDK。
- **`-proc:none`**：冷啟動快約 70 ms，但專案有用 Lombok 等 annotation processor 時會編譯失敗，所以不採用。
- **真正能省的是冷啟動**，也就是 JVM 與 javac 本身的載入：
  - 每次另開的 javac 只用一次，用 C1 最划算，快約 20%。
  - 常駐 javac 要跑很久，保留 C2（改檔 22～30 ms，只用 C1 則是 40 ms），冷啟動改用 AppCDS 補，快約 15%。

### 採用

| 情況 | JVM 參數 | 說明 |
|---|---|---|
| 常駐 javac（HotSpot，JDK 19 以上） | `-XX:+AutoCreateSharedArchive -XX:SharedArchiveFile=…/javacd.jsa` | JavacServer 打包成 `javacd.jar`（AppCDS 的 classpath 只能有 jar）。封存檔在 JVM 正常結束時寫入，所以停止時先關閉 stdin，3 秒後才強制結束。JDK 8～18 不加 |
| 常駐 javac（HotSpot） | `-XX:+UseSerialGC -XX:MinHeapFreeRatio=10 -XX:MaxHeapFreeRatio=30` | 閒置時把 heap 還給系統 |
| 常駐 javac（OpenJ9） | `-Xshareclasses:name=tooldock-javacd,cacheDir=…/j9cache,nonfatal -Xquickstart` | 從 release 檔的 `JVM_VARIANT` 判斷是不是 OpenJ9 |
| 每次另開的 javac（HotSpot） | `-J-XX:TieredStopAtLevel=1 -J-XX:+UseSerialGC` | 常駐 javac 不能用時的備援 |
| 每次另開的 javac（OpenJ9） | `-J-Xshareclasses:name=tooldock-javac,nonfatal -J-Xquickstart` | |

常駐 javac 的資料夾名稱加上內容版本：舊版留下的資料夾沒有 `javacd.jar`，不會被沿用。

實際建置流程（`bench-java.js --jdk <OpenJDK 24.0.2> --runs 5`，用編輯器的 `build()`；之前是上一節 macOS 的數字）：

| 項目 | 之前 | 之後 |
|---|---|---|
| 完整編譯，每次另開 javac | 977 ms | 757 ms |
| 完整編譯，常駐 javac 第一次 | 864 ms | 725 ms |
| 改 1 個檔後編譯，常駐 javac 尚未啟動 | 652 ms | 411 ms |
| 改 1 個檔後編譯（常駐 javac） | 77 ms | 64 ms |

改 1 個檔時，純 javac 是 37 ms，實際流程是 64 ms，其餘是檢查修改時間、找出用到它的類別、通訊與寫 argfile。

## 限制

- 不分析型別：同名的方法都會被列出（有分組）；透過介面、反射、lambda 變數、框架（例如 Spring 的事件、`@Scheduled`）呼叫的找不到。
- 各語言用定義規則找方法，寫在同一行裡的短方法可能不被當成呼叫者（改列在所在的類別下）。
- 搜尋的索引只用在非規則運算式的查詢；查詢沒有英數字時不篩選。
- 搜尋 worker 每個約佔 10 MB 記憶體，搜尋後閒置 1 分鐘結束。
- 常駐 javac 多一個 JVM（約 100 MB，閒置 10 分鐘結束）；設定環境變數 `TOOLDOCK_JAVAC_FORK=1` 可以停用。
- 啟動加速參數讓長時間執行的程式較慢（沒有 C2 最佳化）、大 heap 的 GC 停頓較長；量效能時請在 Java 環境關閉。

## 測試

- `test/features.test.js`：worker 平行處理與主執行緒的結果完全相同（Big5、UTF-16、CRLF 位置、二進位、擷取群組、20000 筆上限、逐步回報）、新搜尋取消 worker 裡的舊搜尋。
- `test/code-nav.test.js`：沿用索引的檔案清單（範圍不同時不沿用、新增與刪除的檔案）；字詞袋與篩選的邊界、篩選不漏掉結果（窮舉組合）、`blankCode`、大綱（Java、Python、JS）、呼叫點與分組、模糊比對、後端找呼叫者（含子類別判斷）、符號搜尋、類別成員、搜尋有無索引結果相同、修改後立刻搜尋。
- `test/javacd.test.js`（JDK 8 與 21）：常駐 javac 編譯、錯誤格式可解析（含中文）、classpath 改變、含空白的路徑、參數錯誤不會結束程序、程序被結束後重新啟動與停用時的錯誤、啟動加速參數；常駐 javac 結束後寫出 AppCDS 封存檔（HotSpot 19 以上）或 OpenJ9 共享類別快取，再啟動時沿用，另開 javac 的參數也能編譯。
- 原有的 `test/java-run.test.js`、`test/jdwp.test.js` 現在經過常駐 javac 執行（JDK 8 與 21 都通過）。
- 畫面以 Playwright 在 spring-framework 上實際操作：`⌥⇧H` 呼叫階層與展開、`⌘T` 符號搜尋與開啟、`⇧⌘O` 大綱、跨檔案搜尋，沒有 JS 錯誤。
