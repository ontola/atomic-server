package com.ontola.atomiccanvas_flutter

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.PowerManager
import android.os.Process
import android.util.Log
import io.flutter.embedding.android.FlutterActivity
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.ArrayDeque

/**
 * The microphone and the speaker of a live voice call (`NativeLiveAudio` in
 * packages/atomic_chat): 16-bit mono PCM at 24 kHz both ways, on one audio
 * session in communication mode, so that the device takes its own sound out
 * of what the microphone hears.
 *
 * Starting and stopping happen on [control], one at a time; reading and
 * writing each have a thread of their own. Results and events go to Dart on
 * the main thread.
 */
class LiveAudio(activity: FlutterActivity, messenger: BinaryMessenger) :
    MethodChannel.MethodCallHandler, EventChannel.StreamHandler {

    private val context = activity.applicationContext

    /** Null when the build has [LiveCallService]. */
    private val inFront = LiveCallInFront.ifNeeded(activity)
    private val main = Handler(Looper.getMainLooper())
    private val controlThread = HandlerThread("live-audio").apply { start() }
    private val control = Handler(controlThread.looper)
    private val methods = MethodChannel(messenger, "atomic_chat/live_audio")
    private val frames = EventChannel(messenger, "atomic_chat/live_audio/events")

    /** Main thread only. */
    private var sink: EventChannel.EventSink? = null

    /** Written on [control]; `play` and `flush` read it on the main thread. */
    @Volatile private var call: Call? = null

    /**
     * Counts the starts, on the main thread. What ends a call may only take
     * the service away when no next call has asked for it since.
     */
    private var starts = 0

    init {
        methods.setMethodCallHandler(this)
        frames.setStreamHandler(this)
    }

    /** The engine goes away: nothing may keep listening. */
    fun dispose() {
        methods.setMethodCallHandler(null)
        frames.setStreamHandler(null)
        sink = null
        val number = starts
        control.post { release(number) }
        controlThread.quitSafely()
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        sink = events
    }

    /** Dart is no longer there to hear the microphone (also a hot restart). */
    override fun onCancel(arguments: Any?) {
        sink = null
        val number = starts
        control.post { release(number) }
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "available" -> result.success(
                context.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)
            )
            "start" -> {
                // Here, while the app is in front: Android 14 lets a service
                // use the microphone only when it was started from there.
                if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
                    PackageManager.PERMISSION_GRANTED
                ) return result.error("denied", null, null)
                val onEnd = { why: String -> emit(mapOf("event" to why)) }
                try {
                    if (inFront != null) inFront.start(onEnd) else LiveCallService.start(
                        context,
                        title = call.argument("title") ?: "",
                        body = call.argument("body") ?: "",
                        end = call.argument("end") ?: "",
                        onEnd = onEnd,
                    )
                } catch (e: Exception) {
                    Log.w(TAG, "the call may not start now", e)
                    return result.error("failed", null, null)
                }
                val number = ++starts
                control.post {
                    release()
                    val started = Call(number)
                    this@LiveAudio.call = started
                    val error = started.start()
                    if (error != null) release(number)
                    main.post {
                        if (error == null) result.success(null) else result.error(error, null, null)
                    }
                }
            }
            "play" -> {
                (call.arguments as? ByteArray)?.let { this.call?.play(it) }
                result.success(null)
            }
            "flush" -> {
                this.call?.flush()
                result.success(null)
            }
            "stop" -> {
                val number = starts
                control.post {
                    release(number)
                    main.post { result.success(null) }
                }
            }
            else -> result.notImplemented()
        }
    }

    /** On [control]. Of start [number], the service goes too. */
    private fun release(number: Int? = null) {
        call?.stop()
        call = null
        if (number != null) main.post {
            if (number != starts) return@post
            if (inFront != null) inFront.stop() else LiveCallService.stop(context)
        }
    }

    private fun emit(event: Any) {
        main.post { sink?.success(event) }
    }

    private inner class Call(private val number: Int) {
        private val manager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        private val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()

        @Volatile private var running = false
        private var record: AudioRecord? = null
        private var track: AudioTrack? = null
        private val effects = mutableListOf<AudioEffect>()
        private val threads = mutableListOf<Thread>()
        private var focus: AudioFocusRequest? = null
        private var focusHeld = false
        private var previousMode: Int? = null
        @Suppress("DEPRECATION")
        private var previousSpeaker = false
        private var scoStarted = false
        private var wakeLock: PowerManager.WakeLock? = null
        private var lastRoute: String? = null

        /** What Dart gave and was not written yet. Its own lock. */
        private val queue = ArrayDeque<ByteArray>()
        private var generation = 0

        private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
            // A phone call, or another app that takes the sound for itself. A
            // notification that may play over us does not end the call.
            if (change == AudioManager.AUDIOFOCUS_LOSS ||
                change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
            ) lost("busy")
        }

        private val devices = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = reroute()
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = reroute()
        }

        private fun reroute() {
            if (running) route()
        }

        /** Null when both directions run, else the error's code. */
        fun start(): String? = try {
            if (manager.mode == AudioManager.MODE_IN_CALL || manager.mode == AudioManager.MODE_RINGTONE) {
                "busy"
            } else if (!takeFocus()) {
                "busy"
            } else {
                open()
                null
            }
        } catch (e: Exception) {
            Log.w(TAG, "could not start", e)
            "failed"
        }

        // The permission was checked in onMethodCall.
        @SuppressLint("MissingPermission")
        private fun open() {
            previousMode = manager.mode
            @Suppress("DEPRECATION")
            previousSpeaker = manager.isSpeakerphoneOn
            manager.mode = AudioManager.MODE_IN_COMMUNICATION
            route()

            val inSize = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, ENCODING)
            val outSize = AudioTrack.getMinBufferSize(RATE, AudioFormat.CHANNEL_OUT_MONO, ENCODING)
            check(inSize > 0 && outSize > 0) { "24 kHz is not supported" }
            val record = AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                RATE, AudioFormat.CHANNEL_IN_MONO, ENCODING,
                maxOf(inSize, MIC_BYTES * 4),
            )
            this.record = record
            check(record.state == AudioRecord.STATE_INITIALIZED) { "no microphone" }
            // The source has these built in on most devices; asking for them
            // too turns them on where it does not.
            val session = record.audioSessionId
            if (AcousticEchoCanceler.isAvailable()) {
                AcousticEchoCanceler.create(session)?.let { it.enabled = true; effects += it }
            }
            if (NoiseSuppressor.isAvailable()) {
                NoiseSuppressor.create(session)?.let { it.enabled = true; effects += it }
            }
            val track = AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setSampleRate(RATE)
                        .setEncoding(ENCODING)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build()
                )
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(maxOf(outSize, PLAY_BYTES * 2))
                .setSessionId(session)
                .build()
            this.track = track
            check(track.state == AudioTrack.STATE_INITIALIZED) { "no speaker" }

            wakeLock = (context.getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "atomic:live-call")
                // A little over the longest session there is.
                .apply { setReferenceCounted(false); acquire(35 * 60 * 1000L) }
            record.startRecording()
            check(record.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "microphone in use" }
            track.play()
            running = true
            manager.registerAudioDeviceCallback(devices, control)
            threads += audioThread("live-mic") { listen(record) }
            threads += audioThread("live-speaker") { speak(track) }
        }

        private fun audioThread(name: String, body: () -> Unit) = Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
            try {
                body()
            } catch (e: Exception) {
                Log.w(TAG, "$name stopped", e)
                lost("failed")
            }
        }, name).apply { start() }

        private fun listen(record: AudioRecord) {
            while (running) {
                // A new array each time: it is handed over to the main thread.
                val chunk = ByteArray(MIC_BYTES)
                var filled = 0
                while (running && filled < chunk.size) {
                    val n = record.read(chunk, filled, chunk.size - filled)
                    if (n <= 0) {
                        if (running) lost("failed")
                        return
                    }
                    filled += n
                }
                if (running) emit(chunk)
            }
        }

        /**
         * Writes small pieces, so that [flush] is heard at once, and silence
         * while there is nothing: the track then never underruns, and the echo
         * canceller always has a reference.
         */
        private fun speak(track: AudioTrack) {
            val silence = ByteArray(PLAY_BYTES)
            var piece: ByteArray? = null
            var at = 0
            var mine = 0
            while (running) {
                synchronized(queue) {
                    if (mine != generation) {
                        mine = generation
                        piece = null
                        // Also what the track itself still holds.
                        track.pause()
                        track.flush()
                        track.play()
                    }
                    if (piece == null) {
                        piece = queue.poll()
                        at = 0
                    }
                }
                val now = piece
                if (now == null) {
                    if (track.write(silence, 0, silence.size) < 0 && running) return lost("failed")
                    continue
                }
                val n = track.write(now, at, minOf(PLAY_BYTES, now.size - at))
                if (n < 0) {
                    if (running) lost("failed")
                    return
                }
                at += n
                if (at >= now.size) piece = null
            }
        }

        fun play(pcm: ByteArray) {
            // Whole samples only: half of one would shift all that follows.
            if (pcm.size < 2 || pcm.size % 2 != 0) return
            synchronized(queue) { queue.add(pcm) }
        }

        fun flush() = synchronized(queue) {
            queue.clear()
            generation++
            Unit
        }

        /** The call cannot go on: Dart ends it, which releases everything. */
        private fun lost(why: String) {
            if (!running) return
            running = false
            emit(mapOf("event" to why))
            // Not left to Dart alone: the microphone is off either way.
            control.post { if (call === this) release(number) }
        }

        private fun takeFocus(): Boolean {
            val granted = if (Build.VERSION.SDK_INT >= 26) {
                val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                    .setAudioAttributes(attributes)
                    .setOnAudioFocusChangeListener(focusListener, main)
                    .build()
                focus = request
                manager.requestAudioFocus(request)
            } else {
                @Suppress("DEPRECATION")
                manager.requestAudioFocus(
                    focusListener,
                    AudioManager.STREAM_VOICE_CALL,
                    AudioManager.AUDIOFOCUS_GAIN_TRANSIENT,
                )
            }
            focusHeld = granted == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            return focusHeld
        }

        /**
         * A headset when there is one (Bluetooth before a wire, as the last
         * connected is mostly that), else the loudspeaker, not the earpiece.
         */
        private fun route() {
            val name = try {
                if (Build.VERSION.SDK_INT >= 31) routeModern() else routeOld()
            } catch (e: Exception) {
                Log.w(TAG, "route not changed", e)
                return
            }
            if (name == lastRoute) return
            lastRoute = name
            emit(mapOf("event" to "route", "route" to name))
        }

        @androidx.annotation.RequiresApi(31)
        private fun routeModern(): String {
            val all = manager.availableCommunicationDevices
            fun use(vararg types: Int): Boolean {
                for (type in types) {
                    val device = all.firstOrNull { it.type == type } ?: continue
                    if (manager.setCommunicationDevice(device)) return true
                }
                return false
            }
            if (use(
                    AudioDeviceInfo.TYPE_BLE_HEADSET,
                    AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
                    AudioDeviceInfo.TYPE_HEARING_AID,
                )
            ) return "bluetooth"
            if (use(
                    AudioDeviceInfo.TYPE_WIRED_HEADSET,
                    AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
                    AudioDeviceInfo.TYPE_USB_HEADSET,
                )
            ) return "wired"
            if (use(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)) return "speaker"
            return "default"
        }

        @Suppress("DEPRECATION")
        private fun routeOld(): String {
            val types = manager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
            val bluetooth = manager.isBluetoothScoAvailableOffCall &&
                AudioDeviceInfo.TYPE_BLUETOOTH_SCO in types
            if (bluetooth) {
                manager.isSpeakerphoneOn = false
                if (!scoStarted) {
                    manager.startBluetoothSco()
                    manager.isBluetoothScoOn = true
                    scoStarted = true
                }
                return "bluetooth"
            }
            stopSco()
            val wired = types.any {
                it == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                    it == AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                    it == AudioDeviceInfo.TYPE_USB_HEADSET
            }
            manager.isSpeakerphoneOn = !wired
            return if (wired) "wired" else "speaker"
        }

        @Suppress("DEPRECATION")
        private fun stopSco() {
            if (!scoStarted) return
            manager.isBluetoothScoOn = false
            manager.stopBluetoothSco()
            scoStarted = false
        }

        /** Undoes everything [start] did, however far it came. On [control]. */
        fun stop() {
            running = false
            attempt { manager.unregisterAudioDeviceCallback(devices) }
            // Ends a read or a write that is waiting.
            attempt { record?.stop() }
            attempt { track?.pause(); track?.flush() }
            for (thread in threads) attempt { thread.join(500) }
            threads.clear()
            for (effect in effects) attempt { effect.release() }
            effects.clear()
            attempt { record?.release() }
            attempt { track?.release() }
            record = null
            track = null
            synchronized(queue) { queue.clear() }
            previousMode?.let { mode ->
                attempt {
                    if (Build.VERSION.SDK_INT >= 31) {
                        manager.clearCommunicationDevice()
                    } else {
                        stopSco()
                        @Suppress("DEPRECATION")
                        manager.isSpeakerphoneOn = previousSpeaker
                    }
                }
                attempt { manager.mode = mode }
            }
            previousMode = null
            if (focusHeld) attempt {
                if (Build.VERSION.SDK_INT >= 26) {
                    focus?.let { manager.abandonAudioFocusRequest(it) }
                } else {
                    @Suppress("DEPRECATION")
                    manager.abandonAudioFocus(focusListener)
                }
            }
            focusHeld = false
            attempt { wakeLock?.release() }
            wakeLock = null
        }

        /** One step that fails may not keep the next from being undone. */
        private fun attempt(step: () -> Unit) {
            try {
                step()
            } catch (e: Exception) {
                Log.w(TAG, "release step failed", e)
            }
        }
    }

    private companion object {
        const val TAG = "atomic.live"
        const val RATE = 24000
        const val ENCODING = AudioFormat.ENCODING_PCM_16BIT

        /** 40 ms from the microphone. */
        const val MIC_BYTES = RATE * 2 * 40 / 1000

        /** 20 ms to the speaker. */
        const val PLAY_BYTES = RATE * 2 * 20 / 1000
    }
}
