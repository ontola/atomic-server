package io.ontola.atomic.wear

import android.content.Intent
import android.graphics.Color
import android.graphics.Paint
import android.net.Uri
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.TextView
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.Wearable
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** One task, named by the extra [ID]: its whole title, its subtasks to tick and
 * what you can do with it. Closes after an action, not after a subtask; the
 * list or tile it came from shows the result. */
class TaskActivity : Screen() {
    private val id by lazy { intent.getStringExtra(ID).orEmpty() }

    /** What became of opening it on the phone. */
    private var phone = 0

    /** What is on the screen: not drawn again when a tick is saved, so that a
     * next tick and a screen reader keep their place. */
    private var drawn: Item? = null

    public override fun saved(tap: Tap) {
        super.saved(tap)
        if (tap.subtask.isEmpty()) finish()
    }

    override fun onResume() {
        // Tomorrow may be today by now.
        drawn = null
        super.onResume()
    }

    override fun show(snapshot: Snapshot?, failed: Boolean) {
        if (isFinishing) return
        val item = snapshot?.items?.find { it.id == id }
        if (item != null && item == drawn && !failed) return
        drawn = item.takeIf { !failed }
        column.removeAllViews()
        if (snapshot == null) return noTasks(failed)
        if (item == null) return showList()
        val key = item.key(snapshot.owner)
        column.setPadding(column.paddingLeft, dp(26), column.paddingRight, dp(44))
        if (failed) {
            label(getString(R.string.failed))
            (column.parent as View).scrollTo(0, 0)
        }
        label(captioned(item.name(), item.details(this)), Look.TITLE_SP)
        for (subtask in item.subtasks) column.addView(subtaskRow(subtask, key), rowParams())
        if (item.cut > 0) label(getString(R.string.cut, item.cut), Look.CAPTION_SP)
        action(getString(if (item.count() == null) R.string.finish else R.string.finishAll), main = true) { save(Tap(key)) }
        for (choice in item.choices(this)) {
            action(choice.label, choice.date?.let { shortDate(this, it) }.orEmpty()) { save(choice.tap(key)) }
        }
        // The links that the phone app opens.
        if (item.id.startsWith("did:") || item.id.startsWith("atomic:")) {
            action(getString(R.string.openOnPhone), if (phone == 0) "" else getString(phone)) {
                openOnPhone(it as TextView)
            }
        }
    }

    /** The whole row is the checkbox. */
    private fun subtaskRow(subtask: Subtask, key: String) = CheckBox(this).apply {
        fun look() {
            setTextColor(if (isChecked) Look.caption else Look.title)
            paintFlags = if (isChecked) paintFlags or Paint.STRIKE_THRU_TEXT_FLAG
                else paintFlags and Paint.STRIKE_THRU_TEXT_FLAG.inv()
        }
        isSaveEnabled = false
        text = subtask.title.ifBlank { getString(R.string.noTitle) }
        isChecked = subtask.done
        look()
        textSize = Look.TITLE_SP
        buttonDrawable = circle()
        buttonTintList = null
        background = surface()
        gravity = Gravity.START or Gravity.CENTER_VERTICAL
        minimumHeight = dp(48)
        setPaddingRelative(0, dp(6), dp(10), dp(6))
        setOnClickListener {
            look()
            drawn = drawn?.tick(subtask.id, isChecked)
            // Several ticks in a row are saved before the list is shown again.
            holdUntil = SystemClock.uptimeMillis() + 420
            send(Tap(key, if (isChecked) Change.DONE else Change.REOPEN, subtask = subtask.id))
        }
    }

    private fun save(tap: Tap) {
        drawn = null
        column.touchables.forEach { it.isEnabled = false }
        send(tap)
    }

    private fun showList() {
        startActivity(Intent(this, TasksActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }

    private fun action(title: String, caption: String = "", main: Boolean = false, onClick: (View) -> Unit) {
        column.addView(Button(this).apply {
            text = captioned(title, caption)
            isAllCaps = false
            setTextColor(if (main) Color.BLACK else Look.title)
            textSize = Look.TITLE_SP
            gravity = Gravity.CENTER
            minimumHeight = dp(48)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            background = surface(if (main) Look.main else Look.surface)
            stateListAnimator = null
            setOnClickListener(onClick)
        }, rowParams())
    }

    private fun openOnPhone(button: TextView) {
        button.isEnabled = false
        val context = applicationContext
        // Not on the worker: a tap on Done must not wait for this.
        thread {
            val sent = runCatching {
                check(Tasks.await(Wearable.getNodeClient(context).connectedNodes, 5, TimeUnit.SECONDS).isNotEmpty())
                RemoteActivityHelper(context) { it.run() }.startRemoteActivity(phoneIntent(id)).get(10, TimeUnit.SECONDS)
            }.isSuccess
            runOnUiThread { phoneAnswered(button, sent) }
        }
    }

    internal fun phoneIntent(id: String): Intent = Intent(Intent.ACTION_VIEW, Uri.parse(id))
        .addCategory(Intent.CATEGORY_BROWSABLE)
        // The phone app of this build: other builds open the same links.
        .setPackage(packageName)

    internal fun phoneAnswered(button: TextView, sent: Boolean) {
        phone = if (sent) R.string.lookAtPhone else R.string.noPhone
        button.isEnabled = true
        button.accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        button.text = captioned(getString(R.string.openOnPhone), getString(phone))
    }

    companion object {
        const val ID = "task"
    }
}
