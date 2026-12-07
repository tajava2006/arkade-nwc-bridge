package com.hoppe.bridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.util.AtomicFile
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebMessagePortCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.SecureRandom

// The wallet engine's home (APP_DESIGN.md §4, §8.1): a foreground service
// that owns a WebView no Activity ever shows. Its page starts a module
// worker, and the worker runs the core. The UI is a separate WebView
// (MainActivity) that reaches the core through LoopbackServer and a message
// port — closing or swiping the UI away leaves the engine running.
class HostService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private var webView: WebView? = null
    private var pipeThread: HandlerThread? = null
    private var pipeHandler: Handler? = null
    private var hostPort: WebMessagePortCompat? = null
    private var rendererRestarts = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        val webViewVersion = WebViewCompat.getCurrentWebViewPackage(this)?.versionName ?: "none"
        HostLog.append(this, "service onCreate sdk=${Build.VERSION.SDK_INT} webview=$webViewVersion device=${Build.MANUFACTURER}/${Build.MODEL}")
        createChannel()

        val t = HandlerThread("bridge-pipe").apply { start() }
        pipeThread = t
        pipeHandler = Handler(t.looper)
        // New every start: the UI sets it as a cookie before it loads anything,
        // and any other app on the device that finds the port gets 403.
        val tok = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
        val downloads = File(cacheDir, "downloads").apply { deleteRecursively() }
        val server = LoopbackServer(tok, downloads) { HostLog.append(this, it) }
        server.onAccount = ::recordAccount
        server.start()
        token = tok
        loopback = server

        // OPFS sync access handles arrived in Chrome 102; below that the core
        // has no storage, so say so instead of starting half a wallet.
        val major = webViewVersion.substringBefore('.').toIntOrNull() ?: 0
        if (major < MIN_CHROME) {
            server.unavailable = "This app needs Android System WebView $MIN_CHROME or newer (found $webViewVersion). Update it from the Play Store."
            HostLog.append(this, "webview $webViewVersion below $MIN_CHROME — engine not started")
        } else {
            createWebView()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        HostLog.append(this, "onStartCommand systemRestart=${intent == null}")
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        HostLog.append(this, "task removed — engine keeps running")
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isRunning = false
        HostLog.append(this, "service onDestroy")
        // The core gets a few seconds to close its streams cleanly; past that
        // it's a kill, which it survives anyway (APP_DESIGN.md §8.2). The
        // wait happens off the main thread — the stop travels through it —
        // and the teardown after, on what this instance owned: a restart
        // in the meantime is a new instance with its own (worker.ts retries
        // the storage while the old worker lets go of it).
        val server = loopback
        val wv = webView
        val port = hostPort
        val thread = pipeThread
        webView = null
        hostPort = null
        loopback = null
        token = null
        val ctx = applicationContext
        val teardown = { clean: Boolean ->
            main.post {
                HostLog.append(ctx, if (clean) "core stopped" else "core did not confirm stop within ${STOP_WAIT_MS} ms")
                port?.close()
                wv?.let {
                    it.stopLoading()
                    it.removeJavascriptInterface("HostBridge")
                    it.destroy()
                }
                server?.stop()
                thread?.quitSafely()
            }
        }
        if (server == null) teardown(false) else server.stopCore(STOP_WAIT_MS) { teardown(it) }
        super.onDestroy()
    }

    private fun createWebView() {
        val loader = WebViewAssetLoader.Builder().addPathHandler("/assets/", AssetsHandler(this)).build()
        val wv = WebView(applicationContext)
        // The default policy waives the renderer's priority while the view is
        // not visible — and this one never is — which lets Android treat the
        // renderer as cached and freeze it. Hold it at IMPORTANT.
        wv.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        wv.settings.javaScriptEnabled = true
        wv.settings.domStorageEnabled = true
        wv.settings.allowFileAccess = false
        wv.settings.allowContentAccess = false
        wv.addJavascriptInterface(Bridge(), "HostBridge")
        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun onPageFinished(view: WebView, url: String) {
                if (view === webView) connectPort(view)
            }

            // Every WebView in the app shares one renderer process (the UI's
            // too). Returning true keeps the app alive when it dies; the core
            // starts over in a new one, as after any kill.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                rendererRestarts++
                HostLog.append(this@HostService, "renderer gone crash=${detail.didCrash()} priority=${detail.rendererPriorityAtExit()} restarts=$rendererRestarts")
                loopback?.detach("the wallet engine is restarting")
                destroyWebView()
                main.postDelayed({ if (isRunning) createWebView() }, 2_000)
                return true
            }
        }
        wv.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                HostLog.append(this@HostService, "page ${m.messageLevel()} ${m.message()} @${m.sourceId()}:${m.lineNumber()}")
                return true
            }
        }
        wv.loadUrl("https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/web/host.html")
        webView = wv
    }

    // A fresh channel per page load: our end feeds LoopbackServer, the other
    // goes to the page with the init, and the page moves it to the worker.
    private fun connectPort(wv: WebView) {
        val server = loopback ?: return
        val handler = pipeHandler ?: return
        hostPort?.close()
        val (mine, theirs) = WebViewCompat.createWebMessageChannel(wv)
        mine.setWebMessageCallback(handler, object : WebMessagePortCompat.WebMessageCallbackCompat() {
            override fun onMessage(port: WebMessagePortCompat, message: WebMessageCompat?) {
                when (message?.type) {
                    WebMessageCompat.TYPE_STRING -> message.data?.let { server.onControl(it) }
                    WebMessageCompat.TYPE_ARRAY_BUFFER -> server.onData(message.arrayBuffer)
                }
            }
        })
        server.attach(object : LoopbackServer.Pipe {
            override fun sendControl(json: String) {
                handler.post { mine.postMessage(WebMessageCompat(json)) }
            }
            override fun sendData(bytes: ByteArray) {
                handler.post { mine.postMessage(WebMessageCompat(bytes)) }
            }
        })
        hostPort = mine
        val init = JSONObject()
            .put("t", "init")
            .put("httpPort", server.port)
            .put("overrides", readOverrides())
            .put("account", readAccount() ?: JSONObject.NULL)
        WebViewCompat.postWebMessage(wv, WebMessageCompat(init.toString(), arrayOf(theirs)), Uri.parse("https://${WebViewAssetLoader.DEFAULT_DOMAIN}"))
    }

    // The desktop's data/config.json, for development: a debug build reads
    // files/config.json if someone put one there (adb run-as). A user never
    // has one, and the core runs on its defaults.
    private fun readOverrides(): JSONObject {
        val f = File(filesDir, "config.json")
        if (!f.exists()) return JSONObject()
        return try {
            JSONObject(f.readText()).also { HostLog.append(this, "config: overrides from files/config.json: ${it.keys().asSequence().toList()}") }
        } catch (e: Exception) {
            HostLog.append(this, "config: files/config.json unreadable (${e.message}) — defaults")
            JSONObject()
        }
    }

    // The account the worker's storage holds, recorded here in the app's own
    // files, outside the WebView's storage. If that storage is ever evicted
    // (APP_DESIGN.md §5.3), the next start passes this to the core, which then
    // offers a restore instead of a fresh wallet. "Clear storage" deletes both.
    private fun accountFile() = AtomicFile(File(filesDir, "account.json"))

    private fun readAccount(): String? = try {
        JSONObject(String(accountFile().readFully())).optString("npub").takeIf { it.startsWith("npub1") }
    } catch (_: Exception) {
        null
    }

    private fun recordAccount(npub: String) {
        if (readAccount() == npub) return
        val file = accountFile()
        val out = file.startWrite()
        try {
            out.write(JSONObject().put("npub", npub).toString().toByteArray())
            file.finishWrite(out)
            HostLog.append(this, "account recorded: $npub")
        } catch (e: IOException) {
            file.failWrite(out)
            HostLog.append(this, "account record failed: ${e.message}")
        }
    }

    private fun destroyWebView() {
        hostPort?.close()
        hostPort = null
        webView?.let {
            it.stopLoading()
            it.removeJavascriptInterface("HostBridge")
            it.destroy()
        }
        webView = null
    }

    private inner class Bridge {
        @JavascriptInterface
        fun log(line: String) = HostLog.append(this@HostService, line)
    }

    private fun createChannel() {
        val channel = NotificationChannel(CHANNEL_ID, "Wallet engine", NotificationManager.IMPORTANCE_LOW)
        channel.description = "Shown while the wallet engine runs in the background"
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    // Liveness only, never amounts (APP_DESIGN.md §8.1).
    private fun buildNotification(): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Bridge")
            .setContentText("Wallet engine running")
            .setContentIntent(open)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .build()
    }

    companion object {
        @Volatile
        var isRunning = false
            private set
        @Volatile
        var loopback: LoopbackServer? = null
            private set
        @Volatile
        var token: String? = null
            private set
        private const val MIN_CHROME = 102
        private const val STOP_WAIT_MS = 4_000L
        private const val NOTIFICATION_ID = 1
        private const val CHANNEL_ID = "engine"
    }
}

// WebViewAssetLoader's stock handler guesses MIME types from the extension and
// doesn't know .wasm; module scripts and wasm streaming both check the type.
class AssetsHandler(private val ctx: Context) : WebViewAssetLoader.PathHandler {
    override fun handle(path: String): WebResourceResponse? {
        val mime = when (path.substringAfterLast('.', "")) {
            "html" -> "text/html"
            "js", "mjs" -> "text/javascript"
            "wasm" -> "application/wasm"
            "json" -> "application/json"
            else -> "application/octet-stream"
        }
        return try {
            WebResourceResponse(mime, if (mime.startsWith("text/")) "utf-8" else null, ctx.assets.open(path))
        } catch (_: IOException) {
            HostLog.append(ctx, "asset missing: $path")
            null
        }
    }
}
