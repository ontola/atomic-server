package io.ontola.atomic.wear

import android.content.Context
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.Wearable
import org.json.JSONObject
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit

data class Item(
    val action: String,
    val title: String,
    val due: String,
    /** How far a routine of several check-ins is, such as 1/2. */
    val progress: String = ""
) {
    fun details(context: Context) =
        listOf(progress, dueLabel(context)).filter { it.isNotBlank() }.joinToString(" · ")

    fun dueLabel(context: Context, today: LocalDate = LocalDate.now()): String {
        if (due.isBlank()) return ""
        val date = runCatching { LocalDate.parse(due) }.getOrNull() ?: return ""
        val locale = context.resources.configuration.locales[0]
        return when (date) {
            today -> context.getString(R.string.today)
            today.plusDays(1) -> context.getString(R.string.tomorrow)
            else -> date.format(DateTimeFormatter.ofPattern("d MMM", locale))
        }
    }
}

data class Snapshot(
    val count: Int,
    val items: List<Item>,
    val previous: String? = null,
    val next: String? = null
)

class StaleAction : Exception()

/** Blocking on a worker only. Don't retry a write after losing its reply.
 * A fresh list from the phone is the only confirmation. */
object Phone {
    fun request(context: Context, action: String): Snapshot {
        val nodes = Tasks.await(Wearable.getNodeClient(context).connectedNodes, 2, TimeUnit.SECONDS)
        val phone = nodes.singleOrNull() ?: error("No unique paired phone")
        val response = Tasks.await(
            Wearable.getMessageClient(context).sendRequest(
                phone.id, "/atomic/tasks/v1", action.toByteArray()
            ),
            5, TimeUnit.SECONDS
        )
        return parse(JSONObject(response.toString(Charsets.UTF_8)))
    }

    fun parse(result: JSONObject): Snapshot {
        when (result.getString("state")) {
            "stale" -> throw StaleAction()
            "ok" -> Unit
            else -> error("Phone not ready")
        }
        val rows = result.optJSONArray("rows")
        val items = List(rows?.length() ?: 0) { i ->
            val row = rows!!.getJSONObject(i)
            Item(row.getString("action"), row.getString("title"), row.getString("due"),
                row.optString("progress"))
        }
        fun page(key: String) = result.optString(key).takeIf { it.startsWith("list/") }
        return Snapshot(result.getInt("count"), items, page("previous"), page("next"))
    }
}
