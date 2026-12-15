package dev.tooldock.devloop;

import java.io.IOException;
import java.lang.management.ManagementFactory;
import java.lang.management.MemoryUsage;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 性能統計：每個階段保留最近 256 筆（固定大小的 long 陣列，長時間常駐也不會變大）。
 */
final class Metrics {

    static final class Series {
        private final long[] ring = new long[256];
        private int count;
        private long total;
        private long max;

        synchronized void add(long v) {
            ring[count % ring.length] = v;
            count++;
            total += v;
            max = Math.max(max, v);
        }

        synchronized int count() { return count; }

        synchronized long last() { return count == 0 ? -1 : ring[(count - 1) % ring.length]; }

        synchronized long[] summary() { // avg p50 p95 max（avg 與 max 是全部；百分位是最近 256 筆）
            if (count == 0) return new long[] {0, 0, 0, 0};
            int n = Math.min(count, ring.length);
            long[] s = Arrays.copyOf(ring, n);
            Arrays.sort(s);
            return new long[] {total / count, s[(n - 1) / 2], s[(int) Math.ceil(n * 0.95) - 1], max};
        }
    }

    final Map<String, Series> series = new LinkedHashMap<>();

    Metrics() {
        for (String k : new String[] {"scan_us", "compile_ms", "package_ms", "jar_kb", "build_ms",
                "stop_ms", "start_ms", "downtime_ms", "save_to_ready_ms", "daemon_rss_kb", "daemon_heap_kb", "app_rss_kb"}) {
            series.put(k, new Series());
        }
    }

    void add(String key, long v) {
        if (v >= 0) series.get(key).add(v);
    }

    long last(String key) { return series.get(key).last(); }

    /** 常駐服務自己的記憶體：heap 使用量、RSS。 */
    void sampleDaemon() {
        MemoryUsage heap = ManagementFactory.getMemoryMXBean().getHeapMemoryUsage();
        add("daemon_heap_kb", heap.getUsed() / 1024);
        add("daemon_rss_kb", rssKb(ProcessHandle.current().pid()));
    }

    /** 程序的實體記憶體（KB）：Linux 讀 /proc，macOS 用 ps；其他平台回傳 -1。 */
    static long rssKb(long pid) {
        try {
            Path status = Path.of("/proc", Long.toString(pid), "status");
            if (Files.isReadable(status)) {
                for (String line : Files.readAllLines(status, StandardCharsets.UTF_8)) {
                    if (line.startsWith("VmRSS:")) return Long.parseLong(line.replaceAll("[^0-9]", ""));
                }
                return -1;
            }
            if (Launch.WINDOWS) return -1;
            Process p = new ProcessBuilder("ps", "-o", "rss=", "-p", Long.toString(pid)).redirectErrorStream(true).start();
            String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8).strip();
            p.waitFor();
            return out.isEmpty() ? -1 : Long.parseLong(out);
        } catch (IOException | NumberFormatException e) {
            return -1;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return -1;
        }
    }

    String table() {
        StringBuilder sb = new StringBuilder(String.format(Locale.ROOT, "%-18s %6s %10s %10s %10s %10s%n", "指標", "次數", "平均", "P50", "P95", "最大"));
        for (Map.Entry<String, Series> e : series.entrySet()) {
            Series s = e.getValue();
            if (s.count() == 0) continue;
            long[] v = s.summary();
            sb.append(String.format(Locale.ROOT, "%-18s %6d %10d %10d %10d %10d%n", e.getKey(), s.count(), v[0], v[1], v[2], v[3]));
        }
        return sb.toString();
    }

    String json() {
        StringBuilder sb = new StringBuilder("{");
        boolean first = true;
        for (Map.Entry<String, Series> e : series.entrySet()) {
            Series s = e.getValue();
            long[] v = s.summary();
            if (!first) sb.append(',');
            first = false;
            sb.append(String.format(Locale.ROOT, "\"%s\":{\"count\":%d,\"last\":%d,\"avg\":%d,\"p50\":%d,\"p95\":%d,\"max\":%d}",
                    e.getKey(), s.count(), s.last(), v[0], v[1], v[2], v[3]));
        }
        return sb.append('}').toString();
    }
}
