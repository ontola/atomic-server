//! Offline backup of a drive that a server hosts: the copy on this device can
//! be behind, and has no file bytes nobody opened here. The backup has to be of
//! what the server has, and may not change anything there.

use std::collections::BTreeMap;

use atomic_lib::{
    db::trees::Tree,
    host::folder_backup::{self, DriveReport, FolderState, Problem},
    identifiers,
    sync::replicate::merge_drive_with_host,
    urls,
    values::SubResource,
    Db, Storelike, Value,
};

use crate::common::{start_server_with_store, wait_for_server};

const PLAN: &[u8] = b"the plan, as uploaded on the server";

struct Hosted {
    port: u16,
    host: Db,
    /// This device, signed in as the drive's owner.
    here: Db,
    drive: String,
    folder: tempfile::TempDir,
}

impl Hosted {
    async fn new(name: &str) -> Self {
        let (port, host) = start_server_with_store(name, &[]);
        wait_for_server(port).await;
        let here = Db::init_temp(&format!("{name}_here")).await.unwrap();
        let (alice, _) = here.setup("Alice").await.unwrap();
        let drive = here.create_drive("Work").await.unwrap();
        let ws = format!("ws://localhost:{port}/ws");
        merge_drive_with_host(&here, &drive, &ws, alice)
            .await
            .unwrap();
        let folder = tempfile::tempdir().unwrap();
        folder_backup::set_folder(&here, Some(folder.path())).unwrap();
        Self {
            port,
            host,
            here,
            drive,
            folder,
        }
    }

    /// Add to the drive on the server only, as its owner.
    async fn add_there(&self, class: &str, name: &str, bytes: Option<&[u8]>) -> String {
        let mut props = Vec::new();
        if let Some(bytes) = bytes {
            let hash = blake3::hash(bytes);
            self.host.put_blob(hash.as_bytes(), bytes).await.unwrap();
            let blob = identifiers::blob_subject(&hash.to_hex());
            props = vec![
                (urls::INTERNAL_ID, Value::String(hash.to_hex().to_string())),
                (urls::BLOB, Value::AtomicUrl(blob.into())),
            ];
        }
        self.create_there(class, name, props).await
    }

    /// The same for a file in chunks. The server gets the bytes of `stored`.
    async fn add_chunks_there(&self, name: &str, chunks: &[&[u8]], stored: &[&[u8]]) {
        for bytes in stored {
            let hash = blake3::hash(bytes);
            self.host.put_blob(hash.as_bytes(), bytes).await.unwrap();
        }
        let blob = |bytes: &[u8]| identifiers::blob_subject(&blake3::hash(bytes).to_hex());
        let whole = chunks.concat();
        let refs = chunks.iter().map(|chunk| SubResource::from(blob(chunk)));
        let props = vec![
            (
                urls::INTERNAL_ID,
                Value::String(blake3::hash(&whole).to_hex().to_string()),
            ),
            (urls::BLOB, Value::AtomicUrl(blob(&whole).into())),
            (urls::CHUNKS, Value::ResourceArray(refs.collect())),
        ];
        self.create_there(urls::FILE, name, props).await;
    }

    async fn create_there(&self, class: &str, name: &str, props: Vec<(&str, Value)>) -> String {
        let node = self.host.get_default_agent().unwrap();
        self.host
            .set_default_agent(self.here.get_default_agent().unwrap());
        let subject = self
            .host
            .create_resource(class, &self.drive, name, Some(props))
            .await
            .unwrap();
        self.host.set_default_agent(node);
        subject
    }

    async fn back_up(&self, origin: &str) -> DriveReport {
        let hosts = BTreeMap::from([(self.drive.clone(), origin.to_string())]);
        let state = folder_backup::run(&self.here, &hosts, &|_, _, _| {})
            .await
            .unwrap();
        assert_eq!(state, FolderState::Ready);
        let status = folder_backup::status(&self.here).await.unwrap();
        let mut drives = status.drives.into_iter();
        drives
            .find(|drive| drive.subject == self.drive)
            .unwrap()
            .report
    }

    fn origin(&self) -> String {
        format!("http://localhost:{}", self.port)
    }

    /// What somebody has who starts with the folder and the secret.
    async fn restored(&self) -> Db {
        let secret = self.here.get_default_agent().unwrap();
        let fresh = Db::init_redb(None).await.unwrap();
        fresh
            .load_agent_from_secret(&secret.build_secret().unwrap())
            .await
            .unwrap();
        folder_backup::restore(&fresh, self.folder.path(), None, &|_, _, _| {})
            .await
            .unwrap();
        fresh
    }
}

fn name(db: &Db, subject: &str) -> Option<String> {
    let resource = db.get_resource_shallow(&subject.into()).ok()?;
    resource.get(urls::NAME).ok().map(|name| name.to_string())
}

#[tokio::test]
async fn a_hosted_drive_is_backed_up_as_the_server_has_it() {
    let hosted = Hosted::new("folder_backup_hosted").await;
    let newer = hosted.add_there(urls::FOLDER, "Newer", None).await;
    let plan = hosted.add_there(urls::FILE, "plan.pdf", Some(PLAN)).await;
    // Not on the server yet, and a backup is no reason to send it.
    let only_here = hosted
        .here
        .create_resource(urls::FOLDER, &hosted.drive, "Only here", None)
        .await
        .unwrap();

    // The server has the chunks of one, and of the other only the whole.
    let cut: [&[u8]; 2] = [b"cut one, ", b"cut two"];
    hosted.add_chunks_there("cut.mp4", &cut, &cut).await;
    let halves: [&[u8]; 2] = [b"half one, ", b"half two"];
    let whole = halves.concat();
    hosted
        .add_chunks_there("whole.mp4", &halves, &[&whole])
        .await;

    let report = hosted.back_up(&hosted.origin()).await;
    assert!(report.is_complete(), "{report:?}");
    assert_eq!(name(&hosted.host, &only_here), None);

    let fresh = hosted.restored().await;
    for (subject, expected) in [
        (&newer, "Newer"),
        (&plan, "plan.pdf"),
        (&only_here, "Only here"),
    ] {
        assert_eq!(name(&fresh, subject).as_deref(), Some(expected));
    }
    for expected in [PLAN, cut[0], cut[1], &whole] {
        let hash = blake3::hash(expected);
        let bytes = fresh.get_blob(hash.as_bytes()).await.unwrap();
        assert_eq!(bytes.as_deref(), Some(expected));
    }
}

#[tokio::test]
async fn a_file_the_server_lacks_or_has_other_bytes_for_is_missing() {
    let hosted = Hosted::new("folder_backup_bytes").await;
    hosted.add_there(urls::FILE, "gone.pdf", Some(PLAN)).await;
    let hash = blake3::hash(PLAN);
    let missing = [Problem::FilesMissing {
        count: 1,
        names: vec!["gone.pdf".into()],
    }];

    let blobs = &hosted.host.kv;
    blobs
        .insert(Tree::Blobs, hash.as_bytes(), b"something else")
        .unwrap();
    assert_eq!(hosted.back_up(&hosted.origin()).await.problems, missing);
    let here = hosted.here.get_blob(hash.as_bytes()).await.unwrap();
    assert_eq!(here, None, "other bytes are not kept");

    blobs.remove(Tree::Blobs, hash.as_bytes()).unwrap();
    assert_eq!(hosted.back_up(&hosted.origin()).await.problems, missing);
}

#[tokio::test]
async fn a_server_that_does_not_answer_leaves_a_backup_that_says_so() {
    let hosted = Hosted::new("folder_backup_silent").await;
    let kept = hosted
        .here
        .create_resource(urls::FOLDER, &hosted.drive, "Here", None)
        .await
        .unwrap();
    // Nothing listens there.
    let report = hosted.back_up("http://localhost:1").await;
    assert_eq!(report.problems, [Problem::HostUnreachable]);
    assert!(report.last_backup.is_some());
    assert!(!report.is_complete());
    assert_eq!(
        name(&hosted.restored().await, &kept).as_deref(),
        Some("Here")
    );
}

/// Another computer of the same person, that holds nothing yet: which drives
/// there are is on the server too, in the private drive.
#[tokio::test]
async fn drives_that_were_never_opened_here_are_fetched() {
    let hosted = Hosted::new("folder_backup_unopened").await;
    let alice = hosted.here.get_default_agent().unwrap();
    let home = hosted.here.private_drive_subject().unwrap();
    hosted.here.ensure_private_drive().await.unwrap();
    hosted.here.mark_private_drive_synced(&home).unwrap();
    hosted.here.list_waiting_drives().await.unwrap();
    let ws = format!("ws://localhost:{}/ws", hosted.port);
    merge_drive_with_host(&hosted.here, &home, &ws, alice.clone())
        .await
        .unwrap();

    let other = Db::init_redb(None).await.unwrap();
    other
        .load_agent_from_secret(&alice.build_secret().unwrap())
        .await
        .unwrap();
    assert_eq!(name(&other, &hosted.drive), None);
    let folder = tempfile::tempdir().unwrap();
    folder_backup::set_folder(&other, Some(folder.path())).unwrap();
    let hosts = [&home, &hosted.drive].map(|drive| (drive.clone(), hosted.origin()));
    folder_backup::run(&other, &BTreeMap::from(hosts), &|_, _, _| {})
        .await
        .unwrap();
    let status = folder_backup::status(&other).await.unwrap();
    let work = status
        .drives
        .iter()
        .find(|drive| drive.subject == hosted.drive)
        .expect("the list came from the server");
    assert_eq!(work.name, "Work");
    assert!(work.report.is_complete(), "{:?}", work.report);
}
