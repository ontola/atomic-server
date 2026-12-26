package com.ontola.atomiccanvas_flutter

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Bundle
import androidx.core.view.WindowCompat
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import com.eyedeadevelopment.fluttertts.FlutterTtsPlugin
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugins.webviewflutter.WebViewFlutterAndroidExternalApi

class MainActivity: FlutterActivity() {
    private val CHANNEL = "app.atomicdata.app/deeplink"
    private val NETWORK_CHANNEL = "app.atomicdata.app/network"
    private var dartListening = false
    private var initialLink: String? = null
    private var channel: MethodChannel? = null
    private var networkChannel: MethodChannel? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    /**
     * What Dart asks on the startup channel (lib/atomic/startup_timings.dart):
     * when this cold start began (epoch ms), or false when it is not one.
     */
    private var coldStart: Any = false

    companion object {
        /** An activity was already made in this process: a warm start. */
        private var started = false

        /**
         * A process this old was not started for this activity, but earlier,
         * by the background sync task.
         */
        private const val COLD_START_MAX_MS = 5000L
    }

    private fun noteStart() {
        val age = SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()
        if (!started && age <= COLD_START_MAX_MS) coldStart = System.currentTimeMillis() - age
        started = true
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Before the engine, which runs `main`.
        noteStart()
        super.onCreate(savedInstanceState)
        styleNavigationBar()
    }

    /**
     * The bar until Flutter's first frame: the launch screen's background, with
     * light buttons in dark mode and dark ones in light mode. From then on Flutter owns it
     * (main.dart), following the app's own theme, which can differ from the
     * system's. Do not restyle it here on a configuration change: that set
     * light buttons on the light bar whenever the phone was dark and the app
     * light, and Flutter never sent its style again.
     */
    private fun styleNavigationBar() {
        val dark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        window.navigationBarColor = getColor(R.color.launch_background)
        if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
        WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = !dark
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        holdBackTts(flutterEngine)
        answerKeyboard(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "app.atomicdata.app/startup")
            .setMethodCallHandler { call, result ->
                if (call.method == "coldStart") result.success(coldStart) else result.notImplemented()
            }
        networkChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, NETWORK_CHANNEL)
        networkChannel?.setMethodCallHandler { call, result ->
            if (call.method == "isMetered") result.success(isMetered()) else result.notImplemented()
        }
        dartListening = false
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL)
        channel?.setMethodCallHandler { call, result ->
            when (call.method) {
                "getInitialLink" -> {
                    dartListening = true
                    result.success(initialLink)
                    initialLink = null
                }
                "getDeviceName" -> {
                    result.success(Build.MODEL ?: "Android")
                }
                else -> result.notImplemented()
            }
        }
        // Check if launched from a deep link
        handleIntent(intent)
    }

    /**
     * flutter_tts creates a TextToSpeech when the engine attaches and reads
     * every voice on the main thread (about a second of each start), for a
     * feature only voice mode uses. It is taken out again here and added when
     * Dart asks for it just before the first utterance (PluginSpeechOutput).
     */
    private fun holdBackTts(flutterEngine: FlutterEngine) {
        flutterEngine.plugins.remove(FlutterTtsPlugin::class.java)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "atomic_chat/tts")
            .setMethodCallHandler { call, result ->
                if (call.method != "ensure") return@setMethodCallHandler result.notImplemented()
                if (!flutterEngine.plugins.has(FlutterTtsPlugin::class.java)) {
                    flutterEngine.plugins.add(FlutterTtsPlugin())
                }
                result.success(null)
            }
    }

    /** `WebViewEmbedPage.showKeyboard` (packages/atomic_embed). */
    private fun answerKeyboard(flutterEngine: FlutterEngine) {
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "atomic_embed/keyboard")
            .setMethodCallHandler { call, result ->
                if (call.method != "show") return@setMethodCallHandler result.notImplemented()
                val id = (call.arguments as Number).toLong()
                val view = WebViewFlutterAndroidExternalApi.getWebView(flutterEngine, id)
                result.success(if (view == null) "no web view" else showKeyboard(view))
            }
    }

    /**
     * Gives [view] the focus and asks for the keyboard; answers how far that
     * is. The page hears of the focus and says a moment later that it has a
     * text field; until then Android refuses the keyboard.
     */
    private fun showKeyboard(view: WebView): String {
        val keyboard = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        if (!view.hasFocus()) {
            return if (view.requestFocus()) "focused" else "no focus"
        }
        if (!view.onCheckIsTextEditor()) return "no text field"
        // Up for this view, not still closing for another one.
        val shown = ViewCompat.getRootWindowInsets(view)?.isVisible(WindowInsetsCompat.Type.ime()) == true
        if (shown && keyboard.isActive(view)) return "up"
        return if (keyboard.showSoftInput(view, 0)) "asked" else "refused"
    }

    /**
     * While the app is in front, Iroh's endpoint runs: hold a MulticastLock so
     * its mDNS (local network discovery) receives the other devices' answers
     * (Android drops multicast to apps without one), and tell Dart when the
     * network changes, so the device search looks again at once and files that
     * wait for wifi (lib/atomic/network_meter.dart) go.
     */
    override fun onStart() {
        super.onStart()
        try {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            multicastLock = wifi.createMulticastLock("atomic-iroh-mdns").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (e: Exception) {
            android.util.Log.w("atomic", "MulticastLock not acquired: $e")
        }
        if (Build.VERSION.SDK_INT >= 24) try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val callback = object : ConnectivityManager.NetworkCallback() {
                private var first = true
                override fun onAvailable(network: Network) {
                    // The first call is the network that was already there.
                    if (first) { first = false; return }
                    notifyNetworkChanged()
                }
                override fun onLost(network: Network) = notifyNetworkChanged()

                // Comes after onAvailable, and when the person marks a wifi
                // network as metered.
                private var metered: Boolean? = null
                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                    val now = !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
                    val before = metered
                    metered = now
                    if (before != null && before != now) notifyNetworkChanged()
                }
            }
            cm.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        } catch (e: Exception) {
            android.util.Log.w("atomic", "Network callback not registered: $e")
        }
    }

    override fun onStop() {
        try { multicastLock?.release() } catch (_: Exception) {}
        multicastLock = null
        networkCallback?.let {
            try {
                (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager)
                    .unregisterNetworkCallback(it)
            } catch (_: Exception) {}
        }
        networkCallback = null
        super.onStop()
    }

    /** Mobile data, a hotspot or a network marked as metered; also when unknown. */
    private fun isMetered(): Boolean = try {
        (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).isActiveNetworkMetered
    } catch (e: Exception) {
        true
    }

    private fun notifyNetworkChanged() {
        runOnUiThread { networkChannel?.invokeMethod("changed", null) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW) {
            val uri = intent.data?.toString()
            if (uri != null && (
                    // A device to pair with, or a task that the watch opens here.
                    uri.startsWith("did:ad:") ||
                    uri.startsWith("atomic:") && !uri.startsWith("atomic://") ||
                    // The mailed sign-in App Link; Dart checks the host again.
                    uri.startsWith("https://atomic.place/signin")
                )) {
                if (dartListening) {
                    channel?.invokeMethod("onNewLink", uri)
                } else {
                    initialLink = uri
                }
            }
        }
    }
}
