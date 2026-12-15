package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ConfigTest {
    @TempDir Path dir;

    @Test
    void 時間格式() {
        assertEquals(30_000, Config.duration("30s"));
        assertEquals(500, Config.duration("500ms"));
        assertEquals(120_000, Config.duration("2m"));
        assertEquals(1500, Config.duration("1.5s"));
        assertEquals(250, Config.duration("250"));
        assertThrows(IllegalArgumentException.class, () -> Config.duration("abc"));
    }

    @Test
    void 預設值與命令列() {
        Config c = Config.parse("-p", dir.toString(), "--quiet", "10s", "--layout", "boot", "--jvm-opt", "-Xmx256m",
                "--javac", "fork", "--no-debug", "--", "--server.port=9090", "--x");
        assertEquals(dir, c.project);
        assertEquals(10_000, c.quietMillis);
        assertEquals(Config.Layout.BOOT, c.layout);
        assertTrue(c.javacFork);
        assertEquals(0, c.debugPort);
        assertEquals(List.of("--server.port=9090", "--x"), c.appArgs);
        assertTrue(c.appJvmOpts().containsAll(Config.DEFAULT_APP_JVM_OPTS));
        assertTrue(c.appJvmOpts().contains("-Xmx256m"));
        assertEquals(30_000, Config.parse().quietMillis);
        assertThrows(IllegalArgumentException.class, () -> Config.parse("--nope"));
    }

    @Test
    void 所有檔案都在專案設定資料夾() {
        Config c = Config.parse("-p", dir.toString());
        assertEquals(dir.resolve(".devloop"), c.configDir());
        assertEquals(dir.resolve(".devloop/devloop.properties"), c.configFile());
        assertTrue(c.workDir().startsWith(c.configDir()), "執行期快取要在設定資料夾裡");
    }

    @Test
    void 設定檔存讀_命令列優先() throws Exception {
        Config c = Config.parse("-p", dir.toString());
        c.quietMillis = 12_000;
        c.mainClass = "com.example.App";
        c.jvmOpts.add("-Dname=a b");
        c.jvmOpts.add("-Dwin=C:\\work\\x");
        c.appArgs.add("--spring.profiles.active=dev");
        c.testOnChange = true;
        Path f = c.save();
        assertEquals(dir.resolve(".devloop/devloop.properties"), f);
        assertEquals("run/\n", Files.readString(dir.resolve(".devloop/.gitignore")));
        try (var s = Files.list(dir)) {
            assertEquals(List.of(dir.resolve(".devloop")), s.toList(), "專案根目錄不應出現其他檔案");
        }

        Config r = Config.parse("-p", dir.toString());
        assertEquals(12_000, r.quietMillis);
        assertEquals("com.example.App", r.mainClass);
        assertEquals(List.of("-Dname=a b", "-Dwin=C:\\work\\x"), r.jvmOpts);
        assertEquals(List.of("--spring.profiles.active=dev"), r.appArgs);
        assertTrue(r.testOnChange);
        assertEquals("Started \\S+ in [0-9.]+ seconds", r.readyPattern);

        Config o = Config.parse("-p", dir.toString(), "--quiet", "5s");
        assertEquals(5_000, o.quietMillis, "命令列優先於設定檔");
    }

    @Test
    void 只給設定檔時專案是設定資料夾的上一層() throws Exception {
        Config c = Config.parse("-p", dir.toString());
        c.save();
        Config r = Config.parse("--config", dir.resolve(".devloop/devloop.properties").toString());
        assertEquals(dir, r.project);
    }

    @Test
    void 設定檔打錯鍵會報錯() throws Exception {
        Files.createDirectories(dir.resolve(".devloop"));
        Files.writeString(dir.resolve(".devloop/devloop.properties"), "qiuet=3s\n");
        IllegalArgumentException e = assertThrows(IllegalArgumentException.class, () -> Config.parse("-p", dir.toString()));
        assertTrue(e.getMessage().contains("qiuet"));
    }

    @Test
    void 參數切分() {
        assertEquals(List.of("-Xmx1g", "-Da=b c", "x"), Config.splitArgs(" -Xmx1g  \"-Da=b c\" x "));
        assertEquals("-Xmx1g \"-Da=b c\"", Config.joinArgs(List.of("-Xmx1g", "-Da=b c")));
        assertFalse(Config.splitArgs("").iterator().hasNext());
    }
}
