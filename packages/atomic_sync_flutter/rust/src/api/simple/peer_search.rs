//! The bridge's binding of `atomic_lib::host::peer_search`: pkarr is the
//! directory, Iroh the dialer, the global store the drives.

use super::directory;
use async_trait::async_trait;
use atomic_lib::host::peer_search::{PeerDialer, PeerDirectory, PeerSearch, PeerSearchSchedule};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

/// One search per process, like the one Iroh endpoint.
pub(crate) static PEER_SEARCH: LazyLock<Arc<PeerSearch>> =
    LazyLock::new(|| PeerSearch::new(PeerSearchSchedule::default()));

/// A record entry has a 300 s TTL and every device rewrites the record: ten
/// minutes keeps this device in it without writing on every round.
const ANNOUNCE_EVERY: Duration = Duration::from_secs(600);

/// How often the drives that were missing here are looked at again without a
/// change; cheap (local reads) unless a retry is due.
const MISSING_DRIVES_EVERY: Duration = Duration::from_secs(20);

struct PkarrDirectory;

#[async_trait]
impl PeerDirectory for PkarrDirectory {
    async fn announced(&self, drive: &str) -> Result<Vec<String>, String> {
        tokio::time::timeout(
            super::PKARR_RESOLVE_TIMEOUT,
            directory::resolve_record(drive, directory::SEARCH_TTL, false),
        )
        .await
        .map_err(|_| "device directory (pkarr) timed out".to_string())?
        .map(|record| record.node_ids)
    }

    async fn announce(&self, drive: &str, me: &str) -> Result<(), String> {
        directory::announce(drive, me).await
    }

    /// Devices on the same machine or Wi-Fi that advertised the drive over
    /// mDNS: found without pkarr, so also offline.
    async fn nearby(&self, drive: &str, me: &str) -> Vec<String> {
        atomic_lib::sync::local_directory::nearby(drive, me)
    }

    fn advertise_nearby(&self, drives: &[String]) {
        atomic_lib::sync::local_directory::advertise(drives);
    }
}

struct IrohDialer {
    store: atomic_lib::Db,
}

#[async_trait]
impl PeerDialer for IrohDialer {
    async fn dial(&self, node_id: &str, drive: &str) -> Result<(), String> {
        tokio::time::timeout(
            super::PEER_SYNC_ATTEMPT_TIMEOUT,
            atomic_lib::sync::peer::sync_drive_with_peer_if_needed(node_id, drive, &self.store),
        )
        .await
        .map_err(|_| {
            format!(
                "timed out after {}s",
                super::PEER_SYNC_ATTEMPT_TIMEOUT.as_secs()
            )
        })?
        .map_err(|e| e.to_string())?;
        // What the peer brought may be the personal drive, listing drives
        // this device does not hold yet.
        tokio::spawn(super::sync::private_drive_changed(self.store.clone()));
        Ok(())
    }

    fn live(&self) -> Vec<String> {
        atomic_lib::sync::peer::live_peer_ids()
    }
}

/// The drives to look for devices in: the active one, and the private drive,
/// which every device of the same agent holds (a device signed in with the
/// secret starts there, while the others may have another workspace open).
pub(crate) fn search_drives(store: &atomic_lib::Db) -> Vec<String> {
    let mut drives = Vec::new();
    if let Some(active) = store.get_active_drive() {
        drives.push(active);
    }
    if let Ok(private) = store.private_drive_subject() {
        if !drives.contains(&private) {
            drives.push(private);
        }
    }
    drives
}

/// Look for devices now, for something the user did or a change that matters
/// (a device went away, the app came back): the directory is asked again
/// rather than answered from what it said a moment ago.
pub(crate) fn search_again_now() {
    directory::invalidate_all();
    PEER_SEARCH.search_again();
}

/// Two reasons to look for nobody. Apart, so that starting the peer in the
/// background does not resume the search, nor coming back while it is stopped.
static BACKGROUND: AtomicBool = AtomicBool::new(false);
static STOPPED: AtomicBool = AtomicBool::new(false);

fn apply_pause() {
    let paused = BACKGROUND.load(SeqCst) || STOPPED.load(SeqCst);
    atomic_lib::sync::peer::set_auto_connect_enabled(!paused);
    PEER_SEARCH.set_paused(paused);
}

/// The peer was stopped (`true`) or runs again (`false`).
pub(crate) fn set_stopped(stopped: bool) {
    STOPPED.store(stopped, SeqCst);
    apply_pause();
}

/// The app went to the background (`false`) or came back (`true`).
pub(crate) fn set_foreground(foreground: bool) {
    BACKGROUND.store(!foreground, SeqCst);
    apply_pause();
    if foreground {
        // The network callback is off in the background.
        atomic_lib::sync::peer::network_changed();
        atomic_lib::sync::dial_gate::reset_unreachable_peers();
        search_again_now();
    }
}

/// Start the search loop (once) for the endpoint that just started, and wake
/// it whenever the last live peer goes away.
pub(crate) fn spawn(store: atomic_lib::Db, me: String) {
    // The bridge unit tests stand up real endpoints but must not talk to the
    // public pkarr relay in the background.
    if !cfg!(test) {
        run_with(store, me, Arc::new(PkarrDirectory));
    }
}

/// Resolves when the private drive of the store's agent changed.
async fn private_drive_change(
    events: &mut tokio::sync::broadcast::Receiver<atomic_lib::DbEvent>,
    store: &atomic_lib::Db,
) {
    use tokio::sync::broadcast::error::RecvError;
    loop {
        match events.recv().await {
            Ok(atomic_lib::DbEvent::Changed { subject, .. }) => {
                if store
                    .private_drive_subject()
                    .is_ok_and(|home| subject.pure_id() == home)
                {
                    return;
                }
            }
            Ok(_) => {}
            // A bulk import overflows the channel: it may have been among them.
            Err(RecvError::Lagged(_)) => return,
            Err(RecvError::Closed) => std::future::pending().await,
        }
    }
}

/// Whenever the private drive of `store`'s agent arrives or changes, by any
/// transport: list the drives that waited for it, and look for the ones it
/// lists. Once per store.
pub(crate) fn watch_private_drive(store: atomic_lib::Db) {
    static WATCHED: std::sync::Mutex<Vec<usize>> = std::sync::Mutex::new(Vec::new());
    {
        let mut watched = WATCHED.lock().unwrap_or_else(|e| e.into_inner());
        let key = super::peers::store_key(&store);
        if watched.contains(&key) {
            return;
        }
        watched.push(key);
    }
    let mut events = store.subscribe_events();
    tokio::spawn(async move {
        loop {
            // The timeout is only for the retries.
            let changed = private_drive_change(&mut events, &store);
            let _ = tokio::time::timeout(MISSING_DRIVES_EVERY, changed).await;
            let searches = atomic_lib::sync::peer::get_node_id().is_some()
                && super::peers::serves_peers(&store)
                && !PEER_SEARCH.is_paused();
            if searches {
                super::sync::private_drive_changed(store.clone()).await;
            } else if let Err(e) = store.list_waiting_drives().await {
                tracing::debug!("[home] cannot list the waiting drives: {e}");
            }
        }
    });
}

/// The background loops of [`spawn`], with the directory to look in.
pub(crate) fn run_with(store: atomic_lib::Db, me: String, directory: Arc<dyn PeerDirectory>) {
    let drives_store = store.clone();
    let joined_store = store.clone();
    tokio::spawn(PEER_SEARCH.clone().run(
        me,
        move || search_drives(&drives_store),
        directory,
        Arc::new(IrohDialer { store }),
        ANNOUNCE_EVERY,
    ));
    watch_private_drive(joined_store.clone());
    // A peer that was stopped and starts again keeps the loop below, as `run`
    // keeps its own.
    static WATCHING: AtomicBool = AtomicBool::new(false);
    if WATCHING.swap(true, SeqCst) {
        return;
    }
    tokio::spawn(async move {
        let mut count = atomic_lib::sync::peer::live_peer_count();
        loop {
            let now = atomic_lib::sync::peer::wait_for_peer_count_change(count).await;
            if now > count {
                // A device came online: it may hold the drives missing here.
                super::sync::look_for_missing_again();
                tokio::spawn(super::sync::private_drive_changed(joined_store.clone()));
            }
            if now < count {
                tracing::info!("[peer_search] live peers {count} → {now}, searching again");
                search_again_now();
            }
            count = now;
        }
    });
}
