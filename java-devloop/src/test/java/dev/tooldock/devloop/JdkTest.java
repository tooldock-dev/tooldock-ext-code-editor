package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.io.DataInputStream;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** 專案指定 JDK（例如 JDK 8 與 JDK 21 的專案並存）。 */
class JdkTest {
    @TempDir Path dir;

    @Test
    void 版本號() {
        assertEquals(8, Jdk.feature("1.8.0_402"));
        assertEquals(21, Jdk.feature("21.0.2"));
        assertEquals(17, Jdk.feature("17"));
        assertEquals(23, Jdk.feature("23-ea"));
        assertEquals(Runtime.version().feature(), Jdk.current().feature);
        assertThrows(IllegalArgumentException.class, () -> Jdk.of(dir));
    }

    @Test
    void 設定檔存讀javaHome() throws Exception {
        Config c = Config.parse("-p", dir.toString(), "--java-home", "/opt/jdk8");
        assertEquals(Path.of("/opt/jdk8").toAbsolutePath(), c.javaHome);
        c.save();
        assertEquals(c.javaHome, Config.parse("-p", dir.toString()).javaHome);
    }

    @Test
    void JDK8_讀版本_編譯成52_用CLASSPATH啟動_父程序消失時結束() throws Exception {
        Path home = TestProjects.jdk8();
        assumeTrue(home != null, "沒有 JDK 8，略過");
        Jdk jdk = Jdk.of(home);
        assertEquals(8, jdk.feature);
        assertFalse(jdk.argFiles());

        // inproc javac 以 --release 8 編譯
        TestProjects.app(dir, "v8");
        Path staging = Files.createDirectories(dir.resolve("staging"));
        try (IncrementalCompiler c = new IncrementalCompiler(staging, dir.resolve("w"), false, null, "UTF-8", jdk)) {
            IncrementalCompiler.Result r = c.compile(dir.resolve("src/main/java"), List.of(
                    dir.resolve("src/main/java/app/Main.java"), dir.resolve("src/main/java/app/Greeter.java")));
            assertTrue(r.ok(), r.diagnostics());
        }
        assertEquals(52, majorVersion(staging.resolve("app/Main.class")), "JDK 8 的 class 版本");
        IncrementalCompiler.copyTree(dir.resolve("src/main/resources"), staging);

        Config cfg = Config.parse("-p", dir.toString(), "--no-debug", "--java-home", home.toString());
        Files.createDirectories(cfg.workDir());
        Path jar = cfg.workDir().resolve("app.jar");
        JarPackager.packThin(staging, jar);
        AppSupervisor s = new AppSupervisor(cfg, cfg.workDir(), jdk);
        AppSupervisor.LaunchSpec spec = new AppSupervisor.LaunchSpec(jar, false, "app.Main", List.of());
        assertFalse(s.command(spec).stream().anyMatch(a -> a.startsWith("@")), "JDK 8 不能用 @argfile");
        s.start(spec);
        try {
            assertTrue(s.awaitReady(30_000), "JDK 8 啟動");
            assertTrue(TestProjects.log().contains("app version=v8 resource=r1"));
            String cmd = ProcessHandle.of(s.pid()).flatMap(p -> p.info().command()).orElse("");
            assertTrue(cmd.startsWith(home.toString()) || cmd.contains("java-8"), cmd);
        } finally {
            s.stop();
        }

        // JDK 8 沒有 ProcessHandle：agent 改看 stdin，管線關閉（父程序消失）就結束
        Path agent = new AppSupervisor(cfg, cfg.workDir(), jdk).agentJar();
        ProcessBuilder pb = new ProcessBuilder(jdk.tool("java"), "-javaagent:" + agent + "=" + ProcessHandle.current().pid(), "app.Main")
                .redirectErrorStream(true).redirectOutput(dir.resolve("child8.log").toFile());
        pb.environment().put("CLASSPATH", jar.toString());
        Process child = pb.start();
        try {
            TestProjects.await("JDK 8 子程序啟動", 30_000, () -> {
                try {
                    return Files.readString(dir.resolve("child8.log")).contains("Started");
                } catch (Exception e) {
                    return false;
                }
            });
            assertTrue(child.isAlive());
            child.getOutputStream().close(); // 等同父程序消失時作業系統關閉管線
            assertTrue(child.waitFor(20, TimeUnit.SECONDS), "管線關閉後子程序應自行結束");
            assertTrue(Files.readString(dir.resolve("child8.log")).contains("[devloop-agent]"), "agent 說明結束原因");
        } finally {
            child.destroyForcibly();
        }
    }

    @Test
    void JDK8_fork模式用JDK8的javac() throws Exception {
        Path home = TestProjects.jdk8();
        assumeTrue(home != null, "沒有 JDK 8，略過");
        Jdk jdk = Jdk.of(home);
        Path src = dir.resolve("src");
        Path a = TestProjects.write(src.resolve("p/A.java"), "package p; public class A { java.util.List<String> l = new java.util.ArrayList<>(); }");
        Path staging = Files.createDirectories(dir.resolve("staging"));
        try (IncrementalCompiler c = new IncrementalCompiler(staging, dir.resolve("w"), true, null, "UTF-8", jdk)) {
            IncrementalCompiler.Result r = c.compile(src, List.of(a));
            assertTrue(r.ok(), r.diagnostics());
            TestProjects.write(a, "package p; public class A { Object o = java.util.List.of(); }"); // List.of 是 Java 9 才有
            r = c.compile(src, List.of(a));
            assertFalse(r.ok(), "JDK 8 沒有 List.of");
        }
        assertEquals(52, majorVersion(staging.resolve("p/A.class")));
    }

    @Test
    void 不同專案用不同JDK() throws Exception {
        Path home = TestProjects.jdk8();
        assumeTrue(home != null, "沒有 JDK 8，略過");
        Config c8 = Config.parse("-p", dir.resolve("old").toString(), "--java-home", home.toString());
        Config c21 = Config.parse("-p", dir.resolve("new").toString());
        assertNotEquals(Jdk.resolve(c8.javaHome).feature, Jdk.resolve(c21.javaHome).feature);
    }

    static int majorVersion(Path cls) throws Exception {
        try (InputStream in = Files.newInputStream(cls); DataInputStream d = new DataInputStream(in)) {
            d.readInt();
            d.readUnsignedShort();
            return d.readUnsignedShort();
        }
    }
}
