package dev.tooldock.devloop;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.Charset;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * 以 mvn（surefire）執行 JUnit 測試，在背景單一執行緒進行，不擋住編譯與重啟。
 * 同時只跑一組；跑的時候又有新要求，只保留最新的一組。
 */
final class TestRunner implements AutoCloseable {
    private final Config config;
    private final ExecutorService worker = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "devloop-tests");
        t.setDaemon(true);
        t.setPriority(Thread.MIN_PRIORITY);
        return t;
    });
    private volatile boolean running;
    private volatile String lastResult = "";
    private volatile Process current;

    TestRunner(Config config) { this.config = config; }

    boolean running() { return running; }

    String lastResult() { return lastResult; }

    /** 依異動的主程式找對應測試（Foo.java → FooTest、FooTests），加上異動的測試檔本身。 */
    static Set<String> testsFor(Path project, Collection<Path> mainSources, Collection<Path> testSources) {
        Path mainRoot = project.resolve("src/main/java");
        Path testRoot = project.resolve("src/test/java");
        Set<String> out = new LinkedHashSet<>();
        for (Path src : mainSources) {
            if (!src.startsWith(mainRoot)) continue;
            String rel = mainRoot.relativize(src).toString();
            String base = rel.substring(0, rel.length() - ".java".length());
            for (String suffix : new String[] {"Test", "Tests"}) {
                if (Files.isRegularFile(testRoot.resolve(base + suffix + ".java"))) out.add(className(base + suffix));
            }
        }
        for (Path t : testSources) {
            if (!t.startsWith(testRoot)) continue;
            String rel = testRoot.relativize(t).toString();
            out.add(className(rel.substring(0, rel.length() - ".java".length())));
        }
        return out;
    }

    private static String className(String rel) { return rel.replace('\\', '.').replace('/', '.'); }

    void runFor(Path project, Collection<Path> mainSources, Collection<Path> testSources) {
        Set<String> tests = testsFor(project, mainSources, testSources);
        if (tests.isEmpty()) return;
        submit(project, String.join(",", tests));
    }

    void runAll(Path project) { submit(project, null); }

    private void submit(Path project, String tests) {
        Process p = current;
        if (p != null && p.isAlive()) {
            Log.info("取消執行中的測試，改跑最新的");
            p.destroy();
        }
        worker.submit(() -> run(project, tests));
    }

    private void run(Path project, String tests) {
        running = true;
        long t0 = System.nanoTime();
        List<String> cmd = new ArrayList<>();
        String mvn = MavenBootstrap.mvnCommand(config);
        if (Launch.WINDOWS && mvn.endsWith(".cmd")) cmd.addAll(List.of("cmd", "/c"));
        cmd.addAll(List.of(mvn, "-B", "-q", "test"));
        if (tests != null) {
            cmd.add("-Dtest=" + tests);
            cmd.add("-Dsurefire.failIfNoSpecifiedTests=false");
        }
        Log.info("JUnit：%s", tests == null ? "全部測試" : tests);
        try {
            ProcessBuilder pb = new ProcessBuilder(cmd).directory(project.toFile()).redirectErrorStream(true);
            if (config.javaHome != null) pb.environment().put("JAVA_HOME", config.javaHome.toString());
            Process p = pb.start();
            current = p;
            try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), Charset.defaultCharset()))) {
                String line;
                while ((line = r.readLine()) != null) Log.raw("[test] " + line);
            }
            int code = p.waitFor();
            long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);
            lastResult = (code == 0 ? "通過" : "失敗") + "：" + (tests == null ? "全部" : tests) + "（" + ms + " 毫秒）";
            if (code == 0) Log.info("JUnit %s", lastResult);
            else Log.error("JUnit %s", lastResult);
        } catch (Exception e) {
            lastResult = "無法執行：" + e.getMessage();
            Log.error("JUnit %s", lastResult);
        } finally {
            current = null;
            running = false;
        }
    }

    @Override
    public void close() {
        Process p = current;
        if (p != null) p.destroyForcibly();
        worker.shutdownNow();
    }
}
