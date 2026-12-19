import java.io.BufferedReader;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.StringWriter;
import java.nio.charset.Charset;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.tools.JavaCompiler;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

/**
 * 常駐的 javac（程式碼編輯器的 backend/java/javacd.js 啟動，第一次使用時用專案的 JDK 編譯這個檔案）。
 *
 * 協定（UTF-8，一行一個）：
 *   啟動後輸出 \u0001READY（沒有編譯器時 \u0001NOJAVAC）；
 *   1. 傳統模式：收到一行參數檔（javac @argfile 的格式）的路徑就編譯一次；
 *   2. 直通模式：收到以 \u0002 開頭的一行：\u0002<cpKey>\t<arg1>\t<arg2>...（欄位內 \\ \t \n \r 跳脫），
 *      省去磁碟 argfile I/O；若 <cpKey> 非空，直接當作 StandardJavaFileManager 的快取鍵，
 *      免去對上百個 JAR 呼叫 File.lastModified()/length() 的系統呼叫。
 *   先輸出 javac 的訊息（和命令列 javac 相同的格式），最後輸出 \u0001DONE 0（成功）或 \u0001DONE 1。
 *
 * 以 Java 8 語法撰寫，JDK 8 到最新版都能執行。
 */
public final class JavacServer {
    private JavacServer() {}

    public static void main(String[] argv) throws Exception {
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        PrintStream out = new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8");
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        if (javac == null) {
            out.println("\u0001NOJAVAC");
            return;
        }
        out.println("\u0001READY");
        final Map<String, StandardJavaFileManager> fms = new LinkedHashMap<String, StandardJavaFileManager>(8, 0.75f, true);
        String line;
        while ((line = in.readLine()) != null) {
            if (line.isEmpty() || (line.charAt(0) != '\u0002' && line.trim().isEmpty())) continue;
            StringWriter msg = new StringWriter();
            boolean ok;
            try {
                List<String> args;
                String directKey = null;
                if (line.charAt(0) == '\u0002') {
                    List<String> fields = parseDirectLine(line.substring(1));
                    if (!fields.isEmpty()) {
                        String ck = fields.get(0);
                        if (!ck.isEmpty()) directKey = "DIRECT:" + ck;
                        args = fields.subList(1, fields.size());
                    } else {
                        args = new ArrayList<String>();
                    }
                } else {
                    args = parseArgfile(new String(Files.readAllBytes(Paths.get(line.trim())), "UTF-8"));
                }
                List<String> opts = new ArrayList<String>();
                List<File> sources = new ArrayList<File>();
                for (int i = 0; i < args.size(); i++) {
                    String a = args.get(i);
                    if (!a.startsWith("-") && a.endsWith(".java") && (i == 0 || !takesValue(args.get(i - 1)))) sources.add(new File(a));
                    else opts.add(a);
                }
                String key = directKey != null ? directKey : keyOf(opts);
                StandardJavaFileManager fm = fms.get(key);
                if (fm == null) {
                    String cs = valueOf(opts, "-encoding");
                    fm = javac.getStandardFileManager(null, null, cs == null ? null : Charset.forName(cs));
                    fms.put(key, fm);
                    if (fms.size() > MAX_FM) {
                        Iterator<StandardJavaFileManager> it = fms.values().iterator();
                        try { it.next().close(); } catch (Exception ignore) { }
                        it.remove();
                    }
                }
                try {
                    ok = Boolean.TRUE.equals(javac.getTask(msg, fm, null, opts, null, fm.getJavaFileObjectsFromFiles(sources)).call());
                    fm.flush();
                } catch (Throwable t) {
                    fms.remove(key);
                    try { fm.close(); } catch (Exception ignore) { }
                    throw t;
                }
            } catch (Throwable t) {
                msg.write("error: " + t + "\n");
                ok = false;
            }
            String s = msg.toString();
            out.print(s);
            if (!s.isEmpty() && !s.endsWith("\n")) out.println();
            out.println("\u0001DONE " + (ok ? 0 : 1));
        }
    }

    private static final int MAX_FM = 6;

    /** 解析直通模式的一行：\t 分隔欄位，欄位內以 \ 跳脫 \\ \t \n \r */
    static List<String> parseDirectLine(String s) {
        List<String> out = new ArrayList<String>();
        StringBuilder cur = new StringBuilder();
        int n = s.length();
        for (int i = 0; i < n; i++) {
            char c = s.charAt(i);
            if (c == '\\' && i + 1 < n) {
                char next = s.charAt(++i);
                if (next == 't') cur.append('\t');
                else if (next == 'n') cur.append('\n');
                else if (next == 'r') cur.append('\r');
                else cur.append(next);
            } else if (c == '\t') {
                out.add(cur.toString());
                cur.setLength(0);
            } else {
                cur.append(c);
            }
        }
        out.add(cur.toString());
        return out;
    }

    /** 檔案管理器的鍵：全部選項，加上 classpath／processorpath 上每個 jar 的修改時間與大小 */
    private static String keyOf(List<String> opts) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < opts.size(); i++) {
            String o = opts.get(i);
            b.append(o).append('\u0000');
            boolean path = o.equals("-cp") || o.equals("-classpath") || o.equals("--class-path") || o.equals("-processorpath") || optEquals(o, "--processor-path");
            if (path && i + 1 < opts.size()) {
                for (String e : opts.get(i + 1).split(java.util.regex.Pattern.quote(File.pathSeparator))) {
                    if (!e.endsWith(".jar")) continue;
                    File f = new File(e);
                    b.append(f.lastModified()).append(':').append(f.length()).append(';');
                }
            }
        }
        return b.toString();
    }

    private static boolean optEquals(String a, String b) { return a.equals(b); }

    private static boolean takesValue(String opt) {
        return opt.equals("-d") || opt.equals("-cp") || opt.equals("-classpath") || opt.equals("--class-path") || opt.equals("-sourcepath")
                || opt.equals("--source-path") || opt.equals("-encoding") || opt.equals("-s") || opt.equals("-h") || opt.equals("-processorpath")
                || opt.equals("--processor-path") || opt.equals("--release") || opt.equals("-source") || opt.equals("-target")
                || opt.equals("--module-path") || opt.equals("-p") || opt.equals("-bootclasspath");
    }

    private static String valueOf(List<String> opts, String name) {
        for (int i = 0; i + 1 < opts.size(); i++) if (opts.get(i).equals(name)) return opts.get(i + 1);
        return null;
    }

    /** javac 參數檔：以空白分隔，雙引號內可含空白，\\ 與 \" 跳脫 */
    static List<String> parseArgfile(String text) {
        List<String> out = new ArrayList<String>();
        StringBuilder cur = null;
        boolean quoted = false;
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (quoted) {
                if (c == '\\' && i + 1 < text.length()) { cur.append(text.charAt(++i)); }
                else if (c == '"') quoted = false;
                else cur.append(c);
            } else if (c == '"') {
                if (cur == null) cur = new StringBuilder();
                quoted = true;
            } else if (Character.isWhitespace(c)) {
                if (cur != null) { out.add(cur.toString()); cur = null; }
            } else {
                if (cur == null) cur = new StringBuilder();
                cur.append(c);
            }
        }
        if (cur != null) out.add(cur.toString());
        return out;
    }
}
