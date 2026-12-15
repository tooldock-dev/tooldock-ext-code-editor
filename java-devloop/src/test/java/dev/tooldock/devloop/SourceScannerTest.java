package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class SourceScannerTest {
    @TempDir Path dir;

    @Test
    void 偵測新增修改刪除() throws Exception {
        Path a = TestProjects.write(dir.resolve("src/A.java"), "a");
        Path b = TestProjects.write(dir.resolve("src/p/B.java"), "b");
        TestProjects.write(dir.resolve("src/.hidden/X.java"), "x");
        SourceScanner s = new SourceScanner(List.of(dir.resolve("src"), dir.resolve("missing")), p -> true);
        SourceScanner.Changes first = s.scan();
        assertEquals(Set.of(a, b), first.changed(), "隱藏資料夾不掃描");
        assertTrue(s.scan().isEmpty());

        TestProjects.write(a, "a2");
        Files.delete(b);
        Path c = TestProjects.write(dir.resolve("src/p/C.java"), "c");
        SourceScanner.Changes ch = s.scan();
        assertEquals(Set.of(a, c), ch.changed());
        assertEquals(Set.of(b), ch.deleted());
    }

    @Test
    void 快照存讀_重新啟動只看期間的異動() throws Exception {
        Path a = TestProjects.write(dir.resolve("src/A.java"), "a");
        Path b = TestProjects.write(dir.resolve("src/B.java"), "b");
        SourceScanner s = new SourceScanner(List.of(dir.resolve("src")), p -> true);
        s.scan();
        Path snap = dir.resolve("snap.txt");
        s.save(snap, Set.of(b)); // B 編譯失敗：不寫入快照

        TestProjects.write(a, "a2");
        SourceScanner r = new SourceScanner(List.of(dir.resolve("src")), p -> true);
        r.load(snap);
        assertEquals(Set.of(a, b), r.scan().changed());
    }
}
