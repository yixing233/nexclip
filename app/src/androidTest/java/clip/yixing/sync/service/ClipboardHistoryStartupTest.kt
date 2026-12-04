package clip.yixing.sync.service

import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Test

/** Run in a fresh instrumentation process without starting an Activity. */
class ClipboardHistoryStartupTest {
    @Test
    fun applicationLoadsDiskHistoryBeforeBackgroundCapture() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val prefs = context.getSharedPreferences("captured_clips", Context.MODE_PRIVATE)
        val persisted = prefs.getString("clips", null)?.let {
            CapturedClipJson.decode(JSONArray(it)).sortedByDescending { clip -> clip.time }
        } ?: emptyList()
        // Host verification can supply a nonempty legacy fixture before launching this test.
        assertEquals(persisted, ClipboardMonitorService.captured.value)
        val settings = context.getSharedPreferences("sync_clipboard", Context.MODE_PRIVATE)
        val originalLimit = settings.getInt("max_history", 50)
        assertTrue(settings.edit().putInt("max_history", persisted.size + 10).commit())
        try {
            ClipboardMonitorService.addCaptured(
                context, "startup-check-${java.util.UUID.randomUUID()}", sourceApp = "Fixture",
            )
            val after = ClipboardMonitorService.captured.value
            assertEquals(persisted.size + 1, after.size)
            assertTrue(after.containsAll(persisted))
            assertTrue(ClipboardMonitorService.flushPendingPersist())
            assertEquals(after, CapturedClipJson.decode(JSONArray(prefs.getString("clips", null))))
            // Reopening a screen must not reconstruct IDs or replace current state from disk.
            ClipboardMonitorService.loadCaptured(context)
            assertEquals(after, ClipboardMonitorService.captured.value)
        } finally {
            ClipboardMonitorService.replaceAll(context, persisted)
            assertTrue(ClipboardMonitorService.flushPendingPersist())
            assertTrue(settings.edit().putInt("max_history", originalLimit).commit())
        }
    }
}
