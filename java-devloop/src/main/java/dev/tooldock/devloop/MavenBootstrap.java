package dev.tooldock.devloop;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.Charset;
import java.nio.file.DirectoryStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;
import java.util.jar.Attributes;

/**
 * 第一次（以及 pom.xml 異動時）用 Maven 建置：
 * <ol>
 *   <li>mvn package -DskipTests dependency:build-classpath（runtime 範圍）：class、可執行 jar、執行用 classpath</li>
 *   <li>mvn dependency:build-classpath（compile 範圍，含 provided，例如 Lombok）：javac 用 classpath</li>
 * </ol>
 */
final class MavenBootstrap implements Bootstrap {

    @Override
    public Path classesDir(Config c) { return c.project.resolve("target/classes"); }

    @Override
    public ProjectState build(Config c, Path workDir) throws Exception {
        Path project = c.project;
        if (!Files.isRegularFile(project.resolve("pom.xml"))) throw new IllegalStateException("找不到 " + project.resolve("pom.xml"));
        String mvn = mvnCommand(c);
        Path runtimeCp = workDir.resolve("runtime.cp.mvn");
        Path compileCp = workDir.resolve("compile.cp.mvn");
        run(project, List.of(mvn, "-B", "-q", "-DskipTests", "package", "dependency:build-classpath",
                "-Dmdep.includeScope=runtime", "-Dmdep.outputFile=" + runtimeCp), c.javaHome);
        run(project, List.of(mvn, "-B", "-q", "dependency:build-classpath",
                "-Dmdep.includeScope=compile", "-Dmdep.outputFile=" + compileCp), c.javaHome);

        ProjectState s = new ProjectState();
        s.pomHash = ProjectState.pomHash(project);
        s.runtimeClasspath = ProjectState.parseClasspath(Files.readString(runtimeCp));
        s.compileClasspath = ProjectState.parseClasspath(Files.readString(compileCp));
        Files.deleteIfExists(runtimeCp);
        Files.deleteIfExists(compileCp);

        Path jar = findJar(project.resolve("target"));
        Path base = workDir.resolve("base.jar");
        Files.deleteIfExists(base);
        if (jar != null) {
            Attributes a = JarPackager.mainAttributes(jar);
            String start = a == null ? null : a.getValue("Start-Class");
            String main = a == null ? null : a.getValue("Main-Class");
            if (start != null) {
                s.mainClass = start;
                s.bootJar = true;
                Files.copy(jar, base, StandardCopyOption.REPLACE_EXISTING); // mvn clean 刪掉 target 也不影響
            } else if (main != null && !main.startsWith("org.springframework.boot.loader")) {
                s.mainClass = main;
            }
        }
        return s;
    }

    static String mvnCommand(Config c) {
        if (c.mvnCommand != null) return c.mvnCommand;
        Path wrapper = c.project.resolve(Launch.WINDOWS ? "mvnw.cmd" : "mvnw");
        if (Files.isRegularFile(wrapper) && (Launch.WINDOWS || Files.isExecutable(wrapper))) return wrapper.toString();
        return Launch.WINDOWS ? "mvn.cmd" : "mvn";
    }

    /** target 底下的主要 jar（排除 sources／javadoc／tests 與 .original）。 */
    static Path findJar(Path target) throws IOException {
        if (!Files.isDirectory(target)) return null;
        Path best = null;
        try (DirectoryStream<Path> ds = Files.newDirectoryStream(target, "*.jar")) {
            for (Path p : ds) {
                String n = p.getFileName().toString();
                if (n.endsWith("-sources.jar") || n.endsWith("-javadoc.jar") || n.endsWith("-tests.jar")) continue;
                Attributes a = JarPackager.mainAttributes(p);
                if (a != null && a.getValue("Start-Class") != null) return p;
                if (best == null) best = p;
            }
        }
        return best;
    }

    static void run(Path dir, List<String> cmd) throws IOException, InterruptedException { run(dir, cmd, null); }

    static void run(Path dir, List<String> cmd, Path javaHome) throws IOException, InterruptedException {
        Log.info("執行 %s", String.join(" ", cmd));
        List<String> full = new ArrayList<>(cmd);
        if (Launch.WINDOWS && full.get(0).endsWith(".cmd")) full.addAll(0, List.of("cmd", "/c"));
        ProcessBuilder pb = new ProcessBuilder(full).directory(dir.toFile()).redirectErrorStream(true);
        if (javaHome != null) pb.environment().put("JAVA_HOME", javaHome.toString()); // mvn 用專案指定的 JDK
        Process p = pb.start();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), Charset.defaultCharset()))) {
            String line;
            while ((line = r.readLine()) != null) Log.raw("[mvn] " + line);
        }
        int code = p.waitFor();
        if (code != 0) throw new IllegalStateException("mvn 失敗（結束碼 " + code + "）");
    }
}
