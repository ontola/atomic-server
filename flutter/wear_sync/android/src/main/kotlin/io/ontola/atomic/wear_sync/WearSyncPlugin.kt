package io.ontola.atomic.wear_sync

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.PutDataRequest
import com.google.android.gms.wearable.Wearable
import io.flutter.embedding.engine.plugins.FlutterPlugin
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val LIST = "/atomic/tasks/list"
private const val CHECKS = "/atomic/tasks/check/"
private const val ADDED = "/atomic/tasks/add/"

/** What the watch app declares in its `res/values/wear.xml`. */
private const val WATCH_APP = "atomic_tasks_watch"

/** Stores the task list and the watch's checks in the Wearable Data Layer. */
class WearSyncPlugin : FlutterPlugin, MethodChannel.MethodCallHandler {
    private lateinit var context: Context
    private lateinit var channel: MethodChannel
    private lateinit var client: DataClient
    private val listener = DataClient.OnDataChangedListener { events ->
        if (events.any { it.type == DataEvent.TYPE_CHANGED && it.dataItem.uri.isFromWatch() }) channel.invokeMethod("changed", null)
    }

    override fun onAttachedToEngine(binding: FlutterPlugin.FlutterPluginBinding) {
        context = binding.applicationContext
        client = Wearable.getDataClient(context)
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
            "watchesWithoutApp" -> answer(watchesWithoutApp(), result) { it }
            "openStore" -> openStore(call.arguments as List<*>, result)
            else -> result.notImplemented()
        }
    }

    /** The ids of the connected watches that don't have the watch app. */
    private fun watchesWithoutApp(): Task<List<String>> {
        val connected = Wearable.getNodeClient(context).connectedNodes
        val having = Wearable.getCapabilityClient(context).getCapability(WATCH_APP, CapabilityClient.FILTER_ALL)
        return Tasks.whenAll(connected, having).onSuccessTask {
            val ids = having.result.nodes.map { it.id }
            Tasks.forResult(connected.result.map { it.id }.filter { it !in ids })
        }
    }

    /** Opens this app's Play Store page on [watches]. */
    private fun openStore(watches: List<*>, result: MethodChannel.Result) {
        val page = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=${context.packageName}"))
            .addCategory(Intent.CATEGORY_BROWSABLE)
        thread {
            val opened = runCatching {
                val helper = RemoteActivityHelper(context) { it.run() }
                watches.map { helper.startRemoteActivity(page, it as String) }.forEach { it.get(10, TimeUnit.SECONDS) }
            }
            Handler(Looper.getMainLooper()).post {
                opened.fold({ result.success(null) }, { result.error("wear", it.toString(), null) })
            }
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
