package io.ontola.atomic.wear

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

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

    @Test fun theListOfThePhoneIsRead() {
        val json = """{"owner":"me","count":7,"rows":[{"id":"gym","title":"Gym","due":"2026-12-27","progress":"0/2"}]}"""
        assertEquals(TaskList("me", 7, listOf(gym)), TaskStore.parseList(JSONObject(json)))
    }
}
