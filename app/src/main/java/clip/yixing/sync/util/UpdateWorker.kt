package clip.yixing.sync.util

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.work.*
import clip.yixing.sync.MainActivity
import clip.yixing.sync.R
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

class UpdateWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val ctx = applicationContext
        automatic(ctx) { info ->
            if (Build.VERSION.SDK_INT >= 33 && ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                return@automatic false
            val manager = ctx.getSystemService(NotificationManager::class.java)
            if (!manager.areNotificationsEnabled()) return@automatic false
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "软件更新", NotificationManager.IMPORTANCE_DEFAULT))
            val intent = Intent(ctx, MainActivity::class.java).setAction(OPEN_UPDATE)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val pending = PendingIntent.getActivity(ctx, 7301, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            manager.notify(7301, NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification_nc).setContentTitle("发现新版本 v${info.latestVersion}")
                .setContentText("点击查看更新内容").setContentIntent(pending).setAutoCancel(true).build())
            true
        }
        return Result.success()
    }

    companion object {
        const val OPEN_UPDATE = "clip.yixing.sync.OPEN_UPDATE"
        private const val CHANNEL = "app_updates"
        private const val RETRY = "retry_app_update"
        private val mutex = Mutex()
        private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        fun schedule(ctx: Context) {
            val manager = WorkManager.getInstance(ctx)
            if (!SyncSettings.autoCheckUpdate(ctx)) {
                manager.cancelUniqueWork(CHANNEL)
                manager.cancelUniqueWork(RETRY)
                ctx.getSystemService(NotificationManager::class.java).cancel(7301)
                return
            }
            val periodic = PeriodicWorkRequestBuilder<UpdateWorker>(12, TimeUnit.HOURS)
                .setInitialDelay(12, TimeUnit.HOURS).setConstraints(network).build()
            manager.enqueueUniquePeriodicWork(CHANNEL, ExistingPeriodicWorkPolicy.KEEP, periodic)
        }

        internal fun due(now: Long, last: Long, interval: Long) = last <= 0 || now < last || now - last >= interval

        suspend fun automatic(ctx: Context, show: suspend (UpdateInfo) -> Boolean) {
            mutex.withLock {
                if (!SyncSettings.autoCheckUpdate(ctx)) return
                val prefs = ctx.getSharedPreferences(CHANNEL, Context.MODE_PRIVATE)
                val now = System.currentTimeMillis()
                val gap = if (prefs.getBoolean("failed", false)) 30 * 60_000L else 6 * 3600_000L
                // A newly installed bridge must immediately discover the next release.
                @Suppress("DEPRECATION")
                val installedCode = ctx.packageManager.getPackageInfo(ctx.packageName, 0).longVersionCode
                if (prefs.getLong("checkedCode", 0) == installedCode && !due(now, prefs.getLong("last", 0), gap)) return
                val result = UpdateChecker.check(ctx)
                if (!SyncSettings.autoCheckUpdate(ctx)) return
                prefs.edit().putLong("checkedCode", installedCode).putLong("last", now)
                    .putBoolean("failed", result.isFailure).apply()
                val info = result.getOrNull()
                if (info == null) {
                    val retry = OneTimeWorkRequestBuilder<UpdateWorker>()
                        .setInitialDelay(30, TimeUnit.MINUTES).setConstraints(network).build()
                    WorkManager.getInstance(ctx).enqueueUniqueWork(RETRY, ExistingWorkPolicy.APPEND_OR_REPLACE, retry)
                    return
                }
                if (!info.hasUpdate) return
                if (prefs.getLong("notifiedCode", 0) == info.versionCode &&
                    !due(now, prefs.getLong("notifiedAt", 0), 24 * 3600_000L)) return
                if (show(info)) {
                    prefs.edit().putLong("notifiedCode", info.versionCode).putLong("notifiedAt", now).apply()
                }
            }
        }
    }
}
