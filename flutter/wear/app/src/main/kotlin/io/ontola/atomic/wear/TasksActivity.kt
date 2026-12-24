package io.ontola.atomic.wear

import android.app.Activity
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.wear.tiles.TileService
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.Wearable
import java.util.concurrent.Executors

class TasksActivity : Activity() {
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var list: LinearLayout
    private val data by lazy { Wearable.getDataClient(this) }
    private val changed = DataClient.OnDataChangedListener { refresh() }
    /** Until then the tapped box stays checked, and a double tap can't hit the row that moves up. */
    private var holdUntil = 0L

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        list = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val pad = (resources.displayMetrics.widthPixels * .08f).toInt()
            setPadding(pad, pad + dp(3), pad, pad + dp(16))
        }
        setContentView(ScrollView(this).apply {
            setBackgroundColor(Color.BLACK)
            addView(list)
        })
    }

    override fun onResume() {
        super.onResume()
        data.addListener(changed, Uri.parse("wear://*/atomic/tasks"), DataClient.FILTER_PREFIX)
        refresh()
    }

    override fun onPause() {
        data.removeListener(changed)
        super.onPause()
    }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    /** Shows the list, after checking off the row with this [key], if any. */
    private fun refresh(key: String? = null) = worker.execute {
        val result = runCatching {
            if (key == null) TaskStore.load(this) else TaskStore.check(this, key)
        }
        // A check that was not saved is still open.
        val shown = result.recoverCatching { TaskStore.load(this) }.getOrNull()
        runOnUiThread {
            if (shown?.checked == true) {
                list.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
                TileService.getUpdater(applicationContext).requestUpdate(TaskTile::class.java)
            }
            list.postDelayed({
                if (!isDestroyed) showTasks(shown, result.isFailure)
            }, (holdUntil - SystemClock.uptimeMillis()).coerceAtLeast(0))
        }
    }

    internal fun showTasks(
        snapshot: Snapshot?,
        failed: Boolean = false,
        onCheck: (String) -> Unit = { refresh(it) }
    ) {
        // Rebuilt before the next layout, so the scroll position stays.
        list.removeAllViews()
        if (failed) label(getString(R.string.failed))
        if (snapshot == null) {
            if (!failed) label(getString(R.string.connect, getString(R.string.phone_app_name)))
            return
        }
        label(getString(R.string.open, snapshot.count))
        if (snapshot.pending > 0) {
            label(resources.getQuantityString(R.plurals.pending, snapshot.pending, snapshot.pending), 12f, 0)
        }
        if (snapshot.count == 0) label(getString(R.string.done))
        for (item in snapshot.items) taskRow(item) { onCheck(item.key(snapshot.owner)) }
    }

    private fun taskRow(item: Item, onCheck: () -> Unit) {
        val title = item.title.ifBlank { getString(R.string.noTitle) }
        val details = item.details(this)
        val row = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = surface()
        }
        val check = CheckBox(this).apply {
            isSaveEnabled = false
            contentDescription = listOf(getString(R.string.mark, title), details)
                .filter { it.isNotBlank() }.joinToString(", ")
            // Centre the native checkbox inside its own 48 dp hit target.
            buttonDrawable?.let { icon ->
                val inset = ((dp(48) - icon.intrinsicWidth) / 2).coerceAtLeast(0)
                buttonDrawable = InsetDrawable(icon, inset, 0, inset, 0)
            }
            buttonTintList = ColorStateList(
                arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
                intArrayOf(Color.rgb(107, 233, 178), Color.rgb(174, 202, 255))
            )
            setOnClickListener {
                if (!isEnabled) return@setOnClickListener
                holdUntil = SystemClock.uptimeMillis() + 420
                list.touchables.forEach { it.isEnabled = false }
                onCheck()
            }
        }
        row.addView(check, dp(48), dp(48))
        row.addView(TextView(this).apply {
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            text = if (details.isBlank()) title else SpannableString("$title\n$details").apply {
                setSpan(RelativeSizeSpan(.86f), title.length + 1, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                setSpan(ForegroundColorSpan(Color.rgb(179, 205, 255)), title.length + 1, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            setTextColor(Color.WHITE)
            textSize = 14f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.START
            setPaddingRelative(0, dp(6), dp(10), dp(6))
        }, LinearLayout.LayoutParams(0, -2, 1f))
        list.addView(row, rowParams())
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    private fun surface() = GradientDrawable().apply {
        cornerRadius = dp(18).toFloat()
        setColor(Color.rgb(28, 37, 57))
    }

    private fun rowParams() = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(5) }

    private fun label(value: String, size: Float = 15f, side: Int = 18) {
        list.addView(TextView(this).apply {
            text = value
            setTextColor(Color.rgb(176, 202, 255))
            textSize = size
            gravity = Gravity.CENTER
            setPadding(dp(side), dp(6), dp(side), dp(6))
        })
    }
}
