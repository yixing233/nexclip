package clip.yixing.sync.ui.liquid

import android.os.Build
import android.graphics.Bitmap
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import top.yukonga.miuix.kmp.blur.Backdrop
import top.yukonga.miuix.kmp.blur.BlendColorEntry
import top.yukonga.miuix.kmp.blur.BlurColors
import top.yukonga.miuix.kmp.blur.blur
import top.yukonga.miuix.kmp.blur.layerBackdrop
import top.yukonga.miuix.kmp.blur.rememberLayerBackdrop

/** Run on API 31/32 and 33+; a real window is needed to exercise GPU RenderEffects. */
class BackdropCompatTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun glassSurfaceBlursBackgroundWithoutBlurringForeground() {
        compose.setContent {
            Fixture { backdrop ->
                Modifier.drawBackdropCompat(
                    backdrop = backdrop,
                    shape = { RectangleShape },
                    fallbackBlurRadius = 8.dp,
                    effects = {
                        check(Build.VERSION.SDK_INT >= 33) { "Android 12 evaluated AGSL effects" }
                        blur(8.dp.toPx(), 8.dp.toPx())
                    },
                    // Exercise the density conversion used by the animated bottom bar's scale.
                    layerBlock = {
                        scaleX = 1f + 1.dp.toPx() / size.width.coerceAtLeast(1f)
                        scaleY = scaleX
                    },
                    onDrawSurface = { drawRect(Color.Red.copy(alpha = 0.2f)) },
                )
            }
        }
        assertBlurAndSharpForeground("glass")
    }

    @Test
    fun toolbarTextureKeepsBlurAndTranslucentTint() {
        compose.setContent {
            Fixture { backdrop ->
                Modifier.textureBlurCompat(
                    backdrop = backdrop,
                    shape = RectangleShape,
                    blurRadius = 8f,
                    colors = BlurColors(blendColors = listOf(BlendColorEntry(Color.Red.copy(alpha = 0.2f)))),
                )
            }
        }
        assertBlurAndSharpForeground("texture")
    }

    @Composable
    private fun Fixture(surface: (Backdrop) -> Modifier) {
        val backdrop = rememberLayerBackdrop()
        Box(Modifier.size(200.dp), contentAlignment = Alignment.Center) {
            Canvas(Modifier.fillMaxSize().layerBackdrop(backdrop)) {
                drawRect(Color.Black)
                val stripe = 4.dp.toPx()
                var x = 0f
                while (x < size.width) {
                    drawRect(Color.White, topLeft = Offset(x, 0f), size = Size(stripe, size.height))
                    x += stripe * 2
                }
            }
            Box(
                Modifier.size(120.dp).testTag("surface").then(surface(backdrop)),
                contentAlignment = Alignment.Center,
            ) {
                Box(Modifier.size(16.dp).background(Color.Blue))
            }
        }
    }

    private fun assertBlurAndSharpForeground(name: String) {
        compose.waitForIdle()
        // First capture allows the backdrop recording to reach the next rendered frame.
        compose.onNodeWithTag("surface").captureToImage()
        compose.waitForIdle()
        val image = compose.onNodeWithTag("surface").captureToImage()
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        File(context.cacheDir, "$name-${Build.VERSION.SDK_INT}.png").outputStream().use {
            image.asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        val pixels = image.toPixelMap()
        val y = pixels.height / 4
        val samples = (pixels.width / 4 until pixels.width * 3 / 4).map { pixels[it, y] }
        val range = "${samples.minOf { it.green }}..${samples.maxOf { it.green }}"
        assertTrue("Blur should mix the black/white stripes ($range)", samples.all { it.green in 0.15f..0.7f })
        assertTrue("Translucent red tint should remain", samples.all { it.red > it.green + 0.05f })
        assertTrue(
            "Blurred stripes should have low contrast",
            samples.maxOf { it.green } - samples.minOf { it.green } < 0.15f,
        )
        val foreground = pixels[pixels.width / 2, pixels.height / 2]
        assertTrue("Foreground should stay sharp and untinted", foreground.blue > 0.95f && foreground.red < 0.05f)
    }
}
