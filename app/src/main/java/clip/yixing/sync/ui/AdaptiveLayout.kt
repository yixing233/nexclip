package clip.yixing.sync.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import clip.yixing.sync.ui.nav.PredictiveNavigationStack
import clip.yixing.sync.ui.nav.PredictiveNavigationLayer
import clip.yixing.sync.ui.nav.PredictiveNavigationLayerState
import top.yukonga.miuix.kmp.basic.Text
import top.yukonga.miuix.kmp.theme.MiuixTheme

internal val ReadingPaneMaxWidth = 760.dp
internal val TwoPaneMinWidth = 840.dp

/** Read the available pane, including split-screen and navigation rail constraints. */
@Composable
internal fun AdaptiveWidth(
    modifier: Modifier = Modifier,
    content: @Composable (twoPane: Boolean) -> Unit,
) {
    BoxWithConstraints(modifier.fillMaxSize()) {
        content(maxWidth >= TwoPaneMinWidth)
    }
}

/** A full-width surface with a readable, centered content column. */
@Composable
internal fun ReadingPane(
    modifier: Modifier = Modifier,
    maxWidth: Dp = ReadingPaneMaxWidth,
    content: @Composable () -> Unit,
) {
    Box(modifier.background(MiuixTheme.colorScheme.surface), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.widthIn(max = maxWidth).fillMaxSize()) { content() }
    }
}

/** Keep both slots at stable composition positions when the window is resized. */
@Composable
internal fun AdaptivePanes(
    twoPane: Boolean,
    modifier: Modifier = Modifier,
    listWidth: Dp = 400.dp,
    list: @Composable () -> Unit,
    detail: @Composable () -> Unit,
) {
    BoxWithConstraints(modifier.fillMaxSize()) {
        val leadingWidth = if (twoPane) minOf(listWidth, maxWidth * 0.43f) else maxWidth
        Box(Modifier.align(Alignment.TopStart).width(leadingWidth).fillMaxSize().clipToBounds()
            .testTag("list_pane")) { list() }
        if (twoPane) {
            Box(Modifier.align(Alignment.TopStart).padding(start = leadingWidth).width(1.dp)
                .fillMaxSize().background(MiuixTheme.colorScheme.dividerLine))
        }
        Box(Modifier.align(Alignment.TopEnd)
            .width(if (twoPane) maxWidth - leadingWidth - 1.dp else maxWidth)
            .fillMaxSize().clipToBounds().testTag("detail_pane")) { detail() }
    }
}

@Composable
internal fun PanePlaceholder(title: String, description: String) {
    Box(Modifier.fillMaxSize().background(MiuixTheme.colorScheme.surface), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 360.dp).padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(title, style = MiuixTheme.textStyles.title3, textAlign = TextAlign.Center)
            Text(description, modifier = Modifier.padding(top = 12.dp),
                color = MiuixTheme.colorScheme.onBackgroundVariant, textAlign = TextAlign.Center)
        }
    }
}

@Composable
internal fun AdaptiveRecordDetail(
    twoPane: Boolean,
    visible: Boolean,
    state: PredictiveNavigationLayerState,
    maxTranslationPercent: Long,
    content: @Composable () -> Unit,
) {
    if (twoPane) {
        if (visible) content()
        else PanePlaceholder("选择一条记录", "在左侧选择剪贴板记录，在这里查看、复制或编辑内容")
    } else {
        PredictiveNavigationLayer(visible, state, maxTranslationPercent, content = content)
    }
}

/** The category stays visible; deeper settings pages still use the existing back stack. */
@Composable
internal fun <T> AdaptiveSettingsStack(
    twoPane: Boolean,
    stack: List<T>,
    maxTranslationPercent: Long,
    predictiveBackEnabled: Boolean,
    onDismissTop: () -> Unit,
    modifier: Modifier = Modifier,
    backEnabled: Boolean = true,
    base: @Composable () -> Unit,
    content: @Composable (page: T, depth: Int, isTop: Boolean) -> Unit,
) {
    BackHandler(enabled = twoPane && stack.size == 1 && backEnabled, onBack = onDismissTop)
    AdaptivePanes(twoPane = twoPane, modifier = modifier, listWidth = 300.dp,
        list = { if (twoPane) base() },
        detail = {
            PredictiveNavigationStack(
                stack = if (twoPane) stack.drop(1) else stack,
                maxTranslationPercent = maxTranslationPercent,
                predictiveBackEnabled = predictiveBackEnabled,
                onDismissTop = onDismissTop,
                backEnabled = backEnabled,
                base = {
                    if (!twoPane) base()
                    else stack.firstOrNull()?.let { content(it, 0, stack.size == 1) }
                        ?: PanePlaceholder("设置", "从左侧选择一个分类，调整同步与界面选项")
                },
                content = content,
            )
        },
    )
}
