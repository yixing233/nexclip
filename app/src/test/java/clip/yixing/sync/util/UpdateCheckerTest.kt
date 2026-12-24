package clip.yixing.sync.util

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class UpdateCheckerTest {
    private val manifest = javaClass.getResourceAsStream("/stable-android-test.json")!!.bufferedReader().use { it.readText() }

    private fun release(version: String, code: Any) = JSONObject()
        .put("platform", "android").put("version", version).put("versionCode", code)
        .put("filename", "NexClip_v${version}_Android.apk")
        .put("sha256", "a".repeat(64)).put("size", 123).put("body", "Latest")

    @Test fun versionCodeControlsMigrationAndRejectsStaleReleases() {
        fun check(version: String, code: Int, current: String = "20261222.02") =
            UpdateChecker.readVerifiedRelease(release(version, code), current, 15, true)
        val next = check("1.0.0", 16)
        assertTrue(next.hasUpdate)
        assertTrue(next.downloadUrl!!.endsWith("/NexClip_v1.0.0_Android.apk"))
        assertTrue(next.releaseUrl.endsWith("/tag/v1.0.0"))
        assertFalse(check("1.0.0", 15).hasUpdate)
        assertFalse(check("1.1.0", 14, "1.0.0").hasUpdate)
        assertFalse(check("20261222.02", 14, "1.0.0").hasUpdate)
        assertTrue(check("1.0.10", 16, "1.0.9").hasUpdate)
    }

    @Test fun stableVersionsAndCodesAreStrict() {
        val invalid = listOf("1.0", "01.0.0", "1.0.0-rc.1", "1.0.0.0", "v1.0.0", "../1.0.0", "20261222.1")
            .map { release(it, 16) } + listOf(0, -1, "16", 16.5, 2147483648L).map { release("1.0.0", it) } +
            release("1.0.0", 16).put("filename", "NexClip_v1.0.1_Android.apk")
        for (entry in invalid) {
            assertTrue(entry.toString(), runCatching {
                UpdateChecker.readVerifiedRelease(entry, "20261222.02", 15, true)
            }.isFailure)
        }
    }

    @Test fun mixedHistoryUsesNumericOrderAcrossTheBridge() {
        val history = org.json.JSONArray()
        for (name in listOf("1.0.2", "20261222.02", "1.0.10", "1.0.0", "20261224.01", "1.0.2", "1.0.12", "2.0.7.3")) {
            history.put(release(name, 1))
        }
        val entry = release("1.0.11", 20).put("history", history)
        fun notes(current: String) = UpdateChecker.pendingNotes(entry, current, "1.0.11").map { it.version }
        assertEquals(listOf("1.0.11", "1.0.10", "1.0.2", "1.0.0", "20261224.01"), notes("20261222.02"))
        assertEquals(listOf("1.0.11", "1.0.10"), notes("1.0.2"))
        assertEquals(listOf("20261224.01"), UpdateChecker.pendingNotes(entry, "20261222.02", "20261224.01").map { it.version })
    }

    @Test fun signedManifestMirrorsPreferV2AndOnlyFallbackBeforeMigration() {
        val calls = mutableListOf<String>()
        val result = UpdateChecker.lookup("20261112.01", 12, true) { url ->
            calls.add(url)
            if (calls.size == 1) "{}" else manifest
        }
        assertTrue(result.getOrThrow().hasUpdate)
        assertEquals(listOf("https://update.157342.xyz/releases/stable-android-v2.json",
            "https://nexclip.157342.xyz/releases/stable-android-v2.json"), calls)
        fun missing(current: String) = UpdateChecker.lookup(current, 12, true) { url ->
            if (url.endsWith("-v2.json")) null else manifest
        }
        assertTrue(missing("20261112.01").isSuccess)
        assertTrue(missing("1.0.0").isFailure)
        assertTrue(UpdateChecker.lookup("20261112.01", 12, true) { url ->
            if (url.endsWith("stable-android.json")) manifest else if (url.contains("update.")) "{}" else null
        }.isFailure)
    }

    @Test fun signedReleaseUsesPackageVersionAndOfficialUrls() {
        val update = UpdateChecker.parseRelease(manifest, "20261112.01", 12, true)
        assertTrue(update.hasUpdate)
        assertEquals(13L, update.versionCode)
        assertEquals(listOf(update.latestVersion), update.releaseNotes.map { it.version })
        assertTrue(update.downloadUrl!!.startsWith("https://update.157342.xyz/releases/"))
        assertFalse(UpdateChecker.parseRelease(manifest, "20261112.01", 13, true).hasUpdate)
        val newer = UpdateChecker.parseRelease(manifest, "20261215.01", 14, false)
        assertFalse(newer.hasUpdate)
        assertTrue(newer.downloadUrl!!.startsWith("https://github.com/"))
    }

    @Test fun missedVersionsAreOrderedAndIsolatedFromOtherPlatforms() {
        val release = org.json.JSONObject("""{
            "body":"# NexClip Android v20261222.02\n\nLatest",
            "history":[
              {"version":"20261005.01","body":"## Windows\nOther\n## Android\nEarlier\n## Server\nOther"},
              {"version":"20261222.01","body":"Recent"},
              {"version":"20261005.01","body":"Duplicate"},
              {"version":"20261222.02","body":"Duplicate latest"},
              {"version":"20260921.01","body":"Installed"},
              {"version":"20260915.02","body":"Older"},
              {"version":"20261223.01","body":"Future"},
              {"version":"2.0.7.3","body":"Windows"},
              {"version":"20261204.01","body":null}, null
            ]
        }""")
        val expected = listOf(
            VersionNotes("20261222.02", "Latest"),
            VersionNotes("20261222.01", "Recent"),
            VersionNotes("20261005.01", "Earlier")
        )
        assertEquals(expected, UpdateChecker.pendingNotes(release, "v20260921.01", "20261222.02"))
        assertEquals(expected.take(1), UpdateChecker.pendingNotes(release, "20261222.01", "20261222.02"))
    }

    @Test fun rejectsModifiedOrUnsignedData() {
        for (value in listOf("{}", org.json.JSONObject(manifest).put("payload", "e30=").toString())) {
            assertTrue(runCatching { UpdateChecker.parseRelease(value, "1", 1, true) }.isFailure)
        }
    }
}
