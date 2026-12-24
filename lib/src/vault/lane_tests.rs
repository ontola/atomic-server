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
        let (lane, _) = self.lane(cloud);
        let (heads, keys, newest) = (cloud.heads(), cloud.keys(), cloud.anchor().0);
        let mut read = Vec::new();
        let mut previous = Vec::new();
        loop {
            let state = read_lane_state(&self.db, PSEUDONYM, &lane);
            let plan = plan_pull(&state, &lane, &heads, &keys, newest, &[]);
            if plan.objects.is_empty() || plan.objects == previous {
                assert!(!plan.behind, "stuck on {previous:?}");
                return read;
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

    async fn delete(&self, note: &str) {
        let subject = Subject::from_raw(note, None);
        self.db.remove_resource(&subject).await.unwrap();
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
