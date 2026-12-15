package dev.tooldock.devloop;

import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.io.InputStreamReader;
import java.nio.charset.Charset;
import java.nio.file.Files;

/** 進入點：命令列模式（一個專案），或 --ui 介面模式（可在介面設定專案路徑與設定檔）。 */
public final class Main {
    private Main() {}

    public static void main(String[] args) throws Exception {
        utf8IfNeeded();
        Config c;
        try {
            c = Config.parse(args);
        } catch (IllegalArgumentException e) {
            System.err.println(e.getMessage());
            System.err.println(Config.USAGE);
            System.exit(2);
            return;
        }
        if (c.help) {
            System.out.println(Config.USAGE);
            return;
        }
        Runner runner = new Runner(Runner.defaultHome());
        int port = c.controlPort > 0 ? c.controlPort : c.ui ? runner.uiPort() : 0;
        ControlServer server = port > 0 ? new ControlServer(runner, port).start() : null;
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            runner.stop();
            if (server != null) server.stop();
        }, "devloop-shutdown"));

        boolean hasProject = Files.isRegularFile(c.project.resolve("pom.xml"));
        if (!hasProject && c.ui && runner.lastProject() != null && c.configFile == null) {
            Log.info("目前資料夾不是 Maven 專案；請在介面選擇專案（上次：%s）", runner.lastProject());
        } else if (hasProject || !c.ui) {
            runner.start(c);
        }
        if (server != null && c.openBrowser) openBrowser(server.url());

        Object quit = new Object();
        Thread stdin = new Thread(() -> readCommands(runner, quit), "devloop-stdin");
        stdin.setDaemon(true);
        stdin.start();
        if (server == null) {
            DevLoop l = runner.current();
            runner.awaitCurrent();      // 命令列模式：專案結束（q 或錯誤）就結束
            if (!runner.error().isEmpty() || (l != null && l.state() == DevLoop.State.ERROR)) {
                runner.stop();
                System.exit(1);
            }
        } else {
            synchronized (quit) {
                quit.wait();            // 介面模式：輸入 q 才結束
            }
        }
        runner.stop();
        System.exit(0);
    }

    /** 終端機編碼無法輸出中文（例如 LANG 未設定時的 ASCII）就改用 UTF-8；Windows 主控台的 cp950 等維持原樣。 */
    static void utf8IfNeeded() {
        String enc = System.getProperty("stdout.encoding", Charset.defaultCharset().name());
        try {
            if (Charset.forName(enc).newEncoder().canEncode('中')) return;
        } catch (Exception ignored) {
            // 不認得的編碼：改用 UTF-8
        }
        System.setOut(new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8));
        System.setErr(new PrintStream(new FileOutputStream(FileDescriptor.err), true, StandardCharsets.UTF_8));
    }

    private static void readCommands(Runner runner, Object quit) {
        try (BufferedReader r = new BufferedReader(new InputStreamReader(System.in, Charset.defaultCharset()))) {
            String line;
            while ((line = r.readLine()) != null) {
                line = line.strip();
                if (line.isEmpty()) continue;
                if (line.equals("q")) {
                    synchronized (quit) {
                        quit.notifyAll();
                    }
                    DevLoop l = runner.current();
                    if (l != null) l.command("q");
                    return;
                }
                DevLoop l = runner.current();
                if (l != null) l.command(line);
                else Log.warn("目前沒有執行中的專案");
            }
        } catch (Exception ignored) {
            // 沒有 stdin（背景執行）：只能用介面或 Ctrl+C
        }
    }

    private static void openBrowser(String url) {
        try {
            String os = System.getProperty("os.name", "").toLowerCase();
            ProcessBuilder pb = os.contains("mac") ? new ProcessBuilder("open", url)
                    : Launch.WINDOWS ? new ProcessBuilder("rundll32", "url.dll,FileProtocolHandler", url)
                    : new ProcessBuilder("xdg-open", url);
            pb.start();
        } catch (Exception e) {
            Log.warn("無法開啟瀏覽器，請手動開啟 %s", url);
        }
    }
}
