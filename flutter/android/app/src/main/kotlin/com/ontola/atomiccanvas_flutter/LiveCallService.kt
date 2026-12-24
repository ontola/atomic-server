package com.ontola.atomiccanvas_flutter

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps a live voice call going with the screen off or another app in front:
 * a foreground service of type microphone, whose notification says that the
 * microphone is on and ends the call. It does nothing itself; the audio is
 * [LiveAudio]'s. It ends with the app's task.
 */
class LiveCallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_END) {
            onEnd?.invoke()
            return START_NOT_STICKY
        }
        // Always, also when the call ended meanwhile: Android stops an app
        // whose foreground service never shows its notification.
        try {
            ServiceCompat.startForeground(
                this,
                ID,
                notification(intent),
                if (Build.VERSION.SDK_INT >= 30) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0,
            )
        } catch (e: Exception) {
            // The call goes on while the app is in front.
            Log.w("atomic.live", "no foreground service", e)
            stopSelf()
            return START_NOT_STICKY
        }
        running = true
        if (!wanted) finish()
        return START_NOT_STICKY
    }

    private fun finish() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        super.onDestroy()
    }

    private fun notification(intent: Intent?): android.app.Notification {
        val title = intent?.getStringExtra("title") ?: ""
        if (Build.VERSION.SDK_INT >= 26) {
            // Low: it shows, but makes no sound.
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, title, NotificationManager.IMPORTANCE_LOW)
            )
        }
        val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
        }
        val end = PendingIntent.getService(
            this, 1,
            Intent(this, LiveCallService::class.java).setAction(ACTION_END),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_live_call)
            .setContentTitle(title)
            .setContentText(intent?.getStringExtra("body"))
            .setContentIntent(open)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, intent?.getStringExtra("end"), end)
            .build()
    }

    companion object {
        private const val ID = 4201
        private const val CHANNEL = "live-call"
        private const val ACTION_END = "com.ontola.atomiccanvas_flutter.END_LIVE_CALL"

        // Main thread only.
        private var onEnd: (() -> Unit)? = null
        private var wanted = false
        private var running = false

        /** Throws when Android does not allow it now. */
        fun start(context: Context, title: String, body: String, end: String, onEnd: () -> Unit) {
            ContextCompat.startForegroundService(
                context,
                Intent(context, LiveCallService::class.java)
                    .putExtra("title", title)
                    .putExtra("body", body)
                    .putExtra("end", end),
            )
            this.onEnd = onEnd
            wanted = true
        }

        fun stop(context: Context) {
            onEnd = null
            wanted = false
            // Not before it showed its notification: Android would count that
            // as a crash. onStartCommand then sees that it is not wanted.
            if (running) context.stopService(Intent(context, LiveCallService::class.java))
        }
    }
}
