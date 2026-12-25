package io.ontola.atomic.wear

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Path
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.TextView
import androidx.wear.protolayout.LayoutElementBuilders.Layout
import androidx.wear.tiles.renderer.TileRenderer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.LocalDate
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], qualifiers = "nl-rNL-round-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TaskTileTest {
    private val service = Robolectric.buildService(TaskTile::class.java).create().get()
    private var click = ""
    private val calls = mutableListOf<String?>()

    private fun render(name: String, result: Result<Snapshot?>, width: Int = 192, tap: String = ""): FrameLayout {
        val root = FrameLayout(service)
        val px = (width * service.resources.displayMetrics.density).toInt()
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        fun layout() {
            root.measure(spec, spec)
            root.layout(0, 0, px, px)
        }
        layout()
        val renderer = TileRenderer(service, { it.run() }, { click = it.lastClickableId })
        val tree = Layout.Builder().setRoot(service.load(width, tap) { calls.add(it); result.getOrThrow() }).build()
        val inflated = renderer.inflateAsync(tree, service.tileResources(), root)
        repeat(50) {
            shadowOf(Looper.getMainLooper()).idle()
            if (!inflated.isDone) Thread.sleep(10)
        }
        val view = inflated.get(5, TimeUnit.SECONDS)
        assertNotNull(view)
        layout()
        capture(name, root, px)
        if (name.startsWith("preview-")) capture("$name-square", root, px, round = false)
        return root
    }

    private fun capture(name: String, root: View, px: Int, round: Boolean = true) {
        val bitmap = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        if (round) canvas.clipPath(Path().apply { addCircle(px/2f, px/2f, px/2f, Path.Direction.CW) })
        canvas.drawColor(Color.BLACK)
        root.draw(canvas)
        System.getProperty("wear.screenshots")?.let { dir ->
            File(dir, "$name.png").outputStream().use {
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, it)
            }
        }
    }

    private fun children(v: View): List<View> = listOf(v) + if (v is ViewGroup)
        (0 until v.childCount).flatMap { children(v.getChildAt(it)) } else emptyList()

    private fun labels(root: View) = children(root).filterIsInstance<TextView>().map { it.text.toString() }

    private val plants = Item("a", "Plantjes water geven", LocalDate.now().toString())
    private val dishes = Item("b", "Vaatwasser uitruimen", "")
    private val vitamins = Item("c", "Vitamines", "")
    private val list = Snapshot(3, listOf(plants, dishes, vitamins), "me")

    private fun tap(button: View) {
        assertTrue(button.performClick())
        shadowOf(Looper.getMainLooper()).idle()
    }

    @Test fun onlyTheLeftBoxesCheckTheVisibleTasks() {
        for (size in listOf(160, 170, 192, 220)) {
            val root = render("Tegel-$size", Result.success(list), size)
            assertTrue(labels(root).any { it.contains("Plantjes") })
            assertTrue(labels(root).any { it.contains("Vaatwasser") })
            assertFalse(labels(root).contains("Vitamines"))
            assertTrue(labels(root).contains("Alle taken"))
            // The + has its own test.
            val buttons = children(root).filter { it.isClickable } - plus(root).toSet()
            assertEquals(6, buttons.size)
            val density = service.resources.displayMetrics.density
            listOf(plants, dishes).forEachIndexed { index, item ->
                val box = buttons[index * 2]
                assertTrue(box.width >= 48 * density && box.height >= 48 * density)
                val point = IntArray(2)
                box.getLocationOnScreen(point)
                assertTrue(point[0] + box.width < root.width / 2)
                tap(box)
                assertEquals("done/${item.key("me")}/0", click)
            }
        }
        assertEquals(List(4) { null }, calls)
    }

    private fun plus(root: View) = children(root).filter { it.isClickable && it.contentDescription == "Nieuwe taak" }

    @Test fun thePlusIsThereWhereItIsBigEnough() {
        val one = Snapshot(1, listOf(plants), "me")
        val none = Snapshot(0, emptyList(), "me")
        for ((snapshot, name, from) in listOf(
            Triple(list, "", 200), Triple(one, "-een", 160), Triple(none, "-klaar", 160))) {
            for (size in listOf(160, 170, 192, 200, 220)) {
                val root = render("Tegel-plus$name-$size", Result.success(snapshot), size)
                val buttons = plus(root)
                if (size < from) {
                    // Two tasks on a small screen: in the list of the app.
                    assertTrue(buttons.isEmpty())
                    continue
                }
                val density = service.resources.displayMetrics.density
                val button = buttons.single()
                assertTrue(button.width >= 48 * density && button.height >= 48 * density)
                tap(button)
                val opened = shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity
                assertEquals(TasksActivity::class.java.name, opened.component?.className)
                assertTrue(opened.getBooleanExtra(TasksActivity.ADD, false))
            }
        }
        // Nobody would receive it.
        assertTrue(plus(render("Geen-lijst", Result.success(null))).isEmpty())
        assertTrue(plus(render("Mislukt", Result.failure(Exception()))).isEmpty())
    }

    @Test fun aNewTaskThatWaitsIsNotAllCaughtUp() {
        val new = Snapshot(1, emptyList(), "me", 1, added = listOf(Added("me", "1", "Melk", 1)))
        val root = render("Tegel-wacht", Result.success(new))
        assertTrue(labels(root).containsAll(listOf("1 open", "1 wacht op je telefoon")))
        assertFalse(labels(root).contains("Alles klaar"))
    }

    @Test fun aTitleOpensItsOwnTask() {
        val root = render("Tegel", Result.success(list))
        tap(children(root).filter { it.isClickable }[3])
        val opened = shadowOf(RuntimeEnvironment.getApplication()).nextStartedActivity
        assertEquals(TaskActivity::class.java.name, opened.component?.className)
        assertEquals("b", opened.getStringExtra(TaskActivity.ID))
    }

    @Test fun tilePickerPreviewDutch() {
        render("preview-nl", Result.success(list), 200)
    }

    @Test @Config(qualifiers = "en-rUS-round-xhdpi")
    fun tilePickerPreviewEnglish() {
        render("preview-en", Result.success(Snapshot(3, listOf(
            Item("a", "Water the plants", LocalDate.now().toString()),
            Item("b", "Unload the dishwasher", ""),
            Item("c", "Vitamins", "")
        ))), 200)
    }

    @Test fun pageArrowsReadWithoutCheckingAndTheLastTaskUsesItsOwnKey() {
        val first = render("First", Result.success(list))
        tap(children(first).last { it.isClickable })
        assertEquals("page/2", click)
        val second = render("Second", Result.success(list), tap = click)
        assertTrue(labels(second).contains("Vitamines"))
        assertFalse(labels(second).any { it.contains("Plantjes") })
        val buttons = children(second).filter { it.isClickable }
        tap(buttons[2])
        assertEquals("page/0", click)
        tap(buttons[0])
        val key = vitamins.key("me")
        assertEquals("done/$key/2", click)
        val done = render("LastRemoved", Result.success(Snapshot(2, list.items.take(2))), tap = click)
        assertTrue(labels(done).any { it.contains("Plantjes") })
        assertEquals(listOf(null, null, key), calls)
    }

    @Test fun pagingStopsAtTheTasksThatFitOnTheWatch() {
        val tasks = List(200) { Item("$it", "Task $it", "") }
        val end = render("Laatste", Result.success(Snapshot(250, tasks)), tap = "page/400")
        assertTrue(labels(end).contains("250 open"))
        assertTrue(labels(end).contains("Task 199"))
    }

    @Test fun aCheckUsesTheSelectedKeyOnceThenRendersTheResult() {
        val key = dishes.key("me")
        val updated = Snapshot(2, listOf(plants, vitamins), checked = true)
        val root = render("Afgevinkt", Result.success(updated), tap = "done/$key/0")
        assertEquals(listOf(key), calls)
        assertTrue(labels(root).contains("✓  2 open"))
        assertTrue(labels(root).contains("Vitamines"))
        assertFalse(labels(root).any { it.contains("Vaatwasser") })
        // An old tile: the row is gone, so nothing was saved.
        val old = render("Verlopen", Result.success(updated.copy(checked = false)), tap = "done/$key/0")
        assertTrue(labels(old).contains("2 open"))
    }

    @Test fun aRoutineShowsItsProgressEvenWithALongTitle() {
        for (size in listOf(160, 192)) {
            val root = render("Voortgang-$size", Result.success(Snapshot(2, listOf(
                Item("a", "Twee keer per week naar de sportschool", "", "1/2"),
                Item("b", "Water drinken", "", "0.25/1 L")
            ))), size)
            val shown = children(root).filterIsInstance<TextView>()
            for (progress in listOf("1/2", "0.25/1 L")) {
                val label = shown.single { it.text.toString() == progress }
                assertTrue(label.height > 0)
                assertEquals(0, label.layout.getEllipsisCount(0))
            }
        }
    }

    /** The app shows the same line, see TasksActivityTest. */
    @Test fun theDueDateIsUnderTheTitle() {
        val today = LocalDate.now()
        val root = render("Datum", Result.success(Snapshot(2, listOf(
            Item("a", "Sporten", today.toString(), "1/2"),
            Item("b", "Vaatwasser uitruimen", today.plusDays(1).toString())
        ))))
        assertTrue(labels(root).containsAll(listOf("Sporten", "1/2 · Vandaag", "Vaatwasser uitruimen", "Morgen")))
    }

    @Test fun emptyNoListAndFailureAreDistinct() {
        val empty = render("Klaar", Result.success(Snapshot(0, emptyList())))
        assertTrue(labels(empty).contains("Alles klaar"))
        val none = render("Geen-lijst", Result.success(null), 170)
        assertEquals(listOf(service.getString(R.string.connect, service.getString(R.string.phone_app_name)), "Alle taken"), labels(none))
        val failed = render("Mislukt", Result.failure(Exception()), tap = "done/${plants.key("me")}/0")
        assertTrue(labels(failed).contains(service.getString(R.string.failed)))
        assertTrue(labels(failed).contains("Alle taken"))
    }
}
