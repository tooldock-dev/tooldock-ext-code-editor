package dev.tooldock.devloop;

import java.io.IOException;
import java.io.Reader;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;

/**
 * 執行器：管理目前專案的 DevLoop（介面換專案、改設定時，停掉舊的、用新設定重新開始），
 * 並保存執行器設定 ~/.devloop/runner.properties（介面埠、最近開過的專案）。
 */
public final class Runner {
    static final int DEFAULT_UI_PORT = 7600;
    private static final int MAX_RECENT = 10;

    private final Path home;
    private final Properties settings = new Properties();
    private volatile DevLoop loop;
    private Thread thread;
    private volatile String error = "";

    public Runner(Path home) {
        this.home = home;
        Path f = settingsFile();
        if (Files.isRegularFile(f)) {
            try (Reader r = Files.newBufferedReader(f, StandardCharsets.UTF_8)) {
                settings.load(r);
            } catch (IOException e) {
                Log.warn("無法讀取 %s：%s", f, e.getMessage());
            }
        }
    }

    /** 執行器設定資料夾：-Ddevloop.home 或 ~/.devloop。 */
    public static Path defaultHome() {
        String h = System.getProperty("devloop.home");
        return h != null ? Path.of(h) : Path.of(System.getProperty("user.home"), Config.CONFIG_DIR);
    }

    Path settingsFile() { return home.resolve("runner.properties"); }

    public int uiPort() {
        try {
            return Integer.parseInt(settings.getProperty("uiPort", Integer.toString(DEFAULT_UI_PORT)));
        } catch (NumberFormatException e) {
            return DEFAULT_UI_PORT;
        }
    }

    public synchronized List<String> recentProjects() {
        List<String> out = new ArrayList<>();
        for (int i = 0; i < MAX_RECENT; i++) {
            String v = settings.getProperty("recent." + i);
            if (v != null && !v.isBlank()) out.add(v);
        }
        return out;
    }

    private synchronized void remember(Path project) {
        List<String> list = recentProjects();
        list.remove(project.toString());
        list.add(0, project.toString());
        for (int i = 0; i < MAX_RECENT; i++) {
            if (i < list.size()) settings.setProperty("recent." + i, list.get(i));
            else settings.remove("recent." + i);
        }
        settings.setProperty("lastProject", project.toString());
        try {
            Files.createDirectories(home);
            try (Writer w = Files.newBufferedWriter(settingsFile(), StandardCharsets.UTF_8)) {
                settings.store(w, "devloop 執行器設定");
            }
        } catch (IOException e) {
            Log.warn("無法寫入 %s：%s", settingsFile(), e.getMessage());
        }
    }

    public String lastProject() { return settings.getProperty("lastProject"); }

    public DevLoop current() { return loop; }

    public String error() { return error; }

    /** 用這份設定開始（已有執行中的會先停掉）。 */
    public synchronized void start(Config c) {
        stop();
        error = "";
        if (!Files.isRegularFile(c.project.resolve("pom.xml")) && !Files.isRegularFile(ProjectState.file(c.workDir()))) {
            error = "不是 Maven 專案（找不到 pom.xml）：" + c.project;
            Log.error(error);
            return;
        }
        try {
            c.ensureGitignore();
        } catch (IOException e) {
            Log.warn("無法建立 %s：%s", c.configDir(), e.getMessage());
        }
        remember(c.project);
        DevLoop l = new DevLoop(c);
        loop = l;
        thread = new Thread(() -> {
            l.run();
            if (l.state() == DevLoop.State.ERROR) error = "啟動失敗，請看日誌";
        }, "devloop-main");
        thread.start();
    }

    /** 停掉目前的專案（等它停好）。 */
    public synchronized void stop() {
        DevLoop l = loop;
        Thread t = thread;
        if (l == null) return;
        l.stop();
        if (t != null && t != Thread.currentThread()) {
            try {
                t.join(l.config().stopTimeoutMillis + 10_000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        l.shutdown();
        loop = null;
        thread = null;
    }

    /** 等目前的專案自己結束（命令列模式：輸入 q）。 */
    public void awaitCurrent() throws InterruptedException {
        Thread t;
        synchronized (this) {
            t = thread;
        }
        if (t != null) t.join();
    }

    public String statusJson() {
        DevLoop l = loop;
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("recent", recentProjects());
        m.put("runnerError", error);
        if (l == null) {
            m.put("state", "IDLE");
            return Json.of(m);
        }
        String s = l.statusJson();
        return s.substring(0, s.length() - 1) + "," + Json.of(m).substring(1);
    }
}
