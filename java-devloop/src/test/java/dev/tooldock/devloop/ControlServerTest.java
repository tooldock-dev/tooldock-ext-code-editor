package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class ControlServerTest {
    @TempDir Path dir;
    private ControlServer server;
    private final HttpClient http = HttpClient.newBuilder().proxy(HttpClient.Builder.NO_PROXY).build();

    @BeforeEach
    void start() throws Exception {
        server = new ControlServer(new Runner(dir.resolve("home")), 0).start();
    }

    @AfterEach
    void stop() { server.stop(); }

    private HttpResponse<String> get(String path) throws Exception {
        return http.send(HttpRequest.newBuilder(URI.create(server.url() + path.substring(1))).build(), HttpResponse.BodyHandlers.ofString());
    }

    private HttpResponse<String> post(String path, String body, String token) throws Exception {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(server.url() + path.substring(1)))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(body));
        if (token != null) b.header("X-Devloop-Token", token);
        return http.send(b.build(), HttpResponse.BodyHandlers.ofString());
    }

    @Test
    void 介面頁面帶token_狀態() throws Exception {
        HttpResponse<String> r = get("/");
        assertEquals(200, r.statusCode());
        assertTrue(r.body().contains(server.token()));
        assertTrue(get("/api/status").body().contains("\"state\":\"IDLE\""));
    }

    @Test
    void 沒有token不能寫入() throws Exception {
        assertEquals(403, post("/api/config", "project=" + dir, null).statusCode());
        assertEquals(403, post("/api/command", "c=r", "wrong").statusCode());
    }

    @Test
    void 在介面設定專案路徑與設定檔() throws Exception {
        Path project = Files.createDirectories(dir.resolve("my app"));
        String body = "project=" + java.net.URLEncoder.encode(project.toString(), "UTF-8")
                + "&action=save&quiet=20s&layout=thin&jvmOpts=-Xmx300m&debugPort=5006&testOnChange=true&mainClass=a.B";
        HttpResponse<String> r = post("/api/config", body, server.token());
        assertEquals(200, r.statusCode(), r.body());
        Path file = project.resolve(".devloop/devloop.properties");
        assertTrue(Files.isRegularFile(file));
        Config c = Config.parse("-p", project.toString());
        assertEquals(20_000, c.quietMillis);
        assertEquals(5006, c.debugPort);
        assertEquals("a.B", c.mainClass);
        assertTrue(c.testOnChange);

        String json = get("/api/config?project=" + java.net.URLEncoder.encode(project.toString(), "UTF-8")).body();
        assertTrue(json.contains("\"quiet\":\"20000ms\""), json);
        assertTrue(json.contains("\"configExists\":true"));
        assertTrue(json.contains("\"isMaven\":false"));

        assertEquals(400, post("/api/config", "project=" + project + "&quiet=abc", server.token()).statusCode(), "值不正確");
        assertEquals(400, post("/api/config", "project=" + project + "&action=apply", server.token()).statusCode(), "沒有 pom.xml 不能套用");
    }

    @Test
    void 擋掉其他Host() throws Exception {
        try (java.net.Socket s = new java.net.Socket("127.0.0.1", server.port())) {
            s.getOutputStream().write("GET / HTTP/1.1\r\nHost: evil.example:80\r\nConnection: close\r\n\r\n".getBytes());
            String resp = new String(s.getInputStream().readAllBytes());
            assertTrue(resp.startsWith("HTTP/1.1 403"), resp);
        }
    }
}
