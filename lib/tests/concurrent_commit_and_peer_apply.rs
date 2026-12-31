//! A local edit must not lose a peer's update when the two land at once.
//!
//! Persisting either one is a read-modify-write of the same stored Loro
//! snapshot, ending in a *replace*. Before `subject_lock` existed they raced
//! and the second writer won wholesale: at 40 rounds a side, typically only
//! 53-56 of 80 operations survived. That is almost certainly what was behind
//! strokes vanishing on a device drawing while a peer synced.
//!
//! Specifically, `Db::apply_commit` reads the resource in
//! `validate_and_build_response`, builds new state from that read, and writes
//! it back in its transaction — with nothing re-reading in between. Anything
//! `sync::ws_apply::persist_update` landed in that window was overwritten.
//!
//! Both paths now hold a per-subject lock across the whole read-modify-write.
//! The sequential control below is the thing that makes the concurrent test
//! meaningful: it runs the identical operations without concurrency, so if it
//! ever fails the problem is the operations, not the race.

#![cfg(all(feature = "db-redb", feature = "iroh"))]

use atomic_lib::Storelike;

const CANVAS: &str = "https://atomicdata.dev/ontology/canvas/Canvas";
const STROKE_DATA: &str = "https://atomicdata.dev/ontology/canvas/strokeData";
const ROUNDS: usize = 40;

async fn new_canvas(store: &atomic_lib::Db, name: &str) -> String {
    let (_agent, drive) = store.setup("Alice").await.unwrap();

    store
        .create_resource(
            CANVAS,
            &drive,
            name,
            Some(vec![(
                STROKE_DATA,
                atomic_lib::Value::Json(serde_json::Value::Array(vec![])),
            )]),
        )
        .await
        .unwrap()
}

async fn stroke_count(store: &atomic_lib::Db, subject: &str) -> usize {
    let resource = store.get_resource(&subject.into()).await.unwrap();

    match resource.get(STROKE_DATA) {
        Ok(atomic_lib::Value::Json(v)) => v.as_array().map(|a| a.len()).unwrap_or(0),
        _ => 0,
    }
}

/// One local edit: read, append, commit — what drawing a stroke does.
async fn local_edit(store: &atomic_lib::Db, canvas: &str, round: usize) {
    let mut resource = store.get_resource(&canvas.into()).await.unwrap();
    resource.ensure_materialized().unwrap();
    resource
        .push_list_item(STROKE_DATA, serde_json::json!({ "local": round }))
        .unwrap();
    resource.save_locally(store).await.unwrap();
}

/// One peer update, through the same `resolve_update` / `persist_update` pair
/// the Iroh and WS receive sides use.
async fn peer_apply(store: &atomic_lib::Db, canvas: &str, round: usize) {
    let mut peer = store.get_resource(&canvas.into()).await.unwrap();
    peer.ensure_materialized().unwrap();
    peer.push_list_item(STROKE_DATA, serde_json::json!({ "remote": round }))
        .unwrap();
    let update = peer.materialized_state().unwrap();

    if let Some(resolved) = atomic_lib::sync::ws_apply::resolve_update(store, canvas, &update).await
    {
        atomic_lib::sync::ws_apply::persist_update(store, canvas, resolved)
            .await
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_local_edit_racing_a_peer_update_keeps_both() {
    let store = atomic_lib::Db::init_temp("concurrent_commit_race")
        .await
        .unwrap();
    let canvas = new_canvas(&store, "Race canvas").await;

    let local = {
        let store = store.clone();
        let canvas = canvas.clone();
        tokio::spawn(async move {
            for round in 0..ROUNDS {
                local_edit(&store, &canvas, round).await;
                tokio::task::yield_now().await;
            }
        })
    };

    let remote = {
        let store = store.clone();
        let canvas = canvas.clone();
        tokio::spawn(async move {
            for round in 0..ROUNDS {
                peer_apply(&store, &canvas, round).await;
                tokio::task::yield_now().await;
            }
        })
    };

    local.await.unwrap();
    remote.await.unwrap();

    let survived = stroke_count(&store, &canvas).await;
    eprintln!("{survived} of {} operations survived", ROUNDS * 2);

    assert_eq!(
        survived,
        ROUNDS * 2,
        "a concurrent local commit and peer apply clobbered each other"
    );
    // Guard against the fix degenerating into a no-op: this many rounds lost
    // roughly a third of everything before the lock existed.
}

/// E1 (sync audit, 9 Dec): the batch apply used by the WS catch-up
/// (`ws_apply::apply_state_updates`, also wasm and Flutter) read the stored
/// snapshot, merged and wrote it back without the subject lock. A local commit
/// landing in between was replaced by the stale snapshot plus the remote ops,
/// and the outbox then had nothing left to send for it.
async fn peer_batch_apply(store: &atomic_lib::Db, canvas: &str, round: usize) {
    let mut peer = store.get_resource(&canvas.into()).await.unwrap();
    peer.ensure_materialized().unwrap();
    peer.push_list_item(STROKE_DATA, serde_json::json!({ "batch": round }))
        .unwrap();
    let update = peer.materialized_state().unwrap();

    atomic_lib::sync::ws_apply::apply_state_updates(store, &[(canvas.to_string(), update)], false)
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_local_edit_racing_a_batch_state_apply_keeps_both() {
    let store = atomic_lib::Db::init_temp("concurrent_commit_batch_race")
        .await
        .unwrap();
    let canvas = new_canvas(&store, "Batch race canvas").await;

    let local = {
        let store = store.clone();
        let canvas = canvas.clone();
        tokio::spawn(async move {
            for round in 0..ROUNDS {
                local_edit(&store, &canvas, round).await;
                tokio::task::yield_now().await;
            }
        })
    };

    let remote = {
        let store = store.clone();
        let canvas = canvas.clone();
        tokio::spawn(async move {
            for round in 0..ROUNDS {
                peer_batch_apply(&store, &canvas, round).await;
                tokio::task::yield_now().await;
            }
        })
    };

    local.await.unwrap();
    remote.await.unwrap();

    let survived = stroke_count(&store, &canvas).await;
    eprintln!("{survived} of {} operations survived", ROUNDS * 2);

    assert_eq!(
        survived,
        ROUNDS * 2,
        "a local commit racing a batch state apply was overwritten"
    );
}

/// The control that makes the test above meaningful: the same operations,
/// interleaved but never concurrent, keep every one. If this ever fails, the
/// problem is the operations rather than the race.
#[tokio::test]
async fn the_same_operations_sequentially_keep_everything() {
    let store = atomic_lib::Db::init_temp("concurrent_commit_control")
        .await
        .unwrap();
    let canvas = new_canvas(&store, "Control canvas").await;

    for round in 0..ROUNDS {
        local_edit(&store, &canvas, round).await;
        peer_apply(&store, &canvas, round).await;
    }

    assert_eq!(
        stroke_count(&store, &canvas).await,
        ROUNDS * 2,
        "sequential local edits and peer applies must not lose anything"
    );
}

/// A Cloud Vault pull merges another device's segments into the store, the
/// way the desktop app does it: on a thread with a runtime of its own, while
/// the node keeps taking commits. Neither side may lose an edit.
mod vault_import {
    use super::*;
    use atomic_lib::vault::{
        dek::DriveVaultKey,
        store::MemoryVaultStore,
        sync::{
            commit_lane_state, drive_prefix, export_vault_segment, import_vault_batch,
            import_vault_objects, CheckpointPolicy,
        },
    };
    use std::collections::BTreeMap;

    const PSEUDONYM: &str = "race";

    fn key() -> DriveVaultKey {
        DriveVaultKey::from_bytes([5; 32], 1)
    }

    /// Seal what changed on `store` since its last segment.
    async fn back_up(
        store: &atomic_lib::Db,
        drive: &str,
        vault: &MemoryVaultStore,
        lane: &str,
        segment: u32,
        has_checkpoint: bool,
    ) -> String {
        let policy = CheckpointPolicy {
            max_segments: u32::MAX,
            bytes_ratio: f64::MAX,
            ..Default::default()
        };
        let summary = export_vault_segment(
            store,
            &drive.into(),
            &key(),
            vault,
            PSEUDONYM,
            lane,
            segment,
            1,
            has_checkpoint,
            &BTreeMap::new(),
            policy,
        )
        .await
        .unwrap()
        .expect("there is something to back up");
        commit_lane_state(store, PSEUDONYM, lane, segment).unwrap();
        summary.object_key
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_local_edit_racing_a_vault_import_keeps_both() {
        let (lane_a, lane_b) = ("a".repeat(64), "b".repeat(64));
        let vault = MemoryVaultStore::new();
        let store = atomic_lib::Db::init_temp("vault_import_race_a")
            .await
            .unwrap();
        let canvas = new_canvas(&store, "Vault race canvas").await;
        let drive = store
            .get_resource(&canvas.as_str().into())
            .await
            .unwrap()
            .get(atomic_lib::urls::PARENT)
            .unwrap()
            .to_string();
        back_up(&store, &drive, &vault, &lane_a, 1, false).await;

        // The other device writes one segment for each edit.
        let other = atomic_lib::Db::init_temp("vault_import_race_b")
            .await
            .unwrap();
        other.setup("Bob").await.unwrap();
        import_vault_batch(
            &other,
            &key(),
            &vault,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, &lane_b)),
        )
        .await
        .unwrap();
        let mut segments = Vec::new();
        for round in 0..ROUNDS {
            peer_apply(&other, &canvas, round).await;
            segments.push(back_up(&other, &drive, &vault, &lane_b, round as u32 + 1, true).await);
        }

        let imports = {
            let (store, lane_a) = (store.clone(), lane_a.clone());
            std::thread::spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                runtime.block_on(async {
                    for segment in segments {
                        import_vault_objects(
                            &store,
                            &key(),
                            &vault,
                            &[segment],
                            Some((PSEUDONYM, &lane_a)),
                        )
                        .await
                        .unwrap();
                    }
                })
            })
        };
        for round in 0..ROUNDS {
            local_edit(&store, &canvas, round).await;
        }
        tokio::task::spawn_blocking(|| imports.join().unwrap())
            .await
            .unwrap();

        let survived = stroke_count(&store, &canvas).await;
        assert_eq!(
            survived,
            ROUNDS * 2,
            "a local commit racing a vault import was overwritten"
        );
    }
}
