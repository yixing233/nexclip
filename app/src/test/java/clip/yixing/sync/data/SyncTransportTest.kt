package clip.yixing.sync.data

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

class SyncTransportTest {
    @Test fun onlyRouteHostedSyncRequests() {
        val route = DirectSyncRoute()
        for (path in listOf("/api/clipboard/history?limit=100", "/hubs/clipboard/negotiate?negotiateVersion=1")) {
            assertEquals("https://sync.157342.xyz$path",
                route.directUrl("https://nexclip.157342.xyz$path".toHttpUrl()).toString())
        }
        for (url in listOf("http://nexclip.157342.xyz/api/health", "https://self.host/api/clipboard",
            "https://nexclip.157342.xyz:5033/api/images/1", "https://nexclip.157342.xyz/custom/api/health",
            "https://nexclip.157342.xyz/api/admin", "https://nexclip.157342.xyz/hubs/clipboard-other",
            "https://nexclip.157342.xyz/api/files/1/download",
            "https://nexclip.157342.xyz/releases/test", "https://nexclip.157342.xyz.example.net/api/images/1")) {
            assertNull(route.directUrl(url.toHttpUrl()))
        }
    }

    @Test fun dnsFailureFallsBackAndRechecksAfterCooldown() {
        var clock = 0L
        val route = DirectSyncRoute { clock }
        val hosts = mutableListOf<String>()
        val client = OkHttpClient.Builder().addInterceptor(route).addInterceptor { chain ->
            val request = chain.request()
            hosts.add(request.url.host)
            if (hosts.size == 1) throw UnknownHostException()
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(200).message("OK").body("ok".toResponseBody()).build()
        }.build()
        val request = Request.Builder().url("https://nexclip.157342.xyz/api/health").build()
        repeat(3) { i ->
            if (i == 2) clock = TimeUnit.SECONDS.toNanos(61)
            client.newCall(request).execute().use { assertTrue(it.isSuccessful) }
        }
        assertEquals(listOf("sync.157342.xyz", "nexclip.157342.xyz", "nexclip.157342.xyz", "sync.157342.xyz"), hosts)
    }

    @Test fun writesOnlyFallBackBeforeTransmission() {
        for (failure in listOf(UnknownHostException(), SocketTimeoutException())) {
            val hosts = mutableListOf<String>()
            val client = OkHttpClient.Builder().addInterceptor(DirectSyncRoute()).addInterceptor { chain ->
                val request = chain.request()
                hosts.add(request.url.host)
                if (hosts.size == 1) throw failure
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                    .code(200).message("OK").body("ok".toResponseBody()).build()
            }.build()
            val request = Request.Builder().url("https://nexclip.157342.xyz/api/clipboard")
                .put("test".toRequestBody()).build()
            if (failure is UnknownHostException) {
                client.newCall(request).execute().use { assertTrue(it.isSuccessful) }
                assertEquals(listOf("sync.157342.xyz", "nexclip.157342.xyz"), hosts)
            } else {
                assertThrows(SocketTimeoutException::class.java) { client.newCall(request).execute().close() }
                assertEquals(listOf("sync.157342.xyz"), hosts)
            }
        }
    }

    @Test fun separateApiInstancesUseOneSocketAndIndependentDeviceHeaders() {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { listener ->
            val url = "http://127.0.0.1:${listener.localPort}"
            listener.soTimeout = 4000
            val serve = FutureTask {
                listener.accept().use { socket ->
                    listener.close()
                    socket.soTimeout = 4000
                    val reader = socket.getInputStream().bufferedReader()
                    for (id in listOf("first", "second")) {
                        val headers = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                        assertTrue(headers.contains("X-Device-Id: $id"))
                        assertTrue(headers.contains("X-Device-Token: test-$id"))
                        socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".toByteArray())
                    }
                }
            }
            Thread(serve).start()
            for (id in listOf("first", "second")) {
                assertArrayEquals("ok".toByteArray(), SyncApi(url, id, "test-$id").downloadImage("sample.png"))
            }
            serve.get(5, TimeUnit.SECONDS)
        }
    }
}
