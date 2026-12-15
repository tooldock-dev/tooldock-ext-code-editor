package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import java.nio.file.Path;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class TestRunnerTest {
    @TempDir Path dir;

    @Test
    void 依異動找對應的JUnit測試() throws Exception {
        Path main = TestProjects.write(dir.resolve("src/main/java/com/x/Foo.java"), "");
        Path bar = TestProjects.write(dir.resolve("src/main/java/com/x/Bar.java"), "");
        TestProjects.write(dir.resolve("src/test/java/com/x/FooTest.java"), "");
        TestProjects.write(dir.resolve("src/test/java/com/x/FooTests.java"), "");
        Path t = TestProjects.write(dir.resolve("src/test/java/com/y/OtherTest.java"), "");
        assertEquals(Set.of("com.x.FooTest", "com.x.FooTests", "com.y.OtherTest"),
                TestRunner.testsFor(dir, List.of(main, bar), List.of(t)));
    }
}
