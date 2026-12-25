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
    sync::protocol::error_code,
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

/// The refusals (`ERROR`, `UNAUTHORIZED_READ`, request id 0) that arrive
/// within `wait`, as their messages.
async fn refusals(rx: &mut Receiver<WsMessage>, wait: Duration) -> Vec<String> {
    let mut found = Vec::new();
    let _ = tokio::time::timeout(wait, async {
        while let Ok(msg) = rx.recv().await {
            if let WsMessage::Error {
                request_id: 0,
                code,
                message,
            } = msg
            {
                if code == error_code::UNAUTHORIZED_READ {
                    found.push(message);
                }
            }
        }
    })
    .await;
    found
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

    // Bob is told that each subscription ended: the drive `SUB` once, though
    // the server holds it in two maps, and the Loro registration.
    let refused = refusals(&mut rx_b, Duration::from_millis(1500)).await;
    let sub_refusal = format!("SUB refused for {drive_subject}:");
    let loro_refusal = format!("LORO_SYNC_SUBSCRIBE refused for {doc_subject}:");
    assert_eq!(
        refused
            .iter()
            .filter(|m| m.starts_with(&sub_refusal))
            .count(),
        1,
        "one refusal for the drive subscription: {refused:?}"
    );
    assert_eq!(
        refused
            .iter()
            .filter(|m| m.starts_with(&loro_refusal))
            .count(),
        1,
        "one refusal for the Loro registration: {refused:?}"
    );
    // Alice keeps her registration and is told nothing.
    assert!(
        refusals(&mut rx_a, Duration::from_millis(100))
            .await
            .is_empty(),
        "an agent that keeps access is not refused"
    );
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

/// What is inside a folder moves to another drive with it: from then on the
/// subscriptions on it follow the new drive, although only the folder itself
/// was written. The same for a folder inside it that then moves on.
#[tokio::test]
async fn subscriptions_inside_a_moved_folder_follow_the_new_drive() -> AtomicResult<()> {
    let port = start_server("ws_moved_folder");
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{}", port);
    let ws_url = format!("ws://localhost:{}/ws", port);

    let client_b = Client::new(&server_url).await?;
    let agent_b = client_b.new_agent("Bob").await?;
    let client_a = Client::new(&server_url).await?;
    let agent_a = client_a.new_agent("Alice").await?;
    let alice = agent_a.subject.to_string();
    let bob = agent_b.subject.to_string();

    // Two drives that Alice shares with Bob, one of her own, and in the first
    // a folder with a document and a folder with another document.
    let mut drives = Vec::new();
    for name in ["Old drive", "New drive", "Alice's drive"] {
        let mut drive = Resource::new("did:ad:placeholder".into());
        drive.set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::DRIVE.into()]),
        )?;
        drive.set_name(name)?;
        let shared = [alice.as_str(), bob.as_str()];
        let members = &shared[..if name == "Alice's drive" { 1 } else { 2 }];
        drive.set_unsafe(urls::READ.into(), agents(members))?;
        drive.set_unsafe(urls::WRITE.into(), agents(members))?;
        let subject = drive.save_remote(client_a.store()).await?;
        drives.push((drive, subject));
    }
    let (_, own_subject) = drives.pop().unwrap();
    let (mut new_drive, new_subject) = drives.pop().unwrap();
    let (_, old_subject) = drives.pop().unwrap();
    let mut folder = client_a.new_resource(&old_subject)?;
    folder.set_name("Folder")?;
    let folder_subject = folder.save_remote(client_a.store()).await?;
    let mut doc = client_a.new_resource(&folder_subject)?;
    doc.set_name("Document")?;
    let doc_subject = doc.save_remote(client_a.store()).await?;
    let mut inner = client_a.new_resource(&folder_subject)?;
    inner.set_name("Inner folder")?;
    let inner_subject = inner.save_remote(client_a.store()).await?;
    let mut inner_doc = client_a.new_resource(&inner_subject)?;
    inner_doc.set_name("Inner document")?;
    let inner_doc_subject = inner_doc.save_remote(client_a.store()).await?;

    let ws_b = WsClient::connect(&ws_url).await?;
    ws_b.authenticate(&agent_b).await?;
    ws_b.subscribe_drive(&old_subject).await?;
    ws_b.subscribe_loro_sync(&inner_doc_subject).await?;
    ws_b.subscribe_loro_sync(&doc_subject).await?;
    let mut rx_b = ws_b.subscribe();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let wait = Duration::from_millis(1500);
    doc.set_name("Before the move")?;
    doc.save_remote(client_a.store()).await?;
    assert!(
        receives(
            &mut rx_b,
            &doc_subject,
            Duration::from_secs(10),
            update_subject
        )
        .await,
        "the old drive's subscriber receives commits"
    );

    // Bob may read both drives, so his registration on the document stays.
    folder.set_unsafe(
        urls::PARENT.into(),
        Value::AtomicUrl(new_subject.as_str().into()),
    )?;
    folder.save_remote(client_a.store()).await?;
    let refused = refusals(&mut rx_b, wait).await;
    assert!(refused.is_empty(), "nothing was taken away: {refused:?}");
    while rx_b.try_recv().is_ok() {}
    doc.set_name("After the move")?;
    doc.save_remote(client_a.store()).await?;
    assert!(
        !receives(&mut rx_b, &doc_subject, wait, update_subject).await,
        "the document left the drive Bob subscribed to"
    );

    // The inner folder, untouched by the first move, goes to Alice's drive.
    inner.set_unsafe(
        urls::PARENT.into(),
        Value::AtomicUrl(own_subject.as_str().into()),
    )?;
    inner.save_remote(client_a.store()).await?;
    let refused = refusals(&mut rx_b, wait).await;
    let refusal = format!("LORO_SYNC_SUBSCRIBE refused for {inner_doc_subject}:");
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert!(refused[0].starts_with(&refusal), "{refused:?}");

    // Access to the old drive is no reason to keep it.
    new_drive.set_unsafe(urls::READ.into(), agents(&[&alice]))?;
    new_drive.set_unsafe(urls::WRITE.into(), agents(&[&alice]))?;
    new_drive.save_remote(client_a.store()).await?;
    let refusal = format!("LORO_SYNC_SUBSCRIBE refused for {doc_subject}:");
    let refused = refusals(&mut rx_b, wait).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert!(refused[0].starts_with(&refusal), "{refused:?}");

    Ok(())
}
