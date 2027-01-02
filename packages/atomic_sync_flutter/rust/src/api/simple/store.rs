//! Opening, flushing and describing the local store.

use super::*;

/// Local-first Atomic Data SDK for Flutter.
///
/// API groups:
///   1. Database  — open_db()
///   2. Agent     — setup(), load_agent(), get_active_agent(), clear_agent()
///   3. Drive     — create_drive(), list_drives(), get_active_drive(), set_active_drive()
///   4. Resource  — create_resource(), set_property(), get_property()
///   5. History   — warm_resource_history(), get_resource_history()
///   6. Peer      — start_peer(), get_peer_id(), peer_announce(), peer_sync(), peer_discover_sync()
///
/// Networking (group 6) is explicit and opt-in. Nothing in groups 1-5 touches the network.

// ── 1. Database ────────────────────────────────────────────────────────────

/// Open a local database. Call on app start; a second call in the same
/// process (Android runs `main` again when it recreates the activity) keeps
/// the store that is already open.
///
/// Never panics and never deletes the user's data. A store that cannot be
/// opened because the file is damaged is renamed to
/// `atomic.redb.corrupt-<ms>`, a repaired copy (or, failing that, an empty
/// store) takes its place, and `store_recovery` tells the app so it can say
/// so. Other errors (permissions, a full disk) are returned as they are.
///
/// Without `allow_compaction` this open never measures or compacts the file,
/// however long ago that was: it takes as long as the store is big, and it can
/// only happen here, with nothing else using the file. A start somebody waits
/// for leaves it to a later open that nobody watches.
pub async fn open_db(path: String, allow_compaction: bool) -> Result<(), String> {
    // Set up log filtering — suppress noisy TLS/mDNS/iroh internals
    #[cfg(target_os = "android")]
    {
        use tracing_subscriber::prelude::*;
        let _ = tracing_subscriber::registry()
            .with(tracing_android::layer("atomic").unwrap())
            .with(tracing_subscriber::filter::EnvFilter::new(
                "info,swarm_discovery=error",
            ))
            .try_init();
    }

    #[cfg(not(target_arch = "wasm32"))]
    let _opening = state::OPEN_DB_LOCK.lock().await;
    if db().is_ok() {
        // A second store handle on the same file is what damaged stores on
        // Android (see `atomic_lib::db::recovery`).
        tracing::info!("open_db: the store is already open in this process; keeping it");
        return Ok(());
    }

    let (store, recovery, fresh) = open_shared(std::path::Path::new(&path), None, allow_compaction).await?;
    if let Some(recovery) = recovery {
        #[cfg(not(target_arch = "wasm32"))]
        state::set_store_recovery(recovery);
        #[cfg(target_arch = "wasm32")]
        let _ = recovery;
    }

    set_db(store.clone());
    #[cfg(not(target_arch = "wasm32"))]
    {
        state::set_store_dir(std::path::Path::new(&path));
        if fresh {
            start_search_catch_up(store.db.clone()).await;
            store.start_recents(std::path::Path::new(&path));
        }
    }
    #[cfg(target_arch = "wasm32")]
    let _ = fresh;
    Ok(())
}

/// The store at `path`, opened once per process: the `Db` another open of the
/// same file made is shared, never opened again (so a later `store_key` does
/// not apply to it). The caller holds
/// `state::OPEN_DB_LOCK` (not on wasm). The last value says the store was
/// opened by this call (and a damaged one set aside, in the second).
pub(crate) async fn open_shared(
    path: &std::path::Path,
    store_key: Option<[u8; 32]>,
    allow_compaction: bool,
) -> Result<(state::OpenStore, Option<StoreRecovery>, bool), String> {
    #[cfg(not(target_arch = "wasm32"))]
    let key = {
        let _ = std::fs::create_dir_all(path);
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    };
    #[cfg(target_arch = "wasm32")]
    let key = std::path::PathBuf::from("opfs:atomic.redb");

    if let Some(open) = state::registered_store(&key) {
        return Ok((open, None, false));
    }

    #[cfg(not(target_arch = "wasm32"))]
    let (store, recovery) = open_native_store(path, store_key.as_ref(), allow_compaction).await?;
    #[cfg(target_arch = "wasm32")]
    let _ = allow_compaction;
    #[cfg(target_arch = "wasm32")]
    let (store, recovery) = (
        atomic_lib::Db::init_redb_opfs(None, "atomic.redb")
            .await
            .map_err(err)?,
        None,
    );

    #[cfg(not(target_arch = "wasm32"))]
    let encrypted = atomic_lib::db::recovery::file_encryption(&path.join("atomic.redb"))
        .map(|e| e == atomic_lib::db::recovery::FileEncryption::Encrypted)
        .unwrap_or(false);
    #[cfg(target_arch = "wasm32")]
    let encrypted = {
        let _ = &store_key;
        false
    };
    let store = state::OpenStore {
        db: std::sync::Arc::new(store),
        recents: Default::default(),
        encrypted,
    };
    state::register_store(key, store.clone());
    Ok((store, recovery, true))
}

/// See [`compaction_check::forget_check`].
#[cfg(not(target_arch = "wasm32"))]
#[frb(ignore)]
pub(crate) fn compaction_due(db: &atomic_lib::Db) {
    if let Some(dir) = state::dir_of(db) {
        compaction_check::forget_check(&dir);
    }
}

/// Set when the last `open_db` had to set a damaged store aside.
#[frb(sync)]
pub fn store_recovery() -> Option<StoreRecovery> {
    state::store_recovery()
}

/// What the host does in the background right now (sync runs, following and
/// catching up on drives, picture downloads, activity lookups and scans,
/// uploads), for a small "busy" mark. Cheap; poll it.
pub struct BackgroundActivity {
    pub total: u32,
    /// Running tasks by kind: `sync`, `drives`, `pictures`, `history`, `scan`,
    /// `upload`.
    pub by_kind: std::collections::HashMap<String, u32>,
    /// The last background failure, cleared by the next success.
    pub last_error: Option<String>,
    /// That failure is only about reaching the person's other devices, never
    /// about edits that can't be sent.
    pub devices_only: bool,
    /// Unix ms of the last success.
    pub last_ok_ms: Option<i64>,
    /// How each drive stands that syncs, synced since the app started, or is
    /// listed by the account and missing here.
    pub drives: Vec<DriveSyncStatus>,
}

/// How the sync of one drive stands (`atomic_lib::host::drive_sync`).
pub struct DriveSyncStatus {
    pub drive: String,
    /// `connecting`, `syncing`, `done`, `connected`, `unreachable`, `stopped`, `not_taken` or
    /// `waiting`.
    pub state: String,
    /// The device's name or the server's host; null for a device without a
    /// name, and while waiting.
    pub other_side: Option<String>,
    /// Connected now, so later changes arrive by themselves.
    pub connected: bool,
    pub received: u32,
    /// How many items the other side said it would send.
    pub expected: Option<u32>,
    /// Unix ms of the last exchange that completed.
    pub last_ok_ms: Option<i64>,
    /// After a failure: it is tried again without anyone asking.
    pub retrying: bool,
    /// With `not_taken`: connecting to that device yourself gets its changes.
    pub connect_to_get: bool,
    /// With `unreachable`: nothing but the person's other devices could not be
    /// reached, never a server and never one that stopped halfway.
    pub devices_only: bool,
}

fn drive_sync_statuses() -> Vec<DriveSyncStatus> {
    use atomic_lib::host::drive_sync::{add_linked, settle, snapshot, Kind, Known, State, Status};
    use atomic_lib::sync::peer;
    let Ok(default) = state::default_store() else {
        return Vec::new();
    };
    let store = default.db.as_ref();
    let peers = std::cell::OnceCell::new();
    let known = |drive: &str, party: &atomic_lib::host::drive_sync::Party| match party.kind {
        Kind::Server => Known {
            linked: default.sync.follows(drive)
                && default
                    .sync
                    .origin()
                    .is_some_and(|o| ws_sync::canonical_origin(&o) == party.id),
            name: Some(party.id.split("://").last().unwrap_or_default().to_string()),
        },
        Kind::Device => Known {
            linked: peer::live_peer_ids_for_drive(store, drive).contains(&party.id),
            name: peers
                .get_or_init(|| peer::get_known_peers(store))
                .iter()
                .find(|p| peer::normalize_node_id(&p.node_id) == party.id)
                .map(|p| p.name.clone())
                .or_else(|| peer::live_peer_name(&party.id))
                .filter(|name| !name.is_empty()),
        },
    };
    settle(store);
    let mut statuses = snapshot(known);
    // The drive in use is not in a list yet on a device that just signed in.
    if let Some(active) = store.get_active_drive() {
        if !statuses
            .iter()
            .any(|s| super::sync::same_drive(&s.drive, &active))
        {
            statuses.push(Status::waiting(active));
        }
    }
    add_linked(&mut statuses, browser_sync::linked_drives(store));
    statuses
        .into_iter()
        // It may have arrived since the last look at what is missing.
        .filter(|s| s.state != State::Waiting || !store.has_resource_locally(&s.drive))
        .map(|s| DriveSyncStatus {
            drive: s.drive,
            state: s.state.name().to_string(),
            other_side: s.name,
            connected: s.connected,
            received: s.received,
            expected: s.expected,
            last_ok_ms: s.last_ok_ms,
            retrying: s.retrying,
            connect_to_get: s.connect_to_get,
            devices_only: s.devices_only,
        })
        .collect()
}

#[frb(sync)]
pub fn background_activity() -> BackgroundActivity {
    let s = atomic_lib::host::activity_status::snapshot();
    BackgroundActivity {
        total: s.total,
        by_kind: s.by_kind.into_iter().collect(),
        last_error: s.last_error,
        devices_only: s.devices_only,
        last_ok_ms: s.last_ok_ms,
        drives: drive_sync_statuses(),
    }
}

/// Make every write so far durable now. The app calls it when it goes to
/// the background, where Android may kill it without warning; the store
/// otherwise makes writes durable on a 100 ms tick.
pub fn flush_db() -> Result<(), String> {
    db()?.flush().map_err(err)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn open_native_store(
    base_path: &std::path::Path,
    store_key: Option<&[u8; 32]>,
    allow_compaction: bool,
) -> Result<(atomic_lib::Db, Option<StoreRecovery>), String> {
    use atomic_lib::db::recovery::{self, FileEncryption};
    let db_path = base_path.join("atomic.redb");
    let before = recovery::inspect(&db_path).ok().flatten();
    let started = std::time::Instant::now();

    // What is on disk decides, not what the caller asked for. An encrypted
    // file without its key is an error here, never "damage": the damaged-store
    // path below would set the person's data aside. A plaintext store stays
    // plaintext (no silent migration), whatever key came with it.
    let on_disk = recovery::file_encryption(&db_path)
        .map_err(|e| format!("Could not read {}: {e}", db_path.display()))?;
    let store_key = match (on_disk, store_key) {
        (FileEncryption::Encrypted, None) => {
            return Err(format!(
                "The store {} is encrypted at rest and needs its key (pass store_key)",
                db_path.display()
            ))
        }
        (FileEncryption::Plain, Some(_)) => {
            tracing::warn!(
                "{} is a plaintext store; opening it unencrypted. Stores are not migrated.",
                db_path.display()
            );
            None
        }
        (_, key) => key,
    };

    let (store, recovered) = match open_store_catching(base_path, store_key, allow_compaction).await {
        Ok(store) => (store, None),
        Err(e) if recovery::is_damaged_store_error(&e) => {
            tracing::error!("The store could not be opened, setting it aside: {e} ({before:?})");
            let kept = recovery::set_aside(&db_path).map_err(|io| {
                format!("The store could not be opened ({e}) nor moved aside: {io}")
            })?;
            // Repair works on plain redb files; an encrypted store is only
            // kept aside and a new encrypted one started under the same key.
            let mut repaired = match (store_key, recovery::repair_copy(&kept, &db_path)) {
                (None, Ok(())) => true,
                (None, Err(repair)) => {
                    tracing::warn!("Repairing a copy of the store failed: {repair}");
                    false
                }
                (Some(_), _) => {
                    let _ = std::fs::remove_file(&db_path);
                    false
                }
            };
            let store = match open_store_catching(base_path, store_key, allow_compaction).await {
                Ok(store) => store,
                Err(again) if repaired => {
                    // Only the repaired copy goes; the original is `kept`.
                    tracing::warn!("The repaired store did not open either: {again}");
                    let _ = std::fs::remove_file(&db_path);
                    repaired = false;
                    open_store_catching(base_path, store_key, allow_compaction).await?
                }
                Err(again) => return Err(again),
            };
            let recovery = StoreRecovery {
                kept_path: kept.to_string_lossy().into_owned(),
                reason: e,
                repaired,
            };
            (store, Some(recovery))
        }
        Err(e) => return Err(e),
    };

    let after = recovery::inspect(&db_path).ok().flatten();
    tracing::info!(
        "store self-check: {} opened in {:?}; before {}; now {}; {}",
        db_path.display(),
        started.elapsed(),
        describe_file(before),
        describe_file(after),
        match &recovered {
            None => "no recovery needed".to_string(),
            Some(r) if r.repaired => format!("REPAIRED a damaged store, kept at {}", r.kept_path),
            Some(r) => format!(
                "STARTED EMPTY, the damaged store is kept at {}",
                r.kept_path
            ),
        }
    );
    Ok((store, recovered))
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn describe_file(check: Option<atomic_lib::db::recovery::FileCheck>) -> String {
    match check {
        None => "no store file".into(),
        Some(c) => format!(
            "{} bytes, header describes {}{}{}",
            c.file_len,
            c.layout_len,
            if c.is_short() { " (SHORT)" } else { "" },
            if c.recovery_required {
                ", last run did not close it"
            } else {
                ", closed cleanly"
            }
        ),
    }
}

/// redb's read cache on a phone. Its default (1 GiB) keeps whatever was read,
/// up to the size of the store, in memory (870 MB of RSS after a full walk of
/// a 1 GB store); the lists and the search read little and repeatedly.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const REDB_CACHE_BYTES: usize = 48 * 1024 * 1024;

/// `Db::init_redb_file` with any panic inside it turned into a "damaged"
/// error: a panic must not escape to the app, which then never draws.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn open_store_catching(
    base_path: &std::path::Path,
    store_key: Option<&[u8; 32]>,
    allow_compaction: bool,
) -> Result<atomic_lib::Db, String> {
    use futures::FutureExt;
    let uploads_path = base_path.join("uploads");
    let now = state::now_ms();
    let policy = compaction_check::startup_policy(base_path, now, allow_compaction);
    let checks = policy.enabled;
    if checks {
        // Before it starts too: iOS stops a background task after about 30 s,
        // and a check that never got to its end would run again every time.
        compaction_check::record_check(base_path, now);
    }
    let opening = atomic_lib::Db::init_redb_file_with_key(
        base_path,
        None,
        &uploads_path,
        &policy,
        Some(REDB_CACHE_BYTES),
        store_key,
    );
    match std::panic::AssertUnwindSafe(opening).catch_unwind().await {
        Ok(Ok(store)) => {
            if checks {
                compaction_check::record_check(base_path, now);
            }
            Ok(store)
        }
        Ok(Err(e)) => Err(err(e)),
        Err(panic) => Err(format!(
            "The {}: panic while opening: {}",
            atomic_lib::db::recovery::DAMAGED_STORE,
            atomic_lib::db::recovery::panic_message(&panic)
        )),
    }
}

/// Make sure every stored resource is searchable, without holding the open for
/// it. An index written by an older build can lack resources that arrived by
/// sync, and nothing else notices: the library only rebuilds an empty index.
/// So it is refilled once per install (a marker records it, later starts cost
/// one key read); that, and what sync stored without search entries, is
/// indexed in the background.
///
/// Called by the open that opened the file, under `OPEN_DB_LOCK`, so it runs
/// once per store and process, whichever isolate opened it. The task shares
/// the store the process keeps open anyway. If the OS ends the process on the
/// way (a background sync run), what is left is still filed and the next open
/// goes on with it.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn start_search_catch_up(store: std::sync::Arc<atomic_lib::Db>) {
    let filing = store.clone();
    let filed = tokio::task::spawn_blocking(move || {
        atomic_lib::search::rebuild_search_index_later(&filing, "flutter-1")
    })
    .await;
    match filed {
        Ok(Ok(true)) => tracing::info!("search index is rebuilt in the background"),
        Ok(Ok(false)) => {}
        Ok(Err(e)) => tracing::warn!("search index rebuild failed: {e}"),
        Err(e) => tracing::warn!("search index rebuild panicked: {e}"),
    }
    tokio::spawn(async move { index_pending_search(&store).await });
}

/// Index everything that is stored without search entries. In small batches:
/// one holds the locks of its resources, and an edit of one of those waits.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) async fn index_pending_search(store: &atomic_lib::Db) {
    loop {
        match atomic_lib::search::index_pending(store, 50).await {
            Ok(0) => return,
            Ok(_) => tokio::task::yield_now().await,
            Err(e) => {
                tracing::warn!("indexing for search stopped: {e}");
                return;
            }
        }
    }
}

#[frb(init)]
pub fn init_app() {
    // Before any TLS use: rustls panics without a process default when both of
    // its backends are compiled in (they are: ring and aws-lc-rs).
    #[cfg(not(target_family = "wasm"))]
    atomic_lib::client::install_default_crypto_provider();
    // Not `setup_default_user_utils`: that forwards the `log` crate to logcat
    // at Trace (rustls, reqwest and iroh wrote ~800 formatted lines per app
    // start) and sets RUST_BACKTRACE=1, which also makes every `anyhow` error
    // capture and print a stack (iroh makes them in its retry loops). Panics
    // keep their backtrace; library errors do not capture one.
    #[cfg(not(target_family = "wasm"))]
    if std::env::var_os("RUST_LIB_BACKTRACE").is_none() {
        std::env::set_var("RUST_LIB_BACKTRACE", "0");
    }
    flutter_rust_bridge::setup_backtrace();
    flutter_rust_bridge::setup_log_to_console(log::LevelFilter::Warn);

    // Initialize tracing → logcat on Android, stderr elsewhere. Loro logs
    // every encoded block at info.
    #[cfg(target_os = "android")]
    {
        use tracing_subscriber::layer::SubscriberExt;
        use tracing_subscriber::util::SubscriberInitExt;
        let _ = tracing_subscriber::registry()
            .with(tracing_android::layer("atomic").ok())
            .with(tracing_subscriber::filter::EnvFilter::new(
                "info,loro_internal=warn,swarm_discovery=error",
            ))
            .try_init();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_ansi(false)
            .try_init();
    }
}

/// What this build is, for the "This device" card: `{"version": …, "os": …,
/// "arch": …}` (the library's version and the platform it was built for).
#[frb(sync)]
pub fn device_info() -> String {
    serde_json::json!({
        "version": atomic_lib::VERSION,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
    })
    .to_string()
}

/// How much of the person's data this device holds: `{disk_bytes?, resources,
/// loro_bytes, blob_bytes, drives: [{subject, name, resources, bytes, …}]}`,
/// biggest drive first. Walks the drives' resources, so it runs on the async
/// pool, never the UI thread; the caller caches it.
pub async fn store_stats() -> Result<String, String> {
    let dir = state::store_dir();
    let stats = atomic_lib::host::store_stats::store_stats(db()?, dir.as_deref())
        .await
        .map_err(err)?;
    Ok(stats.to_string())
}
