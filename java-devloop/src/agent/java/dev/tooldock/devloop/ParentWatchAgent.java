package dev.tooldock.devloop;

import java.io.IOException;
import java.io.InputStream;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.Method;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;

/**
 * 掛在子程序（Spring Boot）上的 Java agent：-javaagent:devloop-agent.jar=&lt;父程序 PID&gt;。
 *
 * 父程序（devloop）不論怎麼結束（包含 kill -9、當機），子程序都會跟著結束，不會留下佔住 8080／5005 的孤兒程序。
 *
 * <ul>
 *   <li>Java 9 以上：ProcessHandle.of(父 PID).onExit()。</li>
 *   <li>Java 8 沒有 ProcessHandle：改看 stdin。devloop 一直開著子程序的 stdin 管線、從不寫入；
 *       父程序消失時作業系統關閉管線，讀到 EOF 就結束。</li>
 * </ul>
 *
 * 這個類別以 --release 8 單獨編譯（src/agent/java），並單獨打包成 agent jar，所以不能引用 devloop 的其他類別，
 * 也不能直接使用 Java 9 以後的 API（ProcessHandle 以反射呼叫）。
 */
public final class ParentWatchAgent {
    private ParentWatchAgent() {}

    public static void premain(String args, Instrumentation inst) { premain(args); }

    public static void premain(String args) {
        final long ppid;
        try {
            ppid = Long.parseLong(args == null ? "" : args.trim());
        } catch (NumberFormatException e) {
            System.err.println("[devloop-agent] 沒有父程序 PID，不監看");
            return;
        }
        if (!watchWithProcessHandle(ppid)) watchStdin(ppid);
    }

    /** Java 9 以上；Java 8 回傳 false。 */
    @SuppressWarnings("unchecked")
    static boolean watchWithProcessHandle(final long ppid) {
        try {
            Class<?> ph = Class.forName("java.lang.ProcessHandle");
            Method of = ph.getMethod("of", long.class);
            Optional<Object> parent = (Optional<Object>) of.invoke(null, ppid);
            if (!parent.isPresent() || !((Boolean) ph.getMethod("isAlive").invoke(parent.get()))) {
                System.err.println("[devloop-agent] 父程序 " + ppid + " 已不存在，結束");
                Runtime.getRuntime().halt(3);
                return true;
            }
            CompletableFuture<Object> exit = (CompletableFuture<Object>) ph.getMethod("onExit").invoke(parent.get());
            exit.thenRun(new Runnable() {
                @Override
                public void run() { exit(ppid); }
            });
            return true;
        } catch (ClassNotFoundException e) {
            return false;
        } catch (Exception e) {
            System.err.println("[devloop-agent] 無法監看父程序：" + e);
            return false;
        }
    }

    static void watchStdin(final long ppid) {
        final InputStream in = System.in;
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                byte[] buf = new byte[256];
                try {
                    while (in.read(buf) >= 0) {
                        // devloop 不會寫入；有資料就丟掉
                    }
                } catch (IOException ignored) {
                    // 管線斷掉，視同父程序結束
                }
                exit(ppid);
            }
        }, "devloop-agent-stdin");
        t.setDaemon(true);
        t.start();
    }

    static void exit(long ppid) {
        System.err.println("[devloop-agent] 父程序 " + ppid + " 已結束，子程序跟著結束");
        Thread killer = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    Thread.sleep(10000); // shutdown hook（Spring 優雅關閉）最多等 10 秒
                } catch (InterruptedException ignored) {
                    // 照樣結束
                }
                Runtime.getRuntime().halt(4);
            }
        }, "devloop-agent-halt");
        killer.setDaemon(true);
        killer.start();
        System.exit(0);
    }
}
