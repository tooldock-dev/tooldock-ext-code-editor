package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.OutputStream;
import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Random;
import java.util.jar.JarOutputStream;
import java.util.jar.Manifest;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * 性能評估（預設不執行）：mvn test -Pperf
 *
 * 可用 -Ddevloop.perf.cp=&lt;classpath 檔&gt; 指定真實專案的 compile classpath（例如 .devloop/run/compile.cp），
 * 讓 javac 的量測包含 Spring 相依 jar 的索引成本。結果寫到 target/perf-report.md。
 */
@Tag("perf")
class PerfBenchmarkTest {
    @TempDir Path dir;
    private final StringBuilder report = new StringBuilder();

    private static final int CLASSES = 400;
    private static final int FILES = 5_000;
    private static final int LIBS = 40;
    private static final int LIB_BYTES = 1_500_000;

    @Test
    void 性能評估() throws Exception {
        report.append("# devloop 性能評估\n\n")
                .append("- JDK：").append(Runtime.version()).append("，").append(System.getProperty("os.name")).append(' ').append(System.getProperty("os.arch"))
                .append("，CPU ").append(Runtime.getRuntime().availableProcessors()).append(" 核\n")
                .append("- 測試 JVM 的 GC：").append(ManagementFactory.getGarbageCollectorMXBeans().get(0).getName()).append("\n\n")
                .append("| 項目 | 次數 | 平均 ms | P50 ms | P95 ms | 最大 ms | 備註 |\n|---|---|---|---|---|---|---|\n");

        scan();
        Path src = dir.resolve("src");
        List<Path> sources = generate(src);
        List<Path> cp = classpath();
        compile(src, sources, cp);
        pack();

        Files.createDirectories(Path.of("target"));
        Files.writeString(Path.of("target/perf-report.md"), report, StandardCharsets.UTF_8);
        System.out.println(report);
    }

    // ---------------------------------------------------------------- 掃描

    private void scan() throws Exception {
        Path root = dir.resolve("scan");
        for (int i = 0; i < FILES; i++) {
            Path f = root.resolve("p" + (i % 50)).resolve("F" + i + ".java");
            Files.createDirectories(f.getParent());
            Files.writeString(f, "x");
        }
        long heap0 = usedHeapAfterGc();
        SourceScanner s = new SourceScanner(List.of(root), p -> true);
        s.scan();
        long heap1 = usedHeapAfterGc();
        long[] t = new long[30];
        for (int i = 0; i < t.length; i++) {
            long t0 = System.nanoTime();
            s.scan();
            t[i] = (System.nanoTime() - t0) / 1000;
        }
        row("掃描 " + FILES + " 個檔案（無異動）", toMs(t), String.format(Locale.ROOT, "快照約 %d KB（%.0f bytes/檔）",
                (heap1 - heap0) / 1024, (heap1 - heap0) / (double) FILES));
    }

    // ---------------------------------------------------------------- javac

    private List<Path> generate(Path src) throws Exception {
        List<Path> out = new ArrayList<>();
        for (int i = 0; i < CLASSES; i++) {
            Path f = src.resolve("app/p" + (i % 20) + "/C" + i + ".java");
            String dep = i == 0 ? "" : "app.p" + ((i - 1) % 20) + ".C" + (i - 1) + " prev = new app.p" + ((i - 1) % 20) + ".C" + (i - 1) + "();";
            TestProjects.write(f, "package app.p" + (i % 20) + "; public class C" + i + " { " + dep
                    + " public int v(int x) { int s = 0; for (int i = 0; i < x; i++) s += i * " + i + "; return s; }"
                    + " public String name() { return \"C" + i + "\" + v(3); } }");
            out.add(f);
        }
        return out;
    }

    private static List<Path> classpath() throws Exception {
        String f = System.getProperty("devloop.perf.cp");
        if (f != null && Files.isRegularFile(Path.of(f))) return ProjectState.parseClasspath(Files.readString(Path.of(f)));
        return ProjectState.parseClasspath(System.getProperty("java.class.path"));
    }

    private void compile(Path src, List<Path> sources, List<Path> cp) throws Exception {
        String cpNote = "classpath " + cp.size() + " 個 jar／資料夾";
        Path staging = dir.resolve("staging");
        Files.createDirectories(staging);
        Path one = sources.get(CLASSES / 2);

        try (IncrementalCompiler c = new IncrementalCompiler(staging, dir.resolve("w1"), false, null, "UTF-8")) {
            c.setClasspath(cp);
            long t0 = System.nanoTime();
            assertTrue(c.compile(src, sources).ok());
            row("javac 全部 " + CLASSES + " 個類別（inproc）", new long[] {ms(t0)}, cpNote);

            long[] cold = new long[8];
            long[] warm = new long[15];
            long[] coldHeap = new long[cold.length];
            for (int i = 0; i < cold.length; i++) {
                c.releaseCaches();
                TestProjects.write(one, Files.readString(one).replace("s += i", "s += i + " + i));
                t0 = System.nanoTime();
                assertTrue(c.compile(src, List.of(one)).ok());
                cold[i] = ms(t0);
                coldHeap[i] = usedHeapAfterGc();
            }
            for (int i = 0; i < warm.length; i++) {
                TestProjects.write(one, Files.readString(one).replace("s += i", "s += i + " + i));
                t0 = System.nanoTime();
                assertTrue(c.compile(src, List.of(one)).ok());
                warm[i] = ms(t0);
            }
            long heapKeep = usedHeapAfterGc();
            c.releaseCaches();
            long heapRelease = usedHeapAfterGc();
            row("javac 1 個檔案（inproc，快取已釋放）", cold, cpNote);
            row("javac 1 個檔案（inproc，保留快取 --keep-compiler）", warm, String.format(Locale.ROOT,
                    "保留快取時 heap %d KB，釋放後 %d KB", heapKeep / 1024, heapRelease / 1024));
        }
        try (IncrementalCompiler c = new IncrementalCompiler(staging, dir.resolve("w2"), true, null, "UTF-8")) {
            c.setClasspath(cp);
            long[] fork = new long[5];
            for (int i = 0; i < fork.length; i++) {
                TestProjects.write(one, Files.readString(one).replace("s += i", "s += i + " + i));
                long t0 = System.nanoTime();
                assertTrue(c.compile(src, List.of(one)).ok());
                fork[i] = ms(t0);
            }
            row("javac 1 個檔案（fork 另開程序）", fork, "常駐服務不佔編譯記憶體");
        }
        Files.move(staging, dir.resolve("classes"));
    }

    // ---------------------------------------------------------------- 打包

    private void pack() throws Exception {
        Path classes = dir.resolve("classes");
        long[] thin = new long[10];
        long size = 0;
        for (int i = 0; i < thin.length; i++) {
            long t0 = System.nanoTime();
            size = JarPackager.packThin(classes, dir.resolve("thin.jar"));
            thin[i] = ms(t0);
        }
        row("打包 thin jar（" + CLASSES + " 個類別）", thin, size / 1024 + " KB");

        Path base = dir.resolve("base.jar");
        Random rnd = new Random(1);
        byte[] lib = new byte[LIB_BYTES];
        try (OutputStream os = Files.newOutputStream(base); JarOutputStream jos = new JarOutputStream(os, new Manifest())) {
            for (int i = 0; i < LIBS; i++) {
                rnd.nextBytes(lib);
                ZipEntry e = new ZipEntry("BOOT-INF/lib/lib" + i + ".jar");
                e.setMethod(ZipEntry.STORED);
                e.setSize(lib.length);
                CRC32 crc = new CRC32();
                crc.update(lib);
                e.setCrc(crc.getValue());
                jos.putNextEntry(e);
                jos.write(lib);
                jos.closeEntry();
            }
        }
        long heap0 = usedHeapAfterGc();
        long[] boot = new long[6];
        for (int i = 0; i < boot.length; i++) {
            long t0 = System.nanoTime();
            size = JarPackager.packBoot(base, classes, dir.resolve("boot.jar"));
            boot[i] = ms(t0);
        }
        long heap1 = usedHeapAfterGc();
        row("打包 boot jar（" + LIBS + " 個巢狀 jar）", boot, String.format(Locale.ROOT, "%d MB，打包後 heap 增加 %d KB（串流，不隨 jar 大小成長）",
                size / 1024 / 1024, Math.max(0, heap1 - heap0) / 1024));
    }

    // ---------------------------------------------------------------- 工具

    private void row(String name, long[] v, String note) {
        long[] s = v.clone();
        Arrays.sort(s);
        long avg = Arrays.stream(s).sum() / s.length;
        report.append(String.format(Locale.ROOT, "| %s | %d | %d | %d | %d | %d | %s |%n", name, s.length, avg, s[(s.length - 1) / 2],
                s[(int) Math.ceil(s.length * 0.95) - 1], s[s.length - 1], note));
    }

    private static long[] toMs(long[] micros) {
        long[] r = new long[micros.length];
        for (int i = 0; i < r.length; i++) r[i] = Math.max(0, Math.round(micros[i] / 1000.0));
        return r;
    }

    private static long ms(long t0) { return (System.nanoTime() - t0) / 1_000_000; }

    private static long usedHeapAfterGc() throws InterruptedException {
        for (int i = 0; i < 3; i++) {
            System.gc();
            Thread.sleep(30);
        }
        return ManagementFactory.getMemoryMXBean().getHeapMemoryUsage().getUsed();
    }
}
