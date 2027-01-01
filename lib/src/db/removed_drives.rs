//! The drives a person took off their list, on every device.
//!
//! Such a drive leaves the list only: its data, hosting and backups stay, and
//! it can be put back. An atomic.place account keeps a marker per removed
//! drive, which the web app reads too. This store keeps the markers it last
//! saw, per agent, and what it could not tell the account yet. So the list is
//! right at once and offline, and without an account all of it stays here.

use super::kept_drives::key_of;
use super::trees::Tree;
use super::Db;
use crate::errors::AtomicResult;
use crate::Storelike;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};

const KEY: &str = "removed_drives";

/// The account service, so tests can stand in for it. `path` is below `/api/`.
#[async_trait]
pub trait AccountService: Send + Sync {
    /// The answer, or the HTTP status it refused with. `Err` when there was no
    /// answer at all.
    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<Json>,
    ) -> AtomicResult<Result<Json, u16>>;
}

/// A removed drive with the name it was known by, in the service's own words.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemovedDrive {
    #[serde(rename = "drive_subject")]
    pub subject: String,
    #[serde(rename = "drive_name", default)]
    pub name: Option<String>,
    #[serde(rename = "drive_emoji", default)]
    pub emoji: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Waiting {
    drive: RemovedDrive,
    /// Taken off the list, else put back.
    removed: bool,
    /// The account will not take it, as an older service that cannot put a
    /// drive back. It counts on this device, and is not sent again.
    #[serde(default)]
    refused: bool,
}

/// Whether asking again later can help.
fn is_final(status: u16) -> bool {
    (400..500).contains(&status) && ![401, 408, 429].contains(&status)
}

#[derive(Default, Serialize, Deserialize)]
struct Known {
    /// As the account last said.
    markers: Vec<RemovedDrive>,
    /// What the account was not told yet. Goes before `markers`.
    waiting: Vec<Waiting>,
}

impl Known {
    fn removed(&self) -> Vec<RemovedDrive> {
        let told = self.markers.iter().filter(|m| {
            let key = key_of(&m.subject);
            !self.waiting.iter().any(|w| key_of(&w.drive.subject) == key)
        });
        let waiting = self.waiting.iter().filter(|w| w.removed).map(|w| &w.drive);
        told.chain(waiting).cloned().collect()
    }

    fn wait(&mut self, drive: RemovedDrive, removed: bool) {
        let key = key_of(&drive.subject);
        self.waiting.retain(|w| key_of(&w.drive.subject) != key);
        self.waiting.push(Waiting {
            drive,
            removed,
            refused: false,
        });
    }

    /// The account took `item`.
    fn told(&mut self, item: &Waiting) {
        let key = key_of(&item.drive.subject);
        self.waiting.retain(|w| w != item);
        self.markers.retain(|m| key_of(&m.subject) != key);
        if item.removed {
            self.markers.push(item.drive.clone());
        }
    }

    fn refused(&mut self, item: &Waiting) {
        if let Some(waiting) = self.waiting.iter_mut().find(|w| *w == item) {
            waiting.refused = true;
        }
    }

    /// What the account says now. A refused change ends once it agrees.
    fn heard(&mut self, markers: Vec<RemovedDrive>) {
        self.waiting.retain(|w| {
            let key = key_of(&w.drive.subject);
            !w.refused || markers.iter().any(|m| key_of(&m.subject) == key) != w.removed
        });
        self.markers = markers;
    }
}

impl Db {
    fn known_removed(&self) -> Known {
        self.kv
            .get(Tree::PluginMeta, &self.drive_preference_key(KEY))
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn change_removed<T>(&self, change: impl FnOnce(&mut Known) -> T) -> AtomicResult<T> {
        static CHANGING: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _one_at_a_time = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let mut known = self.known_removed();
        let result = change(&mut known);
        self.kv.insert(
            Tree::PluginMeta,
            &self.drive_preference_key(KEY),
            &serde_json::to_vec(&known)?,
        )?;
        self.flush()?;
        Ok(result)
    }

    /// The drives taken off the list, here or on another device. Never the
    /// private drive, nor the drive that is open now: those are on the list.
    pub fn removed_drives(&self) -> Vec<RemovedDrive> {
        let mut seen: Vec<String> = self
            .private_drive_subject()
            .ok()
            .into_iter()
            .chain(self.get_active_drive())
            .map(|d| key_of(&d))
            .collect();
        let mut removed = self.known_removed().removed();
        removed.retain(|d| {
            let key = key_of(&d.subject);
            let new = !seen.contains(&key);
            seen.push(key);
            new
        });
        removed
    }

    /// The removed drives this device holds, also one that is open. They go on
    /// syncing and being backed up: removing only changes the list.
    pub(crate) fn held_removed_drives(&self) -> Vec<String> {
        let removed = self.known_removed().removed();
        let subjects = removed.iter().map(|d| key_of(&d.subject));
        subjects.filter(|s| self.has_resource_locally(s)).collect()
    }

    /// Remember that `drive` was taken off the list.
    pub fn note_drive_removed(&self, drive: RemovedDrive) -> AtomicResult<()> {
        self.change_removed(|known| known.wait(drive, true))
    }

    /// Remember that `drive` is on the list again. Does nothing for a drive
    /// that was not removed.
    pub(crate) fn note_drive_listed(&self, drive: &str) -> AtomicResult<()> {
        let key = key_of(drive);
        let Some(removed) = self
            .known_removed()
            .removed()
            .into_iter()
            .find(|d| key_of(&d.subject) == key)
        else {
            return Ok(());
        };
        self.change_removed(|known| known.wait(removed, false))
    }

    /// Tell the account what it was not told yet and read its markers. Without
    /// an answer a change waits for the next time. Returns whether the removed
    /// drives changed.
    pub async fn sync_removed_drives(&self, account: &dyn AccountService) -> AtomicResult<bool> {
        // Another account may sign in while this waits.
        let db = self.with_own_agent(Some(self.get_default_agent()?));
        let before = db.known_removed();
        for item in before.waiting.iter().filter(|w| !w.refused) {
            match tell(account, item).await {
                Ok(Ok(())) => db.change_removed(|known| known.told(item))?,
                Ok(Err(status)) if is_final(status) => {
                    db.change_removed(|known| known.refused(item))?
                }
                Ok(Err(status)) => tracing::warn!("the account refused a removed drive: {status}"),
                Err(e) => tracing::warn!("could not tell the account about a removed drive: {e}"),
            }
        }
        let catalog = account.call("GET", "drives/catalog", None).await?;
        let catalog = catalog.map_err(|status| format!("Drive catalog refused ({status})"))?;
        let markers = markers_of(&catalog)?;
        db.change_removed(|known| {
            known.heard(markers);
            known.removed() != before.removed()
        })
    }
}

async fn tell(account: &dyn AccountService, item: &Waiting) -> AtomicResult<Result<(), u16>> {
    let drive = &item.drive.subject;
    if !item.removed {
        let body = json!({ "drive_subject": drive });
        let answer = account.call("POST", "drives/restore", Some(body)).await?;
        return Ok(answer.map(|_| ()));
    }
    // The account only removes a drive it knows, and keeps its name for later.
    let entry = json!([item.drive]);
    if let Err(status) = account.call("POST", "drives/catalog", Some(entry)).await? {
        return Ok(Err(status));
    }
    // Without `forget_only` an older service deletes the backup.
    let body = json!({ "drive_subject": drive, "forget_only": true });
    let answer = account.call("POST", "drives/remove", Some(body)).await?;
    Ok(answer.map(|_| ()))
}

/// The markers in a catalog. An older service gives subjects without names.
fn markers_of(catalog: &Json) -> AtomicResult<Vec<RemovedDrive>> {
    if let Some(named) = catalog.get("removed_drives") {
        return Ok(serde_json::from_value(named.clone())?);
    }
    let subjects = catalog.get("removed").ok_or("Invalid drive catalog")?;
    let subjects: Vec<String> = serde_json::from_value(subjects.clone())?;
    let bare = |subject| RemovedDrive {
        subject,
        name: None,
        emoji: None,
    };
    Ok(subjects.into_iter().map(bare).collect())
}
