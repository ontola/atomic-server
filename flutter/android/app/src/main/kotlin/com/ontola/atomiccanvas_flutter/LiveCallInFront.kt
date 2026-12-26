package com.ontola.atomiccanvas_flutter

import android.content.ComponentName
import android.content.pm.PackageManager
import android.view.WindowManager
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import io.flutter.embedding.android.FlutterActivity

/**
 * Takes the place of [LiveCallService] in a build without it: the store build,
 * until Google Play has approved the service (PLAY.md, "Live voice calls").
 * Android then silences the microphone once the app is not in front, so the
 * screen stays on during a call, and the call ends when the app is left.
 *
 * Main thread only.
 */
class LiveCallInFront(private val activity: FlutterActivity) {
    private var onEnd: ((String) -> Unit)? = null

    /**
     * Stopped, not paused: a permission question or the notification shade
     * over the app does not end the call.
     */
    private val observer = LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_STOP) onEnd?.invoke("end")
    }

    /** Throws when the app is not in front. [onEnd] gets `end` when it no longer is. */
    fun start(onEnd: (String) -> Unit) {
        check(activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) { "not in front" }
        this.onEnd = onEnd
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        activity.lifecycle.addObserver(observer)
    }

    fun stop() {
        onEnd = null
        activity.lifecycle.removeObserver(observer)
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    companion object {
        /** Null when this build has [LiveCallService]. */
        fun ifNeeded(activity: FlutterActivity): LiveCallInFront? = try {
            activity.packageManager.getServiceInfo(ComponentName(activity, LiveCallService::class.java), 0)
            null
        } catch (_: PackageManager.NameNotFoundException) {
            LiveCallInFront(activity)
        }
    }
}
