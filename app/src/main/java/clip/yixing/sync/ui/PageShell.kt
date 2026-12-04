package clip.yixing.sync.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.add
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.systemBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import kotlinx.coroutines.delay
import top.yukonga.miuix.kmp.basic.MiuixScrollBehavior
import top.yukonga.miuix.kmp.basic.Scaffold
import top.yukonga.miuix.kmp.basic.ScrollBehavior
import top.yukonga.miuix.kmp.basic.TopAppBar
import top.yukonga.miuix.kmp.blur.BlendColorEntry
import top.yukonga.miuix.kmp.blur.BlurBlendMode
import top.yukonga.miuix.kmp.blur.BlurDefaults
import top.yukonga.miuix.kmp.blur.LayerBackdrop
import top.yukonga.miuix.kmp.blur.layerBackdrop
import top.yukonga.miuix.kmp.blur.rememberLayerBackdrop
import clip.yixing.sync.ui.liquid.textureBlurCompat
import androidx.activity.BackEventCompat
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.theme.MiuixTheme

/**
 * 顶栏 / 底栏通用的液态玻璃毛玻璃表面容器。
 */
@Composable
fun BarBlurSurface(
    backdrop: LayerBackdrop,
    modifier: Modifier = Modifier,
    shape: Shape = RectangleShape,
    refreshKey: Any? = Unit,
    content: @Composable () -> Unit
) {
    var tick by remember { mutableIntStateOf(0) }
    LaunchedEffect(refreshKey) {
        repeat(6) {
            delay(80)
            tick++
        }
    }
    val barSurface = MiuixTheme.colorScheme.surface
    Box(
        modifier = modifier
            .graphicsLayer {
                val t = tick
                alpha = if (t % 2 == 0) 1f else 1f
            }
            .textureBlurCompat(
                backdrop = backdrop,
                shape = shape,
                blurRadius = BlurDefaults.BlurRadius,
                colors = BlurDefaults.blurColors(
                    blendColors = listOf(
                        BlendColorEntry(
                            color = barSurface.copy(alpha = 0.78f),
                            mode = BlurBlendMode.SrcOver
                        )
                    )
                )
            )
    ) {
        content()
    }
}

/**
 * KernelSU 风格独立页面容器：
 * 每个页面/二级子页面持有独立的 Scaffold、大标题 TopAppBar 与独立的滚动状态。
 */
@Composable
fun PageShell(
    title: String,
    modifier: Modifier = Modifier,
    backdrop: LayerBackdrop? = null,
    bottomInnerPadding: Dp = Dp.Unspecified,
    maxContentWidth: Dp = ReadingPaneMaxWidth,
    navigationIcon: @Composable () -> Unit = {},
    actions: @Composable RowScope.() -> Unit = {},
    content: @Composable (ScrollBehavior, Dp) -> Unit
) {
    val scrollBehavior = MiuixScrollBehavior()
    val barSurface = MiuixTheme.colorScheme.surface
    val internalBackdrop = rememberLayerBackdrop(
        onDraw = {
            drawRect(barSurface)
            drawContent()
        }
    )
    val pageBackdrop = backdrop ?: internalBackdrop
    ReadingPane(modifier = modifier.fillMaxSize(), maxWidth = maxContentWidth) {
    Scaffold(
        topBar = {
            BarBlurSurface(backdrop = pageBackdrop) {
                TopAppBar(
                    title = title,
                    largeTitle = title,
                    color = Color.Transparent,
                    scrollBehavior = scrollBehavior,
                    navigationIcon = navigationIcon,
                    actions = actions
                )
            }
        },
        contentWindowInsets = WindowInsets.systemBars
            .add(WindowInsets.displayCutout)
            .only(WindowInsetsSides.Horizontal)
    ) { padding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(barSurface)
                .layerBackdrop(pageBackdrop)
        ) {
            content(scrollBehavior, padding.calculateTopPadding())
        }
    }
}
}
