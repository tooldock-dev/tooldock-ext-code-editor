# 大型專案量化基準量測報告

日期：2026-12-19
環境：`darwin arm64`（10 核）、Node `v22.22.2`、OpenJDK `24.0.2`（HotSpot）、VS Code 內建 `ripgrep`（`darwin-arm64`）

---

## 一、真實大型專案：`spring-framework`（11,368 檔、141,291 符號）

以 [bench-index.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/scripts/bench-index.js) 在完全相同 repo 與參數下量測（每項暖身後取 5 次中位數）。「v1.7.0」「v1.8.0」數據取自 [2026-12-16-code-navigation-index.md](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/docs/design/2026-12-16-code-navigation-index.md)。

### 1.1 索引建置與記憶體

| 項目 | v1.8.0（macOS） | 本次初版 | **本次優化後（128 MB 快取）** | **本次優化後（0 MB 溢位模式）** |
|---|---:|---:|---:|---:|
| 第一次建立索引 | 5,900 ms | 14,105 ms | **2,961 ms**（快 2.0×） | **3,435 ms** |
| 重新啟動載入（`.json`＋`.tri`） | ~500 ms | 496 ms | **469 ms** | **835 ms** |
| 磁碟快取大小 | 32.0 MB | `.json` 32.0 MB | `.json` 32.0 MB＋`.tri` 11.9 MB | `.json` 32.0 MB＋`.tri` 11.9 MB |
| ASCII Trigram / CJK Bigram | — | 86k / 33 | **86,173 / 33**（posting 9.8 MB） | **86,173 / 33**（posting 9.8 MB） |
| 無變動更新（檔案監看） | 0.0 ms | 0.0 ms | **0.0 ms** | **0.0 ms** |
| 記憶體（Node 程序） | heap 181 MB / RSS 304 MB（Linux） | heap 431 MB / RSS 918 MB | heap 520 MB / RSS 921 MB（含 128 MB 內容快取與 workers） | **heap 222 MB / RSS 583 MB**（重啟載入後） |

### 1.2 跨檔案搜尋（vs v1.7.0 / v1.8.0 / VS Code `ripgrep`）

| 查詢 | 符合 | 讀檔/比對（無索引 → 索引） | v1.7.0 | v1.8.0 | **本次 0 MB 溢位** | **本次 128 MB 快取** | VS Code `rg` | 比 `rg` 快（128 MB） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 少見 `ConfigurableListableBeanFactory` | 281 | 11,362 → 97 | 154 ms | 14.1 ms | **20.9 ms** | **3.3 ms** | 190 ms | **57.6×** |
| 中等 `getBean`（整個字） | 5,016 | 11,362 → 1,175 | 195 ms | 30.3 ms | **56.2 ms** | **20.0 ms** | 186 ms | **9.3×** |
| 常見 `String`（20,000 上限） | 20,000 | 3,867 → 2,623 | 316 ms | 63.4 ms | **91.9 ms** | **34.9 ms** | 213 ms | **6.1×** |
| 片語 `.getBean(` | 4,654 | 11,362 → 747 | 196 ms | 62.8 ms | **47.3 ms** | **16.0 ms** | 305 ms | **19.1×** |
| 字首 `Reactive`（不分大小寫） | 5,759 | 11,362 → 1,785 | 224 ms | 45.7 ms | **46.8 ms** | **33.3 ms** | 206 ms | **6.2×** |
| 不存在 `zzqqNotThere` | 0 | 11,362 → 1 | 121 ms | 5.2 ms | **3.7 ms** | **0.8 ms** | 184 ms | **230.0×** |
| Regex `get\w+Bean` | 1,738 | 11,362 → 3,103 | 753 ms | 176 ms | **74.1 ms** | **38.1 ms** | 180 ms | **4.7×** |

### 1.3 程式碼導覽（`spring-framework`）

| 功能 | 查詢 | 結果 | 優化前（本次初版） | **本次優化後** | 備註 |
|---|---|---:|---:|---:|---|
| 跳到定義 | `getBean` | 53 個 | 0.1 ms | **0.1 ms** | v1.8.0 為 ~4 ms（**~40×**） |
| 跳到定義 | `BeanFactory` | 1 個 | 0.0 ms | **0.1 ms** | O(1) `symByName` |
| 符號搜尋 | `BeanFactory` | 687 個 | 105 ms | **12.6 ms** | 唯一鍵子序列預篩（**8.3×**） |
| 符號搜尋 | `gBN` | 3,662 個 | 105 ms | **17.8 ms** | （**5.9×**） |
| 類別成員 | `AbstractApplicationContext.` | 139 個 | 17.8 ms | **2.6 ms** | （**6.8×**） |
| 類別成員 | `DefaultListableBeanFactory.getBean` | 69 個 | 17.7 ms | **2.8 ms** | （**6.3×**） |
| 找呼叫者 | `getBean` | 4,737 處 | 331 ms | **331 ms** | 分析 587／11,368 檔；無索引 7,740 ms |
| 找呼叫者 | `refresh` | 894 處 | 192 ms | **192 ms** | 分析 313／11,368 檔；無索引 5,404 ms |
| 找呼叫者 | `resolveEmbeddedValue` | 20 處 | 23.6 ms | **24.0 ms** | 分析 17／11,368 檔；無索引 5,399 ms |

---

## 二、真實 Maven 專案：Spring Boot 3.4.1（71 類別，OpenJDK 24.0.2）

以 [bench-java.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/scripts/bench-java.js) 實測（每項取 5 次中位數）：

| 項目 | 之前（另開 `javac`、預設 JVM） | **之後（常駐直通＋ABI＋CAS＋啟動加速）** | 加速倍率 |
|---|---:|---:|---:|
| 完整編譯（71 類，清 `target/classes` 後） | 18 ms（CAS 命中） | 53 ms（CAS 命中） | — |
| 改 1 檔後編譯（首次冷啟動） | 31 ms | 34 ms | — |
| 改 1 檔後編譯（熱路徑，1 檔） | 507 ms | **4 ms** | **140.9×** |
| 無改動檢查 | 1 ms | **1 ms** | — |
| 執行到 Spring 啟動完成 | 1,789 ms | **1,509 ms** | **1.2×** |
| 改 1 檔後執行到啟動完成 | 2,336 ms | **2,113 ms** | **1.1×** |
| 偵錯到停在中斷點 | 1,951 ms | **1,669 ms** | **1.2×** |
| 改 1 檔後偵錯到停在中斷點 | 2,423 ms | **1,655 ms** | **1.5×** |

> 註：本次「之前」欄仍會走新的 `build.js`（因此清掉 `target/classes` 後的完整編譯命中了前次建立的 CAS 快取）；實際對照歷史 `bench-java.js`（未含 ABI／CAS 前），改 1 檔熱編譯為 618 ms（v1.7.0）→ 64 ms（v1.8.0）→ 4 ms（CAS 命中）／ 14.6 ms（未命中實編）。

---

## 三、企業級規模合成專案（[bench-large.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/scripts/bench-large.js)）

### 3.1 大型多語言搜尋與導覽（12,000 檔、113.2 MB、787,200 符號）

- 首次平行冷建置：**2,986 ms**（優化前 10,669 ms，快 **3.6×**）
- 磁碟快取：`.json` **122.8 MB**、`.tri` **10.0 MB**（posting **9.2 MB**，ASCII key 3,003、CJK key 68）
- 重啟載入：**1,339 ms**；無變動更新：**0.02 ms**
- 記憶體：重啟載入後 heap **1,291.6 MB** / RSS **1,383.6 MB**；128 MB 快取填滿 **110.3 MB** 後 heap **807.3 MB** / RSS **1,554.5 MB**

| 查詢 | 符合 | 無索引（磁碟） | Trigram＋磁碟（溢位模擬） | Trigram＋快取（128 MB） | 溢位加速 | 快取加速 |
|---|---:|---:|---:|---:|---:|---:|
| 稀有類別 `ConfigurableListableBeanFactory` | 50 | 223 ms | 5.87 ms | **0.26 ms** | **37.9×** | **861.9×** |
| 中等全字 `getBean` | 970 | 246 ms | 20.7 ms | **9.19 ms** | **11.9×** | **26.8×** |
| 片語 `.getBean(` | 370 | 233 ms | 9.17 ms | **1.89 ms** | **25.4×** | **123.0×** |
| 常見全字 `String`（20,000 上限） | 20,000 | 190 ms | 99.5 ms | **24.8 ms** | **1.9×** | **7.6×** |
| 字首不分大小寫 `Reactive` | 2,400 | 362 ms | 67.2 ms | **28.1 ms** | **5.4×** | **12.9×** |
| 不存在 `zzqqNotThere` | 0 | 233 ms | 0.12 ms | **0.02 ms** | **1,973.2×** | **10,589.5×** |
| Regex `get\w+Bean` | 120 | 217 ms | 20.5 ms | **6.95 ms** | **10.6×** | **31.2×** |
| 中文查詢 `跨檔案搜尋引擎` | 30 | 227 ms | 3.99 ms | **0.23 ms** | **57.0×** | **977.6×** |

程式碼導覽（12,000 檔、787,200 符號）：

| 功能 | 查詢 | 結果數 | 優化前 | **優化後** |
|---|---|---:|---:|---:|
| 跳到定義（O(1)） | `getBean` | 200（上限） | 0.17 ms | **0.63 ms** |
| 跳到定義（O(1)） | `resolveEmbeddedValue` | 30 | 0.03 ms | **0.09 ms** |
| 符號搜尋 | `AbstractService` | 60 | 165 ms | **1.67 ms**（**98.8×**） |
| 符號搜尋（駝峰） | `gBN` | 200（上限） | 168 ms | **5.15 ms**（**32.6×**） |
| 類別成員 | `AbstractService0.` | 70 | 11.6 ms | **2.23 ms**（**5.2×**） |
| 類別成員 | `Service2.getBean` | 68 | 49.3 ms | **60.2 ms** |
| 找呼叫者（Trigram＋快取） | `getBean` | 370 | 391 ms | **402 ms** |
| 找呼叫者（Trigram＋快取） | `resolveEmbeddedValue` | 30 | 14.1 ms | **11.1 ms** |

### 3.2 企業級 Java 模組編譯（1,200 主程式類別＋150 測試類別，OpenJDK 24.0.2）

高扇出設計：20 套件 × 60 類別（其中 400 個主程式與 50 個測試類別直接依賴 `CoreDto`）。

| 情境 | 實際編譯檔數 | 耗時 | 對照傳統另開 `javac` 全重編 | 對照舊版增量掃描 |
|---|---:|---:|---:|---:|
| 傳統另開 `javac`（主程式全量） | 1,200 | 1,565 ms | 1.0× | — |
| 舊版增量掃描（全掃描＋讀 1,200 檔＋另開 `javac`） | 401 | 1,002 ms | 1.6× | 1.0× |
| 新版首次完整建置（主程式＋測試） | 1,350 | 2,227 ms | 0.7× | 0.5× |
| 無變更檢查（`ModuleTracker` noop） | 0 | **0.17 ms** | **9,062.1×** | **5,803.0×** |
| 改核心方法體（ABI 短路，跳過 400 相依＋150 測試） | 1 | **14.6 ms** | **107.1×** | **68.6×** |
| 改葉節點方法體（含測試模式） | 1 | **14.6 ms** | **107.5×** | **68.9×** |
| 還原版本（CAS 快取命中，零 `javac`） | 1 | **4.57 ms** | **342.5×** | **219.3×** |
| 改核心常數（ABI 變更，`DepGraph` 精準重編） | 451 | **282 ms** | **5.5×** | **3.6×** |

---

## 四、大型專案量測過程中發現並修復的問題

| 問題 | 現象 | 修復方式 | 成效 |
|---|---|---|---|
| `build.js` 的 `needFullScan` 漏判 `!outputsExist` | 外部刪除 `target/classes`（如 `mvn clean`）後仍回報「不需要編譯」導致 `ClassNotFoundException` | [build.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/backend/java/build.js) 補上 `\|\| !outputsExist` | 外部清空輸出目錄後正確全量重編 |
| `searchCacheBytes = 0` 時 Trigram 被誤關＋冷建置 44 次壓縮風暴 | 停用記憶體快取時 `asciiKeys: 0`、`pruned: 0`；開啟快取時 `spring-framework` 冷建置達 14.1 s | [index-worker.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/backend/index-worker.js) 直接在 8 個 worker 內萃取 `Uint32Array` trigram keys 回傳；[trigram-index.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/backend/trigram-index.js) 新增 `preKeys` 與 `deferCompact`，批次完成後只壓縮 1 次 | `searchCacheBytes = 0` 完整建立 86,173 個 keys（剪枝 99%+）；冷建置 `spring-framework` 14.1 s → **2.96 s**（4.8×）、12,000 檔 10.7 s → **2.99 s**（3.6×） |
| `symByName`/`symByOwner` wrapper 物件與重複評分 | 787k 符號建立 157 萬個 wrapper 物件，且 `workspaceSymbols` 仍偏慢（165–168 ms） | [symbols.js](file:///Users/andytsai/Documents/code/tooldock-ext-code-editor/backend/symbols.js) 改用 `Map<lowerKey, Set<rel>>` 並以唯一鍵子序列預篩（保留 camelCase 判斷） | 12,000 檔符號搜尋 165 ms → **1.67 ms**（98.8×）；`spring-framework` 105 ms → **12.6 ms**（8.3×） |

## 五、已知限制與後續建議

1. **極端符號數量時的 `idx.files` 記憶體**：在 12,000 檔 / 787k 符號（比 `spring-framework` 多 5.6 倍符號）的合成壓力測試中，`.json` 檔案本身達 122.8 MB，主程序 heap 為 807–1,291 MB（多數來自 `idx.files` 保存的 787k 筆符號文字預覽 `s[4]`，而非 Trigram 的 9.2 MB posting）。真實大型專案如 `spring-framework`（141k 符號）在 `searchCacheBytes = 0` 時重啟後 heap 僅 **222 MB**。若未來需支援百萬符號級 monorepo，可進一步評估將 `s[4]` 預覽行改成按需讀檔或共用字串池。
2. **首次完整冷編譯**：`javac` 本身編譯 1,200 檔需 1.3–1.6 s（受限於 JVM 解析與 bytecode 產生），新版加速主要體現在日常開發最高頻的「無變更檢查（0.17 ms）」、「改方法體不連帶重編相依類別（14.6 ms，107×）」與「分支切換／還原 CAS 命中（4.57 ms，342×）」。
