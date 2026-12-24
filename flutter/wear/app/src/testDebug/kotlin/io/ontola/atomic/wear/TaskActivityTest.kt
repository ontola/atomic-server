package io.ontola.atomic.wear

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
import android.view.View
import android.view.ViewGroup
import android.widget.Button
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
import java.time.LocalDate

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], qualifiers = "nl-rNL-round-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TaskActivityTest {
    private val call = Item("did:ad:call", "De tandarts bellen voor een nieuwe afspraak in januari",
        "2099-12-24", repeat = false)
    private val controller = Robolectric.buildActivity(TaskActivity::class.java,
        Intent().putExtra(TaskActivity.ID, call.id)).create()
    private val screen = controller.get()
    private val root = screen.findViewById<ViewGroup>(android.R.id.content).getChildAt(0) as ViewGroup
    private val taps = mutableListOf<Tap>()

    @After fun close() { controller.destroy() }

    private fun render(name: String, item: Item, width: Int = 192, failed: Boolean = false) {
        screen.send = { taps.add(it) }
        screen.show(Snapshot(1, listOf(item), "me"), failed)
        val px = (width * screen.resources.displayMetrics.density).toInt()
        // As on a watch this wide: the test's own screen is wider.
        val pad = (px * .08f).toInt()
        with(root.getChildAt(0)) { setPadding(pad, paddingTop, pad, paddingBottom) }
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        root.measure(spec, spec)
        root.layout(0, 0, px, px)
        root.scrollTo(0, 0)
        capture("$name-$width")
        root.scrollBy(0, 10_000)
        root.scrollTo(0, maxOf(0, root.getChildAt(0).height - px))
        capture("$name-$width-onder")
    }

    private fun capture(name: String) {
        val dir = System.getProperty("wear.screenshots") ?: return
        val px = root.width
        val bitmap = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.clipPath(Path().apply { addCircle(px/2f, px/2f, px/2f, Path.Direction.CW) })
        canvas.translate(0f, -root.scrollY.toFloat())
        root.draw(canvas)
        File(dir, "$name.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun children(v: View): List<View> = listOf(v) + if (v is ViewGroup)
        (0 until v.childCount).flatMap { children(v.getChildAt(it)) } else emptyList()

    private fun buttons() = children(root).filterIsInstance<Button>()
    private fun labels() = buttons().map { it.text.toString().replace(".", "") }

    @Test fun showsTheWholeTitleAndWhatYouCanDo() {
        for (size in listOf(170, 192, 220)) {
            render("Taak", call, size)
            val title = children(root).filterIsInstance<TextView>().first()
            assertTrue(title.text.startsWith(call.title))
            assertEquals(0, title.layout.getEllipsisCount(title.lineCount - 1))
            assertEquals(listOf("Klaar", "1 dag later\n25 dec", "1 week later\n31 dec", "Open op telefoon"), labels())
            assertTrue(buttons().all { it.height >= 48 * screen.resources.displayMetrics.density })
        }
    }

    @Test fun aButtonSavesItsActionOnce() {
        for ((index, expected) in listOf(
            Tap(call.key("me")),
            Tap(call.key("me"), Change.SNOOZE, "2099-12-25"),
            Tap(call.key("me"), Change.SNOOZE, "2099-12-31"),
        ).withIndex()) {
            taps.clear()
            render("Taak", call)
            assertTrue(buttons()[index].performClick())
            assertEquals(expected, taps.single().copy(at = expected.at))
            assertTrue(buttons().none { it.isEnabled })
        }
    }

    @Test fun aRepeatingTaskIsSkippedAndAPracticeTaskOnlyDone() {
        render("Taak-herhaalt", call.copy(title = "Sporten", due = LocalDate.now().toString(), progress = "1/2", repeat = true))
        assertEquals(listOf("Klaar", "Deze keer overslaan", "Open op telefoon"), labels())
        buttons()[1].performClick()
        assertEquals(Change.SKIP, taps.single().action)
        render("Taak-oefening", call.copy(repeat = null))
        assertEquals(listOf("Klaar", "Open op telefoon"), labels())
    }

    @Test fun aTaskWithAWebAddressIsNotOpenedOnThePhone() {
        val web = call.copy(id = "https://example.com/task")
        val other = Robolectric.buildActivity(TaskActivity::class.java, Intent().putExtra(TaskActivity.ID, web.id)).create()
        other.get().show(Snapshot(1, listOf(web), "me"))
        val shown = children(other.get().findViewById(android.R.id.content)).filterIsInstance<Button>()
        assertEquals(3, shown.size)
        other.destroy()
    }

    @Test fun aTaskThatIsGoneOpensTheList() {
        screen.show(Snapshot(0, emptyList(), "me"))
        assertEquals(TasksActivity::class.java.name, shadowOf(screen).nextStartedActivity.component?.className)
        assertTrue(screen.isFinishing)
    }

    @Test fun aFailureIsSaidAboveTheTask() {
        render("Taak-mislukt", call, failed = true)
        assertEquals(screen.getString(R.string.failed), children(root).filterIsInstance<TextView>().first().text)
        assertEquals(4, buttons().size)
    }

    @Test fun theLinkForThePhoneNamesTheTaskAndThisBuild() {
        val intent = screen.phoneIntent(call.id)
        assertEquals(Intent.ACTION_VIEW, intent.action)
        assertEquals(call.id, intent.dataString)
        assertEquals(setOf(Intent.CATEGORY_BROWSABLE), intent.categories)
        assertEquals("io.ontola.atomic.debug", intent.`package`)
        for ((name, sent, says) in listOf(
            Triple("Taak-telefoon", true, "Kijk op je telefoon"),
            Triple("Taak-geen-telefoon", false, "Geen verbinding met je telefoon"),
        )) {
            render("Taak", call)
            screen.phoneAnswered(buttons().last(), sent)
            render(name, call)
            assertEquals("Open op telefoon\n$says", labels().last())
        }
    }
}
