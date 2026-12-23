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

/// Hand a commit a handle just signed to whoever can take it. The server
/// session of that handle gets the queued commit. Live peers, paired devices
/// and the bulk reconcile (the Iroh peer is one per process) get it when the
/// handle is on the store the peer serves: the default store, or the store
/// of an app that opens its own and started the peer on it.
pub(crate) async fn push_write(
    response: &atomic_lib::commit::CommitResponse,
    store: &atomic_lib::Db,
    session: &ws_sync::SyncSession,
) {
    use atomic_lib::sync::peer;

    let serves_peers = super::peers::serves_peers(store);
    if serves_peers {
        if let Some(delta) = response.fanout_delta() {
            peer::broadcast_live_update(store, &response.commit.subject.pure_id(), delta);
        }
    }

    let empty = session.drain_outbox(store).await;
    if !serves_peers {
        return;
    }
    // A healthy socket can serve a different drive. The outbox protects
    // writes owed to a particular server from being settled by a peer.
    if !empty {
        peer::drain_outbox_to_any_live_peer(store).await;
        session.note_undelivered(store).await;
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
