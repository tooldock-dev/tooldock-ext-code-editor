package dev.tooldock.devloop;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;

/** 找 JDK 工具、組 @argfile。 */
final class Launch {
    private Launch() {}

    static final boolean WINDOWS = System.getProperty("os.name", "").toLowerCase(Locale.ROOT).startsWith("win");

    /** 與常駐服務相同的 JDK 裡的工具（java、javac）；找不到時交給 PATH。 */
    static String jdkTool(String name) {
        String exe = WINDOWS ? name + ".exe" : name;
        Path home = Path.of(System.getProperty("java.home"));
        for (Path p : new Path[] {home.resolve("bin").resolve(exe), home.getParent() == null ? null : home.getParent().resolve("bin").resolve(exe)}) {
            if (p != null && Files.isExecutable(p)) return p.toString();
        }
        String env = System.getenv("JAVA_HOME");
        if (env != null && Files.isExecutable(Path.of(env, "bin", exe))) return Path.of(env, "bin", exe).toString();
        return name;
    }

    /**
     * java／javac 的 @argfile 一行一個參數；含空白或特殊字元時用雙引號，引號內的 \ 是跳脫字元（Windows 路徑要加倍）。
     */
    static String quoteArg(String s) {
        boolean plain = !s.isEmpty();
        for (int i = 0; i < s.length() && plain; i++) {
            char c = s.charAt(i);
            if (Character.isWhitespace(c) || c == '"' || c == '\'' || c == '\\' || c == '#') plain = false;
        }
        if (plain) return s;
        return '"' + s.replace("\\", "\\\\").replace("\"", "\\\"") + '"';
    }
}
