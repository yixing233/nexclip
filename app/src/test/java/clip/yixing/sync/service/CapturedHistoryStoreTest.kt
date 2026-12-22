package clip.yixing.sync.service

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.*
import org.junit.Test

class CapturedHistoryStoreTest {
    private class Fixture(initial: List<CapturedClip> = emptyList(), var limit: Int = 10_000) {
        val state = MutableStateFlow<List<CapturedClip>>(emptyList())
        var disk = initial
        var reads = 0
        val writes = mutableListOf<List<CapturedClip>>()
        val store = CapturedHistoryStore(state, { reads++; disk }, { clips, _ ->
            writes.add(clips)
            disk = clips
        }, { limit })
    }

    @Test
    fun backgroundCaptureLoadsHistoryBeforeFirstWrite() {
        val old = CapturedClip("old", 1)
        val fresh = CapturedClip("new", 2)
        val fixture = Fixture(listOf(old))
        fixture.store.update { listOf(fresh) + it }
        assertEquals(listOf(fresh, old), fixture.disk)
        assertEquals(fixture.disk, fixture.state.value)
    }

    @Test
    fun activityRecreationDoesNotReloadStaleDiskSnapshot() {
        val fixture = Fixture()
        val fresh = CapturedClip("new", 2)
        fixture.store.update { listOf(fresh) + it }
        fixture.disk = emptyList() // Simulate an asynchronous save still waiting in the queue.
        fixture.store.load()
        assertEquals(listOf(fresh), fixture.state.value)
        assertEquals(1, fixture.reads)
    }

    @Test
    fun concurrentCapturesPreserveEveryRecordAndSnapshotOrder() {
        val fixture = Fixture()
        val executor = Executors.newFixedThreadPool(8)
        val start = CountDownLatch(1)
        try {
            val tasks = (1..500).map { time -> executor.submit {
                assertTrue(start.await(5, TimeUnit.SECONDS))
                val clip = CapturedClip("record $time", time.toLong())
                fixture.store.update { listOf(clip) + it }
            } }
            start.countDown()
            tasks.forEach { it.get(10, TimeUnit.SECONDS) }
            assertEquals(500, fixture.state.value.size)
            assertEquals((1..500).toList(), fixture.writes.map { it.size })
            assertEquals(fixture.state.value, fixture.disk)
            assertEquals(1, fixture.reads)
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun failedLoadNeverWritesAnEmptyHistoryAndCanBeRetried() {
        var broken = true
        var writes = 0
        val old = CapturedClip("old", 1)
        val state = MutableStateFlow<List<CapturedClip>>(emptyList())
        val store = CapturedHistoryStore(state, {
            check(!broken) { "corrupt input" }
            listOf(old)
        }, { _, _ -> writes++ }, { 50 })
        assertThrows(IllegalStateException::class.java) { store.update { emptyList() } }
        assertEquals(0, writes)
        broken = false
        store.update { listOf(CapturedClip("new", 2)) + it }
        assertEquals(2, state.value.size)
        assertTrue(old in state.value)
    }

    @Test
    fun retentionSortsBeforeTrimmingAndKeepsFavorites() {
        val old = CapturedClip("old", 1)
        val favorite = CapturedClip("favorite", 0, isFavorite = true)
        val newest = CapturedClip("newest", 3)
        val middle = CapturedClip("middle", 2, isManual = true)
        val fixture = Fixture(limit = 2)
        fixture.store.update { listOf(old, favorite, newest, middle) }
        assertEquals(listOf(newest, middle, favorite), fixture.disk)
    }

    @Test
    fun staleSelectionDeletesByIdentityAfterNewCapture() {
        val target = CapturedClip("target", 1)
        val fresh = CapturedClip("fresh", 2)
        val fixture = Fixture(listOf(target))
        fixture.store.update { listOf(fresh) + it }
        val removed = fixture.store.remove(setOf(target.id))
        assertEquals(listOf(target), removed)
        assertEquals(listOf(fresh), fixture.disk)
    }

    @Test
    fun undoClearPreservesNewArrivalsAndEditsToRetainedFavorites() {
        val old = CapturedClip("old", 1)
        val favorite = CapturedClip("favorite", 2, isFavorite = true)
        val fixture = Fixture(listOf(favorite, old))
        val removed = fixture.store.clear(keepFavorites = true)
        val updated = favorite.copy(text = "edited")
        val fresh = CapturedClip("fresh", 3)
        fixture.store.update { listOf(fresh, updated) }
        fixture.store.restore(removed)
        assertEquals(listOf(fresh, updated, old), fixture.disk)
        fixture.store.restore(removed)
        assertEquals(3, fixture.disk.size)
    }

    @Test
    fun undoBulkDeleteKeepsRecordsReceivedWhileSnackbarWasVisible() {
        val first = CapturedClip("first", 1)
        val second = CapturedClip("second", 2)
        val fixture = Fixture(listOf(second, first))
        val removed = fixture.store.remove(setOf(first.id, second.id))
        val fresh = CapturedClip("fresh", 3)
        fixture.store.update { listOf(fresh) }
        fixture.store.restore(removed)
        assertEquals(listOf(fresh, second, first), fixture.disk)
    }

    @Test
    fun sameMillisecondImagesAndHashCollisionTextsHaveDistinctIds() {
        val images = (1..100).map { CapturedClip("[图片]", 1, imageRef = "image_$it") }
        val collisionA = CapturedClip("Aa", 1)
        val collisionB = CapturedClip("BB", 1)
        assertEquals(collisionA.text.hashCode(), collisionB.text.hashCode())
        val fixture = Fixture()
        fixture.store.update { images + collisionA + collisionB }
        assertEquals(102, fixture.disk.size)
        assertEquals(102, fixture.disk.map { it.id }.toSet().size)
    }
}
