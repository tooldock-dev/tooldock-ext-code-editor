# Java 偵錯與自動更新常駐服務（devloop）

日期：2026-12-15

## 目的

- 開發 Spring Boot 時，每改一次程式就要手動 `mvn package`、停掉程序、再啟動，一次要十幾秒到一分鐘，而且常常忘記停舊程序，8080／5005 埠被佔住。
- 需要一個本機常駐服務：偵測 Java 異動、自動編譯打包、交換 jar、重啟，並保留偵錯埠讓 IDE 隨時連上。
- 必須控制記憶體，並有量測數據：常駐服務本身要輕，被重啟的應用程式也要比預設省。

## 範圍

要做：
- 第一次（以及 `pom.xml` 異動時）用 `mvn` 完整建置；之後的異動只用 `javac` 編譯異動的檔案，再打包成 jar。
- **新 jar 先完成**：異動後立即編譯、打包成 `app.next.jar`；**最後一次異動後 30 秒內沒有新異動**，才停掉舊程序、交換 jar、啟動新程序。
- 父子程序（PID）：devloop 是父程序，Spring Boot 是子程序；父程序不論怎麼結束，子程序都跟著結束。
- 子程序開 JDWP 偵錯埠（預設 `127.0.0.1:5005`），每次重啟都是同一個埠。
- JUnit：編譯成功後在背景跑對應的測試，也可以手動執行全部測試；devloop 自己也有 JUnit 測試。
- 設定檔與介面：專案路徑與所有選項可以寫在設定檔、也可以在網頁介面設定。設定檔都放在專案的設定資料夾裡。
- 記憶體優化與性能評估：每個階段都計時，記錄常駐服務與應用程式的 RSS；附可以重複執行的評估測試。

不做：
- 多模組 Maven 專案（目前只處理單一模組；多模組請對要執行的模組使用）。
- Gradle。
- 不重啟的熱替換（HotSwap／JRebel 類）：JDWP HotSwap 只能改方法內容，Spring 的 Bean、註解、欄位改了都要重啟；這裡選擇「重啟夠快」。偵錯埠開著，IDE 本身的 HotSwap 仍然可以用。
- Maven 資源過濾（`${...}` 取代）：增量更新時直接複製資源檔。需要過濾的話按 `b` 重新 mvn。

不能接受：
- 編譯錯誤時把壞掉的版本啟動、或把正在執行的舊版本停掉。
- 留下孤兒程序佔住埠。
- 在專案根目錄留下 devloop 的零散檔案。
- 控制介面讓其他網站（瀏覽器裡的惡意頁面）能修改 JVM 參數。

## 做法比較

**放在哪裡**：獨立的 `java-devloop/`（Maven 專案、只用 JDK，零執行期相依），不放進這個擴充的 Node 後端。
1. **Java 獨立工具（採用）**：javac 可以在同一個 JVM 內執行（javax.tools），比每次另開 javac 程序快 3～6 倍；可以直接用 `ProcessHandle` 管父子程序、用 Java agent 讓子程序監看父程序；以 JUnit 測試。命令列、背景服務、IDE 都能使用。
2. 寫在擴充的 Node 後端：每次編譯都要另開 javac 程序（約 1 秒）；擴充關掉服務就停了，不算常駐。不採用。之後擴充可以呼叫 devloop 的 HTTP 控制埠顯示狀態。

**偵測異動**：
1. **輪詢快照（採用）**：每秒走一次原始碼樹、比對修改時間與大小。5000 個檔案約 19 毫秒，各平台行為一致。
2. `WatchService`：macOS 的 JDK 實作本身就是每 10 秒輪詢；遞迴監看每個資料夾都要註冊。不採用。

**打包方式**：
1. **thin（預設）**：只把專案類別打包成 jar（數十 KB），相依 jar 走 classpath（寫在 `@argfile`，避開 Windows 命令列長度上限）。打包 2～5 毫秒，啟動約 2.2 秒。
2. **boot**（`--layout boot`）：沿用 Spring Boot 可執行 jar，只換掉 `BOOT-INF/classes/`。打包 30～40 毫秒（23 MB），但巢狀 jar 啟動約 4～4.8 秒，慢一倍。要和正式環境的執行方式完全一樣時才用。

**重啟時機**（使用者需求）：
- 「每次存檔就重啟」：連續存檔時一直重啟，浪費時間，偵錯也一直斷線。
- **「最後一次異動後 30 秒沒有新異動才重啟，但新 jar 先做好」（採用）**：重啟的那一刻只剩「停止＋啟動」，不必再等編譯。30 秒可以用 `--quiet` 或設定檔調整，也可以按 `r` 立即重啟。

## 設計

### 流程

```mermaid
flowchart TD
    A[掃描原始碼<br/>每 1 秒] -->|有異動| B[累積待處理異動<br/>重新計時 30 秒]
    B -->|settle 300ms| C{pom.xml 異動？}
    C -->|是| D[mvn 完整建置<br/>重新取得 classpath]
    C -->|否| E[javac 只編譯異動的檔案<br/>輸出到暫存資料夾]
    E -->|失敗| F[顯示錯誤<br/>舊程序繼續執行]
    E -->|成功| G[併入 staging<br/>刪除舊的內部類別]
    D --> H[打包 app.next.jar<br/>新 jar 先完成]
    G --> H
    H --> I{最後一次異動後<br/>30 秒內有新異動？}
    I -->|有| A
    I -->|沒有| J[停止舊程序 SIGTERM<br/>逾時才強制結束]
    J --> K[app.jar → app.prev.jar<br/>app.next.jar → app.jar]
    K --> L[啟動新程序<br/>-javaagent 監看父 PID<br/>JDWP 5005]
    L -->|啟動期間就結束| M[換回 app.prev.jar 再啟動]
    L -->|看到 Started ... in ... seconds| N[記錄啟動時間與 RSS<br/>釋放編譯器快取、GC]
```

- 主流程是單一執行緒的狀態機（`DevLoop`），沒有鎖；掃描以快照比對，編譯、打包時發生的異動不會漏，下一輪就看到。
- 狀態：`BOOTSTRAP`（mvn）→ `RUNNING` → `BUILDING` → `WAITING`（新 jar 已完成，倒數中）→ `RESTARTING` → `RUNNING`；另有 `COMPILE_ERROR`、`APP_DOWN`。

### 第一次建置與快取

- `mvn -B -q -DskipTests package dependency:build-classpath -Dmdep.includeScope=runtime`：產生 `target/classes`、可執行 jar、執行用 classpath。
- `mvn -B -q dependency:build-classpath -Dmdep.includeScope=compile`：javac 用 classpath（含 provided，例如 Lombok）。
- 專案有 `mvnw` 時優先使用。
- 結果存在 `.devloop/run/`（`state.properties` 記 `pom.xml` 的 SHA-256）。**devloop 重新啟動時 pom.xml 沒變就略過 mvn**，只編譯停機期間異動的檔案（比對上次存下的快照）。

### javac 增量編譯

- 只編譯異動的 `.java`；其他類別從 staging（上次的輸出）與相依 jar 取得。
- 輸出先寫到 `compile-out/`，**全部成功才併入 staging**，編譯錯誤不會留下一半新、一半舊的 class。
- 併入前刪除同一原始檔舊的 `Foo.class`、`Foo$*.class`（內部類別改名、匿名類別數量改變）；刪除原始檔時一併刪除。
- 參數：`-g`（完整偵錯資訊，偵錯器才看得到區域變數）、`-parameters`（Spring 以參數名稱綁定）、JDK 21 以上加 `-proc:full`（JDK 23 起預設不再自動執行 Lombok 等 annotation processor）。
- 編譯失敗的檔案記為 dirty，下一次編譯一起重編；在快照中排除，devloop 重新啟動時也會重編。
- 限制：只重編異動的檔案。改了 `static final` 常數或方法簽章時，引用它的其他類別不會重編（javac 會把常數內嵌）。這時按 `c` 全部重新 javac（400 個類別約 2 秒）。

### jar 交換與父子程序

- 檔案：`app.next.jar`（新的，先寫 `.tmp` 再改名）、`app.jar`（執行中）、`app.prev.jar`（上一版，回復用）。先停程序再交換，Windows 上執行中的 jar 會被鎖住。
- 啟動命令：`java <預設參數> <使用者參數> -javaagent:devloop-agent.jar=<父 PID> -agentlib:jdwp=...,address=127.0.0.1:5005 -Ddevloop.parentPid=<父 PID> @launch.args <主類別> <應用程式參數>`。
- **父子 PID**：
  - `.devloop/run/devloop.pid`（父）、`.devloop/run/app.pid`（子），外部工具可以找到程序。
  - 子程序掛 `ParentWatchAgent`：`ProcessHandle.of(父PID).onExit()` 觸發 `System.exit(0)`，讓 Spring 執行優雅關閉，10 秒後還沒結束就 `halt`。**父程序被 kill -9 或當機時，子程序也會結束**（實測約 4 秒）。
  - agent jar 由 devloop 從自己的 class 產生，devloop 從 jar 或 classes 資料夾執行都可以用。
  - devloop 啟動時，如果 `app.pid` 指向的程序還活著（上次異常結束），先把它結束。
  - devloop 正常結束（Ctrl+C、SIGTERM、`q`）時，由 shutdown hook 停掉子程序。
- **停止**：`destroy()`（SIGTERM，Spring Boot 優雅關閉），超過 `stopTimeout`（15 秒）才 `destroyForcibly()`，子程序另外開的程序也一併結束。
- **啟動完成**：子程序輸出符合 `readyPattern`（預設 Spring Boot 的 `Started X in N seconds`）。
- **回復**：新程序在 `startupGrace`（60 秒）內、還沒啟動完成就結束時，換回 `app.prev.jar` 再啟動；舊版本繼續提供服務，等下一次異動。

### JUnit

- `--test-on-change`（或設定檔 `testOnChange=true`）：編譯成功後，依異動的 `Foo.java` 找 `FooTest`、`FooTests`，加上異動的測試檔本身，在背景以 `mvn -B -q test -Dtest=...` 執行。
- 背景單一執行緒、最低優先權，不擋住編譯與重啟；同時只跑一組，有新的要求就取消舊的。
- `t`（或介面「執行全部 JUnit」）跑全部測試。

### 設定檔與設定資料夾

所有 devloop 的檔案都在專案的**設定資料夾** `.devloop/` 裡，不在專案根目錄留下其他檔案：

```
<專案>/
  pom.xml
  src/
  .devloop/                     ← 專案設定資料夾
    devloop.properties          ← 專案設定（可以提交到 git，團隊共用）
    .gitignore                  ← 內容為 run/
    run/                        ← 執行期快取，隨時可刪（刪了下次會重新 mvn）
      classes/  app.jar  app.next.jar  app.prev.jar  base.jar
      compile.cp  runtime.cp  state.properties  snapshot.txt
      devloop.pid  app.pid  devloop-agent.jar  launch.args

~/.devloop/                     ← 執行器設定資料夾（-Ddevloop.home 可改）
  runner.properties             ← 介面埠 uiPort、最近開過的專案、上次的專案
```

- 優先順序：預設值 < 設定檔 < 命令列。
- 設定檔位置：`--config FILE`，或 `<專案>/.devloop/devloop.properties`。只給 `--config` 時，專案是設定資料夾的上一層。
- 鍵與命令列選項相同（駝峰寫法）：`quiet`、`settle`、`poll`、`layout`、`mainClass`、`jvmOpts`、`defaultJvmOpts`、`appArgs`、`debugPort`、`debugHost`、`debugSuspend`、`javac`、`keepCompiler`、`release`、`encoding`、`testOnChange`、`mvn`、`readyPattern`、`stopTimeout`、`startupGrace`。**不認得的鍵會報錯**，避免打錯字卻以為生效了。
- `jvmOpts`、`appArgs` 以空白分隔，含空白的值用雙引號。

### 介面

`devloop --ui`（或 `--control-port`）開啟 `http://127.0.0.1:7600/`：

- **專案**：輸入專案路徑（下拉列出最近開過的專案），讀取該專案的設定檔；沒有設定檔時顯示預設值與將要寫入的位置。
- **設定表單**：自動更新、應用程式、偵錯、進階選項。「儲存」寫入 `<專案>/.devloop/devloop.properties`；「儲存並套用」再以新設定重新啟動執行器（換專案也是這個按鈕）。值不正確時顯示錯誤、不寫入。
- **狀態**：父／子 PID、執行時間、打包方式、偵錯埠、監看檔案數、待編譯、建置／重啟次數、JUnit 結果、編譯錯誤訊息；「新 jar 已完成，N 秒後重啟」倒數。
- **按鈕**：立即重啟、全部重新 javac、mvn 重新建置、執行全部 JUnit、啟動、停止。
- **性能與記憶體**：各階段的次數、最近、平均、P50、P95、最大。
- **日誌**：devloop、mvn、JUnit 與應用程式的最近 500 行。

API：`GET /api/status`、`/api/metrics`、`/api/log?after=N`、`/api/config?project=`；`POST /api/config`、`/api/command`（`c=r|c|b|t|start|stop`）。

安全：
- 只綁 `127.0.0.1`。
- 寫入（POST）一律要 `X-Devloop-Token`。token 每次啟動隨機產生，只嵌在介面頁面裡；其他網站受同源政策限制讀不到頁面，也就拿不到 token，無法透過 `jvmOpts` 執行任意程式。
- 檢查 `Host` 標頭只能是 `127.0.0.1:<埠>` 或 `localhost:<埠>`，擋 DNS rebinding。
- `Content-Security-Policy`、`frame-ancestors 'none'`，頁面不能被嵌入。

命令列（stdin）同樣可以操作：`r` 立即重啟、`c` 全部重新 javac、`b` 重新 mvn、`t` 全部測試、`s` 狀態、`m` 性能統計、`q` 結束。

## 記憶體優化

### 常駐服務（devloop 本身）

| 做法 | 說明 |
|---|---|
| G1＋`-Xmx256m`＋`-XX:MaxHeapFreeRatio=20 -XX:MinHeapFreeRatio=10` | javac 編譯時 heap 會暫時長大。G1 在 GC 後把空出來的 heap 還給系統；Serial 不會歸還（實測 RSS 停在約 180 MB）。寫在 `bin/devloop` 的預設參數裡 |
| `-XX:TieredStopAtLevel=1` | 常駐服務沒有熱點運算，只用 C1，code cache 與編譯執行緒都較小 |
| 重啟完成後釋放編譯器快取＋`System.gc()` | `StandardJavaFileManager` 會快取所有相依 jar 的目錄索引（約 8 MB）；重啟代表使用者暫時不改程式了，先釋放。`--keep-compiler` 保留（下次編譯快約 100 毫秒） |
| `--javac fork` | 每次另開 javac 程序，常駐服務不載入 javac（RSS 約 56 MB），每次編譯多約 0.7 秒 |
| 打包一律串流 | 固定 64 KB 緩衝，不把 jar 或 entry 整個讀進記憶體；打包 57 MB 的 boot jar，heap 增加 0 KB |
| 快照只存（修改時間, 大小） | 每個檔案約 172 bytes；未變的 Stamp 物件沿用，掃描不產生多餘物件 |
| 固定大小的統計與日誌 | 每個指標保留最近 256 筆（`long[]`），日誌保留 500 行；常駐再久也不會變大 |
| 單執行緒 | 主流程、HTTP、JUnit 各一條執行緒；沒有執行緒池 |

### 應用程式（Spring Boot 子程序）

預設加上（`--no-default-jvm-opts` 可關閉，`--jvm-opt` 可再加）：

| 參數 | 效果 |
|---|---|
| `-XX:TieredStopAtLevel=1` | 只用 C1：啟動快、code cache 小。開發時不需要 C2 的峰值效能 |
| `-XX:+UseSerialGC` | 沒有 G1 的 remembered set 與多條 GC 執行緒；開發時 heap 小，停頓可忽略 |
| `-XX:ReservedCodeCacheSize=64m` | 只用 C1 時足夠 |
| `-XX:MaxMetaspaceSize=256m` | 反覆重啟時，如果應用程式有類別洩漏也有上限 |
| `-Dspring.devtools.restart.enabled=false` | 由 devloop 負責重啟，避免和 devtools 的重啟重複 |

## 性能評估

### 環境

- Linux amd64、4 核、OpenJDK 21.0.13。
- 測試專案：Spring Boot 3.4.1（web＋actuator＋Lombok），64 個類別，classpath 71 個 jar。
- 量測方式：devloop 內建的統計（`/api/metrics`、`m` 指令），加上 NMT（`-XX:NativeMemoryTracking=summary`）與 `/proc/<pid>/status` 的 `VmRSS`。每種設定至少重啟 4～6 次。

### 時間

| 階段 | thin（預設） | boot | 說明 |
|---|---|---|---|
| 第一次 mvn 完整建置 | 24.9 秒（含下載）／5.2 秒 | 同左 | 只在第一次與 pom.xml 異動時 |
| devloop 重新啟動（pom 未變） | 略過 mvn | 略過 mvn | 只編譯停機期間異動的檔案 |
| javac 1 個檔案（inproc，預設） | P50 257 毫秒（241～416） | 同左 | 編譯器快取在重啟後已釋放 |
| javac 1 個檔案（`--keep-compiler`） | P50 158 毫秒 | 同左 | 多佔約 8 MB heap |
| javac 1 個檔案（`--javac fork`） | 約 990 毫秒 | 同左 | 大部分是 JVM 啟動 |
| 打包 jar | 2～5 毫秒（32 KB） | 30～40 毫秒（22.8 MB） | 巢狀 jar 原樣複製 |
| 停止舊程序（優雅關閉） | 約 360 毫秒 | 約 360 毫秒 | Tomcat 優雅關閉 |
| 啟動到完成 | P50 2.2 秒 | 4.0～4.8 秒 | boot 的巢狀 jar 載入較慢 |
| **停機時間**（停止＋啟動） | **P50 2.6 秒** | 4.4～5.1 秒 | 編譯、打包已在等待期間完成，不算在停機時間裡 |
| 最後存檔到可用 | quiet＋輪詢間隔＋停機 | 同左 | quiet 3 秒時實測 6.1 秒；預設 30 秒時約 33 秒 |

可重複的元件評估（`mvn test -Pperf`，同一台機器，classpath 用上面的 71 個 jar）：

| 項目 | 次數 | 平均 ms | P50 ms | P95 ms | 最大 ms | 備註 |
|---|---|---|---|---|---|---|
| 掃描 5000 個檔案（無異動） | 30 | 19 | 19 | 24 | 25 | 快照約 838 KB（172 bytes/檔） |
| javac 全部 400 個類別（inproc） | 1 | 2077 | 2077 | 2077 | 2077 | |
| javac 1 個檔案（inproc，快取已釋放） | 8 | 268 | 241 | 416 | 416 | |
| javac 1 個檔案（inproc，保留快取） | 15 | 161 | 158 | 232 | 232 | 保留快取時 heap 14.9 MB，釋放後 6.5 MB |
| javac 1 個檔案（fork） | 5 | 990 | 985 | 1039 | 1039 | |
| 打包 thin jar（400 個類別） | 10 | 17 | 16 | 28 | 28 | 295 KB |
| 打包 boot jar（40 個巢狀 jar） | 6 | 105 | 107 | 123 | 123 | 57 MB；heap 增加 0 KB |

掃描的 CPU 成本：5000 個檔案、每秒一次，約佔一個核心的 2%；一般專案（數百個檔案）低於 0.1%。

### 記憶體（RSS）

常駐服務（devloop）在 3 次重啟後的 RSS：

| 常駐服務的 JVM 參數 | 編譯器 | RSS | heap 使用量 | 說明 |
|---|---|---|---|---|
| JVM 預設（G1、heap 上限為實體記憶體 1/4） | inproc | 169 MB | — | G1 自己的資料結構就佔 43 MB |
| Serial＋`-Xmx256m`＋空閒比例 | inproc | 179 MB | 18 MB | heap committed 219 MB，Serial 不歸還 |
| Serial＋`-Xmn24m` | inproc | 139 MB | | |
| **G1＋`-Xmx256m`＋空閒比例（採用）** | inproc | **99 MB** | 10～18 MB | 比 JVM 預設少 41% |
| G1＋`-Xmx128m` | inproc | 98 MB | | 上限再降已沒有差別，保留 256 MB 給大型專案 |
| G1＋`-Xmx128m` | **fork** | **56 MB** | | 每次編譯多約 0.7 秒 |

`MALLOC_ARENA_MAX=2`、`-Xss512k`、縮小 code cache 都只差 1 MB 以內，沒有採用。

應用程式（Spring Boot 子程序）啟動完成時的 RSS：

| 子程序 JVM 參數 | RSS | 啟動到完成 |
|---|---|---|
| 不加參數（`--no-default-jvm-opts`） | 223～283 MB | 2.3～3.1 秒 |
| **devloop 預設參數** | **182 MB** | **2.2～2.5 秒** |

預設參數讓應用程式的 RSS 少 20～35%，啟動也稍快。

### 結論

- 預設組合（thin＋inproc javac＋G1 常駐服務）：改一個檔案到新版本可用的停機時間約 2.6 秒，其中 85% 是 Spring 自己的啟動時間；devloop 本身的處理（javac＋打包）約 0.3 秒，而且在等待期間就做完了。
- 記憶體：常駐服務約 99 MB（記憶體吃緊時用 `--javac fork` 降到 56 MB）；應用程式比 JVM 預設少 20～35%。
- 想再縮短停機時間：主要能改善的是 Spring 的啟動時間（延遲初始化 `spring.main.lazy-initialization=true`、減少自動設定），可以放在 `appArgs` 或專案的 dev profile。

## 測試

`cd java-devloop && mvn test`（23 個測試，約 15 秒，不需要網路）：

- `ConfigTest`：時間格式、命令列、設定檔存讀（含空白、Windows 路徑、規則運算式）、命令列優先、所有檔案在設定資料夾、只給設定檔時推算專案、打錯鍵報錯。
- `QuietTimerTest`：30 秒內有新異動重新計時。
- `SourceScannerTest`：新增、修改、刪除、略過隱藏資料夾、快照存讀與排除失敗檔案。
- `IncrementalCompilerTest`（inproc 與 fork）：只編異動檔、刪除舊內部類別、失敗時 staging 不變。
- `JarPackagerTest`：thin 有目錄 entry（Spring 元件掃描需要）、boot 只換 `BOOT-INF/classes/`、巢狀 jar 維持 STORED、沒有重複 entry。
- `AppSupervisorTest`：實際啟動子程序，檢查父子 PID、PID 檔、啟動完成、優雅停止；偵錯埠與 JVM 參數；**父程序被強制結束時子程序自行結束**。
- `DevLoopIntegrationTest`：實際執行完整流程：首次建置 → 連續異動（新 jar 先完成、安靜期內不重啟、重新計時、中間版本不會啟動）→ 交換重啟 → 編譯錯誤不重啟 → 啟動失敗換回上一版 → 刪除類別 → 重新啟動時略過完整建置、只編譯期間的異動 → 專案根目錄只有 `.devloop`。
- `ControlServerTest`：介面頁面帶 token、沒有 token 不能寫入、擋其他 Host、在介面設定專案路徑並寫入設定檔、值不正確與非 Maven 專案時拒絕。
- `TestRunnerTest`：異動檔案對應到 JUnit 測試類別。
- `PerfBenchmarkTest`（`mvn test -Pperf`）：上面的元件評估，結果寫到 `target/perf-report.md`。

另外以 Spring Boot 3.4.1 專案手動驗證：Lombok、`@PathVariable`、連續 6 次修改都回傳新版本、`kill -9` devloop 後子程序 4 秒內結束、`--test-on-change` 跑對應的 JUnit、介面儲存設定沒有 JS 錯誤。

## 之後可以做

- 程式碼編輯器擴充呼叫 `/api/status` 在狀態列顯示「新 jar 已完成，N 秒後重啟」，並提供「立即重啟」。
- 多模組 Maven 專案：依模組分別維護 staging，執行模組的 classpath 改用其他模組的 staging。
- 依賴分析：改了 `static final` 常數或公開簽章時，自動重編引用它的類別。

## 編輯器裡的執行與偵錯

devloop 負責「改了就自動重啟」，編輯器負責「在程式碼上直接執行、測試、偵錯」。兩者共用專案的 `.devloop/` 設定資料夾，所以同一個專案的 JDK 只設定一次。

| 需求 | 做法 |
|---|---|
| 每個專案指定 JDK（8、21 並存） | `.devloop/devloop.properties` 的 `javaHome`；編輯器的「Java 環境」選單列出自動找到的 JDK。版本讀 JDK 的 `release` 檔，沒有時執行 `java -version`。換 JDK 時以 `.devloop/run/build.stamp` 判斷，全部重新編譯，避免 JDK 8 讀到 JDK 21 編的 class（major 65）。 |
| JUnit 程式上直接執行測試 | `code-core.javaRunTargets` 找出 `@Test` 等方法與測試類別，行號旁顯示 ▶。執行時用內附的 JUnit Console Launcher（`--select-method`／`--select-class`），結果讀 XML 報表。 |
| Run 與 Debug 自由選擇 | ▶ 的選單、右鍵、快捷鍵都分成執行與偵錯；面板可以「重新執行」「重新偵錯」上一次。 |
| 一般 main 也有箭頭 | 同一個函式找 `static void main(String[]…)` 與 Java 25 的 `void main()`。 |
| 偵錯時看物件內的參數 | 自己實作的 JDWP 用戶端（`backend/java/jdwp.js`，不依賴套件），變數樹以 handle 延遲展開：物件欄位（含父類別）、陣列（每次 200 個）、`List`／`Map`（只對 `java.util` 類別呼叫 `toArray()`、`entrySet()`，單執行緒呼叫，其他執行緒保持暫停）。 |
| F8、F9 等快捷鍵 | 和 IntelliJ 相同；偵錯鍵只在暫停時攔截，可以在快捷鍵面板修改。 |

偵錯啟動時 JVM 以 `server=n` 連回編輯器在 `127.0.0.1` 開的隨機埠，不需要先找空的連接埠；附加模式連到 devloop 的 5005，devloop 重啟應用程式後每秒重試，自動重新附加。classpath 以 `CLASSPATH` 環境變數傳入（JDK 8 的 `java` 不支援 `@argfile`，Windows 命令列有長度限制）；主控台固定用 UTF-8（`file.encoding`、`stdout.encoding`，Linux 語系不是 UTF-8 時補 `LC_ALL=C.UTF-8`）。

測試（`test/jdwp.test.js`、`test/java-run.test.js`）用真的 JDK 21 與 JDK 8 執行：中斷點、步進進入／跳過／跳出、執行到游標、變數與物件、集合、附加到執行中的程式；一般專案與 Maven 專案的執行、主控台輸入、JUnit 通過與失敗、編譯錯誤位置、換 JDK 後重新編譯。
