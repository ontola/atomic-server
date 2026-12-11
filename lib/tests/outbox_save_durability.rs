//! An acknowledged native save survives process exit together with its queued edit.
#![cfg(all(feature = "db-redb", not(target_arch = "wasm32")))]

use atomic_lib::agents::Agent;
use atomic_lib::db::trees::Tree;
use atomic_lib::loro::AtomicLoroDoc;
use atomic_lib::runtime::AtomicNode;
use atomic_lib::sync::outbox::{CommitRefused, CommitTransport};
use atomic_lib::{urls, Commit, Db, Storelike, Subject};
use std::path::Path;

const CHILD_DB: &str = "ATOMIC_OUTBOX_SAVE_TEST_DB";
const EDIT: &str = "saved just before process exit";

const CHILD_BACKEND: &str = "ATOMIC_OUTBOX_SAVE_TEST_BACKEND";

async fn open(dir: &Path, backend: &str) -> Db {
    match backend {
        "redb" => Db::init_redb_file(dir, None, &dir.join("uploads"))
            .await
            .unwrap(),
        #[cfg(feature = "db-sled")]
        "sled" => Db::init(dir, None).await.unwrap(),
        other => panic!("unexpected test backend {other}"),
    }
}

#[tokio::test]
#[ignore = "subprocess entry point"]
async fn save_then_exit_without_dropping_the_store() {
    let dir = std::env::var_os(CHILD_DB).unwrap();
    let dir = Path::new(&dir);
    let backend = std::env::var(CHILD_BACKEND).unwrap();
    let node = AtomicNode::from_db(open(dir, &backend).await);
    let db = node.db();
    let (agent, drive) = db.setup("Alice").await.unwrap();
    let id = db
        .create_resource(urls::FOLDER, &drive, "before", None)
        .await
        .unwrap();
    let subject = Subject::from(id.as_str());
    let base = db
        .kv
        .get(Tree::LoroSnapshots, subject.pure_id().as_bytes())
        .unwrap()
        .unwrap();
    std::fs::write(dir.join("base"), base).unwrap();
    std::fs::write(dir.join("subject"), id).unwrap();
    std::fs::write(dir.join("agent"), agent.build_secret().unwrap()).unwrap();
    db.flush().unwrap();

    let mut resource = db.get_resource(&subject).await.unwrap();
    resource.set_name(EDIT).unwrap();
    node.save_locally(&mut resource).await.unwrap();
    // Exit here, while the database and runtime are still alive. Dropping
    // either first could finish writes on behalf of the save under test.
    std::process::exit(0);
}

struct Replica {
    doc: AtomicLoroDoc,
    subject: Subject,
    delivered: usize,
}

impl CommitTransport for Replica {
    async fn post_commit(&mut self, _: u16, json: &str) -> Result<String, CommitRefused> {
        let commit = Commit::from_json_ad(json).unwrap();
        assert_eq!(commit.subject.pure_id(), self.subject.pure_id());
        self.doc
            .import_update(commit.loro_update.as_deref().unwrap())
            .unwrap();
        self.delivered += 1;
        Ok(atomic_lib::identifiers::commit_subject(
            commit.signature.as_ref().unwrap(),
        ))
    }
}

#[tokio::test]
async fn acknowledged_edit_reopens_and_drains_after_process_exit() {
    check_save_after_exit("redb").await;
}

#[cfg(feature = "db-sled")]
#[tokio::test]
async fn acknowledged_sled_edit_reopens_and_drains_after_process_exit() {
    check_save_after_exit("sled").await;
}

async fn check_save_after_exit(backend: &str) {
    let dir = std::env::temp_dir().join(format!(
        "atomic-outbox-save-{}",
        atomic_lib::utils::random_string(12)
    ));
    std::fs::create_dir(&dir).unwrap();
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "save_then_exit_without_dropping_the_store",
            "--exact",
            "--ignored",
        ])
        .env(CHILD_DB, &dir)
        .env(CHILD_BACKEND, backend)
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stderr)
    );
    let node = AtomicNode::from_db(open(&dir, backend).await);
    node.set_agent(
        Agent::from_secret(&std::fs::read_to_string(dir.join("agent")).unwrap()).unwrap(),
    );
    let subject = Subject::from(std::fs::read_to_string(dir.join("subject")).unwrap());
    let resource = node.db().get_resource(&subject).await.unwrap();
    assert_eq!(resource.get(urls::NAME).unwrap().to_string(), EDIT);

    let mut replica = Replica {
        doc: AtomicLoroDoc::from_snapshot(&std::fs::read(dir.join("base")).unwrap()).unwrap(),
        subject,
        delivered: 0,
    };
    assert_eq!(
        replica.doc.get_string_property(urls::NAME).as_deref(),
        Some("before")
    );
    node.drain_outbox(&mut replica).await.unwrap();
    assert_eq!(replica.delivered, 1);
    assert_eq!(
        replica.doc.get_string_property(urls::NAME).as_deref(),
        Some(EDIT)
    );
    assert!(node.outbox().entries().unwrap().is_empty());
    drop(node);
    std::fs::remove_dir_all(dir).unwrap();
}
