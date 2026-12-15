package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** 實際啟動子程序，走過：首次建置 → 異動 → 新 jar 先完成 → 安靜後交換重啟 → 編譯錯誤 → 啟動失敗回復 → 重新啟動略過完整建置。 */
class DevLoopIntegrationTest {
    @TempDir Path dir;

    private static final long QUIET = 1_500;

    private Config config() {
        return Config.parse("-p", dir.toString(), "--quiet", QUIET + "ms", "--settle", "100ms", "--poll", "50ms",
                "--no-debug", "--stop-timeout", "5s", "--startup-grace", "20s");
    }

    private static Thread run(DevLoop loop) {
        Thread t = new Thread(loop::run, "devloop-test");
        t.start();
        return t;
    }

    private static long pid(DevLoop l) { return Long.parseLong(field(l.statusJson(), "appPid")); }

    static String field(String json, String name) {
        int i = json.indexOf("\"" + name + "\":") + name.length() + 3;
        int e = i;
        while (e < json.length() && ",}".indexOf(json.charAt(e)) < 0) e++;
        return json.substring(i, e).replace("\"", "");
    }

    @Test
    void JDK8專案_自動更新() throws Exception {
        Path home = TestProjects.jdk8();
        org.junit.jupiter.api.Assumptions.assumeTrue(home != null, "沒有 JDK 8，略過");
        TestProjects.app(dir, "j8a");
        Config c = config();
        c.javaHome = home;
        DevLoop loop = new DevLoop(c, new TestProjects.JavacBootstrap());
        Thread t = run(loop);
        try {
            TestProjects.await("JDK 8 啟動", 30_000, () -> TestProjects.log().contains("app version=j8a"));
            assertTrue(loop.statusJson().contains("\"jdk\":\"1.8"), loop.statusJson());
            TestProjects.greeter(dir, "j8b");
            TestProjects.await("JDK 8 重啟", 30_000, () -> TestProjects.log().contains("app version=j8b"));
            assertEquals(52, JdkTest.majorVersion(dir.resolve(".devloop/run/classes/app/Greeter.class")));
        } finally {
            loop.stop();
            t.join(30_000);
        }
    }

    @Test
    void 完整流程() throws Exception {
        TestProjects.app(dir, "v1");
        TestProjects.JavacBootstrap boot = new TestProjects.JavacBootstrap();
        DevLoop loop = new DevLoop(config(), boot);
        Thread t = run(loop);
        try {
            TestProjects.await("第一次啟動", 30_000, () -> loop.state() == DevLoop.State.RUNNING && TestProjects.log().contains("app version=v1 resource=r1"));
            assertEquals(1, boot.builds, "第一次用完整建置");
            long pid1 = pid(loop);

            // 連續兩次異動：新 jar 先完成，但 quiet 期間不重啟，且最後一次異動重新計時
            TestProjects.greeter(dir, "v2");
            TestProjects.await("新 jar 完成", 10_000, () -> loop.state() == DevLoop.State.WAITING);
            assertEquals(pid1, pid(loop), "新 jar 已完成但還在安靜期，不重啟");
            Thread.sleep(QUIET / 2);
            TestProjects.greeter(dir, "v3");
            TestProjects.write(dir.resolve("src/main/resources/app.txt"), "r2");
            long lastChange = System.currentTimeMillis();
            TestProjects.await("等待中", 10_000, () -> loop.state() == DevLoop.State.WAITING);
            assertEquals(pid1, pid(loop));
            TestProjects.await("重啟", 30_000, () -> TestProjects.log().contains("app version=v3 resource=r2"));
            assertTrue(System.currentTimeMillis() - lastChange >= QUIET, "最後一次異動後滿安靜期才重啟");
            assertFalse(TestProjects.log().contains("app version=v2"), "中間版本不會被啟動");
            long pid2 = pid(loop);
            assertNotEquals(pid1, pid2);
            assertFalse(ProcessHandle.of(pid1).map(ProcessHandle::isAlive).orElse(false), "舊程序已停止");
            assertTrue(Files.isRegularFile(dir.resolve(".devloop/run/app.prev.jar")), "保留上一版 jar");

            // 編譯錯誤：不重啟、舊程序繼續跑；修正後才重啟
            TestProjects.write(dir.resolve("src/main/java/app/Greeter.java"), "package app; public class Greeter { 錯誤 }");
            TestProjects.await("編譯錯誤", 10_000, () -> loop.state() == DevLoop.State.COMPILE_ERROR);
            Thread.sleep(QUIET + 300);
            assertEquals(pid2, pid(loop), "編譯錯誤不重啟");
            TestProjects.greeter(dir, "v4");
            TestProjects.await("修正後重啟", 30_000, () -> TestProjects.log().contains("app version=v4"));

            // 新版本啟動失敗：換回上一版 jar
            TestProjects.greeter(dir, "boom");
            TestProjects.await("回復", 30_000, () -> TestProjects.log().contains("換回上一版 jar"));
            TestProjects.await("舊版本重新啟動", 30_000, () -> loop.state() == DevLoop.State.RUNNING
                    && TestProjects.log().lastIndexOf("app version=v4") > TestProjects.log().indexOf("換回上一版 jar"));
            TestProjects.greeter(dir, "v5");
            TestProjects.await("之後的異動照常", 30_000, () -> TestProjects.log().contains("app version=v5"));

            // 刪除類別：舊 class 一起刪除
            TestProjects.write(dir.resolve("src/main/java/app/Extra.java"), "package app; class Extra {}");
            TestProjects.await("Extra 編譯", 10_000, () -> Files.exists(dir.resolve(".devloop/run/classes/app/Extra.class")));
            Files.delete(dir.resolve("src/main/java/app/Extra.java"));
            TestProjects.await("Extra 刪除", 10_000, () -> !Files.exists(dir.resolve(".devloop/run/classes/app/Extra.class")));
        } finally {
            loop.stop();
            t.join(30_000);
        }
        assertEquals(DevLoop.State.STOPPED, loop.state());
        assertFalse(Files.exists(dir.resolve(".devloop/run/app.pid")));
        assertTrue(loop.metrics.series.get("downtime_ms").count() >= 3);
        assertTrue(loop.metrics.series.get("compile_ms").count() >= 3);

        // 常駐服務停止期間的異動：重新啟動時只 javac，不再完整建置
        TestProjects.greeter(dir, "v6");
        TestProjects.JavacBootstrap boot2 = new TestProjects.JavacBootstrap();
        DevLoop loop2 = new DevLoop(config(), boot2);
        Thread t2 = run(loop2);
        try {
            TestProjects.await("再次啟動", 30_000, () -> TestProjects.log().contains("app version=v6"));
            assertEquals(0, boot2.builds, "pom.xml 沒變，不跑完整建置");
        } finally {
            loop2.stop();
            t2.join(30_000);
        }
        try (var s = Files.list(dir)) {
            assertEquals(List.of(".devloop", "src", "target"), s.map(p -> p.getFileName().toString()).sorted().toList(),
                    "devloop 的檔案都在 .devloop 裡（target 是建置產生的）");
        }
    }
}
