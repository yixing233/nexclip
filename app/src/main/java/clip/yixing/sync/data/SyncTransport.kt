package clip.yixing.sync.data

import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import java.io.IOException
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.Proxy
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException

/** Shared sockets only. Device credentials stay on each request. */
internal object SyncTransport {
    val route = DirectSyncRoute()
    val http = OkHttpClient.Builder()
        .proxy(Proxy.NO_PROXY)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .addInterceptor(route)
        .build()

    val files by lazy {
        http.newBuilder()
            .readTimeout(120, TimeUnit.SECONDS)
            .writeTimeout(120, TimeUnit.SECONDS)
            .callTimeout(300, TimeUnit.SECONDS)
            .build()
    }
}

/** Preserve the configured server identity for pairing, history and custom deployments. */
internal class DirectSyncRoute(private val now: () -> Long = System::nanoTime) : Interceptor {
    @Volatile private var failedAt: Long? = null

    internal fun directUrl(url: HttpUrl): HttpUrl? {
        if (url.host != "nexclip.157342.xyz" || !url.isHttps || url.port != 443 ||
            url.username.isNotEmpty() || url.password.isNotEmpty()) return null
        val segments = url.encodedPathSegments
        val allowed = when (segments.firstOrNull()) {
            "api" -> when (segments.getOrNull(1)) {
                "clipboard", "images", "devices", "health", "pairing-codes", "pair" -> true
                else -> false
            }
            "hubs" -> segments.getOrNull(1) == "clipboard"
            else -> false
        }
        if (!allowed) return null
        if (failedAt?.let { now() - it < TimeUnit.SECONDS.toNanos(60) } == true) return null
        return url.newBuilder().host("sync.157342.xyz").build()
    }

    override fun intercept(chain: Interceptor.Chain): Response {
        val incoming = chain.request()
        val url = incoming.url
        val original = if (url.isHttps && url.host == "sync.157342.xyz" && url.port == 443 &&
            url.username.isEmpty() && url.password.isEmpty() &&
            (url.encodedPath.startsWith("/api/") || url.encodedPath.startsWith("/hubs/clipboard"))) {
            incoming.newBuilder().url(url.newBuilder().host("nexclip.157342.xyz").build()).build()
        } else incoming
        val direct = directUrl(original.url) ?: return chain.proceed(original)
        val request = original.newBuilder().url(direct).build()
        val response = try {
            chain.withConnectTimeout(3, TimeUnit.SECONDS).proceed(request)
        } catch (e: IOException) {
            if (chain.call().isCanceled()) throw e
            failedAt = now()
            // Never repeat a write if the server might already have received it.
            if (original.method != "GET" && e !is UnknownHostException && e !is ConnectException &&
                e !is NoRouteToHostException && e !is SSLHandshakeException) throw e
            return chain.proceed(original)
        }
        if (response.code in 500..599) {
            failedAt = now()
            if (original.method == "GET") {
                response.close()
                return chain.proceed(original)
            }
        }
        return response
    }
}
