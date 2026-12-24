package io.ontola.atomic.wear

import android.graphics.Color

/** How a task looks in the tile and in the app: the dark theme of the phone
 * app (`AppColors.dark` in atomic_sync_ui). The checkbox is `task_check`. */
internal object Look {
    val surface = Color.rgb(26, 26, 26)
    val title = Color.rgb(229, 229, 229)
    val caption = Color.rgb(170, 170, 170)
    val main = Color.rgb(108, 144, 237)
    const val TITLE_SP = 14f
    const val CAPTION_SP = 12f
    const val CORNER_DP = 19f
}
