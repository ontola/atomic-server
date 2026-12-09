//! Live subscriptions follow the rights of the resource.
//!
//! A subscription is checked when it is made. When the rights of a resource
//! change afterwards, the server checks the open subscriptions again: an
//! agent that can no longer read stops receiving, and an agent that can no
//! longer write is no longer relayed.
//!
//! Run: cargo test -p atomic-server --test it ws_rights_revocation

use atomic_lib::{
    client::{
        connected::Client,
        ws::{WsClient, WsMessage},
    },
    errors::AtomicResult,
    urls, Resource, Value,
};
use std::time::Duration;
use tokio::sync::broadcast::Receiver;

use crate::common::{start_server, wait_for_server};

fn agents(subjects: &[&str]) -> Value {
    Value::ResourceArray(subjects.iter().map(|s| (*s).into()).collect())
}

/// Whether a frame for `subject` of the wanted kind arrives within `wait`.
async fn receives(
    rx: &mut Receiver<WsMessage>,
    subject: &str,
    wait: Duration,
    wanted: fn(&WsMessage) -> Option<&str>,
) -> bool {
    tokio::time::timeout(wait, async {
        loop {
            match rx.recv().await {
                Ok(msg) if wanted(&msg) == Some(subject) => return true,
                Ok(_) => continue,
                Err(_) => return false,
            }
        }
    })
    .await
    .unwrap_or(false)
}

fn update_subject(msg: &WsMessage) -> Option<&str> {
    match msg {
        WsMessage::Update { subject, .. } => Some(subject.as_str()),
        _ => None,
    }
}

fn ephemeral_subject(msg: &WsMessage) -> Option<&str> {
    match msg {
        WsMessage::LoroEphemeralUpdate { subject, .. } => Some(subject.as_str()),
        _ => None,
    }
}

#[tokio::test]
async fn subscriptions_end_when_the_rights_are_taken_away() -> AtomicResult<()> {
    let port = start_server("ws_rights_revocation");
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{}", port);
    let ws_url = format!("ws://localhost:{}/ws", port);

    let client_b = Client::new(&server_url).await?;
    let agent_b = client_b.new_agent("Bob").await?;
    let client_a = Client::new(&server_url).await?;
    let agent_a = client_a.new_agent("Alice").await?;
    let alice = agent_a.subject.to_string();
    let bob = agent_b.subject.to_string();

    // A drive that Alice shares with Bob, and a document in it.
    let mut drive = Resource::new("did:ad:placeholder".into());
    drive.set_unsafe(
        urls::IS_A.into(),
        Value::ResourceArray(vec![urls::DRIVE.into()]),
    )?;
    drive.set_name("Shared drive")?;
    drive.set_unsafe(urls::READ.into(), agents(&[&alice, &bob]))?;
    drive.set_unsafe(urls::WRITE.into(), agents(&[&alice, &bob]))?;
    let drive_subject = drive.save_remote(client_a.store()).await?;

    let mut doc = client_a.new_resource(&drive_subject)?;
    doc.set_name("Shared document")?;
    let doc_subject = doc.save_remote(client_a.store()).await?;

    let ws_a = WsClient::connect(&ws_url).await?;
    ws_a.authenticate(&agent_a).await?;
    ws_a.subscribe_loro_sync(&doc_subject).await?;
    let ws_b = WsClient::connect(&ws_url).await?;
    ws_b.authenticate(&agent_b).await?;
    ws_b.subscribe_drive(&drive_subject).await?;
    ws_b.subscribe_loro_sync(&doc_subject).await?;
    let mut rx_a = ws_a.subscribe();
    let mut rx_b = ws_b.subscribe();
    tokio::time::sleep(Duration::from_millis(300)).await;

    // While Bob has access, commits reach him and his edits in progress
    // reach Alice.
    doc.set_name("First edit")?;
    doc.save_remote(client_a.store()).await?;
    assert!(
        receives(
            &mut rx_b,
            &doc_subject,
            Duration::from_secs(10),
            update_subject
        )
        .await,
        "a reader receives commits"
    );
    ws_b.send_loro_ephemeral_update(&doc_subject, b"with access")
        .await?;
    assert!(
        receives(
            &mut rx_a,
            &doc_subject,
            Duration::from_secs(5),
            ephemeral_subject
        )
        .await,
        "a writer's edits in progress are relayed"
    );

    // Alice takes Bob's access away.
    drive.set_unsafe(urls::READ.into(), agents(&[&alice]))?;
    drive.set_unsafe(urls::WRITE.into(), agents(&[&alice]))?;
    drive.save_remote(client_a.store()).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    // Frames from before the change are not what this test is about.
    while rx_b.try_recv().is_ok() {}
    while rx_a.try_recv().is_ok() {}

    doc.set_name("Second edit")?;
    doc.save_remote(client_a.store()).await?;
    assert!(
        !receives(
            &mut rx_b,
            &doc_subject,
            Duration::from_millis(1500),
            update_subject
        )
        .await,
        "an agent that can no longer read receives no further commits"
    );
    ws_b.send_loro_ephemeral_update(&doc_subject, b"without access")
        .await?;
    assert!(
        !receives(
            &mut rx_a,
            &doc_subject,
            Duration::from_millis(1500),
            ephemeral_subject
        )
        .await,
        "an agent that can no longer write is no longer relayed"
    );

    Ok(())
}
