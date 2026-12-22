package clip.yixing.sync.util

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ClipPrivacyTest {
    @Test
    fun enabledBlocksOnlyPositiveSensitiveOrPasswordFlags() {
        assertTrue(hasSensitiveFlag(true) { it == "android.content.extra.IS_SENSITIVE" })
        assertTrue(hasSensitiveFlag(true) { it == "android.content.extra.IS_PASSWORD" })
        assertFalse(hasSensitiveFlag(true) { it == "android.content.extra.IS_REMOTE_DEVICE" })
        assertFalse(hasSensitiveFlag(true) { false })
        assertFalse(hasSensitiveFlag(false) { error("Disabled filter should not read extras") })
    }
}
