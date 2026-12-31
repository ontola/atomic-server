//! The host layer: what an app shell around `atomic_lib` shows and does, with
//! no UI and no transport in it.
//!
//! An app that keeps its own store on the device (the Flutter app today; the
//! Tauri desktop app and native iOS/Android shells next, or a CLI) needs more
//! than the store's own API: the rows of its home lists, a chat's entries, a
//! conversation decrypted for this device's agent, the plain text of a
//! resource for an AI, and the call surface of the embedded web renderer. That
//! logic used to live in the Flutter bridge crate (`flutter/rust`); it lives
//! here so every host shares one copy and one set of tests. A host binds it to
//! its own process state (a global store, an FFI or IPC layer) and stays thin.
//!
//! - [`activity_status`]: what runs in the background now (a count by kind
//!   for a small "busy" mark in the UI).
//! - [`app_write`]: an app writing as its own agent, on behalf of the person.
//! - [`blocked`]: the people this person has blocked: list, block, unblock.
//! - [`rows`]: one resource as a list row (title, class name, emoji), read
//!   from local propvals only.
//! - [`lists`]: the home lists (AI chats, favorites, recently opened, activity),
//!   icons and full-text search across drives.
//! - [`chats`]: AI chats stored as `ChatLog` pages: read, start, append.
//! - [`log`]: a log under any resource, many small records as `ChatLog` entries.
//! - [`chat_rooms`]: the chat of a meeting or chat room (`ChatLog` entries): read, send.
//! - [`conversations`]: end-to-end encrypted conversations: list, read, send.
//! - [`context`]: a resource as plain text, to hand to an AI.
//! - [`create`]: a new resource of a class in a drive (the "New" buttons), and
//!   the drive's default ontology.
//! - [`move_resource`]: drag and drop in the drive tree: re-parent and reorder.
//! - [`news`]: what is new for this agent since it was last told, for system
//!   notifications: messages, comments, mentions and tasks.
//! - [`notifications`]: the Inbox of the private drive: list, mark read.
//! - [`files`]: upload a file (a blob and its `File`) and read its bytes.
//! - [`folder_backup`]: an encrypted copy of the drives in a folder: back up,
//!   restore. Needs the `ws` feature, to bring hosted drives up to date first.
//! - [`own_profile`]: this device's agent's profile: read, edit.
//! - [`presence`]: who is where in a drive: announce this device, list the others.
//! - [`peer_search`]: looking for this agent's other devices, with retries and
//!   a status a screen can show.
//! - `shell`: one script of the assistant in the agent shell, as this
//!   device's agent (feature `shell`).
//! - [`shares`]: on a server: who was given access to what, for their apps to
//!   ask; on a device: that answer as notifications.
//! - [`shared_vault`]: experimental encrypted sync between trusted drive writers.
//! - [`store_stats`]: how much data this device holds (disk, per drive).
//! - [`tasks`]: My tasks: what is assigned to this agent in every drive; mark done.
//! - [`recents`]: the event-driven, persisted index behind the home lists.
//! - [`vault_backup`]: Cloud Vault: seal, import and restore the agent's own
//!   drives, with the drive key kept in here.
//! - [`wake`]: on a server: whose phone to wake for a change that can be news.
//! - [`embed`]: the dispatcher the embedded web renderer's `NativeClientDb`
//!   talks to, with its signing policy.
//!
//! Two seams are left to the host, because they depend on what the host is
//! connected to:
//!
//! - [`LocalWritePusher`]: what happens after a local write is applied and
//!   queued in the outbox (drain it to a server, hand it to live peers). A
//!   host without a network passes [`NoPush`].
//! - [`AgentProfileFetcher`]: how the profile of an agent this device does not
//!   hold, or a resource a page misses, is looked up on a server.
//!   [`profiles::AgentProfiles`] caches the results in memory and is shared by
//!   the lists (names, in the background) and the embedded page (the whole
//!   profile, with a short wait).
//!
//! Native only: hosts run a tokio runtime; the browser has its own store.

pub mod activity_status;
pub mod app_write;
pub mod blocked;
pub mod chat_rooms;
pub mod chats;
pub mod comments;
pub mod context;
pub mod conversations;
pub mod create;
pub mod drive_sync;
pub mod embed;
pub mod files;
#[cfg(feature = "ws")]
pub mod folder_backup;
pub mod lists;
pub mod log;
pub mod move_resource;
pub mod news;
pub mod notifications;
pub mod onboarding;
pub mod own_profile;
pub mod peer_search;
pub mod presence;
pub mod profiles;
pub mod recents;
pub mod rows;
pub mod shared_vault;
pub mod shares;
#[cfg(feature = "shell")]
pub mod shell;
pub mod store_stats;
pub mod tasks;
pub mod vault_backup;
pub mod wake;

#[cfg(test)]
mod standard_slot_tests;
#[cfg(test)]
pub(crate) mod test_support;

use crate::{
    commit::{CommitOpts, CommitResponse},
    errors::AtomicResult,
    runtime::AtomicNode,
    standard_slots::{get_or_create_location, Location},
    Commit, Resource,
};
use async_trait::async_trait;

/// Sends a write on after it was applied locally and queued in the outbox.
#[async_trait]
pub trait LocalWritePusher: Send + Sync {
    /// Called once per local write, with what applying it returned.
    async fn push(&self, response: &CommitResponse);
}

/// Save a local edit before asking this handle's transport to deliver it.
pub async fn save_and_push(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    resource: &mut Resource,
) -> AtomicResult<()> {
    let response = node.save_locally(resource).await?;
    pusher.push(&response).await;
    Ok(())
}

/// Apply a signed local commit (including genesis and destroy) before delivery.
pub async fn apply_and_push(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    commit: Commit,
) -> AtomicResult<()> {
    let response = node.apply_local_commit(commit, &own_commit_opts()).await?;
    pusher.push(&response).await;
    Ok(())
}

/// [`get_or_create_location`], signed, queued and delivered like every other
/// write of this device.
pub(crate) async fn location(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    drive: &str,
    pointer: &str,
    location: &Location,
) -> AtomicResult<String> {
    let (id, commits) = get_or_create_location(&node.local_db()?, drive, pointer, location).await?;
    for commit in &commits {
        pusher.push(commit).await;
    }
    Ok(id)
}

/// A [`LocalWritePusher`] that sends nothing: the write waits in the outbox.
pub struct NoPush;

#[async_trait]
impl LocalWritePusher for NoPush {
    async fn push(&self, _response: &CommitResponse) {}
}

/// What looking for a resource this device does not hold gave.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Lookup {
    /// It is in the store now.
    Found,
    /// It was deleted on this device, so no server was asked.
    Deleted,
    /// The server answered that it does not have it.
    NotFound,
    /// The server does not let this account read it.
    Refused,
    /// No server answered.
    Unreachable,
    /// It is in a drive that has no server.
    NoServer,
}

/// Looks up what this device does not hold on a server.
#[async_trait]
pub trait AgentProfileFetcher: Send + Sync {
    /// The agent's resource as JSON-AD (at least its name and public key),
    /// `None` when it cannot be found (now). [`profiles::AgentProfiles`]
    /// bounds how long this may take.
    async fn fetch_agent_resource(&self, agent: &str) -> Option<String>;

    /// The server's `GET /history-attribution?subject=...` answer for a
    /// resource (who signed its history), as the JSON body, requested with
    /// the agent's signature like the web app does. `None` when there is no
    /// server, it refuses or it cannot be reached.
    async fn fetch_history_attribution(&self, _subject: &str) -> Option<String> {
        None
    }

    /// Ask one server for `subject`, and put it in the store when it has it:
    /// `server`, or without one the server this device is connected to. No
    /// other server may be asked. The host bounds how long this takes.
    async fn fetch_missing(&self, _subject: &str, _server: Option<&str>) -> Lookup {
        Lookup::Unreachable
    }
}

/// `GET {origin}/history-attribution?subject=...` with the agent's signature,
/// the request the web app's Drive Activity makes per resource
/// (`store.getHistoryAttribution`). The signed URL is the URL requested,
/// query included. The body is the server's JSON; `None` on any failure.
pub async fn fetch_history_attribution(
    origin: &str,
    subject: &str,
    agent: Option<&crate::agents::Agent>,
) -> Option<String> {
    let base = format!("{}/history-attribution", origin.trim_end_matches('/'));
    let url = url::Url::parse_with_params(&base, [("subject", subject)]).ok()?;
    crate::client::fetch_body(url.as_str(), "application/json", agent)
        .await
        .ok()
}

/// An [`AgentProfileFetcher`] that knows no agents.
pub struct NoProfiles;

#[async_trait]
impl AgentProfileFetcher for NoProfiles {
    async fn fetch_agent_resource(&self, _agent: &str) -> Option<String> {
        None
    }
}

/// The options of a commit this device signs for its own agent.
pub fn own_commit_opts() -> CommitOpts {
    CommitOpts {
        validate_signature: true,
        validate_timestamp: false,
        validate_rights: false,
        update_index: true,
        ..CommitOpts::no_validations_no_index()
    }
}

#[cfg(test)]
mod attribution_fetch_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A one-shot HTTP server that records the request and answers `body`.
    async fn serve(body: &'static str, status: u16) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let request = String::from_utf8_lossy(&buf[..n]).to_string();
            let reply = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            sock.write_all(reply.as_bytes()).await.unwrap();
            request
        });
        (origin, task)
    }

    #[tokio::test]
    async fn the_request_is_the_webs_signed_history_attribution_get() {
        let (origin, task) = serve(r#"{"attributions":[]}"#, 200).await;
        let agent = crate::agents::Agent::new(Some("Me")).unwrap();
        let body = fetch_history_attribution(&origin, "did:ad:abc", Some(&agent)).await;
        assert_eq!(body.as_deref(), Some(r#"{"attributions":[]}"#));
        let request = task.await.unwrap().to_ascii_lowercase();
        assert!(
            request.starts_with("get /history-attribution?subject=did%3aad%3aabc "),
            "{request}"
        );
        for header in [
            "x-atomic-signature:",
            "x-atomic-public-key:",
            "x-atomic-timestamp:",
        ] {
            assert!(request.contains(header), "{header} in {request}");
        }
    }

    #[tokio::test]
    async fn a_refusal_is_none() {
        let (origin, _task) = serve("{}", 403).await;
        assert!(fetch_history_attribution(&origin, "did:ad:abc", None)
            .await
            .is_none());
    }
}
