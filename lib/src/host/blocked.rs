//! The people this person has blocked.
//!
//! The list is `blockedAgents` on the person's private drive, next to
//! `favorites` and `conversations`, so it follows them to their other devices
//! the way those do and needs no server. Unlike those, every item is sealed
//! with a key only the person's own agent can derive: a private drive can be
//! shared, and the server that hosts it can read it, but neither tells anyone
//! who is on this list (only how many are).
//!
//! Blocking is a filter on what this person sees. The lists and message
//! readers of the host layer ask [`BlockList`]; nothing is refused, removed or
//! sent, and the blocked person is not told.

use super::{
    conversations::{agent_name, vault_proof},
    profiles::AgentProfiles,
    rows::agent_picture,
    LocalWritePusher,
};
use crate::{
    agents::{agent_key, same_agent},
    conversation::{open_value, seal_value},
    errors::AtomicResult,
    runtime::AtomicNode,
    urls, Db, Resource, Storelike, Subject, Value,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use std::collections::HashSet;

/// Domain separation of the key the items are sealed with.
const KEY_CONTEXT: &str = "atomic 2026 agent block list key";

/// What one sealed item holds.
#[derive(Serialize, Deserialize)]
struct Item {
    agent: String,
    /// When they were blocked (ms).
    at: i64,
}

/// The key and binding of the list: only the person's own agent derives it,
/// and an item opens only on this private drive.
struct Sealer {
    key: [u8; 32],
    drive: String,
}

impl Sealer {
    fn new(store: &Db) -> AtomicResult<Self> {
        let proof = vault_proof(&store.get_default_agent()?)?;
        Ok(Self {
            key: blake3::derive_key(KEY_CONTEXT, &proof),
            drive: crate::identifiers::canonicalize_scheme(&store.private_drive_subject()?),
        })
    }

    fn seal(&self, item: &Item) -> AtomicResult<String> {
        seal_value(&self.key, &self.drive, &serde_json::to_vec(item)?)
    }

    fn open(&self, sealed: &str) -> Option<Item> {
        let plaintext = open_value(&self.key, &self.drive, sealed).ok()?;
        serde_json::from_slice(&plaintext).ok()
    }
}

/// The sealed items as stored. An array of text materializes as JSON.
fn sealed_items(drive: &Resource) -> Vec<String> {
    match drive.get(urls::BLOCKED_AGENTS) {
        Ok(Value::Json(Json::Array(items))) => items
            .iter()
            .map(|i| i.as_str().unwrap_or_default().to_string())
            .collect(),
        _ => Vec::new(),
    }
}

/// What is on the list, in stored order; empty when there is no private drive
/// here yet. An item that does not open is left out.
async fn read_items(store: &Db) -> Vec<Item> {
    let Ok(sealer) = Sealer::new(store) else {
        return Vec::new();
    };
    let Ok(home) = store.private_drive_subject() else {
        return Vec::new();
    };
    let Ok(drive) = store.get_resource(&Subject::from(home.as_str())).await else {
        return Vec::new();
    };
    sealed_items(&drive)
        .iter()
        .filter_map(|s| sealer.open(s))
        .collect()
}

/// Who is blocked, to ask about each author. Compares by identity, so any
/// spelling of an agent's subject matches.
#[derive(Default)]
pub struct BlockList(HashSet<String>);

impl BlockList {
    /// Read from the local store. Never fails: without an agent or a private
    /// drive nobody is blocked.
    pub async fn read(store: &Db) -> Self {
        Self(
            read_items(store)
                .await
                .iter()
                .filter_map(|i| agent_key(&i.agent))
                .collect(),
        )
    }

    pub fn contains(&self, agent: &str) -> bool {
        !self.0.is_empty() && agent_key(agent).is_some_and(|key| self.0.contains(&key))
    }
}

/// The blocked people, newest first, as `[{subject, name, blocked_at,
/// picture?}]`: `name` as conversations show it, `picture` as a DM's `peer`.
pub async fn list_blocked(store: &Db, profiles: &AgentProfiles) -> Vec<Json> {
    let mut items = read_items(store).await;
    items.sort_by_key(|i| std::cmp::Reverse(i.at));
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        // Two devices can each have blocked the same person.
        if !agent_key(&item.agent).is_some_and(|key| seen.insert(key)) {
            continue;
        }
        let mut row = json!({
            "subject": item.agent,
            "name": agent_name(store, profiles, &item.agent).await,
            "blocked_at": item.at,
        });
        if let Some(picture) = agent_picture(store, &item.agent).await {
            row["picture"] = picture;
        }
        out.push(row);
    }
    out
}

/// Block `agent`. Blocking someone who is blocked already changes nothing.
pub async fn block_person(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    agent: &str,
    now: i64,
) -> AtomicResult<()> {
    let store = node.db();
    if agent_key(agent).is_none() {
        return Err(format!("Not a person: {agent}").into());
    }
    if same_agent(agent, &store.get_default_agent()?.subject.to_string()) {
        return Err("You cannot block yourself".into());
    }
    if BlockList::read(store).await.contains(agent) {
        return Ok(());
    }
    let sealed = Sealer::new(store)?.seal(&Item {
        agent: agent.to_string(),
        at: now,
    })?;
    let home = store.ensure_private_drive().await?;
    let mut drive = store.get_resource(&Subject::from(home.as_str())).await?;
    if drive.get(urls::BLOCKED_AGENTS).is_ok() {
        // An insert in the list: what another device added meanwhile stays.
        drive.push_list_item(urls::BLOCKED_AGENTS, json!(sealed))?;
    } else {
        drive.set_unsafe(urls::BLOCKED_AGENTS.into(), Value::Json(json!([sealed])))?;
    }
    super::save_and_push(node, pusher, &mut drive).await
}

/// Take `agent` off the list, every copy of them.
pub async fn unblock_person(
    node: &AtomicNode,
    pusher: &dyn LocalWritePusher,
    agent: &str,
) -> AtomicResult<()> {
    let store = node.db();
    let sealer = Sealer::new(store)?;
    let home = store.private_drive_subject()?;
    let mut drive = store.get_resource(&Subject::from(home.as_str())).await?;
    let gone: Vec<usize> = sealed_items(&drive)
        .iter()
        .enumerate()
        .filter(|(_, s)| {
            sealer
                .open(s)
                .is_some_and(|item| same_agent(&item.agent, agent))
        })
        .map(|(i, _)| i)
        .collect();
    if gone.is_empty() {
        return Ok(());
    }
    for index in gone.into_iter().rev() {
        drive.delete_list_item(urls::BLOCKED_AGENTS, index)?;
    }
    super::save_and_push(node, pusher, &mut drive).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agents::Agent,
        chat_log::Entry,
        host::{chat_rooms::ChatRooms, comments, test_support::Device, NoPush},
    };

    async fn person(d: &Device, name: &str) -> String {
        let agent = Agent::new(Some(name)).unwrap();
        d.store
            .add_resource(&agent.to_resource().unwrap())
            .await
            .unwrap();
        agent.subject.to_string()
    }

    async fn names(d: &Device) -> Vec<String> {
        list_blocked(&d.store, &AgentProfiles::none())
            .await
            .iter()
            .map(|r| r["name"].as_str().unwrap().to_string())
            .collect()
    }

    /// The state of the private drive of `from`, applied on `to` the way a
    /// sync delivers it.
    async fn sync_private_drive(from: &Device, to: &Device) {
        let home = from.store.private_drive_subject().unwrap();
        let state = from
            .store
            .get_loro_snapshot(&Subject::from(home.as_str()))
            .unwrap();
        crate::sync::ws_apply::apply_state_update(&to.store, &home, &state)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_person_is_blocked_in_any_spelling_until_unblocked() {
        let d = Device::new().await;
        let (bob, carol) = (person(&d, "Bob").await, person(&d, "Carol").await);
        assert!(names(&d).await.is_empty());

        block_person(&d.node, &NoPush, &bob, 1_000).await.unwrap();
        block_person(&d.node, &NoPush, &carol, 2_000).await.unwrap();
        let key = agent_key(&bob).unwrap();
        let legacy = format!("https://example.test/agents/{key}");
        // Again, in another spelling: still one item.
        block_person(&d.node, &NoPush, &legacy, 3_000)
            .await
            .unwrap();
        assert_eq!(names(&d).await, ["Carol", "Bob"]);

        let list = BlockList::read(&d.store).await;
        for spelling in [&bob, &legacy, &format!("atomic:agent:{key}")] {
            assert!(list.contains(spelling), "{spelling}");
        }
        let me = d.store.get_default_agent().unwrap().subject.to_string();
        assert!(!list.contains(&me));
        assert!(!list.contains(""));

        unblock_person(&d.node, &NoPush, &legacy).await.unwrap();
        assert_eq!(names(&d).await, ["Carol"]);
        assert!(!BlockList::read(&d.store).await.contains(&bob));
        // Not on the list: nothing to do.
        unblock_person(&d.node, &NoPush, &bob).await.unwrap();
        unblock_person(&d.node, &NoPush, &carol).await.unwrap();
        assert!(names(&d).await.is_empty());
        block_person(&d.node, &NoPush, &bob, 4_000).await.unwrap();
        assert_eq!(names(&d).await, ["Bob"]);
    }

    #[tokio::test]
    async fn oneself_and_what_is_no_person_cannot_be_blocked() {
        let d = Device::new().await;
        let me = d.store.get_default_agent().unwrap().subject.to_string();
        assert!(block_person(&d.node, &NoPush, &me, 1).await.is_err());
        for not_a_person in ["", "https://example.test/document"] {
            assert!(block_person(&d.node, &NoPush, not_a_person, 1)
                .await
                .is_err());
        }
        assert!(names(&d).await.is_empty());
    }

    /// Someone who can read the private drive (it was shared, or they host
    /// it) cannot tell who is on the list.
    #[tokio::test]
    async fn the_stored_list_does_not_say_who_is_on_it() {
        let d = Device::new().await;
        let bob = person(&d, "Bob").await;
        block_person(&d.node, &NoPush, &bob, 1_000).await.unwrap();

        let home = d.store.private_drive_subject().unwrap();
        let drive = d.store.get_resource(&home.as_str().into()).await.unwrap();
        let stored = sealed_items(&drive);
        assert_eq!(stored.len(), 1);
        let json = drive.to_json_ad(None).unwrap();
        assert!(!json.contains(&agent_key(&bob).unwrap()), "{json}");

        // Bob's own agent derives another key.
        let other = Device::new().await;
        let theirs = Sealer {
            key: Sealer::new(&other.store).unwrap().key,
            drive: Sealer::new(&d.store).unwrap().drive,
        };
        assert!(theirs.open(&stored[0]).is_none());
        assert!(Sealer::new(&d.store).unwrap().open(&stored[0]).is_some());
    }

    #[tokio::test]
    async fn the_list_follows_the_person_and_edits_on_two_devices_merge() {
        let phone = Device::new().await;
        let tablet = Device::new().await;
        let me = phone.store.get_default_agent().unwrap();
        tablet.store.set_default_agent(me);
        let (bob, carol, dora) = (
            person(&phone, "Bob").await,
            person(&phone, "Carol").await,
            person(&phone, "Dora").await,
        );

        block_person(&phone.node, &NoPush, &bob, 1).await.unwrap();
        sync_private_drive(&phone, &tablet).await;
        assert!(BlockList::read(&tablet.store).await.contains(&bob));

        // Both change it before they see each other again.
        block_person(&phone.node, &NoPush, &carol, 2).await.unwrap();
        block_person(&tablet.node, &NoPush, &dora, 3).await.unwrap();
        unblock_person(&tablet.node, &NoPush, &bob).await.unwrap();
        sync_private_drive(&phone, &tablet).await;
        sync_private_drive(&tablet, &phone).await;
        for device in [&phone, &tablet] {
            let list = BlockList::read(&device.store).await;
            assert!(!list.contains(&bob));
            assert!(list.contains(&carol));
            assert!(list.contains(&dora));
        }
    }

    #[tokio::test]
    async fn room_lines_and_comments_of_a_blocked_person_are_marked() {
        let d = Device::new().await;
        let bob = person(&d, "Bob").await;
        let me = d.store.get_default_agent().unwrap().subject.to_string();
        let room = d.new_chat("Room").await;
        let lines = [
            ("1-00000001", Entry::new(bob.clone(), "rude", 1_000)),
            ("2-00000002", Entry::new(me, "hello", 2_000)),
        ];
        d.receive_page(&room, None, &lines).await;
        let doc = d.new_chat("Doc").await;
        d.receive_page(&d.drive, Some(&doc), &lines).await;

        let rooms = ChatRooms::new(AgentProfiles::none());
        let marks = |lines: Vec<Json>| -> Vec<bool> {
            lines.iter().map(|l| l["blocked"] == true).collect()
        };
        assert_eq!(
            marks(rooms.read(&d.store, &room).await.unwrap()),
            [false, false]
        );
        block_person(&d.node, &NoPush, &bob, 1).await.unwrap();
        let lines = rooms.read(&d.store, &room).await.unwrap();
        // Still there, for the app to show when asked.
        assert_eq!(lines[0]["text"], "rude");
        assert_eq!(marks(lines), [true, false]);
        let comments = comments::read_comments(&d.store, Some(&doc), None)
            .await
            .unwrap();
        assert_eq!(marks(comments), [true, false]);
    }
}
