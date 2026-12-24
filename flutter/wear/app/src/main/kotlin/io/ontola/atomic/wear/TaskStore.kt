package io.ontola.atomic.wear

import android.content.Context
import android.util.Log
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.PutDataRequest
import com.google.android.gms.wearable.Wearable
import org.json.JSONObject
import java.security.MessageDigest
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.time.temporal.TemporalAdjusters
import java.util.UUID
import java.util.concurrent.TimeUnit

data class Item(
    val id: String,
    val title: String,
    val due: String,
    /** How far a routine of several check-ins is, such as 1/2. */
    val progress: String = "",
    /** Null when it can't be put off: a practice task, or a phone app that
     * would take that for a check. */
    val repeat: Boolean? = null
) {
    /** Names the row as shown: the next check-in of a routine has another key. */
    fun key(owner: String): String = MessageDigest.getInstance("SHA-256")
        .digest(listOf(owner, id, due, progress).joinToString("\n").toByteArray())
        .take(16).joinToString("") { "%02x".format(it) }

    /** After one check, null when that completes it. Checking a quantity
     * (0.25/1 L) confirms the rest. */
    fun checked(): Item? {
        val (count, goal) = Regex("(\\d+)/(\\d+)").matchEntire(progress)?.destructured ?: return null
        val next = count.toLong() + 1
        return if (next < goal.toLong()) copy(progress = "$next/$goal") else null
    }

    fun details(context: Context) =
        listOf(progress, dueLabel(context)).filter { it.isNotBlank() }.joinToString(" · ")

    fun dueLabel(context: Context, today: LocalDate = LocalDate.now()): String {
        if (due.isBlank()) return ""
        val date = runCatching { LocalDate.parse(due) }.getOrNull() ?: return ""
        return when (date) {
            today -> context.getString(R.string.today)
            today.plusDays(1) -> context.getString(R.string.tomorrow)
            else -> shortDate(context, date)
        }
    }

    /** A day and a week later, or for a repeating task to skip this time. */
    fun choices(context: Context, today: LocalDate = LocalDate.now()): List<Choice> {
        if (repeat == null) return emptyList()
        if (repeat) return listOf(Choice(context.getString(R.string.skip)))
        val day = later(today, week = false)
        val week = later(today, week = true)
        return listOf(
            Choice(context.getString(if (day == today.plusDays(1)) R.string.tomorrow else R.string.dayLater), day),
            Choice(context.getString(if (due.isBlank()) R.string.nextWeek else R.string.weekLater), week))
    }

    /** As `dateChoices` in the web app: a later date keeps its lead time, an
     * overdue one moves on from today. */
    fun later(today: LocalDate, week: Boolean): LocalDate {
        val date = runCatching { LocalDate.parse(due) }.getOrNull()
            ?: return if (week) today.with(TemporalAdjusters.next(DayOfWeek.MONDAY)) else today.plusDays(1)
        return maxOf(date, today).plusDays(if (week) 7 else 1)
    }
}

fun shortDate(context: Context, date: LocalDate): String =
    date.format(DateTimeFormatter.ofPattern("d MMM", context.resources.configuration.locales[0]))

/** One way to put a task off. No [date]: skip it this time. */
data class Choice(val label: String, val date: LocalDate? = null) {
    fun tap(key: String) =
        if (date == null) Tap(key, Change.SKIP) else Tap(key, Change.SNOOZE, date.toString())
}

enum class Change { DONE, SNOOZE, SKIP }

/** What was done to the row with this [key], and when. [date]: snoozed until. */
data class Tap(
    val key: String,
    val action: Change = Change.DONE,
    val date: String = "",
    val at: Long = System.currentTimeMillis()
)

/** A tap that the phone has not handled yet, on the row as it was shown. */
data class Check(
    val owner: String,
    val id: String,
    val due: String,
    val progress: String,
    val at: Long,
    val action: Change = Change.DONE,
    val date: String = ""
)

/** The phone's list. [count] includes the tasks that did not fit. */
data class TaskList(val owner: String, val count: Int, val items: List<Item>) {
    /** The list with the [checks] of its owner applied. The phone republishes
     * before it removes a check: one that is in the list matches no row. */
    fun with(checks: List<Check>): Snapshot {
        val mine = checks.filter { it.owner == owner }.sortedBy { it.at }
        val rows = items.toMutableList()
        for (check in mine) {
            val index = rows.indexOfFirst {
                it.id == check.id && it.due == check.due && it.progress == check.progress
            }
            if (index < 0) continue
            val row = rows.removeAt(index)
            when (check.action) {
                Change.DONE -> row.checked()?.let { rows.add(index, it) }
                Change.SKIP -> Unit
                Change.SNOOZE -> {
                    // By date as the phone sorts them, undated last.
                    val place = rows.indexOfFirst { it.due.isBlank() || it.due > check.date }
                    rows.add(if (place < 0) rows.size else place, row.copy(due = check.date))
                }
            }
        }
        return Snapshot(count - (items.size - rows.size), rows, owner, mine.size)
    }
}

/** What the watch shows. [checked]: a tap was just saved. */
data class Snapshot(
    val count: Int,
    val items: List<Item>,
    val owner: String = "",
    val pending: Int = 0,
    val checked: Boolean = false
)

/**
 * The tasks in the Wearable Data Layer: Play services keeps them on the watch
 * and syncs them with the phone when it is there. The phone writes the list
 * and removes the checks (also a snooze is one), the watch adds them. Call from a worker.
 */
object TaskStore {
    private const val LIST = "/atomic/tasks/list"
    private const val CHECKS = "/atomic/tasks/check/"

    /** Null until the phone has shared a list. */
    fun load(context: Context): Snapshot? = read(context)?.let { (list, checks) -> list.with(checks) }

    /** Saves the [tap] for the phone, unless its row is no longer shown. */
    @Synchronized
    fun save(context: Context, tap: Tap): Snapshot? {
        val (list, checks) = read(context) ?: return null
        val shown = list.with(checks)
        val item = shown.items.find { it.key(list.owner) == tap.key } ?: return shown
        val check = Check(list.owner, item.id, item.due, item.progress, tap.at, tap.action, tap.date)
        val json = JSONObject()
            .put("check", UUID.randomUUID().toString())
            .put("owner", check.owner)
            .put("id", check.id)
            .put("due", check.due)
            .put("progress", check.progress)
            .put("at", check.at)
            .put("action", check.action.name.lowercase())
            .put("date", check.date)
        await(client(context).putDataItem(
            PutDataRequest.create(CHECKS + tap.key).setData(json.toString().toByteArray()).setUrgent()))
        return list.with(checks + check).copy(checked = true)
    }

    fun parseList(json: JSONObject): TaskList {
        val rows = json.getJSONArray("rows")
        return TaskList(json.getString("owner"), json.getInt("count"), List(rows.length()) {
            val row = rows.getJSONObject(it)
            Item(row.getString("id"), row.getString("title"), row.getString("due"), row.getString("progress"),
                if (row.has("repeat")) row.getBoolean("repeat") else null)
        })
    }

    private fun read(context: Context): Pair<TaskList, List<Check>>? {
        val items = items(context)
        val list = items.find { it.first == LIST } ?: return null
        return parseList(list.second) to items.filter { it.first.startsWith(CHECKS) }.map { parseCheck(it.second) }
    }

    fun parseCheck(json: JSONObject) = Check(
        json.getString("owner"), json.getString("id"), json.getString("due"),
        json.getString("progress"), json.getLong("at"),
        Change.valueOf(json.optString("action", "done").uppercase()), json.optString("date"))

    /** Everything this app has, by path. A query for a path with any node found
     * nothing on a Galaxy Watch7 that had received the list. */
    private fun items(context: Context): List<Pair<String, JSONObject>> {
        val items = await(client(context).dataItems)
        try {
            // Where they are, never what is in them.
            Log.i("AtomicTasks", "${items.count} items: " + items.joinToString { "${it.uri} (${it.data?.size})" })
            return items.map { it.uri.path.orEmpty() to it }
                .filter { (path, _) -> path == LIST || path.startsWith(CHECKS) }
                .map { (path, item) -> path to JSONObject(item.data!!.decodeToString()) }
        } finally {
            items.release()
        }
    }

    private fun client(context: Context) = Wearable.getDataClient(context)

    private fun <T> await(task: Task<T>): T = Tasks.await(task, 5, TimeUnit.SECONDS)
}
