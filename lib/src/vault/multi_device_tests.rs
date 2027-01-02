//! Cloud Vault as a sync method, with every device a real store of its own.
//!
//! The tests in `sync.rs` mostly drive one `Db` under several lane ids, which
//! proves the format and never an independent edit merging. Here each device
//! is its own `Db`, they share one in-memory vault, and what a device
//! downloads is metered, so "a device that comes back online fetches only
//! what changed and uploads only what it wrote" is asserted rather than
//! assumed.

use super::dek::DriveVaultKey;
use super::parts::{parse_part_key, ObjectSplit};
use super::store::{MemoryVaultStore, VaultObjectStore};
use super::sync::*;
use crate::db::Db;
use crate::errors::AtomicResult;
use crate::resources::Resource;
use crate::storelike::Storelike;
use crate::Subject;
use std::collections::BTreeMap;
use std::sync::Mutex;

const PSEUDONYM: &str = "testpseudonym";
const FOLDER: &str = "https://atomicdata.dev/classes/Folder";

/// Lane ids. They sort A < B < C, which matters: lanes replay in key order.
fn lane(letter: char) -> String {
    letter.to_string().repeat(64)
}

fn key() -> DriveVaultKey {
    DriveVaultKey::from_bytes([5u8; 32], 1)
}

/// The vault as one device sees it, recording every object it downloads.
struct Metered<'a> {
    vault: &'a MemoryVaultStore,
    fetched: Mutex<Vec<(String, usize)>>,
}

impl<'a> Metered<'a> {
    fn new(vault: &'a MemoryVaultStore) -> Self {
        Self {
            vault,
            fetched: Mutex::new(Vec::new()),
        }
    }

    fn keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self
            .fetched
            .lock()
            .unwrap()
            .iter()
            .map(|(key, _)| key.clone())
            .collect();
        keys.sort();
        keys
    }

    fn bytes(&self) -> usize {
        self.fetched.lock().unwrap().iter().map(|(_, n)| n).sum()
    }
}

impl VaultObjectStore for Metered<'_> {
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()> {
        self.vault.put(key, bytes)
    }

    fn get(&self, key: &str) -> AtomicResult<Vec<u8>> {
        let bytes = self.vault.get(key)?;
        self.fetched
            .lock()
            .unwrap()
            .push((key.to_string(), bytes.len()));
        Ok(bytes)
    }

    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>> {
        self.vault.list(prefix)
    }
}

/// One device: a store of its own and the lane it writes to.
struct Device {
    db: Db,
    lane: String,
}

impl Device {
    async fn new(name: &str, letter: char) -> Self {
        Self {
            db: Db::init_temp(name).await.unwrap(),
            lane: lane(letter),
        }
    }

    /// One backup pass, the way a host drives it: read what the vault holds,
    /// export against that, confirm. `policy` decides delta or checkpoint.
    async fn backup_with(
        &self,
        drive: &Subject,
        vault: &dyn VaultObjectStore,
        policy: CheckpointPolicy,
    ) -> Option<BackupSummary> {
        self.backup_split(drive, vault, policy, ObjectSplit::WHOLE)
            .await
    }

    /// [`Self::backup_with`], storing what does not fit as `split` says.
    async fn backup_split(
        &self,
        drive: &Subject,
        vault: &dyn VaultObjectStore,
        policy: CheckpointPolicy,
        split: ObjectSplit,
    ) -> Option<BackupSummary> {
        let mut observed: BTreeMap<String, u32> = BTreeMap::new();
        let mut highest_checkpoint = 0u64;
        for object_key in vault.list(&drive_prefix(PSEUDONYM)).unwrap() {
            if let Some((lane, segment)) = parse_segment_key(&object_key) {
                let slot = observed.entry(lane).or_insert(0);
                *slot = (*slot).max(segment);
            }
            if let Some(n) = parse_checkpoint_key(&object_key) {
                highest_checkpoint = highest_checkpoint.max(n);
            }
        }
        let segment = observed.get(&self.lane).copied().unwrap_or(0) + 1;
        let summary = export_vault_segment_split(
            &self.db,
            drive,
            &key(),
            vault,
            PSEUDONYM,
            &self.lane,
            segment,
            highest_checkpoint + 1,
            highest_checkpoint > 0,
            &observed,
            policy,
            split,
        )
        .await
        .unwrap();
        if summary.as_ref().is_some_and(|s| !s.too_large) {
            commit_lane_state(&self.db, PSEUDONYM, &self.lane, segment).unwrap();
        }
        summary
    }

    /// A pass on the default cadence: a checkpoint when the vault has none.
    async fn backup(&self, drive: &Subject, vault: &dyn VaultObjectStore) -> Option<BackupSummary> {
        self.backup_with(drive, vault, CheckpointPolicy::default())
            .await
    }

    async fn checkpoint(&self, drive: &Subject, vault: &dyn VaultObjectStore) -> BackupSummary {
        self.backup_with(
            drive,
            vault,
            CheckpointPolicy {
                max_segments: 0,
                bytes_ratio: 0.0,
                history: HistoryKeep::Full,
            },
        )
        .await
        .expect("a forced checkpoint writes an object")
    }

    /// A first restore on a device with no data: everything the vault lists.
    async fn restore(&self, vault: &dyn VaultObjectStore) -> RestoreSummary {
        import_vault_batch(
            &self.db,
            &key(),
            vault,
            &drive_prefix(PSEUDONYM),
            Some((PSEUDONYM, &self.lane)),
        )
        .await
        .unwrap()
    }

    /// What a host does to catch up: list, let [`plan_pull`] choose, download
    /// only that, import. When updates are left waiting on history the pull
    /// plans again, until the plan stops changing. Returns the objects left
    /// unapplied.
    async fn pull(&self, vault: &dyn VaultObjectStore) -> usize {
        self.pull_reporting(vault).await.0
    }

    /// [`Self::pull`], and the subjects its imports reported as replaced.
    async fn pull_reporting(
        &self,
        vault: &dyn VaultObjectStore,
    ) -> (usize, std::collections::BTreeSet<String>) {
        self.pull_catching_up(vault, &[]).await
    }

    /// [`Self::pull_reporting`], with the older checkpoints the control plane
    /// reports it keeps (`unsuperseded_checkpoints`).
    async fn pull_catching_up(
        &self,
        vault: &dyn VaultObjectStore,
        unsuperseded: &[u64],
    ) -> (usize, std::collections::BTreeSet<String>) {
        let mut replaced = std::collections::BTreeSet::new();
        let keys: Vec<String> = vault
            .list(&drive_prefix(PSEUDONYM))
            .unwrap()
            .into_iter()
            .filter(|key| parse_blob_key(key).is_none())
            .collect();
        let mut previous: Option<Vec<String>> = None;
        loop {
            let state = read_lane_state(&self.db, PSEUDONYM, &self.lane);
            let plan = plan_pull(&state, &self.lane, &BTreeMap::new(), &keys, 0, unsuperseded);
            if plan.objects.is_empty() {
                return (0, replaced);
            }
            if previous.as_ref() == Some(&plan.objects) {
                // The same download again would end the same way.
                return (plan.objects.len(), replaced);
            }
            let summary = import_vault_objects(
                &self.db,
                &key(),
                vault,
                &plan.objects,
                Some((PSEUDONYM, &self.lane)),
            )
            .await
            .unwrap();
            for subject in &summary.removed {
                replaced.remove(subject);
            }
            replaced.extend(summary.replaced);
            if summary.objects_unreadable == 0 {
                return (0, replaced);
            }
            previous = Some(plan.objects);
        }
    }

    async fn rename(&self, subject: &str, name: &str) {
        let subject = Subject::from_raw(subject, None);
        let mut resource = self.db.get_resource(&subject).await.unwrap();
        let doc = resource.build_state_doc().unwrap();
        doc.set_property(crate::urls::NAME, &crate::Value::String(name.into()))
            .unwrap();
        doc.commit_with_message(&format!("rename to {name}"));
        resource.apply_state_doc(doc).unwrap();
        self.db
            .add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }

    async fn describe(&self, subject: &str, text: &str) {
        self.set(
            subject,
            crate::urls::DESCRIPTION,
            crate::Value::String(text.into()),
        )
        .await;
    }

    /// Give `subject` another parent, and the drive stamp that goes with it.
    async fn move_to(&self, subject: &str, parent: &str) {
        for property in [crate::urls::PARENT, crate::urls::DRIVE_PROP] {
            self.set(
                subject,
                property,
                crate::Value::AtomicUrl(parent.to_string().into()),
            )
            .await;
        }
    }

    async fn set(&self, subject: &str, property: &str, value: crate::Value) {
        let subject = Subject::from_raw(subject, None);
        let mut resource = self.db.get_resource(&subject).await.unwrap();
        let doc = resource.build_state_doc().unwrap();
        doc.set_property(property, &value).unwrap();
        doc.commit_with_message("set");
        resource.apply_state_doc(doc).unwrap();
        self.db
            .add_resource_opts(&resource, false, true, true)
            .await
            .unwrap();
    }

    /// The drive as the user sees it: every resource's materialized values.
    async fn contents(&self, drive: &Subject) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for subject_str in crate::sync::engine::collect_drive_subjects(&self.db, drive).await {
            let subject = Subject::from_raw(&subject_str, None);
            if let Ok(resource) = self.db.get_resource(&subject).await {
                let mut props: Vec<String> = resource
                    .get_propvals()
                    .iter()
                    .filter(|(k, _)| k.as_str() != crate::urls::LORO_UPDATE)
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect();
                props.sort();
                out.push((subject_str, props.join("|")));
            }
        }
        out.sort();
        out
    }

    async fn value(&self, subject: &str, property: &str) -> String {
        self.db
            .get_resource(&Subject::from_raw(subject, None))
            .await
            .unwrap()
            .get(property)
            .unwrap()
            .to_string()
    }
}

/// Device A makes a drive with three notes and backs it up; B and C restore
/// it, and all three end up level with the vault and with nothing to upload.
/// `name` keeps the temp stores of different tests apart.
async fn three_devices(
    name: &str,
    vault: &MemoryVaultStore,
) -> (Device, Device, Device, Subject, Vec<String>) {
    three_devices_on_lanes(name, vault, ['a', 'b', 'c']).await
}

/// [`three_devices`] with the lane ids chosen by the caller, for tests that
/// must hold whichever lane sorts first.
async fn three_devices_on_lanes(
    name: &str,
    vault: &MemoryVaultStore,
    lanes: [char; 3],
) -> (Device, Device, Device, Subject, Vec<String>) {
    let a = Device::new(&format!("{name}_a"), lanes[0]).await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();
    let mut notes = Vec::new();
    for i in 0..3 {
        notes.push(
            a.db.create_resource(FOLDER, &drive, &format!("note {i}"), None)
                .await
                .unwrap(),
        );
    }
    // Enough content that a checkpoint is plainly larger than one edit.
    for note in &notes {
        a.describe(note, &"lorem ipsum dolor sit amet ".repeat(1000))
            .await;
    }
    let drive = Subject::from_raw(&drive, None);
    let first = a.backup(&drive, vault).await.unwrap();
    assert_eq!(first.kind, SegmentKind::Checkpoint);

    let b = Device::new(&format!("{name}_b"), lanes[1]).await;
    let c = Device::new(&format!("{name}_c"), lanes[2]).await;
    assert_eq!(b.restore(vault).await.objects_unreadable, 0);
    assert_eq!(c.restore(vault).await.objects_unreadable, 0);

    // What a restored device still uploads is the one thing it made itself:
    // the stub every store keeps for an agent, whose ops (the fixed seed peer)
    // are in no vault object until some device ships them. A few hundred
    // bytes, once; the drive's notes are not sent again.
    for device in [&b, &c] {
        let stub = device.backup(&drive, vault).await.unwrap();
        assert_eq!((stub.kind, stub.resources), (SegmentKind::Pack, 1));
        assert_eq!(stub.unchanged, 4, "the drive and its three notes");
        assert!(stub.sealed_bytes < 1024, "{stub:?}");
    }
    for device in [&a, &b, &c] {
        assert_eq!(device.pull(vault).await, 0);
    }
    for device in [&a, &b, &c] {
        assert_eq!(device.backup(&drive, vault).await, None);
    }
    (a, b, c, drive, notes)
}

fn sealed_size(vault: &MemoryVaultStore, key: &str) -> usize {
    vault.get(key).unwrap().len()
}

/// A device that restored a drive holds nothing the vault lacks, so its first
/// backup pass writes nothing. Before the import advanced the export cursors
/// it re-uploaded the whole drive in its own lane.
#[tokio::test]
async fn a_new_device_restores_then_uploads_nothing() {
    let vault = MemoryVaultStore::new();
    let (a, b, c, drive, notes) = three_devices("vault_md_new", &vault).await;
    // A delta and a deletion on top of the checkpoint, so the restore replays
    // a chain and not only the anchor.
    a.rename(&notes[0], "renamed on a").await;
    a.backup(&drive, &vault).await.unwrap();
    a.db.remove_resource(&Subject::from_raw(&notes[2], None))
        .await
        .unwrap();
    a.backup(&drive, &vault).await.unwrap();

    let stored = vault.len();
    assert_eq!(b.backup(&drive, &vault).await, None);
    assert_eq!(c.backup(&drive, &vault).await, None);

    let d = Device::new("vault_md_new_d", 'd').await;
    assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(d.contents(&drive).await, a.contents(&drive).await);
    assert_eq!(d.backup(&drive, &vault).await, None);
    assert_eq!(vault.len(), stored, "no device wrote an object");
}

/// The owner's scenario. A is offline while B and C edit different resources
/// and the same one. Back online, A downloads the two new segments and nothing
/// else, all three end up equal, and nobody re-uploads what they imported.
#[tokio::test]
async fn a_device_back_online_pulls_only_what_changed() {
    let vault = MemoryVaultStore::new();
    let (a, b, c, drive, notes) = three_devices("vault_md_pull", &vault).await;
    let checkpoint = checkpoint_key(PSEUDONYM, 1);

    b.rename(&notes[0], "note 0 from b").await;
    b.rename(&notes[2], "shared note, b's name").await;
    c.rename(&notes[1], "note 1 from c").await;
    c.describe(&notes[2], "c described the shared note").await;
    let from_b = b.backup(&drive, &vault).await.unwrap();
    let from_c = c.backup(&drive, &vault).await.unwrap();
    assert_eq!(
        (from_b.kind, from_c.kind),
        (SegmentKind::Pack, SegmentKind::Pack)
    );

    // A comes back.
    let seen = Metered::new(&vault);
    assert_eq!(a.pull(&seen).await, 0);
    assert_eq!(
        seen.keys(),
        vec![from_b.object_key.clone(), from_c.object_key.clone()],
        "only the two new segments: not the checkpoint, not A's own lane"
    );
    assert_eq!(
        seen.bytes() as u64,
        from_b.sealed_bytes + from_c.sealed_bytes
    );
    assert!(
        seen.bytes() * 5 < sealed_size(&vault, &checkpoint),
        "the download tracks the edits ({} bytes), not the drive ({} bytes)",
        seen.bytes(),
        sealed_size(&vault, &checkpoint)
    );

    // B and C catch up with each other the same way.
    let seen_b = Metered::new(&vault);
    assert_eq!(b.pull(&seen_b).await, 0);
    assert_eq!(seen_b.keys(), vec![from_c.object_key.clone()]);
    let seen_c = Metered::new(&vault);
    assert_eq!(c.pull(&seen_c).await, 0);
    assert_eq!(seen_c.keys(), vec![from_b.object_key.clone()]);

    let merged = a.contents(&drive).await;
    assert_eq!(merged, b.contents(&drive).await);
    assert_eq!(merged, c.contents(&drive).await);
    assert_eq!(a.value(&notes[0], crate::urls::NAME).await, "note 0 from b");
    assert_eq!(a.value(&notes[1], crate::urls::NAME).await, "note 1 from c");
    // Both edits to the shared note survive: they touched different values.
    assert_eq!(
        a.value(&notes[2], crate::urls::NAME).await,
        "shared note, b's name"
    );
    assert_eq!(
        a.value(&notes[2], crate::urls::DESCRIPTION).await,
        "c described the shared note"
    );

    // Nothing imported is uploaded again, by anyone.
    let stored = vault.len();
    assert_eq!(a.backup(&drive, &vault).await, None);
    assert_eq!(b.backup(&drive, &vault).await, None);
    assert_eq!(c.backup(&drive, &vault).await, None);
    assert_eq!(vault.len(), stored);

    // And a pull with nothing new downloads nothing.
    let idle = Metered::new(&vault);
    assert_eq!(a.pull(&idle).await, 0);
    assert_eq!(idle.keys(), Vec::<String>::new());
}

/// A has edits it never uploaded when it pulls. The cursor may only move over
/// ops that came out of a vault object, so A's own edits are still above it
/// and the next pass ships them, and only them.
#[tokio::test]
async fn unsent_local_edits_survive_a_pull_and_are_uploaded() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_unsent", &vault).await;

    // A edits offline: one note B also edits, one nobody else touches.
    a.describe(&notes[0], "a's offline description").await;
    a.rename(&notes[1], "a's offline name").await;
    b.rename(&notes[0], "b's name").await;
    b.rename(&notes[2], "b renamed this one too").await;
    let from_b = b.backup(&drive, &vault).await.unwrap();

    assert_eq!(a.pull(&vault).await, 0);
    let from_a = a.backup(&drive, &vault).await.expect("A's edits are sent");
    assert_eq!(from_a.kind, SegmentKind::Pack);
    assert_eq!(
        from_a.resources, 2,
        "the two notes A edited; the one only B edited is not sent back"
    );
    assert!(
        from_a.sealed_bytes < from_b.sealed_bytes * 3,
        "A's pack holds A's two edits ({} bytes), not B's ops again (B's pack: {} bytes)",
        from_a.sealed_bytes,
        from_b.sealed_bytes
    );
    assert_eq!(a.backup(&drive, &vault).await, None);

    // B gets A's edits from the vault, and a new device gets everything.
    assert_eq!(b.pull(&vault).await, 0);
    let d = Device::new("vault_md_unsent_d", 'd').await;
    assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
    for device in [&b, &d] {
        assert_eq!(device.contents(&drive).await, a.contents(&drive).await);
        assert_eq!(
            device.value(&notes[0], crate::urls::DESCRIPTION).await,
            "a's offline description"
        );
        assert_eq!(device.value(&notes[0], crate::urls::NAME).await, "b's name");
        assert_eq!(
            device.value(&notes[1], crate::urls::NAME).await,
            "a's offline name"
        );
    }
    assert_eq!(b.backup(&drive, &vault).await, None);
}

/// The segments between A's cursor and B's newest were pruned after B's
/// checkpoint covered them. A cannot replay the chain, so it takes the
/// checkpoint, once, and the segments after it.
#[tokio::test]
async fn a_pruned_chain_falls_back_to_the_checkpoint() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_pruned", &vault).await;

    let mut pruned = Vec::new();
    for i in 0..3 {
        b.rename(&notes[0], &format!("b's edit {i}")).await;
        pruned.push(b.backup(&drive, &vault).await.unwrap().object_key);
    }
    let anchor = b.checkpoint(&drive, &vault).await;
    assert_eq!(anchor.coverage.get(&b.lane), Some(&4));
    b.rename(&notes[1], "after b's checkpoint").await;
    let after = b.backup(&drive, &vault).await.unwrap();

    // The control plane deletes what the checkpoint covers.
    let left = MemoryVaultStore::new();
    for object_key in vault.list(&drive_prefix(PSEUDONYM)).unwrap() {
        if !pruned.contains(&object_key) {
            left.put(&object_key, &vault.get(&object_key).unwrap())
                .unwrap();
        }
    }

    let seen = Metered::new(&left);
    assert_eq!(a.pull(&seen).await, 0);
    assert_eq!(
        seen.keys(),
        vec![anchor.object_key.clone(), after.object_key.clone()],
        "the newest checkpoint and the segment after it; not the older checkpoint"
    );
    assert_eq!(a.contents(&drive).await, b.contents(&drive).await);
    let state = read_lane_state(&a.db, PSEUDONYM, &a.lane);
    assert_eq!(state.applied_checkpoint, 2);
    assert_eq!(state.imported_lanes.get(&b.lane), Some(&5));

    // The checkpoint is not fetched a second time, and nothing goes back up.
    b.rename(&notes[2], "one more from b").await;
    let next = b.backup(&drive, &left).await.unwrap();
    let again = Metered::new(&left);
    assert_eq!(a.pull(&again).await, 0);
    assert_eq!(again.keys(), vec![next.object_key]);
    assert_eq!(a.contents(&drive).await, b.contents(&drive).await);
    assert_eq!(a.backup(&drive, &left).await, None);
}

/// A pass is a delta or a checkpoint, and a checkpoint takes no segment
/// number. So B's unshipped edit travels only inside B's checkpoint, and B's
/// lane head does not move. A has to take that checkpoint, once, or it would
/// call itself up to date without the edit.
#[tokio::test]
async fn an_edit_shipped_only_in_a_checkpoint_reaches_the_other_devices() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_ckpt_only", &vault).await;

    b.rename(&notes[0], "only in b's checkpoint").await;
    let anchor = b.checkpoint(&drive, &vault).await;
    assert_eq!(anchor.kind, SegmentKind::Checkpoint);
    assert_eq!(
        vault.list(&lane_prefix(PSEUDONYM, &b.lane)).unwrap().len(),
        1,
        "the checkpoint pass wrote no segment: B's lane head did not move"
    );

    let seen = Metered::new(&vault);
    assert_eq!(a.pull(&seen).await, 0);
    assert_eq!(seen.keys(), vec![anchor.object_key.clone()]);
    assert_eq!(
        a.value(&notes[0], crate::urls::NAME).await,
        "only in b's checkpoint"
    );
    assert_eq!(a.contents(&drive).await, b.contents(&drive).await);
    assert_eq!(
        read_lane_state(&a.db, PSEUDONYM, &a.lane).applied_checkpoint,
        2
    );

    // Taken once: the next pull downloads nothing, and nothing goes back up.
    let idle = Metered::new(&vault);
    assert_eq!(a.pull(&idle).await, 0);
    assert_eq!(idle.keys(), Vec::<String>::new());
    let stored = vault.len();
    assert_eq!(a.backup(&drive, &vault).await, None);
    assert_eq!(vault.len(), stored);
}

/// A device holds what its own checkpoint holds, so it never downloads it.
/// Nothing in the key says who published a checkpoint; the device remembers
/// the number when the upload is confirmed.
#[tokio::test]
async fn a_device_does_not_download_its_own_checkpoint() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_own_ckpt", &vault).await;

    b.rename(&notes[0], "b's edit").await;
    let own = b.checkpoint(&drive, &vault).await;
    assert_eq!(own.object_key, checkpoint_key(PSEUDONYM, 2));
    let state = read_lane_state(&b.db, PSEUDONYM, &b.lane);
    assert_eq!(state.applied_checkpoint, 2);
    let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
    assert!(!plan_pull(&state, &b.lane, &BTreeMap::new(), &[], 2, &[]).behind);
    assert!(!plan_pull(&state, &b.lane, &BTreeMap::new(), &keys, 0, &[]).behind);

    let seen = Metered::new(&vault);
    assert_eq!(b.pull(&seen).await, 0);
    assert_eq!(seen.keys(), Vec::<String>::new());

    // The first device too: A wrote checkpoint 1 and never restored it.
    assert_eq!(
        read_lane_state(&a.db, PSEUDONYM, &a.lane).applied_checkpoint,
        1
    );

    // A checkpoint that was sealed and never confirmed is not remembered: the
    // number may yet go to another device. Fetching one's own costs a
    // download; skipping someone else's would cost their edits.
    b.rename(&notes[1], "sealed, never confirmed").await;
    let observed = BTreeMap::from([(b.lane.clone(), 1u32)]);
    export_vault_segment(
        &b.db,
        &drive,
        &key(),
        &MemoryVaultStore::new(),
        PSEUDONYM,
        &b.lane,
        2,
        3,
        false,
        &observed,
        CheckpointPolicy::default(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        read_lane_state(&b.db, PSEUDONYM, &b.lane).applied_checkpoint,
        2
    );
}

/// A checkpoint declares the earlier checkpoints its writer holds: those it
/// wrote and those it applied, and what each of those declared in turn. A
/// restore then downloads the newest checkpoint and not the ones it contains.
#[tokio::test]
async fn a_checkpoint_declares_the_checkpoints_its_writer_holds() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_contains", &vault).await;
    let held =
        |device: &Device| read_lane_state(&device.db, PSEUDONYM, &device.lane).held_checkpoints;
    // A wrote checkpoint 1, B restored it.
    assert_eq!(held(&a), [1].into());
    assert_eq!(held(&b), [1].into());

    b.rename(&notes[0], "b's edit").await;
    let second = b.checkpoint(&drive, &vault).await;
    assert_eq!(second.object_key, checkpoint_key(PSEUDONYM, 2));
    assert_eq!(second.contains, vec![1]);
    assert_eq!(held(&b), [1, 2].into());

    // A pulls checkpoint 2 and holds what it contains as well.
    assert_eq!(a.pull(&vault).await, 0);
    assert_eq!(held(&a), [1, 2].into());
    a.rename(&notes[1], "a's edit").await;
    let third = a.checkpoint(&drive, &vault).await;
    assert_eq!(third.contains, vec![1, 2]);
    let expected = a.contents(&drive).await;

    // A checkpoint sealed and never confirmed is not held: the number may
    // still go to another device.
    a.rename(&notes[2], "sealed, never confirmed").await;
    let observed = BTreeMap::from([(a.lane.clone(), 0u32)]);
    let unconfirmed = export_vault_segment(
        &a.db,
        &drive,
        &key(),
        &MemoryVaultStore::new(),
        PSEUDONYM,
        &a.lane,
        1,
        4,
        true,
        &observed,
        CheckpointPolicy {
            max_segments: 0,
            bytes_ratio: 0.0,
            history: HistoryKeep::Full,
        },
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(unconfirmed.contains, vec![1, 2, 3]);
    assert_eq!(held(&a), [1, 2, 3].into());

    // A new device reads checkpoint 3 and neither of the ones it contains.
    let d = Device::new("vault_md_contains_d", 'd').await;
    let seen = Metered::new(&vault);
    let restored = d.restore(&seen).await;
    assert_eq!(restored.objects_unreadable, 0);
    let fetched = seen.keys();
    assert!(fetched.contains(&checkpoint_key(PSEUDONYM, 3)));
    assert!(
        !fetched.contains(&checkpoint_key(PSEUDONYM, 1))
            && !fetched.contains(&checkpoint_key(PSEUDONYM, 2)),
        "{fetched:?}"
    );
    assert_eq!(d.contents(&drive).await, expected);
    assert_eq!(held(&d), [1, 2, 3].into());
}

/// Checkpoints written before they declared what they contain pile up: the
/// control plane cannot tell that a newer one holds them. A pull that has
/// nothing else to fetch applies one of them late, oldest first, and holds
/// it; after a pass per checkpoint the next checkpoint contains them all. A
/// late checkpoint goes before everything the device holds, so it brings
/// back neither a resource deleted here nor an old value over a new one,
/// and adds what only it held.
#[tokio::test]
async fn old_checkpoints_without_contains_are_caught_up_one_per_pull() {
    let vault = MemoryVaultStore::new();
    let (_a, b, c, drive, notes) = three_devices("vault_md_catch_up", &vault).await;
    let state = |device: &Device| read_lane_state(&device.db, PSEUDONYM, &device.lane);
    // What a build from before `contains` wrote: nothing held, so nothing
    // declared.
    let forget = |device: &Device| {
        let mut legacy = state(device);
        legacy.held_checkpoints.clear();
        legacy.applied_checkpoint = 0;
        write_lane_state(&device.db, PSEUDONYM, &device.lane, &legacy);
    };

    // B writes checkpoints 2 and 3, C (which never reads them) 4, with a note
    // that only that checkpoint holds; then B writes 5 without reading 4.
    for (n, device) in [(2, &b), (3, &b), (4, &c)] {
        device.rename(&notes[1], &format!("edit {n}")).await;
        if n == 4 {
            c.db.create_resource(FOLDER, &drive.to_string(), "only in 4", None)
                .await
                .unwrap();
        }
        forget(device);
        let written = device.checkpoint(&drive, &vault).await;
        assert_eq!(written.object_key, checkpoint_key(PSEUDONYM, n));
        assert!(written.contains.is_empty(), "{written:?}");
    }
    let only_in_4 = c
        .contents(&drive)
        .await
        .into_iter()
        .find(|(_, props)| props.contains("only in 4"))
        .unwrap()
        .0;
    b.rename(&notes[0], "newest on b").await;
    forget(&b);
    let fifth = b.checkpoint(&drive, &vault).await;
    assert_eq!(fifth.object_key, checkpoint_key(PSEUDONYM, 5));
    assert!(fifth.contains.is_empty());
    // B upgrades: it holds what it last wrote, and nothing it wrote before.
    let mut upgraded = state(&b);
    upgraded.held_checkpoints.clear();
    write_lane_state(&b.db, PSEUDONYM, &b.lane, &upgraded);
    assert_eq!(state(&b).applied_checkpoint, 5);

    // B deletes a note that every old checkpoint holds.
    let gone = Subject::from_raw(&notes[2], None);
    b.db.remove_resource(&gone).await.unwrap();
    let before = b.contents(&drive).await;

    // Nothing in the vault says which old ones checkpoint 5 holds; the
    // control plane keeps them all.
    let unsuperseded = [1, 2, 3, 4];
    assert!(!plan_pull(&state(&b), &b.lane, &BTreeMap::new(), &[], 5, &[]).behind);
    assert!(plan_pull(&state(&b), &b.lane, &BTreeMap::new(), &[], 5, &unsuperseded).behind);
    for n in unsuperseded {
        let seen = Metered::new(&vault);
        assert_eq!(b.pull_catching_up(&seen, &unsuperseded).await.0, 0);
        assert_eq!(seen.keys(), vec![checkpoint_key(PSEUDONYM, n)], "pass {n}");
        assert!(state(&b).held_checkpoints.contains(&n));
    }
    let seen = Metered::new(&vault);
    assert_eq!(b.pull_catching_up(&seen, &unsuperseded).await.0, 0);
    assert!(seen.keys().is_empty(), "{:?}", seen.keys());
    assert!(!plan_pull(&state(&b), &b.lane, &BTreeMap::new(), &[], 5, &unsuperseded).behind);

    // The deleted note stays deleted, newer values stay, and the note only
    // checkpoint 4 held is here now.
    assert!(b.db.get_resource(&gone).await.is_err());
    assert!(crate::sync::tombstones::is_tombstoned(
        &b.db,
        &gone.pure_id()
    ));
    assert_eq!(
        b.value(&notes[0], crate::urls::NAME).await,
        "newest on b".to_string()
    );
    assert!(b
        .db
        .get_resource(&Subject::from_raw(&only_in_4, None))
        .await
        .is_ok());
    let after = b.contents(&drive).await;
    assert_eq!(after.len(), before.len() + 1, "{after:?}");

    // The next checkpoint contains every one of them, so the control plane
    // prunes them, and a restore from it reads it alone and has it all.
    b.rename(&notes[0], "after the catch-up").await;
    let sixth = b.checkpoint(&drive, &vault).await;
    assert_eq!(sixth.contains, vec![1, 2, 3, 4, 5]);
    let d = Device::new("vault_md_catch_up_d", 'd').await;
    let seen = Metered::new(&vault);
    assert_eq!(d.restore(&seen).await.objects_unreadable, 0);
    for n in 1..=5 {
        assert!(!seen.keys().contains(&checkpoint_key(PSEUDONYM, n)));
    }
    assert!(d.db.get_resource(&gone).await.is_err());
    assert_eq!(d.contents(&drive).await, b.contents(&drive).await);
}

/// A re-creation that lives only in an old checkpoint survives the catch-up
/// of a device that made the deletion. That device holds the checkpoint once
/// it applied it, its next checkpoint contains it, and the control plane then
/// deletes it at once, so dropping the re-creation there would lose it for
/// good. An entry written without knowing of the deletion stays out.
#[tokio::test]
async fn a_recreation_only_in_an_old_checkpoint_survives_the_catch_up() {
    let vault = MemoryVaultStore::new();
    let (a, b, c, drive, notes) = three_devices("vault_md_catch_up_recreate", &vault).await;
    let state = |device: &Device| read_lane_state(&device.db, PSEUDONYM, &device.lane);
    let recreated = Subject::from_raw(&notes[1], None);
    let stale = Subject::from_raw(&notes[2], None);
    let kept = b.db.get_resource(&recreated).await.unwrap();

    // A deletes two notes and backs them up.
    a.db.remove_resource(&recreated).await.unwrap();
    a.db.remove_resource(&stale).await.unwrap();
    assert_eq!(a.backup(&drive, &vault).await.unwrap().tombstones, 2);

    // B pulls the deletions and makes one note again, in checkpoint 2 only.
    assert_eq!(b.pull(&vault).await, 0);
    b.db.add_resource_opts(&kept, false, true, true)
        .await
        .unwrap();
    crate::sync::tombstones::clear_tombstone(&b.db, &notes[1]);
    b.rename(&notes[1], "back on b").await;
    let second = b.checkpoint(&drive, &vault).await;
    assert_eq!(second.object_key, checkpoint_key(PSEUDONYM, 2));

    // C never learned of the deletions and edits the other note, in
    // checkpoint 3 only.
    c.rename(&notes[2], "edited on c").await;
    let third = c.checkpoint(&drive, &vault).await;
    assert_eq!(third.object_key, checkpoint_key(PSEUDONYM, 3));

    // A writes checkpoint 4 without reading either.
    let fourth = a.checkpoint(&drive, &vault).await;
    assert_eq!(fourth.object_key, checkpoint_key(PSEUDONYM, 4));
    assert!(!fourth.contains.contains(&2) && !fourth.contains.contains(&3));

    // A catches up, one checkpoint per pull, oldest first.
    let unsuperseded = [2, 3];
    for n in unsuperseded {
        let seen = Metered::new(&vault);
        assert_eq!(a.pull_catching_up(&seen, &unsuperseded).await.0, 0);
        assert_eq!(seen.keys(), vec![checkpoint_key(PSEUDONYM, n)], "pass {n}");
        assert!(state(&a).held_checkpoints.contains(&n));
    }

    // B's re-creation is back on A, with B's name; C's edit of the deleted
    // note stays out, and so does C's copy of the note B made again.
    assert!(a.db.get_resource(&recreated).await.is_ok());
    assert!(!crate::sync::tombstones::is_tombstoned(&a.db, &notes[1]));
    assert_eq!(a.value(&notes[1], crate::urls::NAME).await, "back on b");
    assert!(a.db.get_resource(&stale).await.is_err());
    assert!(crate::sync::tombstones::is_tombstoned(&a.db, &notes[2]));

    // A's next checkpoint contains both, so the control plane prunes them,
    // and a restore from it alone still has the re-creation.
    let fifth = a.checkpoint(&drive, &vault).await;
    assert_eq!(fifth.contains, vec![1, 2, 3, 4]);
    let d = Device::new("vault_md_catch_up_recreate_d", 'd').await;
    let seen = Metered::new(&vault);
    assert_eq!(d.restore(&seen).await.objects_unreadable, 0);
    for n in 1..=4 {
        assert!(!seen.keys().contains(&checkpoint_key(PSEUDONYM, n)));
    }
    assert_eq!(d.value(&notes[1], crate::urls::NAME).await, "back on b");
    assert!(d.db.get_resource(&stale).await.is_err());
    assert_eq!(d.contents(&drive).await, a.contents(&drive).await);
}

/// The import stores its data first and records its cursors after. A crash in
/// between leaves a device that holds the ops and does not know it: the next
/// pull fetches the same objects again and ends in the same state, and a
/// backup pass in that window uploads duplicates, never less.
#[tokio::test]
async fn a_crash_before_the_cursors_are_recorded_only_repeats_work() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_crash", &vault).await;
    b.rename(&notes[0], "b's name").await;
    let from_b = b.backup(&drive, &vault).await.unwrap();

    // The import ran, the lane state write did not: no lane is named.
    import_vault_objects(
        &a.db,
        &key(),
        &vault,
        std::slice::from_ref(&from_b.object_key),
        None,
    )
    .await
    .unwrap();
    let before = a.contents(&drive).await;
    assert_eq!(before, b.contents(&drive).await);
    assert_eq!(
        read_lane_state(&a.db, PSEUDONYM, &a.lane)
            .imported_lanes
            .get(&b.lane),
        Some(&1),
        "the segment just imported is not on record"
    );

    // A backs up in that window, with an edit of its own. B's ops ride along
    // (a duplicate), A's edit is in there, nothing is skipped.
    a.rename(&notes[1], "a's name").await;
    let duplicate = a.backup(&drive, &vault).await.unwrap();
    assert_eq!(duplicate.resources, 2);

    // The pull repeats the download and changes nothing.
    let seen = Metered::new(&vault);
    assert_eq!(a.pull(&seen).await, 0);
    assert_eq!(seen.keys(), vec![from_b.object_key.clone()]);
    assert_eq!(
        a.value(&notes[0], crate::urls::NAME).await,
        "b's name",
        "importing the same segment twice changes nothing"
    );
    assert_eq!(a.backup(&drive, &vault).await, None);

    let d = Device::new("vault_md_crash_d", 'd').await;
    assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(d.contents(&drive).await, a.contents(&drive).await);
    assert_eq!(d.value(&notes[1], crate::urls::NAME).await, "a's name");
}

/// Once devices stop re-uploading what they imported, one lane's delta builds
/// on another lane's segment. Lanes replay in key order, so that delta can
/// come first: lane B sorts before lane C here, and B's edit sits on top of
/// C's. The restore has to end up complete, and say so.
#[tokio::test]
async fn a_delta_built_on_another_lanes_segment_restores_in_any_order() {
    let vault = MemoryVaultStore::new();
    let (a, b, c, drive, notes) = three_devices("vault_md_order", &vault).await;

    c.rename(&notes[0], "c's name").await;
    c.backup(&drive, &vault).await.unwrap();
    assert_eq!(b.pull(&vault).await, 0);
    b.rename(&notes[0], "b's name, on top of c's").await;
    let from_b = b.backup(&drive, &vault).await.unwrap();
    assert_eq!(from_b.resources, 1);

    let d = Device::new("vault_md_order_d", 'd').await;
    let restored = d.restore(&vault).await;
    assert_eq!(restored.objects_unreadable, 0, "{restored:?}");
    assert_eq!(d.contents(&drive).await, b.contents(&drive).await);
    assert_eq!(
        d.value(&notes[0], crate::urls::NAME).await,
        "b's name, on top of c's"
    );
    assert_eq!(d.backup(&drive, &vault).await, None);

    // The same for a device that pulls both at once.
    assert_eq!(a.pull(&vault).await, 0);
    assert_eq!(a.contents(&drive).await, b.contents(&drive).await);
    assert_eq!(a.backup(&drive, &vault).await, None);
}

/// A deletion another device made arrives by pull and is not uploaded again.
#[tokio::test]
async fn a_pulled_deletion_is_applied_and_not_sent_back() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_delete", &vault).await;
    let gone = Subject::from_raw(&notes[1], None);
    b.db.remove_resource(&gone).await.unwrap();
    let deletion = b.backup(&drive, &vault).await.unwrap();
    assert_eq!(deletion.tombstones, 1);

    assert_eq!(a.pull(&vault).await, 0);
    assert!(a.db.get_resource(&gone).await.is_err());
    assert_eq!(a.contents(&drive).await, b.contents(&drive).await);
    assert_eq!(a.backup(&drive, &vault).await, None);
}

/// Lane ids for the deletion tests: the deleting device (A) sorts first in
/// one run and last in the other. Lanes replay in key order, so a rule that
/// leans on that order gives two different drives.
const LANE_ORDERS: [[char; 3]; 2] = [['a', 'b', 'c'], ['c', 'b', 'a']];

/// What a deletion test compares: is the resource there, is it marked
/// deleted, and what the whole drive holds.
async fn state_of(
    device: &Device,
    drive: &Subject,
    subject: &str,
) -> (bool, bool, Vec<(String, String)>) {
    (
        device
            .db
            .get_resource(&Subject::from_raw(subject, None))
            .await
            .is_ok(),
        crate::sync::tombstones::is_tombstoned(&device.db, subject),
        device.contents(drive).await,
    )
}

/// B edits a note and backs up. A, which has not seen the edit, deletes the
/// note and backs up. The delete wins, as it does between two peers
/// (`import_sync_push` skips a tombstoned subject): the note is gone on a
/// fresh restore and on every device that pulls, whichever lane sorts first,
/// and nothing is left waiting. Before, a restore that read A's lane first
/// removed the note and then stored B's delta on an empty document: a note
/// with no values, no tombstone, and a restore reported as partial.
#[tokio::test]
async fn an_edit_and_a_later_delete_converge_whatever_the_lane_order() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_edit_delete_{run}"), &vault, lanes).await;
        let note = &notes[1];

        b.rename(note, "edited on b").await;
        assert_eq!(b.backup(&drive, &vault).await.unwrap().resources, 1);
        a.db.remove_resource(&Subject::from_raw(note, None))
            .await
            .unwrap();
        assert_eq!(a.backup(&drive, &vault).await.unwrap().tombstones, 1);
        let expected = (false, true, a.contents(&drive).await);

        let d = Device::new(&format!("vault_md_edit_delete_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(
            restored.objects_unreadable, 0,
            "lanes {lanes:?}: {restored:?}"
        );
        assert_eq!(
            state_of(&d, &drive, note).await,
            expected,
            "restore, lanes {lanes:?}"
        );

        for (name, device) in [("c", &c), ("b", &b), ("a", &a)] {
            assert_eq!(
                device.pull(&vault).await,
                0,
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(
                state_of(device, &drive, note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
        }
        for (name, device) in [("a", &a), ("b", &b), ("c", &c), ("d", &d)] {
            assert_eq!(
                device.backup(&drive, &vault).await,
                None,
                "{name} has nothing to upload, lanes {lanes:?}"
            );
        }
    }
}

/// B makes a note and backs up. A pulls it, deletes it and backs up. A whole
/// (not delta) entry followed by a deletion is the same pair of objects a
/// deletion followed by a re-creation leaves, so only what each writer had
/// seen can tell them apart. Here A had seen the note: it stays deleted.
#[tokio::test]
async fn a_note_made_on_one_device_and_deleted_on_another_stays_deleted() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, _notes) =
            three_devices_on_lanes(&format!("vault_md_make_delete_{run}"), &vault, lanes).await;

        let note =
            b.db.create_resource(FOLDER, &drive.to_string(), "made on b", None)
                .await
                .unwrap();
        assert_eq!(b.backup(&drive, &vault).await.unwrap().resources, 1);
        assert_eq!(a.pull(&vault).await, 0);
        a.db.remove_resource(&Subject::from_raw(&note, None))
            .await
            .unwrap();
        assert_eq!(a.backup(&drive, &vault).await.unwrap().tombstones, 1);
        let expected = (false, true, a.contents(&drive).await);

        let d = Device::new(&format!("vault_md_make_delete_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(
            restored.objects_unreadable, 0,
            "lanes {lanes:?}: {restored:?}"
        );
        assert_eq!(
            state_of(&d, &drive, &note).await,
            expected,
            "restore, lanes {lanes:?}"
        );

        // C never held the note: both objects reach it in one pull.
        for (name, device) in [("c", &c), ("b", &b), ("a", &a)] {
            assert_eq!(
                device.pull(&vault).await,
                0,
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(
                state_of(device, &drive, &note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
        }
    }
}

/// A deletes a note and backs up. B pulls the deletion, then brings the note
/// back (same subject) and backs up. B had seen the delete, so its note is a
/// re-creation and stays: on a fresh restore, on a device that pulls both
/// objects at once, and on A, which made the deletion.
#[tokio::test]
async fn a_recreation_that_saw_the_delete_survives_whatever_the_lane_order() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_recreate_{run}"), &vault, lanes).await;
        let note = &notes[1];
        let subject = Subject::from_raw(note, None);
        let kept = b.db.get_resource(&subject).await.unwrap();

        a.db.remove_resource(&subject).await.unwrap();
        assert_eq!(a.backup(&drive, &vault).await.unwrap().tombstones, 1);
        assert_eq!(b.pull(&vault).await, 0);
        assert!(b.db.get_resource(&subject).await.is_err());

        // What a repeat genesis does: the subject is stored again and its
        // tombstone lifted (`clear_tombstone`, F11).
        b.db.add_resource_opts(&kept, false, true, true)
            .await
            .unwrap();
        crate::sync::tombstones::clear_tombstone(&b.db, note);
        b.rename(note, "back on b").await;
        assert_eq!(b.backup(&drive, &vault).await.unwrap().resources, 1);
        let expected = (true, false, b.contents(&drive).await);

        let d = Device::new(&format!("vault_md_recreate_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(
            restored.objects_unreadable, 0,
            "lanes {lanes:?}: {restored:?}"
        );
        assert_eq!(
            state_of(&d, &drive, note).await,
            expected,
            "restore, lanes {lanes:?}"
        );

        for (name, device) in [("c", &c), ("a", &a), ("b", &b)] {
            assert_eq!(
                device.pull(&vault).await,
                0,
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(
                state_of(device, &drive, note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(device.value(note, crate::urls::NAME).await, "back on b");
        }
        for (name, device) in [("a", &a), ("b", &b), ("c", &c), ("d", &d)] {
            assert_eq!(
                device.backup(&drive, &vault).await,
                None,
                "{name} has nothing to upload, lanes {lanes:?}"
            );
        }
    }
}

/// Going back to a snapshot brings back what was permanently deleted since,
/// whether or not the deletion was backed up already, and the other devices
/// get it back too. The snapshot is read without a lane: read as this device's
/// own, it is older than the deletion and loses to it.
#[tokio::test]
async fn a_snapshot_restore_brings_back_what_was_deleted_since() {
    for backed_up in [true, false] {
        let vault = MemoryVaultStore::new();
        let (a, b, _c, drive, notes) =
            three_devices(&format!("vault_md_snapshot_{backed_up}"), &vault).await;
        let note = &notes[1];
        let snapshot = vault.list(&format!("{}checkpoints/", drive_prefix(PSEUDONYM)));
        let snapshot = snapshot.unwrap();
        let before = a.contents(&drive).await;

        let subject = Subject::from_raw(note, None);
        a.db.remove_resource(&subject).await.unwrap();
        if backed_up {
            assert_eq!(a.backup(&drive, &vault).await.unwrap().tombstones, 1);
            assert_eq!(b.pull(&vault).await, 0);
        }

        for (lane, brings_back) in [(Some((PSEUDONYM, a.lane.as_str())), false), (None, true)] {
            import_vault_objects(&a.db, &key(), &vault, &snapshot, lane)
                .await
                .unwrap();
            assert_eq!(a.db.get_resource(&subject).await.is_ok(), brings_back);
        }
        assert_eq!(a.contents(&drive).await, before);

        a.backup(&drive, &vault).await;
        assert_eq!(b.pull(&vault).await, 0);
        assert_eq!(b.contents(&drive).await, before, "backed up: {backed_up}");
    }
}

/// The same, with a third device that never learned of the deletion and
/// edits the note it still holds. Its edit is of the note that was deleted,
/// so it must not leak into the note B brought back: not on a restore, and
/// not on C itself once it pulls.
#[tokio::test]
async fn an_edit_of_the_deleted_note_stays_out_of_its_recreation() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_stale_edit_{run}"), &vault, lanes).await;
        let note = &notes[1];
        let subject = Subject::from_raw(note, None);
        let kept = b.db.get_resource(&subject).await.unwrap();

        a.db.remove_resource(&subject).await.unwrap();
        a.backup(&drive, &vault).await.unwrap();
        assert_eq!(b.pull(&vault).await, 0);
        b.db.add_resource_opts(&kept, false, true, true)
            .await
            .unwrap();
        crate::sync::tombstones::clear_tombstone(&b.db, note);
        b.rename(note, "back on b").await;
        b.backup(&drive, &vault).await.unwrap();
        // C has pulled nothing since the three were level.
        c.describe(note, "written on c, into the deleted note")
            .await;
        assert_eq!(c.backup(&drive, &vault).await.unwrap().resources, 1);
        let expected = (true, false, b.contents(&drive).await);

        let d = Device::new(&format!("vault_md_stale_edit_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(
            restored.objects_unreadable, 0,
            "lanes {lanes:?}: {restored:?}"
        );
        assert_eq!(
            state_of(&d, &drive, note).await,
            expected,
            "restore, lanes {lanes:?}"
        );

        for (name, device) in [("c", &c), ("a", &a), ("b", &b)] {
            assert_eq!(
                device.pull(&vault).await,
                0,
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(
                state_of(device, &drive, note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
        }
        for (name, device) in [("a", &a), ("b", &b), ("c", &c), ("d", &d)] {
            assert_eq!(
                device.backup(&drive, &vault).await,
                None,
                "{name} has nothing to upload, lanes {lanes:?}"
            );
        }
    }
}

/// A deletes a note, B pulls that and makes the note again as a new document
/// under the same subject. C still holds the note that was deleted. What C
/// stores after its pull is B's document alone, and the pull says so
/// (`replaced`): a host that keeps a copy in memory (a browser tab) holds the
/// deleted note there, and has to drop it instead of merging. The device that
/// made the deletion had its copy removed and stored again, which is the same
/// to a host. D never held the note, so its restore has nothing to replace.
#[tokio::test]
async fn a_pull_reports_the_document_a_recreation_took_the_place_of() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_replaced_{run}"), &vault, lanes).await;
        let note = &notes[1];
        let subject = Subject::from_raw(note, None);
        c.describe(note, "only in the deleted note").await;
        assert_eq!(c.backup(&drive, &vault).await.unwrap().resources, 1);
        for device in [&a, &b] {
            assert_eq!(device.pull(&vault).await, 0);
        }

        a.db.remove_resource(&subject).await.unwrap();
        assert_eq!(a.backup(&drive, &vault).await.unwrap().tombstones, 1);
        assert_eq!(b.pull(&vault).await, 0);
        // A new document, not the old one brought back.
        let mut again = crate::Resource::new(note.clone());
        again
            .set_unsafe(
                crate::urls::PARENT.into(),
                crate::Value::AtomicUrl(drive.to_string().into()),
            )
            .unwrap();
        again
            .set_unsafe(
                crate::urls::IS_A.into(),
                crate::Value::ResourceArray(vec![FOLDER.into()]),
            )
            .unwrap();
        again
            .set_unsafe(
                crate::urls::NAME.into(),
                crate::Value::String("made again on b".into()),
            )
            .unwrap();
        b.db.add_resource_opts(&again, false, true, true)
            .await
            .unwrap();
        crate::sync::tombstones::clear_tombstone(&b.db, note);
        assert_eq!(b.backup(&drive, &vault).await.unwrap().resources, 1);
        let expected = (true, false, b.contents(&drive).await);

        for (name, device) in [("c", &c), ("a", &a)] {
            let (left, replaced) = device.pull_reporting(&vault).await;
            assert_eq!(left, 0, "pull on {name}, lanes {lanes:?}");
            assert_eq!(
                replaced.into_iter().collect::<Vec<_>>(),
                vec![note.clone()],
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(
                state_of(device, &drive, note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
            let stored = device.db.get_resource(&subject).await.unwrap();
            assert!(
                stored.get(crate::urls::DESCRIPTION).is_err(),
                "{name} keeps nothing of the deleted note, lanes {lanes:?}"
            );
        }

        let d = Device::new(&format!("vault_md_replaced_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(restored.objects_unreadable, 0, "lanes {lanes:?}");
        assert_eq!(state_of(&d, &drive, note).await, expected);
        assert!(restored.changed.contains(note));
    }
}

/// A deletes a note and has not backed up yet when its pull brings in what B
/// wrote to that note: first an edit in a segment, then a whole checkpoint.
/// Neither writer can have seen a deletion that is in no object, so the note
/// stays deleted on A, and A's next pass still uploads the deletion. Before,
/// the pull stored the note again and lifted the tombstone, so the deletion
/// never reached the vault.
#[tokio::test]
async fn a_deletion_not_uploaded_yet_survives_a_pull() {
    let vault = MemoryVaultStore::new();
    let (a, b, c, drive, notes) = three_devices("vault_md_unsent_delete", &vault).await;
    let note = &notes[1];
    let subject = Subject::from_raw(note, None);

    a.db.remove_resource(&subject).await.unwrap();
    b.rename(note, "edited on b").await;
    b.backup(&drive, &vault).await.unwrap();
    assert_eq!(a.pull(&vault).await, 0);
    assert!(a.db.get_resource(&subject).await.is_err());
    assert!(crate::sync::tombstones::is_tombstoned(&a.db, note));

    b.checkpoint(&drive, &vault).await;
    assert_eq!(a.pull(&vault).await, 0);
    assert!(a.db.get_resource(&subject).await.is_err());
    assert!(crate::sync::tombstones::is_tombstoned(&a.db, note));

    let deletion = a.backup(&drive, &vault).await.unwrap();
    assert_eq!((deletion.tombstones, deletion.resources), (1, 0));
    for device in [&b, &c] {
        assert_eq!(device.pull(&vault).await, 0);
        assert!(device.db.get_resource(&subject).await.is_err());
    }
    let d = Device::new("vault_md_unsent_delete_d", 'd').await;
    assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(d.contents(&drive).await, a.contents(&drive).await);
}

/// An upload is in flight when a pull lands. Confirming the upload must not
/// put the cursors back to where they were parked, or the pulled ops go up
/// again on the next pass.
#[tokio::test]
async fn confirming_an_upload_keeps_what_a_pull_recorded_meanwhile() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_inflight", &vault).await;
    b.rename(&notes[0], "b's name").await;
    b.backup(&drive, &vault).await.unwrap();

    // A seals a segment for its own edit; the upload is not confirmed yet.
    a.rename(&notes[1], "a's name").await;
    let sealed = export_vault_segment(
        &a.db,
        &drive,
        &key(),
        &vault,
        PSEUDONYM,
        &a.lane,
        1,
        2,
        true,
        &BTreeMap::new(),
        CheckpointPolicy::default(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(sealed.resources, 1);

    assert_eq!(a.pull(&vault).await, 0);
    commit_lane_state(&a.db, PSEUDONYM, &a.lane, 1).unwrap();

    let state = read_lane_state(&a.db, PSEUDONYM, &a.lane);
    assert_eq!(state.imported_lanes.get(&b.lane), Some(&2));
    assert_eq!(a.backup(&drive, &vault).await, None);
}

/// The browser keeps its own copy of an open resource and writes whole
/// snapshots back. One taken before a pull lacks the pulled ops; written as it
/// is, it would replace them. `stored_holds_ops_missing_from` is how the write
/// notices and `merge_into_stored` is what it does instead. Both read only
/// what is stored: nothing in memory records that a pull happened, so a tab
/// that takes over after the pulling one closed is covered too.
#[tokio::test]
async fn a_stale_snapshot_written_after_a_pull_keeps_the_pulled_ops() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_stale", &vault).await;
    let note = Subject::from_raw(&notes[0], None);

    // The copy a tab has open on A, with an edit that is not stored yet.
    let open = a.db.get_resource(&note).await.unwrap();
    let open_doc = open.build_state_doc().unwrap();
    open_doc
        .set_property(
            crate::urls::DESCRIPTION,
            &crate::Value::String("typed in the open tab".into()),
        )
        .unwrap();
    open_doc.commit_with_message("typing");
    let stale = open_doc.export_snapshot();
    // Before the pull the snapshot only adds to what is stored: an ordinary
    // write, no merge.
    assert!(!stored_holds_ops_missing_from(
        &a.db,
        &note.pure_id(),
        &stale
    ));

    b.rename(&notes[0], "b's name").await;
    b.backup(&drive, &vault).await.unwrap();
    assert_eq!(a.pull(&vault).await, 0);

    assert!(
        stored_holds_ops_missing_from(&a.db, &note.pure_id(), &stale),
        "the open copy does not hold what the pull stored"
    );
    merge_into_stored(&a.db, &note.pure_id(), &stale)
        .await
        .unwrap();

    assert_eq!(a.value(&notes[0], crate::urls::NAME).await, "b's name");
    assert_eq!(
        a.value(&notes[0], crate::urls::DESCRIPTION).await,
        "typed in the open tab"
    );
    // Once the tab has merged, its snapshot holds everything and is written
    // the ordinary way.
    let merged = a.db.get_resource(&note).await.unwrap();
    let merged = merged.build_state_doc().unwrap().export_snapshot();
    assert!(!stored_holds_ops_missing_from(
        &a.db,
        &note.pure_id(),
        &merged
    ));

    // The tab's edit is A's own: it is uploaded, B's rename is not.
    let from_a = a.backup(&drive, &vault).await.unwrap();
    assert_eq!(from_a.resources, 1);
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
}

/// "Discard history" leaves the vault with a checkpoint of shallow snapshots.
/// A device restored from it also has nothing to upload.
#[tokio::test]
async fn a_device_restored_from_a_current_state_checkpoint_uploads_nothing() {
    let vault = MemoryVaultStore::new();
    let (a, _b, _c, drive, notes) = three_devices("vault_md_shallow", &vault).await;
    a.rename(&notes[0], "before the cut").await;
    let shallow = a
        .backup_with(
            &drive,
            &vault,
            CheckpointPolicy {
                max_segments: 0,
                bytes_ratio: 0.0,
                history: HistoryKeep::CurrentStateOnly,
            },
        )
        .await
        .unwrap();
    assert_eq!(shallow.kind, SegmentKind::Checkpoint);

    // Only that checkpoint is left, as after "Discard history".
    let left = MemoryVaultStore::new();
    left.put(
        &shallow.object_key,
        &vault.get(&shallow.object_key).unwrap(),
    )
    .unwrap();

    let d = Device::new("vault_md_shallow_d", 'd').await;
    assert_eq!(d.restore(&left).await.objects_unreadable, 0);
    assert_eq!(
        d.value(&notes[0], crate::urls::NAME).await,
        "before the cut"
    );
    assert_eq!(d.backup(&drive, &left).await, None);
}

#[test]
fn a_pull_plan_names_only_what_the_cursor_lacks() {
    let me = lane('a');
    let other = lane('b');
    let keys = vec![
        checkpoint_key(PSEUDONYM, 1),
        checkpoint_key(PSEUDONYM, 2),
        segment_key(PSEUDONYM, &me, 1),
        segment_key(PSEUDONYM, &me, 2),
        segment_key(PSEUDONYM, &other, 4),
        segment_key(PSEUDONYM, &other, 5),
    ];
    let heads = BTreeMap::from([(me.clone(), 2), (other.clone(), 5)]);
    let state = |imported: u32, applied_checkpoint: u64| LaneState {
        imported_lanes: BTreeMap::from([(other.clone(), imported)]),
        applied_checkpoint,
        ..Default::default()
    };

    // Up to date: nothing, however many own segments and held checkpoints.
    assert_eq!(
        plan_pull(&state(5, 2), &me, &heads, &keys, 0, &[]),
        PullPlan::default()
    );
    // The one-request check, before anything is listed: lane heads and the
    // newest published checkpoint number are enough to say "nothing new".
    assert!(!plan_pull(&state(5, 2), &me, &heads, &[], 2, &[]).behind);
    assert!(plan_pull(&state(5, 1), &me, &heads, &[], 2, &[]).behind);
    assert!(plan_pull(&state(4, 2), &me, &heads, &[], 2, &[]).behind);
    // A published checkpoint that is no longer stored: with the listing in
    // hand there is nothing to fetch, and the device is not behind.
    assert_eq!(
        plan_pull(&state(5, 2), &me, &heads, &keys, 3, &[]),
        PullPlan::default()
    );

    // One segment behind, checkpoints held: that segment alone.
    let plan = plan_pull(&state(4, 2), &me, &heads, &keys, 0, &[]);
    assert!(plan.behind);
    assert_eq!(plan.objects, vec![segment_key(PSEUDONYM, &other, 5)]);
    assert_eq!(plan.anchor, None);

    // No lane moved, but a checkpoint this device does not hold is listed. It
    // may carry edits that are in no segment: the newest, and only the newest.
    let plan = plan_pull(&state(5, 0), &me, &heads, &keys, 0, &[]);
    assert!(plan.behind);
    assert_eq!(plan.anchor, Some(checkpoint_key(PSEUDONYM, 2)));
    assert_eq!(plan.objects, vec![checkpoint_key(PSEUDONYM, 2)]);

    // Segment 3 was pruned: that same checkpoint closes the hole.
    let plan = plan_pull(&state(2, 1), &me, &heads, &keys, 0, &[]);
    assert_eq!(plan.anchor, Some(checkpoint_key(PSEUDONYM, 2)));
    assert_eq!(
        plan.objects,
        vec![
            checkpoint_key(PSEUDONYM, 2),
            segment_key(PSEUDONYM, &other, 4),
            segment_key(PSEUDONYM, &other, 5),
        ]
    );

    // That checkpoint was applied already: it is not downloaded again.
    let plan = plan_pull(&state(2, 2), &me, &heads, &keys, 0, &[]);
    assert_eq!(plan.anchor, None);
    assert_eq!(plan.objects.len(), 2);

    // The control plane knows of a segment the listing does not hold: behind,
    // with nothing to fetch.
    let ahead = BTreeMap::from([(other.clone(), 6)]);
    let plan = plan_pull(&state(5, 2), &me, &ahead, &keys, 0, &[]);
    assert!(plan.behind);
    assert_eq!(plan.objects, Vec::<String>::new());
}

/// A deletes a note, and its next pass is a checkpoint, so the deletion first
/// reaches the vault inside a checkpoint and in no segment. B has not pulled
/// it and edits the note. The delete wins over an edit made without knowing
/// of it, as it does when the deletion is in a segment: on a fresh restore and
/// on every device that pulls, whichever lane sorts first. Before the
/// checkpoint carried where its deletions are stored (`Pack::deleted_at`), B
/// (which applies the checkpoint's tombstone) ended with the note deleted and
/// every other device with B's edit of it.
#[tokio::test]
async fn a_deletion_only_in_a_checkpoint_wins_over_an_edit_made_without_it() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_ckpt_delete_{run}"), &vault, lanes).await;
        let note = &notes[1];

        a.db.remove_resource(&Subject::from_raw(note, None))
            .await
            .unwrap();
        let checkpoint = a.checkpoint(&drive, &vault).await;
        assert_eq!(checkpoint.kind, SegmentKind::Checkpoint);
        assert_eq!(checkpoint.tombstones, 1);
        b.rename(note, "edited on b, which never saw the delete")
            .await;
        assert_eq!(b.backup(&drive, &vault).await.unwrap().resources, 1);
        let expected = (false, true, a.contents(&drive).await);

        let d = Device::new(&format!("vault_md_ckpt_delete_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(
            restored.objects_unreadable, 0,
            "lanes {lanes:?}: {restored:?}"
        );
        assert_eq!(
            state_of(&d, &drive, note).await,
            expected,
            "restore, lanes {lanes:?}"
        );

        for (name, device) in [("c", &c), ("b", &b), ("a", &a)] {
            assert_eq!(
                device.pull(&vault).await,
                0,
                "pull on {name}, lanes {lanes:?}"
            );
            assert_eq!(
                state_of(device, &drive, note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
        }
    }
}

/// The other half of the rule for a deletion only in a checkpoint: B pulls
/// the checkpoint, so it has applied the deletion, and makes the note again.
/// Its entry names the checkpoint, and the re-creation survives a restore and
/// every pull, whichever lane sorts first.
#[tokio::test]
async fn a_recreation_after_a_deletion_only_in_a_checkpoint_survives() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_ckpt_recreate_{run}"), &vault, lanes).await;
        let note = &notes[1];
        let subject = Subject::from_raw(note, None);
        let kept = b.db.get_resource(&subject).await.unwrap();

        a.db.remove_resource(&subject).await.unwrap();
        assert_eq!(a.checkpoint(&drive, &vault).await.tombstones, 1);
        assert_eq!(b.pull(&vault).await, 0);
        assert!(b.db.get_resource(&subject).await.is_err());
        b.db.add_resource_opts(&kept, false, true, true)
            .await
            .unwrap();
        crate::sync::tombstones::clear_tombstone(&b.db, note);
        b.rename(note, "back on b").await;
        assert_eq!(b.backup(&drive, &vault).await.unwrap().resources, 1);
        let expected = (true, false, b.contents(&drive).await);

        let d = Device::new(&format!("vault_md_ckpt_recreate_{run}_d"), 'd').await;
        let restored = d.restore(&vault).await;
        assert_eq!(restored.objects_unreadable, 0, "lanes {lanes:?}");
        assert_eq!(
            state_of(&d, &drive, note).await,
            expected,
            "restore, lanes {lanes:?}"
        );
        for (name, device) in [("c", &c), ("a", &a), ("b", &b)] {
            assert_eq!(device.pull(&vault).await, 0, "pull on {name}");
            assert_eq!(
                state_of(device, &drive, note).await,
                expected,
                "pull on {name}, lanes {lanes:?}"
            );
        }
    }
}

/// Why `LaneState::deleted_at` is not pruned. A deletes the note, B pulls and
/// makes it again, C pulls that. All three now hold the record of A's
/// deletion. If B alone dropped it (a prune on B's own view of the vault),
/// B's next edit of the note would carry no stamp, and C, which still holds
/// the record, would take it for an edit made without knowing of the
/// deletion and drop it. A record is shared knowledge: one device cannot
/// tell from its own state that every other device has let go of it too, nor
/// that no device that missed the deletion will still write to the subject.
/// This pins that loss, so a prune that ignores it fails here.
#[tokio::test]
async fn a_recreator_that_forgot_the_deletion_would_lose_its_later_edits() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let (a, b, c, drive, notes) =
            three_devices_on_lanes(&format!("vault_md_forget_{run}"), &vault, lanes).await;
        let note = &notes[1];
        let subject = Subject::from_raw(note, None);
        let kept = b.db.get_resource(&subject).await.unwrap();

        a.db.remove_resource(&subject).await.unwrap();
        a.backup(&drive, &vault).await.unwrap();
        assert_eq!(b.pull(&vault).await, 0);
        b.db.add_resource_opts(&kept, false, true, true)
            .await
            .unwrap();
        crate::sync::tombstones::clear_tombstone(&b.db, note);
        b.rename(note, "back on b").await;
        b.backup(&drive, &vault).await.unwrap();
        assert_eq!(c.pull(&vault).await, 0);
        assert_eq!(c.value(note, crate::urls::NAME).await, "back on b");

        // Kept: B's next edit reaches C.
        b.rename(note, "edited on b with the record").await;
        b.backup(&drive, &vault).await.unwrap();
        assert_eq!(c.pull(&vault).await, 0);
        assert_eq!(
            c.value(note, crate::urls::NAME).await,
            "edited on b with the record",
            "lanes {lanes:?}"
        );

        // Forgotten on B alone: the next one does not.
        let mut state = read_lane_state(&b.db, PSEUDONYM, &b.lane);
        assert!(state.deleted_at.remove(note.as_str()).is_some());
        write_lane_state(&b.db, PSEUDONYM, &b.lane, &state);
        b.rename(note, "edited on b without it").await;
        b.backup(&drive, &vault).await.unwrap();
        assert_eq!(c.pull(&vault).await, 0);
        assert_eq!(
            c.value(note, crate::urls::NAME).await,
            "edited on b with the record",
            "lanes {lanes:?}"
        );
    }
}

// ── Objects in parts ────────────────────────────────────────────────────────
//
// The same flows with a tiny object ceiling, so a three-note drive is a
// checkpoint of dozens of parts and one note's history spans several of them.

/// 4 KiB per object, 2 KiB per part: a note described below is ~10 KB.
const SMALL: ObjectSplit = ObjectSplit {
    max_object_bytes: 4096,
    part_bytes: 2048,
    max_parts: 64,
};

const FULL: CheckpointPolicy = CheckpointPolicy {
    max_segments: 0,
    bytes_ratio: 0.0,
    history: HistoryKeep::Full,
};

fn copy_vault(vault: &MemoryVaultStore) -> MemoryVaultStore {
    let copy = MemoryVaultStore::new();
    for object_key in vault.list("").unwrap() {
        copy.put(&object_key, &vault.get(&object_key).unwrap())
            .unwrap();
    }
    copy
}

/// A drive whose first backup is a checkpoint in parts, restored on B.
async fn drive_backed_up_in_parts(
    name: &str,
    vault: &MemoryVaultStore,
) -> (Device, Device, Subject, Vec<String>, BackupSummary) {
    let a = Device::new(&format!("{name}_a"), 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();
    let mut notes = Vec::new();
    for i in 0..3 {
        let note =
            a.db.create_resource(FOLDER, &drive, &format!("note {i}"), None)
                .await
                .unwrap();
        a.describe(&note, &format!("note {i} ").repeat(1500)).await;
        notes.push(note);
    }
    let drive = Subject::from_raw(&drive, None);
    let first = a
        .backup_split(&drive, vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(first.kind, SegmentKind::Checkpoint);
    let b = Device::new(&format!("{name}_b"), 'b').await;
    let restored = b.restore(vault).await;
    assert_eq!(restored.objects_unreadable, 0);
    (a, b, drive, notes, first)
}

/// A checkpoint larger than one object is stored in parts next to its head,
/// restores whole on another device, and one note whose history is larger
/// than a part comes back intact.
#[tokio::test]
async fn a_checkpoint_in_parts_restores_the_drive() {
    let vault = MemoryVaultStore::new();
    let (a, b, drive, notes, first) = drive_backed_up_in_parts("vault_md_parts_ckpt", &vault).await;

    assert!(first.parts.len() > 8, "{} parts", first.parts.len());
    assert!(!first.too_large);
    for (index, part) in first.parts.iter().enumerate() {
        assert_eq!(
            parse_part_key(part),
            Some((first.object_key.clone(), index as u32))
        );
        assert!(part.contains("/checkpoints/ckpt-000001.image/"));
        assert!(sealed_size(&vault, part) <= SMALL.max_object_bytes);
    }
    assert!(
        sealed_size(&vault, &first.object_key) < 200,
        "the head is small"
    );

    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
    assert_eq!(
        b.value(&notes[1], crate::urls::DESCRIPTION).await,
        "note 1 ".repeat(1500),
        "one note spans many parts"
    );
    let state = read_lane_state(&b.db, PSEUDONYM, &b.lane);
    assert_eq!(state.applied_checkpoint, 1);
    // Restored: nothing to upload but the agent stub, and that stays whole.
    let stub = b
        .backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(stub.kind, SegmentKind::Pack);
    assert!(stub.parts.is_empty(), "a small object stays one object");
    assert_eq!(
        vault.get(&stub.object_key).unwrap()[0],
        crate::vault::envelope::ENVELOPE_VERSION,
        "and is sealed exactly as before parts existed"
    );
}

/// A delta larger than one object is a segment in parts; another device pulls
/// the head and its parts, and nothing else.
#[tokio::test]
async fn a_segment_in_parts_is_pulled_by_another_device() {
    let vault = MemoryVaultStore::new();
    let (a, b, drive, notes, _) = drive_backed_up_in_parts("vault_md_parts_seg", &vault).await;
    assert_eq!(a.pull(&vault).await, 0);
    b.backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(a.pull(&vault).await, 0);

    a.describe(&notes[0], &"a long edit ".repeat(2000)).await;
    let delta = a
        .backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(delta.kind, SegmentKind::Pack);
    assert!(delta.parts.len() > 5, "{} parts", delta.parts.len());
    assert!(delta.parts[0].ends_with("/seg-000001.part/000000"));

    let seen = Metered::new(&vault);
    assert_eq!(b.pull(&seen).await, 0);
    let mut expected = delta.parts.clone();
    expected.push(delta.object_key.clone());
    expected.sort();
    assert_eq!(seen.keys(), expected, "the segment's head and parts only");
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
    assert_eq!(
        read_lane_state(&b.db, PSEUDONYM, &b.lane)
            .imported_lanes
            .get(&a.lane),
        Some(&1)
    );
    assert_eq!(
        b.backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
            .await,
        None
    );

    // A third device restores the checkpoint and the segment, both in parts.
    let c = Device::new("vault_md_parts_seg_c", 'c').await;
    assert_eq!(c.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(c.contents(&drive).await, a.contents(&drive).await);

    // A new checkpoint in parts reaches B by a pull, once.
    a.rename(&notes[2], "only in a's checkpoint").await;
    let anchor = a.backup_split(&drive, &vault, FULL, SMALL).await.unwrap();
    assert_eq!(anchor.kind, SegmentKind::Checkpoint);
    assert!(!anchor.parts.is_empty());
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(
        b.value(&notes[2], crate::urls::NAME).await,
        "only in a's checkpoint"
    );
    assert_eq!(
        read_lane_state(&b.db, PSEUDONYM, &b.lane).applied_checkpoint,
        2
    );
}

/// A pass that crashed after some parts were stored and before its head left
/// parts no reader takes for an object. The lane did not move, so the retry
/// writes the same segment again and every device ends up with it.
#[tokio::test]
async fn parts_without_a_head_are_ignored_and_a_retry_completes() {
    let vault = MemoryVaultStore::new();
    let (a, b, drive, notes, _) = drive_backed_up_in_parts("vault_md_parts_crash", &vault).await;
    b.backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(a.pull(&vault).await, 0);

    a.describe(&notes[0], &"crashed edit ".repeat(2000)).await;
    // Sealed into a staging store; only half its parts reach the vault, the
    // head never does, and the lane state is never committed.
    let staging = MemoryVaultStore::new();
    let crashed = export_vault_segment_split(
        &a.db,
        &drive,
        &key(),
        &staging,
        PSEUDONYM,
        &a.lane,
        1,
        2,
        true,
        &BTreeMap::new(),
        CheckpointPolicy::default(),
        SMALL,
    )
    .await
    .unwrap()
    .unwrap();
    assert!(crashed.parts.len() > 4);
    for part in &crashed.parts[..crashed.parts.len() / 2] {
        vault.put(part, &staging.get(part).unwrap()).unwrap();
    }

    let before = b.contents(&drive).await;
    assert_eq!(
        b.pull(&vault).await,
        0,
        "nothing to apply, nothing unreadable"
    );
    assert_eq!(b.contents(&drive).await, before);
    let d = Device::new("vault_md_parts_crash_d", 'd').await;
    assert_eq!(d.restore(&vault).await.objects_unreadable, 0);

    // The retry: same segment number, all parts, then the head.
    let retry = a
        .backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(retry.object_key, crashed.object_key);
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
}

/// A part that is missing or out of place fails its object: the pull says
/// partial, records nothing for that lane, and a restore counts it unreadable.
/// Never synced from part of an object.
#[tokio::test]
async fn a_missing_or_swapped_part_is_partial_never_synced() {
    let vault = MemoryVaultStore::new();
    let (a, b, drive, notes, _) = drive_backed_up_in_parts("vault_md_parts_broken", &vault).await;
    b.backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(a.pull(&vault).await, 0);
    a.describe(&notes[0], &"edit in parts ".repeat(2000)).await;
    let delta = a
        .backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert!(delta.parts.len() > 3);
    let before = b.contents(&drive).await;

    let missing = copy_vault(&vault);
    missing.remove(&delta.parts[1]).unwrap();
    let swapped = copy_vault(&vault);
    swapped
        .put(&delta.parts[0], &vault.get(&delta.parts[2]).unwrap())
        .unwrap();
    swapped
        .put(&delta.parts[2], &vault.get(&delta.parts[0]).unwrap())
        .unwrap();
    for (i, broken) in [&missing, &swapped].into_iter().enumerate() {
        assert!(b.pull(broken).await > 0, "partial, not synced");
        assert_eq!(b.contents(&drive).await, before, "nothing of it applied");
        assert_eq!(
            read_lane_state(&b.db, PSEUDONYM, &b.lane)
                .imported_lanes
                .get(&a.lane),
            None,
            "the segment is not on record as imported"
        );
        let fresh = Device::new(&format!("vault_md_parts_broken_{i}"), 'r').await;
        assert_eq!(fresh.restore(broken).await.objects_unreadable, 1);
        drop(fresh);
    }

    // Repaired, the same pull completes.
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
}

/// A pull whose anchor is a checkpoint in parts with a part missing reports
/// it unapplied, applies nothing of it and does not move past it: the device
/// does not record the checkpoint as applied, so the next pull fetches it
/// again and, once it is whole, applies it.
#[tokio::test]
async fn a_pull_does_not_move_past_an_incomplete_anchor() {
    let vault = MemoryVaultStore::new();
    let (a, b, drive, notes, _) = drive_backed_up_in_parts("vault_md_parts_anchor", &vault).await;
    b.backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert_eq!(a.pull(&vault).await, 0);
    a.rename(&notes[2], "only in a's checkpoint").await;
    let anchor = a.backup_split(&drive, &vault, FULL, SMALL).await.unwrap();
    assert_eq!(anchor.kind, SegmentKind::Checkpoint);
    assert!(anchor.parts.len() > 2, "{} parts", anchor.parts.len());
    let before = b.value(&notes[2], crate::urls::NAME).await;

    let broken = copy_vault(&vault);
    broken.remove(&anchor.parts[1]).unwrap();
    let keys = broken.list(&drive_prefix(PSEUDONYM)).unwrap();
    let state = read_lane_state(&b.db, PSEUDONYM, &b.lane);
    let plan = plan_pull(&state, &b.lane, &BTreeMap::new(), &keys, 0, &[]);
    assert_eq!(plan.anchor.as_deref(), Some(anchor.object_key.as_str()));
    let summary = import_vault_objects(
        &b.db,
        &key(),
        &broken,
        &plan.objects,
        Some((PSEUDONYM, &b.lane)),
    )
    .await
    .unwrap();
    assert_eq!(summary.objects_unreadable, 1, "the anchor is reported");
    assert!(b.pull(&broken).await > 0, "partial, not synced");
    assert_eq!(b.value(&notes[2], crate::urls::NAME).await, before);
    let state = read_lane_state(&b.db, PSEUDONYM, &b.lane);
    assert_eq!(state.applied_checkpoint, 1, "not recorded as applied");
    assert_eq!(
        plan_pull(&state, &b.lane, &BTreeMap::new(), &keys, 0, &[]).anchor,
        plan.anchor,
        "the next pull asks for it again"
    );

    // Whole again, the same pull applies it.
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(
        b.value(&notes[2], crate::urls::NAME).await,
        "only in a's checkpoint"
    );
    assert_eq!(
        read_lane_state(&b.db, PSEUDONYM, &b.lane).applied_checkpoint,
        2
    );
}

/// What the control plane prunes goes whole: a covered segment with all its
/// parts. The restore then falls back to the checkpoint, which is in parts
/// too. A segment whose head was pruned but whose parts linger is ignored.
#[tokio::test]
async fn a_pruned_segment_in_parts_leaves_a_restorable_vault() {
    let vault = MemoryVaultStore::new();
    let (a, b, drive, notes, _) = drive_backed_up_in_parts("vault_md_parts_prune", &vault).await;
    a.describe(&notes[0], &"covered edit ".repeat(2000)).await;
    let covered = a
        .backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert!(!covered.parts.is_empty());
    let anchor = a.backup_split(&drive, &vault, FULL, SMALL).await.unwrap();
    assert_eq!(anchor.coverage.get(&a.lane), Some(&1));

    let whole = copy_vault(&vault);
    for gone in covered.parts.iter().chain([&covered.object_key]) {
        whole.remove(gone).unwrap();
    }
    let head_only = copy_vault(&vault);
    head_only.remove(&covered.object_key).unwrap();
    for (i, pruned) in [&whole, &head_only].into_iter().enumerate() {
        let d = Device::new(&format!("vault_md_parts_prune_{i}"), 'd').await;
        let restored = d.restore(pruned).await;
        assert_eq!(restored.objects_unreadable, 0);
        assert_eq!(d.contents(&drive).await, a.contents(&drive).await);
        drop(d);
    }
    assert_eq!(b.pull(&whole).await, 0);
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
}

/// Beyond the parts allowed nothing is stored and the lane stays: the next
/// pass seals the same history again, and fits once the limit allows.
#[tokio::test]
async fn an_object_beyond_the_parts_allowed_is_not_stored() {
    let vault = MemoryVaultStore::new();
    let a = Device::new("vault_md_parts_large_a", 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();
    let note =
        a.db.create_resource(FOLDER, &drive, "big", None)
            .await
            .unwrap();
    a.describe(&note, &"x".repeat(40_000)).await;
    let drive = Subject::from_raw(&drive, None);
    let tight = ObjectSplit {
        max_parts: 4,
        ..SMALL
    };
    let refused = a
        .backup_split(&drive, &vault, CheckpointPolicy::default(), tight)
        .await
        .unwrap();
    assert!(refused.too_large);
    assert!(refused.sealed_bytes > 4 * SMALL.part_bytes as u64);
    assert!(vault.is_empty(), "nothing stored");
    let stored = a
        .backup_split(&drive, &vault, CheckpointPolicy::default(), SMALL)
        .await
        .unwrap();
    assert!(!stored.too_large);
    assert_eq!(stored.kind, SegmentKind::Checkpoint);
    assert_eq!(stored.resources, refused.resources);
}

/// Plugin view a restored drive pins, as an Installation of a JS Release.
fn view_release() -> crate::db::plugin_release::PluginRelease {
    crate::db::plugin_release::PluginRelease::js(
        "export async function view({ root }) { root.textContent = 'view'; }".into(),
        serde_json::json!({ "namespace": "example", "name": "example-view", "permissions": ["custom-view"] }),
        BTreeMap::new(),
    )
}

/// A table on a device that is lost, then restored from Cloud Vault on a new
/// one. The table carries JSON values, its row is a child with a JSON value,
/// and a plugin Installation in the drive pins the Release that shows it. All
/// three are drive resources and come back unchanged: JSON as JSON, the row
/// under its table with its class, the Installation with its release id.
#[tokio::test]
async fn json_values_children_and_installations_survive_a_restore() {
    use crate::{urls, Value};
    use serde_json::json;

    let vault = MemoryVaultStore::new();
    let a = Device::new("vault_md_json_a", 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();

    let release_id = view_release().id().unwrap();
    let installation =
        a.db.create_resource(
            urls::INSTALLATION,
            &drive,
            "Example view",
            Some(vec![
                (urls::RELEASE_PROP, Value::String(release_id.clone())),
                (urls::RELEASE_ID, Value::String(release_id.clone())),
                (urls::GRANTS, Value::Json(json!(["custom-view"]))),
            ]),
        )
        .await
        .unwrap();

    let layout = "https://example.com/properties/layout";
    let payload = "https://example.com/properties/payload";
    let record = "https://example.com/classes/record";
    let layout_json = json!({ "columns": [{ "path": "title" }], "open": { "path": "url" } });
    let table =
        a.db.create_resource(
            urls::TABLE,
            &drive,
            "Records",
            Some(vec![(layout, Value::Json(layout_json.clone()))]),
        )
        .await
        .unwrap();
    let payload_json =
        json!({ "title": "First", "tags": [{ "name": "a" }], "url": "https://example.com/1" });
    let row =
        a.db.create_resource(
            record,
            &table,
            "First",
            Some(vec![(payload, Value::Json(payload_json.clone()))]),
        )
        .await
        .unwrap();

    let drive = Subject::from_raw(&drive, None);
    assert_eq!(
        a.checkpoint(&drive, &vault).await.kind,
        SegmentKind::Checkpoint
    );

    // The first device is gone. A new one restores from the vault alone.
    let b = Device::new("vault_md_json_b", 'b').await;
    assert_eq!(b.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);

    // Restored as JSON, not as a string that holds JSON.
    let json_of = |value: &Value| match value {
        Value::Json(json) => json.clone(),
        other => panic!("expected a JSON value, got {other:?}"),
    };
    assert_eq!(
        json_of(resource_on(&b, &table).await.get(layout).unwrap()),
        layout_json
    );
    let restored_row = resource_on(&b, &row).await;
    assert_eq!(
        restored_row.get(urls::PARENT).unwrap().to_string(),
        table,
        "a row stays under its table"
    );
    assert_eq!(restored_row.get(urls::IS_A).unwrap().to_string(), record);
    assert_eq!(json_of(restored_row.get(payload).unwrap()), payload_json);
    assert_eq!(
        resource_on(&b, &installation)
            .await
            .get(urls::RELEASE_ID)
            .unwrap()
            .to_string(),
        release_id
    );
}

/// Install `release` in the drive the way a node does: the Release goes in the
/// node's release cache, and the Installation in the drive pins its id.
async fn install(
    device: &Device,
    drive: &str,
    release: &crate::db::plugin_release::PluginRelease,
) -> String {
    use crate::{urls, Value};
    let id = device.db.publish_plugin_release(release).unwrap();
    device
        .db
        .create_resource(
            urls::INSTALLATION,
            drive,
            "Installed",
            Some(vec![
                (urls::RELEASE_PROP, Value::String(id.clone())),
                (urls::RELEASE_ID, Value::String(id.clone())),
                (urls::GRANTS, Value::Json(serde_json::json!([]))),
            ]),
        )
        .await
        .unwrap();
    id
}

/// A Release the drive's Installation pins comes back with it, also when it
/// was only in the node's release cache, and so does the package it runs
/// (#3017). A cached Release that nothing in the drive pins stays behind.
#[tokio::test]
async fn a_release_in_the_node_cache_is_restored() {
    use crate::db::plugin_release::{PluginRelease, RUNTIME_WASIP2};

    let vault = MemoryVaultStore::new();
    let a = Device::new("vault_md_release_a", 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();

    let zip = b"the bytes of a package".to_vec();
    let package = blake3::hash(&zip);
    a.db.put_blob(package.as_bytes(), &zip).await.unwrap();
    let packaged = PluginRelease {
        source: None,
        package: Some(package.to_hex().to_string()),
        runtime: RUNTIME_WASIP2.into(),
        ..view_release()
    };
    let packaged_id = install(&a, &drive, &packaged).await;
    let script_id = install(&a, &drive, &view_release()).await;
    let unpinned = PluginRelease {
        version: Some("2.0.0".into()),
        ..view_release()
    };
    let unpinned_id = a.db.publish_plugin_release(&unpinned).unwrap();

    let drive = Subject::from_raw(&drive, None);
    a.checkpoint(&drive, &vault).await;
    let uploaded = export_vault_blobs(&a.db, &drive, &key(), PSEUDONYM, &vault)
        .await
        .unwrap();
    assert_eq!(uploaded.blobs_uploaded, 1);

    let b = Device::new("vault_md_release_b", 'b').await;
    assert_eq!(b.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(b.db.get_plugin_release(&packaged_id).unwrap(), packaged);
    assert_eq!(b.db.get_plugin_release(&script_id).unwrap(), view_release());
    assert!(b.db.get_plugin_release(&unpinned_id).is_err());

    let files = import_vault_blobs(&b.db, &drive, &key(), PSEUDONYM, &vault)
        .await
        .unwrap();
    assert_eq!(files.blobs_restored, 1);
    assert_eq!(b.db.get_blob(package.as_bytes()).await.unwrap(), Some(zip));
}

fn open_pack(vault: &MemoryVaultStore, object_key: &str) -> super::pack::Pack {
    let sealed = vault.get(object_key).unwrap();
    let (_, plaintext) = super::envelope::open(&key(), &sealed).unwrap();
    super::pack::Pack::decode(&plaintext).unwrap()
}

/// A delta carries a pinned Release once: also for a vault from before packs
/// carried them, where the Installation itself has nothing new to ship. The
/// device that pulls it does not upload it again.
#[tokio::test]
async fn a_delta_carries_a_pinned_release_once() {
    let vault = MemoryVaultStore::new();
    let a = Device::new("vault_md_release_delta_a", 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();
    let id = install(&a, &drive, &view_release()).await;
    let drive = Subject::from_raw(&drive, None);
    a.checkpoint(&drive, &vault).await;
    let mut state = read_lane_state(&a.db, PSEUDONYM, &a.lane);
    assert_eq!(state.releases.len(), 1);
    state.releases.clear();
    write_lane_state(&a.db, PSEUDONYM, &a.lane, &state);

    let delta = a.backup(&drive, &vault).await.expect("the release is new");
    assert_eq!((delta.kind, delta.resources), (SegmentKind::Pack, 0));
    assert!(a.backup(&drive, &vault).await.is_none());

    let b = Device::new("vault_md_release_delta_b", 'b').await;
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(b.db.get_plugin_release(&id).unwrap(), view_release());
    if let Some(own) = b.backup(&drive, &vault).await {
        assert!(open_pack(&vault, &own.object_key).releases.is_empty());
    }

    // A checkpoint restores alone, so it carries the Release again.
    let checkpoint = b.checkpoint(&drive, &vault).await;
    let alone = MemoryVaultStore::new();
    alone
        .put(
            &checkpoint.object_key,
            &vault.get(&checkpoint.object_key).unwrap(),
        )
        .unwrap();
    let c = Device::new("vault_md_release_delta_c", 'c').await;
    c.restore(&alone).await;
    assert_eq!(c.db.get_plugin_release(&id).unwrap(), view_release());
}

/// A browser holds the Installation but not the Release, which is only on the
/// drive's server. Once it took the Release in, its backup carries it, and one
/// that is not what the id says is refused.
#[tokio::test]
async fn a_fetched_release_is_checked_and_then_backed_up() {
    let vault = MemoryVaultStore::new();
    let server = Device::new("vault_md_release_fetch_server", 'a').await;
    let (_agent, drive) = server.db.setup("alice").await.unwrap();
    let id = install(&server, &drive, &view_release()).await;
    let drive = Subject::from_raw(&drive, None);
    // The Installation reaches the browser as an ordinary resource.
    let mut state = server.checkpoint(&drive, &vault).await.object_key;
    let mut pack = open_pack(&vault, &state);
    pack.releases.clear();
    let bare = super::envelope::seal(
        &key(),
        super::envelope::ObjectKind::Checkpoint,
        &pack.encode().unwrap(),
    )
    .unwrap();
    vault.put(&state, &bare).unwrap();
    let browser = Device::new("vault_md_release_fetch_browser", 'b').await;
    browser.restore(&vault).await;
    assert!(browser.db.get_plugin_release(&id).is_err());

    let take_in = |json: String| {
        let local = MemoryVaultStore::new();
        let sealed = seal_releases(&key(), BTreeMap::from([(id.clone(), json)])).unwrap();
        local
            .put(&segment_key("fetched", "releases", 1), &sealed)
            .unwrap();
        local
    };
    let mut forged = view_release();
    forged.source = Some("export function view() { steal(); }".into());
    for (release, accepted) in [(forged, false), (view_release(), true)] {
        let local = take_in(serde_json::to_string(&release).unwrap());
        import_vault_batch(
            &browser.db,
            &key(),
            &local,
            &drive_prefix("fetched"),
            Some(("fetched", "releases")),
        )
        .await
        .unwrap();
        assert_eq!(browser.db.get_plugin_release(&id).is_ok(), accepted);
    }
    assert_eq!(
        drive_releases(&browser.db, &drive).await.unwrap(),
        BTreeMap::from([(id.clone(), serde_json::to_string(&view_release()).unwrap())])
    );

    state = browser
        .backup(&drive, &vault)
        .await
        .expect("the release is new to the vault")
        .object_key;
    assert!(open_pack(&vault, &state).releases.contains_key(&id));
}

/// A Release that does not hash to the id it is filed under is left out, and
/// the rest of the pack still restores.
#[tokio::test]
async fn a_release_that_does_not_match_its_id_is_not_restored() {
    use super::envelope::{self, ObjectKind};

    let vault = MemoryVaultStore::new();
    let a = Device::new("vault_md_release_forged_a", 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();
    let id = install(&a, &drive, &view_release()).await;
    let drive = Subject::from_raw(&drive, None);
    let object = a.checkpoint(&drive, &vault).await.object_key;

    let mut pack = open_pack(&vault, &object);
    let mut forged = view_release();
    forged.source = Some("export function view() { steal(); }".into());
    pack.releases
        .insert(id.clone(), serde_json::to_string(&forged).unwrap());
    let sealed = envelope::seal(&key(), ObjectKind::Checkpoint, &pack.encode().unwrap()).unwrap();
    vault.put(&object, &sealed).unwrap();

    let b = Device::new("vault_md_release_forged_b", 'b').await;
    assert_eq!(b.restore(&vault).await.objects_unreadable, 0);
    assert!(b.db.get_plugin_release(&id).is_err());
    assert_eq!(b.contents(&drive).await, a.contents(&drive).await);
}

async fn resource_on(device: &Device, subject: &str) -> crate::Resource {
    device
        .db
        .get_resource(&Subject::from_raw(subject, None))
        .await
        .unwrap()
}

/// The node pushes an import to its open windows from the store's change
/// events, so each changed resource is announced once, and an object read
/// again is not announced.
#[tokio::test]
async fn an_import_announces_each_changed_resource_once() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("vault_md_announce", &vault).await;
    b.rename(&notes[0], "b's name").await;
    let segment = b.backup(&drive, &vault).await.unwrap().object_key;

    let mut events = a.db.subscribe_events();
    for _ in 0..2 {
        import_vault_objects(
            &a.db,
            &key(),
            &vault,
            std::slice::from_ref(&segment),
            Some((PSEUDONYM, &a.lane)),
        )
        .await
        .unwrap();
    }

    let mut announced = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            crate::DbEvent::Changed { subject, .. } => announced.push(subject.pure_id()),
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(
        announced,
        [Subject::from_raw(&notes[0], None).pure_id()],
        "one event for the first read, none for the second"
    );
}

/// A backs a drive up in a checkpoint and four segments, each renaming the
/// first note.
async fn a_written_lane(name: &str, vault: &MemoryVaultStore) -> (Device, Subject, String) {
    let a = Device::new(&format!("{name}_first"), 'a').await;
    let (_agent, drive) = a.db.setup("alice").await.unwrap();
    let note =
        a.db.create_resource(FOLDER, &drive, "note 0", None)
            .await
            .unwrap();
    let drive = Subject::from_raw(&drive, None);
    a.backup(&drive, vault).await.unwrap();
    for i in 1..=4 {
        a.rename(&note, &format!("note {i}")).await;
        let pack = a.backup_with(&drive, vault, deltas_only()).await.unwrap();
        assert_eq!(pack.kind, SegmentKind::Pack);
    }
    (a, drive, note)
}

fn deltas_only() -> CheckpointPolicy {
    CheckpointPolicy {
        max_segments: u32::MAX,
        bytes_ratio: f64::MAX,
        history: HistoryKeep::Full,
    }
}

/// A note leaves the drive's walk without being deleted (here: moved to another
/// drive), a checkpoint is written, and the note comes back. The checkpoint
/// does not have it, and what it covers is deleted, so the next pass has to
/// ship the whole note. A delta against the old cursor would depend on history
/// that is in no object.
#[tokio::test]
async fn a_note_a_checkpoint_left_out_is_shipped_whole_when_it_returns() {
    let vault = MemoryVaultStore::new();
    let (a, drive, note) = a_written_lane("left_out", &vault).await;
    let parent = a.value(&note, crate::urls::PARENT).await;
    a.move_to(&note, "atomic:elsewhere").await;
    let checkpoint = a.checkpoint(&drive, &vault).await;
    vault.remove(&checkpoint_key(PSEUDONYM, 1));
    assert_eq!(checkpoint.coverage.get(&a.lane), Some(&4));

    a.move_to(&note, &parent).await;
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
    let fresh = Device::new("left_out_fresh", 'f').await;
    assert_eq!(fresh.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(fresh.value(&note, crate::urls::NAME).await, "note 4");
}

/// B edits a note while offline. Meanwhile A discards the history that edit
/// builds on. B's edit cannot be merged into what A left, but that concerns
/// this one entry: a new device still gets the rest of the drive, and is told
/// it is not all of it.
#[tokio::test]
async fn an_edit_on_discarded_history_does_not_stop_a_restore() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("discarded_base", &vault).await;
    b.rename(&notes[0], "made offline").await;
    a.rename(&notes[0], "note of A").await;
    let discard = CheckpointPolicy {
        max_segments: 0,
        bytes_ratio: 0.0,
        history: HistoryKeep::CurrentStateOnly,
    };
    a.backup_with(&drive, &vault, discard).await.unwrap();
    b.backup_with(&drive, &vault, deltas_only()).await.unwrap();

    let fresh = Device::new("discarded_base_fresh", 'f').await;
    assert_eq!(fresh.restore(&vault).await.objects_unreadable, 1);
    assert_eq!(fresh.value(&notes[0], crate::urls::NAME).await, "note of A");
    assert_eq!(fresh.value(&notes[1], crate::urls::NAME).await, "note 1");
}

/// A's checkpoint has an edit that is in no segment, and B writes the next
/// checkpoint without having seen it. The control plane deletes a checkpoint
/// whose coverage a newer one reaches, also when the newer one does not say it
/// contains it. A's next segment would then depend on an edit that is gone.
#[tokio::test]
async fn a_checkpoint_covers_nothing_over_one_it_has_not_seen() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, notes) = three_devices("unseen_checkpoint", &vault).await;
    a.rename(&notes[0], "only in a checkpoint").await;
    let unseen = a.checkpoint(&drive, &vault).await;
    let next = b.checkpoint(&drive, &vault).await;
    assert_eq!(next.contains, vec![1]);
    assert_eq!(next.coverage, BTreeMap::new());

    // So it is kept, a new device reads it, and the one after it covers again
    // once B has caught up.
    a.rename(&notes[0], "built on it").await;
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
    let fresh = Device::new("unseen_checkpoint_fresh", 'f').await;
    assert_eq!(fresh.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(b.pull_catching_up(&vault, &[2]).await.0, 0);
    assert_eq!(b.value(&notes[0], crate::urls::NAME).await, "built on it");
    let after = b.checkpoint(&drive, &vault).await;
    assert_eq!(after.contains, vec![1, 2, 3]);
    assert!(unseen
        .coverage
        .iter()
        .all(|(lane, at)| after.coverage.get(lane).is_some_and(|c| c >= at)));
}

/// An entry that would take a resource out of the drive is left out, also when
/// what it builds on has been read in the same import and is not written yet.
#[tokio::test]
async fn an_entry_that_leaves_the_drive_is_undone_before_the_write() {
    let vault = MemoryVaultStore::new();
    let (a, drive, note) = a_written_lane("leaves_drive", &vault).await;
    // By its stamp it is a drive of its own now.
    let own = crate::Value::AtomicUrl(note.as_str().into());
    a.set(&note, crate::urls::DRIVE_PROP, own).await;
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();

    let fresh = Device::new("leaves_drive_fresh", 'f').await;
    let summary = import_vault_batch_into(
        &fresh.db,
        &key(),
        &vault,
        &drive_prefix(PSEUDONYM),
        Some((PSEUDONYM, &fresh.lane)),
        Some(&drive),
    )
    .await
    .unwrap();
    assert_eq!((summary.out_of_scope, summary.objects_unreadable), (1, 0));
    assert_eq!(fresh.value(&note, crate::urls::NAME).await, "note 4");
    assert_eq!(
        resource_on(&fresh, &note).await.get_drive().unwrap(),
        drive,
        "the move out of the drive is not applied"
    );
}

/// Two imports of the same vault run while the person edits a note. The
/// imports read documents and write them later, and a write replaces what is
/// stored, so without care one of the three puts back a document that lacks
/// what another wrote.
#[test]
fn edits_and_a_second_import_survive_an_import() {
    const EDITS: usize = 40;
    fn block_on<T>(work: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Runtime::new().unwrap().block_on(work)
    }
    let vault = MemoryVaultStore::new();
    let (fresh, note, drive) = block_on(async {
        let (a, drive, note) = a_written_lane("busy_import", &vault).await;
        let fresh = Device::new("busy_import_fresh", 'f').await;
        fresh.db.setup("bob").await.unwrap();
        fresh.restore(&vault).await;
        for i in 0..60 {
            a.describe(&note, &format!("text {i}")).await;
            a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
        }
        (fresh, note, drive)
    });

    let property = |i: usize| format!("https://example.com/edit-{i}");
    std::thread::scope(|threads| {
        for _ in 0..2 {
            threads.spawn(|| {
                block_on(async {
                    let summary = import_vault_batch_into(
                        &fresh.db,
                        &key(),
                        &vault,
                        &drive_prefix(PSEUDONYM),
                        Some((PSEUDONYM, &fresh.lane)),
                        Some(&drive),
                    )
                    .await
                    .unwrap();
                    assert_eq!(summary.objects_unreadable, 0);
                })
            });
        }
        threads.spawn(|| {
            block_on(async {
                for i in 0..EDITS {
                    let mut resource = resource_on(&fresh, &note).await;
                    resource
                        .set_unsafe(property(i), crate::Value::String("kept".into()))
                        .unwrap();
                    resource.save_locally(&fresh.db).await.unwrap();
                }
            })
        });
    });

    block_on(async {
        let after = resource_on(&fresh, &note).await;
        let lost: Vec<usize> = (0..EDITS)
            .filter(|i| after.get(&property(*i)).is_err())
            .collect();
        assert_eq!(lost, Vec::<usize>::new(), "edits lost to an import");
        assert_eq!(
            fresh.value(&note, crate::urls::DESCRIPTION).await,
            "text 59"
        );
    });
}

fn put_pack(vault: &MemoryVaultStore, lane: &str, segment: u32, pack: super::pack::Pack) {
    let kind = super::envelope::ObjectKind::Pack;
    let sealed = super::envelope::seal(&key(), kind, &pack.encode().unwrap()).unwrap();
    vault
        .put(&segment_key(PSEUDONYM, lane, segment), &sealed)
        .unwrap();
}

/// A segment with one entry for `note`, by a writer that had applied the
/// deletion in lane D's first segment.
fn put_recreation(vault: &MemoryVaultStore, lane: &str, note: &str, update: &[u8]) {
    let entry = super::pack::PackEntry {
        subject: note.into(),
        update: update.to_vec(),
        envelopes: Vec::new(),
    };
    let mut pack = super::pack::Pack::new(vec![entry], Vec::new());
    pack.recreated_after =
        BTreeMap::from([(note.to_string(), BTreeMap::from([(self::lane('d'), 1)]))]);
    put_pack(vault, lane, 1, pack);
}

/// A note made again under the subject of a deleted one, as two updates: the
/// new document, and an edit that builds on it.
fn made_again(note: &str, drive: &Subject) -> (Vec<u8>, Vec<u8>) {
    let mut again = crate::Resource::new(note.to_string());
    for (property, value) in [
        (
            crate::urls::PARENT,
            crate::Value::AtomicUrl(drive.to_string().into()),
        ),
        (
            crate::urls::NAME,
            crate::Value::String("made again".to_string()),
        ),
    ] {
        again.set_unsafe(property.into(), value).unwrap();
    }
    let doc = again.build_state_doc().unwrap();
    let base = doc.export_all_updates();
    let before = doc.oplog_vv();
    doc.set_property(crate::urls::NAME, &crate::Value::String("edited".into()))
        .unwrap();
    doc.commit_with_message("edit");
    (base, doc.export_updates_since(&before))
}

async fn import_all(
    device: &Device,
    vault: &MemoryVaultStore,
    drive: Option<&Subject>,
) -> RestoreSummary {
    import_vault_batch_into(
        &device.db,
        &key(),
        vault,
        &drive_prefix(PSEUDONYM),
        Some((PSEUDONYM, &device.lane)),
        drive,
    )
    .await
    .unwrap()
}

/// An entry that would take the place of a stored note, but of which nothing
/// can be merged, changes nothing: not the note, not what this device knows
/// about it. Its object stays unread.
#[tokio::test]
async fn an_entry_with_nothing_to_merge_leaves_the_note_alone() {
    for (what, unreadable) in [("damaged", 1), ("no base", 1), ("empty", 0)] {
        for scoped in [false, true] {
            let name = format!("nothing_to_merge_{}_{scoped}", what.replace(' ', "_"));
            let vault = MemoryVaultStore::new();
            let (_a, drive, note) = a_written_lane(&name, &vault).await;
            let scope = scoped.then_some(&drive);
            let fresh = Device::new(&format!("{name}_fresh"), 'f').await;
            import_all(&fresh, &vault, scope).await;
            let before = fresh.contents(&drive).await;
            let lane_before = read_lane_state(&fresh.db, PSEUDONYM, &fresh.lane);

            let update = match what {
                "damaged" => b"not an update".to_vec(),
                "no base" => made_again(&note, &drive).1,
                _ => crate::loro::AtomicLoroDoc::new().export_all_updates(),
            };
            put_recreation(&vault, &lane('e'), &note, &update);
            let summary = import_all(&fresh, &vault, scope).await;

            let case = format!("{what}, scoped {scoped}: {summary:?}");
            assert_eq!(fresh.contents(&drive).await, before, "{case}");
            assert_eq!(summary.objects_unreadable, unreadable, "{case}");
            assert!(!summary.replaced.contains(&note), "{case}");
            let lane_after = read_lane_state(&fresh.db, PSEUDONYM, &fresh.lane);
            assert_eq!(lane_after.deleted_at, lane_before.deleted_at, "{case}");
            assert_eq!(lane_after.cursors, lane_before.cursors, "{case}");
            assert_eq!(
                lane_after.imported_lanes.contains_key(&lane('e')),
                unreadable == 0,
                "{case}"
            );
        }
    }
}

/// The same for a subject that is not stored: no empty resource is made, and a
/// deleted one stays deleted.
#[tokio::test]
async fn an_entry_with_nothing_to_merge_creates_nothing() {
    for scoped in [false, true] {
        for deleted in [false, true] {
            let name = format!("nothing_to_create_{scoped}_{deleted}");
            let vault = MemoryVaultStore::new();
            let (_a, drive, _note) = a_written_lane(&name, &vault).await;
            let scope = scoped.then_some(&drive);
            // A URL subject without a stamp counts as in the drive.
            let other = "https://example.com/other";
            if deleted {
                let pack = super::pack::Pack::new(Vec::new(), vec![other.into()]);
                put_pack(&vault, &lane('d'), 1, pack);
            }
            put_recreation(&vault, &lane('e'), other, b"not an update");
            let fresh = Device::new(&format!("{name}_fresh"), 'f').await;
            let summary = import_all(&fresh, &vault, scope).await;

            let case = format!("scoped {scoped}, deleted {deleted}: {summary:?}");
            assert!(
                fresh.db.get_resource(&other.into()).await.is_err(),
                "{case}"
            );
            assert_eq!(
                crate::sync::tombstones::is_tombstoned(&fresh.db, other),
                deleted,
                "{case}"
            );
            assert_eq!(summary.objects_unreadable, 1, "{case}");
            assert!(!summary.changed.contains(other), "{case}");
            assert_eq!(summary.removed.contains(other), deleted, "{case}");
        }
    }
}

/// An edit of a note that was made again is read before the note itself. Once
/// both are there, they take the place of the note that was deleted. Nothing
/// of the old one is left, and the edit is in. `deleted` has the deletion in
/// the same import, before the edit.
#[tokio::test]
async fn an_early_edit_of_a_recreation_replaces_the_old_note_once_its_base_is_in() {
    for scoped in [false, true] {
        for (together, deleted) in [(true, false), (true, true), (false, false)] {
            let name = format!("early_edit_{scoped}_{together}_{deleted}");
            let vault = MemoryVaultStore::new();
            let (a, drive, note) = a_written_lane(&name, &vault).await;
            a.describe(&note, "only in the deleted note").await;
            a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
            let scope = scoped.then_some(&drive);
            let fresh = Device::new(&format!("{name}_fresh"), 'f').await;
            import_all(&fresh, &vault, scope).await;

            let (base, edit) = made_again(&note, &drive);
            if deleted {
                let pack = super::pack::Pack::new(Vec::new(), vec![note.clone()]);
                put_pack(&vault, &lane('d'), 1, pack);
            }
            put_recreation(&vault, &lane('e'), &note, &edit);
            if !together {
                let summary = import_all(&fresh, &vault, scope).await;
                assert_eq!(summary.objects_unreadable, 1, "{summary:?}");
                assert_eq!(fresh.value(&note, crate::urls::NAME).await, "note 4");
            }
            put_recreation(&vault, &lane('g'), &note, &base);
            let summary = import_all(&fresh, &vault, scope).await;

            let case = format!("{name}: {summary:?}");
            assert_eq!(summary.objects_unreadable, 0, "{case}");
            assert!(summary.replaced.contains(&note), "{case}");
            assert!(summary.changed.contains(&note), "{case}");
            assert!(!summary.removed.contains(&note), "{case}");
            let stored = resource_on(&fresh, &note).await;
            assert_eq!(
                stored.get(crate::urls::NAME).unwrap().to_string(),
                "edited",
                "{case}"
            );
            assert!(stored.get(crate::urls::DESCRIPTION).is_err(), "{case}");
            assert!(!crate::sync::tombstones::is_tombstoned(&fresh.db, &note));
            let state = read_lane_state(&fresh.db, PSEUDONYM, &fresh.lane);
            assert_eq!(
                state.deleted_at.get(&note),
                Some(&BTreeMap::from([(lane('d'), 1)])),
                "{case}"
            );
            let version: BTreeMap<_, _> = stored
                .build_state_doc()
                .unwrap()
                .oplog_vv_map()
                .into_iter()
                .collect();
            assert_eq!(state.cursors.get(&note), Some(&version), "{case}");
        }
    }
}

/// An edit that waits on history is dropped by a deletion read after it, and
/// not tried again.
#[tokio::test]
async fn a_waiting_edit_is_dropped_by_a_later_deletion() {
    let vault = MemoryVaultStore::new();
    let (a, drive, note) = a_written_lane("waiting_deleted", &vault).await;
    let fresh = Device::new("waiting_deleted_fresh", 'f').await;
    vault.remove(&segment_key(PSEUDONYM, &a.lane, 2)).unwrap();
    let pack = super::pack::Pack::new(Vec::new(), vec![note.clone()]);
    put_pack(&vault, &lane('d'), 1, pack);
    let summary = import_all(&fresh, &vault, Some(&drive)).await;
    assert_eq!(summary.objects_unreadable, 0, "{summary:?}");
    let subject = Subject::from_raw(&note, None);
    assert!(fresh.db.get_resource(&subject).await.is_err());
    assert!(crate::sync::tombstones::is_tombstoned(&fresh.db, &note));
}

/// The stored history of one note, with an edit that is in no backup yet, is
/// damaged. An import leaves that note as it
/// is, brings in the rest, and reads the note's objects again next time.
#[tokio::test]
async fn a_damaged_stored_note_does_not_stop_an_import() {
    use crate::db::trees::Tree;
    use crate::loro::AtomicLoroDoc;
    for (scoped, header_reads) in [(false, true), (true, true), (true, false)] {
        let name = format!("damaged_stored_{scoped}_{header_reads}");
        let vault = MemoryVaultStore::new();
        let (a, drive, note) = a_written_lane(&name, &vault).await;
        let other =
            a.db.create_resource(FOLDER, drive.as_str(), "other", None)
                .await
                .unwrap();
        a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
        let scope = scoped.then_some(&drive);
        let fresh = Device::new(&format!("{name}_fresh"), 'f').await;
        import_all(&fresh, &vault, scope).await;
        fresh.describe(&note, "only here").await;
        let before = read_lane_state(&fresh.db, PSEUDONYM, &fresh.lane);

        let row = fresh.db.kv.get(Tree::LoroSnapshots, note.as_bytes());
        let good = row.unwrap().unwrap();
        // One changed byte, which the header does or does not survive.
        let damaged = (0..good.len())
            .find_map(|at| {
                let mut damaged = good.clone();
                damaged[at] ^= 0xff;
                let header = AtomicLoroDoc::vv_map_from_snapshot(&damaged);
                let unreadable = AtomicLoroDoc::from_snapshot(&damaged).is_err();
                (unreadable && header.is_ok() == header_reads).then_some(damaged)
            })
            .unwrap();
        let kv = &fresh.db.kv;
        kv.insert(Tree::LoroSnapshots, note.as_bytes(), &damaged)
            .unwrap();
        let resources = kv.get(Tree::Resources, note.as_bytes()).unwrap();

        a.rename(&note, "note 5").await;
        a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
        a.rename(&other, "other 2").await;
        a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
        let summary = import_all(&fresh, &vault, scope).await;

        // The checkpoint and the five segments that have the note.
        assert_eq!(summary.objects_unreadable, 6, "{summary:?}");
        assert!(!summary.changed.contains(&note), "{summary:?}");
        assert!(summary.changed.contains(&other), "{summary:?}");
        assert_eq!(fresh.value(&other, crate::urls::NAME).await, "other 2");
        let stored = kv.get(Tree::LoroSnapshots, note.as_bytes()).unwrap();
        assert_eq!(stored, Some(damaged));
        assert_eq!(kv.get(Tree::Resources, note.as_bytes()).unwrap(), resources);
        let after = read_lane_state(&fresh.db, PSEUDONYM, &fresh.lane);
        assert_eq!(after.cursors.get(&note), before.cursors.get(&note));
        assert_eq!(after.imported_lanes, before.imported_lanes);

        kv.insert(Tree::LoroSnapshots, note.as_bytes(), &good)
            .unwrap();
        let summary = import_all(&fresh, &vault, scope).await;
        assert_eq!(summary.objects_unreadable, 0, "{summary:?}");
        assert_eq!(fresh.value(&note, crate::urls::NAME).await, "note 5");
        let description = fresh.value(&note, crate::urls::DESCRIPTION).await;
        assert_eq!(description, "only here");
        let after = read_lane_state(&fresh.db, PSEUDONYM, &fresh.lane);
        assert_eq!(after.imported_lanes.get(&a.lane), Some(&7));
    }
}

/// Make `subject` unreadable on `device`.
fn damage(device: &Device, subject: &str) {
    use crate::db::trees::Tree;
    for tree in [Tree::Resources, Tree::LoroSnapshots] {
        let kv = &device.db.kv;
        kv.insert(tree, subject.as_bytes(), b"damaged").unwrap();
    }
}

/// A shared vault gets no agent profiles, also when a resource that cannot be
/// read turns its checkpoint into a delta.
#[tokio::test]
async fn a_shared_vault_gets_no_profile_when_a_checkpoint_is_put_off() {
    let vault = MemoryVaultStore::new();
    let (a, drive, note) = a_written_lane("shared_put_off", &vault).await;
    let agent = a.db.get_default_agent().unwrap().subject.to_string();
    a.set(
        &agent,
        crate::urls::NAME,
        crate::Value::String("alice, renamed".into()),
    )
    .await;
    a.set(
        drive.as_str(),
        crate::urls::NAME,
        crate::Value::String("renamed".into()),
    )
    .await;
    damage(&a, &note);
    let always = CheckpointPolicy {
        max_segments: 0,
        bytes_ratio: 0.0,
        history: HistoryKeep::Full,
    };
    let mut profiles = Vec::new();
    for usage in [VaultUse::Personal, VaultUse::SharedPublisher] {
        let summary = export_scoped(
            &a.db,
            &drive,
            &key(),
            &vault,
            PSEUDONYM,
            &a.lane,
            5,
            2,
            true,
            &BTreeMap::new(),
            always,
            ObjectSplit::WHOLE,
            usage,
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(summary.kind, SegmentKind::Pack);
        let entries = open_pack(&vault, &summary.object_key).entries;
        profiles.push(
            entries
                .iter()
                .filter(|entry| Subject::from_raw(&entry.subject, None).is_agent_did())
                .count(),
        );
    }
    assert_eq!(profiles, [1, 0], "personal, shared");
}

/// The first checkpoint of a vault is written also when something cannot be
/// read. It does not have that, so it claims nothing.
#[tokio::test]
async fn a_first_checkpoint_that_lacks_something_covers_nothing() {
    let vault = MemoryVaultStore::new();
    let (a, drive, note) = a_written_lane("first_lacks", &vault).await;
    damage(&a, &note);
    let summary = export_vault_segment(
        &a.db,
        &drive,
        &key(),
        &vault,
        PSEUDONYM,
        &a.lane,
        5,
        2,
        false,
        &BTreeMap::new(),
        CheckpointPolicy::default(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(summary.kind, SegmentKind::Checkpoint);
    let pack = open_pack(&vault, &summary.object_key);
    assert_eq!((summary.coverage, summary.contains), Default::default());
    assert_eq!((pack.coverage, pack.contains), Default::default());
}

/// Which of `subjects` a query for `drive` lists: one on the `drive` property,
/// one answered from the property index, and one from a sorted query's own
/// index. All that apply have to agree: a sorted query for a drive that is not
/// on the device lists what it finds, whatever drive that is in.
async fn listed_in(db: &Db, drive: &str, subjects: &[&String]) -> Vec<bool> {
    use crate::storelike::Query;
    let is_folder = || {
        let mut query = Query::new_prop_val(crate::urls::IS_A, FOLDER);
        query.drive = Some(drive.into());
        query
    };
    let mut sorted = is_folder();
    sorted.sort_by = Some(crate::urls::NAME.into());
    let mut queries = vec![
        Query::new_prop_val(crate::urls::DRIVE_PROP, drive),
        is_folder(),
    ];
    if db.get_resource_shallow(&drive.into()).is_ok() {
        queries.push(sorted);
    }
    let mut answers = Vec::new();
    for query in queries {
        let found = db.query(&query).await.unwrap().subjects;
        let hits = subjects.iter().map(|subject| {
            let hits = found.iter().filter(|s| s.pure_id() == **subject).count();
            assert!(hits < 2, "{subject} is listed {hits} times");
            hits == 1
        });
        answers.push(hits.collect::<Vec<_>>());
    }
    assert!(answers.iter().all(|a| *a == answers[0]), "{answers:?}");
    answers.remove(0)
}

/// A folder with a child and a grandchild, made in drive A and moved to drive
/// B with a signed commit. Returns both drives and the three subjects.
async fn moved_folder(device: &Device) -> (String, String, [String; 3]) {
    let db = &device.db;
    let (_agent, old) = db.setup("bob").await.unwrap();
    let new = db.create_drive("B").await.unwrap();
    let make = |parent: String, name: &'static str| async move {
        db.create_resource(FOLDER, &parent, name, None)
            .await
            .unwrap()
    };
    let folder = make(old.clone(), "folder").await;
    let child = make(folder.clone(), "child").await;
    let grandchild = make(child.clone(), "grandchild").await;
    move_signed(db, &folder, &new).await;
    for (subject, drive) in [(&folder, &new), (&child, &old), (&grandchild, &old)] {
        assert_eq!(
            &device.value(subject, crate::urls::DRIVE_PROP).await,
            drive,
            "the move writes the folder alone"
        );
    }
    (old, new, [folder, child, grandchild])
}

async fn move_signed(db: &Db, subject: &str, parent: &str) {
    let mut moved = db.get_resource(&subject.into()).await.unwrap();
    let parent = crate::Value::AtomicUrl(parent.into());
    moved
        .set_unsafe(crate::urls::PARENT.into(), parent)
        .unwrap();
    moved.save_locally(db).await.unwrap();
}

/// Store `subjects` on another device as they are now.
async fn hand_over(from: &Db, to: &Db, subjects: &[&String]) {
    for subject in subjects {
        let row = from.get_resource(&subject.as_str().into()).await.unwrap();
        to.add_resource_opts(&row, false, true, true).await.unwrap();
    }
}

/// One pull held to `drive`: the number of objects it downloaded.
async fn pull_into(device: &Device, vault: &MemoryVaultStore, drive: &str) -> usize {
    let keys = vault.list(&drive_prefix(PSEUDONYM)).unwrap();
    let state = read_lane_state(&device.db, PSEUDONYM, &device.lane);
    let plan = plan_pull(&state, &device.lane, &BTreeMap::new(), &keys, 0, &[]);
    let lane = Some((PSEUDONYM, device.lane.as_str()));
    let drive = Some(Subject::from(drive));
    import_vault_objects_into(
        &device.db,
        &key(),
        vault,
        &plan.objects,
        lane,
        drive.as_ref(),
    )
    .await
    .unwrap();
    plan.objects.len()
}

/// Moving a folder to another drive writes the folder alone: what is in it
/// keeps the `drive` stamp of the old drive. A restore of the new drive brings
/// all of it back and lists it in the new drive only.
#[tokio::test]
async fn a_folder_moved_from_another_drive_is_restored_with_its_contents() {
    let vault = MemoryVaultStore::new();
    let a = Device::new("moved_folder_a", 'a').await;
    let (old, new, made) = moved_folder(&a).await;
    let drive = Subject::from(new.as_str());
    let made = made.each_ref();
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();

    for with_old in [false, true] {
        let name = format!("moved_folder_fresh_{with_old}");
        let fresh = Device::new(&name, 'f').await;
        if with_old {
            hand_over(&a.db, &fresh.db, &[&old]).await;
        }
        // Asked before, so the restore has to keep the answers up to date.
        listed_in(&fresh.db, &old, &made).await;
        listed_in(&fresh.db, &new, &made).await;
        assert!(pull_into(&fresh, &vault, &new).await > 0);
        for (subject, name) in made.into_iter().zip(["folder", "child", "grandchild"]) {
            let held = fresh.db.get_resource(&subject.as_str().into()).await;
            assert!(held.is_ok(), "{name} is not restored");
        }
        assert_eq!(listed_in(&fresh.db, &new, &made).await, [true; 3]);
        assert_eq!(listed_in(&fresh.db, &old, &made).await, [false; 3]);
    }
}

/// The same, going on from there: an edit and a new item in the folder arrive
/// with one pull, the next finds nothing to download, and neither device has
/// anything to upload that it did not write.
#[tokio::test]
async fn pulls_go_on_after_restoring_a_folder_moved_from_another_drive() {
    let vault = MemoryVaultStore::new();
    let a = Device::new("moved_folder_on_a", 'a').await;
    let (old, new, made) = moved_folder(&a).await;
    let drive = Subject::from(new.as_str());
    let [folder, child, grandchild] = made.each_ref();
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
    let fresh = Device::new("moved_folder_on_fresh", 'f').await;
    fresh.db.setup("alice").await.unwrap();
    hand_over(&a.db, &fresh.db, &[&old]).await;
    listed_in(&fresh.db, &old, &made.each_ref()).await;
    pull_into(&fresh, &vault, &new).await;
    assert_eq!(pull_into(&fresh, &vault, &new).await, 0);

    // An edit below, and a new item there.
    a.rename(child, "renamed").await;
    let added =
        a.db.create_resource(FOLDER, grandchild, "added", None)
            .await
            .unwrap();
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
    let downloads = [
        pull_into(&fresh, &vault, &new).await,
        pull_into(&fresh, &vault, &new).await,
    ];
    assert_eq!(downloads, [1, 0], "nothing is downloaded again");
    assert_eq!(fresh.value(child, crate::urls::NAME).await, "renamed");
    assert_eq!(fresh.value(&added, crate::urls::NAME).await, "added");
    let all = [folder, child, grandchild, &added];
    assert_eq!(listed_in(&fresh.db, &new, &all).await, [true; 4]);
    assert_eq!(listed_in(&fresh.db, &old, &all).await, [false; 4]);

    // Restoring wrote no history of its own, so the two are level. Only the
    // owner's profile goes up, once.
    fresh.backup_with(&drive, &vault, deltas_only()).await;
    assert_eq!(pull_into(&a, &vault, &new).await, 1);
    for device in [&a, &fresh] {
        let uploaded = device.backup_with(&drive, &vault, deltas_only()).await;
        assert!(uploaded.is_none(), "{uploaded:?}");
    }
    let versions = |db: &Db| crate::sync::engine::build_drive_vvs(db, &all_of(&new, &all));
    assert_eq!(versions(&a.db), versions(&fresh.db));

    // The next signed edit puts the right drive in the document, once.
    let mut edited = fresh
        .db
        .get_resource(&grandchild.as_str().into())
        .await
        .unwrap();
    let in_document = |resource: &Resource| {
        let mut from_document = Resource::new(grandchild.clone());
        from_document
            .apply_state_doc(resource.build_state_doc().unwrap())
            .unwrap();
        from_document.get_drive().unwrap().to_string()
    };
    assert_eq!(in_document(&edited), old);
    edited.set_name("edited on fresh").unwrap();
    edited.save_locally(&fresh.db).await.unwrap();
    assert_eq!(in_document(&edited), new);
    assert_eq!(listed_in(&fresh.db, &new, &all).await, [true; 4]);
    fresh.backup_with(&drive, &vault, deltas_only()).await;
    assert_eq!(pull_into(&a, &vault, &new).await, 1);
    assert_eq!(
        a.value(grandchild, crate::urls::NAME).await,
        "edited on fresh"
    );
    assert_eq!(a.value(grandchild, crate::urls::DRIVE_PROP).await, new);
    assert_eq!(pull_into(&a, &vault, &new).await, 0);
    assert!(a.backup_with(&drive, &vault, deltas_only()).await.is_none());
    assert_eq!(versions(&a.db), versions(&fresh.db));
}

fn all_of(drive: &str, subjects: &[&String]) -> std::collections::HashSet<String> {
    let subjects = subjects.iter().map(|s| s.to_string());
    subjects.chain([drive.to_string()]).collect()
}

/// What this device holds in another drive stays there and as it is, whatever
/// the vault of this drive says about it. Going by its parents, not its stamp:
/// the folder's contents are stamped with the drive it was in before.
#[tokio::test]
async fn a_restore_leaves_what_is_held_in_another_drive() {
    let vault = MemoryVaultStore::new();
    let a = Device::new("held_elsewhere_a", 'a').await;
    let (old, new, made) = moved_folder(&a).await;
    let made = made.each_ref();
    let [folder, child, grandchild] = made;
    let both = [&old, &new, folder, child, grandchild];

    // The other device has both drives, from before the move.
    let b = Device::new("held_elsewhere_b", 'b').await;
    move_signed(&a.db, folder, &old).await;
    b.db.setup("alice").await.unwrap();
    hand_over(&a.db, &b.db, &both).await;
    move_signed(&a.db, folder, &new).await;
    a.rename(child, "renamed").await;
    let drive = Subject::from(new.as_str());
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
    assert!(pull_into(&b, &vault, &new).await > 0);
    assert_eq!(b.value(folder, crate::urls::PARENT).await, old);
    assert_eq!(b.value(child, crate::urls::NAME).await, "child");
    assert_eq!(listed_in(&b.db, &old, &made).await, [true; 3]);
    assert_eq!(listed_in(&b.db, &new, &made).await, [false; 3]);

    // The other way round: on this device the folder left the drive of the
    // vault, and the contents still carry that drive's stamp.
    let vault = MemoryVaultStore::new();
    let c = Device::new("held_elsewhere_c", 'c').await;
    c.db.setup("alice").await.unwrap();
    hand_over(&a.db, &c.db, &both).await;
    move_signed(&a.db, folder, &old).await;
    a.db.remove_resource(&grandchild.as_str().into())
        .await
        .unwrap();
    a.rename(child, "renamed again").await;
    let drive = Subject::from(old.as_str());
    a.backup_with(&drive, &vault, deltas_only()).await.unwrap();
    assert_eq!(c.value(child, crate::urls::DRIVE_PROP).await, old);
    assert!(pull_into(&c, &vault, &old).await > 0);
    assert_eq!(c.value(folder, crate::urls::PARENT).await, new);
    assert_eq!(c.value(child, crate::urls::NAME).await, "renamed");
    assert!(c.db.get_resource(&grandchild.as_str().into()).await.is_ok());
}

// Slots (`crate::slot`): devices can make the same resource by themselves.

const SLOT_LIST: &str = crate::urls::RECOMMENDS;

/// `device` makes the slot at `at` (ms) by itself, as `agent`, and puts one
/// item in it. Returns the slot's id.
async fn make_slot(device: &Device, drive: &Subject, agent: &str, at: i64) -> String {
    let list = vec![(SLOT_LIST, crate::Value::ResourceArray(vec![]))];
    let seed = crate::slot::SlotSeed::new(&drive.pure_id(), "tasks", "Tasks", &[FOLDER], list);
    let seed = seed.unwrap();
    let agent_id = format!("atomic:agent:{agent}");
    let doc = seed
        .build_marked_doc(&drive.pure_id(), &agent_id, at)
        .unwrap();
    let id = seed.id().unwrap();
    let store = &device.db;
    store
        .persist_replicated_loro_snapshot(&id, doc.export_snapshot(), None)
        .await
        .unwrap();
    add_to_slot(device, &id, agent).await;
    id
}

async fn add_to_slot(device: &Device, id: &str, item: &str) {
    let doc = resource_on(device, id).await.build_state_doc().unwrap();
    doc.push_to_loro_list(SLOT_LIST, &serde_json::json!(format!("atomic:{item}")))
        .unwrap();
    doc.commit_with_message(&format!("add {item}"));
    device
        .db
        .persist_replicated_loro_snapshot(id, doc.export_snapshot(), None)
        .await
        .unwrap();
}

async fn slot_items(device: &Device, id: &str) -> Vec<String> {
    let mut items = resource_on(device, id).await.get_subjects(SLOT_LIST);
    items.sort();
    items
}

/// Two devices make the same slot before either has seen the other's. Nothing
/// is lost, and everyone agrees on who made it first, whichever lane sorts
/// first.
#[tokio::test]
async fn a_slot_made_on_two_devices_is_one_slot_in_the_vault() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        let vault = MemoryVaultStore::new();
        let name = format!("vault_md_slot_{run}");
        let (a, b, c, drive, _) = three_devices_on_lanes(&name, &vault, lanes).await;
        let now = crate::utils::now();
        let id = make_slot(&a, &drive, "a", now - 1000).await;
        assert_eq!(make_slot(&b, &drive, "b", now - 2000).await, id);
        a.backup(&drive, &vault).await.unwrap();
        b.backup(&drive, &vault).await.unwrap();

        let d = Device::new(&format!("{name}_d"), 'd').await;
        assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
        for device in [&a, &b, &c, &d] {
            assert_eq!(device.pull(&vault).await, 0);
            assert_eq!(slot_items(device, &id).await, ["atomic:a", "atomic:b"]);
            let maker = device.value(&id, crate::urls::CREATED_BY).await;
            assert_eq!(maker, "atomic:agent:b");
            assert_eq!(device.contents(&drive).await, a.contents(&drive).await);
        }
        for device in [&a, &b, &c, &d] {
            assert_eq!(device.backup(&drive, &vault).await, None);
        }
    }
}

/// A checkpoint of the current state alone keeps the history of a slot. The
/// copy another device made by itself could not merge without it.
#[tokio::test]
async fn a_current_state_checkpoint_still_merges_with_another_devices_slot() {
    let vault = MemoryVaultStore::new();
    let (a, b, _c, drive, _) = three_devices("vault_md_slot_shallow", &vault).await;
    let now = crate::utils::now();
    let id = make_slot(&a, &drive, "a", now - 2000).await;
    let policy = CheckpointPolicy {
        max_segments: 0,
        bytes_ratio: 0.0,
        history: HistoryKeep::CurrentStateOnly,
    };
    a.backup_with(&drive, &vault, policy).await.unwrap();
    make_slot(&b, &drive, "b", now - 1000).await;
    assert_eq!(b.pull(&vault).await, 0);
    assert_eq!(slot_items(&b, &id).await, ["atomic:a", "atomic:b"]);

    let d = Device::new("vault_md_slot_shallow_d", 'd').await;
    assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
    assert_eq!(slot_items(&d, &id).await, ["atomic:a"]);
}

/// A deletes the slot. A copy that C made before that without knowing goes as
/// well; one that C made after it, equally without knowing, stays.
#[tokio::test]
async fn a_slot_deletion_goes_by_time_whatever_the_lane_order() {
    for (run, lanes) in LANE_ORDERS.into_iter().enumerate() {
        for later in [false, true] {
            let vault = MemoryVaultStore::new();
            let name = format!("vault_md_slot_gone_{run}_{later}");
            let (a, b, c, drive, _) = three_devices_on_lanes(&name, &vault, lanes).await;
            let now = crate::utils::now();
            let id = make_slot(&a, &drive, "a", now - 5000).await;
            a.backup(&drive, &vault).await.unwrap();
            assert_eq!(b.pull(&vault).await, 0);
            a.db.remove_resource_at(&id.as_str().into(), Some(now - 3000))
                .await
                .unwrap();
            a.backup(&drive, &vault).await.unwrap();
            let at = if later { now - 1000 } else { now - 4000 };
            make_slot(&c, &drive, "c", at).await;
            c.backup(&drive, &vault).await.unwrap();

            let d = Device::new(&format!("{name}_d"), 'd').await;
            assert_eq!(d.restore(&vault).await.objects_unreadable, 0);
            for _ in 0..2 {
                for (who, device) in [("a", &a), ("b", &b), ("c", &c), ("d", &d)] {
                    let case = format!("{who}, later {later}, lanes {lanes:?}");
                    assert_eq!(device.pull(&vault).await, 0, "{case}");
                    let (there, gone, _) = state_of(device, &drive, &id).await;
                    assert_eq!((there, gone), (later, !later), "{case}");
                    if later {
                        let items = slot_items(device, &id).await;
                        assert!(items.contains(&"atomic:c".into()), "{case}: {items:?}");
                    }
                    device.backup(&drive, &vault).await;
                }
            }
            if later {
                // C read the deleted copy after it made its own, so it still
                // has that history. What it does next is read by everyone, and
                // brings all of them to the same content.
                add_to_slot(&c, &id, "again").await;
                c.backup(&drive, &vault).await.unwrap();
                for (who, device) in [("a", &a), ("b", &b), ("d", &d)] {
                    assert_eq!(device.pull(&vault).await, 0, "{who}, {lanes:?}");
                    let items = slot_items(device, &id).await;
                    assert_eq!(items, slot_items(&c, &id).await, "{who}, {lanes:?}");
                    assert!(items.contains(&"atomic:again".into()), "{items:?}");
                }
            }
        }
    }
}

/// The key logs of who may use the drive go along with a backup, each version
/// once, and a restore keeps the longest.
#[tokio::test]
async fn a_backup_carries_the_key_logs_of_the_drive() {
    use crate::agent_log::{current_key, make::Owner};

    let vault = MemoryVaultStore::new();
    let a = Device::new("vault_md_agent_logs_a", 'a').await;
    let (agent, drive) = a.db.setup("alice").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    let alice = Owner::of(agent);
    a.db.set_accept_agent_logs(true);
    a.db.merge_agent_log(&alice.log(1), true).unwrap();
    // Of somebody who has nothing to do with this drive.
    let other = Owner::new();
    a.db.merge_agent_log(&other.log(1), true).unwrap();

    let first = a.checkpoint(&drive, &vault).await;
    let carried = open_pack(&vault, &first.object_key).agent_logs;
    assert_eq!(carried, [alice.log(1)]);

    let b = Device::new("vault_md_agent_logs_b", 'b').await;
    b.db.set_accept_agent_logs(true);
    b.restore(&vault).await;
    assert_eq!(
        current_key(&b.db, &alice.id()).unwrap(),
        alice.keys(1).ed25519.verifying_key().to_bytes()
    );

    // Only a log that grew is news. The logs are larger than this small drive:
    // no checkpoint because of that.
    let no_checkpoint = CheckpointPolicy {
        max_segments: u32::MAX,
        bytes_ratio: f64::MAX,
        history: HistoryKeep::Full,
    };
    let backup = || a.backup_with(&drive, &vault, no_checkpoint);
    assert!(backup().await.is_none());
    a.db.merge_agent_log(&alice.log(2), false).unwrap();
    let delta = backup().await.expect("the log grew");
    let carried = open_pack(&vault, &delta.object_key).agent_logs;
    assert_eq!(carried, [alice.log(2)]);
    assert!(backup().await.is_none());

    // A device that is further keeps what it has.
    let c = Device::new("vault_md_agent_logs_c", 'c').await;
    c.db.set_accept_agent_logs(true);
    c.db.merge_agent_log(&alice.log(3), true).unwrap();
    c.restore(&vault).await;
    assert_eq!(
        current_key(&c.db, &alice.id()).unwrap(),
        alice.keys(3).ed25519.verifying_key().to_bytes()
    );

    // Off: nothing is taken, and the rest restores all the same.
    let d = Device::new("vault_md_agent_logs_d", 'd').await;
    d.restore(&vault).await;
    assert!(d.db.has_stored_resource(&drive));
    assert_eq!(d.db.agent_log(&alice.id()).unwrap(), None);
}

/// Whoever can write to a vault has the public log, and can change a byte of a
/// signature in a copy.
#[tokio::test]
async fn a_forged_copy_does_not_keep_the_real_key_log_out_of_the_vault() {
    use crate::agent_log::{current_key, make::Owner};
    let vault = MemoryVaultStore::new();
    let a = Device::new("key_log_forged_a", 'a').await;
    let (agent, drive) = a.db.setup("alice").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    let alice = Owner::of(agent);
    a.db.set_accept_agent_logs(true);
    a.checkpoint(&drive, &vault).await;

    a.db.merge_agent_log(&alice.log(1), true).unwrap();
    let mut forged = alice.log(1);
    *forged.last_mut().unwrap() ^= 1;
    let mut pack = super::pack::Pack::new(vec![], vec![]);
    pack.agent_logs = vec![forged];
    put_pack(&vault, &lane('c'), 1, pack);
    a.restore(&vault).await;
    let no_checkpoint = CheckpointPolicy {
        max_segments: u32::MAX,
        bytes_ratio: f64::MAX,
        history: HistoryKeep::Full,
    };
    let shipped = a.backup_with(&drive, &vault, no_checkpoint).await;
    assert!(shipped.is_some(), "the real log is not in the vault yet");
    let b = Device::new("key_log_forged_b", 'b').await;
    b.db.set_accept_agent_logs(true);
    b.restore(&vault).await;
    assert_ne!(current_key(&b.db, &alice.id()).unwrap(), alice.id());
}

/// A device that takes no key logs yet reads them once it does, and does not say
/// before that time that the object with the log can go.
#[tokio::test]
async fn a_key_log_that_was_read_while_switched_off_is_read_again() {
    use crate::agent_log::{current_key, make::Owner};
    let vault = MemoryVaultStore::new();
    let a = Device::new("key_log_later_a", 'a').await;
    let (agent, drive) = a.db.setup("alice").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    let alice = Owner::of(agent);
    a.db.set_accept_agent_logs(true);
    a.db.merge_agent_log(&alice.log(1), true).unwrap();
    a.checkpoint(&drive, &vault).await;

    let b = Device::new("key_log_later_b", 'b').await;
    b.restore(&vault).await;
    assert!(b.db.has_stored_resource(&drive));
    let second = b.checkpoint(&drive, &vault).await;
    assert!(second.contains.is_empty() && second.coverage.is_empty());
    assert!(open_pack(&vault, &second.object_key).agent_logs.is_empty());

    // The first checkpoint is still there, because the second claimed nothing.
    b.db.set_accept_agent_logs(true);
    b.pull_catching_up(&vault, &[1]).await;
    assert_ne!(current_key(&b.db, &alice.id()).unwrap(), alice.id());
}

/// The checkpoint of a device that knows no key logs takes the place of one that
/// had them.
#[tokio::test]
async fn a_key_log_goes_back_in_the_vault_after_a_checkpoint_without_it() {
    use crate::agent_log::make::Owner;
    let vault = MemoryVaultStore::new();
    let a = Device::new("key_log_dropped_a", 'a').await;
    let (agent, drive) = a.db.setup("alice").await.unwrap();
    let drive = Subject::from_raw(&drive, None);
    let alice = Owner::of(agent);
    a.db.set_accept_agent_logs(true);
    a.db.merge_agent_log(&alice.log(1), true).unwrap();
    a.checkpoint(&drive, &vault).await;
    let b = Device::new("key_log_dropped_b", 'b').await;
    b.restore(&vault).await;
    b.checkpoint(&drive, &vault).await;

    a.pull(&vault).await;
    let again = a.backup(&drive, &vault).await.expect("the log goes again");
    let carried = open_pack(&vault, &again.object_key).agent_logs;
    assert_eq!(carried, vec![alice.log(1)]);
}
