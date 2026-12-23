package com.ontola.atomiccanvas_flutter

import android.content.Context
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.TaskCompletionSource
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.MessageClient
import com.google.android.gms.wearable.Wearable
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/** Requests from the same signed app on a paired watch, only while signed in. */
class WatchTasks(context: Context, messenger: BinaryMessenger) : MessageClient.RpcService {
    private val channel = MethodChannel(messenger, "io.ontola.atomic/watch")
    private val client by lazy { Wearable.getMessageClient(context.applicationContext) }
    private var running = false
    private val path = "/atomic/tasks/v1"
    private val unavailable = """{"state":"unavailable"}""".toByteArray()

    init {
        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "start" -> if (!running) {
                    running = true
                    client.addRpcService(this, path).addOnFailureListener { running = false }
                }
                "stop" -> stop()
                else -> return@setMethodCallHandler result.notImplemented()
            }
            result.success(null)
        }
    }

    fun stop() {
        if (running) client.removeRpcService(this)
        running = false
    }

    override fun onRequest(nodeId: String, requestPath: String, request: ByteArray): Task<ByteArray> {
        if (!running || requestPath != path || request.size !in 1..64) return Tasks.forResult(unavailable)
        val reply = TaskCompletionSource<ByteArray>()
        val args = listOf(nodeId, request.toString(Charsets.UTF_8))
        channel.invokeMethod("request", args, object : MethodChannel.Result {
            override fun success(result: Any?) {
                reply.trySetResult(if (running && result is String) result.toByteArray() else unavailable)
            }
            override fun error(code: String, message: String?, details: Any?) {
                reply.trySetResult(unavailable)
            }
            override fun notImplemented() { reply.trySetResult(unavailable) }
        })
        return reply.task
    }
}
