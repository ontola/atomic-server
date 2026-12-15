//! Local writes: save a resource, record it in the outbox and push it.

use super::*;

/// Save resource locally, record it in the durable outbox, and drain the
/// outbox over WS when a session is open. Offline edits wait on disk.
pub(crate) async fn save_and_push(
    resource: &mut atomic_lib::Resource,
    store: &atomic_lib::Db,
) -> Result<(), String> {
    let response = node()?.save_locally(resource).await.map_err(err)?;
    push_local_write(&response, store).await;
    Ok(())
}

/// Apply a commit this device signed itself and queue it for the server, like
/// `save_locally` does for an edit.
pub(crate) async fn node_apply_local(
    commit: atomic_lib::Commit,
    opts: &atomic_lib::commit::CommitOpts,
) -> Result<atomic_lib::commit::CommitResponse, String> {
    node()?.apply_local_commit(commit, opts).await.map_err(err)
}

/// [`push_write`] for the default store, through its session.
pub(crate) async fn push_local_write(
    response: &atomic_lib::commit::CommitResponse,
    store: &atomic_lib::Db,
) {
    if let Ok(default) = state::default_store() {
        push_write(response, store, &default.sync).await;
    }
}

/// Each handle sends over its own session. Only the default database uses
/// the process-wide peer for live updates and signed offline delivery.
pub(crate) async fn push_write(
    response: &atomic_lib::commit::CommitResponse,
    store: &atomic_lib::Db,
    session: &ws_sync::SyncSession,
) {
    use atomic_lib::sync::peer;

    let on_default_store = state::db().is_ok_and(|d| std::sync::Arc::ptr_eq(&d.kv, &store.kv));
    if on_default_store && peer_bound_to(store) {
        if let Some(delta) = response.fanout_delta() {
            peer::broadcast_live_update(store, &response.commit.subject.pure_id(), delta);
        }
    }

    let empty = session.drain_outbox(store).await;
    if !on_default_store {
        return;
    }
    // A busy hub or a parked entry can leave a backlog on a healthy socket.
    if !empty && !session.is_open() && peer_bound_to(store) {
        peer::drain_outbox_to_any_live_peer(store).await;
    }
    // Discovery and reconnect already run in the background. A new live
    // link drains the outbox, so a save never has to dial every paired peer.
    #[cfg(not(test))]
    if peer::get_node_id().is_none() {
        if let Err(e) = ensure_sync_connectivity(store).await {
            tracing::debug!("[push_write] peer start failed: {e}");
        }
    }
}

pub(crate) fn is_unreachable_hub_url(url: &str) -> bool {
    let lower = url.to_lowercase();
    lower.contains("localhost") || lower.contains("127.0.0.1")
}

/// Start Iroh (live sync + auto-connect loop) and announce on pkarr.
pub(crate) async fn ensure_sync_connectivity(store: &atomic_lib::Db) -> Result<(), String> {
    if store.get_active_drive().is_some() {
        start_peer().await?;
    }
    Ok(())
}
