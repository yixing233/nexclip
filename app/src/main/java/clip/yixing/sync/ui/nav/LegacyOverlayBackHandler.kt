package clip.yixing.sync.ui.nav

import android.os.Handler
import android.os.Looper
import android.view.inspector.WindowInspector
import androidx.activity.ComponentDialog
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.BackHandler
import androidx.activity.findViewTreeOnBackPressedDispatcherOwner
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.navigationevent.NavigationEventDispatcher
import androidx.navigationevent.NavigationEventInput

/** Android 12's Back button/gesture closes Miuix overlays before navigating the page below. */
@Composable
fun LegacyOverlayBackHandler(dispatcher: NavigationEventDispatcher) {
    val input = remember(dispatcher) { LegacyOverlayInput() }
    DisposableEffect(dispatcher, input) {
        // Match the API 33 input: Miuix components can register at either dispatcher priority.
        dispatcher.addInput(input)
        onDispose { dispatcher.removeInput(input) }
    }
    // Called after page content so enabled overlays take priority over the page's BackHandler.
    BackHandler(enabled = input.hasEnabledHandlers) { input.backCompleted() }
    DisposableEffect(input, input.hasEnabledHandlers) {
        val handler = Handler(Looper.getMainLooper())
        val callbacks = mutableMapOf<ComponentDialog, OnBackPressedCallback>()
        // Miuix WindowDropdown/Dialog uses a ComponentDialog with dismissOnBackPress=false.
        // That separate window consumes Back before the Activity sees it. Bridge its dispatcher
        // too, including nested windows attached after the navigation handler was registered.
        val attachToDialogs = object : Runnable {
            override fun run() {
                if (!input.hasEnabledHandlers) return
                val owners = WindowInspector.getGlobalWindowViews().mapNotNull {
                    it.findViewTreeOnBackPressedDispatcherOwner()
                }.filterIsInstance<ComponentDialog>().toSet()
                callbacks.keys.filter { it !in owners }.forEach { callbacks.remove(it)?.remove() }
                owners.forEach { owner ->
                    if (owner !in callbacks) {
                        val callback = object : OnBackPressedCallback(true) {
                            override fun handleOnBackPressed() = input.backCompleted()
                        }
                        owner.onBackPressedDispatcher.addCallback(callback)
                        callbacks[owner] = callback
                    }
                }
                handler.postDelayed(this, 100)
            }
        }
        if (input.hasEnabledHandlers) handler.post(attachToDialogs)
        onDispose {
            handler.removeCallbacks(attachToDialogs)
            callbacks.values.forEach { it.remove() }
        }
    }
}

private class LegacyOverlayInput : NavigationEventInput() {
    var hasEnabledHandlers by mutableStateOf(false)
        private set

    override fun onHasEnabledHandlersChanged(hasEnabledHandlers: Boolean) {
        this.hasEnabledHandlers = hasEnabledHandlers
    }

    override fun onRemoved() {
        hasEnabledHandlers = false
    }

    fun backCompleted() = dispatchOnBackCompleted()
}
