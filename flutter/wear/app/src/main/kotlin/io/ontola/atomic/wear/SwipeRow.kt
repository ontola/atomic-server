package io.ontola.atomic.wear

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ObjectAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.FrameLayout
import kotlin.math.abs

/**
 * A [row] that uncovers what is [behind] it when it is swiped to the left, as
 * Google's swipe to reveal: up to half way it goes back, from half way the
 * action stays visible to tap, and past three quarters it is done. A swipe to
 * the right on a closed row is left to the system, which closes the app.
 * [onHold]: keep this row for so many ms.
 */
@SuppressLint("ViewConstructor")
internal class SwipeRow(
    context: Context,
    private val row: View,
    private val behind: View,
    private val onHold: (Long) -> Unit,
    private val onAction: () -> Unit
) : FrameLayout(context) {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var from = 0f
    private var dragging = false
    private var slide: Animator? = null

    init {
        behind.visibility = INVISIBLE
        // Measured below: it follows the row and never makes it higher.
        addView(behind, LayoutParams(1, 1))
        addView(row, LayoutParams(-1, -2))
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        super.onMeasure(widthSpec, heightSpec)
        // The label is in the half that a revealed row uncovers.
        behind.setPadding(measuredWidth / 2, 0, 0, 0)
        behind.measure(
            MeasureSpec.makeMeasureSpec(measuredWidth, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(measuredHeight, MeasureSpec.EXACTLY))
    }

    /** Tells the system's swipe to dismiss that an open row still moves right. */
    override fun canScrollHorizontally(direction: Int) = direction < 0 && row.translationX < 0

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                slide?.cancel()
                downX = event.x
                downY = event.y
                from = row.translationX
                dragging = false
                // An open row takes the whole touch: it closes or acts.
                if (from < 0) parent?.requestDisallowInterceptTouchEvent(true)
                return from < 0
            }
            MotionEvent.ACTION_MOVE -> return drag(event)
        }
        return false
    }

    @SuppressLint("ClickableViewAccessibility") // The row has accessibility actions.
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_MOVE -> drag(event)
            MotionEvent.ACTION_UP -> when {
                dragging -> release()
                event.x > width + row.translationX -> commit()
                else -> settle(0f)
            }
            MotionEvent.ACTION_CANCEL -> settle(0f)
        }
        return true
    }

    private fun drag(event: MotionEvent): Boolean {
        val dx = event.x - downX
        if (!dragging) {
            if (abs(dx) <= slop || abs(dx) <= abs(event.y - downY) || (dx > 0 && from == 0f)) return false
            dragging = true
            parent?.requestDisallowInterceptTouchEvent(true)
        }
        onHold(10_000)
        behind.visibility = VISIBLE
        row.translationX = (from + dx).coerceIn(-width.toFloat(), 0f)
        return true
    }

    private fun release() {
        val part = -row.translationX / width
        when {
            part > .75f -> commit()
            part >= .5f -> settle(-width / 2f)
            else -> settle(0f)
        }
    }

    private fun settle(to: Float) =
        slide(to) { if (row.translationX == 0f) behind.visibility = INVISIBLE }

    private fun commit() = slide(-width.toFloat(), onAction)

    /** [then] also runs when a touch cuts it short: what was done stays done. */
    private fun slide(to: Float, then: () -> Unit) {
        onHold(200)
        slide = ObjectAnimator.ofFloat(row, TRANSLATION_X, to).setDuration(150).apply {
            addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: Animator) = then()
            })
            start()
        }
    }
}
