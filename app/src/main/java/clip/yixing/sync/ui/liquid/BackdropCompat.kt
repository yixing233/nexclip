package clip.yixing.sync.ui.liquid

import android.os.Build
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.GlobalPositionAwareModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.invalidateDraw
import androidx.compose.ui.node.requireDensity
import androidx.compose.ui.node.requireGraphicsContext
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.ceil
import top.yukonga.miuix.kmp.blur.Backdrop
import top.yukonga.miuix.kmp.blur.BackdropEffectScope
import top.yukonga.miuix.kmp.blur.BlurColors
import top.yukonga.miuix.kmp.blur.BlurDefaults
import top.yukonga.miuix.kmp.blur.highlight.Highlight
import top.yukonga.miuix.kmp.blur.drawBackdrop as miuixDrawBackdrop
import top.yukonga.miuix.kmp.blur.textureBlur as miuixTextureBlur

/** Keep Miuix's AGSL pipeline on 13+, with a separate RenderEffect path on Android 12/12L. */
fun Modifier.drawBackdropCompat(
    backdrop: Backdrop,
    shape: () -> Shape,
    effects: BackdropEffectScope.() -> Unit,
    fallbackBlurRadius: Dp = 0.dp,
    highlight: (BackdropEffectScope.() -> Highlight?)? = null,
    layerBlock: (GraphicsLayerScope.() -> Unit)? = null,
    onDrawSurface: (DrawScope.() -> Unit)? = null,
): Modifier = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    miuixDrawBackdrop(
        backdrop = backdrop,
        shape = shape,
        effects = effects,
        highlight = highlight,
        layerBlock = layerBlock,
        onDrawSurface = onDrawSurface,
    )
} else {
    // Do not evaluate effects/highlight here: they may create API 33 RuntimeShaders.
    nativeBackdrop(backdrop, shape, fallbackBlurRadius, layerBlock, onDrawSurface)
}

/** The app uses SrcOver tint layers; Android 12 retains those without shader color controls. */
fun Modifier.textureBlurCompat(
    backdrop: Backdrop,
    shape: Shape,
    blurRadius: Float = BlurDefaults.BlurRadius,
    colors: BlurColors = BlurColors(),
): Modifier = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    miuixTextureBlur(backdrop = backdrop, shape = shape, blurRadius = blurRadius, colors = colors)
} else {
    nativeBackdrop(
        backdrop = backdrop,
        shape = { shape },
        blurRadius = blurRadius.coerceIn(0f, BlurDefaults.MaxBlurRadius).dp,
        onDrawSurface = { colors.blendColors.forEach { drawRect(it.color) } },
    )
}

private fun Modifier.nativeBackdrop(
    backdrop: Backdrop,
    shape: () -> Shape,
    blurRadius: Dp,
    layerBlock: (GraphicsLayerScope.() -> Unit)? = null,
    onDrawSurface: (DrawScope.() -> Unit)? = null,
): Modifier = then(if (layerBlock != null) Modifier.graphicsLayer(layerBlock) else Modifier)
    .then(NativeBackdropElement(backdrop, shape, blurRadius, layerBlock, onDrawSurface))

private data class NativeBackdropElement(
    val backdrop: Backdrop,
    val shape: () -> Shape,
    val blurRadius: Dp,
    val layerBlock: (GraphicsLayerScope.() -> Unit)?,
    val onDrawSurface: (DrawScope.() -> Unit)?,
) : ModifierNodeElement<NativeBackdropNode>() {
    override fun create() = NativeBackdropNode(this)

    override fun update(node: NativeBackdropNode) {
        node.config = this
        node.invalidateDraw()
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "nativeBackdrop"
        properties["blurRadius"] = blurRadius
    }
}

private class NativeBackdropNode(var config: NativeBackdropElement) : Modifier.Node(),
    DrawModifierNode, GlobalPositionAwareModifierNode {
    private var layer: GraphicsLayer? = null
    private var coordinates: LayoutCoordinates? = null
    private var lastRadius = Float.NaN
    private val clip = Path()

    override fun onAttach() {
        layer = requireGraphicsContext().createGraphicsLayer()
        lastRadius = Float.NaN
    }

    override fun onDetach() {
        layer?.let { requireGraphicsContext().releaseGraphicsLayer(it) }
        layer = null
        coordinates = null
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        this.coordinates = coordinates
        invalidateDraw()
    }

    override fun ContentDrawScope.draw() {
        val sourceCoordinates = coordinates?.takeIf { it.isAttached }
        val blurLayer = layer
        if (size.width <= 0f || size.height <= 0f) {
            drawContent()
            return
        }

        clip.reset()
        when (val outline = config.shape().createOutline(size, layoutDirection, this)) {
            is Outline.Rectangle -> clip.addRect(outline.rect)
            is Outline.Rounded -> clip.addRoundRect(outline.roundRect)
            is Outline.Generic -> clip.addPath(outline.path)
        }

        clipPath(clip) {
            if (blurLayer != null && sourceCoordinates != null) {
                val radius = config.blurRadius.toPx().coerceAtLeast(0f)
                if (radius != lastRadius) {
                    // Compose BlurEffect maps to Android's RenderEffect (available since API 31).
                    blurLayer.renderEffect = if (radius > 0f) BlurEffect(radius, radius, TileMode.Clamp) else null
                    lastRadius = radius
                }
                // Capture beyond the visible bounds before clipping to avoid dark/transparent edges.
                val padding = ceil(radius * 2f).toInt()
                val contentSize = size
                // A DrawScope is mutable and reused during nested recordings. Never retain it
                // as Density: inverse layer transforms can otherwise recurse through getDensity().
                val sourceDensity = requireDensity()
                blurLayer.record(
                    size = IntSize(ceil(size.width).toInt() + 2 * padding, ceil(size.height).toInt() + 2 * padding),
                ) {
                    // The padded recording must retain the consumer's size for inverse transforms.
                    val recordingSize = drawContext.size
                    val recordingDensity = drawContext.density
                    drawContext.size = Size(contentSize.width, contentSize.height)
                    drawContext.density = sourceDensity
                    try {
                        translate(padding.toFloat(), padding.toFloat()) {
                            with(config.backdrop) {
                                drawBackdrop(sourceDensity, sourceCoordinates, config.layerBlock, 1)
                            }
                        }
                    } finally {
                        drawContext.size = recordingSize
                        drawContext.density = recordingDensity
                    }
                }
                translate(-padding.toFloat(), -padding.toFloat()) { drawLayer(blurLayer) }
            }
            config.onDrawSurface?.invoke(this)
            this@draw.drawContent()
        }
    }
}
