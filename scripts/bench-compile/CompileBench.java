import java.io.File;
import java.io.IOException;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.management.ManagementFactory;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import javax.tools.JavaCompiler;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

/**
 * 編譯速度評估（scripts/bench-compile.js 啟動）：在同一個 JVM 裡量
 *   first：第一次完整編譯（編譯器尚未載入、JIT 還沒暖）
 *   full：之後的完整編譯（清掉輸出），中位數
 *   edit：改 1 個檔後重新編譯它與用到它的檔（輸出資料夾放在 classpath），中位數
 * 編譯器：javac（javax.tools，和常駐 javac 相同，重複使用檔案管理器）或 ecj（org.eclipse.jdt.core.compiler.batch.BatchCompiler，以反射載入）。
 *
 *   java [JVM 參數] -cp <這個類別>[:ecj.jar] CompileBench <javac|ecj> <src 資料夾> <輸出資料夾> <classpath 檔> <full 次數> <edit 次數> <要改的檔> <改檔後要編譯的檔,逗號分隔> -- <編譯參數…>
 *
 * 輸出一行 JSON：{"first":毫秒,"jvmToFirst":從 JVM 啟動到第一次編譯完成,"full":[…],"edit":[…],"errors":"…"}
 * 以 Java 11 語法撰寫。
 */
public final class CompileBench {
    private CompileBench() {}

    interface Compiler { boolean compile(List<String> opts, List<File> files, StringWriter msg) throws Exception; }

    public static void main(String[] a) throws Exception {
        String kind = a[0];
        Path src = Paths.get(a[1]);
        Path out = Paths.get(a[2]);
        String cp = new String(Files.readAllBytes(Paths.get(a[3])), StandardCharsets.UTF_8).trim();
        int fullRuns = Integer.parseInt(a[4]);
        int editRuns = Integer.parseInt(a[5]);
        Path touch = Paths.get(a[6]);
        List<File> editFiles = Arrays.stream(a[7].split(",")).map(File::new).collect(Collectors.toList());
        List<String> base = new ArrayList<>();
        int i = 8;
        if (i < a.length && a[i].equals("--")) i++;
        for (; i < a.length; i++) base.add(a[i]);

        List<File> all;
        try (Stream<Path> s = Files.walk(src)) {
            all = s.filter(p -> p.toString().endsWith(".java")).map(Path::toFile).sorted().collect(Collectors.toList());
        }
        Compiler c = kind.equals("ecj") ? ecj() : javac(base);

        StringBuilder err = new StringBuilder();
        // 第一次完整編譯
        clean(out);
        long t0 = System.nanoTime();
        StringWriter msg = new StringWriter();
        if (!c.compile(opts(base, out, cp), all, msg)) err.append(msg);
        double first = ms(t0);
        double jvmToFirst = System.currentTimeMillis() - ManagementFactory.getRuntimeMXBean().getStartTime();
        System.out.println("FIRST");
        System.out.flush();
        // 完整編譯（暖）
        List<Double> full = new ArrayList<>();
        for (int k = 0; k < fullRuns; k++) {
            clean(out);
            long t = System.nanoTime();
            msg = new StringWriter();
            if (!c.compile(opts(base, out, cp), all, msg) && err.length() == 0) err.append(msg);
            full.add(ms(t));
        }
        // 改 1 個檔
        String orig = new String(Files.readAllBytes(touch), StandardCharsets.UTF_8);
        List<Double> edit = new ArrayList<>();
        String editCp = out + File.pathSeparator + cp;
        for (int k = 0; k < editRuns; k++) {
            Files.write(touch, (orig + "\n// edit " + k + "\n").getBytes(StandardCharsets.UTF_8));
            long t = System.nanoTime();
            msg = new StringWriter();
            if (!c.compile(opts(base, out, editCp), editFiles, msg) && err.length() == 0) err.append(msg);
            edit.add(ms(t));
        }
        Files.write(touch, orig.getBytes(StandardCharsets.UTF_8));
        System.out.println("{\"first\":" + first + ",\"jvmToFirst\":" + jvmToFirst + ",\"full\":" + full + ",\"edit\":" + edit
            + ",\"errors\":\"" + err.toString().replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "").replace("\t", " ") + "\"}");
        System.exit(0);
    }

    static List<String> opts(List<String> base, Path out, String cp) {
        List<String> o = new ArrayList<>(base);
        o.add("-d");
        o.add(out.toString());
        o.add("-cp");
        o.add(cp);
        return o;
    }

    static double ms(long t0) { return Math.round((System.nanoTime() - t0) / 1e4) / 100.0; }

    static void clean(Path out) throws IOException {
        if (Files.exists(out)) {
            try (Stream<Path> s = Files.walk(out)) {
                for (Path p : s.sorted(Comparator.reverseOrder()).collect(Collectors.toList())) Files.delete(p);
            }
        }
        Files.createDirectories(out);
    }

    /** javac：和 JavacServer 相同，重複使用同一個檔案管理器 */
    static Compiler javac(List<String> base) {
        JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
        StandardJavaFileManager fm = javac.getStandardFileManager(null, null, StandardCharsets.UTF_8);
        return (opts, files, msg) -> {
            boolean ok = Boolean.TRUE.equals(javac.getTask(msg, fm, null, opts, null, fm.getJavaFileObjectsFromFiles(files)).call());
            fm.flush();
            return ok;
        };
    }

    /** ecj：BatchCompiler.compile(String[] 參數, PrintWriter out, PrintWriter err, progress) */
    static Compiler ecj() throws Exception {
        Class<?> bc = Class.forName("org.eclipse.jdt.core.compiler.batch.BatchCompiler");
        Class<?> progress = Class.forName("org.eclipse.jdt.core.compiler.CompilationProgress");
        Method m = bc.getMethod("compile", String[].class, PrintWriter.class, PrintWriter.class, progress);
        return (opts, files, msg) -> {
            List<String> args = new ArrayList<>(opts);
            for (File f : files) args.add(f.getPath());
            PrintWriter pw = new PrintWriter(msg);
            boolean ok = (Boolean) m.invoke(null, args.toArray(new String[0]), pw, pw, null);
            pw.flush();
            return ok;
        };
    }
}
