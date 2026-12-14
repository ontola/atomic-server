//! Edits and cursors share a subscription but have different write rules.
//! Check both on one connection, including sender suppression.

use atomic_lib::{
    client::{
        connected::Client,
        ws::{WsClient, WsMessage},
    },
    errors::AtomicResult,
};
use std::time::Duration;

use crate::common::{start_server, wait_for_server};

async fn next_update(rx: &mut tokio::sync::broadcast::Receiver<WsMessage>) -> WsMessage {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let msg = rx.recv().await.expect("socket closed");
            match msg {
                WsMessage::LoroSyncUpdate { .. } | WsMessage::LoroEphemeralUpdate { .. } => {
                    return msg
                }
                WsMessage::Error { message, .. } => panic!("{message}"),
                _ => {}
            }
        }
    })
    .await
    .expect("no document or cursor update")
}

#[tokio::test]
async fn ephemeral_update_broadcasts_to_other_subscribers() -> AtomicResult<()> {
    let port = start_server("loro_ephemeral_sync");
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{}", port);
    let ws_url = format!("ws://localhost:{}/ws", port);

    // ----- Alice creates a public drive + a resource -----
    let client_a = Client::new(&server_url).await?;
    let agent_a = client_a.new_agent("Alice").await?;
    let drive_a = client_a.new_public_drive(&agent_a, "Alice's Drive").await?;

    let mut resource = client_a.new_resource(&drive_a)?;
    resource.set_name("Doc with cursors")?;
    resource.set_unsafe(
        atomic_lib::urls::SHORTNAME.into(),
        atomic_lib::Value::Slug("ephemeral-doc".into()),
    )?;
    resource.set_unsafe(
        atomic_lib::urls::DESCRIPTION.into(),
        atomic_lib::Value::String("A test document for ephemeral cursor sync".into()),
    )?;
    resource.set_unsafe(
        atomic_lib::urls::IS_A.into(),
        atomic_lib::Value::ResourceArray(vec![atomic_lib::urls::CLASS.into()]),
    )?;
    let subject = resource.save_remote(client_a.store()).await?;

    // ----- Both clients connect WS + subscribe to LORO_SYNC for the doc -----
    // The Loro broadcaster keys ephemeral fan-out by `LORO_SYNC_SUBSCRIBE`
    // entries — there is no separate `LORO_EPHEMERAL_SUBSCRIBE` frame.
    let client_b = Client::new(&server_url).await?;
    let agent_b = client_b.new_agent("Bob").await?;

    let ws_a = WsClient::connect(&ws_url).await?;
    ws_a.authenticate(&agent_a).await?;
    ws_a.subscribe_loro_sync(&subject).await?;

    let ws_b = WsClient::connect(&ws_url).await?;
    ws_b.authenticate(&agent_b).await?;
    ws_b.subscribe_loro_sync(&subject).await?;

    let mut rx_a = ws_a.subscribe();
    let mut rx_b = ws_b.subscribe();

    // Let both subscriptions register in the broadcaster's map.
    tokio::time::sleep(Duration::from_millis(300)).await;

    ws_a.send_loro_ephemeral_update(&subject, b"alice-cursor")
        .await?;
    assert!(matches!(
        next_update(&mut rx_b).await,
        WsMessage::LoroEphemeralUpdate { subject: s, update } if s == subject && update == b"alice-cursor"
    ));

    // Bob can read and share a cursor, but cannot edit. The next delivered
    // frame also proves that Alice did not get her own cursor back.
    ws_b.send_loro_sync_update(&subject, b"bob-edit").await?;
    ws_b.send_loro_ephemeral_update(&subject, b"bob-cursor")
        .await?;
    assert!(matches!(
        next_update(&mut rx_a).await,
        WsMessage::LoroEphemeralUpdate { subject: s, update } if s == subject && update == b"bob-cursor"
    ));

    ws_a.send_loro_sync_update(&subject, b"alice-edit").await?;
    assert!(matches!(
        next_update(&mut rx_b).await,
        WsMessage::LoroSyncUpdate { subject: s, update } if s == subject && update == b"alice-edit"
    ));

    // A final cursor from Bob follows the edit, without an echo to Alice.
    ws_b.send_loro_ephemeral_update(&subject, b"next-cursor")
        .await?;
    assert!(matches!(
        next_update(&mut rx_a).await,
        WsMessage::LoroEphemeralUpdate { subject: s, update } if s == subject && update == b"next-cursor"
    ));
    Ok(())
}
