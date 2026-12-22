package clip.yixing.sync.service

import kotlinx.coroutines.flow.MutableStateFlow

/** Serializes initialization and every read/modify/write operation across capture sources. */
internal class CapturedHistoryStore(
    private val state: MutableStateFlow<List<CapturedClip>>,
    private val read: () -> List<CapturedClip>,
    private val write: (List<CapturedClip>, Set<String>) -> Unit,
    private val historyLimit: () -> Int,
    private val readRemoteKeys: () -> Set<String> = { emptySet() },
) {
    private var initialized = false
    // Remember processed IDs even after a local edit, deletion, clear or retention trim.
    private var recentKeys = emptySet<String>()

    @Synchronized
    fun load() {
        if (initialized) return
        // A read failure must leave initialization incomplete and must never become an empty save.
        val clips = read().sortedByDescending { it.time }
        recentKeys = readRemoteKeys()
        state.value = clips
        initialized = true
    }

    @Synchronized
    fun update(transform: (List<CapturedClip>) -> List<CapturedClip>) {
        load()
        commit(transform(state.value), recentKeys)
    }

    /** Pushes and backfill pages share the same lock, including the identity check. */
    @Synchronized
    fun mergeRemote(clips: List<CapturedClip>): Boolean {
        if (clips.isEmpty()) return false
        load()
        val current = state.value
        val known = current.mapNotNullTo(recentKeys.toMutableSet()) { it.remoteKey }
        val missing = clips.filter { it.remoteKey == null || known.add(it.remoteKey) }
        if (missing.isEmpty()) return false
        val server = missing.first().remoteKey?.substringBeforeLast(':')
        val keys = if (server == null) recentKeys else known.asSequence()
            .filter { it.startsWith("$server:") }
            .sortedByDescending { it.substringAfterLast(':').toLongOrNull() }
            .take(REMOTE_WINDOW).toSet()
        commit(mergeRemoteClips(current, missing), keys)
        return true
    }

    private fun commit(clips: List<CapturedClip>, keys: Set<String>) {
        val sorted = clips.distinctBy { it.id }.sortedByDescending { it.time }
        var remaining = historyLimit().coerceAtLeast(0)
        val next = sorted.filter { it.isFavorite || remaining-- > 0 }
        // Enqueue in the same critical section as the mutation, preserving snapshot order.
        write(next, keys)
        recentKeys = keys
        state.value = next
    }

    @Synchronized
    fun remove(ids: Set<String>): List<CapturedClip> {
        var removed = emptyList<CapturedClip>()
        update { current ->
            removed = current.filter { it.id in ids }
            current.filterNot { it.id in ids }
        }
        return removed
    }

    @Synchronized
    fun clear(keepFavorites: Boolean): List<CapturedClip> {
        var removed = emptyList<CapturedClip>()
        update { current ->
            removed = current.filter { !keepFavorites || !it.isFavorite }
            current.filter { keepFavorites && it.isFavorite }
        }
        return removed
    }

    fun restore(clips: List<CapturedClip>) {
        // Current versions win; undo must retain arrivals and edits since the deletion.
        update { current -> current + clips }
    }
}
