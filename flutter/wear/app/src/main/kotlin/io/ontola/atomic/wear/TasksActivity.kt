package io.ontola.atomic.wear

import android.app.Activity
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.os.Bundle
import android.os.SystemClock
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.wear.tiles.TileService
import java.util.concurrent.Executors

class TasksActivity : Activity() {
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var list: LinearLayout
    private var generation = 0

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
        refresh("list")
    }

    override fun onPause() {
        generation++
        list.removeAllViews()
        super.onPause()
    }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    private fun refresh(action: String, completing: Boolean = false) {
        val ticket = ++generation
        // Keep the check visible while the phone saves, even on a fast connection.
        val showAfter = SystemClock.uptimeMillis() + if (completing) 420L else 0L
        if (!completing) {
            list.removeAllViews()
            label(getString(R.string.fetching))
        }
        worker.execute {
            val result = runCatching { Phone.request(applicationContext, action) }
            val delay = (showAfter - SystemClock.uptimeMillis()).coerceAtLeast(0)
            list.postDelayed({
                if (ticket != generation || isDestroyed) return@postDelayed
                list.removeAllViews()
                result.fold({ snapshot ->
                    if (completing) {
                        list.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
                        TileService.getUpdater(applicationContext).requestUpdate(TaskTile::class.java)
                    }
                    showTasks(snapshot)
                }, { error ->
                    label(when {
                        error is StaleAction -> getString(R.string.stale)
                        completing -> getString(R.string.unknown)
                        else -> getString(R.string.connect, getString(R.string.phone_app_name))
                    })
                })
                button(getString(R.string.retry)) { refresh("list") }
            }, delay)
        }
    }

    internal fun showTasks(
        snapshot: Snapshot,
        onCheck: (String) -> Unit = { refresh(it, completing = true) }
    ) {
        label(getString(R.string.open, snapshot.count))
        if (snapshot.count == 0) label(getString(R.string.done))
        snapshot.previous?.let { page ->
            button(getString(R.string.previous)) { refresh(page) }
        }
        for (item in snapshot.items) taskRow(item, onCheck)
        snapshot.next?.let { page ->
            button(getString(R.string.next)) { refresh(page) }
        }
    }

    private fun taskRow(item: Item, onCheck: (String) -> Unit) {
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
                // All actions refer to this snapshot. Wait for its replacement.
                if (!isEnabled) return@setOnClickListener
                list.touchables.forEach { it.isEnabled = false }
                onCheck(item.action)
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

    private fun label(value: String) {
        list.addView(TextView(this).apply {
            text = value
            setTextColor(Color.rgb(176, 202, 255))
            textSize = 15f
            gravity = Gravity.CENTER
            setPadding(dp(18), dp(6), dp(18), dp(6))
        })
    }

    private fun button(value: String, click: () -> Unit) {
        list.addView(Button(this).apply {
            text = value
            isAllCaps = false
            textSize = 14f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            minHeight = dp(48)
            setPadding(dp(9), dp(6), dp(9), dp(6))
            background = surface()
            setTextColor(Color.WHITE)
            setOnClickListener {
                isEnabled = false
                click()
            }
        }, rowParams())
    }
}
