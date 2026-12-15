package dev.tooldock.devloop;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Properties;

/**
 * mvn 建置後留下的資訊，存在 .devloop/ 底下；pom.xml 沒變時，常駐服務重新啟動不必再跑 mvn。
 */
final class ProjectState {
    String pomHash;
    String mainClass;
    boolean bootJar;               // .devloop/base.jar 是 Spring Boot 可執行 jar
    List<Path> compileClasspath = List.of();
    List<Path> runtimeClasspath = List.of();

    static Path file(Path workDir) { return workDir.resolve("state.properties"); }

    void save(Path workDir) throws IOException {
        Properties p = new Properties();
        p.setProperty("pomHash", pomHash == null ? "" : pomHash);
        if (mainClass != null) p.setProperty("mainClass", mainClass);
        p.setProperty("bootJar", Boolean.toString(bootJar));
        Files.writeString(workDir.resolve("compile.cp"), join(compileClasspath), StandardCharsets.UTF_8);
        Files.writeString(workDir.resolve("runtime.cp"), join(runtimeClasspath), StandardCharsets.UTF_8);
        try (OutputStream out = Files.newOutputStream(file(workDir))) {
            p.store(out, "devloop");
        }
    }

    static ProjectState load(Path workDir) throws IOException {
        Path f = file(workDir);
        if (!Files.isRegularFile(f) || !Files.isRegularFile(workDir.resolve("compile.cp")) || !Files.isRegularFile(workDir.resolve("runtime.cp"))) return null;
        Properties p = new Properties();
        try (InputStream in = Files.newInputStream(f)) {
            p.load(in);
        }
        ProjectState s = new ProjectState();
        s.pomHash = p.getProperty("pomHash");
        s.mainClass = p.getProperty("mainClass");
        s.bootJar = Boolean.parseBoolean(p.getProperty("bootJar"));
        s.compileClasspath = parseClasspath(Files.readString(workDir.resolve("compile.cp"), StandardCharsets.UTF_8));
        s.runtimeClasspath = parseClasspath(Files.readString(workDir.resolve("runtime.cp"), StandardCharsets.UTF_8));
        return s;
    }

    static List<Path> parseClasspath(String s) {
        List<Path> out = new ArrayList<>();
        for (String part : s.strip().split(File.pathSeparator)) {
            if (!part.isBlank()) out.add(Path.of(part.strip()));
        }
        return out;
    }

    static String join(List<Path> cp) {
        StringBuilder sb = new StringBuilder();
        for (Path p : cp) {
            if (sb.length() > 0) sb.append(File.pathSeparatorChar);
            sb.append(p);
        }
        return sb.toString();
    }

    /** pom.xml 的 SHA-256；沒有 pom.xml 時為空字串。 */
    static String pomHash(Path project) throws IOException {
        Path pom = project.resolve("pom.xml");
        if (!Files.isRegularFile(pom)) return "";
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(pom)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
