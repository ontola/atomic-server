package io.ontola.atomic.wear

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
import android.graphics.Rect
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.CheckBox
import android.widget.TextView
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Duration
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], qualifiers = "nl-rNL-round-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TasksActivityTest {
    private val controller = Robolectric.buildActivity(TasksActivity::class.java).create()
    private val screen = controller.get()
    private val root = screen.findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
    private val scroller = root as ViewGroup
    private val taps = mutableListOf<Tap>()
    private val calls get() = taps.map { it.key }
    private val plants = Item("a", "Plantjes water geven", LocalDate.now().toString())
    private val dishes = Item("b", "Vaatwasser uitruimen", "")
    private val page = Snapshot(3, listOf(plants, dishes, Item("c", "Vitamines", "")), "me")

    @After fun close() { controller.destroy() }

    private fun render(name: String, snapshot: Snapshot?, width: Int = 192, failed: Boolean = false) {
        screen.send = { taps.add(it) }
        screen.show(snapshot, failed)
        layout(width)
        capture(name)
    }

    private fun layout(width: Int = 192) {
        val px = (width * screen.resources.displayMetrics.density).toInt()
        // As on a watch this wide: the test's own screen is wider.
        val pad = (px * .08f).toInt()
        with(scroller.getChildAt(0)) { setPadding(pad, pad + (3 * resources.displayMetrics.density).toInt(), pad, paddingBottom) }
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        root.measure(spec, spec)
        root.layout(0, 0, px, px)
    }

    private fun capture(name: String, px: Int = root.width) {
        System.getProperty("wear.screenshots")?.let { dir ->
            val bitmap = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            canvas.clipPath(Path().apply { addCircle(px/2f, px/2f, px/2f, Path.Direction.CW) })
            canvas.drawColor(Color.BLACK)
            root.draw(canvas)
            File(dir, "$name.png").outputStream().use {
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
        }
    }

    private fun children(v: View): List<View> = listOf(v) + if (v is ViewGroup)
        (0 until v.childCount).flatMap { children(v.getChildAt(it)) } else emptyList()

    private fun checkboxes() = children(root).filterIsInstance<CheckBox>()
    private fun labels() = children(root).filterIsInstance<TextView>().map { it.text.toString() }

    @Test fun withoutAListThePromptNamesTheDebugPhoneApp() {
        val name = screen.getString(R.string.phone_app_name)
        assertTrue(name.startsWith("atomic.place"))
        assertTrue(name.endsWith(" (debug)"))
        render("Lijst-geen-lijst", null)
        assertEquals(listOf("Nog geen taken ontvangen. Open $name op je telefoon en kijk of je daar bent ingelogd."), labels())
    }

    @Test fun oneTapChecksJustTheSelectedTask() {
        render("Lijst", page)
        val boxes = checkboxes()
        assertEquals(3, boxes.size)
        assertTrue(boxes[1].performClick())
        assertTrue(boxes[1].isChecked)
        boxes[1].jumpDrawablesToCurrentState()
        capture("Lijst-aangevinkt")
        assertFalse(boxes[0].isChecked)
        // A double tap must not check off the next row, which moves up.
        assertEquals(listOf(false, false, false), boxes.map { it.isEnabled })
        assertEquals(listOf(dishes.key("me")), calls)
    }

    @Test fun onlyTheLeftCheckboxCanCompleteATaskOnASmallScreen() {
        render("Lijst-170", page, 170)
        val check = checkboxes().first()
        val row = check.parent as ViewGroup
        val title = row.getChildAt(1) as TextView
        assertTrue(check.right <= title.left)
        val touch = 48 * screen.resources.displayMetrics.density
        assertTrue(check.width >= touch && check.height >= touch)
        assertTrue(check.contentDescription.contains("Plantjes water geven"))
        assertTrue(title.text.contains("Vandaag"))
        assertFalse(row.performClick())
        assertTrue(title.width >= touch && title.height >= touch)
        assertTrue(title.performClick())
        val opened = shadowOf(screen).nextStartedActivity
        assertEquals(TaskActivity::class.java.name, opened.component?.className)
        assertEquals("a", opened.getStringExtra(TaskActivity.ID))
        assertTrue(calls.isEmpty())
        check.performClick()
        assertEquals(listOf(plants.key("me")), calls)
    }

    @Test fun emptyListHasNoCheckableRow() {
        render("Lijst-klaar", Snapshot(0, emptyList()))
        assertTrue(labels().contains("Alles klaar"))
        assertTrue(checkboxes().isEmpty())
    }

    @Test fun allTasksAreInOneListThatKeepsItsPlace() {
        val tasks = List(60) { Item("$it", "Taak $it", "") }
        render("Lijst-lang", Snapshot(60, tasks))
        assertEquals(60, checkboxes().size)
        root.scrollTo(0, 900)
        render("Lijst-gescrold", Snapshot(59, tasks.drop(1)))
        assertEquals(900, root.scrollY)
    }

    @Test fun aRoutineShowsItsProgressAndPendingChecksACount() {
        val gym = Item("g", "Sporten", LocalDate.now().toString(), "1/2")
        render("Lijst-wachtend", Snapshot(4, listOf(gym) + page.items, pending = 2))
        assertTrue(labels().contains("Sporten\n1/2 · Vandaag"))
        assertTrue(checkboxes().first().contentDescription.contains("1/2"))
        assertTrue(labels().contains("2 wachten op je telefoon"))
        render("Lijst", page)
        assertFalse(labels().any { it.contains("telefoon") })
    }

    @Test fun aFailedCheckIsSaidAboveTheList() {
        render("Lijst-mislukt", page, failed = true)
        assertEquals(screen.getString(R.string.failed), labels().first())
        assertEquals(3, checkboxes().size)
    }

    private val call = Item("d", "Tandarts bellen", "2099-12-24", repeat = false)
    private val gym = Item("g", "Sporten", LocalDate.now().toString(), repeat = true)
    private val later = Snapshot(3, listOf(gym, call, dishes), "me")

    private fun rows() = children(root).filterIsInstance<SwipeRow>()
    private fun button(label: String) = children(root).filterIsInstance<TextView>().first { it.text.toString() == label }
    private fun pass(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    /** Drags over the middle of a row by [dx] and [dy] of its width. */
    private fun drag(row: View, dx: Float, dy: Float = 0f, from: Float = .9f, up: Boolean = true) {
        val at = Rect()
        row.getDrawingRect(at)
        scroller.offsetDescendantRectToMyCoords(row, at)
        val x = at.left + from * at.width()
        val y = at.exactCenterY() - root.scrollY
        fun send(action: Int, part: Float) {
            val event = MotionEvent.obtain(0, 0, action, x + dx * part * at.width(), y + dy * part * at.width(), 0)
            root.dispatchTouchEvent(event)
            event.recycle()
        }
        send(MotionEvent.ACTION_DOWN, 0f)
        for (step in 1..10) send(MotionEvent.ACTION_MOVE, step / 10f)
        if (up) send(MotionEvent.ACTION_UP, 1f)
    }

    @Test fun aShortSwipeGoesBack() {
        render("Lijst", later)
        drag(rows()[1], -.4f)
        pass(5000)
        assertEquals(0f, rows()[1].getChildAt(1).translationX)
        assertTrue(taps.isEmpty())
    }

    @Test fun aSwipePastHalfWayShowsTheButton() {
        for (width in listOf(170, 192, 220)) {
            render("Lijst", later, width)
            drag(rows()[1], -.6f, up = false)
            capture("Veeg-$width")
            render("Lijst", later, width)
            drag(rows()[1], -.6f)
            pass(300)
            assertEquals(-rows()[1].width / 2f, rows()[1].getChildAt(1).translationX)
            capture("Veeg-open-$width")
            render("Lijst", later, width)
            drag(rows()[0], -.6f)
            pass(300)
            capture("Veeg-overslaan-$width")
            assertTrue(taps.isEmpty())
        }
        // A tap on the rest of the row closes it, one on the button acts.
        val row = rows()[0]
        drag(row, 0f, from = .2f)
        pass(300)
        assertEquals(0f, row.getChildAt(1).translationX)
        assertNull(shadowOf(screen).nextStartedActivity)
        drag(row, -.6f)
        pass(300)
        drag(row, 0f)
        pass(5000)
        assertEquals(listOf(Change.SKIP), taps.map { it.action })
        assertEquals(listOf(gym.key("me")), calls)
    }

    @Test fun aLongSwipeSnoozesAfterTheTimeToUndo() {
        val before = System.currentTimeMillis()
        for (width in listOf(170, 192, 220)) {
            taps.clear()
            render("Lijst", later, width)
            drag(rows()[1], -.8f)
            pass(1000)
            layout(width)
            capture("Uitgesteld-$width")
            assertTrue(labels().any { it.startsWith("Naar 25\u00a0dec") })
            assertTrue(taps.isEmpty())
            pass(4000)
            val tap = taps.single()
            assertEquals(Tap(call.key("me"), Change.SNOOZE, "2099-12-25", tap.at), tap)
            assertTrue(tap.at in before..System.currentTimeMillis())
        }
    }

    @Test fun undoKeepsTheTaskAsItWas() {
        render("Lijst", later)
        drag(rows()[1], -.9f)
        pass(1000)
        // News from the phone meanwhile does not end the time to undo.
        render("Uitgesteld-ververst", later.copy(pending = 1))
        assertTrue(button("Herstel").performClick())
        pass(5000)
        assertTrue(taps.isEmpty())
        assertTrue(labels().any { it.startsWith("Tandarts bellen\n24 dec") })
    }

    @Test fun leavingOrASecondSwipeSavesTheFirstAtOnce() {
        render("Lijst", later)
        drag(rows()[1], -.9f)
        pass(300)
        layout()
        drag(rows()[0], -.9f)
        pass(300)
        assertEquals(listOf(call.key("me")), calls)
        controller.start().resume().pause()
        assertEquals(listOf(call.key("me"), gym.key("me")), calls)
        pass(5000)
        assertEquals(2, taps.size)
    }

    @Test fun otherDirectionsAreNotForTheRow() {
        val many = Snapshot(9, List(9) { call.copy(id = "$it") }, "me")
        render("Lijst", many)
        val row = rows()[0]
        drag(row, .9f, from = .05f, up = false)
        assertEquals(0f, row.getChildAt(1).translationX)
        assertFalse(row.canScrollHorizontally(-1))
        drag(row, -.1f, dy = -.6f)
        assertEquals(0f, row.getChildAt(1).translationX)
        assertTrue(root.scrollY > 0)
        pass(5000)
        assertTrue(taps.isEmpty())
        // An open row does move right, so the app stays.
        root.scrollTo(0, 0)
        drag(row, -.6f)
        pass(300)
        assertTrue(row.canScrollHorizontally(-1))
    }

    @Test fun aPracticeTaskIsNotSwiped() {
        render("Lijst", page)
        assertTrue(rows().isEmpty())
    }

    @Test fun aScreenReaderHasTheSwipesAsActions() {
        render("Lijst", later)
        fun actions(row: Int) = (rows()[row].getChildAt(1) as ViewGroup).getChildAt(1).let { title ->
            title to title.createAccessibilityNodeInfo().actionList.filter { it.label != null }.map { it.label.toString() }
        }
        assertEquals(listOf("Deze keer overslaan"), actions(0).second)
        val (title, labels) = actions(1)
        assertEquals(listOf("1 dag later", "1 week later"), labels)
        assertTrue(title.performAccessibilityAction(R.id.postpone_longer, null))
        pass(5000)
        assertEquals("2099-12-31", taps.single().date)
    }

    @Test fun dueLabelsFollowTheLocalCalendar() {
        val today = LocalDate.of(2026, 12, 31)
        fun due(iso: String) = Item("a", "", iso).dueLabel(screen, today)
        assertEquals("Vandaag", due("2026-12-31"))
        assertEquals("Morgen", due("2027-01-01"))
        assertTrue(due("2026-12-23").startsWith("23 dec"))
        assertEquals("", due("not a date"))
    }
}
