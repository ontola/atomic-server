//! Every test uses databases of its own and a real folder. A restore gets
//! nothing but that folder and the agent's secret.

use super::*;
use crate::host::test_support::Device;
use crate::values::SubResource;
use crate::Value;

thread_local! {
    /// What fits in an object, instead of the real gigabyte.
    pub(super) static SPLIT: std::cell::Cell<Option<ObjectSplit>> = const { std::cell::Cell::new(None) };
    /// How often a pass prepared the history of a drive.
    pub(super) static PREPARED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

const NOTHING_FITS: ObjectSplit = ObjectSplit {
    max_object_bytes: 100,
    part_bytes: 1,
    max_parts: 1,
};

const FILE: &[u8] = b"the contents of a drawing";

struct Setup {
    device: Device,
    /// The agent's private drive, and one more.
    drives: [String; 2],
    dir: tempfile::TempDir,
}

impl std::ops::Deref for Setup {
    type Target = Db;
    fn deref(&self) -> &Db {
        &self.device.store
    }
}

impl Setup {
    async fn new() -> Self {
        let device = Device::new().await;
        let other = device.store.create_drive("Work").await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        set_folder(&device.store, Some(dir.path())).unwrap();
        Self {
            drives: [device.drive.clone(), other],
            device,
            dir,
        }
    }

    fn root(&self) -> PathBuf {
        self.dir.path().join(FOLDER_NAME)
    }

    async fn back_up(&self) -> Vec<DriveReport> {
        let state = run(self, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
        assert_eq!(state, FolderState::Ready);
        self.reports().await
    }

    /// A pass that has to come out complete. Returns the bytes it wrote.
    async fn back_up_all(&self) -> u64 {
        let reports = self.back_up().await;
        for report in &reports {
            assert!(report.is_complete(), "{report:?}");
        }
        reports.iter().map(|report| report.written).sum()
    }

    /// In the order of `drives`.
    async fn reports(&self) -> Vec<DriveReport> {
        let status = status(self).await.unwrap();
        self.drives
            .iter()
            .map(|drive| {
                let found = status.drives.iter().find(|d| same_drive(&d.subject, drive));
                found.unwrap().report.clone()
            })
            .collect()
    }

    /// Where the folder keeps `drive`.
    fn vault(&self, drive: &str) -> PathBuf {
        let proof = vault_proof(&self.get_default_agent().unwrap()).unwrap();
        let found = manifests(self, &self.root(), &proof).unwrap();
        let manifest = found
            .open
            .iter()
            .find(|m| same_drive(&m.info.subject, drive))
            .unwrap();
        self.root().join(drive_prefix(&manifest.pseudonym))
    }

    async fn restored(&self) -> Db {
        let (store, restored) = restore_elsewhere(self, self.dir.path()).await;
        for drive in &restored {
            assert_eq!(drive.problems, [], "{drive:?}");
        }
        store
    }
}

/// Another device of the same person, with nothing on it.
async fn second_device(of: &Db) -> Db {
    let secret = of.get_default_agent().unwrap().build_secret().unwrap();
    let store = Db::init_redb(None).await.unwrap();
    store.load_agent_from_secret(&secret).await.unwrap();
    store
}

async fn restore_elsewhere(of: &Db, dir: &Path) -> (Db, Vec<Restored>) {
    let store = second_device(of).await;
    let restored = restore(&store, dir, None, &|_, _, _| {}).await.unwrap();
    (store, restored)
}

async fn note(store: &Db, parent: &str, name: &str) -> String {
    store
        .create_resource(urls::FOLDER, parent, name, None)
        .await
        .unwrap()
}

async fn rename(store: &Db, subject: &str, name: &str) {
    let mut resource = store.get_resource(&subject.into()).await.unwrap();
    resource
        .set_unsafe(urls::NAME.into(), Value::String(name.into()))
        .unwrap();
    resource.save_locally(store).await.unwrap();
}

fn name_of(store: &Db, subject: &str) -> Option<String> {
    let resource = store.get_resource_shallow(&subject.into()).ok()?;
    resource.get(urls::NAME).ok().map(|v| v.to_string())
}

/// A File of these blobs, as an upload makes it (one) or the virtual drive
/// (more: then the whole is stored nowhere). Returns the hash of the whole.
async fn file(store: &Db, parent: &str, name: &str, chunks: &[&[u8]]) -> String {
    for chunk in chunks {
        let hash = blake3::hash(chunk);
        store.put_blob(hash.as_bytes(), chunk).await.unwrap();
    }
    let hex = blake3::hash(&chunks.concat()).to_hex().to_string();
    let blob = |hex: &str| identifiers::blob_subject(hex);
    let mut props = vec![
        (urls::INTERNAL_ID, Value::String(hex.clone())),
        (urls::BLOB, Value::AtomicUrl(blob(&hex).into())),
    ];
    if chunks.len() > 1 {
        let refs = chunks
            .iter()
            .map(|chunk| SubResource::from(blob(&blake3::hash(chunk).to_hex())));
        props.push((urls::CHUNKS, Value::ResourceArray(refs.collect())));
    }
    store
        .create_resource(urls::FILE, parent, name, Some(props))
        .await
        .unwrap();
    hex
}

async fn blob(store: &Db, bytes: &[u8]) -> Option<Vec<u8>> {
    store
        .get_blob(blake3::hash(bytes).as_bytes())
        .await
        .unwrap()
}

/// Every property of everything in the drive.
async fn contents_of(store: &Db, drive: &str) -> BTreeMap<String, BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    for subject in crate::sync::engine::collect_drive_subjects(store, &drive.into()).await {
        let resource = store.get_resource(&subject.as_str().into()).await.unwrap();
        let values = resource
            .get_propvals()
            .iter()
            .map(|(property, value)| (property.clone(), value.to_string()))
            .collect();
        out.insert(subject, values);
    }
    out
}

fn files_in(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut todo = vec![dir.to_path_buf()];
    while let Some(dir) = todo.pop() {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                todo.push(path);
            } else {
                out.insert(path.clone(), std::fs::read(&path).unwrap());
            }
        }
    }
    out
}

/// Make the folder exactly `files` again.
fn put_back(dir: &Path, files: &BTreeMap<PathBuf, Vec<u8>>) {
    std::fs::remove_dir_all(dir).unwrap();
    std::fs::create_dir_all(dir).unwrap();
    for (path, bytes) in files {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }
}

fn names_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

fn segments(vault: &Path) -> usize {
    let lanes = vault.join("lanes");
    names_in(&lanes)
        .iter()
        .map(|lane| names_in(&lanes.join(lane)).len())
        .sum()
}

/// A pass writes a new checkpoint after this many segments.
fn segments_per_checkpoint() -> usize {
    CheckpointPolicy::default().max_segments as usize
}

#[tokio::test]
async fn the_folder_and_the_secret_bring_two_drives_back() {
    let setup = Setup::new().await;
    let [home, work] = &setup.drives;
    let mut parent = home.clone();
    for depth in 0..4 {
        parent = note(&setup, &parent, &format!("Folder {depth}")).await;
    }
    rename(&setup, &parent, "Renamed").await;
    file(&setup, &parent, "drawing.pdf", &[FILE]).await;
    file(&setup, &parent, "empty.txt", &[b""]).await;
    let chunks: [&[u8]; 3] = [b"first chunk ", b"second chunk ", b"third chunk"];
    file(&setup, work, "movie.mp4", &chunks).await;
    assert_eq!(blob(&setup, &chunks.concat()).await, None);
    assert!(setup.back_up_all().await > 0);

    let fresh = setup.restored().await;
    for drive in &setup.drives {
        let before = contents_of(&setup, drive).await;
        assert!(before.len() > 1);
        let after = contents_of(&fresh, drive).await;
        assert!(before.keys().eq(after.keys()));
        for (subject, values) in &before {
            for (property, value) in values {
                if property == urls::LORO_UPDATE {
                    // Encoded anew; its versions are compared below.
                    continue;
                }
                assert_eq!(after[subject].get(property), Some(value), "{property}");
            }
        }
    }
    for drive in &setup.drives {
        let of = Subject::from(drive.as_str());
        let subjects = crate::sync::engine::collect_drive_subjects(&setup, &of).await;
        for subject in subjects {
            let version = |store: &Db| {
                let key = Subject::from(subject.as_str()).pure_id();
                let bytes = store.kv.get(Tree::LoroSnapshots, key.as_bytes()).unwrap();
                let doc = loro::LoroDoc::new();
                doc.import(&bytes.unwrap()).unwrap();
                doc.oplog_vv()
            };
            // The list of drives is edited by the restore.
            if subject != setup.drives[0] {
                assert_eq!(version(&fresh), version(&setup), "{subject}");
            }
        }
    }
    assert_eq!(blob(&fresh, b"").await.as_deref(), Some(b"".as_slice()));
    for bytes in chunks.iter().chain([&FILE]) {
        assert_eq!(blob(&fresh, bytes).await.as_deref(), Some(*bytes));
    }
    let listed = fresh.list_drives().await.unwrap();
    for drive in &setup.drives {
        assert!(listed.iter().any(|d| same_drive(&d.subject, drive)));
    }

    // And goes on from there, in the same folder.
    set_folder(&fresh, Some(setup.dir.path())).unwrap();
    let state = run(&fresh, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
    assert_eq!(state, FolderState::Ready);
    for drive in &setup.drives {
        assert_eq!(names_in(&setup.vault(drive).join("checkpoints")).len(), 1);
    }
}

/// The app makes a private drive with a list of its own at sign-in. Loro keeps
/// one of two lists, and which one depends on the random peer ids.
#[tokio::test]
async fn a_list_made_at_sign_in_does_not_replace_the_one_in_the_backup() {
    let setup = Setup::new().await;
    let home = &setup.drives[0];
    let elsewhere = "atomic:a-drive-on-another-computer";
    setup.list_drive_in_home(elsewhere).await.unwrap();
    setup.back_up().await;

    for _ in 0..6 {
        let fresh = second_device(&setup).await;
        fresh.ensure_private_drive().await.unwrap();
        fresh.mark_private_drive_synced(home).unwrap();
        fresh.list_drive_in_home("atomic:made-here").await.unwrap();
        for _ in 0..2 {
            restore(&fresh, setup.dir.path(), None, &|_, _, _| {})
                .await
                .unwrap();
            let home = fresh.get_resource(&home.as_str().into()).await.unwrap();
            let mut listed = home.get(urls::DRIVES).unwrap().to_subjects(None).unwrap();
            listed.sort();
            let mut expected = [elsewhere, "atomic:made-here", &setup.drives[1]];
            expected.sort();
            assert_eq!(listed, expected);
        }
    }

    // A drive that was taken off the list since the backup stays off it.
    let mut list = setup.get_resource(&home.as_str().into()).await.unwrap();
    let kept = Value::ResourceArray(vec![setup.drives[1].as_str().into()]);
    list.set_unsafe(urls::DRIVES.into(), kept).unwrap();
    list.save_locally(&*setup).await.unwrap();
    restore(&setup, setup.dir.path(), None, &|_, _, _| {})
        .await
        .unwrap();
    let list = setup.get_resource(&home.as_str().into()).await.unwrap();
    let listed = list.get(urls::DRIVES).unwrap().to_subjects(None).unwrap();
    assert_eq!(listed, [setup.drives[1].clone()]);
}

#[tokio::test]
async fn nothing_readable_is_in_the_folder() {
    let setup = Setup::new().await;
    note(&setup, &setup.drives[1], "Resignation letter").await;
    file(&setup, &setup.drives[1], "drawing.pdf", &[FILE]).await;
    setup.back_up_all().await;

    let pure = Subject::from(setup.drives[1].as_str()).pure_id();
    let id = pure.rsplit(':').next().unwrap();
    for (path, bytes) in files_in(setup.dir.path()) {
        for secret in [b"Resignation".as_slice(), b"Work", FILE, id.as_bytes()] {
            assert!(
                !bytes.windows(secret.len()).any(|part| part == secret),
                "{} in {}",
                String::from_utf8_lossy(secret),
                path.display()
            );
        }
        assert!(!path.to_string_lossy().contains(id));
    }
}

#[tokio::test]
async fn a_pass_without_changes_writes_nothing_and_an_edit_only_itself() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let mut notes = Vec::new();
    for n in 0..40 {
        notes.push(note(&setup, work, &format!("Note {n}")).await);
    }
    file(&setup, work, "drawing.pdf", &[&vec![7; 300_000]]).await;
    let first = setup.back_up_all().await;
    let before = files_in(setup.dir.path());

    assert_eq!(setup.back_up_all().await, 0);
    assert_eq!(files_in(setup.dir.path()), before);

    rename(&setup, &notes[3], "Changed").await;
    let edit = setup.back_up_all().await;
    assert!(edit > 0 && edit < 10_000, "{edit} of {first}");
    let after = files_in(setup.dir.path());
    assert_eq!(after.len(), before.len() + 1);
    assert!(before.iter().all(|(path, bytes)| after[path] == *bytes));

    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &notes[3]).as_deref(), Some("Changed"));
}

#[tokio::test]
async fn what_was_deleted_stays_deleted() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let gone = note(&setup, work, "Deleted later").await;
    let kept = note(&setup, work, "Kept").await;
    setup.back_up_all().await;
    setup.remove_resource(&gone.as_str().into()).await.unwrap();
    setup.back_up_all().await;

    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &gone), None);
    assert_eq!(name_of(&fresh, &kept).as_deref(), Some("Kept"));
    // Nor does a pass bring it back to the device that deleted it.
    assert_eq!(name_of(&setup, &gone), None);
}

#[tokio::test]
async fn an_emptied_folder_is_filled_again() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let old = note(&setup, work, "Before").await;
    file(&setup, work, "drawing.pdf", &[FILE]).await;
    setup.back_up_all().await;

    put_back(&setup.root(), &BTreeMap::new());
    let new = note(&setup, work, "After").await;
    setup.back_up_all().await;

    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &old).as_deref(), Some("Before"));
    assert_eq!(name_of(&fresh, &new).as_deref(), Some("After"));
    assert_eq!(blob(&fresh, FILE).await.as_deref(), Some(FILE));
}

/// The history goes and the manifest stays, which leaves this device with a
/// record of a vault that is no longer there.
#[tokio::test]
async fn a_folder_without_its_history_gets_all_of_it_again() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let old = note(&setup, work, "Before").await;
    setup.back_up_all().await;
    let vault = setup.vault(work);
    std::fs::remove_dir_all(vault.join("checkpoints")).unwrap();
    let new = note(&setup, work, "After").await;
    setup.back_up_all().await;

    assert_eq!(setup.vault(work), vault);
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &old).as_deref(), Some("Before"));
    assert_eq!(name_of(&fresh, &new).as_deref(), Some("After"));
}

#[tokio::test]
async fn an_older_copy_of_the_folder_is_brought_up_to_date() {
    // Whether the passes the copy lacks wrote segments or a checkpoint.
    for lost_a_checkpoint in [false, true] {
        let setup = Setup::new().await;
        let work = &setup.drives[1];
        let first = note(&setup, work, "First").await;
        let gone = note(&setup, work, "Deleted later").await;
        setup.back_up_all().await;
        rename(&setup, &first, "Second").await;
        setup.back_up_all().await;
        let copy = files_in(&setup.root());

        setup.remove_resource(&gone.as_str().into()).await.unwrap();
        let lost = note(&setup, work, "In what the copy lacks").await;
        if lost_a_checkpoint {
            // Makes the next object a checkpoint: no segment number tells.
            let vault = setup.vault(work);
            let pseudonym = vault.file_name().unwrap().to_str().unwrap();
            let lane = OwnLane::read(&setup, pseudonym).unwrap().lane;
            let mut state = read_lane_state(&setup, pseudonym, &lane);
            state.segments_since_checkpoint = segments_per_checkpoint() as u32;
            crate::vault::sync::write_lane_state(&setup, pseudonym, &lane, &state);
        }
        setup.back_up_all().await;
        let checkpoints = setup.vault(work).join("checkpoints");
        assert_eq!(
            names_in(&checkpoints).len(),
            1 + usize::from(lost_a_checkpoint)
        );
        put_back(&setup.root(), &copy);

        let new = note(&setup, work, "After").await;
        setup.back_up_all().await;
        assert_eq!(names_in(&checkpoints).len(), 2, "a whole new checkpoint");
        assert_eq!(name_of(&setup, &gone), None);

        let fresh = setup.restored().await;
        for (subject, name) in [
            (&first, Some("Second")),
            (&lost, Some("In what the copy lacks")),
            (&new, Some("After")),
            (&gone, None),
        ] {
            assert_eq!(
                name_of(&fresh, subject).as_deref(),
                name,
                "lost a checkpoint: {lost_a_checkpoint}"
            );
        }
        assert_eq!(setup.back_up_all().await, 0, "and quiet after that");
    }
}

/// Two disks that started as copies of each other, used in turn. Both end up
/// with objects of the same name that are not the same.
#[tokio::test]
async fn two_copies_of_a_folder_in_turn() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    setup.back_up_all().await;
    let mut disks = [files_in(&setup.root()), files_in(&setup.root())];
    let mut notes = Vec::new();

    for turn in 0..6 {
        put_back(&setup.root(), &disks[turn % 2]);
        notes.push(note(&setup, work, &format!("Turn {turn}")).await);
        setup.back_up_all().await;
        let fresh = setup.restored().await;
        for (n, subject) in notes.iter().enumerate() {
            let name = format!("Turn {n}");
            assert_eq!(name_of(&fresh, subject), Some(name), "after turn {turn}");
        }
        disks[turn % 2] = files_in(&setup.root());
    }
}

/// The disk goes while an object is written: under its own name there is
/// nothing, or there is an object this device was never told is there.
#[tokio::test]
async fn a_pass_that_was_cut_short_leaves_the_backup_before_it() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    setup.back_up_all().await;
    let vault = setup.vault(work);
    let before = files_in(&setup.root());

    // Nothing can be added where the segments go.
    std::fs::write(vault.join("lanes"), b"").unwrap();
    rename(&setup, &subject, "Second").await;
    let report = setup.back_up().await.remove(1);
    assert!(matches!(report.problems[..], [Problem::Failed { .. }]));
    assert!(
        report.last_backup.is_some(),
        "still says when it last worked"
    );
    std::fs::remove_file(vault.join("lanes")).unwrap();
    std::fs::write(
        vault.join("checkpoints/.unfinished-1-ckpt-000002.loro"),
        b"x",
    )
    .unwrap();
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &subject).as_deref(), Some("First"));

    setup.back_up_all().await;
    assert!(before.keys().all(|path| path.exists()));
    assert_eq!(names_in(&vault.join("checkpoints")), ["ckpt-000001.loro"]);
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &subject).as_deref(), Some("Second"));
}

/// The app is killed between storing an object and writing down that it did.
#[tokio::test]
async fn an_object_nobody_noted_does_no_harm() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    setup.back_up_all().await;
    rename(&setup, &subject, "Second").await;

    let agent = setup.get_default_agent().unwrap();
    let proof = vault_proof(&agent).unwrap();
    let root = setup.root();
    let mut found = manifests(&setup, &root, &proof).unwrap();
    let vault = Vault::for_drive(&setup, &root, &mut found.open, work, &proof).unwrap();
    let own = OwnLane::read(&setup, &vault.pseudonym).unwrap();
    export_vault_segment_split(
        &setup,
        &vault.drive,
        &vault.key,
        &vault.objects,
        &vault.pseudonym,
        &own.lane,
        own.segment + 1,
        2,
        true,
        &BTreeMap::new(),
        CheckpointPolicy::default(),
        ObjectSplit::hosted(MAX_PARTS),
    )
    .await
    .unwrap()
    .unwrap();

    rename(&setup, &subject, "Third").await;
    setup.back_up_all().await;
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &subject).as_deref(), Some("Third"));
}

#[tokio::test]
async fn another_secret_opens_nothing_and_says_why() {
    let setup = Setup::new().await;
    setup.back_up_all().await;
    let other = Device::new().await.store;

    let found = contents(&other, setup.dir.path()).unwrap();
    assert_eq!((found.drives.len(), found.other_identity), (0, 2));
    let refused = restore(&other, setup.dir.path(), None, &|_, _, _| {}).await;
    assert!(refused.unwrap_err().message.contains("another secret"));
    assert!(!holds(&other, &setup.drives[1]));

    // Sharing the folder: each their own, side by side.
    let theirs = other.create_drive("Theirs").await.unwrap();
    set_folder(&other, Some(setup.dir.path())).unwrap();
    run(&other, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
    assert!(!holds(&setup.restored().await, &theirs));
    let (fresh, _) = restore_elsewhere(&other, setup.dir.path()).await;
    assert!(holds(&fresh, &theirs));
}

#[tokio::test]
async fn a_folder_without_a_backup_says_so() {
    let device = Device::new().await;
    let dir = tempfile::tempdir().unwrap();
    // Another program's.
    std::fs::create_dir(dir.path().join("vault")).unwrap();
    assert_eq!(contents(&device.store, dir.path()).unwrap().folder, None);
    let refused = restore(&device.store, dir.path(), None, &|_, _, _| {}).await;
    assert!(refused.unwrap_err().message.contains("no Atomic backup"));
}

#[tokio::test]
async fn pruning_leaves_a_backup_that_restores() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    let gone = note(&setup, work, "Deleted later").await;
    let kept_file: &[u8] = b"a file that stays";
    file(&setup, work, "stays.txt", &[kept_file]).await;
    let old = file(&setup, work, "drawing.pdf", &[FILE]).await;
    setup.back_up_all().await;
    let vault = setup.vault(work);
    let query = crate::storelike::Query::new_prop_val(urls::INTERNAL_ID, &old);
    let found = setup.query(&query).await.unwrap().subjects;
    setup.remove_resource(&found[0]).await.unwrap();
    setup.remove_resource(&gone.as_str().into()).await.unwrap();
    assert_eq!(names_in(&vault.join("blobs")).len(), 2);

    let (mut most_segments, mut edits) = (0, 0);
    while !vault.join("checkpoints/ckpt-000004.loro").exists() {
        edits += 1;
        rename(&setup, &subject, &format!("Edit {edits}")).await;
        setup.back_up_all().await;
        most_segments = most_segments.max(segments(&vault));
        // The previous checkpoint may still be restored, and it has the file.
        if vault.join("checkpoints/ckpt-000001.loro").exists() {
            assert_eq!(names_in(&vault.join("blobs")).len(), 2);
        }
        assert!(edits < 500);
    }
    assert_eq!(
        names_in(&vault.join("checkpoints")),
        ["ckpt-000003.loro", "ckpt-000004.loro"]
    );
    assert!(most_segments <= 2 * segments_per_checkpoint() + 2);
    assert!(segments(&vault) < edits);
    assert_eq!(names_in(&vault.join("blobs")).len(), 1);

    let newest = Some(format!("Edit {edits}"));
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &subject), newest);
    assert_eq!(name_of(&fresh, &gone), None);
    assert_eq!(blob(&fresh, kept_file).await.as_deref(), Some(kept_file));
    assert_eq!(setup.back_up_all().await, 0);

    // The checkpoint before it is a backup too, up to what only the damaged
    // one had: the edit it was made with.
    std::fs::write(vault.join("checkpoints/ckpt-000004.loro"), b"damaged").unwrap();
    let (fresh, restored) = restore_elsewhere(&setup, setup.dir.path()).await;
    let work_drive = restored.iter().find(|d| same_drive(&d.subject, work));
    assert_eq!(
        work_drive.unwrap().problems,
        [Problem::Unreadable { count: 1 }]
    );
    assert_eq!(
        name_of(&fresh, &subject),
        Some(format!("Edit {}", edits - 1))
    );

    // The next pass notices, and mends it.
    setup.back_up_all().await;
    assert_eq!(name_of(&setup.restored().await, &subject), newest);
}

#[tokio::test]
async fn an_object_that_no_longer_opens_is_replaced() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    setup.back_up_all().await;
    let checkpoint = setup.vault(work).join("checkpoints/ckpt-000001.loro");
    // Same size, so only its bytes tell.
    let mut bytes = std::fs::read(&checkpoint).unwrap();
    bytes[10] ^= 1;
    std::fs::write(&checkpoint, bytes).unwrap();

    setup.back_up_all().await;
    assert!(setup.root().join("damaged").exists());
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &subject).as_deref(), Some("First"));
    assert_eq!(setup.back_up_all().await, 0);
}

#[tokio::test]
async fn a_file_that_is_nowhere_is_reported() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    file(&setup, work, "here.txt", &[b"here"]).await;
    let hash = file(&setup, work, "gone.txt", &[FILE]).await;
    file(&setup, work, "partly.mp4", &[b"one", b"two"]).await;
    // Its bytes are only at an address, or it is from before files were blobs.
    let link = Value::String("https://example.com/linked.pdf".into());
    let props = Some(vec![(urls::DOWNLOAD_URL, link)]);
    let linked = setup
        .create_resource(urls::FILE, work, "linked.pdf", props)
        .await
        .unwrap();
    let forget = |hash: blake3::Hash| setup.kv.remove(Tree::Blobs, hash.as_bytes()).unwrap();
    forget(blake3::Hash::from_hex(&hash).unwrap());
    forget(blake3::hash(b"two"));

    let report = setup.back_up().await.remove(1);
    assert!(!report.is_complete());
    let missing = Problem::FilesMissing {
        count: 3,
        names: ["gone.txt", "linked.pdf", "partly.mp4"]
            .map(String::from)
            .into(),
    };
    assert_eq!(report.problems, std::slice::from_ref(&missing));
    let (_, restored) = restore_elsewhere(&setup, setup.dir.path()).await;
    let found = restored.iter().find(|d| same_drive(&d.subject, work));
    assert_eq!(found.unwrap().problems, [missing]);

    // Complete once the bytes turn up.
    setup
        .remove_resource(&linked.as_str().into())
        .await
        .unwrap();
    for bytes in [FILE, b"two"] {
        let hash = blake3::hash(bytes);
        setup.put_blob(hash.as_bytes(), bytes).await.unwrap();
    }
    setup.back_up_all().await;
    assert_eq!(
        blob(&setup.restored().await, b"two").await.as_deref(),
        Some(b"two".as_slice())
    );
}

async fn forget(store: &Db, bytes: &[u8]) {
    let hash = blake3::hash(bytes);
    store.kv.remove(Tree::Blobs, hash.as_bytes()).unwrap();
}

/// Edit until the folder no longer needs what is unused now.
async fn prune(setup: &Setup, subject: &str) {
    let vault = setup.vault(&setup.drives[1]);
    let checkpoints = || names_in(&vault.join("checkpoints"));
    let last = checkpoints().last().cloned();
    for edit in 0.. {
        assert!(edit < 500);
        rename(setup, subject, &format!("Edit {edit}")).await;
        setup.back_up_all().await;
        // Past the newest checkpoint of now, and the one that notices.
        if checkpoints().len() > 1 && checkpoints().iter().all(|n| Some(n) > last.as_ref()) {
            return;
        }
    }
}

/// A restore writes a file in chunks as one blob when the backup has that.
#[tokio::test]
async fn a_file_in_chunks_that_is_here_as_a_whole_is_backed_up_and_restored() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    let chunks: [&[u8]; 2] = [b"first chunk ", b"second chunk"];
    let whole = chunks.concat();
    file(&setup, work, "movie.mp4", &chunks).await;
    setup
        .put_blob(blake3::hash(&whole).as_bytes(), &whole)
        .await
        .unwrap();
    // One chunk is not enough.
    forget(&setup, chunks[1]).await;
    assert!(setup.back_up_all().await > 0);
    assert_eq!(setup.back_up_all().await, 0);

    let (fresh, restored) = restore_elsewhere(&setup, setup.dir.path()).await;
    let of_work = restored.iter().find(|d| same_drive(&d.subject, work));
    assert_eq!(of_work.unwrap().problems, []);
    assert_eq!(of_work.unwrap().files, 1);
    assert_eq!(blob(&fresh, &whole).await, Some(whole.clone()));

    // The folder has the only copy that is left, and keeps it.
    forget(&setup, &whole).await;
    prune(&setup, &subject).await;
    let blobs = setup.vault(work).join("blobs");
    assert_eq!(names_in(&blobs).len(), 1);
    assert_eq!(blob(&setup.restored().await, &whole).await, Some(whole));

    // The same bytes in chunks add nothing.
    for chunk in chunks {
        let hash = blake3::hash(chunk);
        setup.put_blob(hash.as_bytes(), chunk).await.unwrap();
    }
    setup.back_up_all().await;
    assert_eq!(names_in(&blobs).len(), 1);
}

#[tokio::test]
async fn an_edit_moves_a_file_in_the_folder_from_a_whole_to_chunks() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    let old: &[u8] = b"first chunk second chunk";
    let hash = file(&setup, work, "movie.mp4", &[old]).await;
    setup.back_up_all().await;
    let blobs = setup.vault(work).join("blobs");
    assert_eq!(names_in(&blobs).len(), 1);

    // What the virtual drive does with an edit: other bytes, now in chunks.
    let chunks: [&[u8]; 2] = [b"first chunk ", b"other chunk"];
    let query = crate::storelike::Query::new_prop_val(urls::INTERNAL_ID, &hash);
    let found = setup.query(&query).await.unwrap().subjects.remove(0);
    let made = file(&setup, &setup.drives[0], "example", &chunks).await;
    let query = crate::storelike::Query::new_prop_val(urls::INTERNAL_ID, &made);
    let example = setup.query(&query).await.unwrap().subjects.remove(0);
    let example = setup.get_resource(&example).await.unwrap();
    let mut edited = setup.get_resource(&found).await.unwrap();
    for property in [urls::INTERNAL_ID, urls::BLOB, urls::CHUNKS] {
        let value = example.get(property).unwrap().clone();
        edited.set_unsafe(property.into(), value).unwrap();
    }
    let link = Value::String("https://example.com/movie.mp4".into());
    edited.set_unsafe(urls::DOWNLOAD_URL.into(), link).unwrap();
    edited.save_locally(&*setup).await.unwrap();
    setup.back_up_all().await;
    // The backup before the edit can still be restored.
    assert_eq!(names_in(&blobs).len(), 3);
    for chunk in chunks {
        assert_eq!(
            blob(&setup.restored().await, chunk).await.as_deref(),
            Some(chunk)
        );
    }

    prune(&setup, &subject).await;
    assert_eq!(names_in(&blobs).len(), 2, "the old whole is gone");
    let fresh = setup.restored().await;
    for chunk in chunks {
        assert_eq!(blob(&fresh, chunk).await.as_deref(), Some(chunk));
    }
}

/// Two resources with the same bytes, and only one says that they are cut.
#[tokio::test]
async fn the_same_bytes_as_a_whole_and_in_chunks_are_told_apart() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let chunks: [&[u8]; 2] = [b"first chunk ", b"second chunk"];
    let whole = chunks.concat();
    file(&setup, work, "whole.mp4", &[&whole]).await;
    file(&setup, work, "cut.mp4", &chunks).await;
    forget(&setup, &whole).await;

    let missing = Problem::FilesMissing {
        count: 1,
        names: vec!["whole.mp4".into()],
    };
    let report = setup.back_up().await.remove(1);
    assert_eq!(report.problems, std::slice::from_ref(&missing));
    let (fresh, restored) = restore_elsewhere(&setup, setup.dir.path()).await;
    let of_work = restored.iter().find(|d| same_drive(&d.subject, work));
    assert_eq!(of_work.unwrap().problems, [missing]);
    for chunk in chunks {
        assert_eq!(blob(&fresh, chunk).await.as_deref(), Some(chunk));
    }
}

#[tokio::test]
async fn a_file_cut_short_in_the_folder_is_written_again() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let large: Vec<u8> = (0..9_000_000u32).map(|n| (n % 251) as u8).collect();
    file(&setup, work, "large.bin", &[&large]).await;
    setup.back_up_all().await;
    let blobs = setup.vault(work).join("blobs");
    let id = names_in(&blobs).remove(0);
    assert_eq!(names_in(&blobs.join(&id)).len(), 2);

    std::fs::remove_file(blobs.join(&id).join("000001")).unwrap();
    setup.back_up_all().await;
    assert_eq!(
        blob(&setup.restored().await, &large).await,
        Some(large.clone())
    );
    std::fs::write(blobs.join(&id).join("000000"), b"short").unwrap();
    setup.back_up_all().await;
    assert_eq!(blob(&setup.restored().await, &large).await, Some(large));
}

#[tokio::test]
async fn a_cloud_vault_of_the_same_drive_is_left_alone() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    note(&setup, work, "First").await;
    let (cloud, key) = (
        crate::vault::store::MemoryVaultStore::new(),
        DriveVaultKey::generate(1),
    );
    let pseudonym = "c".repeat(64);
    let own = begin_lane(&setup, &pseudonym, &BTreeMap::new()).unwrap();
    let drive = Subject::from(work.as_str());
    let covers = BTreeMap::new();
    let seal = |segment: u32| {
        crate::vault::sync::export_vault_segment(
            &setup.device.store,
            &drive,
            &key,
            &cloud,
            &pseudonym,
            &own.lane,
            segment,
            u64::from(segment),
            segment > 1,
            &covers,
            CheckpointPolicy::default(),
        )
    };
    seal(1).await.unwrap().unwrap();
    commit_lane_state(&setup, &pseudonym, &own.lane, 1).unwrap();
    let rows = || -> Vec<_> {
        [&b"vault-lane"[..], b"vault-own-lane"]
            .iter()
            .flat_map(|prefix| setup.kv.scan_prefix(Tree::PluginMeta, prefix))
            .map(|row| row.unwrap())
            .filter(|(key, _)| String::from_utf8_lossy(key).contains(&pseudonym))
            .collect()
    };
    let before = rows();
    assert_eq!(before.len(), 2);

    let added = note(&setup, work, "Second").await;
    setup.back_up_all().await;
    put_back(&setup.root(), &BTreeMap::new());
    setup.back_up_all().await;
    std::fs::remove_dir_all(setup.vault(work).join("checkpoints")).unwrap();
    setup.back_up_all().await;
    assert_eq!(rows(), before);

    // It still has to hear of the note the folder already has.
    let summary = seal(2).await.unwrap().unwrap();
    assert_eq!((summary.kind, summary.resources), (SegmentKind::Pack, 1));
    assert_eq!(name_of(&setup, &added).as_deref(), Some("Second"));
}

#[tokio::test]
async fn a_folder_that_is_not_there_is_not_made_again() {
    let setup = Setup::new().await;
    setup.back_up_all().await;
    let aside = setup.dir.path().join("aside");
    std::fs::rename(setup.root(), &aside).unwrap();
    note(&setup, &setup.drives[1], "Meanwhile").await;

    let state = run(&setup, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
    assert_eq!(state, FolderState::Away);
    assert_eq!(status(&setup).await.unwrap().state, FolderState::Away);
    assert!(!setup.root().exists());
    for report in setup.reports().await {
        assert!(report.is_complete(), "the last backup still counts");
    }

    // A disk whose mount point stays behind as an empty folder.
    Settings::change(&setup, |settings| settings.is_disk = true).unwrap();
    std::fs::create_dir(setup.root()).unwrap();
    let state = run(&setup, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
    assert_eq!(state, FolderState::Away);
    assert!(names_in(&setup.root()).is_empty());

    std::fs::remove_dir(setup.root()).unwrap();
    std::fs::rename(aside, setup.root()).unwrap();
    assert!(setup.back_up_all().await > 0);
}

#[tokio::test]
async fn one_pass_at_a_time() {
    let setup = Setup::new().await;
    setup.back_up_all().await;
    let lock = lock_folder(&setup.root()).unwrap().unwrap();
    let state = run(&setup, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
    assert_eq!(state, FolderState::Busy);
    let store = second_device(&setup).await;
    let refused = restore(&store, setup.dir.path(), None, &|_, _, _| {}).await;
    assert!(refused.unwrap_err().message.contains("in use"));
    drop(lock);
    setup.back_up_all().await;
}

#[tokio::test]
async fn two_devices_keep_one_folder() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    // One for each: a change to the same name before reading the other's is a
    // conflict, and either may win.
    let notes = [
        note(&setup, work, "First").await,
        note(&setup, work, "First").await,
    ];
    setup.back_up_all().await;
    let laptop = setup.restored().await;
    set_folder(&laptop, Some(setup.dir.path())).unwrap();

    let checkpoints = setup.vault(work).join("checkpoints");
    let turns = 3 * segments_per_checkpoint();
    for turn in 0..turns {
        let here = if turn % 2 == 0 { &laptop } else { &*setup };
        rename(here, &notes[turn % 2], &format!("Turn {turn}")).await;
        run(here, &BTreeMap::new(), &|_, _, _| {}).await.unwrap();
    }
    // Neither takes what the other removed for a folder that was put back,
    // which would start a new lane.
    assert_eq!(names_in(&setup.vault(work).join("lanes")).len(), 2);
    assert_eq!(names_in(&checkpoints).len(), 2);
    let fresh = setup.restored().await;
    for (n, subject) in notes.iter().enumerate() {
        let newest = format!("Turn {}", turns - 2 + n);
        assert_eq!(name_of(&fresh, subject), Some(newest));
    }
}

#[tokio::test]
async fn a_drive_that_was_deleted_here_comes_back() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    let subject = note(&setup, work, "First").await;
    setup.back_up_all().await;
    setup.remove_resource(&work.as_str().into()).await.unwrap();
    assert!(!holds(&setup, work));

    // Its backup is not deleted along.
    let report = setup.back_up().await.remove(1);
    assert_eq!(report.problems, [Problem::NotHere]);
    assert!(report.last_backup.is_some());

    let only = [work.clone()];
    let restored = restore(&setup, setup.dir.path(), Some(&only), &|_, _, _| {})
        .await
        .unwrap();
    assert_eq!(restored.len(), 1);
    assert_eq!(restored[0].problems, []);
    assert_eq!(name_of(&setup, &subject).as_deref(), Some("First"));
    setup.back_up_all().await;
    assert_eq!(
        name_of(&setup.restored().await, &subject).as_deref(),
        Some("First")
    );
}

#[tokio::test]
async fn a_drive_can_be_left_out() {
    let setup = Setup::new().await;
    set_included(&setup, &setup.drives[1], false).unwrap();
    let reports = setup.back_up().await;
    assert!(reports[0].is_complete());
    assert_eq!(reports[1], DriveReport::default());
    assert!(!holds(&setup.restored().await, &setup.drives[1]));

    set_included(&setup, &setup.drives[1], true).unwrap();
    setup.back_up_all().await;
    assert!(holds(&setup.restored().await, &setup.drives[1]));
}

/// Without the manifest the key is gone, and with it everything.
#[tokio::test]
async fn a_lost_manifest_is_put_back() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    setup.back_up_all().await;
    let vault = setup.vault(work);
    std::fs::write(vault.join(MANIFESTS[0]), b"damaged").unwrap();
    assert!(holds(&setup.restored().await, work), "from the second copy");

    std::fs::remove_file(vault.join(MANIFESTS[1])).unwrap();
    let found = contents(&second_device(&setup).await, setup.dir.path()).unwrap();
    assert_eq!((found.drives.len(), found.other_identity), (1, 1));
    setup.back_up_all().await;
    assert!(holds(&setup.restored().await, work), "from this device");
}

#[tokio::test]
async fn a_restore_from_an_old_copy_does_not_hide_that_it_is_old() {
    let setup = Setup::new().await;
    let work = &setup.drives[1];
    setup.back_up_all().await;
    let copy = files_in(&setup.root());
    let new = note(&setup, work, "New").await;
    setup.back_up_all().await;
    put_back(&setup.root(), &copy);

    restore(&setup, setup.dir.path(), None, &|_, _, _| {})
        .await
        .unwrap();
    assert_eq!(name_of(&setup, &new).as_deref(), Some("New"));
    setup.back_up_all().await;
    assert_eq!(
        name_of(&setup.restored().await, &new).as_deref(),
        Some("New")
    );
    assert!(setup
        .vault(work)
        .join("checkpoints/ckpt-000002.loro")
        .exists());
}

async fn run_pass(setup: &Setup) -> AtomicResult<FolderState> {
    run(setup, &BTreeMap::new(), &|_, _, _| {}).await
}

/// Most passes start by themselves, so the reason has to be kept.
#[tokio::test]
async fn a_pass_that_does_not_get_through_says_why_until_one_does() {
    let setup = Setup::new().await;
    setup.back_up_all().await;
    let failed = || async { status(&setup).await.unwrap().failed };
    assert_eq!(failed().await, None);

    // The lock file cannot be opened, as on a disk that became read-only.
    let lock = setup.root().join(LOCK);
    std::fs::remove_file(&lock).unwrap();
    std::fs::create_dir(&lock).unwrap();
    let error = run_pass(&setup).await.unwrap_err().to_string();
    assert!(error.contains("Could not write to"), "{error}");
    assert_eq!(failed().await, Some(error.clone()));
    assert!(setup.reports().await.iter().all(DriveReport::is_complete));

    // Not there, or used by somebody else, says nothing about the next pass.
    let aside = setup.dir.path().join("aside");
    std::fs::rename(setup.root(), &aside).unwrap();
    assert_eq!(run_pass(&setup).await.unwrap(), FolderState::Away);
    assert_eq!(failed().await, Some(error.clone()));
    std::fs::rename(&aside, setup.root()).unwrap();
    std::fs::remove_dir(&lock).unwrap();
    let held = lock_folder(&setup.root()).unwrap().unwrap();
    assert_eq!(run_pass(&setup).await.unwrap(), FolderState::Busy);
    assert_eq!(failed().await, Some(error));
    drop(held);
    setup.back_up_all().await;
    assert_eq!(failed().await, None);

    // Being busy is no failure of its own.
    let _held = lock_folder(&setup.root()).unwrap().unwrap();
    assert_eq!(run_pass(&setup).await.unwrap(), FolderState::Busy);
    assert_eq!(failed().await, None);
}

#[tokio::test]
async fn why_a_pass_failed_is_kept_when_the_app_restarts_and_goes_with_the_folder() {
    let dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let db = dir.path().join("db");
    let open = || Db::init_redb_file(&db, None, dir.path());
    let store = open().await.unwrap();
    let agent = store.create_agent(Some("me")).await.unwrap();
    store.set_default_agent(agent.clone());
    set_folder(&store, Some(folder.path())).unwrap();
    std::fs::create_dir(folder.path().join(FOLDER_NAME).join(LOCK)).unwrap();
    let error = run(&store, &BTreeMap::new(), &|_, _, _| {}).await;
    let error = error.unwrap_err().to_string();
    drop(store);

    let store = open().await.unwrap();
    store.set_default_agent(agent);
    assert_eq!(status(&store).await.unwrap().failed, Some(error));
    let other = tempfile::tempdir().unwrap();
    set_folder(&store, Some(other.path())).unwrap();
    assert_eq!(status(&store).await.unwrap().failed, None);
}

/// A first backup that does not fit, and one after the folder was damaged:
/// both have to come out whole once they do fit.
#[tokio::test]
async fn a_drive_that_is_too_large_is_prepared_again_only_after_a_change() {
    let setup = Setup::new().await;
    let work = setup.drives[1].clone();
    set_included(&setup, &setup.drives[0], false).unwrap();
    let doomed = note(&setup, &work, "Doomed").await;
    let kept = note(&setup, &work, "Kept").await;
    let pass = async || {
        PREPARED.set(0);
        let report = setup.back_up().await.remove(1);
        (report.problems == [Problem::TooLarge], PREPARED.get())
    };
    let lane = || OwnLane::read(&setup, setup.vault(&work).file_name()?.to_str()?);

    SPLIT.set(Some(NOTHING_FITS));
    assert_eq!(pass().await, (true, 1));
    // Only now it is known what to compare with.
    assert_eq!(pass().await, (true, 1));
    let before = lane();
    assert_eq!(pass().await, (true, 0));
    assert_eq!(pass().await, (true, 0));
    assert!(before.is_some() && lane() == before, "the same lane");
    rename(&setup, &kept, "Kept, renamed").await;
    assert_eq!(pass().await, (true, 1));
    assert_eq!(pass().await, (true, 0));
    // An app that can write more tries again.
    SPLIT.set(None);
    assert_eq!(pass().await, (false, 1));
    assert_eq!(
        name_of(&setup.restored().await, &doomed).as_deref(),
        Some("Doomed")
    );

    // Its only checkpoint is damaged: a change on top of it would be lost.
    let checkpoint = setup.vault(&work).join("checkpoints/ckpt-000001.loro");
    std::fs::write(&checkpoint, b"damaged").unwrap();
    SPLIT.set(Some(NOTHING_FITS));
    assert_eq!(pass().await, (true, 1));
    let before = lane();
    assert_eq!(pass().await, (true, 1));
    assert_eq!(pass().await, (true, 0));
    assert_eq!(lane(), before, "did not start over again");
    SPLIT.set(None);
    assert_eq!(pass().await, (false, 1));
    let fresh = setup.restored().await;
    assert_eq!(name_of(&fresh, &doomed).as_deref(), Some("Doomed"));
    assert_eq!(name_of(&fresh, &kept).as_deref(), Some("Kept, renamed"));
}

/// That everything has to be said again outlives a pass that could not write it.
#[tokio::test]
async fn a_whole_backup_that_did_not_fit_is_still_due() {
    let setup = Setup::new().await;
    let work = setup.drives[1].clone();
    setup.back_up_all().await;
    let vault = setup.vault(&work);
    // Another device's changes, that do not open.
    let lane = vault.join("lanes").join("ab".repeat(32));
    std::fs::create_dir_all(&lane).unwrap();
    std::fs::write(lane.join("seg-000001.pack"), b"damaged").unwrap();
    note(&setup, &work, "New").await;

    SPLIT.set(Some(NOTHING_FITS));
    assert_eq!(setup.back_up().await[1].problems, [Problem::TooLarge]);
    assert!(!lane.join("seg-000001.pack").exists(), "set aside");
    SPLIT.set(None);
    setup.back_up_all().await;
    assert_eq!(names_in(&vault.join("checkpoints")).len(), 2);
}

#[tokio::test]
async fn a_backup_from_a_newer_version_is_left_alone() {
    let setup = Setup::new().await;
    let work = setup.drives[1].clone();
    setup.back_up_all().await;
    let vault = setup.vault(&work);
    note(&setup, &work, "Meanwhile").await;
    // Also when the newer app stopped before the second copy, so the other
    // still opens, and when it changed everything else about the file.
    for copies in [&MANIFESTS[..1], &MANIFESTS[..]] {
        for name in copies {
            std::fs::write(vault.join(name), br#"{"format":2,"keys":[]}"#).unwrap();
        }
        rename(&setup, &work, &format!("Work {}", copies.len())).await;
        let before = files_in(&vault);
        let vaults = pseudonyms(&setup.root()).unwrap();
        let reports = setup.back_up().await;
        assert_eq!(reports[1].problems, [Problem::NewerVersion]);
        assert!(reports[1].last_backup.is_some());
        assert!(reports[0].is_complete());
        assert_eq!(files_in(&vault), before);
        assert_eq!(
            pseudonyms(&setup.root()).unwrap(),
            vaults,
            "none next to it"
        );

        let found = contents(&setup, setup.dir.path()).unwrap();
        assert_eq!((found.drives.len(), found.other_identity), (1, 0));
        assert_eq!(found.newer_version, 1);
    }
}
