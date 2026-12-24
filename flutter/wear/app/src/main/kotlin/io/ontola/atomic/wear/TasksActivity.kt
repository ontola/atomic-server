package io.ontola.atomic.wear

import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.InsetDrawable
import android.os.Bundle
import android.os.SystemClock
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.TextView
import java.time.LocalDate

/** All tasks. A tap on the circle is done, on the title opens the task, and a
 * swipe to the left puts it off. */
class TasksActivity : Screen() {
    private var shown: Snapshot? = null

    /** A swipe that can still be undone. Only here: nothing is saved yet. */
    private var postponed: Tap? = null
    private val savePostponed = Runnable { flush() }

    override fun onPause() {
        flush()
        super.onPause()
    }

    /** The swipe was already felt. */
    override fun saved(tap: Tap) {
        if (tap.action == Change.DONE) super.saved(tap)
    }

    override fun show(snapshot: Snapshot?, failed: Boolean) {
        shown = snapshot
        // Rebuilt before the next layout, so the scroll position stays.
        column.removeAllViews()
        if (snapshot == null) return noTasks(failed)
        if (failed) label(getString(R.string.failed))
        header(getString(R.string.open, snapshot.count))
        if (snapshot.pending > 0) {
            label(resources.getQuantityString(R.plurals.pending, snapshot.pending, snapshot.pending), 12f, 0)
        }
        if (snapshot.count == 0) label(getString(R.string.done))
        for (item in snapshot.items) {
            val key = item.key(snapshot.owner)
            val tap = postponed?.takeIf { it.key == key }
            column.addView(if (tap == null) taskRow(item, key) else undoRow(tap), rowParams())
        }
    }

    /** The same as above the tasks in the tile. */
    private fun header(count: String) {
        val mark = getDrawable(R.drawable.place_mark)!!
        val size = dp(Look.MARK_DP.toInt())
        mark.setBounds(0, 0, size, size)
        column.addView(TextView(this).apply {
            text = count
            setTextColor(Look.title)
            textSize = Look.COUNT_SP
            gravity = Gravity.CENTER_VERTICAL
            setCompoundDrawablesRelative(mark, null, null, null)
            compoundDrawablePadding = dp(Look.MARK_GAP_DP.toInt())
        }, LinearLayout.LayoutParams(-2, dp(48)))
    }

    private fun taskRow(item: Item, key: String): View {
        val title = item.name()
        val details = item.details(this)
        val choices = item.choices(this)
        val row = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = surface()
        }
        val check = CheckBox(this).apply {
            isSaveEnabled = false
            contentDescription = listOf(getString(R.string.mark, title), details)
                .filter { it.isNotBlank() }.joinToString(", ")
            // Centre the circle inside its own 48 dp hit target.
            val icon = getDrawable(R.drawable.task_check)!!
            val inset = (dp(48) - icon.intrinsicWidth) / 2
            buttonDrawable = InsetDrawable(icon, inset, 0, inset, 0)
            buttonTintList = null
            background = null
            setOnClickListener {
                if (!isEnabled) return@setOnClickListener
                // Shows the check, and a double tap can't hit the row that moves up.
                holdUntil = SystemClock.uptimeMillis() + 420
                column.touchables.forEach { it.isEnabled = false }
                send(Tap(key))
            }
        }
        row.addView(check, dp(48), dp(48))
        row.addView(TextView(this).apply {
            text = captioned(title, details)
            setTextColor(Look.title)
            textSize = Look.TITLE_SP
            gravity = Gravity.START or Gravity.CENTER_VERTICAL
            setPaddingRelative(0, dp(6), dp(10), dp(6))
            minimumHeight = dp(48)
            setOnClickListener {
                startActivity(Intent(this@TasksActivity, TaskActivity::class.java)
                    .putExtra(TaskActivity.ID, item.id))
            }
            accessibilityDelegate = actions(choices) { postpone(it, key) }
        }, LinearLayout.LayoutParams(0, -2, 1f))
        val swipe = choices.firstOrNull() ?: return row
        val behind = TextView(this).apply {
            text = captioned(swipe.label, swipe.date?.let { shortDate(this@TasksActivity, it) }.orEmpty(), Color.BLACK)
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            setTextColor(Color.BLACK)
            textSize = Look.CAPTION_SP
            gravity = Gravity.CENTER
            background = surface(Look.main)
        }
        return SwipeRow(this, row, behind,
            onHold = { holdUntil = SystemClock.uptimeMillis() + it }) { postpone(swipe, key) }
    }

    /** What the swipe does, for who can't swipe. */
    private fun actions(choices: List<Choice>, onChoose: (Choice) -> Unit) = object : View.AccessibilityDelegate() {
        val ids = listOf(R.id.postpone, R.id.postpone_longer)

        override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfo) {
            super.onInitializeAccessibilityNodeInfo(host, info)
            info.className = Button::class.java.name
            ids.zip(choices) { id, choice -> info.addAction(AccessibilityAction(id, choice.label)) }
        }

        override fun performAccessibilityAction(host: View, action: Int, args: Bundle?): Boolean {
            val choice = choices.getOrNull(ids.indexOf(action))
                ?: return super.performAccessibilityAction(host, action, args)
            onChoose(choice)
            return true
        }
    }

    private fun undoRow(tap: Tap): View {
        val result = if (tap.action == Change.SKIP) getString(R.string.skipped)
            // The date stays on one line.
            else getString(R.string.movedTo, shortDate(this, LocalDate.parse(tap.date)).replace(' ', '\u00a0'))
        val row = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = surface()
        }
        row.addView(TextView(this).apply {
            text = result
            setTextColor(Look.title)
            textSize = Look.CAPTION_SP
            setPaddingRelative(dp(14), 0, 0, 0)
        }, LinearLayout.LayoutParams(0, -2, 1f))
        val undo = TextView(this).apply {
            text = getString(R.string.undo)
            contentDescription = "$result, $text"
            setTextColor(Look.main)
            textSize = Look.TITLE_SP
            gravity = Gravity.CENTER
            setPaddingRelative(dp(8), 0, dp(14), 0)
            setOnClickListener {
                if (postponed !== tap) return@setOnClickListener
                main.removeCallbacks(savePostponed)
                postponed = null
                show(shown)
            }
        }
        row.addView(undo, -2, dp(48))
        // A screen reader was on the row that this replaces.
        main.post { undo.performAccessibilityAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null) }
        return row
    }

    private fun postpone(choice: Choice, key: String) {
        flush()
        postponed = choice.tap(key)
        column.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
        show(shown)
        val time = getSystemService(AccessibilityManager::class.java)
            .getRecommendedTimeoutMillis(UNDO_MS, AccessibilityManager.FLAG_CONTENT_CONTROLS)
        main.postDelayed(savePostponed, time.toLong())
    }

    /** Saves the swipe: the time to undo it is over, or the person leaves. */
    private fun flush() {
        main.removeCallbacks(savePostponed)
        val tap = postponed ?: return
        postponed = null
        send(tap)
    }

    private companion object {
        const val UNDO_MS = 4000
    }
}
