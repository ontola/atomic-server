//! Server sync: websocket, resume, connectivity, followed drives, events.

use super::*;
use crate::api::node::{PeerSyncOutcome, PeersSyncOutcome};
use atomic_lib::sync::{first_transfer, peer};

// ── 6b. WebSocket sync (server-backed, same as browser) ─────────────────────

/// Open a WebSocket sync session to an Atomic Server. Authenticates, SUBs the active drive,
/// and applies incoming UPDATE / QUERY_UPDATE / COMMIT frames to the local DB.
/// `chosen`: the person, or their account, named this server for the active
/// drive, so it may replace the server that drive has. An error can also mean
/// that the session is open but the server does not serve the active drive.
pub async fn open_ws_sync(server_url: String, chosen: bool) -> Result<(), String> {
    ws_sync::open_ws_sync(&server_url, chosen).await
}

/// The person removed this server: edits stop waiting for it.
pub fn forget_server(server_url: String) -> Result<(), String> {
    let store = db()?;
    atomic_lib::sync::outbox::Outbox::forget_server(
        store.as_ref(),
        &ws_sync::canonical_origin(&server_url),
    )
    .map_err(err)?;
    crate::api::browser_sync::server_changed(store.as_ref());
    Ok(())
}

/// The server the edits of `drive` go to, for the signed-in account. Null when
/// none is recorded.
#[frb(sync)]
pub fn drive_server(drive: String) -> Result<Option<String>, String> {
    atomic_lib::sync::outbox::Outbox::drive_server(db()?.as_ref(), &drive).map_err(err)
}

/// The drives on this device whose server is `server_url`, for the signed-in
/// account.
#[frb(sync)]
pub fn drives_on_server(server_url: String) -> Result<Vec<String>, String> {
    let store = db()?;
    let origin = ws_sync::canonical_origin(&server_url);
    let drives = atomic_lib::sync::outbox::Outbox::drives_on(store.as_ref(), &origin)
        .map_err(err)?;
    Ok(drives.into_iter().filter(|d| store.has_resource_locally(d)).collect())
}

/// Close the WebSocket sync session.
pub async fn close_ws_sync() -> Result<(), String> {
    ws_sync::close_ws_sync().await;
    Ok(())
}

/// A number for one background run, for [`resume_app_session`] and
/// [`close_sync_run`].
#[frb(sync)]
pub fn new_sync_run() -> u32 {
    static LAST: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    LAST.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Close the session that the background run `run` opened. Does nothing when
/// the app had a session before it, or took it over in the meantime.
pub async fn close_sync_run(run: u32) -> Result<(), String> {
    state::default_store()?.sync.close_run(run);
    Ok(())
}

/// Push the active drive to a server, so it is hosted there as well as here.
///
/// [`open_ws_sync`] fetches a drive this device lacks, and pushes commits made
/// from now on — but a drive made here before any server was connected has
/// never been offered to one. This offers it: the same replication
/// `/replicate-drive` runs, signed as this device's agent, which is the drive's
/// owner and so may write it at the remote.
///
/// This is the only way a workspace made on this device reaches a browser: a
/// browser is not a peer and cannot be paired with — it reads from a server.
///
/// Returns the number of resources pushed.
pub async fn sync_drive_to_server(server_url: String) -> Result<i32, String> {
    use atomic_lib::sync::replicate::{replicate_drive_to_remote, ReplicateAuth};

    let store = db()?;
    let drive = store.get_active_drive().ok_or("No active drive")?;
    let agent = store.get_default_agent().map_err(err)?;
    let ws_url = ws_sync::server_origin_to_ws_url(&server_url)?;

    tracing::info!(
        "[sync_drive_to_server] pushing {} to {ws_url}",
        &drive[..drive.len().min(20)]
    );

    let outcome = replicate_drive_to_remote(
        store.as_ref(),
        &drive,
        &ws_url,
        // Export as the owner: the drive's own agent, whose key this device
        // holds. Anything they can read is theirs to take with them.
        &atomic_lib::agents::ForAgent::AgentSubject(agent.subject.clone()),
        ReplicateAuth::Agent(Box::new(agent.clone())),
    )
    .await
    .map_err(|e: atomic_lib::AtomicError| {
        tracing::error!("[sync_drive_to_server] failed: {e}");
        e.to_string()
    })?;

    // `in_sync` is the receiver's drive hash matching ours on a second probe.
    // Without it the push was acked but dropped — silently, for lack of write
    // rights — and reporting a count would be reporting a lie.
    if !outcome.in_sync {
        return Err(
            "The server accepted the workspace but does not have it. It may not \
             allow this account to write there."
                .into(),
        );
    }

    // Only the explicit, verified whole-drive transfer changes an existing
    // outbox destination. Pin the account that authorised this transfer.
    let origin = ws_sync::canonical_origin(&server_url);
    let account = store.with_own_agent(Some(agent.clone()));
    atomic_lib::sync::outbox::Outbox::confirm_server(&account, &drive, &origin, true)
        .await.map_err(err)?;
    crate::api::browser_sync::server_changed(&account);
    if store.get_default_agent().is_ok_and(|current| current.subject == agent.subject) {
        let session = &state::default_store()?.sync;
        if session.is_open()
            && session
                .origin()
                .is_some_and(|o| ws_sync::canonical_origin(&o) == origin)
        {
            if let Err(e) = session.follow_drive(store.as_ref(), &drive).await {
                tracing::warn!("[sync_drive_to_server] follow failed: {e}");
            }
        }
    }

    tracing::info!(
        "[sync_drive_to_server] pushed {} resources, {} blobs",
        outcome.pushed,
        outcome.blobs_served
    );

    Ok(outcome.pushed as i32)
}

/// Restore agent + drive on app start. Opens WS sync, fetches drive from server when missing,
/// then falls back to Iroh discover / known peers (previous "auto pair on boot" behaviour).
/// Returns `"ok"` or `"needs_sync"`.
///
/// `run`: for a background run ([`new_sync_run`]). It then does nothing and
/// returns `"in_foreground"` when the app is in the foreground, which has, or
/// is about to open, a session of its own.
pub async fn resume_app_session(
    server_url: String,
    secret: String,
    drive_hint: Option<String>,
    run: Option<u32>,
) -> Result<String, String> {
    let store = db()?;
    let session = &state::default_store()?.sync;
    if let Some(run) = run {
        // Not after it ended the session.
        atomic_lib::agents::Agent::from_secret(&secret).map_err(err)?;
        if !session.begin_run(run, is_app_in_foreground) {
            return Ok("in_foreground".into());
        }
    } else {
        session.before_sign_in(&secret).map_err(err)?;
    }
    if !resume_session_on(store.as_ref(), &server_url, &secret, drive_hint, run).await? {
        return Ok("needs_sync".into());
    }
    // Iroh comes up in the background: binding and waiting for the relay
    // (up to 10 s offline) must not hold the home back. Everything that
    // needs the peer calls `start_peer` itself, which waits for this one.
    tokio::spawn(async move {
        let _ = ensure_sync_connectivity(store.as_ref()).await;
    });
    if let Some(home) = store.get_active_drive() {
        tokio::spawn(follow_listed_drives(home));
    }
    Ok("ok".into())
}

/// The part of [`resume_app_session`] that decides: signs `store` in with
/// `secret`, picks the drive to work on, connects to the server and says
/// whether that drive is here. Starts nothing in the background, so tests can
/// run it on a store of their own (the server session is the default
/// store's, so a test passes no server, or a localhost one, which is skipped).
pub(crate) async fn resume_session_on(
    store: &atomic_lib::Db,
    server_url: &str,
    secret: &str,
    drive_hint: Option<String>,
    run: Option<u32>,
) -> Result<bool, String> {
    store.load_agent_from_secret(secret).await.map_err(err)?;

    match drive_hint.filter(|s| !s.is_empty()) {
        Some(drive) => {
            let _ = store.set_active_drive(&drive);
        }
        // A secret holds an identity and nothing else — but the one drive that
        // follows from the key alone is the agent's personal drive. Work on
        // that, not on whatever the previous agent left active; the sync
        // screen then finds where it is hosted.
        None => {
            if let Ok(home) = store.private_drive_subject() {
                let _ = store.set_active_drive(&home);
            }
        }
    }

    let origin = resume_origin(store, server_url);
    let origin = origin.trim();
    if !origin.is_empty() && !is_unreachable_hub_url(origin) {
        // Bounded: a server that does not answer (offline, a captive portal)
        // held sign-in and every cold start until the OS gave up on the TCP
        // connect, a minute or more, on a spinner.
        match tokio::time::timeout(
            RESUME_WS_TIMEOUT,
            state::default_store()?.open_session(origin, false, run),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(e)) => tracing::warn!("[resume] WS sync failed: {e}"),
            Err(_) => tracing::warn!(
                "[resume] WS sync to {origin} gave no answer in {}s; going on without it",
                RESUME_WS_TIMEOUT.as_secs()
            ),
        }
    } else if !origin.is_empty() {
        tracing::info!(
            "[resume] skipping WS hub at {origin} (localhost is not reachable from devices)"
        );
    }

    if let Ok(default) = state::default_store() {
        default.sync.note_undelivered(store).await;
    }

    // Fast on purpose. If a reachable server already has the drive, the WS
    // sync above brought it — bring the Iroh endpoint up for live sync and
    // answer "ok". If it does not, answer "needs_sync" immediately.
    //
    // What it must NOT do is run Iroh discovery to look for the drive: pkarr
    // resolve and a peer-sync attempt time out in tens of seconds, and a fresh
    // sign-in — about to pair by QR — can succeed at neither yet. Blocking the
    // sign-in on that is the long wait before "sync your drive" appears, and it
    // was run twice: here, and again when that screen calls back in. Discovery
    // now lives only on the needs-sync screen (`sync_connectivity_now`), where
    // there is a loading state for it, not a spinning button.
    Ok(drive_resource_exists(store).await)
}

/// The server to resume on: the active drive's own. `saved` is the last one that
/// was connected, which can be the server of another drive.
pub(crate) fn resume_origin(store: &atomic_lib::Db, saved: &str) -> String {
    store
        .get_active_drive()
        .and_then(|drive| atomic_lib::sync::outbox::Outbox::drive_server(store, &drive).ok()?)
        .unwrap_or_else(|| saved.to_string())
}

pub(crate) async fn drive_resource_exists(store: &atomic_lib::Db) -> bool {
    let Some(drive) = store.get_active_drive() else {
        return false;
    };
    let subject = atomic_lib::Subject::from_raw(&drive, store.get_base_domain().as_deref());
    store.has_stored_resource(&subject)
}

/// How long a cold start or sign-in waits for the session's server.
pub(crate) const RESUME_WS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Connecting to a verified home server: the WS handshake, auth and the drive.
pub(crate) const HOME_SERVER_CONNECT_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(20);

pub(crate) const PEER_SYNC_ATTEMPT_TIMEOUT: std::time::Duration =
    std::time::Duration::from_secs(22);

pub(crate) const PKARR_RESOLVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(12);

/// How many of the NodeIDs a drive's pkarr record names are dialled at once.
pub(crate) const PKARR_PEERS_TO_TRY: usize = 4;

pub(crate) fn short_id(node_id: &str) -> &str {
    &node_id[..node_id.len().min(12)]
}

/// The one-line, non-technical summary of a failed sync attempt.
pub(crate) fn failure_summary(peers_failed: bool, lookup_failed: bool) -> &'static str {
    if peers_failed {
        "No other device answered. Open the app on a device that has your drive and keep it on the same network."
    } else if lookup_failed {
        "Could not look for your devices. Check your internet connection and try again."
    } else {
        "Could not reach your other devices."
    }
}

/// The report's message when the lookup worked and named no other device.
/// The app keeps it quiet (no toast): it is the normal state of a new account.
pub(crate) const NO_OTHER_DEVICE_YET: &str =
    "No other device found yet. Open the app on another device signed in with this account, or pair with QR.";

#[derive(serde::Serialize, serde::Deserialize)]
pub struct SyncConnectivityReport {
    pub imported: i32,
    pub live_peers: u32,
    pub message: String,
    /// The server the drive was found on through pkarr, when it was.
    #[serde(default)]
    pub server: Option<String>,
    /// The raw lines behind a failure `message`, one per device or lookup that
    /// failed (technical, for a collapsible "Details"). `message` starts with
    /// a short summary line; these lines also follow it, newline separated.
    #[serde(default)]
    pub details: Vec<String>,
    /// `no_peers_answered`, `lookup_failed`, or null when nothing failed.
    #[serde(default)]
    pub kind: Option<String>,
}

/// Whether only the person's own devices, and the ones they paired, may supply
/// `drive` while it is not on this device. For somebody who did not want the
/// server that the public record of the drive names: the record names the
/// devices of that server as well, without saying whose they are.
#[frb(sync)]
pub fn only_from_own_devices(drive: String, only: bool) -> Result<(), String> {
    atomic_lib::sync::first_transfer::only_from_own(db()?.as_ref(), &drive, only).map_err(err)
}

/// The servers that the person said "Not now" to, all of them. While a drive is
/// not on this device and its public record names one of these, it only comes
/// from the person's own devices and the ones they paired.
#[frb(sync)]
pub fn set_declined_servers(servers: Vec<String>) -> Result<(), String> {
    let mut origins: Vec<_> = servers
        .iter()
        .filter_map(|server| atomic_lib::discovery::public_https_origin(server))
        .collect();
    origins.sort();
    first_transfer::set_declined_servers(db()?.as_ref(), &origins).map_err(err)?;
    look_for_missing_again();
    Ok(())
}

/// Start Iroh, sync known peers (then pkarr). Returns JSON [`SyncConnectivityReport`].
pub async fn sync_connectivity_now() -> Result<String, String> {
    serde_json::to_string(&sync_now_report().await?).map_err(|e| e.to_string())
}

pub(crate) async fn sync_now_report() -> Result<SyncConnectivityReport, String> {
    let store = db()?;
    // The user asked: every known device is tried again.
    atomic_lib::sync::dial_gate::reset_unreachable_peers();
    let _busy = busy(Kind::Sync);
    let report = tokio::time::timeout(
        std::time::Duration::from_secs(50),
        sync_connectivity_inner(store.as_ref()),
    )
    .await
    .map_err(|_| {
        "Sync timed out. Check Wi‑Fi, keep the other device open, or pair with QR.".to_string()
    })
    .and_then(|r| r)
    .inspect_err(|e| activity_status::record_devices_error(e.clone()))?;
    if report.live_peers > 0 || report.imported > 0 {
        activity_status::record_ok();
    } else if !report.message.starts_with("No other device found yet") {
        activity_status::record_devices_error(
            report.message.lines().next().unwrap_or("Sync failed"),
        );
    }
    Ok(report)
}

pub(crate) async fn sync_connectivity_inner(
    store: &atomic_lib::Db,
) -> Result<SyncConnectivityReport, String> {
    ensure_sync_connectivity(store).await?;
    let drive = store.get_active_drive().ok_or("No active drive")?;

    // Known (paired) peers and the pkarr lookup run at the same time, and
    // the known peers are dialled at once: one after the other, a few gone
    // devices at 22 s each held the "Looking for your devices" screen for
    // minutes.
    let known_ids = live_and_paired_ids(store, &drive);
    let (known, announced) = tokio::join!(
        sync_peers(store, &drive, &known_ids),
        pkarr_peers(store, &drive),
    );

    let mut imported = known.imported as i32;
    let mut errors = known.failures;
    let mut peers_failed = !errors.is_empty();
    let mut lookup_failed = false;
    match announced {
        PkarrOutcome::NoneAnnounced => {}
        PkarrOutcome::Synced(count) => imported += count as i32,
        PkarrOutcome::NoneAnswered(lines) => {
            peers_failed = true;
            errors.extend(lines);
        }
        PkarrOutcome::LookupFailed(line) => {
            lookup_failed = true;
            errors.push(line);
        }
    }

    if drive_resource_exists(store).await {
        tokio::spawn(follow_listed_drives(drive.clone()));
    }

    let live_ids = peer::live_peer_ids_for_drive(store, &drive);
    let live = live_ids.len().max(browser_sync::linked_to(store, &drive)) as u32;
    let live_names: Vec<_> = peer::get_known_peers(store)
        .into_iter()
        .filter(|p| live_ids.contains(&peer::normalize_node_id(&p.node_id)))
        .map(|p| if p.name.is_empty() {
            format!("{}…", &p.node_id[..p.node_id.len().min(8)])
        } else {
            p.name
        })
        .collect();
    let message = if live > 0 {
        if live_names.is_empty() {
            format!(
                "Connected to {live} device{}",
                if live == 1 { "" } else { "s" }
            )
        } else {
            format!("Connected to {}", live_names.join(", "))
        }
    } else if imported > 0 {
        "Synced data but no live connection — try again".to_string()
    } else if errors.is_empty() {
        // Said only when the lookup worked and named nobody else; the search
        // loop keeps looking (`peer_search_status`).
        NO_OTHER_DEVICE_YET.to_string()
    } else {
        // A short summary, then the raw lines (also in `details`).
        let summary = failure_summary(peers_failed, lookup_failed);
        format!("{summary}\n{}", errors.join("\n"))
    };
    let failed = live == 0 && imported == 0 && !errors.is_empty();
    let kind = failed.then(|| {
        if peers_failed {
            "no_peers_answered"
        } else {
            "lookup_failed"
        }
        .to_string()
    });

    Ok(SyncConnectivityReport {
        imported,
        live_peers: live,
        message,
        server: None,
        details: if failed { errors } else { Vec::new() },
        kind,
    })
}

/// An explicit dial replaces the live connection. Background sync reuses it.
pub(crate) async fn sync_one(store: &Db, drive: &str, id: &str) -> Result<PeerSyncOutcome, String> {
    let outcome = peer::sync_drive_with_peer_outcome(id, drive, store).await.map_err(err)?;
    Ok(PeerSyncOutcome {
        imported: outcome.count as u32,
        pushed: outcome.pushed as u32,
        in_sync: outcome.in_sync,
        peer_name: outcome.peer_name,
    })
}

/// Dials every device in `ids`. The app picked them, so this pairs none of them
/// for `drive`; [`sync_one`] does.
pub(crate) async fn sync_peers(store: &Db, drive: &str, ids: &[String]) -> PeersSyncOutcome {
    let results = dial_all(ids, PEER_SYNC_ATTEMPT_TIMEOUT, |id| async move {
        peer::sync_drive_with_peer_if_needed(&id, drive, store)
            .await
            .map_err(|e| e.to_string())
    })
    .await;
    let mut outcome = PeersSyncOutcome { imported: 0, answered: 0, failures: vec![] };
    for (id, result) in results {
        match result {
            Ok(count) => {
                tracing::info!("[sync_now] peer {id}: {count} resources");
                outcome.imported += count as u32;
                outcome.answered += 1;
            }
            Err(e) => {
                tracing::warn!("[sync_now] peer {id} failed: {e}");
                outcome.failures.push(format!("{}: {e}", short_id(&id)));
            }
        }
    }
    outcome
}

/// Dials every node at once, each bounded by `per_attempt`, and returns each
/// one's result (a timeout as `Err("timed out after Ns")`), in input order.
pub(crate) async fn dial_all<F, Fut, T>(
    node_ids: &[String],
    per_attempt: std::time::Duration,
    dial: F,
) -> Vec<(String, Result<T, String>)>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let attempts = node_ids.iter().map(|id| {
        let attempt = dial(id.clone());
        async move {
            let result = tokio::time::timeout(per_attempt, attempt)
                .await
                .unwrap_or_else(|_| Err(format!("timed out after {}s", per_attempt.as_secs())));
            (id.clone(), result)
        }
    });
    futures::future::join_all(attempts).await
}

/// What the drive's pkarr record led to.
pub(crate) enum PkarrOutcome {
    /// The lookup worked and named no other device: nothing to report.
    NoneAnnounced,
    Synced(u64),
    /// Devices were named and none answered: the lines for "Details".
    NoneAnswered(Vec<String>),
    LookupFailed(String),
}

/// Looks the drive up in pkarr and dials up to [`PKARR_PEERS_TO_TRY`] of the
/// devices it names at once; the first that answers wins. The record also
/// names replicas that are gone (an uninstalled app, an old laptop), and live
/// ones are skipped (`sync_drive_with_peer_if_needed`). The search loop keeps
/// looking after this; it is woken, too.
pub(crate) async fn pkarr_peers(store: &atomic_lib::Db, drive: &str) -> PkarrOutcome {
    // The user is waiting on this (the needs-sync screen, pairing): no kept
    // answer.
    peer_search::search_again_now();
    let lookup = tokio::time::timeout(PKARR_RESOLVE_TIMEOUT, async {
        let my_node_id = peer::get_node_id()
            .ok_or("Peer not started")?
            .to_string();
        // The background search also looks up the personal drive. Its peers
        // are candidates for that drive only.
        let record = directory::resolve_record(drive, directory::DEFAULT_TTL, true).await?;
        Ok::<_, String>(directory::others(&record, Some(&my_node_id)))
    })
    .await;
    let node_ids = match lookup {
        Ok(Ok(ids)) if ids.is_empty() => return PkarrOutcome::NoneAnnounced,
        Ok(Ok(ids)) => ids,
        Ok(Err(e)) => {
            return PkarrOutcome::LookupFailed(format!("Could not look for devices: {e}"))
        }
        Err(_) => {
            return PkarrOutcome::LookupFailed(
                "Could not look for devices: the directory (pkarr) timed out".into(),
            )
        }
    };
    let tried = node_ids.len().min(PKARR_PEERS_TO_TRY);
    let attempts = node_ids.iter().take(PKARR_PEERS_TO_TRY).map(|node_id| {
        Box::pin(async move {
            tokio::time::timeout(
                PEER_SYNC_ATTEMPT_TIMEOUT,
                peer::sync_drive_with_peer_if_needed(node_id, drive, store),
            )
            .await
            .map_err(|_| format!("{}: timed out", short_id(node_id)))?
            .map_err(|e| format!("{}: {e}", short_id(node_id)))
        })
    });
    // The first that answers wins; the failures before it are only kept when
    // none does.
    let mut pending: futures::stream::FuturesUnordered<_> = attempts.collect();
    let mut failures: Vec<String> = Vec::new();
    while let Some(result) = futures::StreamExt::next(&mut pending).await {
        match result {
            Ok(count) => return PkarrOutcome::Synced(count as u64),
            Err(e) => failures.push(e),
        }
    }
    let mut lines = vec![format!(
        "{tried} device{} announced your drive; none answered",
        if tried == 1 { "" } else { "s" }
    )];
    lines.extend(failures);
    PkarrOutcome::NoneAnswered(lines)
}

/// The https origins the drive's pkarr record names. The record is public and
/// anyone may add to it, so none of them is trusted yet: the host fetches each
/// one's `/genesis` and asks [`genesis_answer_verifies`]. (The fetch is the
/// host's, not Rust's: the platform's own HTTPS stack is the one that is known
/// to trust the device's certificates.)
pub async fn resolve_drive_origins(drive: String) -> Result<Vec<String>, String> {
    let record = tokio::time::timeout(
        PKARR_RESOLVE_TIMEOUT,
        directory::resolve_record(&drive, directory::DEFAULT_TTL, false),
    )
    .await
    .map_err(|_| "Server lookup timed out (pkarr)".to_string())??;
    tracing::info!(
        "[home] {drive} names {} origins {:?}",
        record.http_origins.len(),
        record.http_origins
    );
    Ok(record.http_origins)
}

/// Whether `body`, the answer of `GET /genesis?subject=<drive>`, is the drive's
/// own genesis certificate and verifies against the DID.
#[frb(sync)]
pub fn genesis_answer_verifies(body: String, drive: String) -> bool {
    atomic_lib::discovery::genesis_body_verifies(&body, &drive)
}

/// Connect to the server that hosts the active drive: fetches the drive and
/// follows its commits over WS, then, in the background, follows the drives the
/// personal drive lists. Call it only for an origin whose genesis verified, or
/// that the person's account named (`chosen`).
pub async fn connect_home_server(origin: String, chosen: bool) -> Result<(), String> {
    let store = db()?;
    tokio::time::timeout(
        HOME_SERVER_CONNECT_TIMEOUT,
        ws_sync::open_ws_sync(&origin, chosen),
    )
    .await
    .map_err(|_| {
        format!(
            "{origin} did not answer in {}s",
            HOME_SERVER_CONNECT_TIMEOUT.as_secs()
        )
    })??;
    if store.get_active_drive().is_none() {
        return Err("No active drive".into());
    }
    if !drive_resource_exists(store.as_ref()).await {
        return Err(format!("{origin} did not send the drive"));
    }
    Ok(())
}

/// Automatic sync is bidirectional. Only offer the requested drive to the
/// person's own devices, a device that was paired for it, and one paired
/// before pairings said for which drives.
pub(crate) fn live_and_paired_ids(store: &Db, drive: &str) -> Vec<String> {
    let mut ids = peer::live_peer_ids_for_drive(store, drive);
    for paired in peer::get_known_peers(store) {
        if paired.syncs_drive(store, drive) {
            let id = peer::normalize_node_id(&paired.node_id);
            if !id.is_empty() && !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    ids
}

/// Keep the first spelling, with the home drive first. A locator and
/// either scheme may refer to the same drive.
fn unique_drives(home: &str, listed: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    std::iter::once(home.to_owned())
        .chain(listed)
        .filter(|s| seen.insert(drive_key(s)))
        .collect()
}

async fn listed_drives(store: &Db, home: &str) -> Result<Vec<String>, String> {
    let drives = store.list_drives().await.map_err(err)?;
    Ok(unique_drives(home, drives.into_iter().map(|d| d.subject)))
}

/// The drives of the person that this device does not hold yet, or only partly
/// (a first transfer that was cut off), in the order to fetch them: the
/// personal (private) drive first, because it is the list of all the others, then the drives the lists name. Without the personal
/// drive here `list_drives` names only the drive in use, so a sign-in that
/// opened another drive (the account's handback names the one the browser
/// had open) showed that one drive and nothing else. `home` (the drive in
/// use) and legacy `https://` drives are left out.
pub(crate) async fn drives_to_fetch(store: &Db, home: &str) -> Result<Vec<String>, String> {
    let drives = store.list_drives().await.map_err(err)?;
    let mut seen = std::collections::HashSet::new();
    seen.insert(drive_key(home));
    let mut wanted = Vec::new();
    if let Ok(personal) = store.private_drive_subject() {
        if seen.insert(drive_key(&personal)) && !arrived(store, &personal) {
            wanted.push(personal);
        }
    }
    wanted.extend(
        drives
            .into_iter()
            // A legacy `https://` drive lives on its own server, which neither
            // the connected node nor a peer serves: asking each of them for
            // every such drive was hundreds of dials at start-up, all refused.
            .filter(|d| !d.subject.starts_with("http://") && !d.subject.starts_with("https://"))
            // An app that works in one drive does not copy the others.
            .filter(|d| store.keeps_drive(&d.subject))
            .filter(|d| seen.insert(drive_key(&d.subject)) && !arrived(store, &d.subject))
            .map(|d| d.subject),
    );
    Ok(wanted)
}

/// Whether `drive` is here as its other devices have it: all of it, and for the
/// private drive not only one that was made here.
fn arrived(store: &Db, drive: &str) -> bool {
    let is_private = store.private_drive_subject().is_ok_and(|home| same_drive(&home, drive));
    let is_here = if is_private {
        store.holds_private_drive(drive)
    } else {
        store.has_resource_locally(drive)
    };
    is_here && !first_transfer::is_unfinished(store, drive)
}

/// Tell the status which of the `missing` drives are not here at all.
fn show_missing(store: &Db, missing: &[String]) {
    let absent = missing.iter().filter(|d| !store.has_resource_locally(d));
    atomic_lib::host::drive_sync::set_missing(absent.cloned().collect());
}

/// A drive subject without its scheme and query: one key for both spellings.
fn drive_key(s: &str) -> String {
    s.trim_start_matches("did:ad:")
        .trim_start_matches("atomic:")
        .split('?')
        .next()
        .unwrap_or("")
        .to_string()
}

pub(crate) fn same_drive(a: &str, b: &str) -> bool {
    drive_key(a) == drive_key(b)
}

/// The drives of the person that this device does not hold yet
/// ([`drives_to_fetch`]): fetched from the server the session is on, or else
/// from a live paired device or pkarr's nodes. The personal drive goes first
/// and alone, since what it lists is only known once it is here. Each drive
/// is tried once per run and a drive nobody here has is skipped, not an
/// error. The drives held already are caught up before that: a listed drive
/// whose devices are all off takes longer to give up on than a background run
/// of the app lasts. One run at a time, in the background; dropping the task
/// also releases the guard.
pub(crate) async fn follow_listed_drives(home: String) {
    static RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let Ok(_run) = RUN.try_lock() else { return };
    let _busy = busy(Kind::Drives);
    let Ok(handle) = state::default_store() else { return };
    let store = handle.db.as_ref();
    let mut caught_up = std::collections::HashSet::new();
    catch_up_held_drives(handle, &home, &mut caught_up).await;
    publish_encryption_keys(store).await;
    let mut wanted = match drives_to_fetch(store, &home).await {
        Ok(drives) => drives,
        Err(e) => {
            tracing::warn!("[home] cannot list drives: {e}");
            return;
        }
    };
    let dead_peers = std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashSet::new()));
    let personal = store.private_drive_subject().ok();
    if let Some(personal) = personal.filter(|p| wanted.first() == Some(p)) {
        let got = fetch_other_drive(handle, personal.clone(), dead_peers.clone()).await;
        tracing::info!(
            "[home] personal drive {}",
            if got { "fetched" } else { "not available here" }
        );
        // What the personal drive lists is known now, and it can take the
        // drives that waited for it.
        if let Err(e) = store.list_waiting_drives().await {
            tracing::warn!("[home] cannot list the waiting drives: {e}");
        }
        wanted = drives_to_fetch(store, &home)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|d| !same_drive(d, &personal))
            .collect();
    }
    tracing::info!("[home] fetching {} other drives", wanted.len());
    let mut followed = 0;
    // A few at a time: each one is a round trip or a dial.
    for chunk in wanted.chunks(OTHER_DRIVES_PARALLEL) {
        let mut tasks = tokio::task::JoinSet::new();
        for (i, drive) in chunk.iter().enumerate() {
            if i > 0 {
                // Not a burst of relay requests: one every so often.
                tokio::time::sleep(OTHER_DRIVES_STAGGER).await;
            }
            tasks.spawn(fetch_other_drive(handle, drive.clone(), dead_peers.clone()));
        }
        while let Some(done) = tasks.join_next().await {
            if matches!(done, Ok(true)) {
                followed += 1;
            }
        }
    }
    tracing::info!(
        "[home] other drives: {followed} followed, {} not available here",
        wanted.len() - followed
    );
    if wanted.iter().any(|d| first_transfer::is_cut_off(store, d)) {
        retry_missing_soon();
    }
    // Fetching the private drive may have revealed more drives.
    catch_up_held_drives(handle, &home, &mut caught_up).await;
}

/// Lets others send this person direct messages.
async fn publish_encryption_keys(store: &Db) {
    let Some(origin) = state::connected_server() else { return };
    match atomic_lib::host::own_profile::publish_encryption_keys(store, &origin).await {
        Ok(true) => tracing::info!("[profile] published the encryption keys"),
        Ok(false) => {}
        Err(e) => tracing::warn!("[profile] cannot publish the encryption keys: {e}"),
    }
}

/// Follow every listed drive this device holds and request its history, one
/// drive at a time: a SUB brings future changes only. Leaves out those in
/// `done`, and adds the ones it asked for.
async fn catch_up_held_drives(
    handle: &crate::api::resources::AtomicStore,
    home: &str,
    done: &mut std::collections::HashSet<String>,
) {
    let store = handle.db.as_ref();
    let Ok(subjects) = listed_drives(store, home).await else { return };
    for subject in subjects {
        if store.has_resource_locally(&subject) && done.insert(drive_key(&subject)) {
            if let Err(e) = handle.sync.follow_and_catch_up(store, &subject).await {
                tracing::debug!("[home] catch-up skipped for {subject}: {e}");
            }
        }
    }
}

/// When the missing drives were last looked for in the background, and how
/// many were missing then.
static LAST_MISSING_CHECK: std::sync::Mutex<Option<(std::time::Instant, usize)>> =
    std::sync::Mutex::new(None);

/// Looked for again at most this often while the same number is missing: a
/// listed drive that no device here holds is not dialled for every round.
pub(crate) const MISSING_DRIVES_RETRY: std::time::Duration = std::time::Duration::from_secs(900);

/// The private drive of this store's agent may have arrived or changed: give
/// it the drives that waited for it, and fetch the ones it lists.
pub(crate) async fn private_drive_changed(store: atomic_lib::Db) {
    if let Err(e) = store.list_waiting_drives().await {
        tracing::debug!("[home] cannot list the waiting drives: {e}");
    }
    follow_listed_drives_if_missing(store).await;
}

/// Someone just signed in: the search skips a device that is connected
/// already, for another drive, so it is asked for this account's drives here.
pub(crate) fn find_missing_drives_now(store: &Db) {
    if peer::get_node_id().is_some() && serves_peers(store) {
        look_for_missing_again();
        tokio::spawn(private_drive_changed(store.clone()));
    }
}

/// [`follow_listed_drives`] for drives that turn out to be missing after
/// sign-in: the private drive itself while another drive is in use, and the
/// drives it lists once it arrived from a paired device. Runs when the set of
/// missing drives changed, and again for the same set only after
/// [`MISSING_DRIVES_RETRY`].
///
/// `store` is the store the peer serves: an app that opened its store as a
/// handle has no default store, and its missing drives can only
/// come from the paired devices.
pub(crate) async fn follow_listed_drives_if_missing(store: atomic_lib::Db) {
    let is_default = db().is_ok_and(|d| std::sync::Arc::ptr_eq(&d.kv, &store.kv));
    let private = store.private_drive_subject().ok();
    // The drive in use is not one of the missing ones, unless it is not here.
    let home = store
        .get_active_drive()
        .filter(|d| store.has_resource_locally(d))
        .or_else(|| private.clone().filter(|d| store.holds_private_drive(d)));
    let Some(home) = home else {
        let missing = drives_to_fetch(&store, "").await.unwrap_or_default();
        show_missing(&store, &missing);
        log_check_once(format!(
            "[home] check: no drive here yet (active {:?}, private {private:?})",
            store.get_active_drive(),
        ));
        return;
    };
    let missing = match drives_to_fetch(&store, &home).await {
        Ok(drives) => drives,
        Err(e) => {
            log_check_once(format!("[home] cannot list drives: {e}"));
            return;
        }
    };
    show_missing(&store, &missing);
    log_check_once(format!("[home] check: home {home}, missing here: {missing:?}"));
    // Without a device to ask, the check stays due.
    let no_device = || missing.iter().all(|d| live_and_paired_ids(&store, d).is_empty());
    if !missing.is_empty() && !is_default && no_device() {
        return;
    }
    if !should_look_for_missing(missing.len(), std::time::Instant::now()) {
        return;
    }
    tracing::info!("[home] {} drives missing here, fetching them", missing.len());
    if is_default {
        follow_listed_drives(home).await;
    } else {
        fetch_missing_from_peers(&store, &home).await;
    }
}

/// Fetch the drives missing here from the connected and paired devices. The
/// list is read again after each drive: the private drive goes first, and
/// names others.
async fn fetch_missing_from_peers(store: &atomic_lib::Db, home: &str) {
    // Two runs at once would replace each other's links. The one under way
    // reads the list again anyway.
    static RUN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let Ok(_run) = RUN.try_lock() else { return };
    let mut unreachable: Vec<String> = Vec::new();
    let mut tried: Vec<String> = Vec::new();
    let mut followed = 0;
    loop {
        let missing = drives_to_fetch(store, home).await.unwrap_or_default();
        let Some(drive) = missing.into_iter().find(|d| !tried.contains(d)) else { break };
        tried.push(drive.clone());
        for node_id in &live_and_paired_ids(store, &drive) {
            if unreachable.contains(node_id) {
                continue;
            }
            let attempt = fetch_drive_from_peer(node_id, &drive, store).await;
            if !matches!(attempt, Ok(Ok(()))) {
                tracing::info!(
                    "[home] {drive} at {}: {attempt:?}",
                    &node_id[..node_id.len().min(12)]
                );
            }
            if attempt.is_err() {
                // Timed out: not asked again this run, but soon.
                unreachable.push(node_id.clone());
            }
            if matches!(attempt, Ok(Ok(()))) && arrived(store, &drive) {
                followed += 1;
                break;
            }
        }
    }
    tracing::info!(
        "[home] other drives: {followed} followed from paired devices, {} not available",
        tried.len() - followed
    );
    if !unreachable.is_empty() || tried.iter().any(|d| first_transfer::is_cut_off(store, d)) {
        retry_missing_soon();
    }
}

/// A device did not answer in time (asleep, or the link was being rebuilt), or
/// a transfer was cut off: look again in a minute rather than after
/// [`MISSING_DRIVES_RETRY`].
fn retry_missing_soon() {
    if let Ok(mut last) = LAST_MISSING_CHECK.lock() {
        if let Some((at, count)) = *last {
            let soon = MISSING_DRIVES_RETRY.saturating_sub(std::time::Duration::from_secs(60));
            *last = Some((at.checked_sub(soon).unwrap_or(at), count));
        }
    }
}

/// Log what the background check found, once per different finding (it runs
/// often).
fn log_check_once(line: String) {
    static LAST: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
    if let Ok(mut last) = LAST.lock() {
        if *last != line {
            tracing::info!("{line}");
            *last = line;
        }
    }
}

/// A device did not answer, or nothing moved any more.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Quiet;

/// How long a transfer may stand still. Longer than a dial: the other device
/// first compares all of the drive.
const TRANSFER_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Runs `transfer` for as long as it takes while it moves: it has `to_connect`
/// to get an answer, and from then on `idle` between one `last_moved` (ms since
/// the epoch) and the next.
pub(crate) async fn while_it_moves<T>(
    transfer: impl std::future::Future<Output = T>,
    to_connect: std::time::Duration,
    idle: std::time::Duration,
    last_moved: impl Fn() -> Option<i64>,
) -> Result<T, Quiet> {
    let started = atomic_lib::utils::now();
    let mut moved = None;
    let look_every = to_connect.min(idle) / 10;
    tokio::pin!(transfer);
    loop {
        tokio::select! {
            result = &mut transfer => return Ok(result),
            _ = tokio::time::sleep(look_every) => {
                moved = last_moved().or(moved);
                let (since, limit) = moved.map_or((started, to_connect), |at| (at, idle));
                if atomic_lib::utils::now() - since > limit.as_millis() as i64 {
                    return Err(Quiet);
                }
            }
        }
    }
}

/// Ask `node_id` for `drive`, a drive this device does not hold, or only partly.
/// The plain dial skips a link that follows the drive already, so that one is
/// replaced. Any other link stays until the dial succeeded: a device that does
/// not have this drive can still be asked for the next one.
async fn fetch_drive_from_peer(
    node_id: &str,
    drive: &str,
    store: &atomic_lib::Db,
) -> Result<atomic_lib::errors::AtomicResult<()>, Quiet> {
    let Some(endpoint) = peer::endpoint() else {
        return Ok(Err("Iroh peer not started".into()));
    };
    let follows = peer::follows_live(node_id, drive);
    let transfer = async {
        let dial =
            || peer::sync_drive_with_peer_automatically(&endpoint, node_id, drive, store, follows);
        let mut answer = dial().await;
        // Being dialled for another drive: this one is next.
        while answer.as_ref().is_err_and(|e| e.to_string().contains("already connecting")) {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            answer = dial().await;
        }
        answer.map(|_| ())
    };
    let node = peer::normalize_node_id(node_id);
    let answer = while_it_moves(
        transfer,
        PEER_SYNC_ATTEMPT_TIMEOUT,
        TRANSFER_IDLE_TIMEOUT,
        || atomic_lib::host::drive_sync::last_moved(drive, &node),
    )
    .await?;
    if answer.is_ok() && store.private_drive_subject().is_ok_and(|home| same_drive(&home, drive)) {
        // It may be the real one now, so its list can be written.
        if let Err(e) = store.list_waiting_drives().await {
            tracing::warn!("[home] cannot list the waiting drives: {e}");
        }
    }
    Ok(answer)
}

/// Look again on the next check, whatever was missing before: a peer just
/// connected, so a drive no one had may be there now.
pub(crate) fn look_for_missing_again() {
    if let Ok(mut last) = LAST_MISSING_CHECK.lock() {
        *last = None;
    }
}

/// Whether `missing` drives are worth a run now.
fn should_look_for_missing(missing: usize, now: std::time::Instant) -> bool {
    let Ok(mut last) = LAST_MISSING_CHECK.lock() else {
        return false;
    };
    if missing == 0 {
        *last = None;
        return false;
    }
    let due = match *last {
        Some((at, count)) => count != missing || now.duration_since(at) >= MISSING_DRIVES_RETRY,
        None => true,
    };
    if due {
        *last = Some((now, missing));
    }
    due
}

pub(crate) const OTHER_DRIVES_PARALLEL: usize = 4;

/// Between the starts of the drives of one batch.
pub(crate) const OTHER_DRIVES_STAGGER: std::time::Duration = std::time::Duration::from_millis(150);

/// One drive of the person that this device lacks, tried where it is most
/// likely to be: the server the session is connected to, then the paired
/// devices, then whatever pkarr says hosts this drive (its announced Iroh
/// nodes). A private drive that was made here has not arrived with that: the
/// devices are still asked for the one they have.
async fn fetch_other_drive(
    handle: &'static crate::api::resources::AtomicStore,
    drive: String,
    dead_peers: std::sync::Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
) -> bool {
    let store = handle.db.as_ref();

    // 1. The connected server.
    match handle.sync.follow_drive(store, &drive).await {
        // The catch-up at the end of the run brings what a transfer that was
        // cut off left out.
        Ok(()) if arrived(store, &drive) || first_transfer::is_unfinished(store, &drive) => {
            return true
        }
        Ok(()) => tracing::info!("[home] {drive}: the server did not send it"),
        Err(e) => tracing::info!("[home] {drive}: not on the connected server: {e}"),
    }

    // 2. Paired devices, then 3. pkarr's nodes for this drive.
    let mut candidates = live_and_paired_ids(store, &drive);
    let own = peer::get_node_id().map(|n| n.to_string());
    // In the background nothing asks the directory (the connected server and
    // the paired devices above still work).
    let lookup = if peer_search::PEER_SEARCH.is_paused() {
        Ok(Err("the app is in the background".to_string()))
    } else {
        tokio::time::timeout(
            PKARR_RESOLVE_TIMEOUT,
            directory::resolve_record(&drive, directory::DEFAULT_TTL, false),
        )
        .await
    };
    match lookup {
        Ok(Ok(record)) => {
            for node in record.node_ids {
                if own.as_deref() != Some(node.as_str()) && !candidates.contains(&node) {
                    candidates.push(node);
                }
            }
        }
        Ok(Err(e)) => tracing::info!("[home] {drive}: pkarr: {e}"),
        Err(_) => tracing::info!("[home] {drive}: pkarr timed out"),
    }
    if let Ok(dead) = dead_peers.lock() {
        candidates.retain(|id| !dead.contains(id));
    }
    for node_id in candidates.into_iter().take(6) {
        let attempt = fetch_drive_from_peer(&node_id, &drive, store).await;
        match attempt {
            Ok(Ok(())) if arrived(store, &drive) => return true,
            Ok(Ok(())) => {}
            // Did not answer: not dialled again for the next drive.
            Ok(Err(e)) if e.to_string().contains("timed out") => {
                if let Ok(mut dead) = dead_peers.lock() {
                    dead.insert(node_id);
                }
            }
            Ok(Err(e)) => tracing::info!(
                "[home] {drive} at {}: {e}",
                &node_id[..node_id.len().min(12)]
            ),
            Err(Quiet) => {
                if let Ok(mut dead) = dead_peers.lock() {
                    dead.insert(node_id);
                }
            }
        }
    }
    false
}

/// Block until a local DB event arrives. Returns JSON, or None on timeout.
///
/// One receiver for all polls, so what changes between two of them is told by
/// the next. When a sync outruns the reader the oldest are dropped, never the
/// last ones: the app always hears something after everything is in the store.
/// For one caller at a time (two would each get part of the events).
pub async fn poll_db_event(timeout_ms: u32) -> Result<Option<String>, String> {
    use tokio::sync::broadcast::{error::RecvError, Receiver};
    static EVENTS: tokio::sync::Mutex<Option<Receiver<atomic_lib::DbEvent>>> =
        tokio::sync::Mutex::const_new(None);
    let store = db()?;
    let mut events = EVENTS.lock().await;
    let rx = events.get_or_insert_with(|| store.subscribe_events());
    let timeout = std::time::Duration::from_millis(timeout_ms as u64);

    let event = tokio::time::timeout(timeout, async {
        loop {
            match rx.recv().await {
                Ok(e) => return Some(db_event_to_json(e)),
                Err(RecvError::Lagged(_)) => continue,
                Err(RecvError::Closed) => {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    *rx = store.subscribe_events();
                }
            }
        }
    })
    .await
    .ok()
    .flatten();

    Ok(event)
}

pub(crate) fn db_event_to_json(event: atomic_lib::DbEvent) -> String {
    use types::DbEventDto;
    let dto = match event {
        atomic_lib::DbEvent::Changed { subject, .. } => DbEventDto {
            kind: "changed".into(),
            subject: subject.to_string(),
            added: None,
        },
        atomic_lib::DbEvent::Destroyed { subject, .. } => DbEventDto {
            kind: "destroyed".into(),
            subject: subject.to_string(),
            added: None,
        },
        atomic_lib::DbEvent::QueryMembershipChanged { subject, added, .. } => DbEventDto {
            kind: "query_membership".into(),
            subject,
            added: Some(added),
        },
    };
    serde_json::to_string(&dto).unwrap_or_else(|_| "{}".into())
}

pub fn poll_sync_events() -> String {
    let events = peer::poll_sync_events();
    serde_json::to_string(&events).unwrap_or_else(|_| "[]".into())
}

pub async fn wait_for_sync_event() -> String {
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(60),
        peer::wait_for_sync_event(),
    )
    .await;
    match result {
        Ok(event) => serde_json::to_string(&event).unwrap_or_else(|_| "null".into()),
        Err(_) => "null".into(),
    }
}

#[cfg(test)]
mod missing_drives_tests {
    use super::*;

    #[test]
    fn looks_again_only_when_something_changed_or_after_the_retry() {
        let t0 = std::time::Instant::now();
        assert!(!should_look_for_missing(0, t0), "nothing missing: no run");
        assert!(should_look_for_missing(2, t0), "first time two are missing");
        assert!(!should_look_for_missing(
            2,
            t0 + std::time::Duration::from_secs(20)
        ));
        assert!(
            should_look_for_missing(1, t0 + std::time::Duration::from_secs(40)),
            "one arrived"
        );
        assert!(should_look_for_missing(
            1,
            t0 + std::time::Duration::from_secs(40) + MISSING_DRIVES_RETRY
        ));
        assert!(!should_look_for_missing(0, t0), "all here");
        assert!(
            should_look_for_missing(1, t0),
            "a new one listed after all were here"
        );
    }
}

#[cfg(test)]
mod drive_tests {
    #[test]
    fn home_first_and_one_entry_per_drive_in_listing_order() {
        let listed = ["atomic:b?at=1", "did:ad:home", "did:ad:b", "https://example.org/c"];
        assert_eq!(
            super::unique_drives("atomic:home", listed.into_iter().map(String::from)),
            ["atomic:home", "atomic:b?at=1", "https://example.org/c"]
        );
    }
}
