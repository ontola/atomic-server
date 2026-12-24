package io.ontola.atomic.wear

import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.wear.remote.interactions.RemoteActivityHelper
import com.google.android.gms.tasks.Tasks
import com.google.android.gms.wearable.Wearable
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** One task, named by the extra [ID]: its whole title and what you can do with
 * it. Closes after an action; the list or tile it came from shows the result. */
class TaskActivity : Screen() {
    private val id by lazy { intent.getStringExtra(ID).orEmpty() }

    /** What became of opening it on the phone. */
    private var phone = 0

    override fun saved(tap: Tap) {
        super.saved(tap)
        finish()
    }

    override fun show(snapshot: Snapshot?, failed: Boolean) {
        if (isFinishing) return
        column.removeAllViews()
        if (snapshot == null) return noTasks(failed)
        val item = snapshot.items.find { it.id == id } ?: return showList()
        val key = item.key(snapshot.owner)
        column.setPadding(column.paddingLeft, dp(26), column.paddingRight, dp(44))
        if (failed) {
            label(getString(R.string.failed))
            (column.parent as View).scrollTo(0, 0)
        }
        label(captioned(item.name(), item.details(this)), Look.TITLE_SP)
        action(getString(R.string.finish), main = true) { save(Tap(key)) }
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

    private fun save(tap: Tap) {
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
