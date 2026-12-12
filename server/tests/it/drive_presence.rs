//! Integration test: drive-scoped ephemeral presence (issue #1229).
//!
//! Presence updates are opaque Loro EphemeralStore blobs relayed through
//! `CommitMonitor`'s drive-keyed presence map. The contract pinned
//! here:
//!
//! 1. An update broadcast by one presence subscriber reaches every other
//!    subscriber of the same drive — and never echoes back to the sender.
//! 2. The broadcaster caches each connection's latest state and replays it
//!    to late joiners at subscribe time, so a newly-opened tab sees who is
//!    present without waiting for the next heartbeat.
//! 3. Subscribing is the auth gate: an agent without read access on the
//!    drive never gets fan-out, and a connection that skipped
//!    `PRESENCE_SUBSCRIBE` cannot broadcast into the drive.
//!
//! Run with: cargo test -p atomic-server --test drive_presence

use atomic_lib::{
    client::{
        connected::Client,
        ws::{WsClient, WsMessage},
    },
    errors::AtomicResult,
};
use std::time::Duration;
use tokio::sync::broadcast::Receiver;

/// Start an AtomicServer on a random port in a background thread.
use crate::common::{start_server, start_server_with_store, wait_for_server};

/// Wait up to `secs` for a `PresenceUpdate` on `drive`; `None` on timeout.
async fn recv_presence(rx: &mut Receiver<WsMessage>, drive: &str, secs: u64) -> Option<Vec<u8>> {
    tokio::time::timeout(Duration::from_secs(secs), async {
        loop {
            match rx.recv().await {
                Ok(WsMessage::PresenceUpdate { subject, update }) if subject == drive => {
                    return Some(update);
                }
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    })
    .await
    .unwrap_or(None)
}

#[tokio::test]
async fn presence_relays_caches_and_gates() -> AtomicResult<()> {
    let (port, store) = start_server_with_store("drive_presence", &[]);
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{}", port);
    let ws_url = format!("ws://localhost:{}/ws", port);

    let client = Client::new(&server_url).await?;
    let agent_a = client.new_agent("Alice").await?;
    let drive = client.new_public_drive(&agent_a, "Presence Drive").await?;

    let client_b = Client::new(&server_url).await?;
    let agent_b = client_b.new_agent("Bob").await?;

    // ----- Alice and Bob subscribe to the drive's presence channel -----
    let ws_a = WsClient::connect(&ws_url).await?;
    ws_a.authenticate(&agent_a).await?;
    ws_a.subscribe_presence(&drive).await?;

    let ws_b = WsClient::connect(&ws_url).await?;
    ws_b.authenticate(&agent_b).await?;
    ws_b.subscribe_presence(&drive).await?;

    let mut rx_a = ws_a.subscribe();
    let mut rx_b = ws_b.subscribe();

    // Let both subscriptions register in the broadcaster's map.
    tokio::time::sleep(Duration::from_millis(300)).await;

    // ----- Relay: Alice broadcasts, Bob receives, Alice gets no echo -----
    // Bytes are opaque to the server; production sends
    // `EphemeralStore.encodeAll()`, a distinctive blob suffices here.
    // An update that overtakes the subscribe's read check is held until
    // the check passes (pinned by `presence_sent_right_after_subscribe_is_
    // delivered`); the retry only guards against a slow host here.
    let alice_state: Vec<u8> = b"alice-presence-state".to_vec();
    let mut received = None;
    for _ in 0..10 {
        ws_a.send_presence_update(&drive, &alice_state).await?;
        if let Some(bytes) = recv_presence(&mut rx_b, &drive, 1).await {
            received = Some(bytes);
            break;
        }
    }
    let received = received.expect("Bob should receive Alice's presence update");
    assert_eq!(
        received, alice_state,
        "Bob should receive the exact bytes Alice broadcast"
    );

    assert!(
        recv_presence(&mut rx_a, &drive, 1).await.is_none(),
        "Sender should not receive its own presence update (got echo)"
    );

    // A peer update has no local sender. It reaches both sockets without
    // displacing Alice's cached state or adding another entry to replay.
    store.publish_ephemeral(atomic_lib::db::EphemeralEvent {
        kind: atomic_lib::sync::protocol::ephemeral_kind::PRESENCE,
        drive: drive.clone(),
        agent: agent_a.subject.to_string(),
        payload: b"other-device".to_vec(),
        from_peer: "peer".into(),
    });
    for rx in [&mut rx_a, &mut rx_b] {
        assert_eq!(
            recv_presence(rx, &drive, 5).await.as_deref(),
            Some(&b"other-device"[..])
        );
    }

    // ----- Cache replay: a late joiner sees Alice's state immediately -----
    let client_c = Client::new(&server_url).await?;
    let agent_c = client_c.new_agent("Carol").await?;
    let ws_c = WsClient::connect(&ws_url).await?;
    ws_c.authenticate(&agent_c).await?;
    let mut rx_c = ws_c.subscribe();
    // The replay carries the spelling the new subscriber used for this DID.
    let alias = format!("{drive}#carol");
    ws_c.subscribe_presence(&alias).await?;

    let replayed = recv_presence(&mut rx_c, &alias, 5)
        .await
        .expect("Late joiner should receive Alice's cached presence state");
    assert_eq!(
        replayed, alice_state,
        "Replayed state should be Alice's latest broadcast"
    );

    assert!(recv_presence(&mut rx_c, &alias, 1).await.is_none());

    // ----- Gate: broadcasting without subscribing goes nowhere -----
    let ws_d = WsClient::connect(&ws_url).await?;
    ws_d.authenticate(&agent_b).await?;
    ws_d.send_presence_update(&drive, b"not-subscribed").await?;

    assert!(
        recv_presence(&mut rx_b, &drive, 1).await.is_none(),
        "Updates from a non-subscribed connection must not fan out"
    );

    // ----- Gate: no read access on the drive → subscribe is refused -----
    // Alice's *private* drive: Bob can't read it, so his subscription is
    // dropped and Alice's broadcasts never reach him.
    let private_drive = client.new_drive(&agent_a, "Private Drive").await?;

    let ws_a2 = WsClient::connect(&ws_url).await?;
    ws_a2.authenticate(&agent_a).await?;
    ws_a2.subscribe_presence(&private_drive).await?;

    let ws_b2 = WsClient::connect(&ws_url).await?;
    ws_b2.authenticate(&agent_b).await?;
    let mut rx_b2 = ws_b2.subscribe();
    ws_b2.subscribe_presence(&private_drive).await?;

    tokio::time::sleep(Duration::from_millis(300)).await;
    ws_a2
        .send_presence_update(&private_drive, b"secret-location")
        .await?;

    assert!(
        recv_presence(&mut rx_b2, &private_drive, 1).await.is_none(),
        "Agent without read access must not receive presence for a private drive"
    );

    Ok(())
}

/// #1800: every (re)connect sends `PRESENCE_SUBSCRIBE` and then announces
/// itself straight away. The subscribe's read check awaits a store read and
/// the broadcaster keeps handling messages meanwhile, so that first update
/// used to arrive before the connection counted as a subscriber: the server
/// logged "presence update from non-subscriber" and dropped it, and peers did
/// not see the reconnected tab until its next heartbeat. The update must be
/// held until the check passes, and delivered once, with no retry.
#[tokio::test]
async fn presence_sent_right_after_subscribe_is_delivered() -> AtomicResult<()> {
    let port = start_server("drive_presence_immediate");
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{}", port);
    let ws_url = format!("ws://localhost:{}/ws", port);

    let client = Client::new(&server_url).await?;
    let agent_a = client.new_agent("Alice").await?;
    let drive = client.new_public_drive(&agent_a, "Presence Drive").await?;

    let client_b = Client::new(&server_url).await?;
    let agent_b = client_b.new_agent("Bob").await?;

    // Bob is already watching the drive, settled.
    let ws_b = WsClient::connect(&ws_url).await?;
    ws_b.authenticate(&agent_b).await?;
    let mut rx_b = ws_b.subscribe();
    ws_b.subscribe_presence(&drive).await?;
    tokio::time::sleep(Duration::from_millis(300)).await;

    // Alice (re)connects and announces herself without waiting, as the
    // browser client does after every reconnect.
    for round in 0..5u8 {
        let ws_a = WsClient::connect(&ws_url).await?;
        ws_a.authenticate(&agent_a).await?;
        let state = format!("alice-presence-{round}").into_bytes();
        ws_a.subscribe_presence(&drive).await?;
        ws_a.send_presence_update(&drive, &state).await?;

        let received = recv_presence(&mut rx_b, &drive, 5).await;
        assert_eq!(
            received.as_deref(),
            Some(state.as_slice()),
            "round {round}: an update sent right behind PRESENCE_SUBSCRIBE must reach Bob"
        );
    }

    // A connection that is refused must not have its held update relayed.
    let private_drive = client.new_drive(&agent_a, "Private Drive").await?;
    let ws_owner = WsClient::connect(&ws_url).await?;
    ws_owner.authenticate(&agent_a).await?;
    let mut rx_owner = ws_owner.subscribe();
    ws_owner.subscribe_presence(&private_drive).await?;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let ws_intruder = WsClient::connect(&ws_url).await?;
    ws_intruder.authenticate(&agent_b).await?;
    ws_intruder.subscribe_presence(&private_drive).await?;
    ws_intruder
        .send_presence_update(&private_drive, b"intruder")
        .await?;

    assert!(
        recv_presence(&mut rx_owner, &private_drive, 1)
            .await
            .is_none(),
        "An update held for a subscribe that fails its read check must be dropped"
    );

    Ok(())
}

/// A store migrated from a pre-local-first server keeps its drives as
/// `internal:/<ulid>` but serves them, and the browser names them, as
/// `http://<origin>/<ulid>`. `PRESENCE_SUBSCRIBE` and `LORO_SYNC_SUBSCRIBE`
/// carry that http subject; it is this server's own drive, not an external
/// one, so both channels relay as for a DID drive.
#[tokio::test]
async fn presence_and_loro_sync_relay_for_migrated_http_drive() -> AtomicResult<()> {
    use crate::common::start_server_with_store;
    use atomic_lib::{urls, Resource, Value};

    let (port, store) = start_server_with_store("drive_presence_legacy_http", &[]);
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{}", port);
    let ws_url = format!("ws://localhost:{}/ws", port);

    let client = Client::new(&server_url).await?;
    let agent_a = client.new_agent("Alice").await?;
    let client_b = Client::new(&server_url).await?;
    let agent_b = client_b.new_agent("Bob").await?;

    // As the v2→v3 migration leaves an old drive: stored under `internal:/`.
    let mut legacy = Resource::new("internal:/01k1g5v84vsd6q7jcfrakmv48k".into());
    legacy.set_unsafe(
        urls::IS_A.into(),
        Value::ResourceArray(vec![urls::DRIVE.into()]),
    )?;
    legacy.set_unsafe(urls::NAME.into(), Value::String("Legacy Drive".into()))?;
    legacy.set_unsafe(
        urls::WRITE.into(),
        Value::ResourceArray(vec![agent_a.subject.to_string().into()]),
    )?;
    legacy.set_unsafe(
        urls::READ.into(),
        Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]),
    )?;
    legacy.save_locally(&store).await?;

    // What the browser sends: the http form of the migrated subject.
    let drive = format!("{server_url}/01k1g5v84vsd6q7jcfrakmv48k");

    let ws_a = WsClient::connect(&ws_url).await?;
    ws_a.authenticate(&agent_a).await?;
    ws_a.subscribe_presence(&drive).await?;
    ws_a.subscribe_loro_sync(&drive).await?;

    let ws_b = WsClient::connect(&ws_url).await?;
    ws_b.authenticate(&agent_b).await?;
    let mut rx_b = ws_b.subscribe();
    ws_b.subscribe_presence(&drive).await?;
    ws_b.subscribe_loro_sync(&drive).await?;
    tokio::time::sleep(Duration::from_millis(300)).await;

    ws_a.send_presence_update(&drive, b"alice-here").await?;
    assert_eq!(
        recv_presence(&mut rx_b, &drive, 5).await.as_deref(),
        Some(b"alice-here".as_slice()),
        "presence on a migrated http drive must relay"
    );

    ws_a.send_loro_ephemeral_update(&drive, b"alice-cursor")
        .await?;
    let cursor = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match rx_b.recv().await {
                Ok(WsMessage::LoroEphemeralUpdate { subject, update }) if subject == drive => {
                    return Some(update);
                }
                Ok(_) => continue,
                Err(_) => return None,
            }
        }
    })
    .await
    .unwrap_or(None);
    assert_eq!(
        cursor.as_deref(),
        Some(b"alice-cursor".as_slice()),
        "Loro ephemeral updates on a migrated http resource must relay"
    );

    Ok(())
}
