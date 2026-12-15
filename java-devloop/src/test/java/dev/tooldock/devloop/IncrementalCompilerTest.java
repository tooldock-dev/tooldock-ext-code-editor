package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.junit.jupiter.api.io.TempDir;

class IncrementalCompilerTest {
    @TempDir Path dir;

    @ParameterizedTest(name = "fork={0}")
    @ValueSource(booleans = {false, true})
    void 只編譯異動的檔案_舊的內部類別會清掉_失敗不動staging(boolean fork) throws Exception {
        Path src = dir.resolve("src");
        Path staging = dir.resolve("staging");
        Files.createDirectories(staging);
        Path a = TestProjects.write(src.resolve("p/A.java"), "package p; public class A { Runnable r = new Runnable() { public void run() {} }; class In {} }");
        Path b = TestProjects.write(src.resolve("p/B.java"), "package p; public class B { int x = new A().hashCode(); }");
        try (IncrementalCompiler c = new IncrementalCompiler(staging, dir.resolve("work"), fork, null, "UTF-8")) {
            IncrementalCompiler.Result r = c.compile(src, List.of(a, b));
            assertTrue(r.ok(), r.diagnostics());
            assertTrue(Files.exists(staging.resolve("p/A$1.class")));
            assertTrue(Files.exists(staging.resolve("p/A$In.class")));

            // 只改 A：拿掉內部類別。B 從 staging（classpath）取得 A 的舊版也能編譯
            TestProjects.write(a, "package p; public class A { }");
            r = c.compile(src, List.of(a));
            assertTrue(r.ok(), r.diagnostics());
            assertEquals(1, r.files());
            assertFalse(Files.exists(staging.resolve("p/A$1.class")), "舊的匿名類別要刪除");
            assertFalse(Files.exists(staging.resolve("p/A$In.class")));
            assertTrue(Files.exists(staging.resolve("p/B.class")));

            long before = Files.getLastModifiedTime(staging.resolve("p/A.class")).toMillis();
            TestProjects.write(a, "package p; public class A { 語法錯誤 }");
            r = c.compile(src, List.of(a));
            assertFalse(r.ok());
            assertTrue(r.diagnostics().contains("A.java"), r.diagnostics());
            assertEquals(before, Files.getLastModifiedTime(staging.resolve("p/A.class")).toMillis(), "失敗時 staging 不變");

            c.removeClassesFor(Path.of("p/B.java"));
            assertFalse(Files.exists(staging.resolve("p/B.class")));
        }
    }
}
