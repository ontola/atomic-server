//! Device-to-device sync: the Iroh peer, pairing, known peers.

use super::*;
use atomic_lib::host::drive_sync;

// ── 7. Peer / Sync (explicit, opt-in) ─────────────────────────────────────

/// Start the Iroh peer node. Returns the NodeID.
/// Call this before any sync operations.
pub async fn start_peer() -> Result<String, String> {
    start_peer_for(db()?.clone()).await
}

/// The store the process's Iroh peer serves, as the address of its key-value
/// store: the first one that started it. Iroh is one endpoint per process, so
/// every other store handle is refused instead of being quietly left out.
static PEER_STORE: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

pub(crate) fn store_key(store: &atomic_lib::Db) -> usize {
    std::sync::Arc::as_ptr(&store.kv) as *const () as usize
}

/// Whether `store` is the one the process's peer serves (its live links,
/// paired devices and reconcile). Before a peer started, the default store
/// is, as `start_peer` starts it for that one.
pub(crate) fn serves_peers(store: &atomic_lib::Db) -> bool {
    let default = state::db()
        .map(|d| std::sync::Arc::ptr_eq(&d.kv, &store.kv))
        .unwrap_or(false);
    is_peer_store(PEER_STORE.get().copied(), store_key(store), default)
}

/// [`serves_peers`] by store key: the bound store when a peer runs, else
/// the default store.
pub(crate) fn is_peer_store(bound: Option<usize>, store: usize, default: bool) -> bool {
    match bound {
        Some(peer) => peer == store,
        None => default,
    }
}

/// Whether a store with the key `store` may use the peer that serves `bound`.
pub(crate) fn peer_serves(bound: Option<usize>, store: usize) -> Result<(), String> {
    match bound {
        Some(other) if other != store => Err(
            "Peer sync runs once per process and already serves another store. \
             Use the node that started it for peers."
                .into(),
        ),
        _ => Ok(()),
    }
}

/// [`start_peer`] for the store `store`: the peer serves it when it is the
/// first to start one, else this fails (see [`PEER_STORE`]).
pub(crate) async fn start_peer_for(store: std::sync::Arc<atomic_lib::Db>) -> Result<String, String> {
    peer_serves(PEER_STORE.get().copied(), store_key(&store))?;
    // One endpoint per process: a second caller (the background start after a
    // resume, a sync button) waits for the first instead of binding another.
    // A failed start is not remembered: the next caller tries again.
    let node_id = peer_search::PEER_SEARCH
        .start_with(|| async {
            // The node id outlives a stop, so the endpoint says whether it runs.
            let running = atomic_lib::sync::peer::endpoint().is_some();
            let started = atomic_lib::sync::peer::get_node_id();
            let id = match started.filter(|_| running) {
                Some(id) => id.to_string(),
                None => atomic_lib::sync::peer::start_on(
                    store.as_ref().clone(),
                    // Not after a stop: the process keeps its node id.
                    started
                        .is_none()
                        .then(atomic_lib::sync::machine::fingerprint)
                        .flatten(),
                )
                .await
                .map_err(|e| format!("Failed to start Iroh: {e}"))?
                .0
                .to_string(),
            };
            // Bind the store and start both watchers once, while start_with
            // still serializes callers from different handles.
            let _ = PEER_STORE.set(store_key(&store));
            peer_search::spawn(store.as_ref().clone(), id.clone());
            peer_search::set_stopped(false);
            Ok(id)
        })
        .await?;
    peer_serves(PEER_STORE.get().copied(), store_key(&store))?;
    Ok(node_id)
}

/// Stop the peer: close every connection and send nothing any more, not even
/// keepalives. For an app in the background whose changes travel another way.
/// [`start_peer`] opens it again under the same node id.
pub async fn stop_peer() {
    peer_search::set_stopped(true);
    atomic_lib::sync::peer::stop().await;
    peer_search::PEER_SEARCH.stopped().await;
    // Again: a start that was under way has just cleared it.
    peer_search::set_stopped(true);
}

/// What the search for this account's other devices is doing, as JSON. Devices
/// that browser sync is connected to count as connected:
/// `{"state": "starting" | "searching" | "no_peers_yet" | "connected" |
/// "failed", "message": "…", "detail": "…" | null, "retry_in_secs"?,
/// "devices"?, "reason"?, "last_checked_ms": …, "attempts": …}`.
#[frb(sync)]
pub fn peer_search_status() -> String {
    let status = peer_search::PEER_SEARCH.status().with_linked(browser_sync::linked_devices());
    let mut status = serde_json::to_value(status).unwrap_or(serde_json::json!({}));
    if let Some(map) = status.as_object_mut() {
        // For the Sync page's "N directory lookups in the last hour", and
        // whether the search is paused (the app in the background).
        map.insert(
            "directory_lookups_last_hour".into(),
            directory::lookups_last_hour().into(),
        );
        map.insert("paused".into(), peer_search::PEER_SEARCH.is_paused().into());
    }
    status.to_string()
}

/// Look for the other devices now (a "Search again" button, a network
/// change, the app coming back), dialling the ones that did not answer
/// recently too.
#[frb(sync)]
pub fn peer_search_again() {
    // A button or a network change: unreachable peers get another chance.
    atomic_lib::sync::peer::network_changed();
    atomic_lib::sync::dial_gate::reset_unreachable_peers();
    peer_search::search_again_now();
}

/// Tell the bridge whether the app is in the foreground. In the background
/// the device search, the periodic announce and automatic dials to paired
/// devices stop (no directory requests; live connections, incoming ones and
/// explicit syncs stay); coming back looks for devices at once. Call it
/// from the app lifecycle: resumed → true; paused, hidden, detached → false;
/// inactive (a window that merely lost focus) is not a reason to stop.
#[frb(sync)]
pub fn set_app_foreground(foreground: bool) {
    IN_FOREGROUND.store(foreground, std::sync::atomic::Ordering::SeqCst);
    if let (true, Ok(store)) = (foreground, state::default_store()) {
        store.sync.keep_open();
    }
    peer_search::set_foreground(foreground);
}

/// Whether someone looks at the app. Not before [`set_app_foreground`] said
/// so: a background run starts a process without a screen.
static IN_FOREGROUND: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// What [`set_app_foreground`] said last, by any Dart isolate of this process:
/// a background run has its own, and must not notify over an open app.
#[frb(sync)]
pub fn is_app_in_foreground() -> bool {
    IN_FOREGROUND.load(std::sync::atomic::Ordering::SeqCst)
}

/// Get this device's Iroh NodeID (if peer is running).
#[frb(sync)]
pub fn get_peer_id() -> Option<String> {
    atomic_lib::sync::peer::get_node_id().map(|s| s.to_string())
}

/// Announce this device for a drive via pkarr relay.
/// Publishes the Iroh NodeID so other devices can discover and connect.
pub async fn peer_announce(drive_subject: String) -> Result<(), String> {
    if let Some(node_id) = atomic_lib::sync::peer::get_node_id() {
        atomic_lib::discovery::publish_node_id(&drive_subject, node_id)
            .await
            .map_err(|e| format!("Discovery publish failed: {e}"))?;
        tracing::info!("[announce] published NodeID {node_id} via pkarr");
    }

    Ok(())
}

/// Sync the active drive with a specific peer by Iroh NodeID.
/// Call `start_peer()` first.
pub async fn peer_sync(node_id: String) -> Result<String, String> {
    let store = db()?;
    let drive = store.get_active_drive().ok_or("No active drive")?;
    if atomic_lib::sync::peer::endpoint().is_none() {
        return Err("Peer not started. Call start_peer() first.".into());
    }
    let report = sync_one(store, &drive, &node_id).await?;
    serde_json::to_string(&report).map_err(|e| e.to_string())
}

/// Discover a peer for a drive via pkarr relay and sync. Call `start_peer()` first.
/// Prefer [`sync_connectivity_now`] — tries known peers first, returns clearer errors.
pub async fn peer_discover_sync(drive_subject: String) -> Result<i32, String> {
    let report = sync_now_report().await?;
    if report.live_peers == 0 && report.imported == 0 && !report.message.is_empty() {
        return Err(report.message);
    }
    Ok(report.imported)
}

// ── 8. Known peers (persisted in DB) ─────────────────────────────────────

/// Get all known peers as JSON: [{"node_id":"...","name":"..."},...]
#[frb(sync)]
pub fn get_known_peers() -> String {
    let Ok(store) = db() else { return "[]".into() };
    let peers = atomic_lib::sync::peer::get_known_peers(store.as_ref());
    serde_json::to_string(&peers).unwrap_or_else(|_| "[]".into())
}

/// Add a peer with optional name.
#[frb(sync)]
pub fn add_known_peer(node_id: String, name: String) {
    let Ok(store) = db() else { return };
    atomic_lib::sync::peer::add_known_peer(store.as_ref(), &node_id, &name);
}

/// The person pairs with this peer themselves (a code they scanned, entered or
/// confirmed): if it came in through an invite for the active drive, it counts
/// from now on as a device they chose. Not for a rename or a sync.
#[frb(sync)]
pub fn choose_peer(node_id: String) {
    let Ok(store) = db() else { return };
    if let Some(drive) = store.get_active_drive() {
        atomic_lib::sync::peer::choose_peer(store.as_ref(), &node_id, &drive);
    }
}

/// Remove a peer by NodeID.
#[frb(sync)]
pub fn remove_known_peer(node_id: String) {
    let Ok(store) = db() else { return };
    atomic_lib::sync::peer::remove_known_peer(store.as_ref(), &node_id);
    let id = atomic_lib::sync::peer::normalize_node_id(&node_id);
    drive_sync::forget(drive_sync::Kind::Device, Some(&id));
}

#[frb(sync)]
pub fn live_peer_count() -> i32 {
    atomic_lib::sync::peer::live_peer_count() as i32
}

#[frb(sync)]
pub fn live_peer_ids() -> Vec<String> {
    atomic_lib::sync::peer::live_peer_ids()
}

pub async fn wait_for_peer_count_change(current: i32) -> i32 {
    atomic_lib::sync::peer::wait_for_peer_count_change(current as usize).await as i32
}

#[frb(sync)]
pub fn get_known_peers_json() -> String {
    get_known_peers()
}

/// Devices connected to us right now that are not paired, as JSON
/// `[{"node_id":"...","name":"..."}]` (name empty when unknown). Display only.
/// One that only browser sync is connected to has no node id.
#[frb(sync)]
pub fn live_unsaved_peers_json() -> String {
    let Ok(store) = db() else { return "[]".into() };
    let list: Vec<serde_json::Value> = atomic_lib::sync::peer::live_unsaved_peers(store.as_ref())
        .into_iter()
        .chain(browser_sync::devices_without_id())
        .map(|(id, name)| serde_json::json!({"node_id": id, "name": name.unwrap_or_default()}))
        .collect();
    serde_json::to_string(&list).unwrap_or_else(|_| "[]".into())
}
