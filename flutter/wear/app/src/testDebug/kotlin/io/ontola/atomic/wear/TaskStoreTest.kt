package io.ontola.atomic.wear

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33])
class TaskStoreTest {
    private val gym = Item("gym", "Gym", "2026-12-27", "0/2")
    private val plants = Item("plants", "Plants", "")
    private val water = Item("water", "Water", "2026-12-23", "0.25/1 L")
    private val list = TaskList("me", 3, listOf(gym, plants, water))

    private fun Item.tap(at: Long, owner: String = "me") = Check(owner, id, due, progress, at)

    @Test fun aCheckAdvancesARoutineAndRemovesWhatItCompletes() {
        assertEquals(Snapshot(3, list.items, "me", 0), list.with(emptyList()))
        val one = list.with(listOf(gym.tap(1)))
        assertEquals(3, one.count)
        assertEquals("1/2", one.items[0].progress)
        // In the order of the taps, whatever order they are read in.
        val both = list.with(listOf(one.items[0].tap(2), gym.tap(1)))
        assertEquals(listOf(plants, water), both.items)
        assertEquals(2, both.count)
        assertEquals(listOf(gym), list.with(listOf(plants.tap(1), water.tap(2))).items)
    }

    @Test fun aCheckThatThePhoneAlreadyAppliedChangesNothing() {
        val applied = list.copy(items = listOf(gym.copy(progress = "1/2"), plants, water))
        val shown = applied.with(listOf(gym.tap(1)))
        assertEquals(applied.items, shown.items)
        assertEquals(1, shown.pending)
        // Yesterday's check says nothing about today.
        assertEquals(listOf(water.copy(due = "2026-12-24")),
            TaskList("me", 1, listOf(water.copy(due = "2026-12-24"))).with(listOf(water.tap(1))).items)
    }

    @Test fun anotherAccountsChecksAreIgnored() {
        assertEquals(Snapshot(3, list.items, "me", 0), list.with(listOf(plants.tap(1, "other"))))
    }

    @Test fun tasksThatDidNotFitStayInTheCount() {
        assertEquals(249, list.copy(count = 250).with(listOf(plants.tap(1))).count)
    }

    @Test fun aKeyNamesTheRowAsShown() {
        assertTrue(gym.key("me").matches(Regex("[0-9a-f]{32}")))
        assertEquals(gym.key("me"), gym.copy(title = "Sport").key("me"))
        val keys = listOf(gym, gym.copy(progress = "1/2"), gym.copy(due = "2027-01-03"), plants)
            .map { it.key("me") } + gym.key("other")
        assertEquals(5, keys.toSet().size)
    }

    private fun Item.snooze(at: Long, date: String) = tap(at).copy(action = Change.SNOOZE, date = date)

    @Test fun aSnoozeMovesTheRowAndASkipTakesItAway() {
        val sorted = TaskList("me", 9, listOf(water, gym, plants))
        val moved = sorted.with(listOf(water.snooze(1, "2026-12-27")))
        assertEquals(listOf(gym, water.copy(due = "2026-12-27"), plants), moved.items)
        assertEquals(9, moved.count)
        // Again from where the first one put it, and an undated task gets a date.
        assertEquals(listOf(plants.copy(due = "2026-12-24"), gym, water.copy(due = "2026-12-28")), sorted.with(listOf(
            moved.items[1].snooze(3, "2026-12-28"), water.snooze(1, "2026-12-27"), plants.snooze(2, "2026-12-24"))).items)
        // The phone has applied it, or someone else moved the task.
        for (due in listOf("2026-12-27", "2027-01-05")) {
            val now = TaskList("me", 1, listOf(water.copy(due = due)))
            assertEquals(now.items, now.with(listOf(water.snooze(1, "2026-12-27"))).items)
        }
        val skipped = sorted.with(listOf(gym.tap(1).copy(action = Change.SKIP)))
        assertEquals(listOf(water, plants), skipped.items)
        assertEquals(8, skipped.count)
    }

    /** The cases of TaskSchedule.test.tsx in the web app. */
    @Test fun laterIsTheDateOfTheWebApp() {
        for ((today, due, week, expected) in listOf(
            listOf("2026-12-26", "", true, "2027-01-02"),
            listOf("2026-12-27", "", true, "2027-01-03"),
            listOf("2026-12-28", "", true, "2027-01-04"),
            listOf("2026-12-31", "", false, "2027-01-01"),
            listOf("2026-12-31", "2026-12-01", true, "2027-01-07"),
            listOf("2028-02-28", "2028-02-28", false, "2028-02-29"),
            listOf("2026-10-22", "2026-10-25", false, "2026-10-26"),
            listOf("2026-10-22", "2026-10-25", true, "2026-11-01"),
        )) {
            assertEquals(LocalDate.parse(expected as String),
                Item("a", "", due as String).later(LocalDate.parse(today as String), week as Boolean))
        }
    }

    @Test fun theChoicesSayWhereTheyLead() {
        val context = RuntimeEnvironment.getApplication()
        val today = LocalDate.of(2026, 12, 24)
        fun labels(due: String, repeat: Boolean?) =
            Item("a", "", due, repeat = repeat).choices(context, today).map { it.label }
        assertEquals(listOf("Tomorrow", "Next week"), labels("", false))
        assertEquals(listOf("Tomorrow", "1 week later"), labels("2026-12-20", false))
        assertEquals(listOf("1 day later", "1 week later"), labels("2026-12-25", false))
        assertEquals(listOf("Skip this time"), labels("2026-12-24", true))
        assertEquals(emptyList<String>(), labels("", null))
        val (day, skip) = listOf(false, true).map { Item("a", "", "", repeat = it).choices(context, today)[0].tap("k") }
        assertEquals(Change.SNOOZE to "2026-12-25", day.action to day.date)
        assertEquals(Change.SKIP to "", skip.action to skip.date)
    }

    private val holiday = Item("holiday", "Prepare the holiday", "", repeat = false, subtasks = listOf(
        Subtask("passports", "Check passports", true), Subtask("bags", "Pack", false)), cut = 3, cutDone = 1)
    private val pack = Item("bags", "Pack", "2026-12-30")
    private val holidays = TaskList("me", 2, listOf(holiday, pack))
    private fun tick(id: String, at: Long, done: Boolean = true) =
        Check("me", id, "", "", at, if (done) Change.DONE else Change.REOPEN)

    @Test fun ticksOfASubtaskEndInTheLastOne() {
        assertEquals(2 to 5, holiday.count())
        assertNull(gym.count())
        val list = holidays.copy(items = listOf(holiday), count = 1)
        fun shown(vararg checks: Check) = list.with(checks.toList())
        val ticked = shown(tick("bags", 1))
        assertEquals(3 to 5, ticked.items.single().count())
        assertEquals(1, ticked.pending)
        // Read in any order; those before the last one no longer count.
        val back = shown(tick("bags", 2, false), tick("bags", 1), tick("passports", 3, false))
        assertEquals(listOf(false, false), back.items.single().subtasks.map { it.done })
        assertEquals(2, back.pending)
        assertTrue(shown(tick("bags", 3), tick("bags", 2, false), tick("bags", 1)).items.single().subtasks[1].done)
        // The task itself stays, and a tick that the phone has applied changes nothing.
        assertEquals(1, ticked.count)
        assertEquals(ticked.items, TaskList("me", 1, ticked.items).with(listOf(tick("bags", 1))).items)
        assertEquals(list.items, shown(tick("gone", 1)).items)
    }

    @Test fun aSubtaskThatIsAlsoARowIsOneTask() {
        val shown = holidays.with(emptyList())
        val tap = Tap(holiday.key("me"), Change.DONE, at = 1, subtask = "bags")
        val check = shown.check(tap)!!
        assertEquals(Check("me", "bags", "2026-12-30", "", 1), check)
        val ticked = holidays.with(listOf(check))
        assertEquals(listOf(holiday.tick("bags", true)), ticked.items)
        assertEquals(1, ticked.count)
        // Checked in the list: ticked here too. Reopened: the row is back.
        val row = shown.check(Tap(pack.key("me"), at = 1))!!
        assertEquals(ticked.items, holidays.with(listOf(row)).items)
        val back = ticked.check(tap.copy(action = Change.REOPEN, at = 2))!!
        assertEquals(holidays.items, holidays.with(listOf(row, back)).items)
        // A snooze before it is not forgotten.
        val later = shown.check(Tap(pack.key("me"), Change.SNOOZE, "2026-12-31", at = 1))!!
        assertEquals("2026-12-31", holidays.with(listOf(later, back)).items.first { it.id == "bags" }.due)
        assertNull(shown.check(tap.copy(subtask = "gone")))
    }

    @Test fun theNextTimeOfARoutineStartsItsSubtasksOver() {
        val routine = holiday.copy(progress = "0/2", repeat = true)
        val list = TaskList("me", 1, listOf(routine))
        val done = Check("me", "holiday", "", "0/2", 2)
        val next = list.with(listOf(tick("bags", 1), done)).items.single()
        assertEquals("1/2", next.progress)
        assertEquals(0 to 5, next.count())
        assertEquals(1 to 5, list.with(listOf(done, tick("bags", 3))).items.single().count())
    }

    @Test fun aNewTaskIsShownAtOnceAndWaits() {
        val call = Added("me", "1", "Call", 5)
        val mow = Added("me", "2", "Mow", 6)
        val shown = list.with(listOf(plants.tap(1)), listOf(call, Added("other", "3", "Theirs", 7), mow))
        // The last one first, apart from the tasks that can be checked.
        assertEquals(listOf(mow, call), shown.added)
        assertEquals(listOf(gym, water), shown.items)
        assertEquals(4, shown.count)
        assertEquals(3, shown.pending)
        // The phone's list has it before its item is gone: not twice.
        val published = list.copy(count = 4, items = list.items + Item("did:1", "Call", ""), added = setOf("1"))
        val after = published.with(emptyList(), listOf(call))
        assertEquals(emptyList<Added>(), after.added)
        assertEquals(4, after.count)
        assertEquals(0, after.pending)
    }

    @Test fun whatWasSaidIsTrimmedAndNothingSaidIsNoTask() {
        fun said(text: String) = TaskStore.newTask("me", Tap("1", Change.ADD, text = text, at = 5))
        assertEquals(Added("me", "1", "Call tomorrow at 5", 5), said("  Call tomorrow at 5 \n"))
        assertNull(said(" \n "))
        val long = "word ".repeat(1000).trim()
        assertEquals(long, said(long)?.text)
        assertEquals(10_000, said("x".repeat(20_000))?.text?.length)
    }

    @Test fun aCheckWithoutAnActionIsDone() {
        val old = """{"owner":"me","id":"gym","due":"","progress":"","at":5}"""
        assertEquals(Check("me", "gym", "", "", 5), TaskStore.parseCheck(JSONObject(old)))
        val snooze = JSONObject(old).put("action", "snooze").put("date", "2026-12-25")
        assertEquals(Check("me", "gym", "", "", 5, Change.SNOOZE, "2026-12-25"), TaskStore.parseCheck(snooze))
    }

    @Test fun theListOfThePhoneIsRead() {
        val json = """{"owner":"me","count":7,"rows":[{"id":"gym","title":"Gym","due":"2026-12-27","progress":"0/2"}]}"""
        assertEquals(TaskList("me", 7, listOf(gym)), TaskStore.parseList(JSONObject(json)))
        val newer = json.replace("}]", ""","repeat":true}]""")
        assertEquals(listOf(gym.copy(repeat = true)), TaskStore.parseList(JSONObject(newer)).items)
        val subtasks = json.replace("}]", ""","subtasks":[{"id":"warm","title":"Warm up","done":true,"new":1}]}]""")
        val item = TaskStore.parseList(JSONObject(subtasks)).items.single()
        assertEquals(gym.copy(subtasks = listOf(Subtask("warm", "Warm up", true))), item)
        val cut = subtasks.replace("}]}", """}],"cut":4,"cutDone":3}""")
        assertEquals(4 to 5, TaskStore.parseList(JSONObject(cut)).items.single().count())
        val added = json.replace("}]}", """}],"added":["1"]}""")
        assertEquals(setOf("1"), TaskStore.parseList(JSONObject(added)).added)
    }
}
