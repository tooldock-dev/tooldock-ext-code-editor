package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.OutputStream;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.List;
import java.util.jar.Attributes;
import java.util.jar.JarOutputStream;
import java.util.jar.Manifest;
import java.util.zip.CRC32;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class JarPackagerTest {
    @TempDir Path dir;

    @Test
    void thin_含目錄entry_可以載入資源() throws Exception {
        Path classes = dir.resolve("classes");
        TestProjects.write(classes.resolve("com/x/a.txt"), "hello");
        Path jar = dir.resolve("app.jar");
        long size = JarPackager.packThin(classes, jar);
        assertEquals(Files.size(jar), size);
        assertFalse(Files.exists(dir.resolve("app.jar.tmp")));
        try (ZipFile z = new ZipFile(jar.toFile())) {
            assertNotNull(z.getEntry("com/"), "Spring 元件掃描需要目錄 entry");
            assertNotNull(z.getEntry("com/x/"));
            assertNotNull(z.getEntry("META-INF/MANIFEST.MF"));
        }
        try (URLClassLoader cl = new URLClassLoader(new URL[] {jar.toUri().toURL()}, null)) {
            assertEquals(1, Collections.list(cl.getResources("com/x/")).size());
            assertEquals("hello", new String(cl.getResourceAsStream("com/x/a.txt").readAllBytes()));
        }
    }

    @Test
    void boot_只換BOOT_INF_classes_巢狀jar維持STORED() throws Exception {
        Path base = dir.resolve("base.jar");
        byte[] lib = new byte[200_000];
        new java.util.Random(1).nextBytes(lib);
        Manifest mf = new Manifest();
        mf.getMainAttributes().put(Attributes.Name.MANIFEST_VERSION, "1.0");
        mf.getMainAttributes().putValue("Start-Class", "app.Main");
        try (OutputStream os = Files.newOutputStream(base); JarOutputStream jos = new JarOutputStream(os, mf)) {
            ZipEntry e = new ZipEntry("BOOT-INF/lib/lib.jar");
            e.setMethod(ZipEntry.STORED);
            e.setSize(lib.length);
            CRC32 crc = new CRC32();
            crc.update(lib);
            e.setCrc(crc.getValue());
            jos.putNextEntry(e);
            jos.write(lib);
            jos.closeEntry();
            jos.putNextEntry(new ZipEntry("BOOT-INF/classes/"));
            jos.closeEntry();
            jos.putNextEntry(new ZipEntry("BOOT-INF/classes/old.txt"));
            jos.write("old".getBytes());
            jos.closeEntry();
        }
        Path classes = dir.resolve("classes");
        TestProjects.write(classes.resolve("app/new.txt"), "new");
        Path out = dir.resolve("app.jar");
        JarPackager.packBoot(base, classes, out);
        try (ZipFile z = new ZipFile(out.toFile())) {
            ZipEntry l = z.getEntry("BOOT-INF/lib/lib.jar");
            assertEquals(ZipEntry.STORED, l.getMethod(), "Spring Boot 要求巢狀 jar 不壓縮");
            assertTrue(java.util.Arrays.equals(lib, z.getInputStream(l).readAllBytes()));
            assertEquals(null, z.getEntry("BOOT-INF/classes/old.txt"), "舊的 classes 不保留");
            assertNotNull(z.getEntry("BOOT-INF/classes/app/"));
            assertEquals("new", new String(z.getInputStream(z.getEntry("BOOT-INF/classes/app/new.txt")).readAllBytes()));
            assertEquals(List.of(), Collections.list(z.entries()).stream().map(ZipEntry::getName).filter(n -> Collections.frequency(Collections.list(z.entries()).stream().map(ZipEntry::getName).toList(), n) > 1).toList(), "不能有重複 entry");
        }
        assertEquals("app.Main", JarPackager.mainAttributes(out).getValue("Start-Class"));
    }
}
