package dev.tooldock.devloop;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 一個 JDK：位置與主版本（8、11、17、21…）。
 * 版本先讀 JDK 的 release 檔（JAVA_VERSION="1.8.0_402"、"21.0.2"），沒有時執行 bin/java -version。
 */
public final class Jdk {
    private static final Pattern VERSION = Pattern.compile("version \"([^\"]+)\"");
    private static final Pattern RELEASE = Pattern.compile("^JAVA_VERSION=\"?([^\"\\s]+)\"?", Pattern.MULTILINE);

    final Path home;
    final String version;
    final int feature;

    private Jdk(Path home, String version) {
        this.home = home;
        this.version = version;
        this.feature = feature(version);
    }

    /** 執行 devloop 的 JDK。 */
    static Jdk current() {
        Path home = Path.of(System.getProperty("java.home"));
        // JDK 8 的 java.home 是 jre 子資料夾；9 以後是 JDK 本身
        if (home.getFileName() != null && home.getFileName().toString().equals("jre") && Files.isDirectory(home.getParent().resolve("bin"))) {
            home = home.getParent();
        }
        return new Jdk(home, System.getProperty("java.version"));
    }

    /** 指定的 JDK 資料夾（也接受 bin/java 的路徑）。 */
    public static Jdk of(Path path) {
        Path home = path.toAbsolutePath().normalize();
        if (Files.isRegularFile(home) && home.getParent() != null && home.getParent().getFileName().toString().equals("bin")) home = home.getParent().getParent();
        if (!Files.isRegularFile(home.resolve("bin").resolve(exe("java")))) {
            throw new IllegalArgumentException("不是 JDK 資料夾（找不到 bin/java）：" + path);
        }
        return new Jdk(home, detectVersion(home));
    }

    static Jdk resolve(Path javaHome) { return javaHome == null ? current() : of(javaHome); }

    String tool(String name) {
        Path p = home.resolve("bin").resolve(exe(name));
        if (Files.isExecutable(p)) return p.toString();
        return Launch.jdkTool(name);
    }

    boolean hasJavac() { return Files.isRegularFile(home.resolve("bin").resolve(exe("javac"))); }

    /** java 啟動器是否支援 @argfile（JDK 9 起）。 */
    boolean argFiles() { return feature >= 9; }

    @Override
    public String toString() { return "JDK " + version + "（" + home + "）"; }

    private static String exe(String name) { return Launch.WINDOWS ? name + ".exe" : name; }

    static String detectVersion(Path home) {
        Path release = home.resolve("release");
        try {
            if (Files.isRegularFile(release)) {
                Matcher m = RELEASE.matcher(Files.readString(release, StandardCharsets.UTF_8));
                if (m.find()) return m.group(1);
            }
        } catch (IOException ignored) {
            // 改執行 java -version
        }
        try {
            ProcessBuilder pb = new ProcessBuilder(home.resolve("bin").resolve(exe("java")).toString(), "-version").redirectErrorStream(true);
            pb.environment().remove("JAVA_TOOL_OPTIONS");
            pb.environment().remove("_JAVA_OPTIONS");
            Process p = pb.start();
            String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
            p.waitFor(30, TimeUnit.SECONDS);
            Matcher m = VERSION.matcher(out);
            if (m.find()) return m.group(1);
        } catch (IOException e) {
            throw new IllegalArgumentException("無法執行 " + home.resolve("bin/java") + "：" + e.getMessage());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        throw new IllegalArgumentException("無法判斷 JDK 版本：" + home);
    }

    /** "1.8.0_402" → 8，"21.0.2" → 21，"17" → 17，"23-ea" → 23。 */
    static int feature(String version) {
        String v = version.startsWith("1.") ? version.substring(2) : version;
        int i = 0;
        while (i < v.length() && Character.isDigit(v.charAt(i))) i++;
        return i == 0 ? 0 : Integer.parseInt(v.substring(0, i));
    }
}
