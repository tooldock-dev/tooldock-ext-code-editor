package dev.tooldock.devloop;

import java.time.LocalTime;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.time.format.DateTimeFormatter;

/** 簡單的主控台日誌；子程序的輸出原樣轉送，不經過這裡。 */
final class Log {
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("HH:mm:ss.SSS");
    static volatile boolean silent;

    private Log() {}

    /** 介面顯示用的最近日誌：固定 500 行，常駐再久也不會變大。 */
    private static final int KEEP = 500;
    private static final ArrayDeque<String> RECENT = new ArrayDeque<>(KEEP);
    private static long seq;

    /** 原樣輸出一行（子程序、mvn、測試的輸出），同時記入最近日誌。 */
    static void raw(String line) {
        synchronized (System.out) {
            if (!silent) System.out.println(line);
            remember(line);
        }
    }

    private static void remember(String line) {
        if (RECENT.size() == KEEP) RECENT.removeFirst();
        RECENT.addLast(line.length() > 2000 ? line.substring(0, 2000) + "…" : line);
        seq++;
    }

    /** 序號 after 之後的日誌；回傳 [目前序號, 行...]。 */
    static List<String> since(long after) {
        synchronized (System.out) {
            List<String> out = new ArrayList<>();
            out.add(Long.toString(seq));
            long first = seq - RECENT.size();
            long skip = Math.max(0, after - first);
            int i = 0;
            for (String l : RECENT) if (i++ >= skip) out.add(l);
            return out;
        }
    }

    static void info(String fmt, Object... args) { print("INFO ", fmt, args); }
    static void warn(String fmt, Object... args) { print("WARN ", fmt, args); }
    static void error(String fmt, Object... args) { print("ERROR", fmt, args); }

    private static void print(String level, String fmt, Object... args) {
        String msg = args.length == 0 ? fmt : String.format(fmt, args);
        raw(LocalTime.now().format(TIME) + " " + level + " [devloop] " + msg);
    }
}
