package io.ontola.atomic.wear

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.SpannableString
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.wear.tiles.TileService
import com.google.android.gms.wearable.DataClient
import com.google.android.gms.wearable.Wearable
import java.util.concurrent.Executors

/** What the list and the screen of one task share: a scrolling column that
 * follows the [TaskStore]. */
abstract class Screen : Activity() {
    private val worker = Executors.newSingleThreadExecutor()
    private val data by lazy { Wearable.getDataClient(this) }
    private val changed = DataClient.OnDataChangedListener { refresh() }
    protected val main = Handler(Looper.getMainLooper())
    protected lateinit var column: LinearLayout

    /** Until then nothing is redrawn under the finger. */
    protected var holdUntil = 0L
    private var next: Pair<Snapshot?, Boolean>? = null
    private val showNext = Runnable { showWhenQuiet() }

    /** Saves a tap. The tests look at it instead. */
    internal var send: (Tap) -> Unit = { refresh(it) }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            val pad = (resources.displayMetrics.widthPixels * .08f).toInt()
            setPadding(pad, pad + dp(3), pad, pad + dp(16))
        }
        setContentView(ScrollView(this).apply {
            setBackgroundColor(Color.BLACK)
            // The crown scrolls what has the focus.
            isFocusableInTouchMode = true
            defaultFocusHighlightEnabled = false
            requestFocus()
            addView(column)
        })
    }

    override fun onResume() {
        super.onResume()
        data.addListener(changed)
        refresh()
    }

    override fun onPause() {
        data.removeListener(changed)
        super.onPause()
    }

    override fun onDestroy() {
        // Not shutdownNow: a tap may still have to be saved.
        worker.shutdown()
        super.onDestroy()
    }

    internal abstract fun show(snapshot: Snapshot?, failed: Boolean = false)

    protected open fun saved(tap: Tap) {
        column.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
    }

    /** What was said must not be lost with it. */
    protected open fun notSaved(tap: Tap) = Unit

    /** Shows the tasks, after saving the [tap], if any. */
    private fun refresh(tap: Tap? = null) = worker.execute {
        val context = applicationContext
        val result = runCatching {
            if (tap == null) TaskStore.load(context) else TaskStore.save(context, tap)
        }
        // A tap that was not saved did not happen.
        val shown = result.recoverCatching { TaskStore.load(context) }.getOrNull()
        runOnUiThread {
            if (tap != null && shown?.checked == true) {
                saved(tap)
                TileService.getUpdater(context).requestUpdate(TaskTile::class.java)
            } else if (tap != null) notSaved(tap)
            next = shown to result.isFailure
            showWhenQuiet()
        }
    }

    private fun showWhenQuiet() {
        main.removeCallbacks(showNext)
        val (snapshot, failed) = next ?: return
        val wait = holdUntil - SystemClock.uptimeMillis()
        if (wait > 0) {
            main.postDelayed(showNext, wait.coerceAtMost(100))
        } else {
            next = null
            if (!isDestroyed) show(snapshot, failed)
        }
    }

    protected fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    protected fun surface(color: Int = Look.surface) = GradientDrawable().apply {
        cornerRadius = Look.CORNER_DP * resources.displayMetrics.density
        setColor(color)
    }

    /** The checkbox, centred inside its own 48 dp hit target. */
    protected fun circle(): InsetDrawable {
        val icon = getDrawable(R.drawable.task_check)!!
        val inset = (dp(48) - icon.intrinsicWidth) / 2
        return InsetDrawable(icon, inset, 0, inset, 0)
    }

    protected fun rowParams() = LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(5) }

    protected fun captioned(title: String, caption: String, color: Int = Look.caption): CharSequence =
        if (caption.isBlank()) title else SpannableString("$title\n$caption").apply {
            setSpan(RelativeSizeSpan(Look.CAPTION_SP / Look.TITLE_SP), title.length + 1, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            setSpan(ForegroundColorSpan(color), title.length + 1, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }

    protected fun label(value: CharSequence, size: Float = 15f, side: Int = 18) {
        column.addView(TextView(this).apply {
            text = value
            setTextColor(Look.title)
            textSize = size
            gravity = Gravity.CENTER
            setPadding(dp(side), dp(6), dp(side), dp(6))
        })
    }

    /** Without tasks: say why. */
    protected fun noTasks(failed: Boolean) =
        label(if (failed) getString(R.string.failed)
            else getString(R.string.connect, getString(R.string.phone_app_name)))

    protected fun Item.name(): String = title.ifBlank { getString(R.string.noTitle) }
}
