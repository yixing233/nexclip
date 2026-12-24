package clip.yixing.sync.service

import org.json.JSONArray
import org.json.JSONObject

internal object CapturedClipJson {
    fun encode(clips: List<CapturedClip>): JSONArray = JSONArray().apply {
        clips.forEach { clip ->
            put(JSONObject().apply {
                put("id", clip.id)
                put("t", clip.text)
                put("m", clip.time)
                put("fav", clip.isFavorite)
                put("img", clip.imageRef)
                put("imageHash", clip.imageHash)
                put("src", clip.sourceDevice)
                put("pkg", clip.sourcePackage)
                put("app", clip.sourceApp)
                put("man", clip.isManual)
                put("remote", clip.remoteKey)
            })
        }
    }

    fun decode(array: JSONArray): List<CapturedClip> = List(array.length()) { index ->
        val item = array.getJSONObject(index)
        val text = item.getString("t")
        val time = item.getLong("m")
        CapturedClip(
            text = text,
            time = time,
            isFavorite = item.optBoolean("fav", false),
            imageRef = item.optionalString("img"),
            imageHash = item.optionalString("imageHash"),
            sourceDevice = item.optionalString("src"),
            sourcePackage = item.optionalString("pkg"),
            sourceApp = item.optionalString("app"),
            isManual = item.optBoolean("man", false),
            remoteKey = item.optionalString("remote"),
            // Old installations used this identity; migrate without changing their record IDs.
            id = item.optionalString("id") ?: "$time-${text.hashCode()}",
        )
    }

    private fun JSONObject.optionalString(key: String): String? =
        if (isNull(key)) null else optString(key).takeIf { it.isNotBlank() }
}
