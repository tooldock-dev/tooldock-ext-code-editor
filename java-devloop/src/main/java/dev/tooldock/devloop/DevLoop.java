package dev.tooldock.devloop;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * 主流程（單一執行緒，狀態都在這條執行緒上改，不需要鎖）：
 *
 * <pre>
 * 掃描 ──異動──▶ 累積待處理 ──settle 後──▶ javac 增量編譯 ──成功──▶ 打包 app.next.jar（新 jar 先完成）
 *                     ▲                                                     │
 *                     └──────── 期間又有異動：再編譯一次、重新打包 ◀────────┘
 * 最後一次異動後 quiet（預設 30 秒）沒有新異動 ──▶ 停舊程序 ──▶ app.jar→app.prev.jar、app.next.jar→app.jar ──▶ 啟動新程序
 * 新程序在 startupGrace 內啟動失敗 ──▶ 換回 app.prev.jar 再啟動（回復）
 * </pre>
 *
 * 掃描以快照比對，編譯、打包期間的異動不會漏掉，下一輪掃描就會看到。
 */
public final class DevLoop {

    public enum State { STARTING, BOOTSTRAP, RUNNING, BUILDING, WAITING, RESTARTING, COMPILE_ERROR, APP_DOWN, STOPPED, ERROR }

    private final Config config;
    private final Bootstrap bootstrap;
    private final Path workDir;
    private final Path staging;
    private final Path javaRoot;
    private final Path resRoot;
    private final Path testRoot;
    private final Path appJar;
    private final Path nextJar;
    private final Path prevJar;
    private final Path snapshotFile;
    private final Jdk jdk;
    private final SourceScanner scanner;
    private final SourceScanner testScanner;
    private final IncrementalCompiler compiler;
    private final AppSupervisor supervisor;
    private final TestRunner tests;
    private final QuietTimer timer;
    final Metrics metrics = new Metrics();
    private final BlockingQueue<String> commands = new LinkedBlockingQueue<>();

    private ProjectState project;
    private boolean boot;
    private long pomMtime;

    // 待處理的異動
    private final Set<Path> javaChanged = new LinkedHashSet<>();
    private final Set<Path> javaDeleted = new LinkedHashSet<>();
    private final Set<Path> resChanged = new LinkedHashSet<>();
    private final Set<Path> resDeleted = new LinkedHashSet<>();
    private boolean pomChanged;
    private final Set<Path> dirty = new LinkedHashSet<>(); // 上次編譯失敗的檔案，下次一起重編

    private volatile State state = State.STARTING;
    private volatile String lastError = "";
    private volatile boolean nextReady;
    private volatile boolean running = true;
    private boolean appExpected;
    private boolean readyRecorded;
    private boolean rolledBack;
    private long lastStopMs;
    private long lastChangeAt;     // System.currentTimeMillis()
    private volatile int buildCount;
    private volatile int restartCount;
    private Thread loopThread;

    public DevLoop(Config config) { this(config, new MavenBootstrap()); }

    DevLoop(Config config, Bootstrap bootstrap) {
        this.config = config;
        this.bootstrap = bootstrap;
        this.workDir = config.workDir();
        this.staging = workDir.resolve("classes");
        this.javaRoot = config.project.resolve("src/main/java");
        this.resRoot = config.project.resolve("src/main/resources");
        this.testRoot = config.project.resolve("src/test/java");
        this.appJar = workDir.resolve("app.jar");
        this.nextJar = workDir.resolve("app.next.jar");
        this.prevJar = workDir.resolve("app.prev.jar");
        this.snapshotFile = workDir.resolve("snapshot.txt");
        this.scanner = new SourceScanner(List.of(javaRoot, resRoot), p -> true);
        this.testScanner = new SourceScanner(List.of(testRoot), p -> p.toString().endsWith(".java"));
        this.jdk = Jdk.resolve(config.javaHome);
        this.compiler = new IncrementalCompiler(staging, workDir, config.javacFork, config.release, config.encoding, jdk);
        this.supervisor = new AppSupervisor(config, workDir, jdk);
        this.tests = new TestRunner(config);
        this.timer = new QuietTimer(config.quietMillis);
    }

    public Config config() { return config; }

    public State state() { return state; }

    /** 送指令給主流程：r 重啟、c 全部 javac、b mvn 重建、t 測試、s 狀態、m 統計、q 結束。 */
    public void command(String c) { commands.offer(c.strip().toLowerCase(Locale.ROOT)); }

    public boolean isRunning() { return running; }

    /** 在目前執行緒執行，直到 stop() 或 q。 */
    public void run() {
        loopThread = Thread.currentThread();
        try {
            init();
            while (running) {
                tick(System.currentTimeMillis());
                String c = commands.poll(config.pollMillis, TimeUnit.MILLISECONDS);
                if (c != null) handle(c);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            state = State.ERROR;
            lastError = String.valueOf(e.getMessage());
            Log.error("devloop 停止：%s", e);
        } finally {
            shutdown();
        }
    }

    public void stop() {
        running = false;
        commands.offer("");
    }

    /** 結束：停掉子程序、釋放編譯器。可重複呼叫。 */
    public synchronized void shutdown() {
        running = false;
        if (state == State.STOPPED) return;
        supervisor.stop();
        tests.close();
        compiler.close();
        try {
            Files.deleteIfExists(workDir.resolve("devloop.pid"));
        } catch (IOException ignored) {
            // 無所謂
        }
        if (state != State.ERROR) state = State.STOPPED;
        if (metrics.series.get("build_ms").count() > 0) Log.info("性能統計：%n%s", metrics.table());
    }

    // ------------------------------------------------------------------ 初始化

    void init() throws Exception {
        Files.createDirectories(workDir);
        Files.writeString(workDir.resolve("devloop.pid"), Long.toString(ProcessHandle.current().pid()));
        Log.info("應用程式使用 %s", jdk);
        supervisor.killStale();
        ProjectState saved = ProjectState.load(workDir);
        String pomHash = ProjectState.pomHash(config.project);
        boolean needFull = config.forceMaven || saved == null || !pomHash.equals(saved.pomHash)
                || !Files.isDirectory(staging) || !Files.isRegularFile(snapshotFile);
        pomMtime = pomMtime();
        if (needFull) {
            fullBuild(saved == null ? "第一次執行" : config.forceMaven ? "--rebuild" : "pom.xml 或快取有變");
        } else {
            project = saved;
            Log.info("pom.xml 沒有變更，沿用上次 mvn 的結果（略過 mvn）");
            compiler.setClasspath(project.compileClasspath);
            resolveLayout();
            scanner.load(snapshotFile);
            addPending(scanner.scan(), System.currentTimeMillis());
            if (hasPending()) {
                Log.info("常駐服務停止期間有 %d 個檔案異動，先編譯", javaChanged.size() + javaDeleted.size() + resChanged.size() + resDeleted.size());
                compileAndPackage();
            }
        }
        if (config.testOnChange) testScanner.scan();
        if (!nextReady && dirty.isEmpty()) packageNext();
        if (nextReady) {
            swapAndStart(false);
        } else {
            state = State.COMPILE_ERROR;
            Log.warn("有編譯錯誤，修正後才會啟動應用程式");
        }
    }

    private void fullBuild(String reason) throws Exception {
        state = State.BOOTSTRAP;
        Log.info("完整建置（%s）", reason);
        long t0 = System.nanoTime();
        ProjectState s = bootstrap.build(config, workDir);
        IncrementalCompiler.deleteTree(staging);
        IncrementalCompiler.copyTree(bootstrap.classesDir(config), staging);
        s.save(workDir);
        project = s;
        compiler.setClasspath(s.compileClasspath);
        scanner.scan(); // 以目前的原始碼為基準
        scanner.save(snapshotFile, Set.of());
        clearPending();
        dirty.clear();
        pomChanged = false;
        pomMtime = pomMtime();
        Log.info("完整建置完成：%d 毫秒", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0));
        resolveLayout();
        packageNext();
    }

    private void resolveLayout() {
        if (config.mainClass != null) project.mainClass = config.mainClass;
        boolean canBoot = project.bootJar && Files.isRegularFile(workDir.resolve("base.jar"));
        switch (config.layout) {
            case BOOT -> {
                if (!canBoot) throw new IllegalStateException("--layout boot 需要 Spring Boot 可執行 jar（spring-boot-maven-plugin repackage）");
                boot = true;
            }
            case THIN -> boot = false;
            default -> boot = project.mainClass == null && canBoot;
        }
        if (!boot && project.mainClass == null) throw new IllegalStateException("找不到主類別，請用 --main-class 或設定檔 mainClass 指定");
        Log.info("打包方式：%s，主類別：%s", boot ? "boot（BOOT-INF/classes）" : "thin（專案類別 jar＋相依 classpath）", project.mainClass);
    }

    // ------------------------------------------------------------------ 主迴圈

    void tick(long now) throws Exception {
        SourceScanner.Changes ch = scanner.scan();
        metrics.add("scan_us", scanner.lastScanMicros());
        long pm = pomMtime();
        if (pm != pomMtime) {
            pomMtime = pm;
            pomChanged = true;
            timer.touch(now);
            lastChangeAt = now;
            Log.info("pom.xml 異動，之後以 mvn 完整建置");
        }
        if (!ch.isEmpty()) {
            addPending(ch, now);
            logChanges(ch);
        }
        if (config.testOnChange) {
            SourceScanner.Changes tc = testScanner.scan();
            if (!tc.changed().isEmpty()) tests.runFor(config.project, Set.of(), tc.changed());
        }
        if (hasPending() && timer.sinceLastChange(now) >= config.settleMillis) {
            if (pomChanged) {
                try {
                    nextReady = false;
                    fullBuild("pom.xml 異動");
                } catch (Exception e) {
                    state = State.COMPILE_ERROR;
                    lastError = String.valueOf(e.getMessage());
                    Log.error("mvn 建置失敗：%s", e.getMessage());
                    pomChanged = false;
                    clearPending();
                }
            } else {
                compileAndPackage();
            }
            if (nextReady) {
                state = State.WAITING;
                Log.info("新 jar 已完成；%d 秒內沒有新異動就重啟", (timer.remaining(System.currentTimeMillis()) + 999) / 1000);
            }
        }
        if (nextReady && !hasPending() && dirty.isEmpty() && timer.elapsed(now)) {
            swapAndStart(true);
        }
        watchApp(now);
    }

    private void addPending(SourceScanner.Changes ch, long now) {
        if (ch.isEmpty()) return;
        for (Path p : ch.changed()) {
            if (p.startsWith(javaRoot)) {
                if (p.toString().endsWith(".java")) {
                    javaChanged.add(p);
                    javaDeleted.remove(p);
                }
            } else {
                resChanged.add(p);
                resDeleted.remove(p);
            }
        }
        for (Path p : ch.deleted()) {
            if (p.startsWith(javaRoot)) {
                if (p.toString().endsWith(".java")) {
                    javaDeleted.add(p);
                    javaChanged.remove(p);
                    dirty.remove(p);
                }
            } else {
                resDeleted.add(p);
                resChanged.remove(p);
            }
        }
        if (hasPending()) {
            timer.touch(now);
            lastChangeAt = now;
            nextReady = false; // 這次的異動還沒進 jar
            if (state == State.WAITING || state == State.RUNNING) state = State.BUILDING;
        }
    }

    private boolean hasPending() {
        return pomChanged || !javaChanged.isEmpty() || !javaDeleted.isEmpty() || !resChanged.isEmpty() || !resDeleted.isEmpty();
    }

    private void clearPending() {
        javaChanged.clear();
        javaDeleted.clear();
        resChanged.clear();
        resDeleted.clear();
    }

    private void logChanges(SourceScanner.Changes ch) {
        List<String> names = new ArrayList<>();
        for (Path p : ch.changed()) names.add(config.project.relativize(p).toString());
        for (Path p : ch.deleted()) names.add("-" + config.project.relativize(p));
        Log.info("異動：%s", names.size() > 5 ? String.join(", ", names.subList(0, 5)) + " 等 " + names.size() + " 個" : String.join(", ", names));
    }

    /** 編譯待處理的 .java、同步資源，成功後打包 app.next.jar。 */
    void compileAndPackage() throws IOException {
        state = State.BUILDING;
        long t0 = System.nanoTime();
        for (Path p : javaDeleted) compiler.removeClassesFor(javaRoot.relativize(p));
        for (Path p : resDeleted) Files.deleteIfExists(staging.resolve(resRoot.relativize(p).toString()));
        for (Path p : resChanged) {
            if (!Files.isRegularFile(p)) continue;
            Path dst = staging.resolve(resRoot.relativize(p).toString());
            Files.createDirectories(dst.getParent());
            Files.copy(p, dst, StandardCopyOption.REPLACE_EXISTING);
        }
        Set<Path> toCompile = new LinkedHashSet<>(dirty);
        toCompile.addAll(javaChanged);
        toCompile.removeIf(p -> !Files.isRegularFile(p));
        Set<Path> changedSources = new LinkedHashSet<>(javaChanged);
        clearPending();

        IncrementalCompiler.Result r = compiler.compile(javaRoot, toCompile);
        if (r.files() > 0) metrics.add("compile_ms", r.millis());
        if (!r.ok()) {
            dirty.clear();
            dirty.addAll(toCompile);
            nextReady = false;
            state = State.COMPILE_ERROR;
            lastError = r.diagnostics();
            Log.error("編譯失敗（%d 個檔案，%d 毫秒），應用程式維持舊版本：%n%s", r.files(), r.millis(), r.diagnostics());
            return;
        }
        dirty.clear();
        lastError = "";
        if (r.files() > 0) Log.info("javac 編譯 %d 個檔案：%d 毫秒%s", r.files(), r.millis(), compiler.forked() ? "（fork）" : "");
        packageNext();
        metrics.add("build_ms", TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0));
        buildCount++;
        scanner.save(snapshotFile, dirty);
        if (config.testOnChange && !changedSources.isEmpty()) tests.runFor(config.project, changedSources, Set.of());
    }

    private void packageNext() throws IOException {
        long t0 = System.nanoTime();
        long bytes = boot
                ? JarPackager.packBoot(workDir.resolve("base.jar"), staging, nextJar)
                : JarPackager.packThin(staging, nextJar);
        long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);
        metrics.add("package_ms", ms);
        metrics.add("jar_kb", bytes / 1024);
        Log.info("打包 %s：%d KB，%d 毫秒", nextJar.getFileName(), bytes / 1024, ms);
        nextReady = true;
    }

    /** 停舊程序、交換 jar、啟動新程序。 */
    private void swapAndStart(boolean measure) throws IOException {
        state = State.RESTARTING;
        long stopMs = supervisor.stop();
        if (supervisor.pid() < 0 && Files.isRegularFile(nextJar)) {
            if (Files.isRegularFile(appJar)) Files.move(appJar, prevJar, StandardCopyOption.REPLACE_EXISTING);
            Files.move(nextJar, appJar, StandardCopyOption.REPLACE_EXISTING);
        }
        if (measure) metrics.add("stop_ms", stopMs);
        lastStopMs = stopMs;
        start();
        nextReady = false;
        timer.reset();
        rolledBack = false;
        restartCount++;
    }

    private void start() throws IOException {
        readyRecorded = false;
        supervisor.start(new AppSupervisor.LaunchSpec(appJar, boot, project.mainClass, project.runtimeClasspath));
        appExpected = true;
        state = State.RUNNING;
    }

    private void watchApp(long now) throws IOException {
        if (!appExpected) return;
        if (!readyRecorded && supervisor.readyMillis() >= 0) {
            readyRecorded = true;
            long ready = supervisor.readyMillis();
            metrics.add("start_ms", ready);
            if (restartCount > 1) {
                metrics.add("downtime_ms", lastStopMs + ready);
                if (lastChangeAt > 0) metrics.add("save_to_ready_ms", now - lastChangeAt);
            }
            metrics.add("app_rss_kb", Metrics.rssKb(supervisor.pid()));
            if (!config.keepCompiler) compiler.releaseCaches();
            System.gc(); // 編譯／打包的暫存物件已無用；Serial/G1 會把多餘的 heap 還給系統
            metrics.sampleDaemon();
            Log.info("應用程式啟動完成：%d 毫秒（停機 %d 毫秒）；記憶體 應用程式 %s、devloop %s",
                    ready, lastStopMs + ready, kb(metrics.last("app_rss_kb")), kb(metrics.last("daemon_rss_kb")));
        }
        if (!supervisor.alive() && supervisor.exitCode() != null) {
            int code = supervisor.exitCode();
            appExpected = false;
            boolean early = !readyRecorded && supervisor.uptimeMillis() < config.startupGraceMillis;
            if (early && !rolledBack && Files.isRegularFile(prevJar)) {
                Log.error("新版本啟動失敗（結束碼 %d），換回上一版 jar", code);
                Files.move(prevJar, appJar, StandardCopyOption.REPLACE_EXISTING);
                rolledBack = true;
                start();
            } else {
                state = State.APP_DOWN;
                lastError = "應用程式已結束（結束碼 " + code + "）";
                Log.warn("應用程式已結束（結束碼 %d）；下次異動或輸入 r 會重新啟動", code);
                nextReady = Files.isRegularFile(nextJar) || Files.isRegularFile(appJar);
            }
        }
    }

    private static String kb(long v) { return v < 0 ? "-" : (v / 1024) + " MB"; }

    // ------------------------------------------------------------------ 指令

    void handle(String c) throws Exception {
        switch (c) {
            case "" -> { }
            case "r" -> {
                Log.info("立即重啟");
                if (!nextReady && !Files.isRegularFile(nextJar)) packageNext();
                swapAndStart(true);
            }
            case "c" -> {
                Log.info("全部重新 javac");
                try (var s = Files.walk(javaRoot)) {
                    s.filter(p -> p.toString().endsWith(".java")).forEach(javaChanged::add);
                }
                timer.touch(System.currentTimeMillis());
                compileAndPackage();
            }
            case "b" -> {
                nextReady = false;
                fullBuild("手動");
                timer.touch(System.currentTimeMillis());
                state = State.WAITING;
            }
            case "t" -> tests.runAll(config.project);
            case "s" -> Log.info("狀態：%s", statusJson());
            case "m" -> Log.info("性能統計：%n%s", metrics.table());
            case "q" -> running = false;
            default -> Log.warn("不認得的指令：%s（r c b t s m q）", c);
        }
    }

    // ------------------------------------------------------------------ 狀態

    public String statusJson() {
        long now = System.currentTimeMillis();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("state", state.name());
        m.put("project", config.project.toString());
        m.put("daemonPid", ProcessHandle.current().pid());
        m.put("appPid", supervisor.pid());
        m.put("appAlive", supervisor.alive());
        m.put("appUptimeMs", supervisor.alive() ? supervisor.uptimeMillis() : 0);
        m.put("layout", boot ? "boot" : "thin");
        m.put("mainClass", project == null ? null : project.mainClass);
        m.put("debugPort", config.debugPort);
        m.put("jdk", jdk.version);
        m.put("javaHome", jdk.home.toString());
        m.put("nextJarReady", nextReady);
        m.put("restartInMs", nextReady ? timer.remaining(now) : -1);
        m.put("pendingFiles", javaChanged.size() + javaDeleted.size() + resChanged.size() + resDeleted.size());
        m.put("watchedFiles", scanner.size());
        m.put("builds", buildCount);
        m.put("restarts", Math.max(0, restartCount - 1));
        m.put("testsRunning", tests.running());
        m.put("lastTest", tests.lastResult());
        m.put("lastError", lastError);
        return Json.of(m);
    }

    private long pomMtime() {
        try {
            Path pom = config.project.resolve("pom.xml");
            return Files.isRegularFile(pom) ? Files.getLastModifiedTime(pom).toMillis() : 0;
        } catch (IOException e) {
            return 0;
        }
    }

    Thread loopThread() { return loopThread; }
}
