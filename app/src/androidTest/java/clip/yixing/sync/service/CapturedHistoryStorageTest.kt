package clip.yixing.sync.service

import android.content.Context
import android.content.SharedPreferences
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONException
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

class CapturedHistoryStorageTest {
    private lateinit var prefs: SharedPreferences
    private lateinit var context: Context
    private lateinit var name: String

    @Before
    fun setUp() {
        context = InstrumentationRegistry.getInstrumentation().targetContext
        name = "history_test_${java.util.UUID.randomUUID()}"
        prefs = context.getSharedPreferences(name, Context.MODE_PRIVATE)
    }

    @After
    fun tearDown() {
        context.deleteSharedPreferences(name)
    }

    @Test
    fun editedRecordRetainsIdentityThroughDiskRoundTrip() {
        val original = CapturedClip("original", 10, isFavorite = true, sourceDevice = "PC")
        val edited = original.copy(text = "edited", time = 20)
        val storage = CapturedHistoryStorage(prefs)
        storage.read()
        storage.write(listOf(edited))
        assertEquals(listOf(edited), CapturedHistoryStorage(prefs).read())
    }

    @Test
    fun clearedRemoteMessagesStayDeletedAfterDiskRoundTrip() {
        fun open(): CapturedHistoryStore {
            val storage = CapturedHistoryStorage(prefs)
            return CapturedHistoryStore(MutableStateFlow(emptyList()), storage::read, storage::write,
                { 50 }, storage::readRemoteKeys)
        }
        val message = CapturedClip("test", 7, sourceDevice = "PC", isManual = true, remoteKey = "server:7")
        val store = open()
        assertTrue(store.mergeRemote(listOf(message)))
        assertEquals(listOf(message), CapturedHistoryStorage(prefs).read())
        store.clear(keepFavorites = false)
        assertFalse(open().mergeRemote(listOf(message)))
        assertTrue(CapturedHistoryStorage(prefs).read().isEmpty())
    }

    @Test
    fun legacyHistoryMigratesWithoutChangingItsIdentity() {
        val raw = """[{"t":"legacy","m":42,"fav":true}]"""
        assertTrue(prefs.edit().putString("clips", raw).commit())
        val storage = CapturedHistoryStorage(prefs)
        val clips = storage.read()
        assertEquals("42-${"legacy".hashCode()}", clips.single().id)
        assertNull(clips.single().imageRef)
        storage.write(clips)
        assertEquals(clips, CapturedHistoryStorage(prefs).read())
    }

    @Test
    fun damagedPrimaryRecoversPreviousSnapshotAndPreservesRawInput() {
        val old = CapturedClip("old", 1)
        val storage = CapturedHistoryStorage(prefs)
        storage.read()
        storage.write(listOf(old))
        storage.write(listOf(CapturedClip("fresh", 2), old))
        val damaged = "[{broken"
        assertTrue(prefs.edit().putString("clips", damaged).commit())
        val recovered = CapturedHistoryStorage(prefs)
        assertEquals(listOf(old), recovered.read())
        assertEquals(damaged, prefs.getString("clips_corrupt", null))
        recovered.write(listOf(old))
        assertEquals(listOf(old), CapturedHistoryStorage(prefs).read())
    }

    @Test
    fun damagedRecordNeverLoadsAPartialListOrOverwritesPrimary() {
        val damaged = """[{"t":"valid","m":1},{"t":"broken"}]"""
        assertTrue(prefs.edit().putString("clips", damaged).commit())
        val storage = CapturedHistoryStorage(prefs)
        val state = MutableStateFlow<List<CapturedClip>>(emptyList())
        val store = CapturedHistoryStore(state, storage::read, storage::write, { 50 })
        assertThrows(JSONException::class.java) { store.update { listOf(CapturedClip("fresh", 2)) + it } }
        assertTrue(state.value.isEmpty())
        assertEquals(damaged, prefs.getString("clips", null))
    }

    @Test
    fun backgroundRestartPreservesExistingHistoryOnFirstCapture() {
        val old = CapturedClip("old", 1)
        CapturedHistoryStorage(prefs).write(listOf(old))
        val storageAfterRestart = CapturedHistoryStorage(prefs)
        val state = MutableStateFlow<List<CapturedClip>>(emptyList())
        val store = CapturedHistoryStore(state, storageAfterRestart::read, storageAfterRestart::write, { 50 })
        val fresh = CapturedClip("fresh", 2)
        store.update { listOf(fresh) + it }
        assertEquals(listOf(fresh, old), CapturedHistoryStorage(prefs).read())
    }

    @Test
    fun sameMillisecondImagesSurviveSerialization() {
        val clips = (1..5).map { CapturedClip("[图片]", 1, imageRef = "img_$it", isManual = true) }
        val encoded = CapturedClipJson.encode(clips).toString()
        assertEquals(clips, CapturedClipJson.decode(JSONArray(encoded)))
        assertEquals(5, CapturedClipJson.decode(JSONArray(encoded)).map { it.id }.toSet().size)
    }
}
