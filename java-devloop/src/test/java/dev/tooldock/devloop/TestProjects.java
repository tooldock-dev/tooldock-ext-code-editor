package dev.tooldock.devloop;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BooleanSupplier;
import java.util.stream.Stream;
import javax.tools.ToolProvider;

/** 測試用的小專案與工具。 */
final class TestProjects {
    private TestProjects() {}

    static Path write(Path file, String content) throws IOException {
        Files.createDirectories(file.getParent());
        boolean existed = Files.exists(file);
        long before = existed ? Files.getLastModifiedTime(file).toMillis() : 0;
        Files.writeString(file, content, StandardCharsets.UTF_8);
        // 檔案系統的時間精度可能只有 1 秒：確保修改時間一定變
        if (existed && Files.getLastModifiedTime(file).toMillis() <= before) {
            Files.setLastModifiedTime(file, FileTime.fromMillis(before + 1000));
        }
        return file;
    }

    /** 一個會印出 Spring Boot 樣式啟動訊息的應用程式；版本字串在 Greeter.VALUE。 */
    static Path app(Path root, String version) throws IOException {
        write(root.resolve("src/main/java/app/Main.java"), """
                package app;
                public class Main {
                    public static void main(String[] args) throws Exception {
                        String v = Greeter.value();
                        if (v.equals("boom")) throw new IllegalStateException("啟動失敗測試");
                        System.out.println("app version=" + v + " resource=" + read());
                        System.out.println("Started Main in 0.01 seconds (process running for 0.1)");
                        Thread.sleep(600_000);
                    }
                    static String read() throws Exception {
                        // 也要能以 --release 8 編譯（JDK 8 測試）
                        try (java.io.InputStream in = Main.class.getResourceAsStream("/app.txt")) {
                            if (in == null) return "none";
                            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
                            byte[] b = new byte[256];
                            for (int n; (n = in.read(b)) > 0;) out.write(b, 0, n);
                            return out.toString("UTF-8").trim();
                        }
                    }
                }
                """);
        greeter(root, version);
        write(root.resolve("src/main/resources/app.txt"), "r1");
        return root;
    }

    static void greeter(Path root, String version) throws IOException {
        write(root.resolve("src/main/java/app/Greeter.java"), """
                package app;
                public class Greeter {
                    public static String value() { return new Object() { public String toString() { return "%s"; } }.toString(); }
                }
                """.formatted(version));
    }

    /** 不需要 Maven 的 Bootstrap：javac 全部原始碼到 target/classes，複製資源。 */
    static final class JavacBootstrap implements Bootstrap {
        int builds;

        @Override
        public ProjectState build(Config c, Path workDir) throws Exception {
            builds++;
            Jdk jdk = Jdk.resolve(c.javaHome);
            Path out = classesDir(c);
            IncrementalCompiler.deleteTree(out);
            Files.createDirectories(out);
            List<String> args = new ArrayList<>(List.of("-d", out.toString(), "-g"));
            if (jdk.feature < Runtime.version().feature()) args.addAll(List.of("--release", Integer.toString(jdk.feature)));
            try (Stream<Path> s = Files.walk(c.project.resolve("src/main/java"))) {
                s.filter(p -> p.toString().endsWith(".java")).forEach(p -> args.add(p.toString()));
            }
            int rc = ToolProvider.getSystemJavaCompiler().run(null, null, null, args.toArray(String[]::new));
            if (rc != 0) throw new IllegalStateException("javac 失敗");
            IncrementalCompiler.copyTree(c.project.resolve("src/main/resources"), out);
            ProjectState st = new ProjectState();
            st.pomHash = ProjectState.pomHash(c.project);
            st.mainClass = "app.Main";
            return st;
        }

        @Override
        public Path classesDir(Config c) { return c.project.resolve("target/classes"); }
    }

    static void await(String what, long timeoutMillis, BooleanSupplier cond) throws InterruptedException {
        long end = System.currentTimeMillis() + timeoutMillis;
        while (System.currentTimeMillis() < end) {
            if (cond.getAsBoolean()) return;
            Thread.sleep(25);
        }
        throw new AssertionError("等不到：" + what);
    }

    /** 測試環境的 JDK 8（沒有時回傳 null，相關測試略過）。 */
    static Path jdk8() {
        String env = System.getenv("JDK8_HOME");
        for (String p : new String[] {env, "/usr/lib/jvm/java-8-openjdk-amd64", "/usr/lib/jvm/java-1.8.0-openjdk",
                "/Library/Java/JavaVirtualMachines/zulu-8.jdk/Contents/Home", "C:\\Program Files\\Java\\jdk1.8.0"}) {
            if (p != null && Files.isRegularFile(Path.of(p, "bin", Launch.WINDOWS ? "java.exe" : "java"))) return Path.of(p);
        }
        return null;
    }

    static String log() { return String.join("\n", Log.since(0).subList(1, Log.since(0).size())); }
}
