package clip.yixing.sync.util

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class UpdateInfo(
    val hasUpdate: Boolean,
    val currentVersion: String,
    val latestVersion: String,
    val releaseTitle: String,
    val releaseNotes: String,
    val releaseUrl: String,
    val downloadUrl: String?,
    val isDirectSource: Boolean = false,
    val sha256: String,
    val fileSize: Long,
    val versionCode: Long
)

object UpdateChecker {
    private const val CDN = "https://update.157342.xyz/releases"
    private const val ORIGIN = "https://nexclip.157342.xyz/releases"
    private const val GITHUB = "https://github.com/yixing233/nexclip/releases"
    private const val PUBLIC_KEY = "MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA+mOw+Yr04xXzNQeLoJc6YWQUvLRmUY4sprQ38bSxah05GKMOCpb8MKScIm4vK3YkIO+muJJqFZ/++QYulvwudHAYumtQVaUPFRe/M+sBxhATpJombvJs4mfRfiIsAV1Ku34ylp/ffFFqgNVEjjUG62bPL5k945Wxc1OYBXNqM7Tk5hb+qoRSF6AUPsjtZua0YVs3yVyQH1yFHItrCCpZXYLbr6Kf3X142iSg2GMAD+g88yFL32FfmsqLvmzScfGKzYthKpYviQ+bTsX8zrIcAfLixymI2jMNwOTXfO4dSpBw7peq762yKw+ZFhWK8FYW6j6bjWls9puxvk2daYw5N3kYYY6UTLELn5WLC64TmIheSD4B/R2txGZWgYQA5ztM3JXUL5nvrBCZu9nbtHPo8FYVLG5AUXB62IJ4hw0HO2j98+L9ogqG5lbRGuvQVr3roZu3y9F90cFd+Tle+ET/F9rHEmBMLWG4nzkd6FVUOJKoR7iDEVRx8ucsDgnAQ/8tAgMBAAE="
    private val client = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    private fun urls(version: String, hash: String, direct: Boolean): List<String> {
        val file = "NexClip_v${version}_Android.apk"
        val official = listOf("$CDN/$file", "$ORIGIN/$file?v=${hash.take(12)}")
        val github = "$GITHUB/download/v$version/$file"
        return if (direct) official + github else listOf(github) + official
    }

    internal fun parseRelease(json: String, current: String, currentCode: Long, direct: Boolean): UpdateInfo {
        val envelope = JSONObject(json)
        val decoder = java.util.Base64.getDecoder()
        val bytes = decoder.decode(envelope.getString("payload"))
        val key = java.security.KeyFactory.getInstance("RSA")
            .generatePublic(java.security.spec.X509EncodedKeySpec(decoder.decode(PUBLIC_KEY)))
        val verifier = java.security.Signature.getInstance("SHA256withRSA")
        verifier.initVerify(key)
        verifier.update(bytes)
        require(verifier.verify(decoder.decode(envelope.getString("signature")))) { "更新清单签名无效" }
        val release = JSONObject(String(bytes, Charsets.UTF_8))
        val version = release.getString("version")
        val code = release.getLong("versionCode")
        val hash = release.getString("sha256")
        val size = release.getLong("size")
        require(release.getString("platform") == "android" && version.matches(Regex("""\d{8}\.\d{2}""")) &&
            release.getString("filename") == "NexClip_v${version}_Android.apk" &&
            hash.matches(Regex("[0-9a-f]{64}")) && size > 0 && code > 0) { "更新清单不完整" }
        return UpdateInfo(
            hasUpdate = code > currentCode && compareVersions(version, current.trimStart('v', 'V')) >= 0,
            currentVersion = current, latestVersion = version, releaseTitle = "NexClip v$version",
            releaseNotes = release.optString("body"), releaseUrl = "$GITHUB/tag/v$version",
            downloadUrl = urls(version, hash, direct).first(), isDirectSource = direct,
            sha256 = hash, fileSize = size, versionCode = code
        )
    }

    suspend fun check(context: Context): Result<UpdateInfo> = withContext(Dispatchers.IO) {
        @Suppress("DEPRECATION")
        val pkg = context.packageManager.getPackageInfo(context.packageName, 0)
        val direct = SyncSettings.updateSource(context) != SyncSettings.UPDATE_SOURCE_GITHUB
        for (base in listOf(CDN, ORIGIN)) {
            ensureActive()
            try {
                val request = Request.Builder().url("$base/stable-android.json")
                    .header("Cache-Control", "no-cache").header("User-Agent", "NexClip-Android/Update").build()
                client.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) return@use
                    val source = checkNotNull(response.body).source()
                    require(!source.request(262145))
                    return@withContext Result.success(parseRelease(source.readUtf8(), pkg.versionName.orEmpty(), pkg.longVersionCode, direct))
                }
            } catch (e: CancellationException) { throw e }
              catch (_: Exception) { /* try the independent official mirror */ }
        }
        Result.failure(Exception("官方更新清单不可用或签名无效，请稍后重试"))
    }

    private val downloads = kotlinx.coroutines.sync.Mutex()
    suspend fun downloadApk(
        context: Context, info: UpdateInfo,
        onProgress: (Long, Long, Float, String) -> Unit
    ): Result<File> = withContext(Dispatchers.IO) {
        downloads.withLock {
            val hash = info.sha256
            val size = info.fileSize
            val version = info.latestVersion
            val dir = File(context.filesDir, "updates").apply { mkdirs() }
            val target = File(dir, "NexClip_v${version}_Android.apk")
            if (target.length() == size && verifySha256(target, hash)) return@withLock Result.success(target)
            val temp = File(dir, target.name + ".download")
            for (url in urls(version, hash, info.isDirectSource)) {
                ensureActive()
                try {
                    val request = Request.Builder().url(url).header("User-Agent", "NexClip-Android/Update").build()
                    client.newCall(request).execute().use { response ->
                        check(response.isSuccessful)
                        val body = checkNotNull(response.body)
                        check(body.contentLength() == -1L || body.contentLength() == size)
                        val buffer = ByteArray(65536)
                        var count = 0L
                        val start = System.nanoTime()
                        var last = start
                        val input = body.byteStream()
                        temp.outputStream().use { out ->
                            while (true) {
                                ensureActive()
                                val n = input.read(buffer)
                                if (n < 0) break
                                count += n
                                check(count <= size)
                                out.write(buffer, 0, n)
                                val now = System.nanoTime()
                                if (now - last > 100_000_000 || count == size) {
                                    onProgress(count, size, count * 100f / size,
                                        formatSpeed(count * 1e9 / (now - start).coerceAtLeast(1)))
                                    last = now
                                }
                            }
                        }
                        check(count == size && verifySha256(temp, hash))
                        check(temp.renameTo(target))
                    }
                    return@withLock Result.success(target)
                } catch (e: CancellationException) { throw e }
                  catch (_: Exception) { /* retry a different mirror */ }
                finally { temp.delete() }
            }
            Result.failure(Exception("安装包下载或校验失败，请稍后重试"))
        }
    }

    fun verifySha256(file: File, expectedSha256: String): Boolean {
        return runCatching {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(8192)
                var read: Int
                while (input.read(buffer).also { read = it } != -1) {
                    digest.update(buffer, 0, read)
                }
            }
            val hex = digest.digest().joinToString("") { "%02x".format(it) }
            hex.equals(expectedSha256.trim(), ignoreCase = true)
        }.getOrDefault(false)
    }

    fun formatSpeed(bytesPerSec: Double): String {
        return when {
            bytesPerSec < 1024 -> "%.0f B/s".format(bytesPerSec)
            bytesPerSec < 1024 * 1024 -> "%.1f KB/s".format(bytesPerSec / 1024.0)
            else -> "%.2f MB/s".format(bytesPerSec / (1024.0 * 1024.0))
        }
    }

    fun formatBytes(bytes: Long): String {
        return when {
            bytes < 0 -> "未知大小"
            bytes < 1024 -> "$bytes B"
            bytes < 1024 * 1024 -> "%.1f KB".format(bytes / 1024.0)
            bytes < 1024 * 1024 * 1024 -> "%.2f MB".format(bytes / (1024.0 * 1024.0))
            else -> "%.2f GB".format(bytes / (1024.0 * 1024.0 * 1024.0))
        }
    }

    /**
     * 是否已获得「安装未知应用」授权。Android 8.0+ 未授权时系统安装器会直接拒绝安装请求。
     */
    fun canRequestPackageInstalls(context: Context): Boolean =
        runCatching { context.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

    /**
     * 跳转到本应用的「安装未知应用」授权页；失败时回退到应用详情页。
     */
    fun openInstallPermissionSettings(context: Context): Boolean {
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return runCatching { context.startActivity(intent); true }.getOrElse {
            runCatching {
                context.startActivity(
                    Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:${context.packageName}")
                    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
                true
            }.getOrDefault(false)
        }
    }

    /**
     * 唤起系统安装器执行 APK 覆盖安装。
     *
     * 失败原因会包装成可读文案返回，常见于：未授予「安装未知应用」权限、
     * 安装包被清理、FileProvider 未声明对应目录。
     */
    fun installApk(context: Context, apkFile: File, info: UpdateInfo): Result<Unit> = runCatching {
        @Suppress("DEPRECATION")
        val archive = context.packageManager.getPackageArchiveInfo(apkFile.absolutePath, 0)
        if (archive?.packageName != context.packageName || archive.longVersionCode != info.versionCode ||
            apkFile.length() != info.fileSize || !verifySha256(apkFile, info.sha256)) {
            throw IllegalStateException("安装包不存在或已损坏，请重新下载")
        }
        if (!canRequestPackageInstalls(context)) {
            throw SecurityException("请先允许 NexClip「安装未知应用」")
        }

        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        // 部分 ROM 的安装器不读取 Intent 上的临时授权，显式对目标包再授一次
        context.packageManager
            .queryIntentActivities(installIntent, PackageManager.MATCH_DEFAULT_ONLY)
            .forEach { resolveInfo ->
                runCatching {
                    context.grantUriPermission(
                        resolveInfo.activityInfo.packageName,
                        uri,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                    )
                }
            }
        context.startActivity(installIntent)
    }

    fun compareVersions(v1: String, v2: String): Int {
        if (v1.equals(v2, ignoreCase = true)) return 0
        val parts1 = v1.split('.', '-', '_').filter { it.isNotEmpty() }
        val parts2 = v2.split('.', '-', '_').filter { it.isNotEmpty() }
        val maxLen = maxOf(parts1.size, parts2.size)

        for (i in 0 until maxLen) {
            val p1 = parts1.getOrNull(i) ?: ""
            val p2 = parts2.getOrNull(i) ?: ""
            val num1 = p1.toLongOrNull()
            val num2 = p2.toLongOrNull()

            if (num1 != null && num2 != null) {
                if (num1 != num2) return num1.compareTo(num2)
            } else {
                val cmp = p1.compareTo(p2, ignoreCase = true)
                if (cmp != 0) return cmp
            }
        }
        return 0
    }
}
