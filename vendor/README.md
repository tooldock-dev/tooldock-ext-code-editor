# vendor

| 檔案 | 說明 |
|---|---|
| `junit-platform-console-standalone-1.11.4.jar` | [JUnit](https://junit.org/junit5/) Platform Console Launcher 1.11.4（含 JUnit Jupiter 5.11.4 與 Vintage 引擎），Eclipse Public License 2.0（`JUNIT-LICENSE.md`；jar 內另附各子元件授權）。未經修改，取自 Maven Central：<https://repo1.maven.org/maven2/org/junit/platform/junit-platform-console-standalone/1.11.4/junit-platform-console-standalone-1.11.4.jar> |
| `cfr-0.152.jar` | [CFR](https://www.benf.org/other/cfr/) 0.152 Java 反編譯器，MIT 授權（`CFR-LICENSE.txt`）。未經修改，取自 Maven Central：<https://repo1.maven.org/maven2/org/benf/cfr/0.152/cfr-0.152.jar> |

驗證：

- SHA-1（Maven Central 公布）：`48ef4892cfe8feffddbbd0ff077735140557db74`
- SHA-256：`f686e8f3ded377d7bc87d216a90e9e9512df4156e75b06c655a16648ae8765b2`

```bash
shasum -a 1 vendor/cfr-0.152.jar
```

只有在使用者開啟 `.class` 檔且電腦上有 Java 時，才會以 `java -jar vendor/cfr-0.152.jar <檔案> --silent true` 執行；不連網，輸出只顯示在唯讀分頁中。

JUnit Console Launcher：

- SHA-1（Maven Central 公布）：`44650aaff63a4dbb63cb0bf0f3725a4eb9406da1`
- SHA-256：`b016ef6b1c3454d6d7c2c88ce081dabf289699686af6622d6e4e2e1b54b4a2fc`

只在使用者執行或偵錯 JUnit 測試時使用：放在 classpath 最前面，以 `org.junit.platform.console.ConsoleLauncher execute --select-class …` 執行測試，結果讀它寫的 XML 報表。支援 Java 8 以上；專案有 JUnit 4 時由 Vintage 引擎執行。
