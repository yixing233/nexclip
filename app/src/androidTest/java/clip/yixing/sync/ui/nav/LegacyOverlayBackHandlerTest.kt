package clip.yixing.sync.ui.nav

import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.test.junit4.v2.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.assertIsDisplayed
import androidx.navigationevent.compose.LocalNavigationEventDispatcherOwner
import androidx.navigationevent.NavigationEventDispatcher
import androidx.navigationevent.NavigationEventHandler
import androidx.navigationevent.NavigationEventInfo
import androidx.navigationevent.compose.rememberNavigationEventDispatcherOwner
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import android.view.KeyEvent
import top.yukonga.miuix.kmp.preference.WindowDropdownPreference
import top.yukonga.miuix.kmp.theme.MiuixTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

@SdkSuppress(minSdkVersion = 31, maxSdkVersion = 32)
class LegacyOverlayBackHandlerTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun systemBackDismissesRealMiuixWindowDropdown() {
        compose.setContent {
            val owner = rememberNavigationEventDispatcherOwner(parent = null)
            CompositionLocalProvider(LocalNavigationEventDispatcherOwner provides owner) {
                MiuixTheme {
                    WindowDropdownPreference(
                        title = "Source",
                        items = listOf("Default", "Secondary"),
                        selectedIndex = 0,
                        onSelectedIndexChange = {},
                    )
                    LegacyOverlayBackHandler(owner.navigationEventDispatcher)
                }
            }
        }
        compose.onNodeWithText("Source").performClick()
        compose.onNodeWithText("Secondary").assertIsDisplayed()
        // Real window attachment and the legacy dispatcher bridge use Android's main looper.
        android.os.SystemClock.sleep(200)
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        compose.waitForIdle()
        compose.onNodeWithText("Secondary").assertDoesNotExist()
        compose.onNodeWithText("Source").assertIsDisplayed()
    }

    @Test
    fun backClosesBothMenuPrioritiesBeforeNavigatingPage() {
        val events = mutableListOf<String>()
        compose.setContent {
            val owner = rememberNavigationEventDispatcherOwner(parent = null)
            val menu = remember { ClosingHandler("menu", events) }
            val dialog = remember { ClosingHandler("dialog", events) }
            DisposableEffect(owner, menu, dialog) {
                owner.navigationEventDispatcher.addHandler(menu)
                owner.navigationEventDispatcher.addHandler(dialog, NavigationEventDispatcher.PRIORITY_OVERLAY)
                onDispose {
                    menu.remove()
                    dialog.remove()
                }
            }
            BackHandler { events += "page" }
            LegacyOverlayBackHandler(owner.navigationEventDispatcher)
        }

        compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.runOnIdle { assertEquals(listOf("dialog"), events) }
        compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.runOnIdle { assertEquals(listOf("dialog", "menu"), events) }
        compose.runOnIdle { compose.activity.onBackPressedDispatcher.onBackPressed() }
        compose.runOnIdle { assertEquals(listOf("dialog", "menu", "page"), events) }
    }

    private class ClosingHandler(val name: String, val events: MutableList<String>) :
        NavigationEventHandler<NavigationEventInfo>(NavigationEventInfo.None, isBackEnabled = true) {
        override fun onBackCompleted() {
            events += name
            isBackEnabled = false
        }
    }
}
