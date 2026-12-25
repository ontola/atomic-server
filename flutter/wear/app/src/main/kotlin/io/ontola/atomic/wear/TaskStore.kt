package io.ontola.atomic.wear

import android.content.Context
import android.net.Uri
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

data class Subtask(val id: String, val title: String, val done: Boolean)

data class Item(
    val id: String,
    val title: String,
    val due: String,
    /** How far a routine of several check-ins is, such as 1/2. */
    val progress: String = "",
    /** Null when it can't be put off: a practice task, or a phone app that
     * would take that for a check. */
    val repeat: Boolean? = null,
    val subtasks: List<Subtask> = emptyList(),
    /** How many more it has than fit, and how many of those are done. */
    val cut: Int = 0,
    val cutDone: Int = 0
) {
    /** How many subtasks are done and how many there are, null without any. */
    fun count(): Pair<Int, Int>? =
        (subtasks.count { it.done } + cutDone to subtasks.size + cut).takeIf { it.second > 0 }

    fun tick(subtask: String, done: Boolean) =
        copy(subtasks = subtasks.map { if (it.id == subtask) it.copy(done = done) else it })

    /** Names the row as shown: the next check-in of a routine has another key. */
    fun key(owner: String): String = MessageDigest.getInstance("SHA-256")
        .digest(listOf(owner, id, due, progress).joinToString("\n").toByteArray())
        .take(16).joinToString("") { "%02x".format(it) }

    /** After one check, null when that completes it. Checking a quantity
     * (0.25/1 L) confirms the rest. The subtasks start over each time. */
    fun checked(): Item? {
        val (count, goal) = Regex("(\\d+)/(\\d+)").matchEntire(progress)?.destructured ?: return null
        val next = count.toLong() + 1
        return if (next < goal.toLong()) copy(progress = "$next/$goal",
            subtasks = subtasks.map { it.copy(done = false) }, cutDone = 0) else null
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

enum class Change { DONE, REOPEN, SNOOZE, SKIP, ADD, REMOVE }

/** What was done to the row with this [key], and when. [date]: snoozed until.
 * For ADD the key is the id of the new task and [text] what was said. REMOVE
 * takes that back while the phone does not have it. [subtask]: the id of the one
 * that was done or reopened, instead of the row. */
data class Tap(
    val key: String,
    val action: Change = Change.DONE,
    val date: String = "",
    val at: Long = System.currentTimeMillis(),
    val text: String = "",
    val subtask: String = ""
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
) {
    /** Whether a [later] one is about the same circle and says it anew. Two
     * checks of a routine are two times. */
    fun replacedBy(later: Check): Boolean {
        val actions = setOf(action, later.action)
        return id == later.id && Change.REOPEN in actions && (actions - Change.REOPEN - Change.DONE).isEmpty()
    }
}

/** A new task that the phone has not made yet. */
data class Added(val owner: String, val id: String, val text: String, val at: Long)

/** The phone's list. [count] includes the tasks that did not fit, [added] are
 * the ids of new tasks that are in it although their item is still here. */
data class TaskList(val owner: String, val count: Int, val items: List<Item>, val added: Set<String> = emptySet()) {
    /** The list with the [checks] of its owner applied. The phone republishes
     * before it removes a check: one that is in the list matches no row. */
    fun with(checks: List<Check>, new: List<Added> = emptyList()): Snapshot {
        val all = checks.filter { it.owner == owner }.sortedBy { it.at }
        val mine = all.filterIndexed { at, check -> all.drop(at + 1).none(check::replacedBy) }
        val rows = items.toMutableList()
        for (check in mine) {
            val index = rows.indexOfFirst {
                it.id == check.id && it.due == check.due && it.progress == check.progress
            }
            val next = rows.getOrNull(index)?.checked()
            // A subtask can also be a row of its own, which may take more checks.
            if (check.action == Change.REOPEN || check.action == Change.DONE && next == null) {
                rows.replaceAll { it.tick(check.id, check.action == Change.DONE) }
            }
            if (index < 0 || check.action == Change.REOPEN) continue
            val row = rows.removeAt(index)
            when (check.action) {
                Change.DONE -> next?.let { rows.add(index, it) }
                // The last two are never a check.
                Change.REOPEN, Change.SKIP, Change.ADD, Change.REMOVE -> Unit
                Change.SNOOZE -> {
                    // By date as the phone sorts them, undated last.
                    val place = rows.indexOfFirst { it.due.isBlank() || it.due > check.date }
                    rows.add(if (place < 0) rows.size else place, row.copy(due = check.date))
                }
            }
        }
        val waiting = new.filter { it.owner == owner && it.id !in added }.sortedByDescending { it.at }
        return Snapshot(count - (items.size - rows.size) + waiting.size, rows, owner, mine.size + waiting.size,
            added = waiting)
    }
}

/** What the watch shows. [checked]: a tap was just saved. [added]: new tasks
 * that wait for the phone, the last one first. */
data class Snapshot(
    val count: Int,
    val items: List<Item>,
    val owner: String = "",
    val pending: Int = 0,
    val checked: Boolean = false,
    val added: List<Added> = emptyList()
) {
    /** What the phone has to do for [tap], null when its row or subtask is gone. */
    fun check(tap: Tap): Check? {
        val row = if (tap.subtask.isEmpty()) items.find { it.key(owner) == tap.key }
            else if (items.none { item -> item.subtasks.any { it.id == tap.subtask } }) null
            else items.find { it.id == tap.subtask } ?: Item(tap.subtask, "", "")
        return row?.let { Check(owner, it.id, it.due, it.progress, tap.at, tap.action, tap.date) }
    }
}

/**
 * The tasks in the Wearable Data Layer: Play services keeps them on the watch
 * and syncs them with the phone when it is there. The phone writes the list
 * and removes the checks (also a snooze is one), the watch adds them. Call from a worker.
 */
object TaskStore {
    private const val LIST = "/atomic/tasks/list"
    private const val CHECKS = "/atomic/tasks/check/"
    /** Not below CHECKS: a phone app that does not know these leaves them alone
     * until it is updated. */
    private const val ADDED = "/atomic/tasks/add/"
    /** More than anyone says at once, and it fits in a data item (100 KB). */
    private const val MAX_TEXT = 10_000

    /** Null until the phone has shared a list. */
    fun load(context: Context): Snapshot? = read(context)?.let { (list, checks, new) -> list.with(checks, new) }

    /** Saves the [tap] for the phone, unless its row is no longer shown. */
    @Synchronized
    fun save(context: Context, tap: Tap): Snapshot? {
        val (list, checks, new) = read(context) ?: return null
        val shown = list.with(checks, new)
        if (tap.action == Change.REMOVE) {
            val uri = items(context).find { (uri, _) -> uri.path == ADDED + tap.key }?.first ?: return shown
            await(client(context).deleteDataItems(uri))
            return list.with(checks, new.filter { it.id != tap.key }).copy(checked = true)
        }
        if (tap.action == Change.ADD) {
            val added = newTask(list.owner, tap) ?: return shown
            put(context, ADDED + added.id, JSONObject()
                .put("action", "add")
                .put("owner", added.owner)
                .put("id", added.id)
                .put("text", added.text)
                .put("at", added.at))
            return list.with(checks, new.filter { it.id != added.id } + added).copy(checked = true)
        }
        val check = shown.check(tap) ?: return shown
        val id = UUID.randomUUID().toString()
        val json = JSONObject()
            .put("check", id)
            .put("owner", check.owner)
            .put("id", check.id)
            .put("due", check.due)
            .put("progress", check.progress)
            .put("at", check.at)
            .put("action", check.action.name.lowercase())
            .put("date", check.date)
        // A subtask can be ticked again while the phone removes the tick before it.
        put(context, CHECKS + if (tap.subtask.isEmpty()) tap.key else id, json)
        return list.with(checks + check, new).copy(checked = true)
    }

    /** Null when nothing was said. */
    fun newTask(owner: String, tap: Tap): Added? =
        tap.text.trim().take(MAX_TEXT).ifEmpty { null }?.let { Added(owner, tap.key, it, tap.at) }

    private fun put(context: Context, path: String, json: JSONObject) {
        await(client(context).putDataItem(
            PutDataRequest.create(path).setData(json.toString().toByteArray()).setUrgent()))
    }

    fun parseList(json: JSONObject): TaskList {
        val rows = json.getJSONArray("rows")
        val added = json.optJSONArray("added")
        return TaskList(json.getString("owner"), json.getInt("count"), List(rows.length()) {
            val row = rows.getJSONObject(it)
            val subtasks = row.optJSONArray("subtasks")
            Item(row.getString("id"), row.getString("title"), row.getString("due"), row.getString("progress"),
                if (row.has("repeat")) row.getBoolean("repeat") else null,
                List(subtasks?.length() ?: 0) { at ->
                    val sub = subtasks!!.getJSONObject(at)
                    Subtask(sub.getString("id"), sub.getString("title"), sub.getBoolean("done"))
                }, row.optInt("cut"), row.optInt("cutDone"))
        }, List(added?.length() ?: 0) { added!!.getString(it) }.toSet())
    }

    private fun read(context: Context): Triple<TaskList, List<Check>, List<Added>>? {
        val items = items(context)
        fun under(prefix: String) = items.filter { (uri, _) -> uri.path.orEmpty().startsWith(prefix) }.map { it.second }
        val list = under(LIST).firstOrNull() ?: return null
        return Triple(parseList(list), under(CHECKS).map(::parseCheck), under(ADDED).map(::parseAdded))
    }

    fun parseAdded(json: JSONObject) =
        Added(json.getString("owner"), json.getString("id"), json.getString("text"), json.getLong("at"))

    fun parseCheck(json: JSONObject) = Check(
        json.getString("owner"), json.getString("id"), json.getString("due"),
        json.getString("progress"), json.getLong("at"),
        Change.valueOf(json.optString("action", "done").uppercase()), json.optString("date"))

    /** Everything this app has, by address. A query for a path with any node found
     * nothing on a Galaxy Watch7 that had received the list. */
    private fun items(context: Context): List<Pair<Uri, JSONObject>> {
        val items = await(client(context).dataItems)
        try {
            // Where they are, never what is in them.
            Log.i("AtomicTasks", "${items.count} items: " + items.joinToString { "${it.uri} (${it.data?.size})" })
            return items.filter { item -> listOf(LIST, CHECKS, ADDED).any { item.uri.path.orEmpty().startsWith(it) } }
                .map { it.uri to JSONObject(it.data!!.decodeToString()) }
        } finally {
            items.release()
        }
    }

    private fun client(context: Context) = Wearable.getDataClient(context)

    private fun <T> await(task: Task<T>): T = Tasks.await(task, 5, TimeUnit.SECONDS)
}
