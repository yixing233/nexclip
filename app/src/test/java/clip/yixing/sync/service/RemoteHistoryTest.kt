package clip.yixing.sync.service

import clip.yixing.sync.data.ClipboardEntry
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.*
import org.junit.Test

class RemoteHistoryTest {
    @Test fun repeatedImageWithNewServerPathKeepsOneFavorite() {
        val old = entry(1).copy(type = "Image", imageRef = "old.png", contentHash = "abc").remote()
            .copy(time = 1, isFavorite = true)
        val newer = entry(2).copy(type = "Image", imageRef = "new.png", contentHash = "abc").remote()
        val result = mergeRemoteClips(listOf(old), listOf(newer)).single()
        assertEquals(old.id, result.id)
        assertTrue(result.isFavorite)
        assertEquals("new.png", result.imageRef)
        assertEquals("server:2", result.remoteKey)
    }

    private fun entry(id: Long, text: String = "row $id") =
        ClipboardEntry(id, "Text", text, null, "pc", "PC", "2026-01-01T00:00:00.123Z")

    private fun ClipboardEntry.remote() = toRemoteClip("server", "phone", live = false)!!

    @Test
    fun paginationMatchesDesktopBoundsAndStopsAtAKnownOrShortPage() {
        fun offsets(initial: Boolean, missing: Boolean, size: Int = 100): List<Int> {
            val requests = mutableListOf<Int>()
            backfillHistory(initial, { offset, limit ->
                requests.add(offset)
                assertEquals(100, limit)
                List(size) { entry(it + 1L) } to 999
            }) { missing }
            return requests
        }
        assertEquals(listOf(0, 100, 200, 300, 400, 500), offsets(true, false))
        assertEquals(listOf(0, 100, 200), offsets(false, true))
        assertEquals(listOf(0), offsets(false, false))
        assertEquals(listOf(0), offsets(true, true, 2))
        assertEquals(listOf(0), offsets(true, true, 0))
    }

    @Test
    fun ignoresSelfEmptyAndInvalidRecordsAndKeepsImageReferencesAndServerTime() {
        val item = entry(3)
        assertNull(item.toRemoteClip("server", "PC", false))
        assertNull(entry(0).toRemoteClip("server", "phone", false))
        assertNull(entry(4, " ").toRemoteClip("server", "phone", false))
        assertNull(item.copy(type = "Image").toRemoteClip("server", "phone", false))
        val image = item.copy(type = "Image", text = null, imageRef = "ref").remote()
        assertEquals("ref", image.imageRef)
        assertEquals("PC", image.sourceDevice)
        assertEquals(1767225600123L, image.time)
        assertEquals(0L, item.copy(createdAt = "invalid").remote().time)
    }

    private class Fixture {
        var disk = emptyList<CapturedClip>()
        var keys = emptySet<String>()
        var writes = 0
        fun store() = CapturedHistoryStore(MutableStateFlow(emptyList()), { disk }, { clips, seen ->
            writes++
            disk = clips
            keys = seen
        }, { 50 }, { keys })
    }

    @Test
    fun fillsHolesBelowLivePushOnceWithoutUndoingEditsOrRestoringClearedMessages() {
        val fixture = Fixture()
        val store = fixture.store()
        val pushed = entry(3).toRemoteClip("server", "phone", true)!!
        store.mergeRemote(listOf(pushed))
        store.update { listOf(pushed.copy(text = "edited", isFavorite = true)) }
        val page = listOf(entry(3), entry(2, "same").copy(isManual = true),
            entry(1, "same").copy(isManual = true)).map { it.remote() }
        assertTrue(store.mergeRemote(page + page))
        assertEquals(3, fixture.disk.size)
        assertEquals("edited", fixture.disk.first().text)
        assertEquals(2, fixture.disk.count { it.isManual })
        val before = fixture.writes
        assertFalse(store.mergeRemote(page))
        assertEquals(before, fixture.writes)
        store.remove(setOf(fixture.disk.last().id))
        store.clear(keepFavorites = true)
        assertFalse(fixture.store().mergeRemote(page))
        assertEquals("edited", fixture.disk.single().text)
        assertTrue(fixture.store().mergeRemote(listOf(entry(3).toRemoteClip("other", "phone", false)!!)))
    }

    @Test
    fun olderCopiesDoNotOverwriteLocalAttributionOrMoveOldContentToTheFront() {
        val local = CapturedClip("same", Long.MAX_VALUE, isFavorite = true, sourcePackage = "app")
        val ordinary = entry(2, "same").remote()
        val manual = entry(3, "same").copy(isManual = true).remote()
        val merged = mergeRemoteClips(listOf(local), listOf(ordinary, manual))
        assertEquals(listOf(local, manual), merged)
        val older = local.copy(time = 1)
        val refreshed = mergeRemoteClips(listOf(older), listOf(ordinary)).single()
        assertEquals(local.id, refreshed.id)
        assertTrue(refreshed.isFavorite)
        assertNull(refreshed.sourcePackage)
        val legacy = manual.copy(remoteKey = null)
        assertEquals(manual, mergeRemoteClips(listOf(legacy), listOf(manual)).single())
    }
}
