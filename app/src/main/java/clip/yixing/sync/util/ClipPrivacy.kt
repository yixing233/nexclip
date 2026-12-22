package clip.yixing.sync.util

import android.content.ClipData
import android.content.Context

/** Check metadata before reading any text or opening an image URI. */
internal fun ClipData.shouldSkipCapture(context: Context): Boolean =
    itemCount == 0 || hasSensitiveFlag(SyncSettings.ignoreSensitive(context)) { key ->
        description.extras?.getBoolean(key, false) == true
    }

internal inline fun hasSensitiveFlag(enabled: Boolean, flag: (String) -> Boolean): Boolean {
    // ClipDescription.EXTRA_IS_SENSITIVE is named only on API 33+. Read the same key on Android 12.
    return enabled && (flag("android.content.extra.IS_SENSITIVE") || flag("android.content.extra.IS_PASSWORD"))
}
