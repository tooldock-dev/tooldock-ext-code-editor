package dev.tooldock.devloop;

import java.lang.instrument.Instrumentation;
import java.util.Optional;

/**
 * 掛在子程序（Spring Boot）上的 Java agent：-javaagent:devloop-agent.jar=&lt;父程序 PID&gt;。
 *
 * 父程序（devloop）不論怎麼結束（包含 kill -9、當機），子程序都會跟著結束，不會留下佔住 8080／5005 的孤兒程序。
 * 這個類別會單獨打包成 agent jar，所以不能引用 devloop 的其他類別。
 */
public final class ParentWatchAgent {
    private ParentWatchAgent() {}

    public static void premain(String args, Instrumentation inst) { premain(args); }

    public static void premain(String args) {
        long ppid;
        try {
            ppid = Long.parseLong(args == null ? "" : args.trim());
        } catch (NumberFormatException e) {
            System.err.println("[devloop-agent] 沒有父程序 PID，不監看");
            return;
        }
        Optional<ProcessHandle> parent = ProcessHandle.of(ppid);
        if (parent.isEmpty() || !parent.get().isAlive()) {
            System.err.println("[devloop-agent] 父程序 " + ppid + " 已不存在，結束");
            Runtime.getRuntime().halt(3);
            return;
        }
        parent.get().onExit().thenRun(() -> {
            System.err.println("[devloop-agent] 父程序 " + ppid + " 已結束，子程序跟著結束");
            Thread killer = new Thread(() -> {
                try {
                    Thread.sleep(10_000); // shutdown hook（Spring 優雅關閉）最多等 10 秒
                } catch (InterruptedException ignored) {
                    // 照樣結束
                }
                Runtime.getRuntime().halt(4);
            }, "devloop-agent-halt");
            killer.setDaemon(true);
            killer.start();
            System.exit(0);
        });
    }
}
