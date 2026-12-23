package io.ontola.atomic.wear

import android.graphics.Color
import androidx.concurrent.futures.CallbackToFutureAdapter
import androidx.wear.protolayout.ActionBuilders.*
import androidx.wear.protolayout.ColorBuilders.argb
import androidx.wear.protolayout.DimensionBuilders.dp
import androidx.wear.protolayout.DimensionBuilders.sp
import androidx.wear.protolayout.LayoutElementBuilders.*
import androidx.wear.protolayout.ModifiersBuilders.*
import androidx.wear.protolayout.ResourceBuilders.Resources
import androidx.wear.protolayout.StateBuilders.State
import androidx.wear.protolayout.TimelineBuilders.Timeline
import androidx.wear.tiles.RequestBuilders.ResourcesRequest
import androidx.wear.tiles.RequestBuilders.TileRequest
import androidx.wear.tiles.TileBuilders.Tile
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import java.util.concurrent.Executors

/** The phone owns the list and each one-use check-in. Never infer a task from its row number. */
class TaskTile : TileService() {
    private val worker = Executors.newSingleThreadExecutor()
    private val accent = Color.rgb(174, 202, 255)
    private val surface = Color.rgb(28, 37, 57)

    override fun onTileResourcesRequest(requestParams: ResourcesRequest): ListenableFuture<Resources> =
        CallbackToFutureAdapter.getFuture { result ->
            result.set(Resources.Builder().setVersion("1").build())
            "Task tile resources"
        }

    override fun onTileRequest(requestParams: TileRequest): ListenableFuture<Tile> =
        CallbackToFutureAdapter.getFuture { result ->
            val tapped = requestParams.currentState.lastClickableId
            val width = requestParams.deviceConfiguration.screenWidthDp.coerceAtLeast(160)
            worker.execute {
                val screen = load(width, tapped) { action -> Phone.request(applicationContext, action) }
                result.set(Tile.Builder()
                    .setResourcesVersion("1")
                    // Request a new list before the phone's five-minute handles expire.
                    .setFreshnessIntervalMillis(240_000L)
                    .setState(State.Builder().build())
                    .setTileTimeline(Timeline.fromLayoutElement(screen))
                    .build())
            }
            "Open tasks"
        }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    internal fun load(width: Int, tapped: String, request: (String) -> Snapshot): LayoutElement {
        val token = tapped.removePrefix("done/")
        val checking = tapped.startsWith("done/") && token.matches(Regex("[0-9a-f]{32}"))
        // Never replay a check on a timeout or try another task after a stale response.
        val result = runCatching { request(if (checking) token else "list") }
        val snapshot = result.getOrNull()
        if (snapshot == null) {
            val message = when {
                result.exceptionOrNull() is StaleAction -> getString(R.string.stale)
                checking -> getString(R.string.unknown)
                else -> getString(R.string.connect, getString(R.string.phone_app_name))
            }
            return Column.Builder()
                .addContent(Box.Builder().setWidth(dp(width * .76f))
                    .addContent(text(message, 13f, Color.WHITE, 4)).build())
                .addContent(gap())
                .addContent(button(getString(R.string.retry), "list", width * .62f, 48f))
                .build()
        }

        val count = getString(R.string.open, snapshot.count)
        val column = Column.Builder()
        val rows = snapshot.items.take(2)
        val height = if (rows.size == 2) ((width - 100f) / 2f).coerceIn(30f, 48f) else 48f
        column.addContent(button(if (checking) "✓  $count" else "↻  $count",
            "list", width * .58f, height, spoken = getString(R.string.retry) + ", " + count))
        if (rows.isEmpty()) {
            column.addContent(text(getString(R.string.done), 16f, Color.WHITE))
        }
        rows.forEachIndexed { index, item ->
            if (index > 0) column.addContent(gap())
            column.addContent(row(item, width * .84f))
        }
        val link = LaunchAction.Builder().setAndroidActivity(AndroidActivity.Builder()
            .setPackageName(packageName).setClassName(TasksActivity::class.java.name).build()).build()
        return column.addContent(button(getString(R.string.more), "open", width * .60f, height, link)).build()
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
                       action: Action = LoadAction.Builder().build(), spoken: String = label): Box =
        Box.Builder().setWidth(dp(width)).setHeight(dp(height))
            .setModifiers(tap(id, spoken, action))
            .addContent(text(label, 13f, accent)).build()

    private fun row(item: Item, width: Float): Row {
        val title = item.title.ifBlank { getString(R.string.noTitle) }
        val due = item.dueLabel(this)
        val spoken = listOf(getString(R.string.mark, title), due).filter { it.isNotBlank() }.joinToString(", ")
        val square = Box.Builder().setWidth(dp(18f)).setHeight(dp(18f))
            .setModifiers(Modifiers.Builder()
                .setBorder(Border.Builder().setWidth(dp(2f)).setColor(argb(accent)).build())
                .setBackground(Background.Builder()
                    .setColor(argb(surface)).setCorner(Corner.Builder().setRadius(dp(4f)).build()).build())
                .build()).build()
        val check = Box.Builder().setWidth(dp(48f)).setHeight(dp(48f))
            .setModifiers(tap("done/" + item.action, spoken)).addContent(square).build()
        val label = Box.Builder().setWidth(dp(width - 60f)).setHeight(dp(48f))
            .setHorizontalAlignment(HORIZONTAL_ALIGN_START)
            .addContent(text(title, 14f, Color.WHITE, 2)).build()
        val background = Background.Builder().setColor(argb(surface))
            .setCorner(Corner.Builder().setRadius(dp(19f)).build()).build()
        return Row.Builder().setWidth(dp(width)).setHeight(dp(48f))
            .setModifiers(Modifiers.Builder().setBackground(background)
                .setBorder(Border.Builder().setWidth(dp(1f)).setColor(argb(surface)).build()).build())
            .addContent(check).addContent(label).build()
    }
}
