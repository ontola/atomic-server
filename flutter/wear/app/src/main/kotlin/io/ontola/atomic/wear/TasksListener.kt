package io.ontola.atomic.wear

import androidx.wear.tiles.TileService
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.WearableListenerService

/** Play services starts this when a list or check changed, also with the app closed. */
class TasksListener : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        TileService.getUpdater(this).requestUpdate(TaskTile::class.java)
    }
}
