//! Which drives this device keeps.
//!
//! By default a device keeps every drive its agent lists, files included. An
//! app that works in one drive (a baby log, a shopping list) should not copy
//! the person's whole workspace: [`Db::keep_only_drives`] names the drives it
//! wants, stops the others from being fetched or accepted from a peer, and
//! removes the copies that are already here.
//!
//! Removing a local copy is not a destroy. No commit is signed, no tombstone
//! is written and nothing is announced, so the other devices and servers keep
//! theirs, and [`Db::keep_all_drives`] lets the drive be fetched again.

use std::collections::HashSet;

use super::blob_gc::BlobHash;
use super::trees::{Transaction, Tree};
use super::DriveInfo;
use crate::errors::AtomicResult;
use crate::{urls, Db, Storelike, Subject, Value};

const KEPT: &str = "kept_drives";
/// Hashes of the files of dropped drives, until they are deleted. Written
/// before the drives go, so an interrupted run finishes at the next call.
const DROPPED_BLOBS: &[u8] = b"kept_drives/dropped_blobs";
/// The drives being dropped, for the same reason: once its root is gone,
/// nothing here tells that a drive in no list was one of them.
const DROPPING: &[u8] = b"kept_drives/dropping";

/// What [`Db::keep_only_drives`] removed from this device.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DroppedDrives {
    pub drives: usize,
    pub resources: usize,
    pub blobs: usize,
    pub blob_bytes: u64,
    /// Drives left alone: they have edits that were not delivered yet, or a
    /// drive that is kept sits inside them.
    pub skipped: Vec<String>,
}

/// A drive's subject in one spelling, for comparing drives.
pub(super) fn key_of(drive: &str) -> String {
    crate::identifiers::canonicalize_scheme(&Subject::from(drive).pure_id())
}

impl Db {
    /// The drives named in [`Self::keep_only_drives`], `None` when this device
    /// keeps all of them.
    pub fn kept_drives(&self) -> Option<Vec<String>> {
        let bytes = self
            .kv
            .get(Tree::PluginMeta, &self.drive_preference_key(KEPT))
            .ok()??;
        serde_json::from_slice(&bytes).ok()
    }

    /// Whether `drive` belongs on this device. The active drive and the
    /// private drive (the list of the others) always do.
    pub fn keeps_drive(&self, drive: &str) -> bool {
        let Some(kept) = self.kept_drives() else {
            return true;
        };
        let wanted = key_of(drive);
        kept.iter()
            .cloned()
            .chain(self.get_active_drive())
            .chain(self.private_drive_subject().ok())
            .any(|d| key_of(&d) == wanted)
    }

    /// Keep every drive again: the missing ones are fetched as usual.
    pub fn keep_all_drives(&self) -> AtomicResult<()> {
        self.kv
            .remove(Tree::PluginMeta, &self.drive_preference_key(KEPT))?;
        self.flush()
    }

    /// Keep only `drives` on this device, besides the active and the private
    /// drive, from now on. Local copies of other drives are removed, with the
    /// files nothing else here refers to. The file on disk shrinks at the next
    /// compaction.
    pub async fn keep_only_drives(&self, drives: &[String]) -> AtomicResult<DroppedDrives> {
        self.kv.insert(
            Tree::PluginMeta,
            &self.drive_preference_key(KEPT),
            &serde_json::to_vec(drives)?,
        )?;
        self.flush()?;

        // The listed ones that are not here count too: something of them may be.
        // One taken off the list stays, as this may be its last copy.
        let listed: Vec<String> = self
            .listed_drives()
            .await?
            .into_iter()
            .filter(|d| !self.keeps_drive(d))
            .collect();
        self.drop_local_drives(&listed).await
    }

    /// Drives stored here that this device does not keep and that none of the
    /// agent's lists name. [`Self::keep_only_drives`] leaves them: they may be
    /// another account's in the same store, or the last copy there is. Show
    /// them to the person, then pass them to [`Self::drop_local_drives`].
    pub async fn unlisted_drives(&self) -> AtomicResult<Vec<DriveInfo>> {
        if self.kept_drives().is_none() {
            return Ok(Vec::new());
        }
        let listed: HashSet<String> = self
            .listed_drives()
            .await?
            .iter()
            .map(|d| key_of(d))
            .collect();
        let mut unlisted = Vec::new();
        for subject in self.drive_subjects().await {
            if self.keeps_drive(&subject) || listed.contains(&key_of(&subject)) {
                continue;
            }
            let resource = self.get_resource_shallow(&subject.as_str().into())?;
            let name = resource.get(urls::NAME).map(|n| n.to_string());
            unlisted.push(DriveInfo {
                name: name.unwrap_or_default(),
                subject,
            });
        }
        Ok(unlisted)
    }

    /// Remove the local copies of `drives`, as [`Self::keep_only_drives`] does.
    /// Those this device keeps, or that have undelivered edits, are skipped.
    pub async fn drop_local_drives(&self, drives: &[String]) -> AtomicResult<DroppedDrives> {
        let pending: HashSet<String> = crate::sync::outbox::Outbox::pending_drives(self)
            .await?
            .iter()
            .map(|d| key_of(d))
            .collect();
        let mut report = DroppedDrives::default();
        let mut dropping: HashSet<String> = match self.kv.get(Tree::PluginMeta, DROPPING)? {
            Some(bytes) => serde_json::from_slice(&bytes)?,
            None => HashSet::new(),
        };
        dropping.extend(drives.iter().map(|d| key_of(d)));
        dropping.retain(|drive| {
            let here = self.has_resource_locally(drive);
            let stays = self.keeps_drive(drive) || pending.contains(drive);
            if stays && here {
                report.skipped.push(drive.clone());
            }
            !stays
        });
        if !dropping.is_empty() {
            self.kv
                .insert(Tree::PluginMeta, DROPPING, &serde_json::to_vec(&dropping)?)?;
        }
        for drive in dropping.clone() {
            if self.has_resource_locally(&drive)
                && !self.drop_local_drive(&drive, &mut report).await?
            {
                dropping.remove(&drive);
                report.skipped.push(drive);
            }
        }
        self.drop_strays(&dropping, &mut report).await?;
        self.delete_dropped_blobs(&mut report).await?;
        self.kv.remove(Tree::PluginMeta, DROPPING)?;
        self.flush()?;
        Ok(report)
    }

    /// Remove what is left of the drives in `others`. A device can hold a
    /// document without the folder it sits in, so walking down from the drive
    /// misses it, and the drive itself may have gone in an earlier run.
    async fn drop_strays(
        &self,
        others: &HashSet<String>,
        report: &mut DroppedDrives,
    ) -> AtomicResult<()> {
        if others.is_empty() {
            return Ok(());
        }
        // An edit whose drive cannot be told is not known to be in one of them.
        let mut unsent = HashSet::new();
        for outbox in crate::sync::outbox::Outbox::all_signers(self) {
            unsent.extend(outbox.entries()?.iter().map(|e| key_of(&e.subject)));
        }
        let mut strays = Vec::new();
        for resource in self.all_resources(false) {
            let subject = resource.get_subject();
            if unsent.contains(&key_of(subject.as_str())) {
                continue;
            }
            let owner = crate::hierarchy::current_drive(self, &resource).await;
            let stray = match owner {
                Some(owner) => others.contains(&key_of(owner.as_str())),
                // No drive to be found: a path below a drive's own says it too,
                // that of the missing folder as much as the resource's own
                // (files are kept flat, at `/files/x`).
                None => {
                    let parent = resource.get(urls::PARENT).map(|p| p.to_string());
                    let parent = parent.ok().map(Subject::from);
                    others.iter().any(|d| {
                        let drive = Subject::from(d.as_str());
                        subject.is_within_drive(&drive)
                            || parent.as_ref().is_some_and(|p| p.is_within_drive(&drive))
                    })
                }
            };
            if stray {
                strays.push(subject.pure_id());
            }
        }
        for stray in strays {
            // Gone already when it sat below an earlier one.
            if self.has_resource_locally(&stray) {
                self.drop_local_tree(&stray, &unsent, report).await?;
            }
        }
        Ok(())
    }

    /// `false` when the drive was left alone, because a kept drive sits in it.
    async fn drop_local_drive(
        &self,
        drive: &str,
        report: &mut DroppedDrives,
    ) -> AtomicResult<bool> {
        let dropped = self.drop_local_tree(drive, &HashSet::new(), report).await?;
        report.drives += usize::from(dropped);
        Ok(dropped)
    }

    /// Remove `root` and all below it, unless that holds a kept drive or one
    /// of the `unsent` resources.
    async fn drop_local_tree(
        &self,
        root: &str,
        unsent: &HashSet<String>,
        report: &mut DroppedDrives,
    ) -> AtomicResult<bool> {
        let mut transaction = Transaction::new();
        let mut removed = Vec::new();
        self.recursive_remove(&root.into(), &mut transaction, &mut removed, None, None)
            .await?;
        let mut hashes = self.dropped_blobs()?;
        for r in &removed {
            let id = r.subject.pure_id();
            if unsent.contains(&key_of(&id)) {
                return Ok(false);
            }
            let resource = self.get_resource_shallow(&r.subject)?;
            let is_drive = matches!(resource.get(urls::IS_A), Ok(Value::ResourceArray(classes))
                if classes.iter().any(|c| c.to_string() == urls::DRIVE));
            if is_drive && self.keeps_drive(&id) {
                return Ok(false);
            }
            for value in resource.get_propvals().values() {
                super::blob_gc::scan_value(value, &mut hashes);
            }
        }
        self.save_dropped_blobs(&hashes)?;
        let gone: Vec<String> = removed.iter().map(|r| r.subject.pure_id()).collect();
        // Before, so no backup claims to hold what is going, and after, for
        // what an import read back in between.
        crate::vault::lane::distrust_lanes(self, &gone)?;
        for id in &gone {
            // An old deletion mark would keep it from coming back, and the
            // next backup would report it as deleted.
            crate::sync::tombstones::clear_tombstone(self, id);
        }
        self.apply_transaction_with_source(&mut transaction, None, Vec::new(), false)?;
        crate::vault::lane::distrust_lanes(self, &gone)?;
        for id in &gone {
            crate::envelopes::clear_envelopes(self, id);
        }
        report.resources += removed.len();
        Ok(true)
    }

    fn dropped_blobs(&self) -> AtomicResult<HashSet<BlobHash>> {
        let bytes = self.kv.get(Tree::PluginMeta, DROPPED_BLOBS)?;
        Ok(bytes
            .unwrap_or_default()
            .as_chunks::<32>()
            .0
            .iter()
            .copied()
            .collect())
    }

    fn save_dropped_blobs(&self, hashes: &HashSet<BlobHash>) -> AtomicResult<()> {
        let bytes: Vec<u8> = hashes.iter().flatten().copied().collect();
        self.kv.insert(Tree::PluginMeta, DROPPED_BLOBS, &bytes)?;
        Ok(())
    }

    /// Delete the files of dropped drives, except what a resource that is
    /// still here refers to (also files are shared by their content).
    async fn delete_dropped_blobs(&self, report: &mut DroppedDrives) -> AtomicResult<()> {
        let dropped = self.dropped_blobs()?;
        if dropped.is_empty() {
            return Ok(());
        }
        let referenced = self.referenced_blob_hashes().await?;
        let blobs = self.blob_store();
        for hash in dropped.difference(&referenced) {
            let Some(size) = blobs.size(hash).await? else {
                continue;
            };
            self.delete_blob(hash).await?;
            report.blobs += 1;
            report.blob_bytes += size;
        }
        self.kv.remove(Tree::PluginMeta, DROPPED_BLOBS)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::ForAgent;
    use crate::sync::outbox::Outbox;
    use crate::Resource;

    /// A file in `drive` whose bytes are `bytes`; returns its subject and hash.
    async fn add_file(db: &Db, drive: &str, name: &str, bytes: &[u8]) -> (String, BlobHash) {
        let hash: BlobHash = blake3::hash(bytes).into();
        db.put_blob(&hash, bytes).await.unwrap();
        let subject = format!("atomic:file-{name}");
        let mut file = Resource::new(subject.as_str().into());
        file.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.into()))
            .unwrap();
        file.set_unsafe(
            urls::NAME.into(),
            Value::String(format!("atomic:blob:{}", hex::encode(hash))),
        )
        .unwrap();
        db.add_resource_opts(&file, false, true, true)
            .await
            .unwrap();
        (subject, hash)
    }

    fn deliver_all(db: &Db) {
        for outbox in Outbox::all_signers(db) {
            for entry in outbox.entries().unwrap() {
                outbox.clear(&entry.subject).unwrap();
            }
        }
    }

    #[tokio::test]
    async fn other_drives_leave_this_device_without_being_destroyed() {
        let db = Db::init_temp("keep_only_drives").await.unwrap();
        let (_, home) = db.setup("Alice").await.unwrap();
        let work = db.create_drive("Work").await.unwrap();
        let baby = db.create_drive("Baby").await.unwrap();
        db.set_active_drive(&baby).unwrap();
        let (work_file, only_work) = add_file(&db, &work, "a", b"work only").await;
        let (_, shared) = add_file(&db, &work, "b", b"in both").await;
        let (baby_file, _) = add_file(&db, &baby, "c", b"in both").await;
        deliver_all(&db);
        assert!(db.keeps_drive(&work), "all drives by default");

        let report = db
            .keep_only_drives(std::slice::from_ref(&baby))
            .await
            .unwrap();
        assert_eq!((report.drives, report.blobs), (1, 1), "{report:?}");
        assert!(report.skipped.is_empty());
        assert!(!db.has_resource_locally(&work));
        assert!(!db.has_resource_locally(&work_file));
        assert!(db.get_blob(&only_work).await.unwrap().is_none());
        assert!(db.get_blob(&shared).await.unwrap().is_some());
        assert!(db.has_resource_locally(&baby) && db.has_resource_locally(&baby_file));
        assert!(db.has_resource_locally(&home), "the list of drives stays");

        // Not destroyed: nothing to tell others, and it may come back.
        assert!(!crate::sync::tombstones::is_tombstoned(&db, &work));
        assert!(!crate::sync::tombstones::is_tombstoned(&db, &work_file));
        assert!(Outbox::pending_drives(&db).await.unwrap().is_empty());
        assert!(db
            .list_drives()
            .await
            .unwrap()
            .iter()
            .any(|d| d.subject == work));

        // A peer cannot bring it back until the device keeps all drives again.
        let agent = ForAgent::AgentSubject(db.get_default_agent().unwrap().subject);
        assert!(!crate::sync::engine::admit_unknown_drive(
            &db, &work, &agent, false
        ));
        db.keep_all_drives().unwrap();
        assert!(crate::sync::engine::admit_unknown_drive(
            &db, &work, &agent, false
        ));
    }

    /// `subject` below a folder that is not on this device.
    async fn add_orphan(db: &Db, subject: &str, drive: Option<&str>) {
        add_below(db, subject, "internal:/not-here", drive).await;
    }

    async fn add_below(db: &Db, subject: &str, parent: &str, drive: Option<&str>) {
        let mut orphan = Resource::new(subject.into());
        orphan
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
            .unwrap();
        if let Some(drive) = drive {
            orphan
                .set_unsafe(urls::DRIVE_PROP.into(), Value::AtomicUrl(drive.into()))
                .unwrap();
        }
        db.add_resource_opts(&orphan, false, true, true)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn what_hangs_below_a_missing_folder_goes_too() {
        let db = Db::init_temp("keep_only_drives_strays").await.unwrap();
        db.setup("Alice").await.unwrap();
        let work = db.create_drive("Work").await.unwrap();
        let baby = db.create_drive("Baby").await.unwrap();
        // A drive of an older server, no longer on this device itself.
        let old = "internal:/drive/old";
        db.set_active_drive(old).unwrap();
        db.set_active_drive(&baby).unwrap();
        add_orphan(&db, "atomic:stamped", Some(&work)).await;
        add_orphan(&db, "internal:/drive/old/folder/doc", None).await;
        add_below(&db, "internal:/files/x", "internal:/drive/old/images", None).await;
        add_below(
            &db,
            "internal:/files/y",
            "internal:/drive/older/images",
            None,
        )
        .await;
        add_orphan(&db, "internal:/drive/older/doc", None).await;
        add_orphan(&db, "atomic:of-baby", Some(&baby)).await;
        add_orphan(&db, "internal:/drive/old/moved", Some(&baby)).await;
        add_orphan(&db, "atomic:of-nobody", None).await;
        deliver_all(&db);

        db.keep_only_drives(std::slice::from_ref(&baby))
            .await
            .unwrap();
        assert!(!db.has_resource_locally("atomic:stamped"));
        assert!(!db.has_resource_locally("internal:/drive/old/folder/doc"));
        assert!(!db.has_resource_locally("internal:/files/x"));
        for stays in [
            "internal:/files/y",
            "internal:/drive/older/doc",
            "atomic:of-baby",
            "internal:/drive/old/moved",
            "atomic:of-nobody",
        ] {
            assert!(db.has_resource_locally(stays), "{stays}");
        }
        // Again finds nothing more.
        let again = db.keep_only_drives(&[baby]).await.unwrap();
        assert_eq!(again, DroppedDrives::default());
    }

    #[tokio::test]
    async fn a_drive_in_no_list_goes_only_when_asked() {
        let db = Db::init_temp("keep_only_drives_unlisted").await.unwrap();
        db.setup("Alice").await.unwrap();
        let baby = db.create_drive("Baby").await.unwrap();
        db.set_active_drive(&baby).unwrap();
        let old = "internal:/drive/old";
        let mut root = Resource::new(old.into());
        root.set_unsafe(
            urls::IS_A.into(),
            Value::ResourceArray(vec![urls::DRIVE.into()]),
        )
        .unwrap();
        root.set_unsafe(urls::NAME.into(), Value::String("Old".into()))
            .unwrap();
        db.add_resource_opts(&root, false, true, true)
            .await
            .unwrap();
        add_below(&db, "internal:/files/x", "internal:/drive/old/images", None).await;
        deliver_all(&db);
        assert!(db.unlisted_drives().await.unwrap().is_empty());

        let first = db
            .keep_only_drives(std::slice::from_ref(&baby))
            .await
            .unwrap();
        assert_eq!(first.resources, 0, "{first:?}");
        let unlisted = db.unlisted_drives().await.unwrap();
        assert_eq!(unlisted.len(), 1);
        assert_eq!(
            (unlisted[0].subject.as_str(), unlisted[0].name.as_str()),
            (old, "Old")
        );

        let asked = [old.to_string(), baby.clone()];
        let report = db.drop_local_drives(&asked).await.unwrap();
        assert_eq!((report.drives, report.resources), (1, 2), "{report:?}");
        assert_eq!(report.skipped, std::slice::from_ref(&baby));
        assert!(!db.has_resource_locally(old));
        assert!(!db.has_resource_locally("internal:/files/x"));
        assert!(db.has_resource_locally(&baby));
        assert!(db.unlisted_drives().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_drive_taken_off_the_list_goes_only_when_asked() {
        let db = Db::init_temp("keep_only_drives_removed").await.unwrap();
        db.setup("Alice").await.unwrap();
        let removed = db.create_drive("Removed").await.unwrap();
        let open = db.create_drive("Open").await.unwrap();
        let baby = db.create_drive("Baby").await.unwrap();
        db.set_active_drive(&open).unwrap();
        db.set_active_drive(&baby).unwrap();
        let node = crate::runtime::AtomicNode::from_db(db.clone());
        for drive in [&removed, &open] {
            crate::host::lists::forget_drive(&node, &crate::host::NoPush, drive)
                .await
                .unwrap();
        }
        // Opened again: treated as any other drive.
        db.set_active_drive(&open).unwrap();
        db.set_active_drive(&baby).unwrap();
        deliver_all(&db);
        let synced = db.list_drives().await.unwrap();
        assert!(synced.iter().any(|d| d.subject == removed));

        let report = db.keep_only_drives(&[baby]).await.unwrap();
        assert_eq!(report.drives, 1, "{report:?}");
        assert!(!db.has_resource_locally(&open));
        assert!(db.has_resource_locally(&removed));
        let unlisted = db.unlisted_drives().await.unwrap();
        assert_eq!(unlisted.len(), 1);
        assert_eq!(
            (unlisted[0].subject.as_str(), unlisted[0].name.as_str()),
            (removed.as_str(), "Removed")
        );
    }

    #[tokio::test]
    async fn a_drive_with_undelivered_edits_stays() {
        let db = Db::init_temp("keep_only_drives_pending").await.unwrap();
        db.setup("Alice").await.unwrap();
        let work = db.create_drive("Work").await.unwrap();
        let baby = db.create_drive("Baby").await.unwrap();
        db.set_active_drive(&baby).unwrap();
        deliver_all(&db);
        let mut root = db.get_resource(&work.as_str().into()).await.unwrap();
        root.set_unsafe(urls::NAME.into(), Value::String("Edited".into()))
            .unwrap();
        crate::runtime::AtomicNode::from_db(db.clone())
            .save_locally(&mut root)
            .await
            .unwrap();
        assert!(!Outbox::pending_drives(&db).await.unwrap().is_empty());

        let report = db.keep_only_drives(&[baby]).await.unwrap();
        assert_eq!(report.drives, 0);
        assert_eq!(report.skipped.len(), 1);
        assert!(db.has_resource_locally(&work));
    }
}
