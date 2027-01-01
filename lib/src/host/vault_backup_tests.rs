//! A vault in memory stands in for the control plane and the bucket: it keeps
//! sealed objects by key and answers with the heads the control plane would.

use super::*;
use crate::host::test_support::Device;
use crate::vault::object_key::{checkpoint_key, parse_segment_key};
use crate::vault::sync::{export_vault_segment, import_vault_batch, import_vault_blobs};

const PSEUDONYM: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const FILE: &[u8] = b"the contents of a drawing";

#[derive(Default)]
struct Cloud {
    objects: MemoryVaultStore,
    checkpoints: Mutex<BTreeMap<u64, BTreeMap<String, u32>>>,
}

impl Cloud {
    fn keys(&self) -> Vec<String> {
        self.objects
            .list(&drive_prefix(PSEUDONYM))
            .unwrap()
            .into_iter()
            .filter(|key| parse_blob_key(key).is_none())
            .collect()
    }

    fn heads(&self) -> VaultHeads {
        let checkpoints = lock(&self.checkpoints);
        let mut heads = VaultHeads {
            newest_checkpoint: checkpoints.keys().next_back().copied().unwrap_or(0),
            max_parts: 32,
            ..Default::default()
        };
        let mut raise = |lane: &str, segment: u32| {
            let head = heads.lanes.entry(lane.to_string()).or_default();
            *head = (*head).max(segment);
        };
        for key in self.keys() {
            if let Some((lane, segment)) = parse_segment_key(&key) {
                raise(&lane, segment);
            }
        }
        for coverage in checkpoints.values() {
            coverage.iter().for_each(|(lane, n)| raise(lane, *n));
        }
        heads
    }

    /// Upload everything but do not tell the device, as when the connection
    /// drops right after.
    fn upload(&self, vault: &DriveVault, pass: &SealedPass) {
        for (key, size) in &pass.objects {
            let bytes = vault.take(key).unwrap();
            assert_eq!(bytes.len() as u64, *size);
            assert!(self.objects.get(key).is_err(), "{key} was overwritten");
            self.objects.put(key, &bytes).unwrap();
        }
        if pass.checkpoint {
            lock(&self.checkpoints).insert(pass.checkpoint_n, pass.coverage.clone());
        }
    }

    async fn pull(&self, vault: &DriveVault) -> Imported {
        let heads = self.heads();
        if !vault.plan_pull(&heads, &[]).unwrap().behind {
            return Imported::default();
        }
        let plan = vault.plan_pull(&heads, &self.keys()).unwrap();
        for key in &plan.objects {
            vault
                .add_downloaded(key, self.objects.get(key).unwrap())
                .unwrap();
        }
        vault.import().await.unwrap()
    }

    async fn back_up(&self, vault: &DriveVault) -> Option<SealedPass> {
        let heads = self.heads();
        let pass = vault
            .seal(&heads, heads.newest_checkpoint + 1)
            .await
            .unwrap()?;
        self.upload(vault, &pass);
        vault.commit().unwrap();
        Some(pass)
    }

    async fn sync(&self, vault: &DriveVault) {
        assert_eq!(self.pull(vault).await.unreadable, 0);
        self.back_up(vault).await;
    }
}

/// Another device of the same person, with nothing on it.
async fn second_device(of: &Db) -> Db {
    let secret = of.get_default_agent().unwrap().build_secret().unwrap();
    let store = Db::init_redb(None).await.unwrap();
    store.load_agent_from_secret(&secret).await.unwrap();
    store
}

fn open(store: &Db, drive: &str, envelope: &str) -> DriveVault {
    DriveVault::open(store, drive, PSEUDONYM, envelope, 1).unwrap()
}

async fn note(store: &Db, drive: &str, name: &str) -> String {
    store
        .create_resource(urls::FOLDER, drive, name, None)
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
    store
        .get_resource_shallow(&subject.into())
        .ok()?
        .get(urls::NAME)
        .ok()
        .map(|v| v.to_string())
}

async fn file(store: &Db, drive: &str) -> String {
    let hash = blake3::hash(FILE);
    store.put_blob(hash.as_bytes(), FILE).await.unwrap();
    let hex = hash.to_hex().to_string();
    store
        .create_resource(
            urls::FILE,
            drive,
            "drawing.pdf",
            Some(vec![
                (urls::INTERNAL_ID, Value::String(hex.clone())),
                (
                    urls::BLOB,
                    Value::AtomicUrl(identifiers::blob_subject(&hex).into()),
                ),
            ]),
        )
        .await
        .unwrap();
    hex
}

async fn back_up_files(cloud: &Cloud, vault: &DriveVault) -> usize {
    let mut uploaded = 0;
    for hash in vault.file_hashes().await.unwrap() {
        if let FilePlan::Ready { blob_id, chunks } = vault.plan_file(&hash).await.unwrap() {
            for (index, size) in chunks.iter().enumerate() {
                let key =
                    crate::vault::object_key::blob_object_key(PSEUDONYM, &blob_id, index as u32);
                if cloud.objects.get(&key).is_ok() {
                    continue;
                }
                let sealed = vault.seal_file_chunk(&hash, index as u32).await.unwrap();
                assert_eq!(sealed.len() as u64, *size);
                cloud.objects.put(&key, &sealed).unwrap();
                uploaded += 1;
            }
        }
    }
    uploaded
}

#[tokio::test]
async fn a_wiped_device_gets_everything_back() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);

    let kept = note(&store, &drive, "First").await;
    let gone = note(&store, &drive, "Deleted later").await;
    let hash = file(&store, &drive).await;
    assert!(cloud.back_up(&vault).await.unwrap().checkpoint);
    assert!(cloud.back_up(&vault).await.is_none(), "nothing new");
    rename(&store, &kept, "Second").await;
    store.remove_resource(&gone.as_str().into()).await.unwrap();
    assert!(!cloud.back_up(&vault).await.unwrap().checkpoint);
    assert_eq!(back_up_files(&cloud, &vault).await, 1);
    assert_eq!(back_up_files(&cloud, &vault).await, 0);

    let fresh = second_device(&store).await;
    let restored = open(&fresh, &drive, &envelope);
    assert!(!restored.has_drive());
    let imported = cloud.pull(&restored).await;
    assert_eq!(imported.unreadable, 0);
    assert!(restored.has_drive());
    assert_eq!(name_of(&fresh, &kept).as_deref(), Some("Second"));
    assert_eq!(name_of(&fresh, &gone), None);

    // The bytes of the file come separately.
    assert_eq!(restored.missing_files().await.unwrap(), vec![hash.clone()]);
    for key in cloud.objects.list(&drive_prefix(PSEUDONYM)).unwrap() {
        if parse_blob_key(&key).is_some() {
            let bytes = cloud.objects.get(&key).unwrap();
            restored.add_downloaded(&key, bytes).unwrap();
        }
    }
    let wanted = restored.missing_files().await.unwrap();
    assert_eq!(restored.import_file(&wanted).await.unwrap(), Some(hash));
    assert!(restored.missing_files().await.unwrap().is_empty());
    assert_eq!(
        fresh.get_blob(blake3::hash(FILE).as_bytes()).await.unwrap(),
        Some(FILE.to_vec())
    );
}

/// The functions the browser (`ClientDb`) and the desktop app call, on the
/// other end of the same vault, in both directions.
#[tokio::test]
async fn the_vault_is_the_one_the_other_apps_read_and_write() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let subject = Subject::from(drive.as_str());
    let web_lane = "b".repeat(64);

    // The web app enrolled first: its key, its envelope, its checkpoint.
    let proof = vault_proof(&store.get_default_agent().unwrap()).unwrap();
    let key = DriveVaultKey::generate(1);
    let envelope = SecretEnvelope::create(
        key.expose_secret(),
        &[NewWrapper::AgentSecret {
            agent_secret: &proof,
        }],
    )
    .unwrap()
    .to_json()
    .unwrap();
    let web = second_device(&store).await;
    web.ensure_private_drive().await.unwrap();
    let from_web = note(&web, &drive, "From the web app").await;
    let summary = export_vault_segment(
        &web,
        &subject,
        &key,
        &cloud.objects,
        PSEUDONYM,
        &web_lane,
        1,
        1,
        false,
        &BTreeMap::new(),
        CheckpointPolicy::default(),
    )
    .await
    .unwrap()
    .unwrap();
    commit_lane_state(&web, PSEUDONYM, &web_lane, 1).unwrap();
    lock(&cloud.checkpoints).insert(1, summary.coverage);

    let vault = open(&store, &drive, &envelope);
    cloud.pull(&vault).await;
    assert_eq!(
        name_of(&store, &from_web).as_deref(),
        Some("From the web app")
    );
    let from_flutter = note(&store, &drive, "From a Flutter app").await;
    file(&store, &drive).await;
    cloud.back_up(&vault).await.unwrap();
    back_up_files(&cloud, &vault).await;

    let summary = import_vault_batch(
        &web,
        &key,
        &cloud.objects,
        &drive_prefix(PSEUDONYM),
        Some((PSEUDONYM, &web_lane)),
    )
    .await
    .unwrap();
    assert_eq!(summary.objects_unreadable, 0);
    assert_eq!(
        name_of(&web, &from_flutter).as_deref(),
        Some("From a Flutter app")
    );
    let files = import_vault_blobs(&web, &subject, &key, PSEUDONYM, &cloud.objects)
        .await
        .unwrap();
    assert_eq!((files.blobs_restored, files.blobs_unreadable), (1, 0));
}

#[tokio::test]
async fn another_identity_cannot_open_or_continue_a_vault() {
    let Device { store, drive, .. } = Device::new().await;
    let envelope = new_key_envelope(&store).unwrap();
    let other = Device::new().await.store;
    let refused = DriveVault::open(&other, &drive, PSEUDONYM, &envelope, 1);
    assert!(refused.err().unwrap().message.contains("cannot open"));
    assert!(DriveVault::open(&store, &drive, "../elsewhere", &envelope, 1).is_err());

    // Signing in as someone else ends what was open.
    let vault = open(&store, &drive, &envelope);
    let heads = VaultHeads::default();
    vault.seal(&heads, 1).await.unwrap().unwrap();
    store.set_default_agent(other.get_default_agent().unwrap());
    assert!(vault.commit().unwrap_err().message.contains("changed"));
    assert!(vault.seal(&heads, 1).await.is_err());
    assert!(vault.file_hashes().await.is_err());
}

#[tokio::test]
async fn objects_sealed_with_another_key_are_not_imported() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let vault = open(&store, &drive, &new_key_envelope(&store).unwrap());
    cloud.back_up(&vault).await.unwrap();

    let fresh = second_device(&store).await;
    let wrong = open(&fresh, &drive, &new_key_envelope(&fresh).unwrap());
    let heads = cloud.heads();
    for key in wrong.plan_pull(&heads, &cloud.keys()).unwrap().objects {
        let bytes = cloud.objects.get(&key).unwrap();
        wrong.add_downloaded(&key, bytes).unwrap();
    }
    let outcome = wrong.import().await;
    assert!(outcome.is_err() || outcome.unwrap().unreadable > 0);
    assert!(!wrong.has_drive());
}

#[tokio::test]
async fn an_upload_that_fails_is_sealed_again() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    cloud.back_up(&vault).await.unwrap();
    let edited = note(&store, &drive, "Never lost").await;

    // Sealed, and then the upload failed: no commit.
    let heads = cloud.heads();
    let failed = vault.seal(&heads, 2).await.unwrap().unwrap();
    // Also across a restart of the app.
    drop(vault);
    let vault = open(&store, &drive, &envelope);
    assert!(vault.commit().is_err(), "nothing sealed in this run");
    let again = cloud.back_up(&vault).await.unwrap();
    assert_eq!((failed.lane, failed.segment), (again.lane, again.segment));

    let fresh = second_device(&store).await;
    cloud.pull(&open(&fresh, &drive, &envelope)).await;
    assert_eq!(name_of(&fresh, &edited).as_deref(), Some("Never lost"));
}

/// The app stopped after the upload was confirmed and before it was recorded.
#[tokio::test]
async fn an_upload_that_was_not_recorded_is_never_written_over() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    cloud.back_up(&vault).await.unwrap();
    let first = note(&store, &drive, "Uploaded").await;
    let heads = cloud.heads();
    let lost = vault.seal(&heads, 2).await.unwrap().unwrap();
    cloud.upload(&vault, &lost);
    let second = note(&store, &drive, "After").await;

    let vault = open(&store, &drive, &envelope);
    cloud.sync(&vault).await;
    let fresh = second_device(&store).await;
    cloud.pull(&open(&fresh, &drive, &envelope)).await;
    assert_eq!(name_of(&fresh, &first).as_deref(), Some("Uploaded"));
    assert_eq!(name_of(&fresh, &second).as_deref(), Some("After"));
}

#[tokio::test]
async fn two_devices_keep_each_others_edits() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let a = open(&store, &drive, &envelope);
    let shared = note(&store, &drive, "Shared").await;
    cloud.sync(&a).await;
    let other = second_device(&store).await;
    let b = open(&other, &drive, &envelope);
    cloud.sync(&b).await;

    // Both edit and seal against the same heads, then both upload.
    let from_a = note(&store, &drive, "From A").await;
    let from_b = note(&other, &drive, "From B").await;
    rename(&other, &shared, "Renamed by B").await;
    let heads = cloud.heads();
    let pass_a = a.seal(&heads, 2).await.unwrap().unwrap();
    let pass_b = b.seal(&heads, 2).await.unwrap().unwrap();
    assert_ne!(pass_a.lane, pass_b.lane);
    cloud.upload(&a, &pass_a);
    cloud.upload(&b, &pass_b);
    a.commit().unwrap();
    b.commit().unwrap();

    cloud.sync(&a).await;
    cloud.sync(&b).await;
    for device in [&store, &other] {
        assert_eq!(name_of(device, &from_a).as_deref(), Some("From A"));
        assert_eq!(name_of(device, &from_b).as_deref(), Some("From B"));
        assert_eq!(name_of(device, &shared).as_deref(), Some("Renamed by B"));
    }
}

/// A computer set up from a copy of another one starts with the same database,
/// lane included. Sharing a lane would lose edits: neither device downloads
/// its own lane, and a checkpoint of one lets the vault delete the other's
/// segments.
#[tokio::test]
async fn a_copied_database_takes_a_lane_of_its_own() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    note(&store, &drive, "Before").await;
    cloud.sync(&vault).await;
    let extra = note(&store, &drive, "Segment one").await;
    cloud.sync(&vault).await;

    // The copy holds what the vault holds, and this store's own records.
    let copy = second_device(&store).await;
    let copied = open(&copy, &drive, &envelope);
    cloud.pull(&copied).await;
    assert_eq!(OwnLane::read(&store, PSEUDONYM).unwrap().segment, 1);
    let records: Vec<_> = store
        .kv
        .scan_prefix(Tree::PluginMeta, b"vault-")
        .collect::<Result<_, _>>()
        .unwrap();
    for (key, value) in records {
        copy.kv.insert(Tree::PluginMeta, &key, &value).unwrap();
    }

    let here = note(&store, &drive, "On the first").await;
    cloud.sync(&vault).await;
    let there = note(&copy, &drive, "On the copy").await;
    cloud.sync(&copied).await;
    assert_ne!(
        OwnLane::read(&copy, PSEUDONYM).unwrap().lane,
        OwnLane::read(&store, PSEUDONYM).unwrap().lane
    );
    cloud.sync(&vault).await;
    for device in [&store, &copy] {
        for (subject, name) in [
            (&extra, "Segment one"),
            (&here, "On the first"),
            (&there, "On the copy"),
        ] {
            assert_eq!(name_of(device, subject).as_deref(), Some(name));
        }
    }
}

/// Switched off and on again on another device: the vault is empty, while this
/// store's cursors say everything was shipped.
#[tokio::test]
async fn an_emptied_vault_is_filled_again() {
    let Device { store, drive, .. } = Device::new().await;
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    let cloud = Cloud::default();
    cloud.sync(&vault).await;
    let kept = note(&store, &drive, "Still here").await;
    cloud.sync(&vault).await;

    let emptied = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    assert!(emptied.back_up(&vault).await.unwrap().checkpoint);
    let fresh = second_device(&store).await;
    emptied.pull(&open(&fresh, &drive, &envelope)).await;
    assert_eq!(name_of(&fresh, &kept).as_deref(), Some("Still here"));
}

#[tokio::test]
async fn only_the_newest_opening_of_a_vault_writes() {
    let Device { store, drive, .. } = Device::new().await;
    let envelope = new_key_envelope(&store).unwrap();
    let heads = VaultHeads::default();
    let old = open(&store, &drive, &envelope);
    old.seal(&heads, 1).await.unwrap().unwrap();
    let new = open(&store, &drive, &envelope);
    let pass = new.seal(&heads, 1).await.unwrap().unwrap();
    assert!(old.commit().is_err());
    assert!(old.take(&pass.objects[0].0).is_err());
    new.take(&pass.objects[0].0).unwrap();
    assert!(new.take(&pass.objects[0].0).is_err(), "handed over once");
    new.commit().unwrap();
    assert!(new.commit().is_err(), "recorded once");
}

#[tokio::test]
async fn own_drives_are_the_ones_this_agent_made() {
    let device = Device::new().await;
    let (store, home) = (&device.store, device.drive.as_str());
    let me = store.get_default_agent().unwrap();
    let me_subject = me.subject.to_string();
    let mine = store.create_drive("My project").await.unwrap();
    // Someone else's drive is here too, and listed.
    store.set_default_agent(Device::new().await.store.get_default_agent().unwrap());
    let theirs = store.create_drive("Theirs").await.unwrap();
    store.set_default_agent(me);
    // An old drive of this agent on a server, by its web address.
    let on_server = "https://example.com/old-drive";
    let mut old = crate::Resource::new(on_server.into());
    old.set_unsafe(urls::IS_A.into(), vec![urls::DRIVE].into())
        .unwrap();
    old.set_unsafe(urls::WRITE.into(), vec![me_subject.as_str()].into())
        .unwrap();
    store.add_resource(&old).await.unwrap();
    device
        .set_home_list(
            urls::DRIVES,
            &[on_server, &mine, &theirs, "atomic:not-here"],
        )
        .await;

    let found = own_drives(store).await.unwrap();
    let subjects: Vec<&str> = found.iter().map(|d| d.subject.as_str()).collect();
    assert_eq!(subjects, [home, mine.as_str()]);
    assert_eq!(found[1].name, "My project");
    assert_eq!(found[1].choice, BackupChoice::Undecided);

    // The choice is about the drive, however it is spelled.
    let legacy = identifiers::to_legacy_scheme(&mine);
    assert!(same_drive(&legacy, &mine));
    for choice in [BackupChoice::Off, BackupChoice::On] {
        set_backup_choice(store, &legacy, choice).unwrap();
        assert_eq!(own_drives(store).await.unwrap()[1].choice, choice);
    }
}

#[tokio::test]
async fn an_own_drive_taken_off_the_list_is_still_backed_up() {
    let d = Device::new().await;
    let store = &d.store;
    let mine = store.create_drive("My project").await.unwrap();
    store.set_active_drive(&d.drive).unwrap();
    crate::host::lists::forget_drive(&d.node, &crate::host::NoPush, &mine)
        .await
        .unwrap();
    // Only what is here, and this agent's.
    for elsewhere in ["atomic:not-here", "https://example.com/old-drive"] {
        store
            .note_drive_removed(crate::db::removed_drives::RemovedDrive {
                subject: elsewhere.into(),
                name: None,
                emoji: None,
            })
            .unwrap();
    }
    let own = || async {
        let found = own_drives(store).await.unwrap();
        found.into_iter().map(|d| d.subject).collect::<Vec<_>>()
    };
    let both = [d.drive.clone(), mine.clone()];
    assert_eq!(own().await, both);
    // Also while it is open, and once when it is back on the list.
    store.set_active_drive(&mine).unwrap();
    assert_eq!(own().await, both);
    store.list_drive_in_home(&mine).await.unwrap();
    assert_eq!(own().await, both);
}

#[tokio::test]
async fn downloaded_objects_must_belong_to_the_vault() {
    let Device { store, drive, .. } = Device::new().await;
    let vault = open(&store, &drive, &new_key_envelope(&store).unwrap());
    let elsewhere = checkpoint_key(&"f".repeat(64), 1);
    assert!(vault.add_downloaded(&elsewhere, vec![1]).is_err());
}

#[tokio::test]
async fn an_account_stays_confirmed_until_it_says_otherwise() {
    let Device { store, .. } = Device::new().await;
    let set = |agent: &str, session: &str, yes: bool| {
        set_account_confirmed(&store, agent, session, yes).unwrap()
    };
    let confirmed = |agent: &str, session: &str| account_confirmed(&store, agent, session).unwrap();
    let (me, legacy, other) = ("atomic:agent:me", "did:ad:agent:me", "atomic:agent:other");

    assert!(!confirmed(me, "one"));
    set(me, "one", true);
    assert!(confirmed(me, "one") && confirmed(legacy, "one"));
    assert!(!confirmed(other, "one"), "each agent has its own answer");
    assert!(!confirmed(me, "two"), "another sign-in is asked again");

    // A "no" of any account forgets the "yes".
    set(legacy, "two", false);
    assert!(!confirmed(me, "one"));
}

/// A large file from the virtual drive: its chunks go as files of their own,
/// and it is one file in every count.
#[tokio::test]
async fn a_file_in_chunks_counts_as_one_file() {
    let Device { store, drive, .. } = Device::new().await;
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    let cloud = Cloud::default();
    let whole = |chunks: &[&[u8]]| blake3::hash(&chunks.concat()).to_hex().to_string();
    let files: [&[&[u8]]; 2] = [&[b"one", b"two", b"end"], &[b"other", b"end"]];
    for chunks in files {
        let mut refs = Vec::new();
        for chunk in chunks {
            let hash = blake3::hash(chunk);
            store.put_blob(hash.as_bytes(), chunk).await.unwrap();
            refs.push(crate::values::SubResource::from(identifiers::blob_subject(
                &hash.to_hex(),
            )));
        }
        let hex = whole(chunks);
        let props = vec![
            (urls::INTERNAL_ID, Value::String(hex.clone())),
            (
                urls::BLOB,
                Value::AtomicUrl(identifiers::blob_subject(&hex).into()),
            ),
            (urls::CHUNKS, Value::ResourceArray(refs)),
        ];
        store
            .create_resource(urls::FILE, &drive, "film.mov", Some(props))
            .await
            .unwrap();
    }
    cloud.back_up(&vault).await.unwrap();
    assert_eq!(back_up_files(&cloud, &vault).await, 4);

    let fresh = second_device(&store).await;
    let restored = open(&fresh, &drive, &envelope);
    cloud.pull(&restored).await;
    let wanted = restored.missing_files().await.unwrap();
    assert_eq!(wanted.len(), 2);
    // Backing up from here now: two files are missing, not four or five.
    let mut missing = 0;
    for hash in restored.file_hashes().await.unwrap() {
        missing += usize::from(restored.plan_file(&hash).await.unwrap() == FilePlan::Missing);
    }
    assert_eq!(missing, 2);

    let mut complete = 0;
    for key in cloud.objects.list(&drive_prefix(PSEUDONYM)).unwrap() {
        if parse_blob_key(&key).is_some() {
            restored
                .add_downloaded(&key, cloud.objects.get(&key).unwrap())
                .unwrap();
            let done = restored.import_file(&wanted).await.unwrap();
            complete += usize::from(done.is_some());
        }
    }
    assert!((1..=2).contains(&complete), "a shared chunk can end both");
    assert!(restored.missing_files().await.unwrap().is_empty());
    for chunk in files.concat() {
        assert!(fresh
            .has_blob(blake3::hash(chunk).as_bytes())
            .await
            .unwrap());
    }
}

/// The drives on the private drive's own list, without the ones that wait.
fn listed(store: &Db, home: &str) -> Vec<String> {
    let home = store.get_resource_shallow(&home.into()).unwrap();
    home.get_subjects(urls::DRIVES)
}

/// The private drive is readable, with an older list, before all of it came in.
#[tokio::test(flavor = "multi_thread")]
async fn a_drive_made_while_the_private_drive_comes_in_stays_on_the_list() {
    let Device { store, drive, .. } = Device::new().await;
    let cloud = Cloud::default();
    let envelope = new_key_envelope(&store).unwrap();
    let vault = open(&store, &drive, &envelope);
    let mut made = vec![store.create_drive("One").await.unwrap()];
    cloud.back_up(&vault).await.unwrap();

    let fresh = second_device(&store).await;
    let restored = open(&fresh, &drive, &envelope);
    let during = tokio::spawn({
        let (fresh, home) = (fresh.clone(), drive.clone());
        async move {
            while name_of(&fresh, &home).is_none() {
                tokio::task::yield_now().await;
            }
            fresh.create_drive("During").await.unwrap()
        }
    });
    cloud.pull(&restored).await;
    made.push(during.await.unwrap());
    assert_eq!(listed(&fresh, &drive), made[..1], "an older list is here");
    assert!(!fresh.holds_private_drive(&drive));
    made.push(fresh.create_drive("Between").await.unwrap());

    // The other device goes on, and this app starts again.
    for name in ["Two", "Three"] {
        made.push(store.create_drive(name).await.unwrap());
    }
    cloud.back_up(&vault).await.unwrap();
    open(&fresh, &made[0], &envelope)
        .finish_pull()
        .await
        .unwrap();
    let restored = open(&fresh, &drive, &envelope);
    cloud.pull(&restored).await;
    assert!(!fresh.holds_private_drive(&drive));

    restored.finish_pull().await.unwrap();
    assert!(fresh.holds_private_drive(&drive));
    let mut list = listed(&fresh, &drive);
    list.sort();
    made.sort();
    assert_eq!(list, made);

    // An ordinary pull later on.
    note(&store, &drive, "Later").await;
    cloud.back_up(&vault).await.unwrap();
    assert!(cloud.pull(&restored).await.resources > 0);
    assert!(fresh.holds_private_drive(&drive), "it was here already");
    let after = fresh.create_drive("After").await.unwrap();
    assert!(listed(&fresh, &drive).contains(&after));
}

#[tokio::test]
async fn a_pull_that_brought_nothing_does_not_settle_the_private_drive() {
    let Device { store, drive, .. } = Device::new().await;
    let envelope = new_key_envelope(&store).unwrap();
    let fresh = second_device(&store).await;
    fresh.ensure_private_drive().await.unwrap();
    let vault = open(&fresh, &drive, &envelope);
    assert_eq!(Cloud::default().pull(&vault).await, Imported::default());
    vault.finish_pull().await.unwrap();
    assert!(!fresh.holds_private_drive(&drive));
}
