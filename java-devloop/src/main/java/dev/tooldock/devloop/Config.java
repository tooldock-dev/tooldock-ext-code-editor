package dev.tooldock.devloop;

import java.io.IOException;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Properties;

/** 命令列設定。所有時間以毫秒保存。 */
public final class Config {

    public enum Layout { AUTO, THIN, BOOT }

    /** 子程序（Spring Boot）開發用的預設 JVM 參數：縮短啟動、降低記憶體。可用 --no-default-jvm-opts 關閉。 */
    public static final List<String> DEFAULT_APP_JVM_OPTS = List.of(
            "-XX:TieredStopAtLevel=1",      // 只用 C1：啟動快、code cache 小
            "-XX:+UseSerialGC",             // 單執行緒 GC：沒有 G1 的 remembered set 與多條 GC 執行緒
            "-XX:ReservedCodeCacheSize=64m",
            "-XX:MaxMetaspaceSize=256m",    // 防止類別洩漏時無上限成長
            "-Dspring.devtools.restart.enabled=false"); // 由 devloop 負責重啟，避免和 devtools 重複

    public Path project = Path.of(".").toAbsolutePath().normalize();
    public long quietMillis = 30_000;      // 最後一次異動後多久沒有新異動才重啟
    public long settleMillis = 300;        // 異動後先等這麼久再編譯（存檔常一次寫好幾個檔）
    public long pollMillis = 1_000;        // 掃描檔案的間隔
    public long stopTimeoutMillis = 15_000;
    public long startupGraceMillis = 60_000; // 這段時間內子程序結束且尚未啟動完成，就換回舊 jar
    public Layout layout = Layout.AUTO;
    public String mainClass;
    public boolean defaultJvmOpts = true;
    public final List<String> jvmOpts = new ArrayList<>();
    public final List<String> appArgs = new ArrayList<>();
    public int debugPort = 5005;           // 0 表示不開偵錯埠
    public String debugHost = "127.0.0.1";
    public boolean debugSuspend;
    public boolean javacFork;              // true：每次另開 javac 程序（常駐服務記憶體最小）
    public boolean keepCompiler;           // true：重啟後保留編譯器快取（下次編譯較快，記憶體較多）
    public String release;
    public String encoding = "UTF-8";
    public boolean testOnChange;
    public int controlPort;                // 0 表示不開 HTTP 控制埠
    public boolean forceMaven;
    public String mvnCommand;
    public Path javaHome;                  // 這個專案用的 JDK（例如 JDK 8）；null 表示和 devloop 相同
    public String readyPattern = "Started \\S+ in [0-9.]+ seconds";
    public boolean help;
    public boolean ui;                     // 開啟網頁介面（未指定 --control-port 時用 7600）
    public boolean openBrowser;

    /** 專案設定資料夾：所有 devloop 的檔案都在這裡，不在專案根目錄留下其他檔案。 */
    public static final String CONFIG_DIR = ".devloop";
    public static final String CONFIG_FILE = "devloop.properties";

    /** 設定檔（--config 指定，或 &lt;專案&gt;/.devloop/devloop.properties）。 */
    public Path configFile;

    public Path configDir() { return project.resolve(CONFIG_DIR); }

    public Path configFile() { return configFile != null ? configFile : configDir().resolve(CONFIG_FILE); }

    /** 執行期快取（classes、jar、pid、classpath、快照），可以隨時刪除。 */
    public Path workDir() { return configDir().resolve("run"); }

    public List<String> appJvmOpts() {
        List<String> all = new ArrayList<>();
        if (defaultJvmOpts) all.addAll(DEFAULT_APP_JVM_OPTS);
        all.addAll(jvmOpts);
        return all;
    }

    /**
     * 優先順序：預設值 &lt; 設定檔 &lt; 命令列。
     * 設定檔：--config FILE，或 &lt;--project&gt;/.devloop/devloop.properties（存在時）。
     */
    public static Config parse(String... args) {
        Config probe = new Config();
        probe.applyArgs(args);
        Config c = new Config();
        Path file = probe.configFile;
        if (file == null) file = probe.configFile();
        if (Files.isRegularFile(file)) {
            c.applyProperties(load(file), configBase(file));
            c.configFile = probe.configFile;
        }
        c.applyArgs(args);
        if (probe.configFile != null && !hasArg(args, "--project", "-p") && !c.loadedProject) {
            c.project = configBase(probe.configFile);
        }
        if (c.quietMillis < c.settleMillis) c.settleMillis = c.quietMillis;
        return c;
    }

    private boolean loadedProject;

    /** 設定檔放在 &lt;專案&gt;/.devloop/ 時，專案就是它的上一層；否則是設定檔所在資料夾。 */
    static Path configBase(Path file) {
        Path dir = file.toAbsolutePath().normalize().getParent();
        if (dir.getFileName() != null && dir.getFileName().toString().equals(CONFIG_DIR) && dir.getParent() != null) return dir.getParent();
        return dir;
    }

    private static boolean hasArg(String[] args, String... names) {
        for (String a : args) {
            if (a.equals("--")) return false;
            for (String n : names) if (a.equals(n)) return true;
        }
        return false;
    }

    private void applyArgs(String... args) {
        Config c = this;
        for (int i = 0; i < args.length; i++) {
            String a = args[i];
            if (a.equals("--")) {
                for (int j = i + 1; j < args.length; j++) c.appArgs.add(args[j]);
                break;
            }
            switch (a) {
                case "-h", "--help" -> c.help = true;
                case "--project", "-p" -> c.project = Path.of(value(args, ++i, a)).toAbsolutePath().normalize();
                case "--quiet" -> c.quietMillis = duration(value(args, ++i, a));
                case "--settle" -> c.settleMillis = duration(value(args, ++i, a));
                case "--poll" -> c.pollMillis = Math.max(50, duration(value(args, ++i, a)));
                case "--stop-timeout" -> c.stopTimeoutMillis = duration(value(args, ++i, a));
                case "--startup-grace" -> c.startupGraceMillis = duration(value(args, ++i, a));
                case "--layout" -> c.layout = Layout.valueOf(value(args, ++i, a).toUpperCase(Locale.ROOT));
                case "--main-class" -> c.mainClass = value(args, ++i, a);
                case "--jvm-opt" -> c.jvmOpts.add(value(args, ++i, a));
                case "--no-default-jvm-opts" -> c.defaultJvmOpts = false;
                case "--debug-port" -> c.debugPort = Integer.parseInt(value(args, ++i, a));
                case "--debug-host" -> c.debugHost = value(args, ++i, a);
                case "--debug-suspend" -> c.debugSuspend = true;
                case "--no-debug" -> c.debugPort = 0;
                case "--javac" -> {
                    String v = value(args, ++i, a);
                    if (!v.equals("fork") && !v.equals("inproc")) throw new IllegalArgumentException("--javac 只接受 inproc 或 fork");
                    c.javacFork = v.equals("fork");
                }
                case "--keep-compiler" -> c.keepCompiler = true;
                case "--release" -> c.release = value(args, ++i, a);
                case "--encoding" -> c.encoding = value(args, ++i, a);
                case "--test-on-change" -> c.testOnChange = true;
                case "--control-port" -> c.controlPort = Integer.parseInt(value(args, ++i, a));
                case "--rebuild" -> c.forceMaven = true;
                case "--mvn" -> c.mvnCommand = value(args, ++i, a);
                case "--java-home" -> c.javaHome = Path.of(value(args, ++i, a)).toAbsolutePath().normalize();
                case "--config" -> c.configFile = Path.of(value(args, ++i, a)).toAbsolutePath().normalize();
                case "--ui" -> c.ui = true;
                case "--open" -> c.openBrowser = true;
                case "--ready-pattern" -> c.readyPattern = value(args, ++i, a);
                default -> throw new IllegalArgumentException("不認得的參數：" + a);
            }
        }
    }

    // ------------------------------------------------------------------ 設定檔

    static Properties load(Path file) {
        Properties p = new Properties();
        try (Reader r = Files.newBufferedReader(file, StandardCharsets.UTF_8)) {
            p.load(r);
        } catch (IOException e) {
            throw new IllegalArgumentException("無法讀取設定檔 " + file + "：" + e.getMessage());
        }
        return p;
    }

    /** 套用設定檔的值；project 為相對路徑時以 base 為準。不認得的鍵丟出例外，避免打錯字卻沒發現。 */
    public void applyProperties(Properties p, Path base) {
        for (String key : p.stringPropertyNames()) {
            String v = p.getProperty(key).strip();
            try {
                switch (key) {
                    case "project" -> {
                        if (!v.isEmpty()) {
                            project = base.resolve(v).toAbsolutePath().normalize();
                            loadedProject = true;
                        }
                    }
                    case "quiet" -> quietMillis = duration(v);
                    case "settle" -> settleMillis = duration(v);
                    case "poll" -> pollMillis = Math.max(50, duration(v));
                    case "stopTimeout" -> stopTimeoutMillis = duration(v);
                    case "startupGrace" -> startupGraceMillis = duration(v);
                    case "layout" -> layout = Layout.valueOf(v.toUpperCase(Locale.ROOT));
                    case "mainClass" -> mainClass = v.isEmpty() ? null : v;
                    case "defaultJvmOpts" -> defaultJvmOpts = Boolean.parseBoolean(v);
                    case "jvmOpts" -> { jvmOpts.clear(); jvmOpts.addAll(splitArgs(v)); }
                    case "appArgs" -> { appArgs.clear(); appArgs.addAll(splitArgs(v)); }
                    case "debugPort" -> debugPort = Integer.parseInt(v);
                    case "debugHost" -> debugHost = v;
                    case "debugSuspend" -> debugSuspend = Boolean.parseBoolean(v);
                    case "javac" -> javacFork = v.equalsIgnoreCase("fork");
                    case "keepCompiler" -> keepCompiler = Boolean.parseBoolean(v);
                    case "release" -> release = v.isEmpty() ? null : v;
                    case "encoding" -> encoding = v;
                    case "testOnChange" -> testOnChange = Boolean.parseBoolean(v);
                    case "mvn" -> mvnCommand = v.isEmpty() ? null : v;
                    case "javaHome" -> javaHome = v.isEmpty() ? null : base.resolve(v).toAbsolutePath().normalize();
                    case "readyPattern" -> readyPattern = v;
                    default -> throw new IllegalArgumentException("設定檔有不認得的鍵：" + key);
                }
            } catch (NumberFormatException e) {
                throw new IllegalArgumentException("設定檔 " + key + " 的值不正確：" + v);
            }
        }
        if (quietMillis < settleMillis) settleMillis = quietMillis;
    }

    /** 可寫入設定檔的值（project 不寫：設定檔就在專案裡）。 */
    public Map<String, String> toMap() {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("quiet", quietMillis + "ms");
        m.put("settle", settleMillis + "ms");
        m.put("poll", pollMillis + "ms");
        m.put("stopTimeout", stopTimeoutMillis + "ms");
        m.put("startupGrace", startupGraceMillis + "ms");
        m.put("layout", layout.name().toLowerCase(Locale.ROOT));
        m.put("mainClass", mainClass == null ? "" : mainClass);
        m.put("defaultJvmOpts", Boolean.toString(defaultJvmOpts));
        m.put("jvmOpts", joinArgs(jvmOpts));
        m.put("appArgs", joinArgs(appArgs));
        m.put("debugPort", Integer.toString(debugPort));
        m.put("debugHost", debugHost);
        m.put("debugSuspend", Boolean.toString(debugSuspend));
        m.put("javac", javacFork ? "fork" : "inproc");
        m.put("keepCompiler", Boolean.toString(keepCompiler));
        m.put("release", release == null ? "" : release);
        m.put("encoding", encoding);
        m.put("testOnChange", Boolean.toString(testOnChange));
        m.put("mvn", mvnCommand == null ? "" : mvnCommand);
        m.put("javaHome", javaHome == null ? "" : javaHome.toString());
        m.put("readyPattern", readyPattern);
        return m;
    }

    /** 寫入 &lt;專案&gt;/.devloop/devloop.properties，並在資料夾放 .gitignore 排除 run/。 */
    public Path save() throws IOException {
        Path file = configFile();
        Files.createDirectories(file.getParent());
        ensureGitignore();
        StringBuilder sb = new StringBuilder("# devloop 專案設定（可以提交到 git）。執行期快取在同一資料夾的 run/，已由 .gitignore 排除。\n");
        for (Map.Entry<String, String> e : toMap().entrySet()) {
            sb.append(escapeKey(e.getKey())).append('=').append(escapeValue(e.getValue())).append('\n');
        }
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        Files.writeString(tmp, sb, StandardCharsets.UTF_8);
        Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
        return file;
    }

    /** 專案設定資料夾裡的 .gitignore：只排除執行期快取 run/。 */
    public void ensureGitignore() throws IOException {
        Files.createDirectories(configDir());
        Path gi = configDir().resolve(".gitignore");
        if (!Files.exists(gi)) Files.writeString(gi, "run/\n", StandardCharsets.UTF_8);
    }

    private static String escapeKey(String k) { return k; }

    private static String escapeValue(String v) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            if (c == '\\') sb.append("\\\\");
            else if (c == '\n') sb.append("\\n");
            else if (i == 0 && c == ' ') sb.append("\\ ");
            else sb.append(c);
        }
        return sb.toString();
    }

    /** 以空白分隔，雙引號內的空白保留：-Xmx512m "-Dname=a b" */
    static List<String> splitArgs(String s) {
        List<String> out = new ArrayList<>();
        StringBuilder cur = new StringBuilder();
        boolean quoted = false, any = false;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"') { quoted = !quoted; any = true; }
            else if (Character.isWhitespace(c) && !quoted) {
                if (any) out.add(cur.toString());
                cur.setLength(0);
                any = false;
            } else { cur.append(c); any = true; }
        }
        if (any) out.add(cur.toString());
        return out;
    }

    static String joinArgs(List<String> args) {
        StringBuilder sb = new StringBuilder();
        for (String a : args) {
            if (sb.length() > 0) sb.append(' ');
            sb.append(a.isEmpty() || a.chars().anyMatch(Character::isWhitespace) ? '"' + a + '"' : a);
        }
        return sb.toString();
    }

    /** 複製一份（介面修改設定時用，不影響執行中的）。 */
    public Config copy() {
        Config c = new Config();
        c.project = project;
        c.configFile = configFile;
        Properties p = new Properties();
        p.putAll(toMap());
        c.applyProperties(p, project);
        c.controlPort = controlPort;
        c.ui = ui;
        return c;
    }

    private static String value(String[] args, int i, String name) {
        if (i >= args.length) throw new IllegalArgumentException(name + " 缺少值");
        return args[i];
    }

    /** 30s、500ms、2m、或純數字（毫秒）。 */
    public static long duration(String s) {
        String v = s.trim().toLowerCase(Locale.ROOT);
        try {
            if (v.endsWith("ms")) return Long.parseLong(v.substring(0, v.length() - 2));
            if (v.endsWith("s")) return Math.round(Double.parseDouble(v.substring(0, v.length() - 1)) * 1000);
            if (v.endsWith("m")) return Math.round(Double.parseDouble(v.substring(0, v.length() - 1)) * 60_000);
            return Long.parseLong(v);
        } catch (NumberFormatException e) {
            throw new IllegalArgumentException("時間格式錯誤：" + s + "（例：30s、500ms、2m）");
        }
    }

    public static final String USAGE = """
            用法：java -jar devloop.jar [選項] [-- 應用程式參數...]

            第一次（或 pom.xml 異動時）以 mvn 完整建置；之後的 .java 異動只用 javac 增量編譯，
            先打包好新 jar，等最後一次異動後 --quiet 時間內沒有新異動，才停掉舊程序、交換 jar、啟動新程序。

              -p, --project DIR        Maven 專案資料夾（預設目前資料夾）
                  --config FILE        設定檔（預設 <專案>/.devloop/devloop.properties，鍵同下方選項的駝峰寫法）
                  --ui                 開啟網頁介面（127.0.0.1:7600，可設定專案路徑、編輯設定檔、看狀態與性能）
                  --open               啟動後用瀏覽器開啟介面
                  --quiet 30s          沒有新異動多久後重啟（預設 30s）
                  --settle 300ms       異動後多久開始編譯（預設 300ms）
                  --poll 1s            掃描間隔（預設 1s）
                  --layout auto|thin|boot
                                       thin：只打包專案類別，相依 jar 走 classpath（預設，最快）
                                       boot：重新包 Spring Boot 可執行 jar（BOOT-INF/classes）
                  --main-class NAME    主類別（預設讀 Spring Boot 的 Start-Class）
                  --jvm-opt OPT        加一個子程序 JVM 參數（可重複，例：--jvm-opt -Xmx512m）
                  --no-default-jvm-opts 不加預設的省記憶體／快速啟動參數
                  --debug-port 5005    子程序 JDWP 偵錯埠（預設 5005；--no-debug 關閉）
                  --debug-host HOST    偵錯埠綁定位址（預設 127.0.0.1）
                  --debug-suspend      子程序啟動時等偵錯器連上
                  --javac inproc|fork  編譯器在常駐服務內執行（快）或每次另開程序（省記憶體）
                  --keep-compiler      重啟後保留編譯器快取（下次編譯快，記憶體較多）
                  --java-home DIR      這個專案用的 JDK（例如 JDK 8、JDK 21；預設和 devloop 相同）
                  --release 17         javac --release（預設依 --java-home 的版本）
                  --test-on-change     編譯成功後，在背景以 mvn 執行對應的 JUnit 測試
                  --control-port PORT  開啟 127.0.0.1 HTTP 控制埠（/status /metrics /restart /rebuild /test）
                  --rebuild            忽略快取，強制先跑一次 mvn
                  --mvn CMD            Maven 指令（預設 mvnw 或 mvn）
                  --ready-pattern RE   判斷啟動完成的日誌（預設 Spring Boot 的 Started ... in ... seconds）

            所有檔案都在 <專案>/.devloop/：devloop.properties（設定，可提交）、run/（快取，已 .gitignore）。
            執行器設定在 ~/.devloop/runner.properties（介面埠、最近的專案）。

            執行中可輸入：r 立即重啟　c 全部重新 javac　b 重新 mvn 建置　t 執行全部測試　s 狀態　m 性能統計　q 結束
            """;
}
