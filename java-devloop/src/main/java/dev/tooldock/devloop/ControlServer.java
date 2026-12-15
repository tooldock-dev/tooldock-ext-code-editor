package dev.tooldock.devloop;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.concurrent.Executors;

/**
 * 網頁介面與 HTTP 控制埠（只綁 127.0.0.1）。
 *
 * <p>安全：寫入（POST）都要帶 X-Devloop-Token，token 每次啟動隨機產生、只嵌在介面頁面裡；
 * 其他網站的頁面讀不到這個頁面（同源政策），也就拿不到 token，無法改 JVM 參數執行任意程式。
 * 另外檢查 Host 標頭，擋 DNS rebinding。
 *
 * <p>記憶體：單一執行緒處理請求；介面頁面每次從 jar 讀取，不常駐記憶體。
 */
public final class ControlServer {
    private final Runner runner;
    private final HttpServer server;
    private final String token;
    private final int port;

    public ControlServer(Runner runner, int port) throws IOException {
        this.runner = runner;
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        this.token = HexFormat.of().formatHex(b);
        this.server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), port), 16);
        this.port = server.getAddress().getPort();
        server.setExecutor(Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "devloop-http");
            t.setDaemon(true);
            return t;
        }));
        server.createContext("/", this::handle);
    }

    public ControlServer start() {
        server.start();
        Log.info("介面：%s", url());
        return this;
    }

    public void stop() { server.stop(0); }

    public String url() { return "http://127.0.0.1:" + port + "/"; }

    public int port() { return port; }

    String token() { return token; }

    private void handle(HttpExchange ex) throws IOException {
        try {
            String host = ex.getRequestHeaders().getFirst("Host");
            if (host == null || !(host.equals("127.0.0.1:" + port) || host.equals("localhost:" + port))) {
                send(ex, 403, "text/plain", "Host 不允許");
                return;
            }
            String path = ex.getRequestURI().getPath();
            String method = ex.getRequestMethod();
            if (method.equals("POST") && !token.equals(ex.getRequestHeaders().getFirst("X-Devloop-Token"))) {
                send(ex, 403, "text/plain", "token 不正確");
                return;
            }
            Map<String, String> q = form(ex.getRequestURI().getRawQuery());
            switch (method + " " + path) {
                case "GET /" -> send(ex, 200, "text/html; charset=utf-8", page());
                case "GET /api/status" -> json(ex, runner.statusJson());
                case "GET /api/metrics" -> {
                    DevLoop l = runner.current();
                    json(ex, l == null ? "{}" : l.metrics.json());
                }
                case "GET /api/log" -> {
                    long after = q.containsKey("after") ? Long.parseLong(q.get("after")) : 0;
                    List<String> lines = Log.since(after);
                    json(ex, Json.of(Map.of("seq", Long.parseLong(lines.get(0)), "lines", lines.subList(1, lines.size()))));
                }
                case "GET /api/config" -> json(ex, configJson(q.get("project")));
                case "POST /api/config" -> saveConfig(ex, form(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
                case "POST /api/command" -> command(ex, form(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)).getOrDefault("c", ""));
                default -> send(ex, 404, "text/plain", "找不到");
            }
        } catch (IllegalArgumentException e) {
            send(ex, 400, "text/plain", e.getMessage());
        } catch (Exception e) {
            send(ex, 500, "text/plain", String.valueOf(e));
        } finally {
            ex.close();
        }
    }

    /** 讀某個專案的設定：有 .devloop/devloop.properties 就讀，沒有就是預設值。 */
    private String configJson(String projectParam) {
        Config c = configFor(projectParam);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("project", c.project.toString());
        m.put("configFile", c.configFile().toString());
        m.put("configExists", Files.isRegularFile(c.configFile()));
        m.put("isMaven", Files.isRegularFile(c.project.resolve("pom.xml")));
        m.put("values", c.toMap());
        m.put("defaultJvmOptsList", Config.DEFAULT_APP_JVM_OPTS);
        return Json.of(m);
    }

    private Config configFor(String projectParam) {
        DevLoop l = runner.current();
        if ((projectParam == null || projectParam.isBlank()) && l != null) return l.config();
        String p = projectParam == null || projectParam.isBlank() ? runner.lastProject() : projectParam;
        Config c = new Config();
        if (p != null) c.project = Path.of(p).toAbsolutePath().normalize();
        if (Files.isRegularFile(c.configFile())) c.applyProperties(Config.load(c.configFile()), c.project);
        return c;
    }

    private void saveConfig(HttpExchange ex, Map<String, String> f) throws IOException {
        String project = f.remove("project");
        boolean apply = "apply".equals(f.remove("action"));
        if (project == null || project.isBlank()) throw new IllegalArgumentException("請輸入專案路徑");
        Path dir = Path.of(project).toAbsolutePath().normalize();
        if (!Files.isDirectory(dir)) throw new IllegalArgumentException("資料夾不存在：" + dir);
        Config c = new Config();
        c.project = dir;
        DevLoop l = runner.current();
        if (l != null) {
            c.controlPort = l.config().controlPort;
            c.ui = l.config().ui;
        }
        Properties p = new Properties();
        p.putAll(f);
        c.applyProperties(p, dir); // 值不正確會丟 IllegalArgumentException → 400
        Path file = c.save();
        Log.info("已儲存設定：%s", file);
        if (apply) {
            if (!Files.isRegularFile(dir.resolve("pom.xml"))) throw new IllegalArgumentException("已儲存，但這個資料夾不是 Maven 專案（沒有 pom.xml），無法啟動");
            new Thread(() -> runner.start(c), "devloop-apply").start();
        }
        json(ex, Json.of(Map.of("saved", file.toString(), "applied", apply)));
    }

    private void command(HttpExchange ex, String c) throws IOException {
        DevLoop l = runner.current();
        switch (c) {
            case "stop" -> new Thread(runner::stop, "devloop-stop").start();
            case "start" -> {
                Config cfg = configFor(null);
                new Thread(() -> runner.start(cfg), "devloop-start").start();
            }
            case "r", "c", "b", "t" -> {
                if (l == null) throw new IllegalArgumentException("目前沒有執行中的專案");
                l.command(c);
            }
            default -> throw new IllegalArgumentException("不認得的指令：" + c);
        }
        json(ex, "{\"ok\":true}");
    }

    private String page() throws IOException {
        try (InputStream in = ControlServer.class.getResourceAsStream("ui.html")) {
            if (in == null) throw new IOException("找不到 ui.html");
            return new String(in.readAllBytes(), StandardCharsets.UTF_8).replace("__TOKEN__", token);
        }
    }

    static Map<String, String> form(String raw) {
        Map<String, String> m = new LinkedHashMap<>();
        if (raw == null || raw.isEmpty()) return m;
        for (String pair : raw.split("&")) {
            int i = pair.indexOf('=');
            String k = URLDecoder.decode(i < 0 ? pair : pair.substring(0, i), StandardCharsets.UTF_8);
            String v = i < 0 ? "" : URLDecoder.decode(pair.substring(i + 1), StandardCharsets.UTF_8);
            m.put(k, v);
        }
        return m;
    }

    private static void json(HttpExchange ex, String body) throws IOException { send(ex, 200, "application/json; charset=utf-8", body); }

    private static void send(HttpExchange ex, int code, String type, String body) throws IOException {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", type);
        ex.getResponseHeaders().set("Cache-Control", "no-store");
        ex.getResponseHeaders().set("X-Content-Type-Options", "nosniff");
        ex.getResponseHeaders().set("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
        ex.sendResponseHeaders(code, b.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(b);
        }
    }
}
