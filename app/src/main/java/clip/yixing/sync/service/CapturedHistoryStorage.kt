package clip.yixing.sync.service

import android.content.SharedPreferences
import android.util.Log
import org.json.JSONArray

/** Keeps the existing preferences format and a previous valid snapshot for read recovery. */
internal class CapturedHistoryStorage(private val prefs: SharedPreferences) {
    private var lastGoodRaw: String? = null

    fun read(): List<CapturedClip> {
        val raw = prefs.getString("clips", null) ?: return emptyList()
        try {
            return CapturedClipJson.decode(JSONArray(raw)).also { lastGoodRaw = raw }
        } catch (error: Exception) {
            Log.e("NexClip-History", "History decode failed; trying previous snapshot", error)
            // Preserve the damaged input before any subsequent capture writes a new snapshot.
            check(prefs.edit().putString("clips_corrupt", raw).commit()) {
                "Failed to preserve damaged clipboard history"
            }
            val backup = prefs.getString("clips_backup", null) ?: throw error
            return CapturedClipJson.decode(JSONArray(backup)).also { lastGoodRaw = backup }
        }
    }

    fun readRemoteKeys(): Set<String> = prefs.getStringSet("remote_keys", null).orEmpty()

    fun write(clips: List<CapturedClip>, keys: Set<String> = emptySet()) {
        val raw = CapturedClipJson.encode(clips).toString()
        val editor = prefs.edit().putString("clips", raw).putStringSet("remote_keys", keys)
        lastGoodRaw?.let { editor.putString("clips_backup", it) }
        // Runs on the persistence executor. Completion now means the file has been committed.
        check(editor.commit()) { "Failed to persist clipboard history" }
        lastGoodRaw = raw
    }
}
