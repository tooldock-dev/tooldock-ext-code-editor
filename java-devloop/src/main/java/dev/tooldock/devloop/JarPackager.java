package dev.tooldock.devloop;

import java.io.BufferedOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.Set;
import java.util.jar.Attributes;
import java.util.jar.JarFile;
import java.util.jar.Manifest;
import java.util.zip.Deflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;

/**
 * 把 staging 類別打包成新 jar（先寫 .tmp 再改名，失敗不會留下壞掉的 jar）。
 *
 * <p>記憶體：一律串流、固定 64 KB 緩衝，不把整個 jar 或 entry 讀進記憶體。
 * <p>速度：Deflater.BEST_SPEED（壓縮率差約一成，速度約快兩倍）；boot 模式的巢狀 jar 原本就是 STORED，
 * 帶著原本的 CRC／大小直接複製，不重新計算。
 */
final class JarPackager {
    static final String BOOT_CLASSES = "BOOT-INF/classes/";
    private static final int BUF = 64 * 1024;

    private JarPackager() {}

    /** thin：只含專案類別與資源，相依 jar 由 classpath 提供。回傳 jar 大小。 */
    static long packThin(Path classesDir, Path outJar) throws IOException {
        Path tmp = tmp(outJar);
        try (ZipOutputStream zos = open(tmp)) {
            Manifest mf = new Manifest();
            mf.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
            mf.getMainAttributes().putValue("Created-By", "devloop");
            zos.putNextEntry(new ZipEntry("META-INF/"));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry(JarFile.MANIFEST_NAME));
            mf.write(zos);
            zos.closeEntry();
            Set<String> written = new HashSet<>(Set.of("META-INF/", JarFile.MANIFEST_NAME));
            addTree(zos, classesDir, "", written);
        }
        return commit(tmp, outJar);
    }

    /** boot：沿用 Spring Boot 可執行 jar 的其他內容，只換掉 BOOT-INF/classes/。 */
    static long packBoot(Path baseJar, Path classesDir, Path outJar) throws IOException {
        Path tmp = tmp(outJar);
        byte[] buf = new byte[BUF];
        try (ZipFile base = new ZipFile(baseJar.toFile()); ZipOutputStream zos = open(tmp)) {
            Set<String> written = new HashSet<>();
            Enumeration<? extends ZipEntry> en = base.entries();
            while (en.hasMoreElements()) {
                ZipEntry e = en.nextElement();
                String name = e.getName();
                if (name.startsWith(BOOT_CLASSES) && !name.equals(BOOT_CLASSES)) continue;
                ZipEntry ne = new ZipEntry(name);
                ne.setTime(e.getTime());
                if (e.getMethod() == ZipEntry.STORED) {
                    ne.setMethod(ZipEntry.STORED);
                    ne.setSize(e.getSize());
                    ne.setCompressedSize(e.getSize());
                    ne.setCrc(e.getCrc());
                }
                zos.putNextEntry(ne);
                if (!e.isDirectory()) {
                    try (InputStream in = base.getInputStream(e)) {
                        transfer(in, zos, buf);
                    }
                }
                zos.closeEntry();
                written.add(name);
            }
            addTree(zos, classesDir, BOOT_CLASSES, written);
        }
        return commit(tmp, outJar);
    }

    /** 讀 jar 的 manifest 主屬性；不是 jar 或沒有 manifest 時回傳 null。 */
    static Attributes mainAttributes(Path jar) {
        try (JarFile jf = new JarFile(jar.toFile())) {
            Manifest mf = jf.getManifest();
            return mf == null ? null : mf.getMainAttributes();
        } catch (IOException e) {
            return null;
        }
    }

    private static void addTree(ZipOutputStream zos, Path root, String prefix, Set<String> written) throws IOException {
        if (!Files.isDirectory(root)) return;
        byte[] buf = new byte[BUF];
        Files.walkFileTree(root, new SimpleFileVisitor<>() {
            @Override
            public FileVisitResult preVisitDirectory(Path dir, BasicFileAttributes attrs) throws IOException {
                // 目錄 entry 一定要有：Spring 的 classpath*: 元件掃描靠 ClassLoader.getResources("com/x/") 找到 jar 裡的目錄
                String rel = root.relativize(dir).toString().replace('\\', '/');
                String name = rel.isEmpty() ? prefix : prefix + rel + "/";
                if (!name.isEmpty() && written.add(name)) {
                    ZipEntry e = new ZipEntry(name);
                    e.setTime(attrs.lastModifiedTime().toMillis());
                    zos.putNextEntry(e);
                    zos.closeEntry();
                }
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                String name = prefix + root.relativize(file).toString().replace('\\', '/');
                if (!written.add(name)) return FileVisitResult.CONTINUE;
                ZipEntry e = new ZipEntry(name);
                e.setTime(attrs.lastModifiedTime().toMillis());
                zos.putNextEntry(e);
                try (InputStream in = Files.newInputStream(file)) {
                    transfer(in, zos, buf);
                }
                zos.closeEntry();
                return FileVisitResult.CONTINUE;
            }
        });
    }

    private static ZipOutputStream open(Path tmp) throws IOException {
        Files.createDirectories(tmp.getParent());
        ZipOutputStream zos = new ZipOutputStream(new BufferedOutputStream(Files.newOutputStream(tmp), BUF));
        zos.setLevel(Deflater.BEST_SPEED);
        return zos;
    }

    private static Path tmp(Path out) { return out.resolveSibling(out.getFileName() + ".tmp"); }

    private static long commit(Path tmp, Path out) throws IOException {
        try {
            Files.move(tmp, out, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (IOException e) {
            Files.move(tmp, out, StandardCopyOption.REPLACE_EXISTING);
        }
        return Files.size(out);
    }

    private static void transfer(InputStream in, OutputStream out, byte[] buf) throws IOException {
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }
}
