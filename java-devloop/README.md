# devloop：Java／Spring Boot 本機自動更新常駐服務

改完 Java 存檔，devloop 會在背景用 javac 編譯異動的檔案，並先打包好新 jar。**最後一次異動後 30 秒內沒有新異動**，才停掉舊程序、交換 jar、啟動新程序。偵錯埠（5005）每次重啟都一樣，IDE 隨時可以連上。

- 第一次（以及 `pom.xml` 異動時）用 `mvn` 完整建置，之後只用 `javac`。
- 父子程序：devloop 是父程序，Spring Boot 是子程序。devloop 不論怎麼結束（包含 `kill -9`），子程序都會跟著結束。
- 編譯錯誤時不重啟，舊版本繼續執行；新版本啟動失敗時自動換回上一版 jar。
- 可以在背景執行對應的 JUnit 測試。
- 有網頁介面：可以設定專案路徑、編輯設定檔，查看狀態、重啟倒數、性能、記憶體與日誌。
- 只用 JDK，沒有其他執行期相依套件。需要 **JDK 17 以上**（JRE 沒有 javac）。

設計、記憶體優化與性能評估見 [docs/design/2026-12-15-java-devloop.md](../docs/design/2026-12-15-java-devloop.md)。

## 安裝

```bash
cd java-devloop
mvn package            # 產生 target/devloop.jar，並執行測試
```

## 使用

```bash
# 命令列：在 Spring Boot 專案（有 pom.xml 的資料夾）執行
java-devloop/bin/devloop -p ~/work/my-app

# 網頁介面：http://127.0.0.1:7600/，可以在介面選專案、改設定
java-devloop/bin/devloop --ui --open

# 常用選項
java-devloop/bin/devloop -p ~/work/my-app --quiet 10s --jvm-opt -Xmx512m --test-on-change -- --spring.profiles.active=dev
```

Windows 請用 `bin\devloop.cmd`。`bin/devloop` 內含調校過的常駐服務 JVM 參數，可以用 `DEVLOOP_JAVA_OPTS` 覆寫。

執行中可以在終端機輸入：

| 指令 | 說明 |
|---|---|
| `r` | 立即重啟（不等 30 秒） |
| `c` | 全部重新 javac（改了常數或方法簽章時） |
| `b` | 重新以 mvn 完整建置 |
| `t` | 執行全部 JUnit 測試 |
| `s` | 狀態 |
| `m` | 性能統計 |
| `q` | 結束（同時停掉應用程式） |

偵錯：IDE 以「Remote JVM Debug」連 `127.0.0.1:5005`。`--debug-suspend` 會讓應用程式等偵錯器連上才開始執行；`--no-debug` 關閉偵錯埠。

## 設定檔

所有檔案都在專案的設定資料夾 `.devloop/` 裡，專案根目錄不會多出其他檔案：

```
<專案>/.devloop/
  devloop.properties   專案設定（可以提交到 git）
  .gitignore           排除 run/
  run/                 執行期快取（classes、jar、pid、classpath），隨時可以刪除
~/.devloop/runner.properties   執行器設定：介面埠 uiPort、最近開過的專案
```

優先順序：預設值 < 設定檔 < 命令列。`--config FILE` 可以指定其他設定檔。

```properties
# <專案>/.devloop/devloop.properties
quiet=30s
layout=thin
mainClass=
jvmOpts=-Xmx512m "-Dspring.profiles.active=dev"
defaultJvmOpts=true
appArgs=--server.port=8080
debugPort=5005
debugHost=127.0.0.1
debugSuspend=false
javac=inproc
keepCompiler=false
testOnChange=true
```

| 鍵／選項 | 預設 | 說明 |
|---|---|---|
| `quiet`／`--quiet` | `30s` | 最後一次異動後多久沒有新異動才重啟 |
| `settle`／`--settle` | `300ms` | 異動後多久開始編譯 |
| `poll`／`--poll` | `1s` | 掃描間隔 |
| `layout`／`--layout` | `auto` | `thin`：專案類別 jar＋classpath（快）；`boot`：重新包 Spring Boot 可執行 jar |
| `mainClass`／`--main-class` | Start-Class | 主類別 |
| `jvmOpts`／`--jvm-opt` | | 應用程式的 JVM 參數 |
| `defaultJvmOpts`／`--no-default-jvm-opts` | `true` | 加上省記憶體／快速啟動的預設參數 |
| `appArgs`／`-- ...` | | 應用程式參數 |
| `debugPort`／`--debug-port`、`--no-debug` | `5005` | JDWP 偵錯埠，`0` 關閉 |
| `debugHost`／`--debug-host` | `127.0.0.1` | 偵錯埠綁定位址 |
| `debugSuspend`／`--debug-suspend` | `false` | 啟動時等偵錯器 |
| `javac`／`--javac` | `inproc` | `inproc`：在 devloop 內編譯（快）；`fork`：每次另開 javac（省記憶體） |
| `keepCompiler`／`--keep-compiler` | `false` | 重啟後保留編譯器快取 |
| `release`／`--release` | | javac `--release` |
| `encoding`／`--encoding` | `UTF-8` | 原始碼編碼 |
| `testOnChange`／`--test-on-change` | `false` | 編譯成功後在背景執行對應的 JUnit |
| `mvn`／`--mvn` | `mvnw` 或 `mvn` | Maven 指令 |
| `readyPattern`／`--ready-pattern` | Spring Boot 的 `Started ... in ... seconds` | 判斷啟動完成的日誌 |
| `stopTimeout`／`--stop-timeout` | `15s` | 優雅關閉逾時，之後強制結束 |
| `startupGrace`／`--startup-grace` | `60s` | 這段時間內啟動失敗就換回上一版 jar |
| `--control-port`、`--ui`、`--open` | | HTTP 控制埠／網頁介面（只綁 127.0.0.1） |
| `--rebuild` | | 忽略快取，先跑一次 mvn |

## 測試

```bash
mvn test              # 單元與整合測試（實際啟動子程序），不需要網路
mvn test -Pperf       # 性能評估，結果寫到 target/perf-report.md
mvn test -Pperf -Ddevloop.perf.cp=<專案>/.devloop/run/compile.cp   # 用真實專案的 classpath 評估 javac
```

## 限制

- 只支援單一模組的 Maven 專案。
- 只重編異動的檔案：改了 `static final` 常數或公開方法簽章時，請按 `c` 全部重新 javac。
- 增量更新時資源檔直接複製，不做 Maven 資源過濾（`${...}`）；需要時按 `b`。
