//! Bringing one agent's work along when the person signs in as another.
//!
//! A person can end up holding two identities (two secrets): one made in the
//! web app, one in a phone app. When this device holds identity **A** and the
//! person signs in as **B**, A's drives are made B's too:
//!
//! 1. A, still able to sign, adds B to `write` on every drive A can write.
//! 2. Those drives are added to the `drives` list on B's private drive (B's
//!    "home"), signed by B.
//!
//! B's home is often not on this device yet, just after signing in. Writing a
//! list then would compete with the list B's other devices hold, and one of
//! the two is lost for good on every device. So a drive to list waits in this
//! store until the home is here ([`Db::holds_private_drive`]);
//! [`Db::list_drives`] shows it in the meantime.
//!
//! Nothing is copied or re-signed. A's commits stay A's. See
//! `planning/identity-bring-along.md`.
//!
//! Both agents need their private key: one commit is signed by each. Callers
//! have both secrets at sign-in time (A is the agent that was signed in, B is
//! the secret just entered). Archiving A's secret is the caller's job.

use super::{kept_drives::key_of, trees::Tree, Db};
use crate::{
    agents::{Agent, ForAgent},
    errors::AtomicResult,
    storelike::Query,
    sync::first_transfer,
    urls, Storelike, Value,
};
use std::{collections::BTreeMap, sync::LazyLock};

/// What [`Db::bring_along`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct BringAlong {
    /// The drives that now belong to B: B was added to their `write`, and/or
    /// they were added to B's drive list. Empty when there was nothing to do,
    /// which includes every run after the first.
    pub drives: Vec<String>,
}

/// Drives waiting for their private drive: JSON, private drive → drives.
const DRIVES_TO_LIST: &[u8] = b"drives_to_list";

/// The key that marks a private drive as made here while another device may
/// hold the real one.
fn unsynced_home_key(home: &str) -> Vec<u8> {
    format!("unsynced_home:{home}").into_bytes()
}

/// The key that marks a private drive as still coming in from a backup, so its
/// list may be an older one.
fn incoming_home_key(home: &str) -> Vec<u8> {
    format!("incoming_home:{home}").into_bytes()
}

/// Hold it while changing a drive list: each write replaces the whole list, so
/// two at once would lose one. Not reentrant.
pub(crate) async fn lock_drive_lists() -> futures::lock::MutexGuard<'static, ()> {
    static LISTING: LazyLock<futures::lock::Mutex<()>> = LazyLock::new(Default::default);
    LISTING.lock().await
}

fn home_of(agent: &Agent) -> AtomicResult<String> {
    let private_key = agent
        .private_key
        .as_ref()
        .ok_or("The agent's private key is needed to list its drives")?;
    crate::genesis::GenesisCert::private_drive_subject(private_key)
}

impl Db {
    /// Does this device hold the private drive `home`, with the list its other
    /// devices see? False too for one that was made here because something had
    /// to be put in it, until it is synced or turns out to have a list, and for
    /// one that is still coming in from a backup.
    pub fn holds_private_drive(&self, home: &str) -> bool {
        if self.private_drive_is_incoming(home) {
            return false;
        }
        let Ok(stored) = self.get_resource_shallow(&home.into()) else {
            return false;
        };
        stored.get(urls::DRIVES).is_ok()
            || !matches!(
                self.kv.get(Tree::PluginMeta, &unsynced_home_key(home)),
                Ok(Some(_))
            )
    }

    /// `home` was made on this device for an agent that may have one elsewhere.
    pub(super) fn mark_private_drive_unsynced(&self, home: &str) -> AtomicResult<()> {
        self.kv
            .insert(Tree::PluginMeta, &unsynced_home_key(home), b"1")
    }

    fn private_drive_is_incoming(&self, home: &str) -> bool {
        matches!(
            self.kv.get(Tree::PluginMeta, &incoming_home_key(home)),
            Ok(Some(_))
        )
    }

    /// `home` is about to come in from a backup. That can take several rounds,
    /// also over a restart, and until [`Self::private_drive_came_in`] its list
    /// is not the newest: a list written on top of it would compete with the
    /// one still to come. Does nothing when this device holds it already.
    pub fn private_drive_is_coming_in(&self, home: &str) -> AtomicResult<()> {
        if self.holds_private_drive(home) {
            return Ok(());
        }
        self.kv
            .insert(Tree::PluginMeta, &incoming_home_key(home), b"1")
    }

    /// All there is of `home`, the signed-in agent's private drive, came in
    /// from its backup: it takes the drives that waited for it. Does nothing
    /// when nothing came in, so one that was made here stays unsynced.
    pub async fn private_drive_came_in(&self, home: &str) -> AtomicResult<()> {
        if !self.private_drive_is_incoming(home) {
            return Ok(());
        }
        self.mark_private_drive_synced(home)?;
        self.list_waiting_drives().await
    }

    /// `home` was handed to the device `node_id`, which did not have it. That
    /// the two are level later says nothing about the real one.
    pub fn private_drive_given_to(&self, home: &str, node_id: &str) -> AtomicResult<()> {
        first_transfer::given_to(self, &unsynced_home_key(home), node_id)
    }

    pub fn private_drive_was_given_to(&self, home: &str, node_id: &str) -> bool {
        first_transfer::was_given_to(self, &unsynced_home_key(home), node_id)
    }

    /// A sync of `home` with another device completed, or its agent was made
    /// here: what this device holds is the real private drive.
    pub fn mark_private_drive_synced(&self, home: &str) -> AtomicResult<()> {
        for key in [unsynced_home_key(home), incoming_home_key(home)] {
            self.kv.remove(Tree::PluginMeta, &key)?;
        }
        Ok(())
    }

    fn all_waiting_drives(&self) -> BTreeMap<String, Vec<String>> {
        self.kv
            .get(Tree::PluginMeta, DRIVES_TO_LIST)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_slice(&v).ok())
            .unwrap_or_default()
    }

    /// The drives that are still to be added to the list on `home`.
    pub(crate) fn waiting_drives(&self, home: &str) -> Vec<String> {
        self.all_waiting_drives().remove(home).unwrap_or_default()
    }

    pub(crate) fn change_waiting_drives(
        &self,
        home: &str,
        change: impl FnOnce(&mut Vec<String>),
    ) -> AtomicResult<()> {
        static CHANGING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one_at_a_time = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.all_waiting_drives();
        let waiting = all.entry(home.to_string()).or_default();
        let before = waiting.clone();
        change(waiting);
        if *waiting == before {
            return Ok(());
        }
        if waiting.is_empty() {
            all.remove(home);
        }
        self.kv
            .insert(Tree::PluginMeta, DRIVES_TO_LIST, &serde_json::to_vec(&all)?)?;
        // The only record of these drives, so it must survive an app kill.
        self.flush()
    }

    /// List `drive` on `agent`'s private drive, now or once that drive is
    /// here. Returns whether it was neither listed nor waiting before.
    async fn list_drive_for(&self, agent: &Agent, drive: &str) -> AtomicResult<bool> {
        let (listed, home) = self.home_list_of(agent)?;
        let key = key_of(drive);
        if key_of(&home) == key || listed.iter().any(|d| key_of(d) == key) {
            return Ok(false);
        }
        self.change_waiting_drives(&home, |waiting| waiting.push(drive.to_string()))?;
        // It waits in the store by now, and goes on the list the next time.
        if let Err(e) = self.list_waiting_drives_for(agent).await {
            tracing::warn!("could not add {drive} to the drive list yet: {e}");
        }
        Ok(true)
    }

    /// Add the drives that wait for the signed-in agent's private drive to its
    /// list, if that drive is here now. Call it when the private drive may
    /// have arrived.
    pub async fn list_waiting_drives(&self) -> AtomicResult<()> {
        self.list_waiting_drives_for(&self.get_default_agent()?)
            .await
    }

    async fn list_waiting_drives_for(&self, agent: &Agent) -> AtomicResult<()> {
        let _one_at_a_time = lock_drive_lists().await;
        let home_subject = home_of(agent)?;
        let waiting = self.waiting_drives(&home_subject);
        if waiting.is_empty() || !self.holds_private_drive(&home_subject) {
            return Ok(());
        }
        let mut home = self.get_resource(&home_subject.as_str().into()).await?;
        let mut listed = match home.get(urls::DRIVES) {
            Ok(Value::ResourceArray(arr)) => arr.clone(),
            _ => Vec::new(),
        };
        let before = listed.len();
        for drive in &waiting {
            if !listed
                .iter()
                .any(|d| key_of(&d.to_string()) == key_of(drive))
            {
                listed.push(drive.as_str().into());
            }
        }
        if listed.len() > before {
            home.set_unsafe(urls::DRIVES.into(), Value::ResourceArray(listed))?;
            // Queued as well: the private drive often arrives halfway a sync,
            // when no live link carries the change to the other device yet.
            home.save_locally(&self.for_local_write(agent.clone()))
                .await?;
        }
        self.change_waiting_drives(&home_subject, |w| w.retain(|d| !waiting.contains(d)))
    }

    /// The `drives` list on `agent`'s private drive plus the drives waiting to
    /// be on it, and the private drive's subject.
    fn home_list_of(&self, agent: &Agent) -> AtomicResult<(Vec<String>, String)> {
        let home = home_of(agent)?;
        let mut listed = self.waiting_drives(&home);
        if let Ok(resource) = self.get_resource_shallow(&home.as_str().into()) {
            if let Ok(Value::ResourceArray(arr)) = resource.get(urls::DRIVES) {
                listed.extend(arr.iter().map(|s| s.to_string()));
            }
        }
        Ok((listed, home))
    }

    /// The drive subjects `agent` lists: the legacy `Agent.drives` property and
    /// the list on its private drive (the ones waiting for it included). The
    /// private drive itself is not part of the result. Stored state only,
    /// nothing is fetched.
    fn listed_drives_of(&self, agent: &Agent) -> AtomicResult<(Vec<String>, String)> {
        let (on_home, home) = self.home_list_of(agent)?;
        let mut candidates = Vec::new();
        if let Ok(resource) = self.get_resource_shallow(&agent.subject) {
            if let Ok(Value::ResourceArray(arr)) = resource.get(urls::DRIVES) {
                candidates.extend(arr.iter().map(|s| s.to_string()));
            }
        }
        candidates.extend(on_home);
        let mut listed: Vec<String> = Vec::new();
        for drive in candidates {
            if drive != home && !listed.contains(&drive) {
                listed.push(drive);
            }
        }
        Ok((listed, home))
    }

    /// Does the drive hold anything besides its own properties?
    async fn drive_has_children(&self, drive: &str) -> bool {
        let mut query = Query::new_prop_val(urls::PARENT, drive);
        query.limit = Some(1);
        query.for_agent = ForAgent::Sudo;
        self.query(&query)
            .await
            .map(|r| r.count > 0)
            .unwrap_or(false)
    }

    /// Is `agent` named in the drive's `write`?
    ///
    /// Deliberately not `hierarchy::check_write`: that grants the store's
    /// default agent root access to everything, and during a sign-in the
    /// default agent is one of the two agents involved, so it would call
    /// every drive writable for it. A drive is a root (no parent to inherit
    /// from), so its own `write` list is the whole answer. A public write
    /// grant does not count: it is nobody's work in particular.
    fn names_writer(&self, agent: &Agent, drive: &crate::Resource) -> bool {
        let Ok(Value::ResourceArray(write)) = drive.get(urls::WRITE) else {
            return false;
        };
        let wanted = self.normalize_subject(&agent.subject);
        write.iter().any(|w| {
            let migrated = crate::agents::migrate_legacy_agent_subject(&w.to_string());
            self.normalize_subject(&migrated.as_str().into()) == wanted
        })
    }

    /// The drives of `from` that can come along: the ones it lists, plus its
    /// private drive when that holds something beyond its drive list; only the
    /// ones `from` can write and that are stored on this device.
    async fn bringable_drives(&self, from: &Agent) -> AtomicResult<Vec<crate::Resource>> {
        let (listed, home) = self.listed_drives_of(from)?;
        let mut candidates = listed;
        if self.drive_has_children(&home).await {
            candidates.push(home);
        }
        let mut out = Vec::new();
        for subject in candidates {
            let Ok(resource) = self.get_resource_shallow(&subject.as_str().into()) else {
                continue;
            };
            if self.names_writer(from, &resource) {
                out.push(resource);
            }
        }
        Ok(out)
    }

    /// Would [`Self::bring_along`] have something to bring for `from`? True when
    /// `from` can write at least one drive other than an empty private drive.
    /// Asked before signing in as someone else, to decide whether to ask or
    /// report anything. It does not look at the target: after a successful run
    /// it still answers true, while `bring_along` brings nothing.
    pub async fn has_work_to_bring(&self, from: &Agent) -> AtomicResult<bool> {
        Ok(!self.bringable_drives(from).await?.is_empty())
    }

    /// Lists `drive` among the signed-in agent's drives (on its private
    /// drive, signed by it), so a drive someone shared with it stays in its
    /// drive list after it switches away. Puts back a drive that was removed
    /// from the list. Idempotent.
    pub async fn list_drive_in_home(&self, drive: &str) -> AtomicResult<()> {
        self.note_drive_listed(drive)?;
        self.list_drive_for(&self.get_default_agent()?, drive)
            .await?;
        Ok(())
    }

    /// Make `from`'s work `to`'s too: `from` adds `to` to `write` on each drive
    /// it can write, then those drives are listed on `to`'s private drive,
    /// signed by `to`, now or as soon as that drive is on this device. Both
    /// writes are applied locally and sync like any edit.
    ///
    /// Idempotent: a drive `to` already writes and lists is skipped, so a
    /// second run (or one after a crash halfway) returns an empty
    /// [`BringAlong`] and errors on nothing. Does not touch the default agent.
    /// A no-op when `from` and `to` are the same agent.
    pub async fn bring_along(&self, from: &Agent, to: &Agent) -> AtomicResult<BringAlong> {
        let mut result = BringAlong::default();
        if from.subject == to.subject {
            return Ok(result);
        }
        let drives = self.bringable_drives(from).await?;
        if drives.is_empty() {
            return Ok(result);
        }
        let to_home = home_of(to)?;
        let to_subject = to.subject.to_string();

        for drive in drives {
            let drive_subject = drive.get_subject().to_string();
            if drive_subject == to_home {
                continue;
            }
            let mut changed = false;

            // 1. A adds B to `write`.
            let mut write: Vec<crate::values::SubResource> = match drive.get(urls::WRITE) {
                Ok(Value::ResourceArray(arr)) => arr.clone(),
                _ => Vec::new(),
            };
            if !self.names_writer(to, &drive) {
                write.push(to_subject.clone().into());
                let mut editable = self.get_resource(&drive_subject.as_str().into()).await?;
                editable.set_unsafe(urls::WRITE.into(), Value::ResourceArray(write))?;
                editable.save_as(from, self).await?;
                changed = true;
            }

            // 2. B lists the drive.
            changed |= self.list_drive_for(to, &drive_subject).await?;

            if changed {
                result.drives.push(drive_subject);
            }
        }
        Ok(result)
    }
}
