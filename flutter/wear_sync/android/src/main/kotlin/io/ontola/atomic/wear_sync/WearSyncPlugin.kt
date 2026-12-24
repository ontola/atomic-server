package io.ontola.atomic.wear_sync

import android.net.Uri
import com.google.android.gms.tasks.Task
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.PutDataRequest
import com.google.android.gms.wearable.Wearable
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

private const val LIST = "/atomic/tasks/list"
private const val CHECKS = "/atomic/tasks/check/"

/** Stores the task list and the watch's checks in the Wearable Data Layer. */
class WearSyncPlugin : FlutterPlugin, MethodChannel.MethodCallHandler {
    private lateinit var channel: MethodChannel
    private lateinit var client: DataClient
    private val listener = DataClient.OnDataChangedListener { events ->
        if (events.any { it.type == DataEvent.TYPE_CHANGED }) channel.invokeMethod("changed", null)
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        client = Wearable.getDataClient(binding.applicationContext)
        channel = MethodChannel(binding.binaryMessenger, "io.ontola.atomic/wear_sync")
        channel.setMethodCallHandler(this)
    }

    override fun onDetachedFromEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        channel.setMethodCallHandler(null)
        client.removeListener(listener)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "publish" -> {
                val json = call.arguments as String
                if (json == published) return result.success(null)
                val item = PutDataRequest.create(LIST).setData(json.toByteArray()).setUrgent()
                answer(client.putDataItem(item), result) { published = json; null }
            }
            "clear" -> {
                published = null
                answer(client.deleteDataItems(uri(LIST)), result) { null }
            }
            "checks" -> answer(client.getDataItems(uri(CHECKS), DataClient.FILTER_PREFIX), result) { items ->
                try {
                    items.associate { it.uri.path to it.data?.decodeToString().orEmpty() }
                } finally {
                    items.release()
                }
            }
            "remove" -> answer(client.deleteDataItems(uri(call.arguments as String)), result) { null }
            "listen" -> {
                client.removeListener(listener)
                if (call.arguments == true) {
                    client.addListener(listener, uri(CHECKS), DataClient.FILTER_PREFIX)
                }
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    private fun uri(path: String) = Uri.parse("wear://*$path")

    private fun <T> answer(task: Task<T>, result: MethodChannel.Result, value: (T) -> Any?) {
        task.addOnSuccessListener { result.success(value(it)) }
            .addOnFailureListener { result.error("wear", it.message, null) }
    }

    private companion object {
        /** Of the process: the app and the background sync each have an engine. */
        var published: String? = null
    }
}
