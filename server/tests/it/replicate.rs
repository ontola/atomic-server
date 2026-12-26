//! Integration test: a server pushes one of its drives to a *different* server.
//!
//! This is the self-hosted → hosted backup path. The source holds the complete
//! drive; the target has never seen it and runs under a different agent. The
//! question the test answers is the one an earlier design got wrong: **does the
//! data actually land?**
//!
//! Run with: cargo test -p atomic-server --test replicate

use atomic_lib::{
    agents::ForAgent,
    client::ws::{WsClient, WsMessage},
    sync::{
        replicate::{merge_drive_with_host, replicate_drive_to_remote, ReplicateAuth},
        tombstones,
    },
    urls, Db, Storelike,
};
use atomic_server_lib as atomic_server;

use crate::common::{start_server, start_server_with_store, wait_for_server};

/// A self-hosted node: its own store, its own agent, one private drive with a
/// child resource in it.
async fn source_node(unique: &str) -> (Db, atomic_lib::agents::Agent, String, String) {
    let db = Db::init_temp(&format!("replicate_src_{unique}"))
        .await
        .unwrap();
    let (agent, drive) = db.setup("Alice").await.unwrap();

    let child = db
        .create_resource(
            atomic_lib::urls::CLASS,
            &drive,
            "Alice's notes",
            Some(vec![(
                atomic_lib::urls::DESCRIPTION,
                atomic_lib::Value::String("Something only Alice can read".into()),
            )]),
        )
        .await
        .unwrap();

    (db, agent, drive, child)
}

/// The whole point of the feature: a drive on a server the target has never
/// heard of, pushed to it, and *verifiably* present afterwards.
///
/// `in_sync` is the assertion that matters. A refused import now comes back as
/// an `ERROR` frame, but `SYNC_OK` still only acknowledges the chunk, so only a
/// second version-vector probe agreeing proves the data is really there.
#[tokio::test]
async fn pushes_a_drive_to_a_server_that_has_never_seen_it() {
    let port = start_server("replicate_lands");
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{}/ws", port);

    let (db, agent, drive, _child) = source_node("lands").await;
    let export_as = ForAgent::AgentSubject(agent.subject.clone());

    let outcome = replicate_drive_to_remote(
        &db,
        &drive,
        &ws_url,
        &export_as,
        ReplicateAuth::Agent(Box::new(agent)),
    )
    .await
    .expect("replication should succeed");

    assert!(
        outcome.pushed >= 2,
        "the drive root and its child should both be pushed, got {}",
        outcome.pushed
    );
    assert!(
        outcome.in_sync,
        "the target's drive hash must match ours after the push — it did not, \
         so the data did not land"
    );
}

/// Pushing the same drive twice is a no-op, not a duplicate. The second run
/// finds the hashes already equal and pushes nothing — which also proves the
/// first run's data survived, since a fresh connection re-derives the hash from
/// what the target stored.
#[tokio::test]
async fn replicating_twice_pushes_nothing_the_second_time() {
    let port = start_server("replicate_twice");
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{}/ws", port);

    let (db, agent, drive, _child) = source_node("twice").await;
    let export_as = ForAgent::AgentSubject(agent.subject.clone());

    let first = replicate_drive_to_remote(
        &db,
        &drive,
        &ws_url,
        &export_as,
        ReplicateAuth::Agent(Box::new(agent.clone())),
    )
    .await
    .expect("first replication should succeed");
    assert!(first.in_sync, "first push should land");

    let second = replicate_drive_to_remote(
        &db,
        &drive,
        &ws_url,
        &export_as,
        ReplicateAuth::Agent(Box::new(agent)),
    )
    .await
    .expect("second replication should succeed");

    assert_eq!(
        second.pushed, 0,
        "an unchanged drive should push nothing on a second run"
    );
    assert!(second.in_sync, "and should still report in sync");
}

/// A replication target is standing config, not a one-shot command: on boot the
/// server re-pushes every drive that has one, so edits made while the remote was
/// unreachable catch up. This is what the boot reconcile buys, and it only ever
/// contacts servers the user explicitly named.
#[tokio::test]
async fn a_stored_target_is_re_pushed_on_boot() {
    let port = start_server("replicate_boot");
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{}/ws", port);

    let (db, agent, drive, _child) = source_node("boot").await;

    db.add_replication_target(
        &drive,
        &atomic_lib::ReplicationTarget {
            url: ws_url.clone(),
            authorized_by: agent.subject.to_string(),
        },
    )
    .unwrap();

    // Nothing has been pushed yet — only the intent was recorded.
    atomic_server::plugins::replicate::reconcile_replication_targets(&db).await;

    // The reconcile is what pushed it, so a fresh probe must now find the target
    // already holding the drive.
    let after = replicate_drive_to_remote(
        &db,
        &drive,
        &ws_url,
        &ForAgent::AgentSubject(agent.subject.clone()),
        ReplicateAuth::Agent(Box::new(agent)),
    )
    .await
    .expect("probe should succeed");

    assert_eq!(
        after.pushed, 0,
        "the boot reconcile should already have pushed the drive"
    );
    assert!(after.in_sync, "and the target should hold it");
}

/// The export is bounded by what the *requesting* identity may read. An
/// anonymous request must not be able to use this server as a pump to copy a
/// private drive somewhere else.
#[tokio::test]
async fn refuses_to_export_a_private_drive_for_an_anonymous_requester() {
    let port = start_server("replicate_anon");
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{}/ws", port);

    let (db, agent, drive, _child) = source_node("anon").await;

    // Drives are world-readable by default; make this one actually private, so
    // the read gate has something to bite on.
    let mut drive_resource = db.get_resource(&drive.as_str().into()).await.unwrap();
    drive_resource.ensure_materialized().unwrap();
    drive_resource
        .set_unsafe(
            atomic_lib::urls::READ.into(),
            atomic_lib::Value::ResourceArray(vec![agent.subject.to_string().into()]),
        )
        .unwrap();
    drive_resource.save_locally(&db).await.unwrap();

    let outcome = replicate_drive_to_remote(
        &db,
        &drive,
        &ws_url,
        // Authenticating as Alice, but asking to export as the public — the read
        // gate is what bounds the export, and the public cannot read her drive.
        &ForAgent::Public,
        ReplicateAuth::Agent(Box::new(agent)),
    )
    .await
    .expect("the attempt itself should not error");

    assert_eq!(
        outcome.pushed, 0,
        "a private drive must not be exported for an anonymous requester"
    );
}

/// The scenario a user worries about, end-to-end at the integration level:
/// create a resource on one node, get it onto another, lose the first, then open
/// a *fresh* session against the second — is the resource really there and
/// readable? Replicate the drive to the target, drop the source ("server 1 is
/// gone"), then read the child back from the target with a brand-new authed HTTP
/// client (no local cache). `in_sync` proves the bytes match; this proves a
/// client can actually *read* them.
#[tokio::test]
async fn a_fresh_client_reads_a_replicated_resource_after_the_source_is_gone() {
    let port = start_server("replicate_freshread");
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{}/ws", port);

    let (db, agent, drive, child) = source_node("freshread").await;
    let export_as = ForAgent::AgentSubject(agent.subject.clone());

    replicate_drive_to_remote(
        &db,
        &drive,
        &ws_url,
        &export_as,
        ReplicateAuth::Agent(Box::new(agent.clone())),
    )
    .await
    .expect("replication should succeed");

    // "Server 1 is gone" — drop the source store. The target must stand alone.
    drop(db);

    // A fresh client reads the child from the target, authenticated as Alice.
    // The signed message is the exact request URL (query string and all).
    let url = format!(
        "http://localhost:{}/resource?subject={}",
        port,
        urlencoding::encode(&child)
    );
    let headers =
        atomic_lib::client::get_authentication_headers(&url, &agent).expect("auth headers");

    let client = reqwest::Client::new();
    let mut req = client.get(&url).header("Accept", "application/ad+json");
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let resp = req.send().await.expect("request should reach the target");

    assert!(
        resp.status().is_success(),
        "the replicated resource should be readable on the target after the source \
         is gone, got {}",
        resp.status()
    );

    let body = resp.text().await.expect("body");
    assert!(
        body.contains("Something only Alice can read"),
        "the target must serve the resource's actual content, not an empty shell: {body}"
    );
}

async fn name(db: &Db, subject: &str) -> Option<String> {
    let resource = db.get_resource(&subject.into()).await.ok()?;
    resource.get(urls::NAME).ok().map(|v| v.to_string())
}

/// Change one property as `db`'s own agent.
async fn set(db: &Db, subject: &str, property: &str, value: &str) {
    let mut resource = db.get_resource(&subject.into()).await.unwrap();
    resource.ensure_materialized().unwrap();
    resource
        .set_unsafe(property.into(), atomic_lib::Value::String(value.into()))
        .unwrap();
    resource.save_locally(db).await.unwrap();
}

/// The request that the desktop app sends to its embedded node.
async fn ask_to_merge(node: u16, host: u16, drive: &str, agent: &atomic_lib::agents::Agent) {
    let url = format!("http://localhost:{node}/replicate-drive");
    let mut request = reqwest::Client::new()
        .post(&url)
        .header("Accept", "application/json")
        .json(&serde_json::json!({
            "drive": drive,
            "target": format!("http://localhost:{host}"),
            "merge": true,
        }));
    for (key, value) in atomic_lib::client::get_authentication_headers(&url, agent).unwrap() {
        request = request.header(key, value);
    }
    let response = request.send().await.unwrap();
    let status = response.status();
    let body = response.text().await.unwrap();
    assert!(status.is_success(), "{status} {body}");
}

/// The desktop app was on its own copy of a hosted drive for a while: the copy
/// has a table that the host lacks, the host has newer items, and one item was
/// changed on both. Merging keeps all of it on both sides, also what one of
/// them wrongly has down as deleted, and an open window on the host is told.
#[tokio::test]
async fn merging_a_copy_with_its_host_loses_nothing_on_either_side() {
    let (port, host) = start_server_with_store("replicate_merge", &[]);
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{port}/ws");

    // The host runs as an agent of its own, without rights on the drive. The
    // embedded node runs as Alice, who signed in on that computer.
    let (copy_port, copy) = start_server_with_store("replicate_merge_copy", &[]);
    wait_for_server(copy_port).await;
    let (alice, drive) = copy.setup("Alice").await.unwrap();
    let item = |db: &Db, label: &str| {
        let (db, drive, label) = (db.clone(), drive.clone(), label.to_string());
        async move {
            db.create_resource(urls::FOLDER, &drive, &label, None)
                .await
                .unwrap()
        }
    };
    let both = item(&copy, "Changed on both").await;
    let marked_there = item(&copy, "Marked as deleted on the host").await;
    let marked_here = item(&copy, "Marked as deleted in the copy").await;
    merge_drive_with_host(&copy, &drive, &ws_url, alice.clone())
        .await
        .expect("the first upload");
    let node = host.get_default_agent().unwrap();
    assert_ne!(node.subject, alice.subject);

    let chores = item(&copy, "Household chores").await;
    let chore = copy
        .create_resource(urls::FOLDER, &chores, "Dishes", None)
        .await
        .unwrap();
    set(&copy, &both, urls::DESCRIPTION, "Changed in the copy").await;

    // Alice's work in another window, straight on the host.
    host.set_default_agent(alice.clone());
    let newer = item(&host, "Newer item").await;
    set(&host, &both, urls::NAME, "Renamed on the host").await;
    host.set_default_agent(node);

    // Marks without a signature, for things that are still there.
    tombstones::record_tombstone(&host, &marked_there);
    tombstones::record_tombstone(&copy, &marked_here);

    let window = WsClient::connect(&ws_url).await.unwrap();
    window.authenticate(&alice).await.unwrap();
    window.subscribe_drive(&drive).await.unwrap();
    let mut updates = window.subscribe();
    window.send_keepalive().await.unwrap();
    while !matches!(updates.recv().await.unwrap(), WsMessage::Keepalive) {}

    // In the older spelling, which the window may use as well.
    let spelled = atomic_lib::identifiers::to_legacy_scheme(&drive);
    ask_to_merge(copy_port, port, &spelled, &alice).await;
    assert!(
        copy.get_all_replication_targets().unwrap().is_empty(),
        "nothing is kept to push to this host at every start"
    );

    for (db, side) in [(&host, "the host"), (&copy, "the copy")] {
        for (subject, expected) in [
            (&chores, "Household chores"),
            (&chore, "Dishes"),
            (&newer, "Newer item"),
            (&both, "Renamed on the host"),
            (&marked_there, "Marked as deleted on the host"),
            (&marked_here, "Marked as deleted in the copy"),
        ] {
            assert_eq!(
                name(db, subject).await.as_deref(),
                Some(expected),
                "{expected} on {side}"
            );
        }
        let changed = db.get_resource(&both.as_str().into()).await.unwrap();
        assert_eq!(
            changed.get(urls::DESCRIPTION).unwrap().to_string(),
            "Changed in the copy",
            "on {side}"
        );
    }

    let told = async {
        loop {
            if let WsMessage::Update { subject, .. } = updates.recv().await.unwrap() {
                if atomic_lib::identifiers::canonicalize_scheme(&subject) == chores {
                    break;
                }
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), told)
        .await
        .expect("a window on the host hears about the table without a reload");

    // Nothing left to exchange.
    let again = merge_drive_with_host(&copy, &drive, &ws_url, alice)
        .await
        .unwrap();
    assert_eq!((again.pushed, again.pulled), (0, 0), "{again:?}");
}

/// A mark without a signature for something that one side really lost, and a
/// deletion somebody signed. Neither removes anything on the other side, and
/// neither is undone where it was made.
#[tokio::test]
async fn merging_removes_nothing_the_other_side_still_has() {
    let (port, host) = start_server_with_store("replicate_merge_marks", &[]);
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{port}/ws");
    let (copy_port, copy) = start_server_with_store("replicate_merge_marks_copy", &[]);
    wait_for_server(copy_port).await;
    let (alice, drive) = copy.setup("Alice").await.unwrap();

    let mut items = Vec::new();
    for label in [
        "Lost in the copy",
        "Lost on the host",
        "Deleted in the copy",
        "Deleted on the host",
    ] {
        items.push(
            copy.create_resource(urls::FOLDER, &drive, label, None)
                .await
                .unwrap(),
        );
    }
    merge_drive_with_host(&copy, &drive, &ws_url, alice.clone())
        .await
        .expect("the first upload");

    for (db, index) in [(&copy, 0), (&host, 1)] {
        db.remove_resource(&items[index].as_str().into())
            .await
            .unwrap();
        tombstones::record_tombstone(db, &items[index]);
        assert!(tombstones::destroy_envelope(db, &items[index]).is_none());
    }
    let node = host.get_default_agent().unwrap();
    host.set_default_agent(alice.clone());
    for (db, index) in [(&copy, 2), (&host, 3)] {
        let subject = items[index].as_str().into();
        let mut resource = db.get_resource(&subject).await.unwrap();
        resource.destroy(db).await.unwrap();
        assert!(tombstones::destroy_envelope(db, &items[index]).is_some());
    }
    host.set_default_agent(node);
    // Something real to send, so that the marks travel in a working exchange.
    let chores = copy
        .create_resource(urls::FOLDER, &drive, "Household chores", None)
        .await
        .unwrap();

    // The app asks again at a later visit, so what holds once has to stay so.
    for round in 1..=2 {
        ask_to_merge(copy_port, port, &drive, &alice).await;

        assert!(name(&host, &chores).await.is_some(), "round {round}");
        for (index, on_copy, on_host) in [
            (0, false, true),
            (1, true, false),
            (2, false, true),
            (3, true, false),
        ] {
            let found = (
                name(&copy, &items[index]).await.is_some(),
                name(&host, &items[index]).await.is_some(),
            );
            assert_eq!(found, (on_copy, on_host), "item {index}, round {round}");
        }
    }
}

/// The host decides who may write: a copy of somebody without rights there
/// changes nothing.
#[tokio::test]
async fn merging_as_someone_without_rights_on_the_host_changes_nothing() {
    let (port, host) = start_server_with_store("replicate_merge_rights", &[]);
    wait_for_server(port).await;
    let ws_url = format!("ws://localhost:{port}/ws");
    let (copy, alice, drive, _child) = source_node("merge_rights").await;
    merge_drive_with_host(&copy, &drive, &ws_url, alice)
        .await
        .unwrap();
    let extra = copy
        .create_resource(urls::FOLDER, &drive, "Extra", None)
        .await
        .unwrap();

    let mallory = copy.create_agent(Some("Mallory")).await.unwrap();
    let refused = merge_drive_with_host(&copy, &drive, &ws_url, mallory).await;

    assert!(refused.is_err(), "{refused:?}");
    assert_eq!(name(&host, &extra).await, None);
}

/// The desktop app was on its own copy for a while, and things went to the
/// Trash on one side or on both. A thing in the Trash stays there on both sides
/// after the merge, whichever side put it there, also when both sides made a
/// Trash folder of their own.
#[tokio::test]
async fn merging_keeps_what_is_in_the_trash_there() {
    use atomic_lib::trash;

    for both_made_a_trash in [false, true] {
        let name = format!("replicate_merge_trash_{both_made_a_trash}");
        let (port, host) = start_server_with_store(&name, &[]);
        wait_for_server(port).await;
        let ws_url = format!("ws://localhost:{port}/ws");
        let (copy_port, copy) = start_server_with_store(&format!("{name}_copy"), &[]);
        wait_for_server(copy_port).await;
        let (alice, drive) = copy.setup("Alice").await.unwrap();

        let mut items = Vec::new();
        for label in ["Trashed on the host", "Trashed in the copy", "Kept"] {
            items.push(
                copy.create_resource(urls::FOLDER, &drive, label, None)
                    .await
                    .unwrap(),
            );
        }
        merge_drive_with_host(&copy, &drive, &ws_url, alice.clone())
            .await
            .expect("the first upload");

        let node = host.get_default_agent().unwrap();
        host.set_default_agent(alice.clone());
        assert!(trash::trash(&host, &items[0], &drive).await.unwrap());
        host.set_default_agent(node);
        if both_made_a_trash {
            assert!(trash::trash(&copy, &items[1], &drive).await.unwrap());
        }

        ask_to_merge(copy_port, port, &drive, &alice).await;

        for (db, side) in [(&host, "the host"), (&copy, "the copy")] {
            for (item, trashed) in [
                (&items[0], true),
                (&items[1], both_made_a_trash),
                (&items[2], false),
            ] {
                assert_eq!(
                    trash::is_subject_trashed(db, item, &drive, true),
                    trashed,
                    "item {item} on {side}, two folders: {both_made_a_trash}"
                );
            }
        }
    }
}

/// Someone who may only read a drive with two Trash folders gets both as they
/// are: the host would refuse the move that joins them.
#[tokio::test]
async fn merging_as_a_reader_leaves_the_trash_alone() {
    use atomic_lib::trash;

    let (port, host) = start_server_with_store("replicate_merge_reader", &[]);
    wait_for_server(port).await;
    let (_, drive) = host.setup("Alice").await.unwrap();
    let item = host
        .create_resource(urls::FOLDER, &drive, "Trashed", None)
        .await
        .unwrap();
    assert!(trash::trash(&host, &item, &drive).await.unwrap());
    let old = trash::peek_trash_folder(&host, &drive).unwrap();
    let new = host
        .create_resource(urls::FOLDER, &drive, trash::TRASH_FOLDER_NAME, None)
        .await
        .unwrap();
    set(&host, &drive, urls::TRASH_FOLDER, &new).await;

    let copy = Db::init_temp("replicate_merge_reader_copy").await.unwrap();
    let reader = copy.create_agent(Some("Reader")).await.unwrap();
    // The app's node runs as the person who uses it.
    copy.set_default_agent(reader.clone());
    let mut root = host.get_resource(&drive.as_str().into()).await.unwrap();
    root.push(urls::READ, reader.subject.to_string().into(), true)
        .unwrap();
    root.save(&host).await.unwrap();

    merge_drive_with_host(&copy, &drive, &format!("ws://localhost:{port}/ws"), reader)
        .await
        .expect("a reader can merge");
    let folder = copy.get_resource(&old.as_str().into()).await.unwrap();
    assert_eq!(folder.get(urls::PARENT).unwrap().to_string(), drive);
}
