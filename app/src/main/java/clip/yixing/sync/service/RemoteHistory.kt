package clip.yixing.sync.service

import clip.yixing.sync.data.ClipboardEntry
import java.time.Instant

private const val PAGE_SIZE = 100
private const val INITIAL_PAGES = 6
private const val RECONNECT_PAGES = 3
internal const val REMOTE_WINDOW = PAGE_SIZE * INITIAL_PAGES

/** Page offsets follow the server's descending ID order. A newer push can leave holes below it. */
internal fun backfillHistory(
    initial: Boolean,
    fetch: (offset: Int, limit: Int) -> Pair<List<ClipboardEntry>, Int>,
    merge: (List<ClipboardEntry>) -> Boolean,
) {
    repeat(if (initial) INITIAL_PAGES else RECONNECT_PAGES) { page ->
        val (entries, _) = fetch(page * PAGE_SIZE, PAGE_SIZE)
        if (entries.isEmpty()) return
        val missing = merge(entries)
        if (entries.size < PAGE_SIZE || (!initial && !missing)) return
    }
}

internal fun ClipboardEntry.toRemoteClip(server: String, localDevice: String, live: Boolean): CapturedClip? {
    if (deviceId.equals(localDevice, ignoreCase = true) || (!live && id <= 0)) return null
    val image = imageRef?.takeIf { it.isNotBlank() }
    val body = when {
        image != null -> "[图片]"
        isImage || text.isNullOrBlank() -> return null
        else -> text
    }
    val timestamp = if (live) System.currentTimeMillis() else {
        // Invalid server dates must not move old content to the top of the list.
        runCatching { Instant.parse(createdAt).toEpochMilli() }.getOrDefault(0L)
    }
    return CapturedClip(
        text = body,
        time = timestamp,
        imageRef = image,
        imageHash = contentHash?.takeIf { image != null && it.isNotBlank() }?.lowercase(),
        sourceDevice = deviceName?.takeIf { it.isNotBlank() } ?: "其他设备",
        isManual = isManual,
        remoteKey = if (id > 0) "$server:$id" else null,
    )
}

private data class ClipContent(val image: Boolean, val value: String)
private fun CapturedClip.contentKey() = ClipContent(imageRef != null, imageHash ?: imageRef ?: text)

/** Ordinary copies collapse by content. Manual messages with different IDs stay distinct. */
internal fun mergeRemoteClips(current: List<CapturedClip>, incoming: List<CapturedClip>): List<CapturedClip> {
    val result = current.toMutableList()
    // Keep references to the original strings instead of copying large clipboard bodies.
    val ordinary = HashMap<ClipContent, Int>()
    val legacyMessages = HashMap<Pair<String?, ClipContent>, Int>()
    current.forEachIndexed { index, clip ->
        if (!clip.isManual) ordinary.putIfAbsent(clip.contentKey(), index)
        else if (clip.remoteKey == null) legacyMessages[clip.sourceDevice to clip.contentKey()] = index
    }
    for (clip in incoming) {
        val key = clip.contentKey()
        val index = if (clip.isManual) legacyMessages.remove(clip.sourceDevice to key)
            else ordinary[key] ?: clip.imageRef?.let { ordinary[ClipContent(true, it)] }
        if (index == null) {
            if (!clip.isManual) ordinary[key] = result.size
            result.add(clip)
            continue
        }
        val existing = result[index]
        if (!clip.isManual) ordinary[key] = index
        if (clip.isManual || existing.time >= clip.time) {
            // Preserve local edits, attribution and ordering when reconciling pre-upgrade history.
            if (existing.remoteKey == null && existing.sourceDevice == clip.sourceDevice) {
                result[index] = existing.copy(remoteKey = clip.remoteKey)
            }
        } else {
            result[index] = clip.copy(id = existing.id, isFavorite = existing.isFavorite)
        }
    }
    return result
}
