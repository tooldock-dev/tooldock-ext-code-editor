package dev.tooldock.devloop;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;

/**
 * 以輪詢比對快照（修改時間＋大小）偵測異動。
 *
 * 不用 WatchService：macOS 的 JDK 實作本身就是每 10 秒輪詢、反應慢；遞迴註冊在大型專案也要為每個資料夾佔一個 key。
 * 輪詢一次只做一次 stat，每個檔案在快照中佔一筆 (Path, Stamp)，未變動的 Stamp 物件沿用，不重新配置。
 */
final class SourceScanner {

    record Stamp(long mtime, long size) {}

    record Changes(Set<Path> changed, Set<Path> deleted) {
        static final Changes NONE = new Changes(Set.of(), Set.of());
        boolean isEmpty() { return changed.isEmpty() && deleted.isEmpty(); }
    }

    private final List<Path> roots;
    private final Predicate<Path> filter;
    private Map<Path, Stamp> snapshot = new HashMap<>();
    private long lastScanNanos;

    SourceScanner(List<Path> roots, Predicate<Path> filter) {
        this.roots = List.copyOf(roots);
        this.filter = filter;
    }

    /** 掃描一次並回傳與上次快照的差異。 */
    Changes scan() throws IOException {
        long t0 = System.nanoTime();
        Map<Path, Stamp> old = snapshot;
        Map<Path, Stamp> now = new HashMap<>(Math.max(16, (int) (old.size() / 0.75f) + 1));
        for (Path root : roots) {
            if (!Files.isDirectory(root)) continue;
            Files.walkFileTree(root, new SimpleFileVisitor<>() {
                @Override
                public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) {
                    if (!dir.equals(root) && dir.getFileName().toString().startsWith(".")) return FileVisitResult.SKIP_SUBTREE;
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) {
                    if (!attrs.isRegularFile() || !filter.test(file)) return FileVisitResult.CONTINUE;
                    long m = attrs.lastModifiedTime().toMillis();
                    long s = attrs.size();
                    Stamp prev = old.get(file);
                    now.put(file, prev != null && prev.mtime == m && prev.size == s ? prev : new Stamp(m, s));
                    return FileVisitResult.CONTINUE;
                }

                @Override
                public FileVisitResult visitFileFailed(Path file, IOException exc) {
                    return FileVisitResult.CONTINUE; // 掃描途中被刪除
                }
            });
        }
        Set<Path> changed = new LinkedHashSet<>();
        Set<Path> deleted = new LinkedHashSet<>();
        for (Map.Entry<Path, Stamp> e : now.entrySet()) {
            if (!e.getValue().equals(old.get(e.getKey()))) changed.add(e.getKey());
        }
        for (Path p : old.keySet()) if (!now.containsKey(p)) deleted.add(p);
        snapshot = now;
        lastScanNanos = System.nanoTime() - t0;
        return changed.isEmpty() && deleted.isEmpty() ? Changes.NONE : new Changes(changed, deleted);
    }

    Map<Path, Stamp> snapshot() { return Collections.unmodifiableMap(snapshot); }

    int size() { return snapshot.size(); }

    long lastScanMicros() { return lastScanNanos / 1_000; }

    /** 從檔案載入上次的快照，常駐服務重新啟動後只處理期間內的異動。 */
    void load(Path file) throws IOException {
        Map<Path, Stamp> m = new HashMap<>();
        if (Files.isRegularFile(file)) {
            try (BufferedReader r = Files.newBufferedReader(file, StandardCharsets.UTF_8)) {
                String line;
                while ((line = r.readLine()) != null) {
                    int a = line.indexOf('\t'), b = line.indexOf('\t', a + 1);
                    if (a < 0 || b < 0) continue;
                    m.put(Path.of(line.substring(b + 1)), new Stamp(Long.parseLong(line.substring(0, a)), Long.parseLong(line.substring(a + 1, b))));
                }
            }
        }
        snapshot = m;
    }

    /** 寫出快照；exclude 中的檔案不寫入（例如編譯失敗的檔案，下次啟動仍視為異動）。 */
    void save(Path file, Set<Path> exclude) throws IOException {
        Path tmp = file.resolveSibling(file.getFileName() + ".tmp");
        try (BufferedWriter w = Files.newBufferedWriter(tmp, StandardCharsets.UTF_8)) {
            for (Map.Entry<Path, Stamp> e : snapshot.entrySet()) {
                if (exclude.contains(e.getKey())) continue;
                w.write(Long.toString(e.getValue().mtime));
                w.write('\t');
                w.write(Long.toString(e.getValue().size));
                w.write('\t');
                w.write(e.getKey().toString());
                w.write('\n');
            }
        }
        Files.move(tmp, file, StandardCopyOption.REPLACE_EXISTING);
    }
}
