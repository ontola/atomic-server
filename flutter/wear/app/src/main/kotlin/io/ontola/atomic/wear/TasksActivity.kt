package io.ontola.atomic.wear

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.widget.Button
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
            val pad = (resources.displayMetrics.widthPixels * .09f).toInt()
            setPadding(pad, pad + dp(6), pad, pad + dp(16))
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

    private fun refresh(action: String) {
        val ticket = ++generation
        val edit = action != "list" && !action.startsWith("list/")
        list.removeAllViews()
        label(getString(if (edit) R.string.saving else R.string.fetching))
        worker.execute {
            val result = runCatching { Phone.request(applicationContext, action) }
            runOnUiThread {
                if (ticket != generation || isDestroyed) return@runOnUiThread
                list.removeAllViews()
                result.fold({ snapshot ->
                    if (edit) {
                        list.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
                        TileService.getUpdater(this).requestUpdate(TaskTile::class.java)
                    }
                    TaskCount.update(this)
                    showTasks(snapshot)
                }, { error ->
                    label(getString(when {
                        error is StaleAction -> R.string.stale
                        edit -> R.string.unknown
                        else -> R.string.connect
                    }))
                })
                button(getString(R.string.retry)) { refresh("list") }
            }
        }
    }

    internal fun showTasks(snapshot: Snapshot) {
        label(getString(R.string.open, snapshot.count))
        if (snapshot.count == 0) label(getString(R.string.done))
        snapshot.previous?.let { page ->
            button(getString(R.string.previous)) { refresh(page) }
        }
        for (item in snapshot.items) {
            val title = item.title.ifBlank { getString(R.string.noTitle) }
            val due = item.dueLabel(this)
            val text = "○  $title"
            val caption = if (due.isBlank()) text else SpannableString("$text\n$due").apply {
                setSpan(RelativeSizeSpan(.86f), text.length + 1, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                setSpan(ForegroundColorSpan(Color.rgb(179, 205, 255)), text.length + 1, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
            button(caption, getString(R.string.mark, title) + " " + due) {
                refresh(item.action)
            }
        }
        snapshot.next?.let { page ->
            button(getString(R.string.next)) { refresh(page) }
        }
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    private fun label(value: String) {
        list.addView(TextView(this).apply {
            text = value
            setTextColor(Color.rgb(176, 202, 255))
            textSize = 15f
            gravity = Gravity.CENTER
            setPadding(0, dp(6), 0, dp(6))
        })
    }

    private fun button(value: CharSequence, description: CharSequence = value, click: () -> Unit) {
        list.addView(Button(this).apply {
            text = value
            contentDescription = description
            isAllCaps = false
            textSize = 14f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            minHeight = dp(48)
            setPadding(dp(9), dp(6), dp(9), dp(6))
            background = GradientDrawable().apply {
                cornerRadius = dp(22).toFloat()
                setColor(Color.rgb(28, 37, 57))
            }
            setTextColor(Color.WHITE)
            setOnClickListener {
                isEnabled = false
                click()
            }
        }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(5) })
    }
}
