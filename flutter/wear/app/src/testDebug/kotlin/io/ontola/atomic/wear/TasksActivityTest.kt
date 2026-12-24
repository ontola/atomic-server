package io.ontola.atomic.wear

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], qualifiers = "nl-rNL-round-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TasksActivityTest {
    private val controller = Robolectric.buildActivity(TasksActivity::class.java).create()
    private val screen = controller.get()
    private val root = screen.findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
    private val calls = mutableListOf<String>()
    private val plants = Item("a", "Plantjes water geven", LocalDate.now().toString())
    private val dishes = Item("b", "Vaatwasser uitruimen", "")
    private val page = Snapshot(3, listOf(plants, dishes, Item("c", "Vitamines", "")), "me")

    @After fun close() { controller.destroy() }

    private fun render(name: String, snapshot: Snapshot?, width: Int = 192, failed: Boolean = false) {
        screen.showTasks(snapshot, failed) { calls.add(it) }
        val px = (width * screen.resources.displayMetrics.density).toInt()
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        root.measure(spec, spec)
        root.layout(0, 0, px, px)
        capture(name, px)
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
        assertFalse(title.performClick())
        assertFalse(row.performClick())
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

    @Test fun dueLabelsFollowTheLocalCalendar() {
        val today = LocalDate.of(2026, 12, 31)
        fun due(iso: String) = Item("a", "", iso).dueLabel(screen, today)
        assertEquals("Vandaag", due("2026-12-31"))
        assertEquals("Morgen", due("2027-01-01"))
        assertTrue(due("2026-12-23").startsWith("23 dec"))
        assertEquals("", due("not a date"))
    }
}
