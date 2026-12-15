package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class AppSupervisorTest {
    @TempDir Path dir;

    private Path appJar() throws Exception {
        TestProjects.app(dir, "v1");
        Config c = Config.parse("-p", dir.toString());
        ProjectState st = new TestProjects.JavacBootstrap().build(c, c.workDir());
        Files.createDirectories(c.workDir());
        Path jar = c.workDir().resolve("app.jar");
        JarPackager.packThin(dir.resolve("target/classes"), jar);
        assertEquals("app.Main", st.mainClass);
        return jar;
    }

    @Test
    void 父子PID_啟動完成_優雅停止() throws Exception {
        Path jar = appJar();
        Config c = Config.parse("-p", dir.toString(), "--no-debug", "--stop-timeout", "5s");
        AppSupervisor s = new AppSupervisor(c, c.workDir());
        s.start(new AppSupervisor.LaunchSpec(jar, false, "app.Main", List.of()));
        assertTrue(s.awaitReady(20_000), "應該看到 Started ... in ... seconds");
        long pid = s.pid();
        assertTrue(s.readyMillis() >= 0);
        assertEquals(Long.toString(pid), Files.readString(c.workDir().resolve("app.pid")));
        ProcessHandle child = ProcessHandle.of(pid).orElseThrow();
        assertEquals(ProcessHandle.current().pid(), child.parent().map(ProcessHandle::pid).orElse(-1L), "子程序的父程序是 devloop");
        assertTrue(child.info().commandLine().orElse("").contains("-javaagent:"), "帶 ParentWatchAgent");
        s.stop();
        assertFalse(child.isAlive());
        assertFalse(Files.exists(c.workDir().resolve("app.pid")));
    }

    @Test
    void 偵錯埠與JVM參數() throws Exception {
        Config c = Config.parse("-p", dir.toString(), "--debug-port", "5999", "--jvm-opt", "-Xmx128m");
        Files.createDirectories(c.workDir());
        List<String> cmd = new AppSupervisor(c, c.workDir()).command(new AppSupervisor.LaunchSpec(dir.resolve("a.jar"), true, null, List.of()));
        assertTrue(cmd.contains("-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5999"), cmd.toString());
        assertTrue(cmd.contains("-Xmx128m"));
        assertTrue(cmd.contains("-XX:TieredStopAtLevel=1"));
        assertEquals("-jar", cmd.get(cmd.size() - 2));
    }

    @Test
    void 父程序被強制結束時子程序也會結束() throws Exception {
        Path jar = appJar();
        Config c = Config.parse("-p", dir.toString(), "--no-debug");
        Path agent = new AppSupervisor(c, c.workDir()).agentJar();
        // 另一個 JVM 當「父程序」
        Process parent = new ProcessBuilder(Launch.jdkTool("java"), "-cp", dir.resolve("target/classes").toString(), "app.Main")
                .redirectErrorStream(true).start();
        Process child = new ProcessBuilder(Launch.jdkTool("java"), "-javaagent:" + agent + "=" + parent.pid(), "-cp", jar.toString(), "app.Main")
                .redirectErrorStream(true).redirectOutput(dir.resolve("child.log").toFile()).start();
        try {
            TestProjects.await("子程序啟動", 20_000, () -> {
                try {
                    return Files.readString(dir.resolve("child.log")).contains("Started");
                } catch (Exception e) {
                    return false;
                }
            });
            parent.destroyForcibly();   // 等同 kill -9
            assertTrue(child.waitFor(20, TimeUnit.SECONDS), "父程序消失後子程序應自行結束");
            assertNotEquals(-1, child.exitValue());
        } finally {
            parent.destroyForcibly();
            child.destroyForcibly();
        }
    }
}
