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
    private val calls = mutableListOf<String>()
    private val a = "a".repeat(32)
    private val b = "b".repeat(32)

    private fun render(name: String, result: Result<Snapshot>, width: Int = 192, tap: String = ""): FrameLayout {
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

    private val list = Snapshot(3, listOf(
        Item(a, "Plantjes water geven", LocalDate.now().toString()),
        Item(b, "Vaatwasser uitruimen", ""),
        Item("c".repeat(32), "Vitamines", ""),
    ))

    @Test fun onlyTheLeftBoxesCheckTheVisibleTasks() {
        for (size in listOf(160, 170, 192, 220)) {
            val root = render("Tegel-$size", Result.success(list), size)
            assertTrue(labels(root).any { it.contains("Plantjes") })
            assertTrue(labels(root).any { it.contains("Vaatwasser") })
            assertFalse(labels(root).contains("Vitamines"))
            assertTrue(labels(root).contains("Alle taken"))
            val buttons = children(root).filter { it.isClickable }
            assertEquals(7, buttons.size)
            val density = service.resources.displayMetrics.density
            listOf(a, b).forEachIndexed { index, token ->
                val box = buttons[index * 2 + 1]
                assertTrue(box.width >= 48 * density && box.height >= 48 * density)
                val point = IntArray(2)
                box.getLocationOnScreen(point)
                assertTrue(point[0] + box.width < root.width / 2)
                assertTrue(box.performClick())
                shadowOf(Looper.getMainLooper()).idle()
                assertEquals("done/$token/0", click)
            }
            assertTrue(buttons.first().performClick())
            shadowOf(Looper.getMainLooper()).idle()
            assertEquals("list", click)
        }
        assertEquals(List(4) { "list" }, calls)
    }

    @Test fun tilePickerPreviewDutch() {
        render("preview-nl", Result.success(list), 200)
    }

    @Test @Config(qualifiers = "en-rUS-round-xhdpi")
    fun tilePickerPreviewEnglish() {
        render("preview-en", Result.success(Snapshot(3, listOf(
            Item(a, "Water the plants", ""),
            Item(b, "Unload the dishwasher", "")
        ))), 200)
    }

    @Test fun pageArrowsReadWithoutCheckingAndTheLastTaskUsesItsOwnHandle() {
        val first = render("First", Result.success(list))
        fun tap(button: View) {
            assertTrue(button.performClick())
            shadowOf(Looper.getMainLooper()).idle()
        }
        tap(children(first).last { it.isClickable })
        assertEquals("page/2", click)
        val second = render("Second", Result.success(list), tap = click)
        assertTrue(labels(second).contains("Vitamines"))
        assertFalse(labels(second).any { it.contains("Plantjes") })
        val buttons = children(second).filter { it.isClickable }
        tap(buttons[3])
        assertEquals("page/0", click)
        tap(buttons[1])
        val token = "c".repeat(32)
        assertEquals("done/$token/2", click)
        val done = render("LastRemoved", Result.success(Snapshot(2, list.items.take(2))), tap = click)
        assertTrue(labels(done).any { it.contains("Plantjes") })
        assertEquals(listOf("list", "list", token), calls)
    }

    @Test fun pagingAcrossPhoneBatchesAndBackAfterTheLastTask() {
        val tasks = List(25) { Item(it.toString(16).padStart(32, '0'), "Task $it", "") }
        val first = Snapshot(25, tasks.take(24), next = "list/24")
        val next = Snapshot(25, tasks.drop(24), previous = "list/0")
        val before = render("Page12", Result.success(first), tap = "page/22")
        assertTrue(labels(before).contains("Task 23"))
        val after = render("Page13", Result.success(next), tap = "page/24")
        assertTrue(labels(after).contains("Task 24"))
        val token = tasks.last().action
        val done = render("Page12Again", Result.success(first.copy(count = 24)), tap = "done/$token/24")
        assertTrue(labels(done).contains("Task 23"))
        assertEquals(listOf("list", "list/24", token), calls)
    }

    @Test fun aCheckUsesTheSelectedTokenOnceThenRendersTheReply() {
        val updated = Snapshot(2, listOf(list.items.first(), list.items.last()))
        val root = render("Afgevinkt", Result.success(updated), tap = "done/$b")
        assertEquals(listOf(b), calls)
        assertTrue(labels(root).contains("✓  2 open"))
        assertTrue(labels(root).contains("Vitamines"))
        assertFalse(labels(root).any { it.contains("Vaatwasser") })
    }

    @Test fun aRoutineShowsItsProgressEvenWithALongTitle() {
        for (size in listOf(160, 192)) {
            val root = render("Voortgang-$size", Result.success(Snapshot(2, listOf(
                Item(a, "Twee keer per week naar de sportschool", "", "1/2"),
                Item(b, "Water drinken", "", "0.25/1 L")
            ))), size)
            val shown = children(root).filterIsInstance<TextView>()
            for (progress in listOf("1/2", "0.25/1 L")) {
                val label = shown.single { it.text.toString() == progress }
                assertTrue(label.height > 0)
                assertEquals(0, label.layout.getEllipsisCount(0))
            }
        }
    }

    @Test fun emptyAndDisconnectedAreDistinct() {
        val empty = render("Klaar", Result.success(Snapshot(0, emptyList())))
        assertTrue(labels(empty).contains("Alles klaar"))
        val offline = render("Offline", Result.failure(Exception("no phone")), 170)
        assertTrue(labels(offline).any { it.contains(service.getString(R.string.phone_app_name)) })
        assertTrue(labels(offline).contains("Vernieuwen"))
        assertTrue(children(offline).first { it.isClickable }.performClick())
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("list", click)
    }

    @Test fun aMissingReplyAndAnExpiredCheckNeverRetryTheWrite() {
        val lost = render("Onbekend", Result.failure(Exception()), tap = "done/$a")
        assertTrue(labels(lost).contains(service.getString(R.string.unknown)))
        val stale = render("Verlopen", Result.failure(StaleAction()), tap = "done/$b")
        assertTrue(labels(stale).contains(service.getString(R.string.stale)))
        service.load(192, "done/list/24") { calls.add(it); list }
        assertEquals(listOf(a, b, "list"), calls)
    }
}
