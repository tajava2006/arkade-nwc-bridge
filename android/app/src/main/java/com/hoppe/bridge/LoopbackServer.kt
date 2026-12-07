package com.hoppe.bridge

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

// HTTP/1.1 on 127.0.0.1 for the UI WebView, piped to the worker over a
// message port (APP_DESIGN.md §6.2). It knows no routes: it checks the token
// cookie, frames the request, and writes back whatever the worker streams.
// Just enough HTTP for one local browser: Content-Length request bodies,
// chunked responses, keep-alive.
//
// A response with `Content-Disposition: attachment` (the core's /backup) is
// a download, and a WebView can't save one: it hands the app a URL to fetch
// again, which a POST can't be. So the server keeps the body itself, answers
// the WebView 204 (the page stays put), and gives the file to onDownload.
class LoopbackServer(
    private val token: String,
    private val downloadDir: File,
    private val log: (String) -> Unit,
) {
    /** The worker end of the pipe, as the service wires it. */
    interface Pipe {
        fun sendControl(json: String)
        fun sendData(bytes: ByteArray)
    }

    private sealed class Frame {
        class Head(val status: Int, val headers: List<Pair<String, String>>) : Frame()
        class Data(val bytes: ByteArray) : Frame()
        object End : Frame()
        class Error(val message: String) : Frame()
    }

    private class HttpRequest(
        val method: String,
        val target: String,
        val headers: List<Pair<String, String>>,
        val body: ByteArray?,
    ) {
        fun header(name: String) = headers.firstOrNull { it.first.equals(name, ignoreCase = true) }?.second
    }

    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val port: Int = server.localPort
    private val nextId = AtomicInteger(1)
    private val responses = ConcurrentHashMap<Int, LinkedBlockingQueue<Frame>>()
    private val pipeLock = java.lang.Object()
    @Volatile private var pipe: Pipe? = null
    @Volatile private var ready = false
    @Volatile private var running = true
    @Volatile private var stopped = CountDownLatch(1)
    val inflight: Int get() = responses.size

    /** Why the engine can't run at all (an old WebView), answered to every request. */
    @Volatile var unavailable: String? = null

    /** A finished download: the file (delete it when done), its name and type. */
    @Volatile var onDownload: ((File, String, String) -> Unit)? = null

    /** The worker reported the account its storage holds (an npub). */
    @Volatile var onAccount: ((String) -> Unit)? = null

    fun start() {
        thread(name = "loopback-accept", isDaemon = true) {
            while (running) {
                val sock = try {
                    server.accept()
                } catch (e: IOException) {
                    if (running) log("loopback: accept failed: ${e.message}")
                    break
                }
                thread(name = "loopback-conn", isDaemon = true) { serve(sock) }
            }
        }
        log("loopback: listening on 127.0.0.1:$port")
    }

    fun stop() {
        running = false
        try {
            server.close()
        } catch (_: IOException) {
        }
        detach("server stopped")
    }

    /** A new worker pipe; requests flow once the worker says it is ready. */
    fun attach(p: Pipe) {
        synchronized(pipeLock) {
            pipe = p
            ready = false
            stopped = CountDownLatch(1)
        }
    }

    /**
     * Ask the core to stop; [done] runs on a background thread with whether it
     * confirmed within [ms]. Never wait for this on the main thread: the port
     * delivers through it, so the stop would only leave after the wait.
     */
    fun stopCore(ms: Long, done: (Boolean) -> Unit) {
        val p = synchronized(pipeLock) { if (ready) pipe else null }
        if (p == null) return done(false)
        val latch = stopped
        p.sendControl(JSONObject().put("t", "stop").toString())
        thread(name = "loopback-stop", isDaemon = true) { done(latch.await(ms, TimeUnit.MILLISECONDS)) }
    }

    /** The worker is gone (renderer died, service stopping): fail what's in flight. */
    fun detach(reason: String) {
        synchronized(pipeLock) {
            pipe = null
            ready = false
        }
        for ((_, q) in responses) q.offer(Frame.Error(reason))
    }

    // Called on the pipe's callback thread.
    fun onControl(json: String) {
        val f = try {
            JSONObject(json)
        } catch (e: Exception) {
            return log("loopback: bad control frame")
        }
        when (f.optString("t")) {
            "ready" -> synchronized(pipeLock) {
                ready = true
                pipeLock.notifyAll()
                log("loopback: worker ready")
            }
            "head" -> {
                val hs = f.getJSONArray("headers")
                val list = (0 until hs.length()).map { hs.getJSONArray(it).let { p -> p.getString(0) to p.getString(1) } }
                responses[f.getInt("id")]?.offer(Frame.Head(f.getInt("status"), list))
            }
            "stopped" -> stopped.countDown()
            "account" -> f.optString("npub").takeIf { it.startsWith("npub1") }?.let { onAccount?.invoke(it) }
            "end" -> responses[f.getInt("id")]?.offer(Frame.End)
            "error" -> responses[f.getInt("id")]?.offer(Frame.Error(f.optString("message")))
        }
    }

    fun onData(bytes: ByteArray) {
        if (bytes.size < 4) return
        val id = ByteBuffer.wrap(bytes, 0, 4).int
        responses[id]?.offer(Frame.Data(bytes.copyOfRange(4, bytes.size)))
    }

    private fun awaitPipe(timeoutMs: Long): Pipe? {
        val deadline = System.currentTimeMillis() + timeoutMs
        synchronized(pipeLock) {
            while (!(ready && pipe != null)) {
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) return null
                pipeLock.wait(left)
            }
            return pipe
        }
    }

    private fun serve(sock: Socket) {
        try {
            sock.tcpNoDelay = true
            // An idle keep-alive connection is dropped after a minute; the
            // browser just opens another.
            sock.soTimeout = 60_000
            val input = BufferedInputStream(sock.getInputStream())
            val out = BufferedOutputStream(sock.getOutputStream())
            while (running) {
                val req = try {
                    readRequest(input) ?: break
                } catch (_: SocketTimeoutException) {
                    break
                }
                if (!authorized(req)) {
                    writeSimple(out, 403, "forbidden\n")
                    continue
                }
                val down = unavailable
                if (down != null) {
                    writeSimple(out, 503, "$down\n")
                    continue
                }
                val p = awaitPipe(20_000)
                if (p == null) {
                    writeSimple(out, 503, "the wallet engine is not running\n")
                    continue
                }
                if (!exchange(p, req, sock, input, out)) break
                if (req.header("connection").equals("close", ignoreCase = true)) break
            }
        } catch (e: IOException) {
            // client went away mid-request
        } finally {
            try {
                sock.close()
            } catch (_: IOException) {
            }
        }
    }

    /** One request/response over the pipe. False = the connection is done. */
    private fun exchange(p: Pipe, req: HttpRequest, sock: Socket, input: BufferedInputStream, out: OutputStream): Boolean {
        val id = nextId.getAndIncrement()
        val q = LinkedBlockingQueue<Frame>()
        responses[id] = q
        var headSent = false
        var bodyAllowed = true
        var download: Download? = null
        try {
            val headers = JSONArray()
            for ((k, v) in forwardedHeaders(req)) headers.put(JSONArray().put(k).put(v))
            p.sendControl(
                JSONObject()
                    .put("t", "req").put("id", id).put("method", req.method)
                    .put("url", "http://127.0.0.1:$port${req.target}")
                    .put("headers", headers)
                    .put("body", req.body != null)
                    .toString(),
            )
            req.body?.let { body ->
                p.sendData(ByteBuffer.allocate(4 + body.size).putInt(id).put(body).array())
            }
            while (true) {
                // A long body (the /events SSE) can go quiet for minutes, and
                // a page that left only shows as a failed write. Look for the
                // close while waiting, so the core drops the stream promptly.
                val f = q.poll(5, TimeUnit.SECONDS)
                if (f == null) {
                    if (peerClosed(sock, input)) throw IOException("client closed the connection")
                    continue
                }
                when (f) {
                    is Frame.Head -> {
                        download = Download.of(f, downloadDir)
                        if (download == null) {
                            bodyAllowed = req.method != "HEAD" && f.status != 204 && f.status != 304
                            writeHead(out, f.status, f.headers, bodyAllowed)
                            headSent = true
                        }
                    }
                    is Frame.Data -> if (download != null) {
                        download.out.write(f.bytes)
                    } else if (bodyAllowed) {
                        out.write("${Integer.toHexString(f.bytes.size)}\r\n".toByteArray(Charsets.ISO_8859_1))
                        out.write(f.bytes)
                        out.write(CRLF)
                        out.flush()
                    }
                    is Frame.End -> {
                        if (download != null) {
                            download.out.close()
                            writeHead(out, 204, emptyList(), false)
                            val handler = onDownload
                            if (handler == null) {
                                log("loopback: download ${download.name} with nobody to take it — dropped")
                                download.file.delete()
                            } else {
                                handler(download.file, download.name, download.mime)
                            }
                            download = null
                            return true
                        }
                        if (bodyAllowed) out.write("0\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
                        out.flush()
                        return true
                    }
                    is Frame.Error -> {
                        if (headSent) return false // mid-body: only closing tells the browser
                        writeSimple(out, 502, "${f.message}\n")
                        return true
                    }
                }
            }
        } catch (e: IOException) {
            // The browser closed the connection (a tab left an SSE stream):
            // tell the worker so the core drops the stream.
            p.sendControl(JSONObject().put("t", "abort").put("id", id).toString())
            return false
        } finally {
            responses.remove(id)
            download?.let {
                it.out.close()
                it.file.delete()
            }
        }
    }

    private class Download(val file: File, val out: FileOutputStream, val name: String, val mime: String) {
        companion object {
            private val FILENAME = Regex("filename=\"([^\"]+)\"")

            fun of(head: Frame.Head, dir: File): Download? {
                fun header(n: String) = head.headers.firstOrNull { it.first.equals(n, ignoreCase = true) }?.second
                val disposition = header("content-disposition") ?: return null
                if (head.status != 200 || !disposition.trim().startsWith("attachment", ignoreCase = true)) return null
                val name = FILENAME.find(disposition)?.groupValues?.get(1)
                    ?.replace(Regex("[^A-Za-z0-9._-]"), "_") ?: "download"
                dir.mkdirs()
                val file = File.createTempFile("dl-", ".part", dir)
                return Download(file, FileOutputStream(file), name, header("content-type") ?: "application/octet-stream")
            }
        }
    }

    // A browser sends nothing on a connection while its response is still
    // coming (no pipelining), so a read here returns only EOF: the page left.
    private fun peerClosed(sock: Socket, input: BufferedInputStream): Boolean {
        val timeout = sock.soTimeout
        return try {
            sock.soTimeout = 1
            input.mark(1)
            if (input.read() < 0) {
                true
            } else {
                input.reset()
                false
            }
        } catch (_: SocketTimeoutException) {
            false
        } finally {
            sock.soTimeout = timeout
        }
    }

    // The token cookie is ours: check it here and keep it out of the worker.
    private fun forwardedHeaders(req: HttpRequest): List<Pair<String, String>> =
        req.headers.mapNotNull { (k, v) ->
            if (!k.equals("cookie", ignoreCase = true)) return@mapNotNull k to v
            val rest = v.split(';').map { it.trim() }.filter { !it.startsWith("$COOKIE=") && it.isNotEmpty() }
            if (rest.isEmpty()) null else k to rest.joinToString("; ")
        }

    private fun authorized(req: HttpRequest): Boolean {
        val cookies = req.headers.filter { it.first.equals("cookie", ignoreCase = true) }
            .flatMap { it.second.split(';') }.map { it.trim() }
        val presented = cookies.firstOrNull { it.startsWith("$COOKIE=") }?.substringAfter('=') ?: return false
        return MessageDigest.isEqual(presented.toByteArray(), token.toByteArray())
    }

    private fun readRequest(input: InputStream): HttpRequest? {
        val line = readLine(input) ?: return null
        if (line.isEmpty()) return readRequest(input)
        val parts = line.split(' ')
        if (parts.size < 3) throw IOException("bad request line")
        val headers = mutableListOf<Pair<String, String>>()
        while (true) {
            val h = readLine(input) ?: throw IOException("eof in headers")
            if (h.isEmpty()) break
            val i = h.indexOf(':')
            if (i > 0) headers += h.substring(0, i).trim() to h.substring(i + 1).trim()
        }
        val length = headers.firstOrNull { it.first.equals("content-length", ignoreCase = true) }?.second?.toIntOrNull() ?: 0
        if (headers.any { it.first.equals("transfer-encoding", ignoreCase = true) }) {
            throw IOException("chunked request bodies are not supported")
        }
        val body = if (length > 0) {
            val buf = ByteArray(length)
            var read = 0
            while (read < length) {
                val n = input.read(buf, read, length - read)
                if (n < 0) throw IOException("eof in body")
                read += n
            }
            buf
        } else null
        return HttpRequest(parts[0], parts[1], headers, body)
    }

    private fun readLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val c = input.read()
            if (c < 0) return if (sb.isEmpty()) null else sb.toString()
            if (c == '\n'.code) return sb.toString().trimEnd('\r')
            sb.append(c.toChar())
            if (sb.length > 16_384) throw IOException("header line too long")
        }
    }

    private fun writeHead(out: OutputStream, status: Int, headers: List<Pair<String, String>>, body: Boolean) {
        val sb = StringBuilder("HTTP/1.1 $status ${reason(status)}\r\n")
        for ((k, v) in headers) {
            if (k.lowercase() in HOP_BY_HOP) continue
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        if (body) sb.append("Transfer-Encoding: chunked\r\n") else sb.append("Content-Length: 0\r\n")
        sb.append("Connection: keep-alive\r\n\r\n")
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        out.flush()
    }

    private fun writeSimple(out: OutputStream, status: Int, text: String) {
        val bytes = text.toByteArray()
        out.write(
            ("HTTP/1.1 $status ${reason(status)}\r\nContent-Type: text/plain; charset=utf-8\r\n" +
                "Content-Length: ${bytes.size}\r\nConnection: keep-alive\r\n\r\n").toByteArray(Charsets.ISO_8859_1),
        )
        out.write(bytes)
        out.flush()
    }

    private fun reason(status: Int) = when (status) {
        200 -> "OK"
        204 -> "No Content"
        303 -> "See Other"
        304 -> "Not Modified"
        400 -> "Bad Request"
        403 -> "Forbidden"
        404 -> "Not Found"
        500 -> "Internal Server Error"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        else -> "Status"
    }

    companion object {
        const val COOKIE = "bridge_token"
        private val CRLF = "\r\n".toByteArray(Charsets.ISO_8859_1)
        private val HOP_BY_HOP = setOf("connection", "keep-alive", "transfer-encoding", "content-length", "upgrade")
    }
}
