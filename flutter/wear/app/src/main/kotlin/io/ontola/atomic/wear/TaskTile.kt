package io.ontola.atomic.wear

import android.graphics.Color
import androidx.concurrent.futures.CallbackToFutureAdapter
import androidx.wear.protolayout.ActionBuilders.*
import androidx.wear.protolayout.ColorBuilders.argb
import androidx.wear.protolayout.DimensionBuilders.dp
import androidx.wear.protolayout.DimensionBuilders.sp
import androidx.wear.protolayout.LayoutElementBuilders.*
import androidx.wear.protolayout.ModifiersBuilders.*
import androidx.wear.protolayout.ResourceBuilders.AndroidImageResourceByResId
import androidx.wear.protolayout.ResourceBuilders.ImageResource
import androidx.wear.protolayout.ResourceBuilders.Resources
import androidx.wear.protolayout.StateBuilders.State
import androidx.wear.protolayout.TimelineBuilders.Timeline
import androidx.wear.tiles.EventBuilders
import androidx.wear.tiles.RequestBuilders.ResourcesRequest
import androidx.wear.tiles.RequestBuilders.TileRequest
import androidx.wear.tiles.TileBuilders.Tile
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import java.time.Duration
import java.time.ZonedDateTime
import java.util.concurrent.Executors

/** Two tasks at a time. A check names its row by key, never by its position. */
class TaskTile : TileService() {
    private val worker = Executors.newSingleThreadExecutor()
    private val accent = Color.rgb(118, 211, 255)
    private val surface = Color.rgb(25, 30, 43)

    internal fun tileResources(): Resources = Resources.Builder()
        .setVersion("2")
        .addIdToImageMapping("place", ImageResource.Builder()
            .setAndroidResourceByResId(AndroidImageResourceByResId.Builder()
                .setResourceId(R.drawable.place_mark).build()).build())
        .build()

    override fun onTileResourcesRequest(requestParams: ResourcesRequest): ListenableFuture<Resources> =
        CallbackToFutureAdapter.getFuture { result ->
            result.set(tileResources())
            "Task tile resources"
        }

    override fun onTileRequest(requestParams: TileRequest): ListenableFuture<Tile> =
        CallbackToFutureAdapter.getFuture { result ->
            val tapped = requestParams.currentState.lastClickableId
            val width = requestParams.deviceConfiguration.screenWidthDp.coerceAtLeast(160)
            worker.execute {
                var missing = true
                val screen = load(width, tapped) { key ->
                    (if (key == null) TaskStore.load(this) else TaskStore.check(this, key))
                        .also { missing = it == null }
                }
                result.set(Tile.Builder()
                    .setResourcesVersion("2")
                    // Changes ask for an update themselves, but the system may drop
                    // that. Today and tomorrow move at midnight.
                    .setFreshnessIntervalMillis(minOf(untilMidnight(), if (missing) 60_000L else 900_000L))
                    .setState(State.Builder().build())
                    .setTileTimeline(Timeline.fromLayoutElement(screen))
                    .build())
            }
            "Open tasks"
        }

    /** Swiping to the tile shows what arrived meanwhile. */
    @Deprecated("The replacement reports in batches, so too late to refresh")
    override fun onTileEnterEvent(requestParams: EventBuilders.TileEnterEvent) {
        getUpdater(this).requestUpdate(TaskTile::class.java)
    }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun untilMidnight(): Long {
        val now = ZonedDateTime.now()
        return Duration.between(now, now.toLocalDate().plusDays(1).atStartOfDay(now.zone)).toMillis() + 1_000L
    }

    /** [tasks] checks off the row with the given key, if any, and returns the list. */
    internal fun load(width: Int, tapped: String, tasks: (String?) -> Snapshot?): LayoutElement {
        val check = Regex("done/([0-9a-f]{32})/([0-9]{1,9})").matchEntire(tapped)
        val key = check?.groupValues?.get(1)
        val target = check?.groupValues?.get(2) ?: tapped.removePrefix("page/")
        val start = target.toIntOrNull()?.takeIf { it >= 0 && it % 2 == 0 } ?: 0
        val result = runCatching { tasks(key) }
        val snapshot = result.getOrNull()
        if (snapshot == null) {
            val message = if (result.isFailure) getString(R.string.failed)
                else getString(R.string.connect, getString(R.string.phone_app_name))
            val column = Column.Builder().addContent(Box.Builder().setWidth(dp(width * .76f))
                .addContent(text(message, 13f, Color.WHITE, 6)).build())
            return column.addContent(gap())
                .addContent(button(getString(R.string.more), "open", width * .62f, 48f, openList())).build()
        }

        // The last page can disappear while checking its final task.
        val last = (snapshot.items.size - 1).coerceAtLeast(0) / 2 * 2
        val offset = minOf(start, last)
        val rows = snapshot.items.drop(offset).take(2)
        val height = if (snapshot.items.size >= 2) ((width - 100f) / 2f).coerceIn(30f, 48f) else 48f
        val count = getString(R.string.open, snapshot.count)
        val column = Column.Builder().addContent(header(count, snapshot.checked, height))
        val link = openList()
        val body = Column.Builder()
        if (rows.isEmpty()) {
            body.addContent(text(getString(R.string.done), 16f, Color.WHITE))
        }
        rows.forEachIndexed { index, item ->
            if (index > 0) body.addContent(gap())
            body.addContent(row(item, item.key(snapshot.owner), width * .84f, offset, link))
        }
        column.addContent(Box.Builder().setHeight(dp(if (snapshot.items.size >= 2) 100f else 48f))
            .addContent(body.build()).build())
        val footer = Row.Builder()
        if (last > 0) footer.addContent(arrow(offset - 2, last, height, true))
        val compact = height < 42f
        footer.addContent(button(getString(R.string.more), "open",
            if (compact) 56f else 68f, height, link, if (compact) 12f else 13f))
        if (last > 0) footer.addContent(arrow(offset + 2, last, height, false))
        return column.addContent(footer.build()).build()
    }

    private fun openList() = LaunchAction.Builder().setAndroidActivity(AndroidActivity.Builder()
        .setPackageName(packageName).setClassName(TasksActivity::class.java.name).build()).build()

    private fun header(count: String, checked: Boolean, height: Float): Box {
        val label = if (checked) "✓  $count" else count
        val content = Row.Builder()
            .addContent(Image.Builder().setResourceId("place")
                .setWidth(dp(23f)).setHeight(dp(23f)).build())
            .addContent(Spacer.Builder().setWidth(dp(4f)).build())
            .addContent(text(label, 13f, Color.WHITE)).build()
        return Box.Builder().setWidth(dp(100f)).setHeight(dp(height))
            .addContent(content).build()
    }

    private fun arrow(target: Int, last: Int, height: Float, previous: Boolean): Box {
        val enabled = target in 0..last
        // Keep the touch area wide, but move the glyph away from the round edge.
        val box = Box.Builder().setWidth(dp(height)).setHeight(dp(height))
            .setHorizontalAlignment(if (previous) HORIZONTAL_ALIGN_END else HORIZONTAL_ALIGN_START)
        if (enabled) {
            val label = getString(if (previous) R.string.previous else R.string.next)
            box.setModifiers(tap("page/$target", label))
        }
        val inset = if (height < 42f) 15f else 26f
        val chevron = text(if (previous) "‹" else "›", if (height < 42f) 20f else 24f,
            if (enabled) accent else Color.DKGRAY)
        return box.addContent(Box.Builder().setWidth(dp(inset)).addContent(chevron).build()).build()
    }

    private fun gap() = Spacer.Builder().setHeight(dp(4f)).build()

    private fun text(label: String, size: Float, color: Int, lines: Int = 1): Text =
        Text.Builder()
            .setText(label)
            .setMaxLines(lines)
            .setOverflow(TEXT_OVERFLOW_ELLIPSIZE)
            .setMultilineAlignment(if (lines == 2) TEXT_ALIGN_START else TEXT_ALIGN_CENTER)
            .setFontStyle(FontStyle.Builder().setSize(sp(size)).setColor(argb(color)).build())
            .build()

    private fun tap(id: String, spoken: String, action: Action = LoadAction.Builder().build()): Modifiers =
        Modifiers.Builder()
            .setSemantics(Semantics.Builder().setContentDescription(spoken).build())
            .setClickable(Clickable.Builder().setId(id).setOnClick(action).build())
            .build()

    private fun button(label: String, id: String, width: Float, height: Float,
                       action: Action, size: Float = 13f): Box =
        Box.Builder().setWidth(dp(width)).setHeight(dp(height))
            .setModifiers(tap(id, label, action))
            .addContent(text(label, size, accent)).build()

    private fun row(item: Item, key: String, width: Float, offset: Int, link: LaunchAction): Row {
        val title = item.title.ifBlank { getString(R.string.noTitle) }
        val spoken = listOf(getString(R.string.mark, title), item.details(this)).filter { it.isNotBlank() }.joinToString(", ")
        val square = Box.Builder().setWidth(dp(18f)).setHeight(dp(18f))
            .setModifiers(Modifiers.Builder()
                .setBorder(Border.Builder().setWidth(dp(2f)).setColor(argb(accent)).build())
                .setBackground(Background.Builder()
                    .setColor(argb(surface)).setCorner(Corner.Builder().setRadius(dp(4f)).build()).build())
                .build()).build()
        val check = Box.Builder().setWidth(dp(48f)).setHeight(dp(48f))
            .setModifiers(tap("done/$key/$offset", spoken)).addContent(square).build()
        val label = Box.Builder().setWidth(dp(width - 60f)).setHeight(dp(48f))
            .setModifiers(tap("open/$key", title, link))
            .setHorizontalAlignment(HORIZONTAL_ALIGN_START)
            .addContent(if (item.progress.isBlank()) text(title, 14f, Color.WHITE, 2)
                // Always visible: a second check looks different from the first.
                else Column.Builder().setHorizontalAlignment(HORIZONTAL_ALIGN_START)
                    .addContent(text(title, 14f, Color.WHITE))
                    .addContent(text(item.progress, 12f, accent)).build())
            .build()
        val background = Background.Builder().setColor(argb(surface))
            .setCorner(Corner.Builder().setRadius(dp(19f)).build()).build()
        return Row.Builder().setWidth(dp(width)).setHeight(dp(48f))
            .setModifiers(Modifiers.Builder().setBackground(background)
                .setBorder(Border.Builder().setWidth(dp(1f)).setColor(argb(surface)).build()).build())
            .addContent(check).addContent(label).build()
    }
}
