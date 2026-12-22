package clip.yixing.sync.service

import android.content.ClipData
import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import android.net.Uri
import android.os.PersistableBundle
import androidx.test.platform.app.InstrumentationRegistry
import clip.yixing.sync.util.SyncSettings
import clip.yixing.sync.util.shouldSkipCapture
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ClipPrivacyTest {
    @Test
    fun filterReadsRealClipDescriptionBeforeTextOrUriAccess() {
        val base = InstrumentationRegistry.getInstrumentation().targetContext
        val prefsName = "privacy_test_${java.util.UUID.randomUUID()}"
        val context = object : ContextWrapper(base) {
            override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences =
                base.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
        }
        try {
            val text = ClipData.newPlainText("test", "fixture")
            val uri = ClipData.newRawUri("test", Uri.parse("content://example.invalid/image"))
            text.description.extras = PersistableBundle().apply {
                putBoolean("android.content.extra.IS_SENSITIVE", true)
                putString("source_package", "test.app")
            }
            uri.description.extras = PersistableBundle().apply {
                putBoolean("android.content.extra.IS_PASSWORD", true)
            }
            SyncSettings.setIgnoreSensitive(context, false)
            assertFalse(text.shouldSkipCapture(context))
            SyncSettings.setIgnoreSensitive(context, true)
            assertTrue(text.shouldSkipCapture(context))
            assertTrue(uri.shouldSkipCapture(context))
            assertFalse(ClipData.newPlainText("test", "fixture").shouldSkipCapture(context))
        } finally {
            base.deleteSharedPreferences(prefsName)
        }
    }
}
