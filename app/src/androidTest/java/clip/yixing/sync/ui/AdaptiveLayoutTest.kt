package clip.yixing.sync.ui

import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.unit.dp
import androidx.navigationevent.compose.LocalNavigationEventDispatcherOwner
import androidx.navigationevent.compose.rememberNavigationEventDispatcherOwner
import clip.yixing.sync.MainScreen
import clip.yixing.sync.service.CapturedClip
import clip.yixing.sync.service.ClipboardMonitorService
import clip.yixing.sync.ui.nav.LegacyOverlayBackHandler
import clip.yixing.sync.util.SyncSettings
import java.io.File
import org.junit.After
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import top.yukonga.miuix.kmp.basic.SnackbarHostState
import clip.yixing.sync.ui.theme.NexClipTheme

class AdaptiveLayoutTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val width = mutableStateOf(1200.dp)
    private var original = emptyList<CapturedClip>()
    private var autoUpdate = true
    private val first = CapturedClip("Pad sample alpha", 1796000000000L, id = "pad-alpha")
    private val second = CapturedClip("Pad sample beta", 1796000001000L, id = "pad-beta")

    @Before fun seed() {
        val context = compose.activity
        ClipboardMonitorService.loadCaptured(context)
        original = ClipboardMonitorService.captured.value
        autoUpdate = SyncSettings.autoCheckUpdate(context)
        SyncSettings.setAutoCheckUpdate(context, false)
        ClipboardMonitorService.replaceAll(context, listOf(first, second))
    }

    @After fun restore() {
        ClipboardMonitorService.replaceAll(compose.activity, original)
        SyncSettings.setAutoCheckUpdate(compose.activity, autoUpdate)
    }

    @Composable private fun Host(content: @Composable () -> Unit) {
        val owner = rememberNavigationEventDispatcherOwner(parent = null)
        CompositionLocalProvider(LocalNavigationEventDispatcherOwner provides owner) {
            NexClipTheme {
                Box(Modifier.width(width.value).fillMaxHeight()) { content() }
                if (android.os.Build.VERSION.SDK_INT < 33) LegacyOverlayBackHandler(owner.navigationEventDispatcher)
            }
        }
    }

    private fun back() = compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
    private fun screenshot(name: String) {
        val bitmap = compose.onRoot().captureToImage().asAndroidBitmap()
        File(compose.activity.getExternalFilesDir(null), "$name.png").outputStream().use {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    @Test fun recordsResizeKeepsSelectionAndEditingThenBackReturnsToList() {
        val restoration = StateRestorationTester(compose)
        restoration.setContent { Host {
            RecordsPage(24.dp, remember { SnackbarHostState() })
        } }
        compose.onNodeWithText("选择一条记录").assertIsDisplayed()
        compose.onNodeWithTag("record_pad-alpha").performClick()
        compose.onNodeWithTag("record_pad-alpha").assertIsSelected()
        compose.onNodeWithContentDescription("关闭详情").assertIsDisplayed()
        val list = compose.onNodeWithTag("list_pane").fetchSemanticsNode().boundsInRoot
        val detail = compose.onNodeWithTag("detail_pane").fetchSemanticsNode().boundsInRoot
        assertTrue(list.right <= detail.left)
        screenshot("pad-records")
        compose.onNodeWithTag("record_pad-beta").performClick()
        compose.onNodeWithTag("record_pad-beta").assertIsSelected()
        compose.onNode(hasContentDescription("更多操作") and hasAnyAncestor(hasTestTag("detail_pane"))).performClick()
        compose.onNodeWithText("编辑文本").performClick()
        compose.onNodeWithText("保存").assertIsDisplayed()
        restoration.emulateSavedInstanceStateRestore()
        compose.onNodeWithText("保存").assertIsDisplayed()
        compose.runOnIdle { width.value = 400.dp }
        compose.onNodeWithText("保存").assertIsDisplayed()
        compose.onNodeWithText("取消").performClick()
        compose.onNodeWithContentDescription("返回").assertIsDisplayed()
        screenshot("phone-record-detail")
        back()
        compose.onNodeWithTag("record_pad-beta").assertIsDisplayed()
        compose.runOnIdle { width.value = 1200.dp }
        compose.onNodeWithText("选择一条记录").assertIsDisplayed()
        compose.onNodeWithTag("record_pad-alpha").performTouchInput { longClick() }
        compose.onAllNodesWithText("已选择 1 项").onLast().assertIsDisplayed()
        back()
        compose.onNodeWithText("已选择 1 项").assertDoesNotExist()
    }

    @Test fun railAndSettingsRespondToWindowWidthWithoutLosingThePage() {
        compose.setContent { Host { MainScreen() } }
        compose.onNodeWithTag("navigation_rail").assertIsDisplayed()
        compose.onNodeWithTag("bottom_navigation").assertDoesNotExist()
        screenshot("pad-home")
        compose.onAllNodesWithText("设置").filter(hasClickAction()).onFirst().performClick()
        compose.onNodeWithText("基础与界面").performClick()
        compose.onNodeWithText("设备名称").assertIsDisplayed()
        compose.onNodeWithText("数据与存储").assertIsDisplayed()
        screenshot("pad-settings")
        compose.onAllNodesWithText("通知与隐私").filter(hasClickAction()).onFirst().performClick()
        compose.onNodeWithText("智能动作与应用直达").performScrollTo().performClick()
        back()
        compose.onNodeWithText("智能动作与应用直达").assertIsDisplayed()
        compose.onAllNodesWithText("基础与界面").filter(hasClickAction()).onFirst().performClick()
        compose.runOnIdle { width.value = 700.dp }
        compose.onNodeWithTag("navigation_rail").assertIsDisplayed()
        compose.onNodeWithText("设备名称").assertIsDisplayed()
        compose.runOnIdle { width.value = 400.dp }
        compose.onNodeWithTag("navigation_rail").assertDoesNotExist()
        compose.onNodeWithText("设备名称").assertIsDisplayed()
        back()
        // The liquid bar includes sensor-driven animation. Advance the transition explicitly
        // instead of asking Espresso to wait for every animation/sensor to become idle.
        compose.mainClock.autoAdvance = false
        compose.mainClock.advanceTimeBy(1200)
        compose.onNodeWithText("数据与存储").assertIsDisplayed()
        compose.onNodeWithTag("bottom_navigation").assertIsDisplayed()
        screenshot("phone-settings")
    }

    @Test fun navigationKeepsRecordSelectionAndOffscreenPagesDoNotHandleBack() {
        compose.setContent { Host { MainScreen() } }
        compose.onAllNodesWithText("剪贴板").filter(hasClickAction()).onFirst().performClick()
        compose.onNodeWithTag("record_pad-alpha").performClick()
        screenshot("pad-clipboard-with-rail")
        compose.onAllNodesWithText("设置").filter(hasClickAction()).onFirst().performClick()
        compose.onNodeWithText("基础与界面").performClick()
        back()
        compose.onNodeWithText("设备名称").assertDoesNotExist()
        compose.onAllNodesWithText("剪贴板").filter(hasClickAction()).onFirst().performClick()
        compose.onNodeWithTag("record_pad-alpha").assertIsSelected()
        compose.onNodeWithContentDescription("关闭详情").assertIsDisplayed()
        back()
        compose.onNodeWithText("选择一条记录").assertIsDisplayed()
    }

    @Test fun listActionsUpdateOrRemoveTheOpenDetail() {
        compose.setContent { Host { RecordsPage(24.dp, remember { SnackbarHostState() }) } }
        compose.onNodeWithTag("record_pad-alpha").performClick()
        compose.onAllNodes(hasContentDescription("收藏") and hasAnyAncestor(hasTestTag("record_pad-alpha")))
            .onFirst().performClick()
        compose.onAllNodes(hasContentDescription("取消收藏") and hasAnyAncestor(hasTestTag("detail_pane")))
            .assertCountEquals(1)
        compose.runOnIdle { ClipboardMonitorService.deleteClips(compose.activity, setOf(ClipboardMonitorService.captured.value.first { it.id == first.id })) }
        compose.onNodeWithText("选择一条记录").assertIsDisplayed()
        compose.onNodeWithTag("record_pad-alpha").assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, ClipboardMonitorService.captured.value.size) }
    }

}
