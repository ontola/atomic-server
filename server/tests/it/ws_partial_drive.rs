//! A drive whose root an agent cannot read, with a folder in it that it can
//! (#2995). The agent subscribes to the drive and gets live what it may read.
//! Everything else in the drive changes unseen: no frame names it, whatever
//! happens to it.
//!
//! Run: cargo test -p atomic-server --test it ws_partial_drive

use atomic_lib::{
    agents::Agent,
    client::{
        connected::Client,
        ws::{WsClient, WsMessage},
    },
    errors::AtomicResult,
    sync::protocol,
    urls, Resource, Storelike, Value,
};
use std::time::Duration;
use tokio::sync::broadcast::Receiver;

use crate::common::{start_server, wait_for_server};

/// What arrived: `update <subject>` (a delta), `snapshot <subject>`, `destroy <subject>` or `error <message>`.
type Feed = Vec<String>;

/// Everything `rx` delivers up to and including the frame for `last`.
async fn until(rx: &mut Receiver<WsMessage>, last: &str) -> Feed {
    let mut feed = Feed::new();
    let arrived = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(message) = rx.recv().await {
            feed.push(match message {
                WsMessage::Update {
                    subject,
                    is_snapshot: true,
                    ..
                } => format!("snapshot {subject}"),
                WsMessage::Update { subject, .. } => format!("update {subject}"),
                WsMessage::Destroy { subject, .. } => format!("destroy {subject}"),
                WsMessage::Error { message, .. } => format!("error {message}"),
                _ => continue,
            });
            if feed.last().is_some_and(|line| line == last) {
                return true;
            }
        }
        false
    })
    .await;
    assert_eq!(arrived, Ok(true), "no `{last}`, only {feed:?}");
    feed
}

fn agents(agents: &[&Agent]) -> Value {
    Value::ResourceArray(
        agents
            .iter()
            .map(|a| a.subject.to_string().into())
            .collect(),
    )
}

struct Setup {
    client: Client,
    ws_url: String,
    /// Owns the drive.
    alice: Agent,
    bob: Agent,
    drive: Resource,
    /// Bob may read this folder.
    shared: Resource,
    private: Resource,
}

impl Setup {
    async fn new(name: &str) -> AtomicResult<Self> {
        let port = start_server(name);
        wait_for_server(port).await;
        let client = Client::new(&format!("http://localhost:{port}")).await?;
        let bob = client.new_agent("Bob").await?;
        let alice = client.new_agent("Alice").await?;
        client.store().set_default_agent(alice.clone());

        let mut drive = Resource::new("did:ad:placeholder".into());
        drive.set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::DRIVE.into()]),
        )?;
        drive.set_name("The board")?;
        drive.set_unsafe(urls::READ.into(), agents(&[&alice]))?;
        drive.set_unsafe(urls::WRITE.into(), agents(&[&alice]))?;
        drive.save_remote(client.store()).await?;

        let mut setup = Setup {
            ws_url: format!("ws://localhost:{port}/ws"),
            shared: drive.clone(),
            private: drive.clone(),
            client,
            alice,
            bob,
            drive,
        };
        let drive = setup.drive.get_subject().to_string();
        setup.shared = setup.create(&drive, "Internal", &[&setup.bob]).await?;
        setup.private = setup.create(&drive, "Confidential", &[]).await?;
        Ok(setup)
    }

    async fn create(&self, parent: &str, name: &str, read: &[&Agent]) -> AtomicResult<Resource> {
        let mut resource = self.client.new_resource(parent)?;
        resource.set_name(name)?;
        if !read.is_empty() {
            resource.set_unsafe(urls::READ.into(), agents(read))?;
        }
        resource.save_remote(self.client.store()).await?;
        Ok(resource)
    }

    async fn rename(&self, resource: &mut Resource, name: &str) -> AtomicResult<()> {
        resource.set_name(name)?;
        resource.save_remote(self.client.store()).await?;
        Ok(())
    }

    async fn destroy(&self, resource: &Resource) -> AtomicResult<()> {
        let mut builder = atomic_lib::commit::CommitBuilder::new(resource.get_subject().clone());
        builder.destroy(true);
        let commit = builder
            .sign(&self.alice, self.client.store(), resource)
            .await?;
        atomic_lib::client::helpers::post_commit(&commit, self.client.store()).await
    }

    /// A connection of `agent`, subscribed to the drive.
    async fn subscribe(&self, agent: &Agent) -> AtomicResult<(WsClient, Receiver<WsMessage>)> {
        let ws = WsClient::connect(&self.ws_url).await?;
        ws.authenticate(agent).await?;
        let rx = ws.subscribe();
        ws.subscribe_drive(self.drive.get_subject().as_str())
            .await?;
        tokio::time::sleep(Duration::from_millis(500)).await;
        Ok((ws, rx))
    }
}

fn id(resource: &Resource) -> String {
    resource.get_subject().to_string()
}

#[tokio::test]
async fn only_the_readable_part_arrives_live() -> AtomicResult<()> {
    let s = Setup::new("ws_partial_live").await?;
    let mut minutes = s.create(&id(&s.shared), "Minutes", &[]).await?;
    let mut request = s.create(&id(&s.private), "Contact request", &[]).await?;
    let (_alice_ws, mut alice_rx) = s.subscribe(&s.alice).await?;
    let (_ws, mut rx) = s.subscribe(&s.bob).await?;

    // Each private change goes first, so that it would be in the feed by the
    // time the readable one is.
    let mut drive = s.drive.clone();
    s.rename(&mut drive, "The board, renamed").await?;
    s.rename(&mut request, "Contact request, answered").await?;
    s.rename(&mut minutes, "Minutes, final").await?;
    let edit = format!("update {}", id(&minutes));
    assert_eq!(until(&mut rx, &edit).await, std::slice::from_ref(&edit));

    s.create(&id(&s.private), "Another request", &[]).await?;
    s.create(&id(&s.drive), "At the root", &[]).await?;
    let agenda = s.create(&id(&s.shared), "Agenda", &[]).await?;
    let created = format!("update {}", id(&agenda));
    assert_eq!(
        until(&mut rx, &created).await,
        std::slice::from_ref(&created)
    );

    s.destroy(&request).await?;
    s.destroy(&minutes).await?;
    let gone = format!("destroy {}", id(&minutes));
    assert_eq!(until(&mut rx, &gone).await, std::slice::from_ref(&gone));

    // Whoever reads the whole drive heard of all of it.
    let all = until(&mut alice_rx, &gone).await;
    assert!(all.contains(&format!("destroy {}", id(&request))));
    Ok(())
}

/// Destroying a folder takes everything in it along. Bob hears of what he
/// could read, also when the folder that went was not readable to him.
#[tokio::test]
async fn a_cascade_names_only_what_was_readable() -> AtomicResult<()> {
    let s = Setup::new("ws_partial_cascade").await?;
    s.create(&id(&s.private), "Secret", &[]).await?;
    let nested = s.create(&id(&s.private), "For Bob", &[&s.bob]).await?;
    let inner = s.create(&id(&nested), "Inside", &[]).await?;
    let marker = s.create(&id(&s.shared), "Marker", &[]).await?;
    let (_ws, mut rx) = s.subscribe(&s.bob).await?;

    s.destroy(&s.private).await?;
    s.destroy(&marker).await?;
    let mut feed = until(&mut rx, &format!("destroy {}", id(&marker))).await;
    feed.sort();
    let mut expected = [&nested, &inner, &marker].map(|r| format!("destroy {}", id(r)));
    expected.sort();
    assert_eq!(feed, expected);
    Ok(())
}

#[tokio::test]
async fn updates_follow_the_rights() -> AtomicResult<()> {
    let s = Setup::new("ws_partial_rights").await?;
    let mut minutes = s.create(&id(&s.shared), "Minutes", &[]).await?;
    let mut late = s.create(&id(&s.drive), "Shared later", &[]).await?;
    let (_ws, mut rx) = s.subscribe(&s.bob).await?;

    // Taken away: nothing more, not even the commit that did it.
    let mut shared = s.shared.clone();
    shared.set_unsafe(urls::READ.into(), agents(&[]))?;
    shared.save_remote(s.client.store()).await?;
    s.rename(&mut minutes, "Not for Bob").await?;
    s.create(&id(&s.shared), "Not for Bob either", &[]).await?;
    s.destroy(&minutes).await?;

    // Given: the whole resource, not the change on a state Bob never had.
    late.set_unsafe(urls::READ.into(), agents(&[&s.bob]))?;
    late.save_remote(s.client.store()).await?;
    let given = format!("snapshot {}", id(&late));
    assert_eq!(until(&mut rx, &given).await, std::slice::from_ref(&given));
    s.rename(&mut late, "Edited").await?;
    let edit = format!("update {}", id(&late));
    assert_eq!(until(&mut rx, &edit).await, std::slice::from_ref(&edit));

    // The root given to Bob: from then on the whole drive.
    let mut root = s.drive.clone();
    root.set_unsafe(urls::READ.into(), agents(&[&s.alice, &s.bob]))?;
    root.save_remote(s.client.store()).await?;
    until(&mut rx, &format!("snapshot {}", id(&s.drive))).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut private = s.private.clone();
    s.rename(&mut private, "Open now").await?;
    until(&mut rx, &format!("update {}", id(&s.private))).await;
    Ok(())
}

/// Someone who can read nothing in the drive is refused, in the words used for
/// a drive that is not there.
#[tokio::test]
async fn a_stranger_is_refused_as_for_a_missing_drive() -> AtomicResult<()> {
    let s = Setup::new("ws_partial_stranger").await?;
    let eve = s.client.new_agent("Eve").await?;
    let ws = WsClient::connect(&s.ws_url).await?;
    ws.authenticate(&eve).await?;
    let mut rx = ws.subscribe();
    let drive = id(&s.drive);
    for subject in [drive.as_str(), "did:ad:never-existed"] {
        ws.send_binary(protocol::encode_sub(subject)).await?;
        until(
            &mut rx,
            &format!("error SUB refused for {subject}: not readable"),
        )
        .await;
    }
    Ok(())
}
