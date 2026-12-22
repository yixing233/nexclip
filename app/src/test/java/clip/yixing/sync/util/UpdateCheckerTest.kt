package clip.yixing.sync.util

import org.junit.Assert.*
import org.junit.Test

class UpdateCheckerTest {
    private val manifest = javaClass.getResourceAsStream("/stable-android-test.json")!!.bufferedReader().use { it.readText() }

    @Test fun signedReleaseUsesPackageVersionAndOfficialUrls() {
        val update = UpdateChecker.parseRelease(manifest, "20261112.01", 12, true)
        assertTrue(update.hasUpdate)
        assertEquals(13L, update.versionCode)
        assertTrue(update.downloadUrl!!.startsWith("https://update.157342.xyz/releases/"))
        assertFalse(UpdateChecker.parseRelease(manifest, "20261112.01", 13, true).hasUpdate)
        val newer = UpdateChecker.parseRelease(manifest, "20261215.01", 14, false)
        assertFalse(newer.hasUpdate)
        assertTrue(newer.downloadUrl!!.startsWith("https://github.com/"))
    }

    @Test fun rejectsModifiedOrUnsignedData() {
        for (value in listOf("{}", org.json.JSONObject(manifest).put("payload", "e30=").toString())) {
            assertTrue(runCatching { UpdateChecker.parseRelease(value, "1", 1, true) }.isFailure)
        }
    }
}
