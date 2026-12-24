package io.ontola.atomic.wear

import android.util.Log
import androidx.wear.tiles.TileService
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.WearableListenerService

/** Play services starts this when a list or check changed, also with the app closed. */
class TasksListener : WearableListenerService() {
    override fun onDataChanged(events: DataEventBuffer) {
        Log.i("AtomicTasks", "${events.count} changes received")
        TileService.getUpdater(this).requestUpdate(TaskTile::class.java)
    }
}
