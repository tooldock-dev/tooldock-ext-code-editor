package dev.tooldock.devloop;

import java.io.Closeable;
import java.io.IOException;
import java.io.StringWriter;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;

/**
 * 以 javac 只編譯異動的 .java。
 *
 * <ul>
 *   <li>輸出先寫到暫存資料夾，全部成功才併入 staging（不會留下一半新一半舊的 class）。</li>
 *   <li>併入前刪掉同一個原始檔舊的 Foo.class 與 Foo$*.class（內部類別改名、匿名類別數量改變）。</li>
 *   <li>inproc：在常駐服務內呼叫 javax.tools，沿用 StandardJavaFileManager（相依 jar 的索引只讀一次）；
 *       {@link #releaseCaches()} 可在閒置時釋放。fork：每次另開 javac 程序，常駐服務不佔編譯記憶體。</li>
 * </ul>
 */
final class IncrementalCompiler implements Closeable {

    record Result(boolean ok, int files, long millis, String diagnostics) {}

    private final Path staging;
    private final Path tmpOut;
    private final boolean fork;
    private final String release;
    private final Jdk target;           // 應用程式的 JDK：fork 時用它的 javac；inproc 時以 --release 對齊版本
    private final Charset encoding;
    private List<Path> classpath = List.of();
    private StandardJavaFileManager fileManager;
    private JavaCompiler javac;

    IncrementalCompiler(Path staging, Path workDir, boolean fork, String release, String encoding) {
        this(staging, workDir, fork, release, encoding, Jdk.current());
    }

    IncrementalCompiler(Path staging, Path workDir, boolean fork, String release, String encoding, Jdk target) {
        this.staging = staging;
        this.tmpOut = workDir.resolve("compile-out");
        this.target = target;
        // 應用程式用較舊的 JDK（例如 8）時，inproc 的 javac 以 --release 8 編譯：class 版本與可用的 API 都和 JDK 8 相同
        this.release = release != null ? release
                : !fork && target.feature > 0 && target.feature < Runtime.version().feature() ? Integer.toString(target.feature) : null;
        this.encoding = Charset.forName(encoding);
        this.javac = ToolProvider.getSystemJavaCompiler();
        if (!fork && javac == null) Log.warn("目前的 Java 沒有內建編譯器（不是 JDK），改為每次執行 javac 程序");
        this.fork = fork || javac == null;
        if (this.fork && !target.hasJavac()) throw new IllegalArgumentException(target + " 沒有 javac（是 JRE，不是 JDK）");
    }

    void setClasspath(List<Path> cp) {
        this.classpath = List.copyOf(cp);
        releaseCaches();
    }

    boolean forked() { return fork; }

    /**
     * 編譯 sources（絕對路徑，都在 sourceRoot 底下）。成功時把輸出併入 staging。
     */
    Result compile(Path sourceRoot, Collection<Path> sources) throws IOException {
        long t0 = System.nanoTime();
        if (sources.isEmpty()) return new Result(true, 0, 0, "");
        deleteTree(tmpOut);
        Files.createDirectories(tmpOut);
        List<String> options = options();
        boolean ok;
        String diag;
        if (fork) {
            ProcResult r = runJavac(options, sources);
            ok = r.ok;
            diag = r.output;
        } else {
            DiagnosticCollector<JavaFileObject> dc = new DiagnosticCollector<>();
            StringWriter out = new StringWriter();
            StandardJavaFileManager fm = fileManager();
            Iterable<? extends JavaFileObject> units = fm.getJavaFileObjectsFromPaths(sources);
            ok = Boolean.TRUE.equals(javac.getTask(out, fm, dc, options, null, units).call());
            diag = format(dc) + out;
            fm.flush();
        }
        if (ok) {
            for (Path src : sources) removeClassesFor(sourceRoot.relativize(src));
            mergeInto(tmpOut, staging);
        }
        deleteTree(tmpOut);
        return new Result(ok, sources.size(), TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - t0), diag.strip());
    }

    /** 原始檔被刪除：一併刪除它產生的 class。relSource 例：com/x/Foo.java */
    void removeClassesFor(Path relSource) throws IOException {
        String name = relSource.getFileName().toString();
        if (!name.endsWith(".java")) return;
        String base = name.substring(0, name.length() - 5);
        Path dir = relSource.getParent() == null ? staging : staging.resolve(relSource.getParent().toString());
        if (!Files.isDirectory(dir)) return;
        try (DirectoryStream<Path> ds = Files.newDirectoryStream(dir, base + "{.class,$*.class}")) {
            for (Path p : ds) Files.deleteIfExists(p);
        }
    }

    private List<String> options() {
        List<String> o = new ArrayList<>();
        o.add("-d");
        o.add(tmpOut.toString());
        o.add("-cp");
        o.add(classpathString());
        o.add("-encoding");
        o.add(encoding.name());
        o.add("-g");            // 完整偵錯資訊：區域變數、行號，偵錯器才看得到變數
        o.add("-parameters");   // Spring 以參數名稱綁定 @PathVariable／@RequestParam
        o.add("-implicit:none");
        o.add("-nowarn");
        o.add("-Xlint:none");
        int javacFeature = fork ? target.feature : Runtime.version().feature();
        if (javacFeature >= 21) o.add("-proc:full"); // JDK 23 起預設不再自動執行 classpath 上的 annotation processor（如 Lombok）
        if (release != null && javacFeature >= 9) {
            o.add("--release");
            o.add(release);
        } else if (release != null) {
            o.add("-source");
            o.add(release);
            o.add("-target");
            o.add(release);
        }
        return o;
    }

    private String classpathString() {
        StringBuilder sb = new StringBuilder(staging.toString());
        for (Path p : classpath) sb.append(java.io.File.pathSeparatorChar).append(p);
        return sb.toString();
    }

    private StandardJavaFileManager fileManager() {
        if (fileManager == null) fileManager = javac.getStandardFileManager(null, Locale.getDefault(), encoding);
        return fileManager;
    }

    /** 釋放編譯器快取（相依 jar 的目錄索引等），下次編譯時重建。 */
    void releaseCaches() {
        if (fileManager != null) {
            try {
                fileManager.close();
            } catch (IOException ignored) {
                // 關閉 jar 失敗不影響下一次編譯
            }
            fileManager = null;
        }
    }

    @Override
    public void close() { releaseCaches(); }

    private record ProcResult(boolean ok, String output) {}

    private ProcResult runJavac(List<String> options, Collection<Path> sources) throws IOException {
        Path argFile = tmpOut.resolveSibling("javac.args");
        List<String> lines = new ArrayList<>();
        for (String o : options) lines.add(Launch.quoteArg(o));
        for (Path s : sources) lines.add(Launch.quoteArg(s.toString()));
        Files.write(argFile, lines, StandardCharsets.UTF_8);
        ProcessBuilder pb = new ProcessBuilder(target.tool("javac"), "-J-Xmx512m", "-J-XX:+UseSerialGC", "-J-XX:TieredStopAtLevel=1", "@" + argFile);
        pb.redirectErrorStream(true);
        Process p = pb.start();
        String out = new String(p.getInputStream().readAllBytes(), Charset.defaultCharset());
        try {
            return new ProcResult(p.waitFor() == 0, out);
        } catch (InterruptedException e) {
            p.destroyForcibly();
            Thread.currentThread().interrupt();
            return new ProcResult(false, "編譯被中斷");
        } finally {
            Files.deleteIfExists(argFile);
        }
    }

    private static String format(DiagnosticCollector<JavaFileObject> dc) {
        return dc.getDiagnostics().stream()
                .filter(d -> d.getKind() == Diagnostic.Kind.ERROR)
                .map(d -> (d.getSource() == null ? "" : d.getSource().getName() + ":" + d.getLineNumber() + ": ")
                        + d.getMessage(Locale.getDefault()))
                .collect(Collectors.joining("\n"));
    }

    static void mergeInto(Path from, Path to) throws IOException {
        Files.walkFileTree(from, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
                Files.createDirectories(to.resolve(from.relativize(dir).toString()));
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                Files.move(file, to.resolve(from.relativize(file).toString()), StandardCopyOption.REPLACE_EXISTING);
                return FileVisitResult.CONTINUE;
            }
        });
    }

    static void copyTree(Path from, Path to) throws IOException {
        Files.createDirectories(to);
        if (!Files.isDirectory(from)) return;
        Files.walkFileTree(from, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
                Files.createDirectories(to.resolve(from.relativize(dir).toString()));
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                Files.copy(file, to.resolve(from.relativize(file).toString()), StandardCopyOption.REPLACE_EXISTING);
                return FileVisitResult.CONTINUE;
            }
        });
    }

    static void deleteTree(Path dir) throws IOException {
        if (!Files.exists(dir)) return;
        Files.walkFileTree(dir, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                Files.delete(file);
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult postVisitDirectory(Path d, IOException exc) throws IOException {
                Files.delete(d);
                return FileVisitResult.CONTINUE;
            }
        });
    }
}
