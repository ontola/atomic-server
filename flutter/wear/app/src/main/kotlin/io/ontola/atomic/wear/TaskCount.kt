package io.ontola.atomic.wear

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.*
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceService
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import androidx.wear.watchface.complications.datasource.ComplicationRequest
import java.util.concurrent.Executors

/** Only a count or a shortcut appears on the face. Both open a fresh list. */
class TaskCount : ComplicationDataSourceService() {
    private val worker = Executors.newSingleThreadExecutor()

    override fun onComplicationRequest(request: ComplicationRequest, listener: ComplicationRequestListener) {
        if (request.complicationType != ComplicationType.SHORT_TEXT) {
            listener.onComplicationData(getPreviewData(request.complicationType))
            return
        }
        worker.execute {
            val count = runCatching { Phone.request(applicationContext, "count").count }.getOrNull()
            listener.onComplicationData(render(count))
        }
    }

    private fun shortcut() = PendingIntent.getActivity(
        this, 0, Intent(this, TasksActivity::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

    override fun getPreviewData(type: ComplicationType): ComplicationData? = when (type) {
        ComplicationType.SHORT_TEXT -> render(3)
        ComplicationType.MONOCHROMATIC_IMAGE -> MonochromaticImageComplicationData.Builder(
            MonochromaticImage.Builder(Icon.createWithResource(this, R.drawable.tasks)).build(),
            PlainComplicationText.Builder(getString(R.string.app_name)).build()
        ).setTapAction(shortcut()).build()
        else -> null
    }

    private fun render(count: Int?): ComplicationData {
        fun text(value: String) = PlainComplicationText.Builder(value).build()
        val description = if (count != null) getString(R.string.open, count) else getString(R.string.connect)
        return ShortTextComplicationData.Builder(text(count?.toString() ?: "–"), text(description))
            .setTitle(text(getString(R.string.count)))
            .setTapAction(shortcut())
            .build()
    }

    override fun onDestroy() {
        worker.shutdownNow()
        super.onDestroy()
    }

    companion object {
        fun update(context: Context) {
            ComplicationDataSourceUpdateRequester.create(
                context, ComponentName(context, TaskCount::class.java)
            ).requestUpdateAll()
        }
    }
}
