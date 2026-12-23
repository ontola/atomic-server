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
import androidx.wear.protolayout.TimelineBuilders.Timeline
import androidx.wear.tiles.RequestBuilders.ResourcesRequest
import androidx.wear.tiles.RequestBuilders.TileRequest
import androidx.wear.tiles.TileBuilders.Tile
import androidx.wear.tiles.TileService
import com.google.common.util.concurrent.ListenableFuture
import java.util.concurrent.Executors

class TaskTile : TileService() {
    private val worker = Executors.newSingleThreadExecutor()

    override fun onTileResourcesRequest(requestParams: ResourcesRequest): ListenableFuture<Resources> =
        CallbackToFutureAdapter.getFuture { result ->
            result.set(Resources.Builder().setVersion("1").build())
            "Task tile resources"
        }

    override fun onTileRequest(requestParams: TileRequest): ListenableFuture<Tile> =
        CallbackToFutureAdapter.getFuture { result ->
            val tapped = requestParams.currentState.lastClickableId
            val change = tapped.startsWith("done/")
            val action = if (change) tapped.removePrefix("done/") else "list"
            val width = requestParams.deviceConfiguration.screenWidthDp.coerceAtLeast(160)
            worker.execute {
                val response = runCatching { Phone.request(applicationContext, action) }
                if (change && response.isSuccess) TaskCount.update(applicationContext)
                val screen = layout(width, response, change)
                result.set(Tile.Builder()
                    .setResourcesVersion("1")
                    .setFreshnessIntervalMillis(240000L)
                    .setState(androidx.wear.protolayout.StateBuilders.State.Builder().build())
                    .setTileTimeline(Timeline.fromLayoutElement(screen))
                    .build())
            }
            "Open tasks"
        }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun text(label: String, size: Float, color: Int, lines: Int = 1): Text =
        Text.Builder()
            .setText(label)
            .setMaxLines(lines)
            .setOverflow(TEXT_OVERFLOW_ELLIPSIZE)
            .setFontStyle(FontStyle.Builder().setSize(sp(size)).setColor(argb(color)).build())
            .build()

    private fun target(
        label: String, spoken: String, id: String, width: Float,
        action: Action = LoadAction.Builder().build(), primary: Boolean = false
    ): Box {
        val background = Background.Builder()
            .setColor(argb(if (primary) Color.rgb(174, 202, 255) else Color.rgb(30, 43, 69)))
            .setCorner(Corner.Builder().setRadius(dp(24f)).build())
            .build()
        return Box.Builder().setWidth(dp(width)).setHeight(dp(48f))
            .setModifiers(Modifiers.Builder()
                .setSemantics(Semantics.Builder().setContentDescription(spoken).build())
                .setClickable(Clickable.Builder().setId(id).setOnClick(action).build())
                .setBackground(background)
                .setPadding(Padding.Builder().setStart(dp(10f)).setEnd(dp(10f)).build())
                .build())
            .addContent(text(label, 14f, if (primary) Color.BLACK else Color.WHITE, 2))
            .build()
    }

    internal fun layout(width: Int, result: Result<Snapshot>, change: Boolean): LayoutElement {
        val items = result.getOrNull()
        val first = items?.items?.firstOrNull()
        val link = LaunchAction.Builder().setAndroidActivity(AndroidActivity.Builder()
            .setPackageName(packageName).setClassName(TasksActivity::class.java.name).build()).build()
        val title = when {
            items != null -> {
                val count = getString(R.string.open, items.count)
                val due = first?.dueLabel(this).orEmpty()
                when {
                    change -> "✓  $count"
                    due.isNotEmpty() -> "$count · $due"
                    else -> count
                }
            }
            result.exceptionOrNull() is StaleAction -> getString(R.string.stale)
            change -> getString(R.string.unknown)
            else -> getString(R.string.connect)
        }
        val column = Column.Builder()
        val gap = Spacer.Builder().setHeight(dp(5f)).build()
        if (items == null) {
            val refresh = getString(R.string.retry)
            column.addContent(Box.Builder().setWidth(dp(width * .70f))
                .addContent(text(title, 14f, Color.WHITE, 3)).build())
                .addContent(gap).addContent(target(refresh, refresh, "list", width * .62f))
        } else {
            column.addContent(Box.Builder().setWidth(dp(width * .69f))
                .addContent(text(title, 12f, Color.rgb(184, 203, 239))).build()).addContent(gap)
            if (first == null) {
                column.addContent(text(getString(R.string.done), 18f, Color.WHITE))
            } else {
                val task = first.title.ifBlank { getString(R.string.noTitle) }
                column.addContent(target("○  $task", getString(R.string.mark, task),
                    "done/" + first.action, width * .85f, primary = true))
            }
            val more = getString(R.string.more)
            column.addContent(gap).addContent(target(more, more, "open", width * .59f, link))
        }
        return column.build()
    }
}
