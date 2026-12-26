//! Whose lane is it. Installs that started as a copy of one another, a
//! database that was cleared or put back, and the control plane that prunes on
//! the word of whoever publishes a checkpoint.
//!
//! Every install is a real store of its own. [`Cloud`] follows
//! `atomic-saas/src/vault.rs`: the lane heads count the newest checkpoint's
//! coverage, and a prune deletes what that checkpoint covers or contains.

use super::dek::DriveVaultKey;
use super::lane::{begin_lane, OwnLane};
use super::store::{MemoryVaultStore, VaultObjectStore};
use super::sync::*;
use crate::db::{trees::Tree, Db};
use crate::storelike::Storelike;
use crate::{urls, Subject, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;

const PSEUDONYM: &str = "testpseudonym";

fn key() -> DriveVaultKey {
    DriveVaultKey::from_bytes([5u8; 32], 1)
}

/// What `atomic-device-id` made of it before: one id per copied profile.
const SHARED: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

type Published = (BTreeMap<String, u32>, Vec<u64>);

#[derive(Default)]
struct Cloud {
    objects: MemoryVaultStore,
    checkpoints: Mutex<BTreeMap<u64, Published>>,
}

impl Cloud {
    fn keys(&self) -> Vec<String> {
        self.objects.list(&drive_prefix(PSEUDONYM)).unwrap()
    }

    fn anchor(&self) -> (u64, Published) {
        let checkpoints = self.checkpoints.lock().unwrap();
        let newest = checkpoints.last_key_value();
        newest.map(|(n, c)| (*n, c.clone())).unwrap_or_default()
    }

    fn heads(&self) -> BTreeMap<String, u32> {
        let mut heads = self.anchor().1 .0;
        for (lane, segment) in self.keys().iter().filter_map(|k| parse_segment_key(k)) {
            let head = heads.entry(lane).or_default();
            *head = (*head).max(segment);
        }
        heads
    }

    /// What the control plane deletes once the undelete window is over.
    fn prune(&self) {
        let (newest, (coverage, contains)) = self.anchor();
        for object in self.keys() {
            let covered = parse_segment_key(&object)
                .is_some_and(|(lane, segment)| coverage.get(&lane).is_some_and(|c| segment <= *c));
            let contained =
                parse_checkpoint_key(&object).is_some_and(|n| n < newest && contains.contains(&n));
            if covered || contained {
                self.objects.remove(&object).unwrap();
            }
        }
    }

    /// The older checkpoints the newest does not contain.
    fn unsuperseded(&self) -> Vec<u64> {
        let (newest, (_, contains)) = self.anchor();
        let numbers = self.keys();
        let numbers = numbers.iter().filter_map(|k| parse_checkpoint_key(k));
        numbers
            .filter(|n| *n < newest && !contains.contains(n))
            .collect()
    }

    fn bytes_of(&self, keys: &[String]) -> usize {
        let size = |k: &String| self.objects.get(k).unwrap().len();
        keys.iter().map(size).sum()
    }

    fn bytes(&self) -> usize {
        self.bytes_of(&self.keys())
    }
}

/// One install. `shared` is the lane an app from before [`OwnLane`] writes:
/// the same one on every computer its data was copied to. `None` is the app as
/// it is now.
struct Install {
    db: Db,
    shared: Option<String>,
    /// Whether a pull also takes the checkpoints nothing contains yet.
    reads_older: bool,
}

impl Install {
    async fn new(shared: Option<&str>) -> Self {
        let db = Db::init_redb(Some("https://localhost".into()))
            .await
            .unwrap();
        db.populate().await.unwrap();
        Self {
            db,
            shared: shared.map(str::to_string),
            reads_older: false,
        }
    }

    /// The data folder, copied: every row of the database.
    async fn copy(&self) -> Self {
        let db = Db::init_redb(Some("https://localhost".into()))
            .await
            .unwrap();
        for tree in Tree::ALL {
            for row in self.db.kv.iter_tree(tree) {
                let (key, value) = row.unwrap();
                db.kv.insert(tree, &key, &value).unwrap();
            }
        }
        db.set_default_agent(self.db.get_default_agent().unwrap());
        Self {
            db,
            shared: self.shared.clone(),
            reads_older: self.reads_older,
        }
    }

    /// The lane to write and the last segment of it, as this app decides it.
    fn lane(&self, cloud: &Cloud) -> (String, u32) {
        let heads = cloud.heads();
        if let Some(lane) = self.shared.clone() {
            let head = heads.get(&lane).copied().unwrap_or(0);
            return (lane, head);
        }
        let own = begin_lane(&self.db, PSEUDONYM, &heads).unwrap();
        (own.lane, own.segment)
    }

    fn update_app(&mut self) {
        self.shared = None;
    }

    /// Catch up. Returns the objects downloaded.
    async fn pull(&self, cloud: &Cloud) -> Vec<String> {
        let (read, stuck) = self.catch_up(cloud).await;
        assert_eq!(stuck, Vec::<String>::new());
        read
    }

    /// [`Self::pull`], also returning what does not apply because something in
    /// the vault is missing.
    async fn catch_up(&self, cloud: &Cloud) -> (Vec<String>, Vec<String>) {
        let (lane, _) = self.lane(cloud);
        let (heads, keys, newest) = (cloud.heads(), cloud.keys(), cloud.anchor().0);
        let older = match self.reads_older {
            true => cloud.unsuperseded(),
            false => Vec::new(),
        };
        let mut read = Vec::new();
        let mut previous = Vec::new();
        loop {
            let state = read_lane_state(&self.db, PSEUDONYM, &lane);
            let plan = plan_pull(&state, &lane, &heads, &keys, newest, &older);
            if plan.objects.is_empty() || plan.objects == previous {
                assert_eq!(plan.behind, !plan.objects.is_empty());
                return (read, plan.objects);
            }
            let own = Some((PSEUDONYM, lane.as_str()));
            import_vault_objects(&self.db, &key(), &cloud.objects, &plan.objects, own)
                .await
                .unwrap();
            read.extend(plan.objects.clone());
            previous = plan.objects;
        }
    }

    /// Seal and upload, without recording it: what is left when the app stops
    /// right after the confirmation. Returns what to commit.
    async fn upload(
        &self,
        drive: &Subject,
        cloud: &Cloud,
        policy: CheckpointPolicy,
    ) -> Option<(BackupSummary, String, u32)> {
        let (lane, last) = self.lane(cloud);
        let newest = cloud.anchor().0;
        let summary = export_vault_segment(
            &self.db,
            drive,
            &key(),
            &cloud.objects,
            PSEUDONYM,
            &lane,
            last + 1,
            newest + 1,
            newest > 0,
            &cloud.heads(),
            policy,
        )
        .await
        .unwrap()?;
        if summary.kind == SegmentKind::Checkpoint {
            let record = (summary.coverage.clone(), summary.contains.clone());
            cloud.checkpoints.lock().unwrap().insert(newest + 1, record);
        }
        Some((summary, lane, last + 1))
    }

    async fn back_up_with(
        &self,
        drive: &Subject,
        cloud: &Cloud,
        policy: CheckpointPolicy,
    ) -> Option<BackupSummary> {
        let (summary, lane, segment) = self.upload(drive, cloud, policy).await?;
        commit_lane_state(&self.db, PSEUDONYM, &lane, segment).unwrap();
        Some(summary)
    }

    async fn back_up(&self, drive: &Subject, cloud: &Cloud) -> Option<BackupSummary> {
        self.back_up_with(drive, cloud, CheckpointPolicy::default())
            .await
    }

    async fn checkpoint(&self, drive: &Subject, cloud: &Cloud) -> BackupSummary {
        let policy = CheckpointPolicy {
            max_segments: 0,
            ..Default::default()
        };
        self.back_up_with(drive, cloud, policy).await.unwrap()
    }

    /// The pass every host runs: other devices first, then its own edits.
    async fn sync(&self, drive: &Subject, cloud: &Cloud) -> Option<BackupSummary> {
        self.pull(cloud).await;
        self.back_up(drive, cloud).await
    }

    /// Take `drive` off this device, with nothing left to deliver.
    async fn leave(&self, drive: &str) {
        let other = self.db.create_drive("Other").await.unwrap();
        self.db.set_active_drive(&other).unwrap();
        for outbox in crate::sync::outbox::Outbox::all_signers(&self.db) {
            for entry in outbox.entries().unwrap() {
                outbox.clear(&entry.subject).unwrap();
            }
        }
        self.db.keep_only_drives(&[other]).await.unwrap();
        let report = self.db.drop_local_drives(&[drive.into()]).await.unwrap();
        assert!(report.skipped.is_empty(), "{report:?}");
        assert!(!self.db.has_resource_locally(drive), "{report:?}");
    }

    async fn delete(&self, note: &str) {
        let subject = Subject::from_raw(note, None);
        self.db.remove_resource(&subject).await.unwrap();
    }

    async fn rename(&self, note: &str, name: &str) {
        let subject = Subject::from_raw(note, None);
        let mut resource = self.db.get_resource(&subject).await.unwrap();
        resource
            .set_unsafe(urls::NAME.into(), Value::String(name.into()))
            .unwrap();
        resource.save_locally(&self.db).await.unwrap();
    }

    async fn note(&self, drive: &Subject, name: &str) -> String {
        let made = self
            .db
            .create_resource(urls::FOLDER, drive.as_str(), name, None);
        made.await.unwrap()
    }

    async fn names(&self, drive: &Subject) -> BTreeSet<String> {
        let mut names = BTreeSet::new();
        for subject in crate::sync::engine::collect_drive_subjects(&self.db, drive).await {
            let subject = Subject::from_raw(&subject, None);
            let resource = self.db.get_resource(&subject).await.unwrap();
            if let Ok(Value::String(name)) = resource.get(urls::NAME) {
                names.insert(name.clone());
            }
        }
        names
    }
}

/// The names of the notes a new device gets back.
async fn restored(drive: &Subject, cloud: &Cloud) -> BTreeSet<String> {
    let fresh = Install::new(None).await;
    fresh.pull(cloud).await;
    fresh.names(drive).await
}

/// [`restored`], also from the checkpoints nothing contains yet.
async fn all_restored(drive: &Subject, cloud: &Cloud) -> BTreeSet<String> {
    let mut fresh = Install::new(None).await;
    fresh.reads_older = true;
    fresh.pull(cloud).await;
    fresh.names(drive).await
}

/// An install with two notes, backed up as a checkpoint and one segment.
async fn first_install(shared: Option<&str>, cloud: &Cloud) -> (Install, Subject) {
    let first = Install::new(shared).await;
    let (_agent, drive) = first.db.setup("alice").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    first.note(&drive, "in the checkpoint").await;
    first.sync(&drive, cloud).await;
    first.note(&drive, "in a segment").await;
    first.sync(&drive, cloud).await;
    (first, drive)
}

/// [`first_install`], with a drive that is not the private one: that stays.
async fn install_with_family(shared: Option<&str>, cloud: &Cloud) -> (Install, Subject) {
    let first = Install::new(shared).await;
    first.db.setup("alice").await.unwrap();
    let drive = first.db.create_drive("Family").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    first.note(&drive, "in the checkpoint").await;
    first.sync(&drive, cloud).await;
    first.note(&drive, "in a segment").await;
    first.sync(&drive, cloud).await;
    (first, drive)
}

fn assert_has(names: &BTreeSet<String>, wanted: &[&str]) {
    for name in wanted {
        assert!(names.contains(*name), "{name:?} is lost: {names:?}");
    }
}

/// Why the lane may not come from anything that is copied with the data. Two
/// computers with one lane id: B never reads A's segment, says its checkpoint
/// covers it, and the control plane deletes it.
#[tokio::test]
async fn copies_that_share_a_lane_lose_an_edit() {
    let cloud = Cloud::default();
    let (a, drive) = first_install(Some(SHARED), &cloud).await;
    let b = a.copy().await;

    a.note(&drive, "written on A").await;
    a.sync(&drive, &cloud).await;
    b.note(&drive, "written on B").await;
    b.pull(&cloud).await;
    b.checkpoint(&drive, &cloud).await;
    cloud.prune();

    let names = restored(&drive, &cloud).await;
    assert_has(&names, &["written on B"]);
    assert!(!names.contains("written on A"), "{names:?}");
}

/// What a copy costs: whoever writes second takes a lane of its own and reads
/// only what it missed. Nothing is sent or read again.
#[tokio::test]
async fn a_copied_install_takes_a_lane_of_its_own() {
    for original_first in [true, false] {
        let cloud = Cloud::default();
        let (a, drive) = first_install(None, &cloud).await;
        let b = a.copy().await;
        let (first, second) = if original_first { (&a, &b) } else { (&b, &a) };

        first.note(&drive, "written first").await;
        let sent = first.sync(&drive, &cloud).await.unwrap();
        second.note(&drive, "written second").await;
        assert_eq!(second.pull(&cloud).await, [sent.object_key]);
        let sent = second.back_up(&drive, &cloud).await.unwrap();
        assert_eq!((sent.kind, sent.resources), (SegmentKind::Pack, 1));
        assert_ne!(first.lane(&cloud).0, second.lane(&cloud).0);

        // Either may publish the checkpoint the other's segments go for.
        for (round, install) in [second, first, second].into_iter().enumerate() {
            install.note(&drive, &format!("round {round}")).await;
            install.pull(&cloud).await;
            install.checkpoint(&drive, &cloud).await;
            cloud.prune();
        }
        let wanted = [
            "in the checkpoint",
            "in a segment",
            "written first",
            "written second",
            "round 0",
            "round 1",
            "round 2",
        ];
        assert_has(&restored(&drive, &cloud).await, &wanted);
        for install in [first, second] {
            install.sync(&drive, &cloud).await;
            assert_has(&install.names(&drive).await, &wanted);
        }
    }
}

/// Both copies read the same heads. The first upload takes the number, and the
/// second is told so: its host reports the number as the head of the lane.
#[tokio::test]
async fn a_number_another_copy_took_means_another_lane() {
    let cloud = Cloud::default();
    let (a, drive) = first_install(None, &cloud).await;
    let b = a.copy().await;
    let mut heads = cloud.heads();
    a.note(&drive, "written on A").await;
    b.note(&drive, "written on B").await;
    let taken = begin_lane(&a.db, PSEUDONYM, &heads).unwrap();
    assert_eq!(begin_lane(&b.db, PSEUDONYM, &heads).unwrap(), taken);
    a.back_up(&drive, &cloud).await.unwrap();

    heads.insert(taken.lane.clone(), taken.segment + 1);
    let own = begin_lane(&b.db, PSEUDONYM, &heads).unwrap();
    assert_ne!(own.lane, taken.lane);
    let state = read_lane_state(&b.db, PSEUDONYM, &own.lane);
    assert_eq!(state.imported_lanes[&taken.lane], taken.segment);
    b.sync(&drive, &cloud).await.unwrap();
    b.checkpoint(&drive, &cloud).await;
    cloud.prune();
    assert_has(
        &restored(&drive, &cloud).await,
        &["written on A", "written on B"],
    );
}

#[tokio::test]
async fn an_old_copy_that_is_put_back_reads_what_it_wrote_since() {
    let cloud = Cloud::default();
    let (now, drive) = first_install(None, &cloud).await;
    let old = now.copy().await;
    now.note(&drive, "after the copy").await;
    let since = now.sync(&drive, &cloud).await.unwrap().object_key;
    drop(now);

    old.note(&drive, "after it was put back").await;
    assert_eq!(old.pull(&cloud).await, [since]);
    old.checkpoint(&drive, &cloud).await;
    cloud.prune();
    let wanted = ["in a segment", "after the copy", "after it was put back"];
    assert_has(&old.names(&drive).await, &wanted);
    assert_has(&restored(&drive, &cloud).await, &wanted);
}

/// The database is gone while the browser's other storage survived.
#[tokio::test]
async fn a_cleared_database_starts_a_new_lane() {
    let cloud = Cloud::default();
    let (before, drive) = first_install(None, &cloud).await;
    let old_lane = before.lane(&cloud).0;

    let cleared = Install::new(None).await;
    let agent = before.db.get_default_agent().unwrap();
    cleared.db.set_default_agent(agent);
    cleared.pull(&cloud).await;
    cleared.note(&drive, "after").await;
    cleared.sync(&drive, &cloud).await.unwrap();
    assert_ne!(cleared.lane(&cloud).0, old_lane);
    cleared.checkpoint(&drive, &cloud).await;
    cloud.prune();
    let wanted = ["in the checkpoint", "in a segment", "after"];
    assert_has(&restored(&drive, &cloud).await, &wanted);
}

/// Closed between the control plane's confirmation and the local record. The
/// next pass reads that one segment back and sends nothing twice.
#[tokio::test]
async fn an_upload_that_was_not_recorded_costs_one_download() {
    let cloud = Cloud::default();
    let (a, drive) = first_install(None, &cloud).await;
    a.note(&drive, "not recorded").await;
    let policy = CheckpointPolicy::default();
    let (sent, lane, _) = a.upload(&drive, &cloud, policy).await.unwrap();

    assert_eq!(a.pull(&cloud).await, [sent.object_key]);
    assert_eq!(a.back_up(&drive, &cloud).await, None);
    let own = OwnLane::read(&a.db, PSEUDONYM).unwrap();
    assert_ne!(own.lane, lane);
    assert_eq!(
        a.lane(&cloud),
        (own.lane, 0),
        "one new lane, not one a pass"
    );
    // The parked record of the old lane is gone.
    let rows = a.db.kv.scan_prefix(Tree::PluginMeta, b"vault-lane");
    assert_eq!(rows.count(), 1);
}

/// The upgrade: the vault is read once and only what it lacks is sent, so its
/// size stays what it was.
#[tokio::test]
async fn an_existing_install_moves_to_its_own_lane() {
    let cloud = Cloud::default();
    let (mut a, drive) = first_install(Some(SHARED), &cloud).await;
    let filler = "lorem ipsum dolor sit amet ".repeat(400);
    for i in 0..20 {
        a.note(&drive, &format!("{i} {filler}")).await;
    }
    a.checkpoint(&drive, &cloud).await;
    cloud.prune();
    a.note(&drive, "only in a segment").await;
    let doomed = a.note(&drive, "deleted offline").await;
    a.sync(&drive, &cloud).await;
    a.note(&drive, "not uploaded yet").await;
    a.delete(&doomed).await;
    let before = (cloud.keys().len(), cloud.bytes());

    a.update_app();
    let read = a.pull(&cloud).await;
    let read_bytes = cloud.bytes_of(&read);
    let sent = a.back_up(&drive, &cloud).await.unwrap();
    assert_eq!(sent.kind, SegmentKind::Pack);
    // The two notes no checkpoint has, and the deletion.
    assert_eq!((sent.resources, sent.tombstones), (2, 1));
    eprintln!(
        "upgrade: vault {before:?}, read {} objects / {read_bytes} bytes, sent {} bytes, now {:?}",
        read.len(),
        sent.sealed_bytes,
        (cloud.keys().len(), cloud.bytes()),
    );
    assert!(sent.sealed_bytes < before.1 as u64 / 4);
    assert!(a.pull(&cloud).await.is_empty(), "once");
    assert_eq!(a.back_up(&drive, &cloud).await, None);

    let names = restored(&drive, &cloud).await;
    assert_has(
        &names,
        &["not uploaded yet", "only in a segment", "in a segment"],
    );
    assert!(!names.contains("deleted offline"));

    // The shared lane and the old checkpoint go with the next checkpoint.
    a.checkpoint(&drive, &cloud).await;
    cloud.prune();
    assert_eq!(cloud.keys().len(), 1, "{:?}", cloud.keys());
}

/// Edits that were lost from the vault while two copies shared a lane come
/// back when the computers that made them are updated.
#[tokio::test]
async fn an_update_heals_a_vault_that_lost_edits() {
    let cloud = Cloud::default();
    let (mut a, drive) = first_install(Some(SHARED), &cloud).await;
    let mut b = a.copy().await;
    a.note(&drive, "written on A").await;
    a.sync(&drive, &cloud).await;
    b.note(&drive, "written on B").await;
    b.checkpoint(&drive, &cloud).await;
    cloud.prune();
    assert!(!restored(&drive, &cloud).await.contains("written on A"));

    a.update_app();
    a.sync(&drive, &cloud).await;
    b.update_app();
    b.sync(&drive, &cloud).await;
    b.checkpoint(&drive, &cloud).await;
    cloud.prune();
    let wanted = ["in a segment", "written on A", "written on B"];
    assert_has(&restored(&drive, &cloud).await, &wanted);
}

/// One copy is updated, the other keeps the shared lane and still says that it
/// holds all of it. What the updated one had only there is in its own lane.
#[tokio::test]
async fn an_old_app_on_the_shared_lane_cannot_lose_edits_of_an_updated_copy() {
    let cloud = Cloud::default();
    let (mut a, drive) = first_install(Some(SHARED), &cloud).await;
    let b = a.copy().await;
    a.note(&drive, "written on A").await;
    a.sync(&drive, &cloud).await;

    a.update_app();
    a.sync(&drive, &cloud).await;
    // B's connection to the other lanes fails: it does not read first.
    b.note(&drive, "written on B").await;
    b.checkpoint(&drive, &cloud).await;
    cloud.prune();
    let wanted = ["in a segment", "written on A", "written on B"];
    assert_has(&restored(&drive, &cloud).await, &wanted);

    // And from here on, whoever goes first.
    for round in 0..3 {
        a.note(&drive, &format!("A {round}")).await;
        a.sync(&drive, &cloud).await;
        b.note(&drive, &format!("B {round}")).await;
        b.pull(&cloud).await;
        b.checkpoint(&drive, &cloud).await;
        cloud.prune();
    }
    let wanted = ["written on A", "written on B", "A 0", "A 2", "B 0", "B 2"];
    assert_has(&restored(&drive, &cloud).await, &wanted);
    a.sync(&drive, &cloud).await;
    assert_has(&a.names(&drive).await, &wanted);
}

/// Switched off and on again. Another device filled the vault first, so there
/// is a checkpoint and this store's cursors say everything was sent.
#[tokio::test]
async fn an_emptied_vault_gets_everything_again() {
    let (a, drive) = first_install(None, &Cloud::default()).await;
    let emptied = Cloud::default();
    let other = Install::new(None).await;
    other
        .db
        .set_default_agent(a.db.get_default_agent().unwrap());
    other.note(&drive, "from another device").await;
    other.sync(&drive, &emptied).await;

    a.sync(&drive, &emptied).await;
    let wanted = ["in the checkpoint", "in a segment", "from another device"];
    assert_has(&restored(&drive, &emptied).await, &wanted);
}

/// Two copies that are not updated yet write the shared lane. What a third
/// reads there never counts as stored, also not after it started over twice.
#[tokio::test]
async fn a_shared_lane_stays_unsure() {
    let cloud = Cloud::default();
    let (mut a, drive) = first_install(Some(SHARED), &cloud).await;
    let (b, c) = (a.copy().await, a.copy().await);
    a.update_app();
    a.sync(&drive, &cloud).await;

    // A checkpoint that names no lane at all: the heads drop.
    let mut lost = cloud.heads();
    lost.clear();
    begin_lane(&a.db, PSEUDONYM, &lost).unwrap();
    b.note(&drive, "written on B").await;
    b.sync(&drive, &cloud).await;
    a.sync(&drive, &cloud).await;
    c.checkpoint(&drive, &cloud).await;
    cloud.prune();
    assert_has(&restored(&drive, &cloud).await, &["written on B"]);
}

fn deltas_only() -> CheckpointPolicy {
    CheckpointPolicy {
        max_segments: u32::MAX,
        bytes_ratio: f64::MAX,
        ..Default::default()
    }
}

/// An install that wrote a checkpoint and four segments, each an edit of the
/// same note. Returns the lane and the note.
async fn a_written_lane(shared: Option<&str>, cloud: &Cloud) -> (Install, Subject, String, String) {
    let first = Install::new(shared).await;
    let (_agent, drive) = first.db.setup("alice").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    let note = first.note(&drive, "note 0").await;
    first.sync(&drive, cloud).await;
    for i in 1..=4 {
        first.rename(&note, &format!("note {i}")).await;
        let pack = first.back_up_with(&drive, cloud, deltas_only()).await;
        assert_eq!(pack.unwrap().kind, SegmentKind::Pack);
    }
    let lane = first.lane(cloud).0;
    (first, drive, lane, note)
}

/// The database was wiped, and restored without segment 2 of the lane it used
/// to write, so 3 and 4 wait on history. A checkpoint that claims that lane up
/// to 4 makes the control plane delete segments nobody holds. `released` is
/// the app from before [`OwnLane`]: it kept its lane id over the wipe, and its
/// record of that restore is still there after the update.
#[tokio::test]
async fn a_wiped_install_does_not_cover_what_it_could_not_restore() {
    for released in [false, true] {
        let shared = released.then_some(SHARED);
        let cloud = Cloud::default();
        let (first, drive, lane, _) = a_written_lane(shared, &cloud).await;
        let missing = segment_key(PSEUDONYM, &lane, 2);
        let second = cloud.objects.get(&missing).unwrap();
        cloud.objects.remove(&missing).unwrap();

        let mut wiped = Install::new(shared).await;
        let agent = first.db.get_default_agent().unwrap();
        wiped.db.set_default_agent(agent);
        if released {
            // As it restored then: everything listed, under its own lane id.
            let own = Some((PSEUDONYM, SHARED));
            let summary =
                import_vault_objects(&wiped.db, &key(), &cloud.objects, &cloud.keys(), own).await;
            assert_eq!(summary.unwrap().objects_unreadable, 2);
            wiped.note(&drive, "written before the update").await;
            wiped.back_up_with(&drive, &cloud, deltas_only()).await;
            wiped.update_app();
        }
        assert!(!wiped.catch_up(&cloud).await.1.is_empty());
        let checkpoint = wiped.checkpoint(&drive, &cloud).await;
        assert_eq!(checkpoint.coverage.get(&lane), Some(&1));

        // Writing on does not close the gap, also not after a checkpoint.
        wiped.note(&drive, "written after").await;
        wiped.back_up_with(&drive, &cloud, deltas_only()).await;
        let checkpoint = wiped.checkpoint(&drive, &cloud).await;
        assert_eq!(checkpoint.coverage.get(&lane), Some(&1));
        cloud.prune();

        // Getting the segment after all does, and nothing was lost.
        cloud.objects.put(&missing, &second).unwrap();
        wiped.pull(&cloud).await;
        let checkpoint = wiped.checkpoint(&drive, &cloud).await;
        assert_eq!(
            checkpoint.coverage.get(&lane),
            Some(if released { &5 } else { &4 })
        );
        cloud.prune();
        assert_has(
            &restored(&drive, &cloud).await,
            &["note 4", "written after"],
        );
        assert_has(&wiped.names(&drive).await, &["note 4"]);
    }
}

/// Two databases that came from one, both in use. The second one's checkpoint
/// must not claim the segment the first wrote after the second restored: what
/// the first writes next builds on it.
#[tokio::test]
async fn a_checkpoint_leaves_what_another_install_builds_on() {
    let cloud = Cloud::default();
    let (first, drive, lane, note) = a_written_lane(None, &cloud).await;
    let second = Install::new(None).await;
    second.pull(&cloud).await;

    first.rename(&note, "only the first has this").await;
    first.back_up_with(&drive, &cloud, deltas_only()).await;
    let checkpoint = second.checkpoint(&drive, &cloud).await;
    assert_eq!(checkpoint.coverage.get(&lane), Some(&4));
    cloud.prune();

    first.rename(&note, "built on it").await;
    first.back_up_with(&drive, &cloud, deltas_only()).await;
    assert_has(&restored(&drive, &cloud).await, &["built on it"]);
    second.pull(&cloud).await;
    let checkpoint = second.checkpoint(&drive, &cloud).await;
    assert_eq!(checkpoint.coverage.get(&lane), Some(&6));
}

/// A resource this install cannot read is not in what it writes, so it may not
/// claim the segments that have it. It must not take back what an earlier
/// checkpoint covered either: the heads would drop below what every install has
/// read, and each would start over and read the whole vault, again and again.
#[tokio::test]
async fn an_unreadable_resource_does_not_make_the_others_start_over() {
    let cloud = Cloud::default();
    let (a, drive) = first_install(None, &cloud).await;
    let b = Install::new(None).await;
    b.pull(&cloud).await;
    let note = a.note(&drive, "unreadable later").await;
    a.sync(&drive, &cloud).await;
    a.checkpoint(&drive, &cloud).await;
    cloud.prune();
    b.sync(&drive, &cloud).await;
    let lanes = (a.lane(&cloud).0, b.lane(&cloud).0);

    let key = Subject::from_raw(&note, None).pure_id();
    for tree in [Tree::Resources, Tree::LoroSnapshots] {
        a.db.kv.insert(tree, key.as_bytes(), b"damaged").unwrap();
    }
    for round in 0..3 {
        a.note(&drive, &format!("round {round}")).await;
        a.pull(&cloud).await;
        a.checkpoint(&drive, &cloud).await;
        cloud.prune();
        b.sync(&drive, &cloud).await;
        assert_eq!(lanes, (a.lane(&cloud).0, b.lane(&cloud).0), "{round}");
    }
    let wanted = ["unreadable later", "round 0", "round 2"];
    assert_has(&restored(&drive, &cloud).await, &wanted);
    assert_has(&b.names(&drive).await, &wanted);
}

/// A drive leaves this device without being deleted and comes back in part.
/// The next checkpoint reports nothing as deleted and covers nothing that is
/// not here, so the vault still has all of it.
#[tokio::test]
async fn a_drive_that_left_this_device_stays_whole_in_the_vault() {
    let cloud = Cloud::default();
    let (mut a, drive) = install_with_family(None, &cloud).await;
    let marked = a.note(&drive, "deleted once, here again").await;
    a.sync(&drive, &cloud).await;
    a.note(&drive, "in the last segment").await;
    a.sync(&drive, &cloud).await;
    a.reads_older = true;
    let everything = a.names(&drive).await;
    let before = a.copy().await;
    // A mark that outlived the return of what it was for.
    crate::sync::tombstones::record_tombstone(&a.db, &marked);

    let id = drive.to_string();
    a.leave(&id).await;
    assert!(!a.db.has_resource_locally(&id));
    assert!(!crate::sync::tombstones::is_tombstoned(&a.db, &marked));

    // A peer brings back the drive and one note, not the rest.
    a.db.keep_all_drives().unwrap();
    for subject in [&id, &marked] {
        let resource = before.db.get_resource(&subject.as_str().into()).await;
        let resource = resource.unwrap();
        a.db.add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }
    // Without a pull in between, the worst order a host can take.
    let sent = a.checkpoint(&drive, &cloud).await;
    assert_eq!(sent.tombstones, 0);
    assert_eq!(sent.coverage, BTreeMap::new());
    assert_eq!(sent.contains, Vec::<u64>::new());
    cloud.prune();
    assert_eq!(all_restored(&drive, &cloud).await, everything);

    // Once read again, it is all here and covered as usual.
    a.pull(&cloud).await;
    assert_eq!(a.names(&drive).await, everything);
    a.checkpoint(&drive, &cloud).await;
    cloud.prune();
    assert_eq!(restored(&drive, &cloud).await, everything);
}

/// The same for a host that keeps one lane for good, as a shared vault does:
/// its own segments are read back too, and only then covered.
#[tokio::test]
async fn a_fixed_lane_is_read_back_after_its_drive_left() {
    let cloud = Cloud::default();
    let (a, drive) = install_with_family(Some(SHARED), &cloud).await;
    let everything = a.names(&drive).await;
    a.leave(drive.as_str()).await;
    a.db.keep_all_drives().unwrap();
    assert!(!a.pull(&cloud).await.is_empty());
    assert_eq!(a.names(&drive).await, everything);

    let state = || read_lane_state(&a.db, PSEUDONYM, SHARED);
    let head = cloud.heads()[SHARED];
    assert_eq!(state().imported_lanes[SHARED], head);
    a.note(&drive, "after").await;
    a.back_up_with(&drive, &cloud, deltas_only()).await.unwrap();
    assert_eq!(state().imported_lanes[SHARED], head + 1);
    assert_eq!(a.pull(&cloud).await, Vec::<String>::new());
    let sent = a.checkpoint(&drive, &cloud).await;
    assert_eq!(sent.coverage[SHARED], head + 1);
    cloud.prune();
    assert_has(&restored(&drive, &cloud).await, &["in a segment", "after"]);
}

/// A pass that was sealed while the drive was still here is not recorded.
#[tokio::test]
async fn a_pass_under_way_when_its_drive_leaves_is_not_recorded() {
    let cloud = Cloud::default();
    let (a, drive) = install_with_family(Some(SHARED), &cloud).await;
    a.note(&drive, "under way").await;
    let sealed = a.upload(&drive, &cloud, deltas_only()).await;
    let (_, lane, segment) = sealed.unwrap();
    a.leave(drive.as_str()).await;
    commit_lane_state(&a.db, PSEUDONYM, &lane, segment).unwrap();
    let state = read_lane_state(&a.db, PSEUDONYM, SHARED);
    assert!(state.reread_own && state.imported_lanes.is_empty());
    assert!(state.cursors.values().all(|cursor| cursor.is_empty()));
}
