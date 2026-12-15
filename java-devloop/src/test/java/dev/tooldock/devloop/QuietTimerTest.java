package dev.tooldock.devloop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import org.junit.jupiter.api.Test;

class QuietTimerTest {
    @Test
    void 三十秒內有新異動就重新計時() {
        QuietTimer t = new QuietTimer(30_000);
        assertFalse(t.elapsed(1_000_000), "沒有異動不觸發");
        assertEquals(-1, t.remaining(0));
        t.touch(0);
        assertFalse(t.elapsed(29_999));
        t.touch(20_000);                       // 第 20 秒又存檔
        assertFalse(t.elapsed(30_000), "重新計時");
        assertEquals(20_000, t.remaining(30_000));
        assertTrue(t.elapsed(50_000));
        t.reset();
        assertFalse(t.elapsed(100_000), "重啟後歸零");
    }
}
