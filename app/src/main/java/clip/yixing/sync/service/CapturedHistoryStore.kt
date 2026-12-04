package clip.yixing.sync.service

import kotlinx.coroutines.flow.MutableStateFlow

/** Serializes initialization and every read/modify/write operation across capture sources. */
internal class CapturedHistoryStore(
    private val state: MutableStateFlow<List<CapturedClip>>,
    private val read: () -> List<CapturedClip>,
    private val write: (List<CapturedClip>) -> Unit,
    private val historyLimit: () -> Int,
) {
    private var initialized = false

    @Synchronized
    fun load() {
        if (initialized) return
        // A read failure must leave initialization incomplete and must never become an empty save.
        state.value = read().sortedByDescending { it.time }
        initialized = true
    }

    @Synchronized
    fun update(transform: (List<CapturedClip>) -> List<CapturedClip>) {
        load()
        val sorted = transform(state.value).distinctBy { it.id }.sortedByDescending { it.time }
        var remaining = historyLimit().coerceAtLeast(0)
        val next = sorted.filter { it.isFavorite || remaining-- > 0 }
        // Enqueue in the same critical section as the mutation, preserving snapshot order.
        write(next)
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
