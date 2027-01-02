//! End-to-end tests: two Iroh endpoints, real QUIC sync (bulk + live).
//!
//! Run (single-threaded — tests share global `LIVE_PEERS` / `ROUTER` state):
//! `cargo test -p atomic_lib --features "iroh,db-redb" --lib -- sync::iroh_e2e -- --test-threads=1`

use crate::{agent_log::make::Owner, agents::ForAgent, Db, Storelike};
use iroh::protocol::Router;

const STROKE_DATA: &str = "https://atomicdata.dev/ontology/canvas/strokeData";
const FOLDER_PROP: &str = "https://atomicdata.dev/ontology/canvas/folderId";
const CANVAS_CLASS: &str = "https://atomicdata.dev/ontology/canvas/Canvas";
const FOLDER_CLASS: &str = "https://atomicdata.dev/classes/Folder";

/// Two logical devices: A runs `peer::start` (router + live push), B uses a separate endpoint.
struct IrohPair {
    db_a: Db,
    db_b: Db,
    drive: String,
    node_id_a: String,
    _router_a: Router,
    ep_b: iroh::Endpoint,
}

async fn setup_pair(prefix: &str) -> IrohPair {
    use crate::sync::peer;

    let db_a = Db::init_temp(&format!("{prefix}_a")).await.unwrap();
    let (agent_a, drive) = db_a.setup("Alice").await.unwrap();
    let secret = agent_a.build_secret().unwrap();

    let db_b = Db::init_temp(&format!("{prefix}_b")).await.unwrap();
    db_b.load_agent_from_secret(&secret).await.unwrap();

    let (node_id_a, router_a) = peer::start(db_a.clone()).await.unwrap();
    let ep_b = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    let node_addr_a = router_a.endpoint().addr();
    crate::sync::peer::add_endpoint_addr(&ep_b, node_addr_a).unwrap();

    IrohPair {
        db_a,
        db_b,
        drive,
        node_id_a: node_id_a.to_string(),
        _router_a: router_a,
        ep_b,
    }
}

async fn sync_b_from_a(pair: &IrohPair) -> usize {
    use crate::sync::peer;

    peer::sync_drive_with_peer_using(&pair.ep_b, &pair.node_id_a, &pair.drive, &pair.db_b, true)
        .await
        .expect("B→A sync should succeed")
}

async fn wait_until<F, Fut>(timeout: std::time::Duration, mut check: F) -> bool
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if check().await {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    false
}

async fn wait_for_live_peers(min: usize, timeout: std::time::Duration) {
    let ok = wait_until(timeout, || async {
        crate::sync::peer::live_peer_count() >= min
    })
    .await;
    assert!(
        ok,
        "expected ≥{min} live peer(s), got {}",
        crate::sync::peer::live_peer_count()
    );
}

async fn stroke_count(db: &Db, canvas: &str) -> usize {
    let r = db.get_resource(&canvas.into()).await.unwrap();
    match r.get(STROKE_DATA) {
        Ok(crate::Value::Json(serde_json::Value::Array(arr))) => arr.len(),
        _ => 0,
    }
}

async fn folder_id_on(db: &Db, canvas: &str) -> Option<String> {
    let r = db.get_resource(&canvas.into()).await.ok()?;
    r.get(FOLDER_PROP)
        .ok()
        .map(|v| v.to_string())
        .filter(|s| !s.is_empty())
}

async fn assign_folder(db: &Db, canvas: &str, folder: &str) {
    let mut r = db.get_resource(&canvas.into()).await.unwrap();
    r.ensure_materialized().unwrap();
    r.set_unsafe(FOLDER_PROP.into(), crate::Value::String(folder.into()))
        .unwrap();
    r.save_locally(db).await.unwrap();
}

/// The HELLO exchange itself is symmetric (both sides learn the other's
/// device name), but persisting it into `known-peers` — which the
/// background auto-connect loop treats as "retry-forever" — is NOT: only
/// the initiator (the side that explicitly dialed, i.e. an affirmative
/// pairing/sync action by the local user) persists it. The accept side
/// (an unsolicited inbound connection the local user never chose to sync
/// with) deliberately does not (F9 minimal, planning/unified-sync.md) —
/// without this asymmetry, any Iroh node that discovers and connects to
/// us earns a permanent reconnect slot with zero consent.
#[tokio::test]
async fn e2e_hello_exchanges_device_names() {
    use crate::sync::peer;

    let pair = setup_pair("e2e_hello").await;

    // Pin a recognisable name on A so the assertion isn't at the mercy of
    // whatever the test host's `hostname` happens to be.
    peer::set_device_name(&pair.db_a, "Alice's Laptop");
    // B too — its name flows back over the HELLO that A replies with, but
    // (per the asymmetry above) A must not persist it — see the negative
    // assertion below.
    peer::set_device_name(&pair.db_b, "Bob's Phone");

    let outcome = peer::sync_drive_with_peer_using_outcome(
        &pair.ep_b,
        &pair.node_id_a,
        &pair.drive,
        &pair.db_b,
        true,
    )
    .await
    .expect("B→A sync should succeed");

    assert_eq!(
        outcome.peer_name.as_deref(),
        Some("Alice's Laptop"),
        "initiator should see A's self-reported HELLO name"
    );

    // B is the initiator (explicit, user-chosen sync target) — it persists
    // A's name into known-peers so the UI picks it up on its next refresh.
    let b_known = peer::get_known_peers(&pair.db_b);
    let alice_on_b = b_known
        .iter()
        .find(|p| peer::normalize_node_id(&p.node_id) == peer::normalize_node_id(&pair.node_id_a));
    assert_eq!(
        alice_on_b.map(|p| p.name.as_str()),
        Some("Alice's Laptop"),
        "B (initiator) should have persisted A's HELLO name into known-peers"
    );

    // A is the accept side — B's connection was unsolicited from A's point
    // of view (A never called sync_drive_with_peer against B). Give the
    // accept side a few hundred ms to process the HELLO and NOT write it
    // down, same window the old (vulnerable) assertion waited on.
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    let a_known = peer::get_known_peers(&pair.db_a);
    let ep_b_node_id = pair.ep_b.id().to_string();
    assert!(
        !a_known
            .iter()
            .any(|p| peer::normalize_node_id(&p.node_id) == peer::normalize_node_id(&ep_b_node_id)),
        "A (accept side) must NOT persist an unsolicited peer into \
         known-peers — that hands them a permanent auto-reconnect slot \
         with no pairing/consent (got {a_known:?})"
    );
}

/// Initial bulk sync: canvases, strokes, and bidirectional merge (same agent / drive).
#[tokio::test]
async fn e2e_bidirectional_bulk_sync() {
    let pair = setup_pair("e2e_bulk").await;

    let canvas_a = pair
        .db_a
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "Canvas A",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![
                    serde_json::json!({"color": 1}),
                ])),
            )]),
        )
        .await
        .unwrap();

    let canvas_b = pair
        .db_b
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "Canvas B",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![
                    serde_json::json!({"color": 2}),
                ])),
            )]),
        )
        .await
        .unwrap();

    let imported = sync_b_from_a(&pair).await;
    assert!(imported > 0, "B should import A's resources");

    pair.db_b
        .get_resource(&canvas_a.as_str().into())
        .await
        .expect("B should have A's canvas after bulk sync");

    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    pair.db_a
        .get_resource(&canvas_b.as_str().into())
        .await
        .expect("A should have B's canvas after bidirectional SYNC_PUSH");
}

/// What the drive's status line is made of: syncing with a count of what
/// arrived while data moves, up to date once both sides have everything, on
/// the device that dialled and on the one that answered.
#[tokio::test]
async fn e2e_the_drive_status_goes_from_syncing_to_up_to_date() {
    use crate::host::drive_sync::{snapshot, Kind, Known, State, Status};
    use crate::sync::peer;

    let pair = setup_pair("e2e_drive_status").await;
    peer::set_device_name(&pair.db_a, "Alice's Laptop");
    // Distinct content, more than one chunk of a push in each direction.
    let many = crate::sync::protocol::SYNC_PUSH_MAX_ENTRIES + 20;
    for (db, side) in [(&pair.db_a, "a"), (&pair.db_b, "b")] {
        for i in 0..many {
            db.create_resource(CANVAS_CLASS, &pair.drive, &format!("{side} {i}"), None)
                .await
                .unwrap();
        }
    }
    let node_b = peer::normalize_node_id(&pair.ep_b.id().to_string());
    let node_a = peer::normalize_node_id(&pair.node_id_a);
    let status = || -> Option<Status> {
        snapshot(|_, party| Known {
            linked: peer::live_peer_ids().contains(&party.id),
            name: None,
        })
        .into_iter()
        .find(|s| crate::Subject::from(s.drive.as_str()).pure_id() == pair.drive)
    };
    assert_eq!(status(), None);

    // Both devices are in this process and share the registry, so the
    // statuses seen are of either side: collect them by the other side's id.
    let mut seen: Vec<Status> = Vec::new();
    let sync = sync_b_from_a(&pair);
    tokio::pin!(sync);
    loop {
        tokio::select! {
            _ = &mut sync => break,
            _ = tokio::time::sleep(std::time::Duration::from_millis(1)) => {
                seen.extend(status().filter(|s| seen.last() != Some(s)));
            }
        }
    }
    let syncing = |s: &&Status| s.state == State::Syncing;
    let from_a = |s: &&Status| s.party.as_ref().is_some_and(|p| p.id == node_a);
    let some = seen
        .iter()
        .filter(syncing)
        .filter(from_a)
        .find(|s| s.received > 0);
    let some = some.unwrap_or_else(|| panic!("no progress seen: {seen:?}"));
    assert!(some
        .expected
        .is_some_and(|n| n >= some.received && n as usize >= many));
    assert!(seen
        .iter()
        .all(|s| matches!(s.state, State::Connecting | State::Syncing | State::Done)));

    // A still takes B's last chunk when B is done.
    let done = wait_until(std::time::Duration::from_secs(10), || async {
        status().is_some_and(|s| s.state == State::Done && s.connected)
            && pair
                .db_a
                .all_resources(true)
                .filter(|r| {
                    r.get(crate::urls::NAME)
                        .is_ok_and(|n| n.to_string().starts_with("b "))
                })
                .count()
                == many
    })
    .await;
    assert!(done, "{:?}", status());
    let party = status().unwrap().party.unwrap();
    assert_eq!(party.kind, Kind::Device);
    assert!([&node_a, &node_b].contains(&&party.id));
}

/// After bulk sync, an edit on A reaches B via the live stream.
/// An idle link stays up.
///
/// The read loop now treats silence as a dead connection, which is what makes a
/// half-open link recoverable — one side's stream can die while the other keeps
/// broadcasting into it, and until this it took ~15 minutes for the second side
/// to notice, during which every local change was silently dropped and
/// `auto_connect` would not redial (it skips peers it believes are connected).
///
/// The hazard in that fix is tearing down healthy connections that simply have
/// nothing to say, so this waits past the keepalive interval with no traffic at
/// all and asserts the peer is still there and still syncing.
#[tokio::test]
async fn e2e_an_idle_link_survives_on_keepalives() {
    let pair = setup_pair("e2e_idle_link").await;

    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;

    // Exceed the silence deadline. A forced bulk sync here would mask
    // a dead stream by reconnecting to fetch the edit.
    tokio::time::sleep(crate::sync::protocol::LIVENESS_TIMEOUT + std::time::Duration::from_secs(1))
        .await;

    assert!(
        crate::sync::peer::live_peer_count() >= 1,
        "an idle connection must be held open by keepalives, not torn down"
    );

    // And it still works, rather than merely appearing registered.
    let canvas = pair
        .db_a
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "After idling",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![
                    serde_json::json!({"color": 2, "path": [[1.0, 1.0]]}),
                ])),
            )]),
        )
        .await
        .unwrap();

    assert!(
        wait_until(std::time::Duration::from_secs(5), || async {
            pair.db_b
                .get_resource_shallow(&canvas.as_str().into())
                .is_ok()
        })
        .await,
        "edit did not arrive on the idle link"
    );
    assert_eq!(stroke_count(&pair.db_b, &canvas).await, 1);
}

/// Presence crosses a peer link — and never reaches the store.
///
/// Both halves matter. Before this, `EPHEMERAL` (0x40) was a reserved tag with
/// no sender and no handler, so two machines syncing the same drive could not
/// see each other's cursors at all. And presence must stay out of the store:
/// every other frame on this link ends in a write, and cursor positions merged
/// into the CRDT would be persisted and synced forever.
#[tokio::test]
async fn e2e_presence_crosses_the_link_without_being_stored() {
    let pair = setup_pair("e2e_presence").await;

    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;

    let mut presence = pair.db_b.subscribe_ephemeral();

    let payload = b"cursor-position-blob".to_vec();
    crate::sync::peer::broadcast_ephemeral(
        &pair.db_a,
        crate::sync::protocol::ephemeral_kind::PRESENCE,
        &pair.drive,
        "did:ad:agent:someone",
        &payload,
        None,
    );

    let received = tokio::time::timeout(std::time::Duration::from_secs(5), presence.recv())
        .await
        .expect("presence must arrive before the timeout")
        .expect("the presence channel must stay open");

    assert_eq!(received.drive, pair.drive);
    // Sent as `did:ad:`; the receiving peer listed `canonical-scheme`, so
    // the frame it gets carries the canonical spelling.
    assert_eq!(received.agent, "atomic:agent:someone");
    assert_eq!(received.payload, payload);

    // Not a count of all resources: the live peer map is shared by the whole
    // process, so other tests' public data can arrive here at the same time.
    let stored: Vec<String> = pair
        .db_b
        .all_resources(true)
        .filter(|r| r.to_json_ad(None).unwrap().contains("agent:someone"))
        .map(|r| r.get_subject().to_string())
        .collect();
    assert!(
        stored.is_empty(),
        "presence must not be stored, it is not data: {stored:?}"
    );
}

/// The sending half of serverless sync: an edit B made with no link up sits
/// in its outbox, and draining over the live Iroh link delivers it to A as a
/// signed commit A validates and applies.
#[tokio::test]
async fn e2e_outbox_drains_over_the_live_link() {
    let pair = setup_pair("e2e_outbox").await;
    let canvas = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Shared canvas", None)
        .await
        .unwrap();

    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;
    assert!(pair
        .db_b
        .get_resource(&canvas.as_str().into())
        .await
        .is_ok());

    // B edits through its node, which records the outbox; B runs no live
    // push loop in this harness, so nothing but the drain can carry it.
    let node_b = crate::runtime::AtomicNode::from_db(pair.db_b.clone());
    let mut resource_b = pair
        .db_b
        .get_resource(&canvas.as_str().into())
        .await
        .unwrap();
    resource_b
        .set(
            crate::urls::NAME.into(),
            crate::Value::String("renamed on B".into()),
            &pair.db_b,
        )
        .await
        .unwrap();
    node_b.save_locally(&mut resource_b).await.unwrap();
    assert!(node_b.outbox().has_pending(&canvas));

    let report = crate::sync::peer::drain_outbox_to_live_peer(&pair.db_b, &pair.node_id_a)
        .await
        .expect("drain over the live link");
    assert_eq!(report.sent, 1, "{report:?}");
    assert_eq!(report.remaining, 0, "{report:?}");
    assert!(!node_b.outbox().has_pending(&canvas));

    let arrived = wait_until(std::time::Duration::from_secs(5), || async {
        pair.db_a
            .get_resource(&canvas.as_str().into())
            .await
            .ok()
            .and_then(|r| r.get(crate::urls::NAME).ok().map(|v| v.to_string()))
            .as_deref()
            == Some("renamed on B")
    })
    .await;
    assert!(arrived, "A must hold B's edit as an applied signed commit");
}

/// A link is replaced whenever a device is asked for another drive. An edit
/// whose delivery failed at that moment is in its backoff when the new link
/// comes up; it is sent over that link once the backoff passes.
#[tokio::test]
async fn e2e_a_deferred_edit_goes_out_over_the_next_link() {
    use crate::sync::outbox::{CommitRefused, CommitTransport, Outbox};

    /// The link went away while the edit was on it.
    struct LinkGone;
    impl CommitTransport for LinkGone {
        async fn post_commit(&mut self, _commit_json: &str) -> Result<String, CommitRefused> {
            Err(CommitRefused {
                code: crate::sync::protocol::error_code::UNKNOWN,
                message: "gone".into(),
            })
        }
    }

    let pair = setup_pair("e2e_outbox_retry").await;
    sync_b_from_a(&pair).await;
    let node_b = crate::runtime::AtomicNode::from_db(pair.db_b.clone());
    let drive: crate::Subject = pair.drive.as_str().into();
    let mut edited = pair.db_b.get_resource(&drive).await.unwrap();
    edited
        .set_unsafe(
            crate::urls::NAME.into(),
            crate::Value::String("renamed on B".into()),
        )
        .unwrap();
    node_b.save_locally(&mut edited).await.unwrap();
    let report = Outbox::drain_drives(&pair.db_b, &mut LinkGone, [&pair.drive])
        .await
        .unwrap();
    assert_eq!(report.deferred, 1, "{report:?}");

    sync_b_from_a(&pair).await;
    let delivered = wait_until(std::time::Duration::from_secs(20), || async {
        !node_b.outbox().has_pending(&pair.drive)
    })
    .await;
    assert!(delivered, "the edit is still waiting");
}

/// An edit that a peer refused because its parent was not there is sent again
/// after a sync of the drive.
#[tokio::test]
async fn e2e_an_edit_parked_for_its_parent_goes_out_after_a_sync() {
    let pair = setup_pair("e2e_outbox_parent").await;
    sync_b_from_a(&pair).await;
    let node_b = crate::runtime::AtomicNode::from_db(pair.db_b.clone());
    let drive: crate::Subject = pair.drive.as_str().into();
    let mut edited = pair.db_b.get_resource(&drive).await.unwrap();
    let name = crate::Value::String("renamed on B".into());
    edited.set_unsafe(crate::urls::NAME.into(), name).unwrap();
    node_b.save_locally(&mut edited).await.unwrap();
    node_b.outbox().park_for_missing_parent(&pair.drive);

    sync_b_from_a(&pair).await;
    let delivered = wait_until(std::time::Duration::from_secs(20), || async {
        !node_b.outbox().has_pending(&pair.drive)
    })
    .await;
    assert!(delivered, "the edit is still waiting");
}

#[tokio::test]
async fn e2e_stroke_append_after_sync() {
    let pair = setup_pair("e2e_stroke").await;

    let canvas = pair
        .db_a
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "Stroke canvas",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![
                    serde_json::json!({"color": 1, "path": [[0.0, 0.0]]}),
                ])),
            )]),
        )
        .await
        .unwrap();

    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;
    assert_eq!(stroke_count(&pair.db_b, &canvas).await, 1);

    let mut resource_a = pair
        .db_a
        .get_resource(&canvas.as_str().into())
        .await
        .unwrap();
    resource_a.ensure_materialized().unwrap();
    resource_a.init_undo();
    resource_a
        .push_list_item(
            STROKE_DATA,
            serde_json::json!({"color": 2, "width": 2.0, "path": [[1.0, 1.0]]}),
        )
        .unwrap();
    resource_a.save_locally(&pair.db_a).await.unwrap();

    let live_ok = wait_until(std::time::Duration::from_secs(3), || async {
        stroke_count(&pair.db_b, &canvas).await == 2
    })
    .await;

    assert!(live_ok, "B must see second stroke via live push");
}

/// Gallery folder moves: `folderId` on a canvas propagates over Iroh.
#[tokio::test]
async fn e2e_canvas_folder_assignment_syncs() {
    let pair = setup_pair("e2e_folder").await;

    let folder = pair
        .db_a
        .create_resource(FOLDER_CLASS, &pair.drive, "Sketches", None)
        .await
        .unwrap();

    let canvas = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Inbox", None)
        .await
        .unwrap();

    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;

    assign_folder(&pair.db_a, &canvas, &folder).await;

    let live_ok = wait_until(std::time::Duration::from_secs(3), || async {
        folder_id_on(&pair.db_b, &canvas).await.as_deref() == Some(folder.as_str())
    })
    .await;

    if !live_ok {
        let _ = sync_b_from_a(&pair).await;
    }

    assert_eq!(
        folder_id_on(&pair.db_b, &canvas).await.as_deref(),
        Some(folder.as_str()),
        "B must see folderId after A assigns canvas to folder (live or bulk resync)"
    );
}

/// New `did:ad:` resources (genesis commits) reach B live while the link is
/// up, and via a follow-up bulk sync otherwise.
///
/// The live delta used to be the commit's own bytes, which a peer could not
/// always apply for a genesis, so this test once asserted that B did NOT have
/// the canvas until a resync. `CommitResponse::fanout_delta` now carries
/// everything the apply added and B usually has it before anyone asks for a
/// resync; the bulk path is the fallback, not the rule.
#[tokio::test]
async fn e2e_new_resource_after_bulk_resync() {
    let pair = setup_pair("e2e_new_res").await;

    pair.db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Seed", None)
        .await
        .unwrap();

    sync_b_from_a(&pair).await;

    let new_canvas = pair
        .db_a
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "After sync",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![
                    serde_json::json!({"color": 99}),
                ])),
            )]),
        )
        .await
        .unwrap();

    let live_ok = wait_until(std::time::Duration::from_secs(3), || async {
        pair.db_b
            .get_resource(&new_canvas.as_str().into())
            .await
            .is_ok()
    })
    .await;

    if !live_ok {
        let imported = sync_b_from_a(&pair).await;
        assert!(
            imported > 0,
            "bulk resync must import the canvas when live delivery did not"
        );
    }

    let on_b = pair
        .db_b
        .get_resource(&new_canvas.as_str().into())
        .await
        .expect("B should have new canvas after bulk resync");
    assert_eq!(
        on_b.get(crate::urls::NAME).unwrap().to_string(),
        "After sync"
    );
}

/// A file uploaded under a document while the link is up reaches the other
/// device live: the File, its bytes and the document's link to it, as when
/// one tablet uploads a PDF and the other shows it.
#[tokio::test]
async fn e2e_a_file_uploaded_during_a_live_link_arrives_with_its_bytes() {
    let pair = setup_pair("e2e_file_live").await;
    let doc = pair
        .db_a
        .create_resource(FOLDER_CLASS, &pair.drive, "Report", None)
        .await
        .unwrap();
    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;

    let bytes = b"%PDF-1.4 live upload".to_vec();
    let node = crate::runtime::AtomicNode::from_db(pair.db_a.clone());
    let file = crate::host::files::upload_file(
        &node,
        &crate::host::NoPush,
        &doc,
        None,
        "voorstel.pdf",
        "application/pdf",
        &bytes,
    )
    .await
    .unwrap();
    const FILE_LINK: &str = "https://example.com/properties/file";
    let mut d = pair.db_a.get_resource(&doc.as_str().into()).await.unwrap();
    d.ensure_materialized().unwrap();
    d.set_unsafe(
        FILE_LINK.into(),
        crate::Value::AtomicUrl(file.clone().into()),
    )
    .unwrap();
    d.save_locally(&pair.db_a).await.unwrap();

    // Three separate live updates, each waited for on its own.
    let timeout = std::time::Duration::from_secs(5);
    let bytes_arrived = wait_until(timeout, || async {
        crate::host::files::file_blob(&pair.db_b, &file)
            .await
            .ok()
            .flatten()
            .is_some()
    })
    .await;
    assert!(bytes_arrived, "the bytes arrive");
    let file_arrived = wait_until(timeout, || async {
        pair.db_b.get_resource(&file.as_str().into()).await.is_ok()
    })
    .await;
    assert!(file_arrived, "the File arrives");
    let link_arrived = wait_until(timeout, || async {
        let doc = pair.db_b.get_resource(&doc.as_str().into()).await;
        doc.is_ok_and(|d| d.get(FILE_LINK).is_ok_and(|v| v.to_string() == file))
    })
    .await;
    assert!(link_arrived, "the document's link to the File arrives");
}

/// A File of `parts` MiB as the desktop app's virtual drive stores a large one:
/// in chunks, with nothing under the hash of the whole. Returns the chunks.
async fn add_file_in_chunks(db: &Db, drive: &str, seed: u8, parts: u8) -> Vec<Vec<u8>> {
    use crate::{identifiers::blob_subject, urls, values::SubResource, Value};
    let chunks: Vec<Vec<u8>> = (0..parts).map(|i| vec![seed + i; 1024 * 1024]).collect();
    let whole = blake3::hash(&chunks.concat()).to_hex().to_string();
    let mut refs = Vec::new();
    for chunk in &chunks {
        let hash = blake3::hash(chunk);
        db.put_blob(hash.as_bytes(), chunk).await.unwrap();
        refs.push(SubResource::from(blob_subject(&hash.to_hex())));
    }
    let props = vec![
        (urls::INTERNAL_ID, Value::String(whole.clone())),
        (urls::BLOB, Value::AtomicUrl(blob_subject(&whole).into())),
        (urls::CHUNKS, Value::ResourceArray(refs)),
    ];
    db.create_resource(urls::FILE, drive, "large", Some(props))
        .await
        .unwrap();
    chunks
}

async fn chunks_arrive(db: &Db, chunks: &[Vec<u8>]) -> bool {
    for _ in 0..100 {
        let mut here = 0;
        for chunk in chunks {
            here += db.has_blob(blake3::hash(chunk).as_bytes()).await.unwrap() as usize;
        }
        if here == chunks.len() {
            return true;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    false
}

/// More chunks than are asked for at once, in the first exchange and over the
/// live link after it.
#[tokio::test]
async fn e2e_a_file_in_chunks_arrives_with_its_bytes() {
    let pair = setup_pair("chunked_file").await;
    let first = add_file_in_chunks(&pair.db_a, &pair.drive, 10, 9).await;
    sync_b_from_a(&pair).await;
    assert!(chunks_arrive(&pair.db_b, &first).await, "bulk sync");
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;
    let later = add_file_in_chunks(&pair.db_a, &pair.drive, 40, 9).await;
    assert!(chunks_arrive(&pair.db_b, &later).await, "live link");
}

/// Both sides have the same history, so nothing but the bytes is left to ask.
#[tokio::test]
async fn e2e_a_level_sync_asks_for_bytes_that_did_not_arrive() {
    let pair = setup_pair("chunked_file_repair").await;
    let chunks = add_file_in_chunks(&pair.db_a, &pair.drive, 70, 6).await;
    let whole = blake3::hash(&chunks.concat());
    let late = &chunks[2..];
    for chunk in late {
        let key = *blake3::hash(chunk).as_bytes();
        let blobs = crate::db::trees::Tree::Blobs;
        pair.db_a.kv.remove(blobs, &key).unwrap();
    }
    sync_b_from_a(&pair).await;
    assert!(chunks_arrive(&pair.db_b, &chunks[..2]).await);
    for chunk in late {
        let hash = blake3::hash(chunk);
        pair.db_a.put_blob(hash.as_bytes(), chunk).await.unwrap();
    }
    let outcome = sync_b_from_a_outcome(&pair).await;
    assert!(outcome.in_sync, "the history was level");
    assert!(chunks_arrive(&pair.db_b, &chunks).await);
    assert!(!pair.db_b.has_blob(whole.as_bytes()).await.unwrap());
}

/// Engine pull still works when live is unavailable (documents mobile fallback path).
#[tokio::test]
async fn e2e_engine_pull_after_iroh_bulk_sync() {
    let pair = setup_pair("e2e_engine_pull").await;

    let canvas = pair
        .db_a
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "Pull test",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![serde_json::json!({"n": 1})])),
            )]),
        )
        .await
        .unwrap();

    sync_b_from_a(&pair).await;

    let mut resource_a = pair
        .db_a
        .get_resource(&canvas.as_str().into())
        .await
        .unwrap();
    resource_a.ensure_materialized().unwrap();
    resource_a.init_undo();
    resource_a
        .push_list_item(STROKE_DATA, serde_json::json!({"n": 2}))
        .unwrap();
    resource_a.save_locally(&pair.db_a).await.unwrap();

    // Simulate second bulk sync (nudge_peers / manual sync) via engine frames.
    let drive_subject =
        crate::Subject::from_raw(&pair.drive, pair.db_b.get_base_domain().as_deref());
    let subjects = crate::sync::engine::collect_drive_subjects(&pair.db_b, &drive_subject).await;
    let vvs = crate::sync::engine::build_drive_vvs(&pair.db_b, &subjects);
    let hash = crate::sync::engine::compute_drive_hash(&vvs);
    // Pull as the drive's own agent, not `Public`. Since the personal drive is
    // derived and provisioned private, nothing on it is world-readable, and the
    // push side of `handle_sync_vv` filters by `check_read` — so a `Public`
    // pull now returns SYNC_DIFF with no SYNC_PUSH behind it and imports
    // nothing. `Public` passed here only while test drives happened to be
    // readable by anyone, which is not the shape this fallback runs in: the
    // device doing the pull is the owner's other device, holding the owner's
    // agent.
    let owner = crate::agents::ForAgent::from(pair.db_a.get_default_agent().unwrap());
    let frames = crate::sync::engine::handle_sync_vv(
        &pair.drive,
        &hash,
        &[],
        &std::collections::HashMap::new(),
        &pair.db_a,
        &owner,
    )
    .await;

    let mut imported = 0;
    for frame in frames {
        if frame.first() == Some(&crate::sync::protocol::tag::SYNC_PUSH) {
            if let Some(push) = crate::sync::protocol::decode_sync_push(&frame[1..]) {
                let (count, _) = crate::sync::engine::import_sync_push(
                    &push,
                    &pair.db_b,
                    &ForAgent::Sudo,
                    false,
                )
                .await
                .expect("Sudo import is never rejected");
                imported += count;
            }
        }
    }
    assert!(imported > 0, "engine pull should import A's edit");

    assert_eq!(stroke_count(&pair.db_b, &canvas).await, 2);
}

/// The managed-node replication path, end to end on localhost: a drive that
/// lives on A but not on B is pulled to B — exactly what
/// `node.rs::pull_allowed_drives` does, minus the pkarr lookup (which we replace
/// with a direct address; pkarr only maps drive DID → NodeID). Afterwards B
/// hosts the drive (`has_resource_locally`, the managed-node skip check) and can
/// account for its usage (`per_drive_usage`).
#[tokio::test]
async fn e2e_managed_node_replicates_missing_drive() {
    let pair = setup_pair("e2e_replicate").await;

    // A has content under the drive; B starts without the drive at all.
    let doc = pair
        .db_a
        .create_resource(
            CANVAS_CLASS,
            &pair.drive,
            "Doc on A",
            Some(vec![(
                STROKE_DATA,
                crate::Value::Json(serde_json::Value::Array(vec![serde_json::json!({"n": 1})])),
            )]),
        )
        .await
        .unwrap();

    assert!(
        !pair.db_b.has_resource_locally(&pair.drive),
        "B should not host the drive before replicating"
    );

    // Replicate: the same Iroh pull the managed node performs.
    let imported = sync_b_from_a(&pair).await;
    assert!(imported > 0, "B should import the drive's resources");

    // B now has the drive's content...
    pair.db_b
        .get_resource(&doc.as_str().into())
        .await
        .expect("B should have A's resource after replicating");

    // ...reports usage for it...
    let usage = pair
        .db_b
        .per_drive_usage(std::slice::from_ref(&pair.drive))
        .await
        .unwrap();
    let row = usage
        .iter()
        .find(|u| u.drive_subject == pair.drive)
        .expect("usage row for the replicated drive");
    assert!(
        row.resource_count > 0,
        "replicated drive should report resources, got {row:?}"
    );

    // ...and now counts as hosted, so the managed-node pull skips it next cycle.
    assert!(
        pair.db_b.has_resource_locally(&pair.drive),
        "B should host the drive after replicating"
    );
}

/// Pushing a workspace to a device that has none imports nothing until that
/// device's agent may read it. This is a phone sending its workspace to an
/// always-on device, which is how it reaches a browser.
///
/// Without rights the server is a stranger: the push reports "nothing synced"
/// and the server holds nothing (the closed leak). Once the phone grants the
/// server's agent read on the drive, the workspace lands. Until a "my server"
/// relation exists, that grant is what makes a server a destination.
///
/// A check that counted only imports called the granted push a failure, and
/// told the owner their own workspace belonged to "a different account".
#[tokio::test]
async fn pushing_a_workspace_to_an_empty_device_is_not_a_failure() {
    use crate::sync::peer;

    // The always-on device: its own account, and nothing of Alice's on it.
    let db_server = Db::init_temp("push_server").await.unwrap();
    let (server_agent, _) = db_server.setup("Server").await.unwrap();

    // Alice's phone, holding the only copy of her workspace.
    let db_phone = Db::init_temp("push_phone").await.unwrap();
    let (agent_phone, drive) = db_phone.setup("Alice").await.unwrap();
    db_phone
        .create_resource(crate::urls::FOLDER, &drive, "notes", None)
        .await
        .unwrap();

    // Private to Alice: the server's agent has no rights yet.
    let mut drive_resource = db_phone.get_resource(&drive.clone().into()).await.unwrap();
    drive_resource
        .set(
            crate::urls::READ.into(),
            vec![agent_phone.subject.to_string()].into(),
            &db_phone,
        )
        .await
        .unwrap();
    drive_resource.save(&db_phone).await.unwrap();

    let (node_id, router) = peer::start(db_server.clone()).await.unwrap();
    let ep_phone = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    crate::sync::peer::add_endpoint_addr(&ep_phone, router.endpoint().addr()).unwrap();

    let err =
        peer::sync_drive_with_peer_using(&ep_phone, &node_id.to_string(), &drive, &db_phone, true)
            .await
            .expect_err("without rights the push must report nothing synced");
    assert!(err.to_string().contains("nothing synced"), "got: {err}");
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert!(
        !db_server.has_resource_locally(&drive),
        "a server with no rights must not receive the workspace"
    );

    // Grant the server's agent read on the drive; now it is a destination.
    let mut drive_resource = db_phone.get_resource(&drive.clone().into()).await.unwrap();
    drive_resource
        .set(
            crate::urls::READ.into(),
            vec![
                agent_phone.subject.to_string(),
                server_agent.subject.to_string(),
            ]
            .into(),
            &db_phone,
        )
        .await
        .unwrap();
    drive_resource.save(&db_phone).await.unwrap();

    peer::sync_drive_with_peer_using(&ep_phone, &node_id.to_string(), &drive, &db_phone, true)
        .await
        .expect("pushing a workspace up must not be reported as a failure");

    // The dialer returns once the far side acknowledged its push, but the
    // storage of what it imported can trail that; wait for it to land.
    let landed = wait_until(std::time::Duration::from_secs(10), || async {
        db_server.has_resource_locally(&drive)
    })
    .await;

    assert!(
        landed,
        "the workspace should land once the server may read it"
    );
}

/// Two devices, two different accounts, and nothing shared between them. The
/// dialer proves a valid agent key, so AUTH succeeds — and then `check_read`
/// denies it every subject, because none of them are its to read.
///
/// The sync must say that, not report an empty success: two real devices sat
/// there "synced" and blank, which is the worst way to answer a question.
///
/// It used to be said by refusing any agent that was not the acceptor's own.
/// That answered before asking: a peer holding a drive shared with them, or a
/// server holding one for them, was refused the same way — and a workspace
/// could then only reach a server over HTTP, which is what Iroh is here to
/// avoid. Rights decide, per subject (serverless-p2p Principle 2: one engine,
/// one set of checks, every node). The explanation is for what actually failed.
#[tokio::test]
async fn peer_sync_says_why_when_a_different_agent_may_read_nothing() {
    use crate::sync::peer;

    let db_a = Db::init_temp("xagent_a").await.unwrap();
    let (agent_a, drive) = db_a.setup("Alice").await.unwrap();

    // `create_drive` makes a drive public-read. Alice's is private here, so
    // "nothing is shared with Bob" is the drive's own doing, not the
    // transport's.
    let mut drive_resource = db_a.get_resource(&drive.clone().into()).await.unwrap();
    drive_resource
        .set(
            crate::urls::READ.into(),
            vec![agent_a.subject.to_string()].into(),
            &db_a,
        )
        .await
        .unwrap();
    drive_resource.save(&db_a).await.unwrap();

    // Bob holds his own key: a perfectly valid agent, just not Alice.
    let db_b = Db::init_temp("xagent_b").await.unwrap();
    db_b.setup("Bob").await.unwrap();

    let (node_id_a, router_a) = peer::start(db_a.clone()).await.unwrap();
    let ep_b = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    crate::sync::peer::add_endpoint_addr(&ep_b, router_a.endpoint().addr()).unwrap();

    let result =
        peer::sync_drive_with_peer_using(&ep_b, &node_id_a.to_string(), &drive, &db_b, true).await;

    let error = result.expect_err("an empty sync must not report success");
    let message = error.to_string();
    assert!(
        message.contains("nothing synced"),
        "the failure must say why, got: {message}"
    );

    assert!(
        !db_b.has_resource_locally(&drive),
        "a private drive may not cross to somebody else's device"
    );
}

/// The agent resource (`did:ad:agent:…`) is owned by itself and lives outside
/// every drive's subtree, so drive sync never carries it: a device restored
/// from a secret has the key but a nameless stub agent, and can't see the drives
/// its other devices know about. Same-agent peers now hand each other the agent
/// resource on connect and merge its Loro state.
#[tokio::test]
async fn same_agent_peers_reconcile_the_agent_resource() {
    let pair = setup_pair("agent_reconcile").await;

    // B restored from the secret: it holds the key and the drive DID, but the
    // name only ever existed on A's copy of the agent resource.
    let agent_subject = pair.db_b.get_default_agent().unwrap().subject.to_string();
    let before = pair
        .db_b
        .get_resource(&agent_subject.as_str().into())
        .await
        .unwrap();
    assert!(
        before.get(crate::urls::NAME).is_err(),
        "B starts with a nameless stub agent"
    );

    // Establish the live link (B dials A). Both push their agent on connect.
    sync_b_from_a(&pair).await;

    let db_b = pair.db_b.clone();
    let subject = agent_subject.clone();
    let got_name = wait_until(std::time::Duration::from_secs(10), || {
        let db_b = db_b.clone();
        let subject = subject.clone();
        async move {
            db_b.get_resource(&subject.as_str().into())
                .await
                .ok()
                .and_then(|r| r.get(crate::urls::NAME).ok().map(|v| v.to_string()))
                == Some("Alice".to_string())
        }
    })
    .await;
    assert!(
        got_name,
        "B's agent resource should gain the name A holds, over the live link"
    );
}

/// The scenario behind the account sheet: two devices of one account are
/// connected, and a profile edit made on one shows up on the other without a
/// new connect. The agent resource sits outside every drive, so this is the
/// live path (a `Changed` event on `did:ad:agent:...`), not drive sync.
#[tokio::test]
async fn a_later_edit_of_the_agent_resource_reaches_the_connected_same_agent_peer() {
    let pair = setup_pair("agent_live_edit").await;
    let agent_subject = pair.db_b.get_default_agent().unwrap().subject.to_string();

    async fn name_of(db: &Db, subject: &str) -> Option<String> {
        db.get_resource(&subject.into())
            .await
            .ok()
            .and_then(|r| r.get(crate::urls::NAME).ok().map(|v| v.to_string()))
    }

    // Connect; B learns "Alice" from the connect-time handoff.
    sync_b_from_a(&pair).await;
    wait_for_live_peers(1, std::time::Duration::from_secs(3)).await;
    let first = wait_until(std::time::Duration::from_secs(10), || async {
        name_of(&pair.db_b, &agent_subject).await.as_deref() == Some("Alice")
    })
    .await;
    assert!(first, "B gets the name at connect time");

    // B (the device that dialed) renames the account. Nobody reconnects. B
    // runs the same push loop `peer::start` gives a real device.
    crate::sync::peer::start_live_sync(pair.db_b.clone());
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let mut agent_b = pair
        .db_b
        .get_resource(&agent_subject.as_str().into())
        .await
        .unwrap();
    agent_b
        .set(
            crate::urls::NAME.into(),
            "Bobby".to_string().into(),
            &pair.db_b,
        )
        .await
        .unwrap();
    agent_b.save(&pair.db_b).await.unwrap();

    let live = wait_until(std::time::Duration::from_secs(10), || async {
        name_of(&pair.db_a, &agent_subject).await.as_deref() == Some("Bobby")
    })
    .await;
    assert!(
        live,
        "a later edit of the agent resource must reach the connected same-agent peer, got {:?}",
        name_of(&pair.db_a, &agent_subject).await
    );
}

/// A device hands a server its own agent resource on connect, even though they
/// are different accounts. That is what lets a browser reading from the server
/// later learn whose drives are whose: the agent resource carries `name` and
/// `personalDrive`, lives outside every drive (so drive sync never moves it),
/// and only travels on this handshake. Without it, signing in with a secret
/// leaves the server holding your drive with no way to say it is yours.
#[tokio::test]
async fn a_device_hands_its_agent_resource_to_a_different_account_server() {
    use crate::sync::peer;

    // The server: its own account.
    let db_server = Db::init_temp("agentx_server").await.unwrap();
    let (server_agent, _) = db_server.setup("Server").await.unwrap();

    // The phone: a named account with a drive, whose agent resource carries the
    // name and drive pointer a fresh reader needs.
    let db_phone = Db::init_temp("agentx_phone").await.unwrap();
    let (phone_agent, _drive) = db_phone.setup("Alice").await.unwrap();
    let phone_agent_subject = phone_agent.subject.to_string();

    let (node_id, router) = peer::start(db_server.clone()).await.unwrap();
    let ep_phone = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    crate::sync::peer::add_endpoint_addr(&ep_phone, router.endpoint().addr()).unwrap();

    // The drive is the server's to read (it is the destination), so the sync
    // completes and the live link, which carries the agent resource, opens. A
    // refused drive reports "nothing synced" and opens no link.
    let mut drive_resource = db_phone.get_resource(&_drive.clone().into()).await.unwrap();
    drive_resource
        .set(
            crate::urls::READ.into(),
            vec![
                phone_agent_subject.clone(),
                server_agent.subject.to_string(),
            ]
            .into(),
            &db_phone,
        )
        .await
        .unwrap();
    drive_resource.save(&db_phone).await.unwrap();

    peer::sync_drive_with_peer_using(&ep_phone, &node_id.to_string(), &_drive, &db_phone, true)
        .await
        .expect("sync should not fail");

    // The server should now hold the phone's agent resource, with its name —
    // even though the phone is not the server's account.
    let db_server_c = db_server.clone();
    let subject = phone_agent_subject.clone();
    let landed = wait_until(std::time::Duration::from_secs(10), || {
        let db = db_server_c.clone();
        let subject = subject.clone();
        async move {
            db.get_resource(&subject.as_str().into())
                .await
                .ok()
                .and_then(|r| r.get(crate::urls::NAME).ok().map(|v| v.to_string()))
                == Some("Alice".to_string())
        }
    })
    .await;

    assert!(
        landed,
        "the server should hold the phone's agent resource so a browser can find its drive"
    );
}

/// A peer may hand over its *own* agent resource, and only its own. Now that
/// every connect offers it (not just same-account ones), the boundary that
/// keeps a peer from planting a *stranger's* identity — a forged public key, a
/// `personalDrive` pointing at the attacker's drive — has to hold under that
/// wider traffic. It does, and without a special case: `get_resource`
/// synthesizes an agent resource from its own DID's public key, so the write
/// is always checked against the real agent, and "agents can always edit
/// themselves" admits only the holder of the key. This pins that.
#[tokio::test]
async fn a_peer_cannot_forge_a_third_agents_resource() {
    use crate::agents::{Agent, ForAgent};
    use crate::sync::peer;

    let db_server = Db::init_temp("spoof_server").await.unwrap();
    db_server.setup("Server").await.unwrap();

    // Eve connects as herself; Victim is an account whose key she does not hold.
    let eve = Agent::new(Some("Eve")).unwrap();
    let victim = Agent::new(Some("Victim")).unwrap();

    let mut cache = std::collections::HashMap::new();

    // Eve tries to have Victim's agent resource admitted. She holds no key for
    // it, and check_write against the synthesized victim agent denies her.
    let forged = peer::admitted_for_drive_for_test(
        &db_server,
        &ForAgent::AgentSubject(eve.subject.clone()),
        &victim.subject.to_string(),
        false,
        &mut cache,
    )
    .await;
    assert!(
        !forged,
        "a peer must not write an agent resource it holds no key for"
    );

    // Her own, by contrast, is admitted — the boundary is identity, not a
    // blanket refusal of agent resources.
    let own = peer::admitted_for_drive_for_test(
        &db_server,
        &ForAgent::AgentSubject(eve.subject.clone()),
        &eve.subject.to_string(),
        false,
        &mut cache,
    )
    .await;
    assert!(own, "a peer's own agent resource must be admitted");
}

/// A device that gets its drive by pairing has no active drive of its own: the
/// browser's secret carries a key and nothing else, so neither `create_drive`
/// nor `load_agent_from_secret` ever names one. The auto-connect loop reads the
/// active drive and sleeps while it is `None`, which left two paired phones
/// talking only when a human pressed "Sync now" — never on their own, and never
/// again after a restart.
#[tokio::test]
async fn a_completed_peer_sync_names_the_drive_to_reconnect_to() {
    use crate::sync::peer;

    let db_a = Db::init_temp("active_drive_a").await.unwrap();
    let (agent_a, drive) = db_a.setup("Alice").await.unwrap();

    // Alice's other device: her key, and no idea which drive it belongs to.
    let db_b = Db::init_temp("active_drive_b").await.unwrap();
    let mut agent_b = agent_a.clone();
    agent_b.initial_drive = None;
    db_b.set_default_agent(agent_b);
    assert_eq!(
        db_b.get_active_drive(),
        None,
        "the second device starts out not knowing which drive is hers"
    );

    let (node_id_a, router_a) = peer::start(db_a.clone()).await.unwrap();
    let ep_b = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    crate::sync::peer::add_endpoint_addr(&ep_b, router_a.endpoint().addr()).unwrap();

    peer::sync_drive_with_peer_using(&ep_b, &node_id_a.to_string(), &drive, &db_b, true)
        .await
        .expect("Alice's two devices should sync");

    assert_eq!(
        db_b.get_active_drive().as_deref(),
        Some(drive.as_str()),
        "after syncing a drive, the device must know to dial back for it"
    );

    // Another drive fetched in the background does not move the person there.
    let other = db_a.create_drive("Other").await.unwrap();
    peer::sync_drive_with_peer_using(&ep_b, &node_id_a.to_string(), &other, &db_b, true)
        .await
        .expect("the other drive should sync");
    assert!(db_b.has_resource_locally(&other));
    assert_eq!(db_b.get_active_drive().as_deref(), Some(drive.as_str()));
}

/// A device signed in with the secret (not paired) knows no other device: it
/// finds them through the directory the devices announce in. Here the
/// directory is a fake that names this device and the other one, and the
/// search dials the other over real Iroh and syncs the drive: the resource
/// made on A is on B after one round, and A is live.
#[tokio::test]
async fn a_fresh_device_finds_the_other_through_the_peer_search() {
    use crate::host::peer_search::{
        PeerDialer, PeerDirectory, PeerSearch, PeerSearchSchedule, PeerSearchState,
    };
    use async_trait::async_trait;

    struct Directory(Vec<String>);
    #[async_trait]
    impl PeerDirectory for Directory {
        async fn announced(&self, _drive: &str) -> Result<Vec<String>, String> {
            Ok(self.0.clone())
        }
        async fn announce(&self, _drive: &str, _me: &str) -> Result<(), String> {
            Ok(())
        }
    }
    struct Dialer {
        ep: iroh::Endpoint,
        db: Db,
    }
    #[async_trait]
    impl PeerDialer for Dialer {
        async fn dial(&self, node_id: &str, drive: &str) -> Result<(), String> {
            crate::sync::peer::sync_drive_with_peer_automatically(
                &self.ep, node_id, drive, &self.db, false,
            )
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
        }
        fn live(&self) -> Vec<String> {
            crate::sync::peer::live_peer_ids()
        }
    }

    let pair = setup_pair("peer_search").await;
    let page = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Made on A", None)
        .await
        .unwrap();
    let me = pair.ep_b.id().to_string();

    let search = PeerSearch::new(PeerSearchSchedule::default());
    // The record names B itself first (it announced last), then A.
    let directory = Directory(vec![me.clone(), pair.node_id_a.clone()]);
    let dialer = std::sync::Arc::new(Dialer {
        ep: pair.ep_b.clone(),
        db: pair.db_b.clone(),
    });
    let outcome = search
        .search_once(
            &me,
            std::slice::from_ref(&pair.drive),
            &directory,
            dialer,
            false,
        )
        .await;

    assert_eq!(outcome.dialled, vec![pair.node_id_a.to_lowercase()]);
    // Both ends live in this process and share the live-peer table, so A's
    // side of the link counts as well: connected, to one or two.
    assert!(
        matches!(search.status().state, PeerSearchState::Connected { .. }),
        "{:?}",
        search.status()
    );
    pair.db_b
        .get_resource(&page.as_str().into())
        .await
        .expect("B has the page made on A");
    let known = crate::sync::peer::get_known_peers(&pair.db_b);
    assert_eq!(known.len(), 1, "a device of the same account is remembered");
    assert!(known[0].drives.is_empty(), "but paired for no drive");
}

/// A page was deleted on B, and A never heard of it: the deletion went to a
/// server while A was off. When B dials A, A offers the page again. B keeps it
/// deleted, tells A, and does not report the sync as failed.
#[tokio::test]
async fn a_dialer_passes_on_what_was_deleted_on_it() {
    use crate::sync::{engine, tombstones};

    let pair = setup_pair("dialer_deleted").await;
    let page = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Old page", None)
        .await
        .unwrap();
    sync_b_from_a(&pair).await;
    assert!(pair.db_b.has_resource_locally(&page));

    let subject = crate::Subject::from(page.as_str());
    let agent = pair.db_b.get_default_agent().unwrap();
    let mut commit = crate::commit::CommitBuilder::new(subject.clone());
    commit.destroy(true);
    let stored = pair.db_b.get_resource(&subject).await.unwrap();
    let commit = commit.sign(&agent, &pair.db_b, &stored).await.unwrap();
    let json = commit
        .into_resource(&pair.db_b)
        .await
        .unwrap()
        .to_json_ad(None)
        .unwrap();
    engine::ingest_commit_json(&pair.db_b, &json, &engine::CommitIngestOpts::peer())
        .await
        .unwrap();
    assert!(tombstones::destroy_envelope(&pair.db_b, &page).is_some());

    sync_b_from_a(&pair).await;
    assert!(!pair.db_b.has_resource_locally(&page));
    let gone = wait_until(std::time::Duration::from_secs(10), || async {
        !pair.db_a.has_resource_locally(&page)
    })
    .await;
    assert!(gone, "A still has the page that was deleted on B");
}

/// B holds a page again after a signed deletion of it. The old deletion is
/// stale, so B does not pass it on to A.
#[tokio::test]
async fn a_dialer_does_not_pass_on_a_deletion_of_what_it_holds() {
    use crate::sync::{engine, tombstones};

    let pair = setup_pair("dialer_holds_deleted").await;
    let page = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Back again", None)
        .await
        .unwrap();
    sync_b_from_a(&pair).await;

    let subject = crate::Subject::from(page.as_str());
    let agent = pair.db_b.get_default_agent().unwrap();
    let stored = pair.db_b.get_resource(&subject).await.unwrap();
    let mut commit = crate::commit::CommitBuilder::new(subject.clone());
    commit.destroy(true);
    let commit = commit.sign(&agent, &pair.db_b, &stored).await.unwrap();
    let json = commit
        .into_resource(&pair.db_b)
        .await
        .unwrap()
        .to_json_ad(None)
        .unwrap();
    engine::ingest_commit_json(&pair.db_b, &json, &engine::CommitIngestOpts::peer())
        .await
        .unwrap();
    // Only the stored copy: the page is not in B's version vectors, so A
    // offers it again.
    pair.db_b
        .kv
        .insert(
            crate::db::trees::Tree::Resources,
            page.as_bytes(),
            &pair
                .db_a
                .kv
                .get(crate::db::trees::Tree::Resources, page.as_bytes())
                .unwrap()
                .unwrap(),
        )
        .unwrap();
    assert!(pair.db_b.has_resource_locally(&page));
    assert!(tombstones::destroy_envelope(&pair.db_b, &page).is_some());

    // Nothing else differs, and that is no failure.
    sync_b_from_a(&pair).await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    assert!(pair.db_a.has_resource_locally(&page));
}

/// A removed a page without a signed deletion, for example because it moved
/// the content elsewhere. That is A's own housekeeping: B keeps its copy.
#[tokio::test]
async fn an_unsigned_removal_stays_on_the_device_that_made_it() {
    let pair = setup_pair("unsigned_removal").await;
    let page = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Keep me", None)
        .await
        .unwrap();
    sync_b_from_a(&pair).await;
    pair.db_a
        .remove_resource(&page.as_str().into())
        .await
        .unwrap();

    // Every time: there is nothing to exchange, and that is no failure.
    for _ in 0..2 {
        let outcome = sync_b_from_a_outcome(&pair).await;
        assert!(outcome.in_sync, "A does not name the page");
        assert_eq!((outcome.count, outcome.pushed), (0, 0));
    }
    assert!(pair.db_b.has_resource_locally(&page));
    assert!(!crate::sync::tombstones::is_tombstoned(&pair.db_b, &page));
}

/// A holds a page that it also marked as deleted. That mark is wrong, so A
/// does not tell B that the page is gone.
#[tokio::test]
async fn what_a_device_still_holds_is_not_called_deleted() {
    use crate::sync::{engine, protocol, tombstones};

    let db = Db::init_temp("marked_but_held").await.unwrap();
    let (agent, drive) = db.setup("Alice").await.unwrap();
    let held = db
        .create_resource(CANVAS_CLASS, "did:ad:elsewhere", "Held", None)
        .await
        .unwrap();
    let gone = db
        .create_resource(CANVAS_CLASS, &drive, "Gone", None)
        .await
        .unwrap();
    tombstones::record_tombstone(&db, &held);
    db.remove_resource(&gone.as_str().into()).await.unwrap();

    let theirs = [&held, &gone].map(|s| (s.clone(), vec![0, 1])).into();
    let agent = crate::agents::ForAgent::AgentSubject(agent.subject);
    let wire = engine::WireScheme::CANONICAL.with_unsigned_removals();
    let frames = engine::handle_sync_vv_filtered(
        &drive,
        "",
        &["1".into()],
        &theirs,
        None,
        &db,
        &agent,
        wire,
        false,
    )
    .await;
    let diff = protocol::decode_sync_diff(&frames[0][1..]).unwrap();
    assert_eq!(diff.remove, [gone]);
}

/// Deleting a page signs one deletion. What was under it goes on the other
/// device too, because the signed deletion removes it there.
#[tokio::test]
async fn a_signed_deletion_takes_what_was_under_it() {
    use crate::sync::engine;

    let pair = setup_pair("signed_cascade").await;
    let parent = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Parent", None)
        .await
        .unwrap();
    let mut children = Vec::new();
    for i in 0..5 {
        children.push(
            pair.db_a
                .create_resource(CANVAS_CLASS, &parent, &format!("Child {i}"), None)
                .await
                .unwrap(),
        );
    }
    sync_b_from_a(&pair).await;
    assert!(children.iter().all(|c| pair.db_b.has_resource_locally(c)));

    let subject = crate::Subject::from(parent.as_str());
    let agent = pair.db_a.get_default_agent().unwrap();
    let mut commit = crate::commit::CommitBuilder::new(subject.clone());
    commit.destroy(true);
    let stored = pair.db_a.get_resource(&subject).await.unwrap();
    let commit = commit.sign(&agent, &pair.db_a, &stored).await.unwrap();
    let json = commit
        .into_resource(&pair.db_a)
        .await
        .unwrap()
        .to_json_ad(None)
        .unwrap();
    engine::ingest_commit_json(&pair.db_a, &json, &engine::CommitIngestOpts::peer())
        .await
        .unwrap();

    sync_b_from_a(&pair).await;
    assert!(!pair.db_b.has_resource_locally(&parent));
    for child in &children {
        assert!(!pair.db_b.has_resource_locally(child));
    }
}

/// A packs the messages of an old AI chat into a log page. B still has the old
/// messages, and must not end up with a chat that has neither.
#[tokio::test]
async fn packing_an_ai_chat_on_one_device_keeps_it_on_the_other() {
    const AI: &str = "https://atomicdata.dev/01jtjxtsa9syxmfca2zx5gcnmj/";
    let pair = setup_pair("ai_chat_packed").await;
    let a = &pair.db_a;
    let chat = a
        .create_resource(&format!("{AI}class/ai-chat"), &pair.drive, "Chat", None)
        .await
        .unwrap();
    let mut messages = Vec::new();
    for i in 0..3 {
        messages.push(
            a.create_resource(
                &format!("{AI}class/ai-message"),
                &chat,
                &format!("Message {i}"),
                None,
            )
            .await
            .unwrap(),
        );
    }
    let mut resource = a.get_resource(&chat.as_str().into()).await.unwrap();
    resource
        .set_unsafe(
            format!("{AI}property/messages"),
            crate::Value::ResourceArray(messages.iter().map(|m| m.clone().into()).collect()),
        )
        .unwrap();
    let agent = a.get_default_agent().unwrap();
    resource.save_as(&agent, a).await.unwrap();
    sync_b_from_a(&pair).await;
    assert!(messages.iter().all(|m| pair.db_b.has_resource_locally(m)));

    // The app packs them when it opens the store, so nobody hears of it live.
    for id in crate::sync::peer::live_peer_ids() {
        crate::sync::peer::remove_live_peer_any(&id);
    }
    a.migrate_ai_chats().await.unwrap();
    assert!(messages.iter().all(|m| !a.has_resource_locally(m)));

    let outcome = sync_b_from_a_outcome(&pair).await;
    assert_eq!(outcome.count, 2, "the page, and the chat without its list");
    let mut entries = 0;
    for page in pair.db_b.all_resources(false) {
        if crate::hierarchy::is_chat_log(&page) {
            let page = pair.db_b.get_resource(page.get_subject()).await.unwrap();
            entries += page.build_state_doc().unwrap().entries().len();
        }
    }
    assert_eq!(entries, 3, "B can read the whole chat");
    assert!(
        messages.iter().all(|m| pair.db_b.has_resource_locally(m)),
        "what A replaced is not deleted on B"
    );

    // A does not take the old messages back, and nothing is left to exchange.
    let outcome = sync_b_from_a_outcome(&pair).await;
    assert_eq!(outcome.count, 0);
    assert!(messages.iter().all(|m| !a.has_resource_locally(m)));
}

// ---- Invites redeemed at the inviter's device (no server) ----

/// Alice's device (a router), a private drive of hers with one document, and
/// Bob: another agent with his own store and endpoint.
struct InvitePair {
    db_a: Db,
    agent_a: crate::agents::Agent,
    db_b: Db,
    agent_b: crate::agents::Agent,
    drive: String,
    doc: String,
    node_id_a: String,
    _router_a: Router,
    ep_b: iroh::Endpoint,
}

async fn invite_pair(prefix: &str) -> InvitePair {
    use crate::sync::peer;

    let db_a = Db::init_temp(&format!("{prefix}_a")).await.unwrap();
    let (agent_a, drive) = db_a.setup("Alice").await.unwrap();
    // `create_drive` makes a drive public-read; the invite must be what lets
    // Bob in, so Alice's is private.
    let mut drive_resource = db_a.get_resource(&drive.clone().into()).await.unwrap();
    drive_resource
        .set(
            crate::urls::READ.into(),
            vec![agent_a.subject.to_string()].into(),
            &db_a,
        )
        .await
        .unwrap();
    drive_resource.save(&db_a).await.unwrap();
    let doc = db_a
        .create_resource(
            crate::urls::CLASS,
            &drive,
            "Secret Doc",
            Some(vec![
                (
                    crate::urls::DESCRIPTION,
                    crate::Value::String("top secret".into()),
                ),
                (
                    crate::urls::SHORTNAME,
                    crate::Value::Slug("secret-doc".into()),
                ),
            ]),
        )
        .await
        .unwrap();

    let db_b = Db::init_temp(&format!("{prefix}_b")).await.unwrap();
    let (agent_b, _) = db_b.setup("Bob").await.unwrap();

    let (node_id_a, router_a) = peer::start(db_a.clone()).await.unwrap();
    let ep_b = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    crate::sync::peer::add_endpoint_addr(&ep_b, router_a.endpoint().addr()).unwrap();

    InvitePair {
        db_a,
        agent_a,
        db_b,
        agent_b,
        drive,
        doc,
        node_id_a: node_id_a.to_string(),
        _router_a: router_a,
        ep_b,
    }
}

fn token_for(
    pair: &InvitePair,
    signer: &crate::agents::Agent,
    write: bool,
    expires: i64,
) -> String {
    crate::invite_token::InviteToken::new(pair.drive.clone(), write, expires, signer, None)
        .unwrap()
        .encode()
        .unwrap()
}

fn in_an_hour() -> i64 {
    crate::utils::now() + 3_600_000
}

async fn lists(db: &Db, drive: &str, property: &str, agent: &crate::agents::Agent) -> bool {
    db.get_resource(&drive.into())
        .await
        .unwrap()
        .get(property)
        .map(|v| v.to_string().contains(agent.subject.as_str()))
        .unwrap_or(false)
}

/// The whole path: Bob is refused before the invite, redeems it at Alice's
/// node by node id (no pkarr, no server), and then syncs the drive from it.
#[tokio::test]
async fn e2e_invite_redeemed_at_the_inviters_device_lets_the_invitee_sync() {
    use crate::sync::{invite, peer};

    let p = invite_pair("invite_read").await;

    let before =
        peer::sync_drive_with_peer_using(&p.ep_b, &p.node_id_a, &p.drive, &p.db_b, true).await;
    assert!(before.is_err(), "Bob may read nothing before the invite");
    assert!(!p.db_b.has_resource_locally(&p.doc));

    let token = token_for(&p, &p.agent_a, false, in_an_hour());
    let granted = invite::redeem_at(&p.ep_b, &p.db_b, &p.node_id_a, &token)
        .await
        .expect("Alice's device grants a valid invite");
    assert_eq!(granted.drive, p.drive);
    assert!(!granted.write);
    assert!(lists(&p.db_a, &p.drive, crate::urls::READ, &p.agent_b).await);
    // Alice chose to share with Bob's device, so hers remembers it and dials
    // it too, instead of waiting for Bob to call.
    let bob_node = p.ep_b.id().to_string();
    assert!(peer::get_known_peers(&p.db_a)
        .iter()
        .any(|k| k.node_id == bob_node && k.drives.contains(&p.drive)));
    assert!(
        !lists(&p.db_a, &p.drive, crate::urls::WRITE, &p.agent_b).await,
        "a read invite grants no write"
    );

    let imported = peer::sync_drive_with_peer_using(&p.ep_b, &p.node_id_a, &p.drive, &p.db_b, true)
        .await
        .expect("Bob syncs the drive after the invite");
    assert!(imported > 0);
    let doc = p.db_b.get_resource(&p.doc.as_str().into()).await.unwrap();
    assert_eq!(
        doc.get(crate::urls::NAME).unwrap().to_string(),
        "Secret Doc"
    );

    // Opening the link again changes nothing.
    invite::redeem_at(&p.ep_b, &p.db_b, &p.node_id_a, &token)
        .await
        .expect("a second redemption is harmless");
}

/// Dialing a device normally lets it relay a drive of ours on our authority.
/// One we only know through a read invite must not write with that.
#[tokio::test]
async fn e2e_dialing_a_read_invitee_back_gives_it_no_write_access() {
    use crate::sync::{invite, peer};

    let p = invite_pair("invite_dial_back").await;
    let (node_b, router_b) = peer::start(p.db_b.clone()).await.unwrap();
    let node_b = node_b.to_string();
    peer::add_endpoint_addr(router_b.endpoint(), p._router_a.endpoint().addr()).unwrap();
    peer::add_endpoint_addr(p._router_a.endpoint(), router_b.endpoint().addr()).unwrap();
    let token = token_for(&p, &p.agent_a, false, in_an_hour());
    invite::redeem_at(router_b.endpoint(), &p.db_b, &p.node_id_a, &token)
        .await
        .unwrap();
    peer::sync_drive_with_peer_using(router_b.endpoint(), &p.node_id_a, &p.drive, &p.db_b, true)
        .await
        .unwrap();

    let planted = p
        .db_b
        .create_resource(
            "https://atomicdata.dev/classes/Folder",
            &p.drive,
            "Planted",
            None,
        )
        .await
        .unwrap();
    let _ =
        peer::sync_drive_with_peer_using(p._router_a.endpoint(), &node_b, &p.drive, &p.db_a, true)
            .await;
    assert!(peer::is_paired_peer(&p.db_a, &node_b));
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert!(
        !p.db_a.has_resource_locally(&planted),
        "a read invitee wrote into the drive"
    );
}

#[tokio::test]
async fn e2e_a_write_invite_makes_the_invitee_a_reader_and_writer() {
    use crate::sync::invite;

    let p = invite_pair("invite_write").await;
    let token = token_for(&p, &p.agent_a, true, in_an_hour());
    let granted = invite::redeem_at(&p.ep_b, &p.db_b, &p.node_id_a, &token)
        .await
        .unwrap();
    assert!(granted.write);
    assert!(lists(&p.db_a, &p.drive, crate::urls::WRITE, &p.agent_b).await);
    assert!(lists(&p.db_a, &p.drive, crate::urls::READ, &p.agent_b).await);
}

/// Alice's node holds the drive but not Carol's key: it cannot sign for her,
/// so a token Carol signed is refused even though the signature is genuine.
#[tokio::test]
async fn e2e_an_invite_signed_by_another_agent_is_refused() {
    use crate::sync::invite;

    let p = invite_pair("invite_stranger").await;
    let carol = crate::agents::Agent::new(Some("carol")).unwrap();
    let token = token_for(&p, &carol, true, in_an_hour());

    let err = invite::redeem_at(&p.ep_b, &p.db_b, &p.node_id_a, &token)
        .await
        .expect_err("a token from someone this device is not must be refused");
    assert!(err.reached, "{err}");
    assert!(err.message.contains("did not make this invite"), "{err}");
    assert!(!lists(&p.db_a, &p.drive, crate::urls::READ, &p.agent_b).await);
    assert!(!lists(&p.db_a, &p.drive, crate::urls::WRITE, &p.agent_b).await);
}

#[tokio::test]
async fn e2e_a_tampered_invite_is_refused() {
    use crate::sync::invite;

    let p = invite_pair("invite_tampered").await;
    let token = token_for(&p, &p.agent_a, false, in_an_hour());
    let mut forged = crate::invite_token::InviteToken::decode(&token).unwrap();
    forged.write = true;
    let err = invite::redeem_at(&p.ep_b, &p.db_b, &p.node_id_a, &forged.encode().unwrap())
        .await
        .expect_err("an edited token must not verify");
    assert!(err.message.contains("damaged"), "{err}");
    assert!(!lists(&p.db_a, &p.drive, crate::urls::WRITE, &p.agent_b).await);
}

/// Expiry is judged by the responder too, not only by the dialer: the
/// dialer's clock or code cannot be trusted.
#[tokio::test]
async fn e2e_an_expired_invite_is_refused_by_both_ends() {
    use crate::sync::{invite, protocol};

    let p = invite_pair("invite_expired").await;
    let token = token_for(&p, &p.agent_a, false, crate::utils::now() - 1_000);

    // The dialer says so without dialling.
    let err = invite::redeem_at(&p.ep_b, &p.db_b, &p.node_id_a, &token)
        .await
        .expect_err("expired");
    assert!(!err.reached);
    assert_eq!(err.message, invite::EXPIRED);

    // The responder says so to a dialer that does not check.
    let frame = protocol::encode_invite(&token);
    let answer = invite::serve(
        &frame[1..],
        &p.db_a,
        &ForAgent::AgentSubject(p.agent_b.subject.clone()),
    )
    .await;
    let error = protocol::decode_error(&answer[0][1..]).expect("an ERROR frame");
    assert_eq!(error.code, protocol::error_code::INVITE_REFUSED);
    assert_eq!(error.message, invite::EXPIRED);
    assert!(!lists(&p.db_a, &p.drive, crate::urls::READ, &p.agent_b).await);
}

#[tokio::test]
async fn e2e_an_invite_without_a_reachable_device_says_the_device_is_offline() {
    use crate::sync::invite;

    let p = invite_pair("invite_offline").await;
    let token = token_for(&p, &p.agent_a, false, in_an_hour());
    let err = invite::redeem_at_any(&p.ep_b, &p.db_b, &[], &token)
        .await
        .expect_err("no devices");
    assert!(!err.reached);
    assert_eq!(err.message, invite::OFFLINE);

    // A refusal from a device that answered is reported in preference to
    // "offline" from one that did not.
    let carol = crate::agents::Agent::new(Some("carol")).unwrap();
    let stranger = token_for(&p, &carol, false, in_an_hour());
    let err = invite::redeem_at_any(
        &p.ep_b,
        &p.db_b,
        std::slice::from_ref(&p.node_id_a),
        &stranger,
    )
    .await
    .expect_err("refused");
    assert!(err.reached);
}

/// Alice replaced her key on this device. The other one has not heard of it, and
/// learns it from her log, which comes before the `AUTH`.
#[tokio::test(flavor = "multi_thread")]
async fn e2e_a_replaced_key_is_learned_from_the_owner_and_refused_from_the_thief() {
    let pair = setup_pair("iroh_key_replaced").await;
    let alice = Owner::of(pair.db_a.get_default_agent().unwrap());
    for db in [&pair.db_a, &pair.db_b] {
        db.set_accept_agent_logs(true);
    }
    pair.db_b.merge_agent_log(&alice.log(1), true).unwrap();
    pair.db_b.set_default_agent(alice.agent(1));
    // A device of somebody else, where Alice has her drive.
    let other = crate::agents::Agent::new(Some("Node")).unwrap();
    pair.db_a.set_default_agent(other);

    sync_b_from_a(&pair).await;
    let held = pair.db_a.agent_log(&alice.id()).unwrap();
    assert_eq!(held, Some(alice.log(1)));

    let thief = Db::init_temp("iroh_key_replaced_thief").await.unwrap();
    thief.set_default_agent(alice.agent(0));
    let dialed = crate::sync::peer::sync_drive_with_peer_using(
        &pair.ep_b,
        &pair.node_id_a,
        &pair.drive,
        &thief,
        true,
    );
    dialed.await.unwrap_err();
    assert!(!thief.has_resource_locally(&pair.drive));
}

/// Alice replaced her key because device A was stolen. Device B was paired with
/// it, and somebody who is paired is trusted with the drive whoever they are.
struct Stolen {
    pair: IrohPair,
}

impl Stolen {
    async fn new(name: &str) -> Self {
        let pair = setup_pair(name).await;
        let alice = Owner::of(pair.db_a.get_default_agent().unwrap());
        sync_b_from_a(&pair).await;
        pair.db_b.set_accept_agent_logs(true);
        pair.db_b.merge_agent_log(&alice.log(1), true).unwrap();
        pair.db_b.set_default_agent(alice.agent(1));
        // The thief's software takes whoever calls.
        pair.db_a.set_accept_agent_logs(true);
        let stolen = Self { pair };
        // The link that was open proved the old key.
        let second = std::time::Duration::from_secs(1);
        assert!(wait_until(10 * second, || async { !stolen.is_paired() }).await);
        // As if there was none at the time.
        let (db, node) = (&stolen.pair.db_b, &stolen.pair.node_id_a);
        crate::sync::peer::add_known_peer_for_drive(db, node, "A", &stolen.pair.drive);
        stolen
    }

    fn is_paired(&self) -> bool {
        crate::sync::peer::is_paired_peer(&self.pair.db_b, &self.pair.node_id_a)
    }

    /// The thief edits on the stolen device, and B dials it by itself, as it
    /// does for a device it was paired with. Whether B took the edit.
    async fn gets_in(&self) -> bool {
        let pair = &self.pair;
        let made = pair
            .db_a
            .create_resource(crate::urls::FOLDER, &pair.drive, "by the thief", None)
            .await
            .unwrap();
        let (ep, node, db) = (&pair.ep_b, &pair.node_id_a, &pair.db_b);
        let _ =
            crate::sync::peer::sync_drive_with_peer_automatically(ep, node, &pair.drive, db, true)
                .await;
        pair.db_b.has_resource_locally(&made)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn e2e_a_paired_device_with_a_replaced_key_is_no_longer_trusted() {
    let stolen = Stolen::new("iroh_stolen_answers").await;
    assert!(!stolen.gets_in().await);
    assert!(!stolen.is_paired());

    // Another agent, or none, does not bring the trust back.
    let other = crate::agents::Agent::new(Some("other")).unwrap();
    stolen.pair.db_a.set_default_agent(other);
    assert!(!stolen.gets_in().await);
    assert!(!stolen.is_paired());
}

/// The same when the stolen device is the one that dials, here B.
#[tokio::test(flavor = "multi_thread")]
async fn e2e_a_paired_device_that_dials_with_a_replaced_key_is_no_longer_trusted() {
    use crate::sync::peer;
    let pair = setup_pair("iroh_stolen_dials").await;
    let alice = Owner::of(pair.db_a.get_default_agent().unwrap());
    let thief = pair.ep_b.id().to_string();
    let paired = || peer::is_paired_peer(&pair.db_a, &thief);
    peer::add_known_peer_for_drive(&pair.db_a, &thief, "B", &pair.drive);
    sync_b_from_a(&pair).await;
    assert!(paired());

    pair.db_a.set_accept_agent_logs(true);
    pair.db_a.merge_agent_log(&alice.log(1), true).unwrap();
    pair.db_a.set_default_agent(alice.agent(1));
    let (ep, node, db) = (&pair.ep_b, &pair.node_id_a, &pair.db_b);
    let dialed = peer::sync_drive_with_peer_using(ep, node, &pair.drive, db, true).await;
    dialed.unwrap_err();
    let second = std::time::Duration::from_secs(1);
    assert!(wait_until(10 * second, || async { !paired() }).await);
}

/// A link that was opened with a stolen key ends when the key is replaced.
#[tokio::test(flavor = "multi_thread")]
async fn e2e_an_open_link_ends_when_its_key_is_replaced() {
    let pair = setup_pair("iroh_key_replaced_open").await;
    let alice = Owner::of(pair.db_a.get_default_agent().unwrap());
    sync_b_from_a(&pair).await;
    let thief = pair.ep_b.id().to_string();
    let linked = || crate::sync::peer::live_peer_ids().contains(&thief);
    let second = std::time::Duration::from_secs(1);
    assert!(wait_until(10 * second, || async { linked() }).await);

    pair.db_a.set_accept_agent_logs(true);
    pair.db_a.merge_agent_log(&alice.log(1), true).unwrap();
    assert!(wait_until(10 * second, || async { !linked() }).await);
}

async fn sync_b_from_a_outcome(pair: &IrohPair) -> crate::sync::peer::PeerSyncOutcome {
    crate::sync::peer::sync_drive_with_peer_using_outcome(
        &pair.ep_b,
        &pair.node_id_a,
        &pair.drive,
        &pair.db_b,
        true,
    )
    .await
    .expect("B→A sync should succeed")
}

/// Two nodes that hold the same drive: the hash-first probe is answered with
/// `SYNC_OK`, so the initiator never sends its version vectors, and both
/// sides still end in live mode.
#[tokio::test]
async fn e2e_probe_hit_skips_the_version_vector_table() {
    use crate::sync::peer;

    let pair = setup_pair("e2e_probe_hit").await;
    pair.db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Seed", None)
        .await
        .unwrap();

    // The first sync has to move the seed, so the probe cannot hit.
    let first = sync_b_from_a_outcome(&pair).await;
    assert!(!first.probe_hit, "B held nothing: the probe must miss");
    assert!(first.count > 0);

    // Let both sides settle (the live link of the first sync is replaced).
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

    let second = sync_b_from_a_outcome(&pair).await;
    assert!(second.in_sync, "a level drive is acked in sync");
    assert!(
        second.probe_hit,
        "level drives must be settled by the probe alone"
    );
    assert_eq!(second.count, 0);
    assert_eq!(second.pushed, 0);

    // Both ends reached live mode after a probe-only exchange.
    wait_for_live_peers(2, std::time::Duration::from_secs(5)).await;
    assert!(
        !peer::live_peer_ids().is_empty(),
        "initiator must be live after a probe hit"
    );
    let late = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "After probe", None)
        .await
        .unwrap();
    let live_ok = wait_until(std::time::Duration::from_secs(5), || async {
        pair.db_b.get_resource(&late.as_str().into()).await.is_ok()
    })
    .await;
    assert!(
        live_ok,
        "the accept side must stream live updates after a probe hit"
    );
}

/// A probe that misses is followed by the full `SYNC`, and the exchange
/// reconciles both ways.
#[tokio::test]
async fn e2e_probe_miss_falls_back_to_full_sync() {
    let pair = setup_pair("e2e_probe_miss").await;
    let canvas_a = pair
        .db_a
        .create_resource(CANVAS_CLASS, &pair.drive, "Canvas A", None)
        .await
        .unwrap();
    let canvas_b = pair
        .db_b
        .create_resource(CANVAS_CLASS, &pair.drive, "Canvas B", None)
        .await
        .unwrap();

    let outcome = sync_b_from_a_outcome(&pair).await;
    assert!(!outcome.probe_hit, "the drives differ: the probe must miss");
    assert!(!outcome.in_sync);
    assert!(outcome.count > 0);

    pair.db_b
        .get_resource(&canvas_a.as_str().into())
        .await
        .expect("B should have A's canvas after the fallback");
    let on_a = wait_until(std::time::Duration::from_secs(5), || async {
        pair.db_a
            .get_resource(&canvas_b.as_str().into())
            .await
            .is_ok()
    })
    .await;
    assert!(on_a, "A should have B's canvas after the fallback");
}

/// A second device signed in with the same secret gets the private drive from
/// the first one, and must learn from it which other drives the person has:
/// `create_drive` records each on the private drive's `drives` list, and that
/// list has to travel with the drive (a signed change, not a local write).
#[tokio::test]
async fn a_drive_created_on_one_device_is_listed_on_the_other() {
    let pair = setup_pair("listed_drive").await;
    let team = pair.db_a.create_drive("Team").await.unwrap();
    pair.db_a.set_active_drive(&pair.drive).unwrap();
    assert!(
        pair.db_a
            .list_drives()
            .await
            .unwrap()
            .iter()
            .any(|d| d.subject == team),
        "A lists the drive it made"
    );

    sync_b_from_a(&pair).await;

    let db_b = pair.db_b.clone();
    let wanted = team.clone();
    let listed = wait_until(std::time::Duration::from_secs(10), || {
        let db_b = db_b.clone();
        let wanted = wanted.clone();
        async move {
            db_b.list_drives()
                .await
                .map(|ds| ds.iter().any(|d| d.subject == wanted))
                .unwrap_or(false)
        }
    })
    .await;
    assert!(
        listed,
        "B lists the drive made on A after syncing the private drive"
    );
}

/// Bob's device, live on a link it dialed to a node that runs as another agent.
struct DialedLink {
    db_node: Db,
    node_agent: crate::agents::Agent,
    db_bob: Db,
    bob: crate::agents::Agent,
    home: String,
    node_id: String,
    _router: Router,
    ep_bob: iroh::Endpoint,
}

async fn dialed_link(prefix: &str) -> DialedLink {
    use crate::sync::peer;

    let db_node = Db::init_temp(&format!("{prefix}_node")).await.unwrap();
    let (node_agent, _) = db_node.setup("Node").await.unwrap();
    let db_bob = Db::init_temp(&format!("{prefix}_bob")).await.unwrap();
    let (bob, home) = db_bob.setup("Bob").await.unwrap();

    let (node_id, router) = peer::start(db_node.clone()).await.unwrap();
    let ep_bob = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .address_lookup(iroh_mdns_address_lookup::MdnsAddressLookup::builder())
        .bind()
        .await
        .unwrap();
    peer::add_endpoint_addr(&ep_bob, router.endpoint().addr()).unwrap();

    DialedLink {
        db_node,
        node_agent,
        db_bob,
        bob,
        home,
        node_id: node_id.to_string(),
        _router: router,
        ep_bob,
    }
}

/// A new drive is private. Lets `reader` read `drive`, and nothing more.
async fn let_read(db: &Db, drive: &str, reader: &crate::agents::Agent) {
    add_to_list(db, drive, crate::urls::READ, reader.subject.as_str()).await;
}

/// Lets `writer` read and change `drive`.
async fn let_write(db: &Db, drive: &str, writer: &crate::agents::Agent) {
    add_to_list(db, drive, crate::urls::WRITE, writer.subject.as_str()).await;
}

async fn add_to_list(db: &Db, drive: &str, list: &str, agent: &str) {
    let mut root = db.get_resource(&drive.into()).await.unwrap();
    let mut agents = root.get(list).unwrap().to_subjects(None).unwrap();
    agents.push(agent.to_string());
    root.set(list.into(), agents.into(), db).await.unwrap();
    root.save_locally(db).await.unwrap();
}

impl DialedLink {
    async fn dial(&self, drive: &str, force: bool) {
        crate::sync::peer::sync_drive_with_peer_using(
            &self.ep_bob,
            &self.node_id,
            drive,
            &self.db_bob,
            force,
        )
        .await
        .expect("Bob syncs the drive with the node");
        wait_for_live_peers(2, std::time::Duration::from_secs(5)).await;
    }

    /// A dial that Bob's app makes by itself, over a new link.
    async fn dial_automatically(&self, drive: &str) -> crate::sync::peer::PeerSyncOutcome {
        let outcome = crate::sync::peer::sync_drive_with_peer_automatically(
            &self.ep_bob,
            &self.node_id,
            drive,
            &self.db_bob,
            true,
        )
        .await
        .expect("Bob's app syncs the drive with the node");
        wait_for_live_peers(2, std::time::Duration::from_secs(5)).await;
        outcome
    }

    /// How `drive` stands on Bob's device. Both devices report to the registry
    /// of this process.
    fn status(&self, drive: &str) -> crate::host::drive_sync::Status {
        use crate::host::drive_sync::{settle, snapshot, Known};
        settle(&self.db_bob);
        snapshot(|_, _| Known::default())
            .into_iter()
            .find(|s| crate::Subject::from(s.drive.as_str()).pure_id() == drive)
            .expect("a status")
    }

    fn last_synced(&self) -> Option<i64> {
        crate::sync::peer::get_known_peers(&self.db_bob)
            .into_iter()
            .find(|p| p.node_id == self.node_id)
            .and_then(|p| p.last_synced)
    }

    /// The drives Bob's device has the node down for. `None` when it does not
    /// know the node.
    fn paired_drives(&self) -> Option<Vec<String>> {
        crate::sync::peer::get_known_peers(&self.db_bob)
            .into_iter()
            .find(|p| p.node_id == self.node_id)
            .map(|p| p.drives)
    }

    /// Send `frame` to Bob over the node's end of the link.
    fn send_to_bob(&self, frame: &[u8]) {
        assert!(crate::sync::peer::send_frame_to_live_peer_for_test(
            &self.ep_bob.id().to_string(),
            frame
        ));
    }

    /// The node sends Bob a state of `subject` in which it is called `name`.
    fn send_rename(&self, subject: &str, name: &str) {
        self.send_to_bob(&crate::sync::protocol::encode_update(
            0,
            0,
            subject,
            None,
            &self.renamed(subject, name),
        ));
    }

    /// Bob's state of `subject`, renamed by someone else.
    fn renamed(&self, subject: &str, name: &str) -> Vec<u8> {
        let key = crate::Subject::from_raw(subject, None).pure_id();
        let stored = self.db_bob.get_loro_snapshot_bytes(&key).unwrap();
        let doc = crate::loro::AtomicLoroDoc::from_snapshot(&stored).unwrap();
        doc.use_fresh_peer().unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String(name.into()))
            .unwrap();
        doc.commit_with_message("rename");
        doc.export_snapshot()
    }

    async fn name_at_bob(&self, subject: &str) -> String {
        self.db_bob
            .get_resource(&subject.into())
            .await
            .unwrap()
            .get(crate::urls::NAME)
            .unwrap()
            .to_string()
    }

    async fn is_renamed_at_bob(&self, subject: &str, name: &str) -> bool {
        wait_until(std::time::Duration::from_secs(5), || async {
            self.name_at_bob(subject).await == name
        })
        .await
    }
}

/// On a link this device dialed, the owner trust covers the drive it dialed
/// for. Frames about another drive of its own are judged on the rights the
/// peer itself has there.
#[tokio::test]
async fn e2e_a_dialed_peer_is_trusted_with_the_dialed_drive_only() {
    use crate::sync::protocol;

    let link = dialed_link("dial_scope").await;
    let shared = link.db_node.create_drive("Shared").await.unwrap();
    let_read(&link.db_node, &shared, &link.bob).await;
    link.dial(&shared, true).await;
    let home = link.home.clone();
    let name_before = link.name_at_bob(&home).await;
    let mut edits = link.db_bob.subscribe_ephemeral();

    // State for the root of Bob's home drive, a new resource below it, and an
    // edit in progress in it.
    link.send_rename(&home, "Not from Bob");
    let new_child = "atomic:new-child-of-home";
    let doc = crate::loro::AtomicLoroDoc::new();
    for property in [crate::urls::PARENT, crate::urls::DRIVE_PROP] {
        doc.set_property(property, &crate::Value::AtomicUrl(home.clone().into()))
            .unwrap();
    }
    doc.set_property(crate::urls::NAME, &crate::Value::String("New".into()))
        .unwrap();
    link.send_to_bob(&protocol::encode_update(
        0,
        0,
        new_child,
        None,
        &doc.export_snapshot(),
    ));
    let node_agent = link.node_agent.subject.to_string();
    let edit = |subject: &str| {
        protocol::encode_ephemeral(
            protocol::ephemeral_kind::DOC,
            subject,
            &node_agent,
            b"edit in progress",
        )
    };
    link.send_to_bob(&edit(&home));

    // The dialed drive, which the node's agent may write, still syncs. Frames
    // are handled in order, so the ones above have been handled by then.
    link.send_to_bob(&edit(&shared));
    link.send_rename(&shared, "Shared, renamed");
    assert!(link.is_renamed_at_bob(&shared, "Shared, renamed").await);

    assert_eq!(link.name_at_bob(&home).await, name_before);
    assert!(link.db_bob.get_resource(&new_child.into()).await.is_err());
    let received = edits.try_recv().expect("the edit in the dialed drive");
    assert_eq!(received.drive, shared);
    assert!(edits.try_recv().is_err(), "only that edit was passed on");
}

/// A node that holds several of Bob's drives relays updates to each drive his
/// device dialed it for, whichever of them the current link was opened with.
/// The node's own agent can read them, and write none of them.
#[tokio::test]
async fn e2e_a_relay_updates_every_drive_it_was_dialed_for() {
    let link = dialed_link("dial_relay").await;
    let first = link.db_bob.create_drive("First").await.unwrap();
    let second = link.db_bob.create_drive("Second").await.unwrap();
    let third = link.db_bob.create_drive("Third").await.unwrap();
    for drive in [&first, &second, &third] {
        let_read(&link.db_bob, drive, &link.node_agent).await;
    }

    link.dial(&first, true).await;
    link.send_rename(&first, "First, relayed");
    assert!(link.is_renamed_at_bob(&first, "First, relayed").await);

    // Refused so far, and that verdict must not outlive the dial below. Frames
    // are handled in order, so it is given once the next rename has landed.
    link.send_rename(&second, "Too early");
    link.send_rename(&first, "First, still relayed");
    assert!(link.is_renamed_at_bob(&first, "First, still relayed").await);
    assert_eq!(link.name_at_bob(&second).await, "Second");

    // Asking for a second drive while the link is up makes it follow that one too.
    link.dial(&second, false).await;
    link.send_rename(&second, "Second, relayed");
    assert!(link.is_renamed_at_bob(&second, "Second, relayed").await);

    // An explicit dial for a third drive replaces the link.
    link.dial(&third, true).await;
    for (drive, name) in [
        (&third, "Third, relayed"),
        (&second, "Second, relayed again"),
        (&first, "First, relayed again"),
    ] {
        link.send_rename(drive, name);
        assert!(link.is_renamed_at_bob(drive, name).await, "{name}");
    }
}

/// A device Bob let in with an invite gets what the drive grants, also when
/// his device is the one that dials: no change that needs his own trust is
/// taken from it, in the exchange or on the live link.
#[tokio::test]
async fn e2e_an_invited_device_that_is_dialed_gets_no_owner_trust() {
    use crate::sync::peer;

    let link = dialed_link("dial_invited").await;
    let drive = link.db_bob.create_drive("Drive").await.unwrap();
    let_read(&link.db_bob, &drive, &link.node_agent).await;
    let shared = link.db_node.create_drive("Shared").await.unwrap();
    let_read(&link.db_node, &shared, &link.bob).await;
    peer::upsert_known_peer(&link.db_bob, &link.node_id, "Node", &drive, true);

    link.dial(&drive, true).await;
    link.dial(&shared, false).await;
    link.send_rename(&drive, "Live");
    // Frames are handled in order.
    link.send_rename(&shared, "Shared, renamed");
    assert!(link.is_renamed_at_bob(&shared, "Shared, renamed").await);
    assert_eq!(link.name_at_bob(&drive).await, "Drive");

    // Now the node has the change itself, so a new exchange offers it.
    let newer = link.renamed(&drive, "Newer at the node");
    crate::sync::ws_apply::apply_state_update(&link.db_node, &drive, &newer)
        .await
        .unwrap();
    link.dial(&drive, true).await;
    assert_eq!(link.name_at_bob(&drive).await, "Drive");
    assert!(peer::is_invited_to(&link.db_bob, &link.node_id, &drive));

    // The same change is taken once Bob pairs with the device himself.
    peer::choose_peer(&link.db_bob, &link.node_id, &drive);
    link.dial(&drive, true).await;
    assert!(link.is_renamed_at_bob(&drive, "Newer at the node").await);
}

/// The app reconnects by itself to a device of the same account for a drive the
/// device was never paired for. The drive syncs on the rights of the account,
/// and the device is not down as paired for it: signed in as someone else, it
/// has the rights of that person. A dial somebody asks for does pair it.
#[tokio::test]
async fn e2e_an_automatic_dial_does_not_pair_the_device_for_the_drive() {
    let link = dialed_link("auto_own").await;
    let first = link.db_bob.create_drive("First").await.unwrap();
    let_read(&link.db_bob, &first, &link.node_agent).await;
    let page = link
        .db_bob
        .create_resource(CANVAS_CLASS, &first, "Page", None)
        .await
        .unwrap();
    let shared = link.db_node.create_drive("Shared").await.unwrap();
    let_read(&link.db_node, &shared, &link.bob).await;

    link.db_node.set_default_agent(link.bob.clone());
    link.dial_automatically(&first).await;
    let has_page = wait_until(std::time::Duration::from_secs(5), || async {
        link.db_node.has_resource_locally(&page)
    })
    .await;
    assert!(has_page, "the drive syncs");
    link.send_rename(&first, "From my other device");
    assert!(link.is_renamed_at_bob(&first, "From my other device").await);
    assert_eq!(link.paired_drives(), Some(vec![]), "known, for no drive");

    // Someone else signs in there. The node has a newer name for the drive,
    // Bob has a new page.
    link.db_node.set_default_agent(link.node_agent.clone());
    let newer = link.renamed(&first, "Newer at the node");
    crate::sync::ws_apply::apply_state_update(&link.db_node, &first, &newer)
        .await
        .unwrap();
    let late = link
        .db_bob
        .create_resource(CANVAS_CLASS, &first, "Late", None)
        .await
        .unwrap();
    link.dial_automatically(&shared).await;
    link.dial_automatically(&first).await;
    let has_late = wait_until(std::time::Duration::from_secs(5), || async {
        link.db_node.has_resource_locally(&late)
    })
    .await;
    assert!(has_late, "Bob's own work still reaches the node");
    // Frames are handled in order, so the first is handled once the second
    // landed.
    link.send_rename(&first, "Relayed");
    link.send_rename(&shared, "Shared, renamed");
    assert!(link.is_renamed_at_bob(&shared, "Shared, renamed").await);
    assert_eq!(link.name_at_bob(&first).await, "From my other device");
    assert_eq!(link.paired_drives(), Some(vec![]));

    link.dial(&first, true).await;
    assert_eq!(link.paired_drives(), Some(vec![first.clone()]));
    assert!(link.is_renamed_at_bob(&first, "Newer at the node").await);
    link.send_rename(&first, "Relayed after all");
    assert!(link.is_renamed_at_bob(&first, "Relayed after all").await);
}

/// A device that the app found by itself has a newer version of Bob's drive.
/// The status says so, whatever synced before or with whom, until Bob has the
/// change: by connecting to that device, or from another one.
#[tokio::test]
async fn e2e_changes_that_were_not_taken_show_until_they_are_here() {
    use crate::host::drive_sync::{begin, Party, State};
    let link = dialed_link("not_taken").await;
    let drive = link.db_bob.create_drive("First").await.unwrap();
    let_read(&link.db_bob, &drive, &link.node_agent).await;
    let other = link.db_bob.create_drive("Other").await.unwrap();
    let_read(&link.db_bob, &other, &link.node_agent).await;
    let change_at_node = async |name: &str| {
        let newer = link.renamed(&drive, name);
        crate::sync::ws_apply::apply_state_update(&link.db_node, &drive, &newer)
            .await
            .unwrap();
        newer
    };

    link.dial(&other, true).await;
    assert!(!link.dial_automatically(&drive).await.not_taken);
    assert_eq!(link.status(&drive).state, State::Done);
    let synced = link.last_synced().expect("the node is paired, for Other");
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;

    let newer = change_at_node("Newer at the node").await;
    let outcome = link.dial_automatically(&drive).await;
    assert!(outcome.not_taken && !outcome.in_sync);
    assert_eq!(link.name_at_bob(&drive).await, "First");
    let status = link.status(&drive);
    assert_eq!(status.state, State::NotTaken);
    assert!(status.connect_to_get && status.name.is_some());
    assert_eq!(link.last_synced(), Some(synced), "not a completed sync");

    // A sync with a server that does not have the change either.
    begin(&drive, Party::server("https://hub.example")).done();
    assert_eq!(link.status(&drive).state, State::NotTaken);
    // One that brings it.
    crate::sync::ws_apply::apply_state_update(&link.db_bob, &drive, &newer)
        .await
        .unwrap();
    assert_eq!(link.status(&drive).state, State::Done);

    // The same for a change over the live link.
    link.send_rename(&drive, "Relayed");
    let shown = wait_until(std::time::Duration::from_secs(5), || async {
        link.status(&drive).state == State::NotTaken
    })
    .await;
    assert!(shown);

    // Bob connects to the device himself.
    change_at_node("Newest at the node").await;
    link.dial(&drive, true).await;
    assert!(link.is_renamed_at_bob(&drive, "Newest at the node").await);
    assert_eq!(link.status(&drive).state, State::Done);
    assert!(link.last_synced() > Some(synced));
}

/// The first transfer of a drive to Bob's new phone was cut off after a chunk.
/// The next dial finishes it like the first would have.
#[tokio::test]
async fn e2e_a_first_transfer_that_was_cut_off_is_finished() {
    use crate::sync::first_transfer;
    let mut link = dialed_link("cut_off").await;
    let drive = link.db_bob.create_drive("First").await.unwrap();
    let_read(&link.db_bob, &drive, &link.node_agent).await;
    let page = link
        .db_bob
        .create_resource(CANVAS_CLASS, &drive, "Page", None)
        .await
        .unwrap();
    link.dial(&drive, true).await;
    let has_page = wait_until(std::time::Duration::from_secs(5), || async {
        link.db_node.has_resource_locally(&page)
    })
    .await;
    assert!(has_page);

    let phone = Db::init_temp("cut_off_phone").await.unwrap();
    phone.set_default_agent(link.bob.clone());
    let root = link.db_bob.get_loro_snapshot_bytes(&drive).unwrap();
    crate::sync::ws_apply::apply_state_update(&phone, &drive, &root)
        .await
        .unwrap();
    first_transfer::started(&phone, &drive).unwrap();
    link.db_bob = phone;

    assert!(!link.dial_automatically(&drive).await.not_taken);
    assert!(link.db_bob.has_resource_locally(&page));
    assert!(!first_transfer::is_unfinished(&link.db_bob, &drive));
}

/// Half a drive arrived on Bob's phone. A device without that drive takes the
/// half, but it can't finish the transfer, also not once the two are level.
#[tokio::test]
async fn e2e_a_device_without_the_drive_does_not_finish_its_first_transfer() {
    use crate::sync::first_transfer;
    let link = dialed_link("half_given").await;
    let drive = link.db_bob.create_drive("Half").await.unwrap();
    link.db_node.set_default_agent(link.bob.clone());
    first_transfer::started(&link.db_bob, &drive).unwrap();

    link.dial_automatically(&drive).await;
    assert!(link.db_node.has_resource_locally(&drive));
    assert!(first_transfer::is_unfinished(&link.db_bob, &drive));
    assert!(link.dial_automatically(&drive).await.in_sync);
    assert!(first_transfer::is_unfinished(&link.db_bob, &drive));
}

/// Bob's phone made his private drive itself. A device that did not have one
/// either says nothing about the real one, also once the two are level.
#[tokio::test]
async fn e2e_a_private_drive_is_only_the_real_one_after_a_device_had_it() {
    let mut link = dialed_link("home_given").await;
    link.db_node.set_default_agent(link.bob.clone());
    let home = link.home.clone();
    let real = link.db_bob.get_loro_snapshot_bytes(&home).unwrap();
    for phone in ["first", "second"] {
        let db = Db::init_temp(&format!("home_given_{phone}")).await.unwrap();
        db.set_default_agent(link.bob.clone());
        db.ensure_private_drive().await.unwrap();
        assert!(!db.holds_private_drive(&home));
        link.db_bob = db;
        if phone == "first" {
            link.dial_automatically(&home).await;
            assert!(!link.db_bob.holds_private_drive(&home), "the node had none");
            assert!(link.dial_automatically(&home).await.in_sync);
            assert!(!link.db_bob.holds_private_drive(&home), "it has this one");
            crate::sync::ws_apply::apply_state_update(&link.db_node, &home, &real)
                .await
                .unwrap();
        } else {
            link.dial_automatically(&home).await;
            assert!(link.db_bob.holds_private_drive(&home));
        }
    }
}

/// A server that was paired for a drive keeps relaying it when the app
/// reconnects by itself, also over a link opened for another drive.
#[tokio::test]
async fn e2e_a_paired_device_keeps_relaying_after_an_automatic_reconnect() {
    let link = dialed_link("auto_relay").await;
    let paired = link.db_bob.create_drive("Paired").await.unwrap();
    let other = link.db_bob.create_drive("Other").await.unwrap();
    for drive in [&paired, &other] {
        let_read(&link.db_bob, drive, &link.node_agent).await;
    }
    link.dial(&paired, true).await;

    // The node learned of a change from another device while Bob was away.
    let newer = link.renamed(&paired, "Changed meanwhile");
    crate::sync::ws_apply::apply_state_update(&link.db_node, &paired, &newer)
        .await
        .unwrap();
    link.dial_automatically(&paired).await;
    assert!(link.is_renamed_at_bob(&paired, "Changed meanwhile").await);
    link.send_rename(&paired, "Relayed");
    assert!(link.is_renamed_at_bob(&paired, "Relayed").await);

    link.dial_automatically(&other).await;
    link.send_rename(&other, "Not paired for this one");
    link.send_rename(&paired, "Relayed again");
    assert!(link.is_renamed_at_bob(&paired, "Relayed again").await);
    assert_eq!(link.name_at_bob(&other).await, "Other");
    assert_eq!(link.paired_drives(), Some(vec![paired]));
}

/// Two people who may both change a drive have not paired their devices. Bob's
/// app finds Anna's by itself, and both get each other's changes: what was made
/// before, and what is made while the link is up.
#[tokio::test]
async fn e2e_two_people_sync_a_shared_drive_without_pairing() {
    let link = dialed_link("auto_shared").await;
    // `peer::start` runs this for the node only.
    crate::sync::peer::start_live_sync(link.db_bob.clone());
    let drive = link.db_node.create_drive("Shared").await.unwrap();
    let_write(&link.db_node, &drive, &link.bob).await;
    let make = async |db: &Db, name: &str| {
        db.create_resource(CANVAS_CLASS, &drive, name, None)
            .await
            .unwrap()
    };
    let arrives = async |db: &Db, page: &str| {
        wait_until(std::time::Duration::from_secs(5), || async {
            db.has_resource_locally(page)
        })
        .await
    };
    // Nothing of it is here yet: the first fetch, from who made it.
    let first = make(&link.db_node, "First").await;
    link.dial_automatically(&drive).await;
    assert!(link.db_bob.has_resource_locally(&first));
    crate::sync::peer::remove_live_peer_any(&link.node_id);

    let by_anna = make(&link.db_node, "By Anna").await;
    let by_bob = make(&link.db_bob, "By Bob").await;
    assert!(!link.dial_automatically(&drive).await.not_taken);
    assert!(arrives(&link.db_bob, &by_anna).await);
    assert!(arrives(&link.db_node, &by_bob).await);

    let live_anna = make(&link.db_node, "By Anna, live").await;
    let live_bob = make(&link.db_bob, "By Bob, live").await;
    assert!(arrives(&link.db_bob, &live_anna).await);
    assert!(arrives(&link.db_node, &live_bob).await);
    assert_eq!(link.paired_drives(), None, "nobody was paired");
}

/// Bob's new phone has nothing of his drive yet.
async fn new_phone(link: &mut DialedLink, name: &str) {
    let phone = Db::init_temp(name).await.unwrap();
    phone.set_default_agent(link.bob.clone());
    link.db_bob = phone;
}

/// Bob's drive with a page, held by the node as well.
async fn drive_at_node(link: &DialedLink) -> (String, String) {
    let drive = link.db_bob.create_drive("Bob's").await.unwrap();
    let_read(&link.db_bob, &drive, &link.node_agent).await;
    let page = link
        .db_bob
        .create_resource(CANVAS_CLASS, &drive, "Page", None)
        .await
        .unwrap();
    link.dial(&drive, true).await;
    let has_page = wait_until(std::time::Duration::from_secs(5), || async {
        link.db_node.has_resource_locally(&page)
    })
    .await;
    assert!(has_page);
    crate::sync::peer::remove_live_peer_any(&link.node_id);
    (drive, page)
}

/// The first fetch of a drive by the app itself, from a device of the same
/// person, from someone else who may change the drive, and from a device whose
/// agent may not. Before the drive is here, nothing here says who may change
/// it, and the state that arrives is not signed as a whole. So the last one
/// can't be told from the others and is taken as well.
#[tokio::test]
async fn e2e_a_first_fetch_takes_the_drive_from_a_device_whose_rights_are_not_known_here() {
    for who in ["own", "writer", "neither"] {
        let mut link = dialed_link(&format!("first_{who}")).await;
        let (drive, page) = drive_at_node(&link).await;
        match who {
            "own" => link.db_node.set_default_agent(link.bob.clone()),
            "writer" => {
                add_to_list(
                    &link.db_bob,
                    &drive,
                    crate::urls::WRITE,
                    link.node_agent.subject.as_str(),
                )
                .await;
                link.dial(&drive, true).await;
            }
            _ => {}
        }
        new_phone(&mut link, &format!("first_{who}_phone")).await;
        assert!(!link.dial_automatically(&drive).await.not_taken, "{who}");
        assert!(link.db_bob.has_resource_locally(&page), "{who}");
        let unfinished = crate::sync::first_transfer::is_unfinished(&link.db_bob, &drive);
        assert!(!unfinished, "{who}");
    }
}

/// The drive's own resource came along with a page earlier, so who may change
/// the drive is known here. The app takes the rest from a device with that
/// right, and not from one without it.
#[tokio::test]
async fn e2e_the_rest_of_a_known_drive_comes_from_who_may_change_it() {
    use crate::sync::first_transfer;
    for may_write in [false, true] {
        let mut link = dialed_link(&format!("rest_of_known_{may_write}")).await;
        let (drive, page) = drive_at_node(&link).await;
        if may_write {
            let_write(&link.db_bob, &drive, &link.node_agent).await;
        }
        let root = link.db_bob.get_loro_snapshot_bytes(&drive).unwrap();
        new_phone(&mut link, &format!("rest_of_known_{may_write}_phone")).await;
        crate::sync::ws_apply::apply_state_update(&link.db_bob, &drive, &root)
            .await
            .unwrap();
        first_transfer::root_only(&link.db_bob, &drive).unwrap();

        let outcome = link.dial_automatically(&drive).await;
        assert_eq!(outcome.not_taken, !may_write);
        assert_eq!(link.db_bob.has_resource_locally(&page), may_write);
        assert_eq!(
            first_transfer::is_unfinished(&link.db_bob, &drive),
            !may_write
        );
        if !may_write {
            // Bob connects to the device himself.
            link.dial(&drive, true).await;
            assert!(link.db_bob.has_resource_locally(&page));
        }
    }
}

/// A page in `drive` that anyone may read.
async fn public_page(db: &Db, drive: &str) -> String {
    let page = db
        .create_resource(CANVAS_CLASS, drive, "Public page", None)
        .await
        .unwrap();
    let mut resource = db.get_resource(&page.as_str().into()).await.unwrap();
    let readers = vec![crate::urls::PUBLIC_AGENT.to_string()];
    resource
        .set(crate::urls::READ.into(), readers.into(), db)
        .await
        .unwrap();
    resource.save_locally(db).await.unwrap();
    page
}

/// The node has nothing of the drive and may read one page of it. Being given
/// that page does not make it a device that had the drive: the transfer that
/// was cut off is not finished, the first time nor once both have the page.
#[tokio::test]
async fn e2e_a_reader_of_one_page_does_not_finish_a_first_transfer() {
    use crate::sync::first_transfer;
    let link = dialed_link("page_unfinished").await;
    let drive = link.db_bob.create_drive("Half").await.unwrap();
    let page = public_page(&link.db_bob, &drive).await;
    first_transfer::started(&link.db_bob, &drive).unwrap();
    for _ in 0..2 {
        link.dial_automatically(&drive).await;
        let has_page = wait_until(std::time::Duration::from_secs(5), || async {
            link.db_node.has_resource_locally(&page)
        })
        .await;
        assert!(has_page);
        assert!(!link.db_node.has_resource_locally(&drive));
        assert!(first_transfer::is_unfinished(&link.db_bob, &drive));
        crate::sync::peer::remove_live_peer_any(&link.node_id);
    }
}

/// The same for a private drive that was made on this device while the real one
/// had not arrived.
#[tokio::test]
async fn e2e_a_reader_of_one_page_does_not_vouch_for_a_private_drive() {
    let mut link = dialed_link("page_home").await;
    let home = link.home.clone();
    let db = Db::init_temp("page_home_phone").await.unwrap();
    db.set_default_agent(link.bob.clone());
    db.ensure_private_drive().await.unwrap();
    public_page(&db, &home).await;
    link.db_bob = db;
    for _ in 0..2 {
        link.dial_automatically(&home).await;
        assert!(!link.db_node.has_resource_locally(&home));
        assert!(!link.db_bob.holds_private_drive(&home));
        crate::sync::peer::remove_live_peer_any(&link.node_id);
    }
}

/// A public drive syncs with any device: the first time, the rest of one that
/// is known here, and what came later.
#[tokio::test]
async fn e2e_a_public_drive_syncs_with_a_device_without_rights_of_its_own() {
    use crate::sync::first_transfer;
    for root_is_here in [false, true] {
        let mut link = dialed_link(&format!("auto_public_{root_is_here}")).await;
        let drive = link.db_bob.create_drive("Public").await.unwrap();
        add_to_list(
            &link.db_bob,
            &drive,
            crate::urls::READ,
            crate::urls::PUBLIC_AGENT,
        )
        .await;
        for name in ["First", "Second"] {
            let page = link
                .db_bob
                .create_resource(CANVAS_CLASS, &drive, name, None)
                .await
                .unwrap();
            link.dial_automatically(&drive).await;
            let landed = wait_until(std::time::Duration::from_secs(5), || async {
                link.db_node.has_resource_locally(&page)
            })
            .await;
            assert!(landed, "{name}");
        }
        crate::sync::peer::remove_live_peer_any(&link.node_id);

        let root = link.db_bob.get_loro_snapshot_bytes(&drive).unwrap();
        let held =
            crate::sync::engine::collect_drive_subjects(&link.db_bob, &drive.as_str().into())
                .await
                .len();
        new_phone(&mut link, &format!("auto_public_{root_is_here}_phone")).await;
        if root_is_here {
            crate::sync::ws_apply::apply_state_update(&link.db_bob, &drive, &root)
                .await
                .unwrap();
            first_transfer::root_only(&link.db_bob, &drive).unwrap();
        }
        assert!(!link.dial_automatically(&drive).await.not_taken);
        let here =
            crate::sync::engine::collect_drive_subjects(&link.db_bob, &drive.as_str().into())
                .await
                .len();
        assert_eq!(here, held);
    }
}

/// State on a live link is held to the id it names, as in a push.
#[tokio::test]
async fn e2e_a_live_property_matches_the_hash_in_its_id() {
    use crate::sync::protocol;

    let link = dialed_link("live_property_identity").await;
    let drive = link.db_node.create_drive("Shared").await.unwrap();
    let_read(&link.db_node, &drive, &link.bob).await;
    link.dial(&drive, true).await;

    let id = crate::property_identity::property_id(&drive, "size", crate::urls::INTEGER).unwrap();
    let send = |datatype: &str| {
        let doc = crate::loro::AtomicLoroDoc::new();
        for (property, value) in [
            (
                crate::urls::PARENT,
                crate::Value::AtomicUrl(drive.clone().into()),
            ),
            (crate::urls::SHORTNAME, crate::Value::Slug("size".into())),
            (
                crate::urls::DATATYPE_PROP,
                crate::Value::AtomicUrl(datatype.into()),
            ),
        ] {
            doc.set_property(property, &value).unwrap();
        }
        link.send_to_bob(&protocol::encode_update(
            0,
            0,
            &id,
            None,
            &doc.export_snapshot(),
        ));
    };

    send(crate::urls::STRING);
    // Handled in order: once this has landed, so would the one above have.
    link.send_rename(&drive, "Shared, renamed");
    assert!(link.is_renamed_at_bob(&drive, "Shared, renamed").await);
    assert!(link.db_bob.get_resource(&id.as_str().into()).await.is_err());

    send(crate::urls::INTEGER);
    let landed = wait_until(std::time::Duration::from_secs(5), || async {
        link.db_bob.get_resource(&id.as_str().into()).await.is_ok()
    })
    .await;
    assert!(landed, "a property that matches its id is stored");
}

// ── App streams ─────────────────────────────────────────────────────────

#[tokio::test(flavor = "multi_thread")]
async fn app_stream_messages_and_datagrams_between_devices_of_a_drive() {
    use crate::sync::app_stream;

    let pair = setup_pair("app_stream_ok").await;
    let mut incoming = app_stream::listen("test/echo");

    let dialer = app_stream::dial_using(
        &pair.ep_b,
        &pair.db_b,
        &pair.node_id_a,
        &pair.drive,
        "test/echo",
    )
    .await
    .expect("an agent that may read the drive opens the channel");
    let responder = tokio::time::timeout(std::time::Duration::from_secs(5), incoming.recv())
        .await
        .expect("the listener gets the connection")
        .expect("listener open");
    assert_eq!(responder.channel, "test/echo");
    assert_eq!(
        responder.drive,
        crate::identifiers::canonicalize_scheme(&pair.drive)
    );
    assert_eq!(
        responder.peer_agent,
        pair.db_b.get_default_agent().unwrap().subject.to_string()
    );

    dialer.send_message(b"hello").await.unwrap();
    assert_eq!(responder.recv_message().await.unwrap().unwrap(), b"hello");
    responder.send_message(b"back").await.unwrap();
    assert_eq!(dialer.recv_message().await.unwrap().unwrap(), b"back");

    assert!(responder.max_datagram_size().unwrap_or(0) >= 1000);
    // Datagrams may be lost, even locally: send a few, expect one.
    let got = tokio::spawn(async move {
        tokio::time::timeout(std::time::Duration::from_secs(5), dialer.read_datagram())
            .await
            .expect("a datagram arrives")
            .unwrap()
    });
    // The reader drops the dialer (and so the connection) once one arrived.
    for _ in 0..20 {
        if got.is_finished() {
            break;
        }
        responder.send_datagram(vec![7u8; 60]).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(got.await.unwrap(), vec![7u8; 60]);
    app_stream::unlisten("test/echo");
}

#[tokio::test(flavor = "multi_thread")]
async fn app_stream_refuses_an_agent_without_read_rights_and_unknown_channels() {
    use crate::sync::app_stream;

    let pair = setup_pair("app_stream_refused").await;
    let _incoming = app_stream::listen("test/private");

    // A stranger: its own agent, not in the drive's rights.
    let db_c = Db::init_temp("app_stream_refused_c").await.unwrap();
    db_c.setup("Mallory").await.unwrap();
    let err = app_stream::dial_using(
        &pair.ep_b,
        &db_c,
        &pair.node_id_a,
        &pair.drive,
        "test/private",
    )
    .await
    .expect_err("a stranger is refused");
    assert!(err.to_string().contains("may not read"), "{err}");

    // The right agent, but nobody listens on that channel.
    let err = app_stream::dial_using(
        &pair.ep_b,
        &pair.db_b,
        &pair.node_id_a,
        &pair.drive,
        "test/nobody",
    )
    .await
    .expect_err("an unknown channel is refused");
    assert!(err.to_string().contains("Nobody listens"), "{err}");
    app_stream::unlisten("test/private");
}

/// Two devices make the same slot (`crate::slot`) before they meet, and each
/// adds something to its list. One peer sync later both have one slot with
/// both items, and agree on when it was made.
#[tokio::test]
async fn e2e_a_slot_made_on_both_peers_merges() {
    let pair = setup_pair("e2e_slot").await;
    let list = crate::urls::RECOMMENDS;
    let seed = crate::slot::SlotSeed::new(
        &pair.drive,
        "tasks",
        "Tasks",
        &[crate::urls::FOLDER],
        vec![(list, crate::Value::ResourceArray(vec![]))],
    )
    .unwrap();
    // B has the drive, not what is in it.
    sync_b_from_a(&pair).await;
    for peer in crate::sync::peer::live_peer_ids() {
        crate::sync::peer::remove_live_peer_any(&peer);
    }

    let id = seed.id().unwrap();
    for (db, item) in [(&pair.db_a, "atomic:a"), (&pair.db_b, "atomic:b")] {
        let made = crate::slot::ensure_slot_if(db, &seed, None, true).await;
        assert_eq!(made.unwrap().as_ref(), Some(&id));
        let mut slot = db.get_resource(&id.as_str().into()).await.unwrap();
        slot.push(list, item.into(), true).unwrap();
        slot.save_locally(db).await.unwrap();
    }
    sync_b_from_a(&pair).await;

    let merged = |db: Db| {
        let id = id.clone();
        async move {
            let slot = db.get_resource(&id.as_str().into()).await.unwrap();
            let mut items = slot.get_subjects(list);
            items.sort();
            let made = slot.get(crate::urls::CREATED_AT).unwrap().to_string();
            (items, made)
        }
    };
    let both = ["atomic:a", "atomic:b"].map(String::from).to_vec();
    let ok = wait_until(std::time::Duration::from_secs(10), || async {
        merged(pair.db_a.clone()).await.0 == both && merged(pair.db_b.clone()).await.0 == both
    })
    .await;
    assert!(ok, "A: {:?}", merged(pair.db_a.clone()).await);
    let (a, b) = (
        merged(pair.db_a.clone()).await,
        merged(pair.db_b.clone()).await,
    );
    assert_eq!(a.1, b.1);
}
