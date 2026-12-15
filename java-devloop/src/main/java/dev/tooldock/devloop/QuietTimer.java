package dev.tooldock.devloop;

/**
 * 防抖計時：每次異動 touch() 重新計時，最後一次異動後經過 quietMillis 才算「安靜」。
 * 時間由呼叫端傳入，方便測試。
 */
final class QuietTimer {
    private final long quietMillis;
    private long lastChange;
    private boolean armed;

    QuietTimer(long quietMillis) { this.quietMillis = quietMillis; }

    void touch(long now) { lastChange = now; armed = true; }

    void reset() { armed = false; }

    boolean armed() { return armed; }

    /** 已有異動且安靜時間已到。 */
    boolean elapsed(long now) { return armed && now - lastChange >= quietMillis; }

    /** 距離可以重啟還要多久；沒有異動時為 -1。 */
    long remaining(long now) { return armed ? Math.max(0, quietMillis - (now - lastChange)) : -1; }

    long sinceLastChange(long now) { return armed ? now - lastChange : -1; }
}
