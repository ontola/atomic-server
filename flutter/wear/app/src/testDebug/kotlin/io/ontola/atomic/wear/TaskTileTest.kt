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
import androidx.wear.protolayout.ResourceBuilders.Resources
import androidx.wear.tiles.renderer.TileRenderer
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.time.Instant
import java.time.LocalDate
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [33], qualifiers = "nl-rNL-round-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TaskTileTest {
    private val service = Robolectric.buildService(TaskTile::class.java).create().get()
    private var click = ""

    private fun render(name: String, result: Result<Snapshot>, width: Int = 192, changed: Boolean = false): FrameLayout {
        val root = FrameLayout(service)
        val px = (width * service.resources.displayMetrics.density).toInt()
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        fun layout() {
            root.measure(spec, spec)
            root.layout(0, 0, px, px)
        }
        layout()
        val renderer = TileRenderer(service, { it.run() }, { click = it.lastClickableId })
        val tree = Layout.Builder().setRoot(service.layout(width, result, changed)).build()
        val inflated = renderer.inflateAsync(tree, Resources.Builder().setVersion("1").build(), root)
        repeat(50) {
            shadowOf(Looper.getMainLooper()).idle()
            if (!inflated.isDone) Thread.sleep(10)
        }
        val view = inflated.get(5, TimeUnit.SECONDS)
        assertNotNull(view)
        layout()
        capture(name, root, px)
        return root
    }

    private fun capture(name: String, root: View, px: Int) {
        val bitmap = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        canvas.clipPath(Path().apply { addCircle(px/2f, px/2f, px/2f, Path.Direction.CW) })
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

    @Test fun openTasks() {
        val result = Phone.parse(JSONObject("""{"state":"ok","count":3,"rows":[{"title":"Plantjes water geven","due":"${LocalDate.now()}","action":"abc"}]}"""))
        val screen = render("Taken", Result.success(result))
        assertTrue(labels(screen).any { it.contains("Plantjes") })
        assertTrue(children(screen).first { it.isClickable }.performClick())
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("done/abc", click)
        val small = render("Klein", Result.success(result), 170)
        for (root in listOf(screen, small)) {
            val buttons = children(root).filter { it.isClickable }
            assertEquals(2, buttons.size)
            assertTrue(buttons.all { it.height >= 48 * service.resources.displayMetrics.density })
        }
        val next = Snapshot(2, listOf(Item("def", "Vaatwasser uitruimen", "")))
        val changed = render("Afgevinkt", Result.success(next), changed = true)
        assertTrue(labels(changed).contains("✓  2 open"))
        assertTrue(labels(changed).any { it.contains("Vaatwasser") })
    }

    @Test fun emptyAndDisconnectedAreDistinct() {
        val empty = render("Klaar", Result.success(Snapshot(0, emptyList())))
        assertTrue(labels(empty).contains("Alles klaar"))
        val offline = render("Offline", Result.failure(Exception("no phone")))
        assertTrue(labels(offline).contains("Vernieuwen"))
        assertTrue(children(offline).first { it.isClickable }.performClick())
        shadowOf(Looper.getMainLooper()).idle()
        assertEquals("list", click)
    }

    @Test fun shortcutOpensTheListWithoutCompletingAnything() {
        val source = Robolectric.buildService(TaskCount::class.java).create().get()
        val data = source.getPreviewData(ComplicationType.SHORT_TEXT) as ShortTextComplicationData
        assertEquals("3", data.text.getTextAt(source.resources, Instant.EPOCH).toString())
        val intent = shadowOf(requireNotNull(data.tapAction)).savedIntent
        assertEquals(TasksActivity::class.java.name, intent.component?.className)
        assertNull(intent.extras)
        val icon = source.getPreviewData(ComplicationType.MONOCHROMATIC_IMAGE)
        assertEquals(data.tapAction, icon?.tapAction)
        assertNull(source.getPreviewData(ComplicationType.LONG_TEXT))
    }

    @Test fun dueLabelsFollowTheLocalCalendar() {
        val today = LocalDate.of(2026, 12, 31)
        fun due(iso: String) = Item("a", "", iso).dueLabel(service, today)
        assertEquals("Vandaag", due("2026-12-31"))
        assertEquals("Morgen", due("2027-01-01"))
        assertTrue(due("2026-12-23").startsWith("23 dec"))
        assertEquals("", due("not a date"))
    }

    @Test fun listShowsTitlesAndCanPageThroughTasks() {
        val page = Phone.parse(JSONObject("""{"state":"ok","count":36,"rows":[{"title":"Plantjes water geven","due":"${LocalDate.now()}","action":"a"},{"title":"Vaatwasser uitruimen","due":"","action":"b"},{"title":"Vitamines","due":"","action":"c"}],"next":"list/24"}"""))
        assertEquals("list/24", page.next)
        assertNull(page.previous)
        val controller = Robolectric.buildActivity(TasksActivity::class.java).create()
        val screen = controller.get()
        screen.showTasks(page)
        val root = screen.findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
        val px = (192 * service.resources.displayMetrics.density).toInt()
        val spec = View.MeasureSpec.makeMeasureSpec(px, View.MeasureSpec.EXACTLY)
        root.measure(spec, spec)
        root.layout(0, 0, px, px)
        capture("Lijst", root, px)
        assertTrue(labels(root).any { it.contains("Plantjes") && it.contains("Vandaag") })
        assertTrue(labels(root).contains("Volgende pagina"))
        controller.destroy()
    }

    @Test(expected = StaleAction::class)
    fun invalidActionIsNeverTreatedAsCompletion() {
        Phone.parse(JSONObject("""{"state":"stale"}"""))
    }
}
