package io.ontola.atomic.wear

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
import android.view.View
import android.view.ViewGroup
import android.widget.CheckBox
import android.widget.TextView
import org.json.JSONObject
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
    private val page = Snapshot(3, listOf(
        Item("a", "Plantjes water geven", LocalDate.now().toString()),
        Item("b", "Vaatwasser uitruimen", ""),
        Item("c", "Vitamines", "")
    ))

    @After fun close() { controller.destroy() }

    private fun render(snapshot: Snapshot, width: Int = 192) {
        screen.showTasks(snapshot) { calls.add(it) }
        val px = (width * screen.resources.displayMetrics.density).toInt()
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        root.measure(spec, spec)
        root.layout(0, 0, px, px)
        System.getProperty("wear.screenshots")?.let { dir ->
            val bitmap = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bitmap)
            canvas.clipPath(Path().apply { addCircle(px/2f, px/2f, px/2f, Path.Direction.CW) })
            canvas.drawColor(Color.BLACK)
            root.draw(canvas)
            File(dir, "Lijst-$width-${snapshot.count}.png").outputStream().use {
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
        }
    }

    private fun children(v: View): List<View> = listOf(v) + if (v is ViewGroup)
        (0 until v.childCount).flatMap { children(v.getChildAt(it)) } else emptyList()

    private fun checkboxes() = children(root).filterIsInstance<CheckBox>()
    private fun labels() = children(root).filterIsInstance<TextView>().map { it.text.toString() }

    @Test fun connectionPromptNamesTheDebugPhoneApp() {
        val name = screen.getString(R.string.phone_app_name)
        assertTrue(name.startsWith("atomic.place"))
        assertTrue(name.endsWith(" (debug)"))
        assertEquals("Open $name op je telefoon en log in.", screen.getString(R.string.connect, name))
    }

    @Test fun oneTapChecksJustTheSelectedTask() {
        render(page)
        val boxes = checkboxes()
        assertEquals(3, boxes.size)
        assertTrue(boxes[1].performClick())
        assertTrue(boxes[1].isChecked)
        assertFalse(boxes[0].isChecked)
        assertTrue(boxes.none { it.isEnabled })
        assertEquals(listOf("b"), calls)
    }

    @Test fun onlyTheLeftCheckboxCanCompleteATaskOnASmallScreen() {
        render(page, 170)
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
        assertEquals(listOf("a"), calls)
    }

    @Test fun emptyListHasNoCheckableRow() {
        render(Snapshot(0, emptyList()))
        assertTrue(labels().contains("Alles klaar"))
        assertTrue(checkboxes().isEmpty())
    }

    @Test fun listShowsTitlesAndCanPageThroughTasks() {
        val result = Phone.parse(JSONObject("""{"state":"ok","count":36,"rows":[{"title":"Vitamines","due":"","action":"c"}],"next":"list/24"}"""))
        assertEquals("list/24", result.next)
        assertNull(result.previous)
        render(result)
        assertTrue(labels().contains("Vitamines"))
        assertTrue(labels().contains("Volgende pagina"))
    }

    @Test fun aRoutineShowsItsProgress() {
        val result = Phone.parse(JSONObject("""{"state":"ok","count":1,"rows":[{"title":"Sporten","due":"${LocalDate.now()}","action":"c","progress":"1/2"}]}"""))
        render(result)
        assertTrue(labels().contains("Sporten\n1/2 · Vandaag"))
        assertTrue(checkboxes().single().contentDescription.contains("1/2"))
    }

    @Test fun dueLabelsFollowTheLocalCalendar() {
        val today = LocalDate.of(2026, 12, 31)
        fun due(iso: String) = Item("a", "", iso).dueLabel(screen, today)
        assertEquals("Vandaag", due("2026-12-31"))
        assertEquals("Morgen", due("2027-01-01"))
        assertTrue(due("2026-12-23").startsWith("23 dec"))
        assertEquals("", due("not a date"))
    }

    @Test(expected = StaleAction::class)
    fun invalidActionIsNeverTreatedAsCompletion() {
        Phone.parse(JSONObject("""{"state":"stale"}"""))
    }
}
