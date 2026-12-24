package clip.yixing.sync.service

/** Android and Shizuku can report the same ClipData at different times. */
internal class CopyEventGate {
    private var lastKey: String? = null
    private var lastStamp = 0L
    private var lastSeen = 0L
    private var internalKey: String? = null
    private var internalAt = 0L

    @Synchronized fun internal(key: String, now: Long) {
        internalKey = key
        internalAt = now
        lastKey = null
    }

    @Synchronized fun accept(key: String, stamp: Long, now: Long): Boolean {
        // Fallback for ROMs that strip our internal marker.
        if (key == internalKey && now - internalAt < 800L) return false
        if (key == lastKey) {
            if (stamp > 0 && lastStamp > 0) {
                if (stamp == lastStamp) return false
            } else if (now - lastSeen < 800L) return false
        }
        lastKey = key
        lastStamp = stamp
        lastSeen = now
        return true
    }
}
