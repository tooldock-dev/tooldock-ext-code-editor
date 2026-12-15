package dev.tooldock.devloop;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.jar.Attributes;
import java.util.jar.JarEntry;
import java.util.jar.JarOutputStream;
import java.util.jar.Manifest;
import java.util.regex.Pattern;

/**
 * 父子程序管理：devloop（父）以 ProcessBuilder 啟動 Spring Boot（子），記錄兩邊的 PID。
 *
 * <ul>
 *   <li>.devloop/devloop.pid、.devloop/app.pid：外部工具（或下次啟動）可以找到程序。</li>
 *   <li>子程序帶 -javaagent:devloop-agent.jar=&lt;父 PID&gt;：父程序消失時子程序自行結束。</li>
 *   <li>停止：先 SIGTERM（Spring 優雅關閉），逾時才強制結束，連同子程序再開的程序。</li>
 *   <li>啟動完成：看到 readyPattern（預設 Spring Boot 的 "Started ... in ... seconds"）。</li>
 * </ul>
 */
final class AppSupervisor {

    /** 這次要怎麼啟動。thin 用 classpath＋主類別；boot 用 -jar。 */
    record LaunchSpec(Path jar, boolean boot, String mainClass, List<Path> runtimeClasspath) {}

    private final Config config;
    private final Path workDir;
    private final Pattern ready;
    private Process process;
    private Thread pump;
    private volatile long startNanos;
    private volatile long readyMillis = -1;   // 從啟動到 ready 的毫秒；-1 表示尚未 ready
    private volatile Integer exitCode;
    /** 以 release 8 另外編譯（src/agent/java），這裡不直接引用，避免編譯順序問題。 */
    static final String AGENT_CLASS = "dev.tooldock.devloop.ParentWatchAgent";
    private Path agentJar;            // 每次 devloop 啟動時重新產生一次（升級後不會用到舊版）

    private final Jdk jdk;
    private String envClasspath;      // JDK 8 的 java 不支援 @argfile：classpath 改用 CLASSPATH 環境變數

    AppSupervisor(Config config, Path workDir) { this(config, workDir, Jdk.resolve(config.javaHome)); }

    AppSupervisor(Config config, Path workDir, Jdk jdk) {
        this.jdk = jdk;
        this.config = config;
        this.workDir = workDir;
        this.ready = Pattern.compile(config.readyPattern);
    }

    Path appPidFile() { return workDir.resolve("app.pid"); }

    synchronized boolean alive() { return process != null && process.isAlive(); }

    synchronized long pid() { return process == null ? -1 : process.pid(); }

    long readyMillis() { return readyMillis; }

    Integer exitCode() { return exitCode; }

    long uptimeMillis() { return startNanos == 0 ? 0 : TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos); }

    /** 上次 devloop 異常結束留下的子程序：PID 檔還在且程序還活著、命令列看得出是這個專案的，就結束它。 */
    void killStale() {
        Path f = appPidFile();
        if (!Files.isRegularFile(f)) return;
        try {
            long pid = Long.parseLong(Files.readString(f).strip());
            ProcessHandle.of(pid).filter(ProcessHandle::isAlive).ifPresent(ph -> {
                String cmd = ph.info().commandLine().orElse("");
                if (cmd.isEmpty() || cmd.contains(workDir.toString())) {
                    Log.warn("結束上次留下的應用程式程序 PID %d", pid);
                    ph.destroy();
                    try {
                        ph.onExit().get(config.stopTimeoutMillis, TimeUnit.MILLISECONDS);
                    } catch (Exception e) {
                        ph.destroyForcibly();
                    }
                }
            });
            Files.deleteIfExists(f);
        } catch (IOException | NumberFormatException e) {
            // PID 檔壞掉就忽略
        }
    }

    synchronized void start(LaunchSpec spec) throws IOException {
        if (alive()) throw new IllegalStateException("應用程式還在執行");
        List<String> cmd = command(spec);
        ProcessBuilder pb = new ProcessBuilder(cmd).directory(config.project.toFile()).redirectErrorStream(true);
        pb.environment().put("DEVLOOP_PARENT_PID", Long.toString(ProcessHandle.current().pid()));
        if (envClasspath != null) pb.environment().put("CLASSPATH", envClasspath);
        else pb.environment().remove("CLASSPATH");
        readyMillis = -1;
        exitCode = null;
        startNanos = System.nanoTime();
        Process p = pb.start();
        process = p;
        Files.writeString(appPidFile(), Long.toString(p.pid()));
        Log.info("應用程式啟動：PID %d（父 PID %d）%s", p.pid(), ProcessHandle.current().pid(),
                config.debugPort > 0 ? "，偵錯埠 " + config.debugHost + ":" + config.debugPort : "");
        pump = new Thread(() -> pump(p), "devloop-app-output");
        pump.setDaemon(true);
        pump.start();
    }

    /** 等到啟動完成或程序結束；回傳是否 ready。 */
    boolean awaitReady(long timeoutMillis) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);
        while (System.nanoTime() < deadline) {
            if (readyMillis >= 0) return true;
            Process p;
            synchronized (this) {
                p = process;
            }
            if (p == null || !p.isAlive()) return readyMillis >= 0;
            Thread.sleep(20);
        }
        return readyMillis >= 0;
    }

    /** 停止子程序；回傳花費的毫秒。 */
    long stop() {
        Process p;
        synchronized (this) {
            p = process;
        }
        if (p == null) return 0;
        long t0 = System.nanoTime();
        List<ProcessHandle> kids = p.descendants().toList();
        if (p.isAlive()) {
            Log.info("停止應用程式 PID %d", p.pid());
            p.destroy(); // SIGTERM：Spring Boot 執行優雅關閉
            try {
                if (!p.waitFor(config.stopTimeoutMillis, TimeUnit.MILLISECONDS)) {
                    Log.warn("%d 毫秒內沒有結束，強制結束", config.stopTimeoutMillis);
                    p.destroyForcibly();
                    p.waitFor(5, TimeUnit.SECONDS);
                }
            } catch (InterruptedException e) {
                p.destroyForcibly();
                Thread.currentThread().interrupt();
            }
        }
        for (ProcessHandle k : kids) if (k.isAlive()) k.destroyForcibly();
        Thread t = pump;
        if (t != null) {
            try {
                t.join(2_000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        synchronized (this) {
            if (process == p) process = null;
        }
        try {
            Files.deleteIfExists(appPidFile());
        } catch (IOException ignored) {
            // 下次啟動 killStale 會處理
        }
        return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0);
    }

    List<String> command(LaunchSpec spec) throws IOException {
        List<String> cmd = new ArrayList<>();
        cmd.add(jdk.tool("java"));
        envClasspath = null;
        cmd.addAll(config.appJvmOpts());
        cmd.add("-javaagent:" + agentJar() + "=" + ProcessHandle.current().pid());
        if (config.debugPort > 0) {
            cmd.add("-agentlib:jdwp=transport=dt_socket,server=y,suspend=" + (config.debugSuspend ? "y" : "n")
                    + ",address=" + config.debugHost + ":" + config.debugPort);
        }
        cmd.add("-Ddevloop.parentPid=" + ProcessHandle.current().pid());
        if (spec.boot()) {
            cmd.add("-jar");
            cmd.add(spec.jar().toString());
        } else {
            // classpath 可能很長（Windows 命令列上限 32K），一律寫進 @argfile
            Path args = workDir.resolve("launch.args");
            StringBuilder cp = new StringBuilder(spec.jar().toString());
            for (Path p : spec.runtimeClasspath()) cp.append(java.io.File.pathSeparatorChar).append(p);
            if (jdk.argFiles()) {
                Files.write(args, List.of("-cp", Launch.quoteArg(cp.toString())), StandardCharsets.UTF_8);
                cmd.add("@" + args);
            } else {
                envClasspath = cp.toString();
            }
            cmd.add(spec.mainClass());
        }
        cmd.addAll(config.appArgs);
        return cmd;
    }

    /** 從自己的 class 產生 agent jar（不論 devloop 是從 jar 還是 classes 資料夾執行都可以用）。 */
    synchronized Path agentJar() throws IOException {
        if (agentJar != null) return agentJar;
        Path jar = workDir.resolve("devloop-agent.jar");
        // 主類別與它的匿名內部類別（ParentWatchAgent$1…，Java 8 寫法沒有 lambda）
        String base = AGENT_CLASS.replace('.', '/');
        java.util.Map<String, byte[]> entries = new java.util.LinkedHashMap<>();
        for (int i = 0; i < 32; i++) {
            String entry = (i == 0 ? base : base + "$" + i) + ".class";
            try (InputStream in = AppSupervisor.class.getClassLoader().getResourceAsStream(entry)) {
                if (in == null) {
                    if (i == 0) throw new IOException("找不到 " + entry);
                    break;
                }
                entries.put(entry, in.readAllBytes());
            }
        }
        Manifest mf = new Manifest();
        mf.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
        mf.getMainAttributes().putValue("Premain-Class", AGENT_CLASS);
        Path tmp = workDir.resolve("devloop-agent.jar.tmp");
        try (OutputStream os = Files.newOutputStream(tmp); JarOutputStream jos = new JarOutputStream(os, mf)) {
            for (java.util.Map.Entry<String, byte[]> e : entries.entrySet()) {
                jos.putNextEntry(new JarEntry(e.getKey()));
                jos.write(e.getValue());
                jos.closeEntry();
            }
        }
        try {
            Files.move(tmp, jar, StandardCopyOption.REPLACE_EXISTING);
        } catch (IOException e) {
            Files.deleteIfExists(tmp); // Windows：上次留下的子程序還開著舊檔，沿用
            if (!Files.isRegularFile(jar)) throw e;
        }
        agentJar = jar;
        return jar;
    }

    private synchronized boolean current(Process p) { return process == p; }

    private void pump(Process p) {
        try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), Charset.defaultCharset()))) {
            String line;
            while ((line = r.readLine()) != null) {
                Log.raw(line);
                if (readyMillis < 0 && current(p) && ready.matcher(line).find()) {
                    readyMillis = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos);
                }
            }
        } catch (IOException ignored) {
            // 程序結束
        }
        try {
            int code = p.waitFor();
            if (current(p)) exitCode = code;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
