package io.ontola.atomic.wear_sync

import android.net.Uri
import android.util.Log
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.PutDataRequest
import com.google.android.gms.wearable.Wearable
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

private const val LIST = "/atomic/tasks/list"
private const val CHECKS = "/atomic/tasks/check/"
private const val ADDED = "/atomic/tasks/add/"

/** Stores the task list and the watch's checks in the Wearable Data Layer. */
class WearSyncPlugin : FlutterPlugin, MethodChannel.MethodCallHandler {
    private lateinit var channel: MethodChannel
    private lateinit var client: DataClient
    private val listener = DataClient.OnDataChangedListener { events ->
        if (events.any { it.type == DataEvent.TYPE_CHANGED && it.dataItem.uri.isFromWatch() }) channel.invokeMethod("changed", null)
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
                answer(all().onSuccessTask { items ->
                    Tasks.whenAll(items.keys.filter { it.isUnder(LIST) }.map(client::deleteDataItems))
                }, result) { null }
            }
            "checks" -> answer(all(), result) { items ->
                items.filterKeys { it.isFromWatch() }.mapKeys { it.key.toString() }
            }
            "remove" -> answer(client.deleteDataItems(Uri.parse(call.arguments as String)), result) { null }
            "listen" -> {
                client.removeListener(listener)
                if (call.arguments == true) {
                    client.addListener(listener)
                }
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    /** Everything this app has in the Data Layer. Not a query for a path on any
     * node: that found nothing on a real watch. */
    private fun all(): Task<Map<Uri, String>> = client.dataItems.onSuccessTask { items ->
        try {
            // Where they are, never what is in them.
            Log.i("flutter", "[watch] ${items.count} items: " + items.joinToString { "${it.uri} (${it.data?.size})" })
            Tasks.forResult(items.associate { it.uri to it.data?.decodeToString().orEmpty() })
        } finally {
            items.release()
        }
    }

    private fun Uri.isFromWatch() = isUnder(CHECKS) || isUnder(ADDED)

    private fun Uri.isUnder(prefix: String) = path.orEmpty().startsWith(prefix)

    private fun <T> answer(task: Task<T>, result: MethodChannel.Result, value: (T) -> Any?) {
        task.addOnSuccessListener { result.success(value(it)) }
            .addOnFailureListener { result.error("wear", it.message, null) }
    }

    private companion object {
        /** Of the process: the app and the background sync each have an engine. */
        var published: String? = null
    }
}
