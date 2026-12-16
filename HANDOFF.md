# 交接：程式碼導覽、索引評估、Java 加速

更新：2026-12-16　分支：`claude/clever-sagan-tlpxm8`（已推送，尚未建立 PR，版本號仍是 1.7.0）

## 在新電腦接手

```bash
git fetch origin claude/clever-sagan-tlpxm8
git checkout claude/clever-sagan-tlpxm8
npm install
npm test          # 預期：153 通過、2 略過（macOS 終端機測試），Java 測試需要 JDK 8／21，找不到時略過
npx tooldock-ext validate
npm run dev       # 在 ToolDock 裡實際試用
```

Java 測試寫死 JDK 路徑 `/usr/lib/jvm/java-21-openjdk-amd64`、`/usr/lib/jvm/java-8-openjdk-amd64`（`test/java-run.test.js`、`test/javacd.test.js` 的 `HOMES`）；桌面電腦是 macOS／Windows 時這些測試會略過，要跑的話改 `HOMES`。

## 這次完成的事

| 項目 | 檔案 |
|---|---|
| 字詞索引：每個文字檔記「字詞袋」，跨檔案搜尋先排除一定不符合的檔案（設定 `codeEditor.searchIndex`） | `backend/symbols.js`（`wordFilter`）、`backend/search.js`、`ui/code-core.js`（`wordBlob`、`wordNeedles`） |
| 大綱：定義加上所在類別 `owner` 與範圍 | `ui/code-core.js`（`blankCode`、`outline`） |
| `⌘T` 符號搜尋、`類別.` 列出成員；`⇧⌘O` 檔案大綱 | `backend/symbols.js`（`workspaceSymbols`）、`ui/app.js`（符號搜尋一節） |
| `⌥⇧H` 呼叫階層（側欄「呼叫」），含子類別判斷 | `ui/code-core.js`（`callSitesIn`、`groupCalls`）、`backend/symbols.js`（`callers`、`subtypes`）、`ui/app.js`（呼叫階層一節） |
| Linux（Node 20+）也開啟遞迴檔案監看 | `backend/symbols.js` |
| 常駐 javac（每個 JDK 一個，失敗時改回一般 javac） | `backend/java/javacd.js`、`backend/java/JavacServer.java`、`backend/java/build.js` |
| 開 Java 檔時預先暖機、存檔時背景預先編譯 | `backend/index.js`（`javaPrewarm`、`precompileSoon`）、`ui/java.js` |
| 啟動加速參數（`-XX:TieredStopAtLevel=1 -XX:+UseSerialGC`，Java 環境可關） | `backend/java/run.js`（`fastStartOpts`）、`backend/java/props.js`（`fastStart`）、`ui/index.html` |
| 測試 | `test/code-nav.test.js`、`test/javacd.test.js` |
| 設計文件與實測數據 | `docs/design/2026-12-16-code-navigation-index.md` |
| 評估腳本 | `scripts/bench-index.js`、`scripts/bench-java.js` |
| 畫面檢查（Playwright＋假的 ToolDock 宿主） | `scripts/ui-check/harness.js`、`scripts/ui-check/nav-steps.js` |

## 重要數據（細節在設計文件）

- 索引（spring-framework，1.1 萬檔）：搜尋快 5.7～20 倍（1.2 秒 → 60～220 ms），找呼叫者 5 秒 → 35～480 ms；建立 3～4 秒，重啟 0.4～0.6 秒，存檔 32 MB。
- **跨檔案文字搜尋仍比 VS Code 的 ripgrep 慢 1.7～4.5 倍**。
- Java（Spring Boot 3.4.1）：改 1 檔後編譯 699 → 73 ms；改檔後執行 2710 → 1629 ms（存檔時已背景編譯）；改檔後偵錯 2976 → 1784 ms；沒改檔直接偵錯沒有差別。
- **VS Code 的數字沒有實測**（雲端環境裝不了），比較方法寫在設計文件「在自己的電腦上和 VS Code 比較」。

## 建議的下一步

1. **在桌面電腦上實際和 VS Code＋Red Hat Java 比較**（設計文件的三個步驟），把數字補進設計文件。
2. 在 ToolDock 裡實際試用（`npm run dev`）：`⌘T`、`⇧⌘O`、`⌥⇧H`、Java 環境的「啟動加速」勾選框；確認 macOS／Windows 的快捷鍵沒有被系統或 ToolDock 攔截。
3. 追上 ripgrep：把搜尋的讀檔與比對移到 worker threads，或系統有 `rg` 時交給它（要把位元組位置換算成字元位置）。
4. 決定版本號（例如 1.8.0）與是否建立 PR。

## 重跑評估與畫面檢查

```bash
git clone --depth 1 https://github.com/spring-projects/spring-framework.git ~/bench/spring-framework
node scripts/bench-index.js ~/bench/spring-framework --runs 3
node scripts/bench-java.js --jdk <JDK 21 的路徑> --runs 5          # 需要 mvn；第一次會下載 Spring Boot 相依套件
node scripts/ui-check/harness.js ~/bench/spring-framework /tmp/shots scripts/ui-check/nav-steps.js
```

畫面檢查需要 Playwright（`npm i -D playwright && npx playwright install chromium`，這個專案的 package.json 沒有列）。

## 已知限制與注意

- 呼叫階層與符號搜尋不分析型別；介面、反射、lambda 變數、框架呼叫找不到。
- 常駐 javac 多一個 JVM（約 100 MB，閒置 10 分鐘結束）；環境變數 `TOOLDOCK_JAVAC_FORK=1` 停用。
- AppCDS 試過不採用：不會建立封存、和 jdwp 一起用時 JVM 無法啟動。
- Linux 遞迴監看超過 inotify 上限時會自動改回每次查詢前檢查修改時間。
