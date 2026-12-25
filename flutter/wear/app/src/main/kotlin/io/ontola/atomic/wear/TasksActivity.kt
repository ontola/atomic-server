package io.ontola.atomic.wear

import android.app.AlertDialog
import android.app.RemoteInput
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.SystemClock
import android.speech.RecognizerIntent
import android.text.Spannable
import android.text.style.ImageSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.accessibility.AccessibilityManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction
import android.widget.Button
import android.widget.CheckBox
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import androidx.wear.input.RemoteInputIntentHelper
import java.time.LocalDate
import java.util.Locale
import java.util.UUID

/** All tasks. A tap on the circle is done, on the title opens the task, and a
 * swipe to the left puts it off. Above them the + for a new one. */
class TasksActivity : Screen() {
    private var shown: Snapshot? = null

    /** From the + of the tile: ask once there is a list to add to. */
    private var ask = false

    /** New tasks that could not be saved: the words are only here. */
    private val unsaved = mutableListOf<Tap>()

    /** A swipe or removal that can still be undone. Only here: nothing is saved yet. */
    private var postponed: Tap? = null
    private val savePostponed = Runnable { flush() }

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        ask = state == null && intent.getBooleanExtra(ADD, false)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        ask = intent.getBooleanExtra(ADD, false)
    }

    override fun onPause() {
        flush()
        super.onPause()
    }

    /** The swipe or removal was already felt. */
    public override fun saved(tap: Tap) {
        unsaved.removeAll { it.key == tap.key }
        if (tap.action == Change.DONE || tap.action == Change.ADD) super.saved(tap)
    }

    public override fun notSaved(tap: Tap) {
        if (tap.action == Change.ADD && unsaved.none { it.key == tap.key }) unsaved.add(tap)
    }

    override fun show(snapshot: Snapshot?, failed: Boolean) {
        shown = snapshot
        // Rebuilt before the next layout, so the scroll position stays.
        column.removeAllViews()
        if (snapshot == null) {
            noTasks(failed)
            return unsaved.forEach { column.addView(unsavedRow(it), rowParams()) }
        }
        if (failed) label(getString(R.string.failed))
        header(getString(R.string.open, snapshot.count))
        column.addView(addRow(), rowParams())
        unsaved.forEach { column.addView(unsavedRow(it), rowParams()) }
        // Next to the +, so that what was just said is in sight.
        for (new in snapshot.added) {
            val tap = postponed?.takeIf { it.key == new.id }
            column.addView(if (tap == null) waitingRow(new) else undoRow(tap), rowParams())
        }
        if (snapshot.pending > 0) {
            label(resources.getQuantityString(R.plurals.pending, snapshot.pending, snapshot.pending), 12f, 0)
        }
        if (snapshot.count == 0) label(getString(R.string.done))
        for (item in snapshot.items) {
            val key = item.key(snapshot.owner)
            val tap = postponed?.takeIf { it.key == key }
            column.addView(if (tap == null) taskRow(item, key) else undoRow(tap), rowParams())
        }
        column.addView(languageRow(), rowParams())
        if (ask) {
            ask = false
            speak()
        }
    }

    private fun addRow() = LinearLayout(this).apply {
        addView(Button(context).apply {
            text = getString(R.string.plus, getString(R.string.add))
            contentDescription = getString(R.string.add)
            isAllCaps = false
            setTextColor(Look.main)
            textSize = Look.TITLE_SP
            setPadding(0, 0, 0, 0)
            background = surface()
            stateListAnimator = null
            setOnClickListener { speak() }
        }, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginEnd = dp(5) })
        addView(ImageButton(context).apply {
            setImageResource(R.drawable.keyboard)
            contentDescription = getString(R.string.type)
            background = surface()
            setOnClickListener { type() }
        }, dp(48), dp(48))
    }

    /** The system listens, so this app needs no microphone permission. */
    private fun speak() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_PROMPT, getString(R.string.add))
        language?.let { intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, it) }
        // Not every watch has a recognizer, or lets another app open it.
        if (!opened(intent, SPOKEN)) type()
    }

    /** The language to speak in, null for the one of the watch. A watch in English
     * does not know that its owner speaks Dutch. */
    private var language: String?
        get() = getPreferences(MODE_PRIVATE).getString(LANGUAGE, null)
        set(tag) = getPreferences(MODE_PRIVATE).edit().putString(LANGUAGE, tag).apply()

    private fun languageName(tag: String?): String {
        if (tag == null) return getString(R.string.watchLanguage)
        val locale = Locale.forLanguageTag(tag)
        return locale.getDisplayLanguage(locale).replaceFirstChar { it.titlecase(locale) }
    }

    private fun languageRow() = TextView(this).apply {
        text = captioned(getString(R.string.speakIn), languageName(language))
        setTextColor(Look.title)
        textSize = Look.TITLE_SP
        minimumHeight = dp(48)
        gravity = Gravity.CENTER
        setPadding(dp(14), dp(6), dp(14), dp(6))
        setOnClickListener {
            AlertDialog.Builder(context)
                .setSingleChoiceItems(LANGUAGES.map(::languageName).toTypedArray(), LANGUAGES.indexOf(language)) { dialog, at ->
                    language = LANGUAGES[at]
                    dialog.dismiss()
                    show(shown)
                }.show()
        }
        accessibilityDelegate = actions(emptyList()) {}
    }

    /** The system's own screen for text, with whatever keyboard the watch has. */
    private fun type() {
        val input = RemoteInput.Builder(TEXT).setLabel(getString(R.string.add)).build()
        val intent = RemoteInputIntentHelper.createActionRemoteInputIntent()
        RemoteInputIntentHelper.putRemoteInputsExtra(intent, listOf(input))
        if (!opened(intent, TYPED)) show(shown, failed = true)
    }

    private fun opened(intent: Intent, request: Int) =
        runCatching { startActivityForResult(intent, request) }.isSuccess

    @Deprecated("The replacement is in androidx.activity, which this app does not use")
    override fun onActivityResult(request: Int, result: Int, data: Intent?) {
        super.onActivityResult(request, result, data)
        // The recognizer failed, such as without a network.
        if (request == SPOKEN && result != RESULT_OK && result != RESULT_CANCELED) return type()
        if (result != RESULT_OK || data == null) return
        val text = if (request == SPOKEN) data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()
            else RemoteInput.getResultsFromIntent(data)?.getCharSequence(TEXT)
        if (!text.isNullOrBlank()) send(Tap(UUID.randomUUID().toString(), Change.ADD, text = text.toString()))
    }

    /** It has no address yet, so it can only be taken back. */
    private fun waitingRow(new: Added): View = plainRow(new.text, getString(R.string.waiting)).apply {
        addView(ImageButton(context).apply {
            setImageResource(R.drawable.remove)
            contentDescription = getString(R.string.remove, new.text)
            background = null
            setOnClickListener { hold(Tap(new.id, Change.REMOVE)) }
        }, dp(48), dp(48))
    }

    private fun unsavedRow(tap: Tap): View = plainRow(tap.text, getString(R.string.notSaved)).apply {
        setOnClickListener {
            isEnabled = false
            send(tap)
        }
    }

    private fun plainRow(title: String, caption: String) = LinearLayout(this).apply {
        gravity = Gravity.CENTER_VERTICAL
        background = surface()
        addView(TextView(context).apply {
            text = captioned(title, caption)
            setTextColor(Look.title)
            textSize = Look.TITLE_SP
            minimumHeight = dp(48)
            gravity = Gravity.START or Gravity.CENTER_VERTICAL
            setPaddingRelative(dp(14), dp(6), 0, dp(6))
        }, LinearLayout.LayoutParams(0, -2, 1f))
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
        val subtasks = item.count()
        val spoken = listOf(title, subtasks?.let { getString(R.string.subtasks, it.first, it.second) }.orEmpty(), details)
            .filter { it.isNotBlank() }
        val choices = item.choices(this)
        val row = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = surface()
        }
        val check = CheckBox(this).apply {
            isSaveEnabled = false
            contentDescription = (listOf(getString(R.string.mark, title)) + spoken.drop(1)).joinToString(", ")
            buttonDrawable = circle()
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
            text = if (subtasks == null) captioned(title, details) else counted(title, subtasks, details)
            contentDescription = spoken.joinToString(", ")
            setTextColor(Look.title)
            textSize = Look.TITLE_SP
            gravity = Gravity.START or Gravity.CENTER_VERTICAL
            setPaddingRelative(0, dp(6), dp(10), dp(6))
            minimumHeight = dp(48)
            setOnClickListener {
                startActivity(Intent(this@TasksActivity, TaskActivity::class.java)
                    .putExtra(TaskActivity.ID, item.id))
            }
            accessibilityDelegate = actions(choices) { hold(it.tap(key)) }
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
            onHold = { holdUntil = SystemClock.uptimeMillis() + it }) { hold(swipe.tap(key)) }
    }

    /** An icon keeps the [count] of the subtasks apart from a routine's 1/2. */
    private fun counted(title: String, count: Pair<Int, Int>, details: String): CharSequence {
        val caption = listOf("\uFFFC\u00a0${count.first}/${count.second}", details).filter { it.isNotBlank() }
        val text = captioned(title, caption.joinToString(" · ")) as Spannable
        val icon = getDrawable(R.drawable.subtasks)!!
        val size = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, Look.CAPTION_SP, resources.displayMetrics).toInt()
        icon.setBounds(0, 0, size, size)
        text.setSpan(ImageSpan(icon, ImageSpan.ALIGN_CENTER), title.length + 1, title.length + 2,
            Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
        return text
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
        val result = when (tap.action) {
            Change.SKIP -> getString(R.string.skipped)
            Change.REMOVE -> getString(R.string.removed)
            // The date stays on one line.
            else -> getString(R.string.movedTo, shortDate(this, LocalDate.parse(tap.date)).replace(' ', '\u00a0'))
        }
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

    private fun hold(tap: Tap) {
        flush()
        postponed = tap
        column.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
        show(shown)
        val time = getSystemService(AccessibilityManager::class.java)
            .getRecommendedTimeoutMillis(UNDO_MS, AccessibilityManager.FLAG_CONTENT_CONTROLS)
        main.postDelayed(savePostponed, time.toLong())
    }

    /** Saves it: the time to undo it is over, or the person leaves. */
    private fun flush() {
        main.removeCallbacks(savePostponed)
        val tap = postponed ?: return
        postponed = null
        send(tap)
    }

    companion object {
        /** The extra that opens the input at once. */
        const val ADD = "add"
        private const val UNDO_MS = 4000
        private const val TEXT = "text"
        private const val LANGUAGE = "language"
        /** Those the phone app is translated into. */
        private val LANGUAGES = listOf(null, "en-US", "nl-NL", "de-DE", "es-ES", "fr-FR", "id-ID")
        internal const val SPOKEN = 1
        internal const val TYPED = 2
    }
}
