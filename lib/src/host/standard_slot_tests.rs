//! Two devices that cannot reach each other both make the standard things of a
//! drive and put something in them. Once they meet there is one of each, with
//! everything in it. `standard-slots.devices.test.ts` is the web's twin, and
//! `task-table-*.json` are what each of the two made, for the other to merge.

use super::{
    chats::create_ai_chat,
    comments::post_comment,
    tasks::{add_to_drive, Added, NewTable, NewTask},
    LocalWritePusher, NoPush,
};
use crate::{
    agents::Agent,
    commit::CommitResponse,
    notify::ensure_inbox,
    runtime::AtomicNode,
    slot::{self, is_slot_id, slot_id},
    slot_tests::{device, drive_of, grant, hub, reconcile},
    storelike::Query,
    trash::{is_subject_trashed, trash},
    urls, Db, Storelike, Value,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::collections::BTreeMap;

const NOW: i64 = 1_800_000_000_000;

async fn add_task(db: &Db, drive: &str, said: &str) -> String {
    add_task_and(db, drive, said, &NoPush).await
}

/// A connection to a server: it takes each commit as the device signs it.
struct ToServer<'a>(&'a Db);

#[async_trait::async_trait]
impl LocalWritePusher for ToServer<'_> {
    async fn push(&self, response: &CommitResponse) {
        hub(self.0, &response.commit).await.unwrap();
    }
}

async fn add_task_and(db: &Db, drive: &str, said: &str, pusher: &dyn LocalWritePusher) -> String {
    let task = NewTask {
        said,
        id: said,
        at: NOW,
        drive,
        schedule: vec![],
        new_table: NewTable::default(),
    };
    let node = AtomicNode::from_db(db.clone());
    match add_to_drive(&node, pusher, task, NOW).await.unwrap() {
        Added::Row(row) => row,
        other => panic!("{other:?}"),
    }
}

/// The resources of `class` right under `parent`.
async fn inside(db: &Db, parent: &str, class: &str) -> Vec<String> {
    let query = Query::new_prop_val(urls::PARENT, parent);
    let mut found = vec![];
    for subject in db.query(&query).await.unwrap().subjects {
        let resource = db.get_resource(&subject).await.unwrap();
        if resource.get_subjects(urls::IS_A).iter().any(|c| c == class) {
            found.push(subject.to_string());
        }
    }
    found.sort();
    found
}

async fn parent_of(db: &Db, subject: &str) -> String {
    let resource = db.get_resource(&subject.into()).await.unwrap();
    resource.get(urls::PARENT).unwrap().to_string()
}

async fn doc(db: &Db, drive: &str, name: &str) -> String {
    db.create_resource(urls::FOLDER, drive, name, None)
        .await
        .unwrap()
}

/// The devices sync: with each other, or through a server they both reach.
async fn meet(a: (&Db, &Agent), b: (&Db, &Agent), drive: &str, server: Option<&Db>) {
    match server {
        None => {
            reconcile(b.0, a.0, drive, b.1).await;
            reconcile(b.0, a.0, drive, b.1).await;
        }
        Some(server) => {
            for (db, agent) in [a, b, a] {
                reconcile(db, server, drive, agent).await;
            }
        }
    }
}

/// One task table, whole, with exactly `rows` in it.
async fn assert_one_task_table(db: &Db, drive: &str, rows: &[&String]) {
    let table = slot_id(drive, "tasks").unwrap();
    assert_eq!(
        inside(db, drive, urls::TABLE).await,
        std::slice::from_ref(&table)
    );
    let resource = db.get_resource(&table.as_str().into()).await.unwrap();
    let row_class = resource.get(urls::CLASSTYPE_PROP).unwrap().to_string();
    let mut wanted: Vec<_> = rows.iter().map(|r| r.to_string()).collect();
    wanted.sort();
    assert_eq!(inside(db, &table, &row_class).await, wanted);
    assert_eq!(
        inside(db, &table, urls::CLASS).await,
        std::slice::from_ref(&row_class)
    );
    let mut views = resource.get_subjects(urls::TABLE_VIEWS);
    assert_eq!(views.len(), 4);
    views.sort();
    assert_eq!(inside(db, &table, urls::VIEW).await, views);
    let class = db.get_resource(&row_class.as_str().into()).await.unwrap();
    assert_eq!(class.get_subjects(urls::RECOMMENDS).len(), 5);
}

#[tokio::test]
async fn two_devices_of_one_person_share_every_standard_thing() {
    slot::set_minting(true);
    for hosted in [false, true] {
        let name = format!("standard_two_devices_{hosted}");
        let (a, ann, _) = drive_of(&name).await;
        // The drive that holds the AI chats and the Inbox.
        let drive = a.ensure_private_drive_for(&ann).await.unwrap();
        let b = device(&format!("{name}_b"), &ann, &a, &drive).await;
        let server = match hosted {
            true => Some(device(&format!("{name}_hub"), &ann, &a, &drive).await),
            false => None,
        };

        let (mut trashed, mut chats, mut comments, mut rows) = (vec![], vec![], vec![], vec![]);
        for (db, who) in [(&a, "a"), (&b, "b")] {
            let node = AtomicNode::from_db(db.clone());
            let gone = doc(db, &drive, who).await;
            assert!(trash(db, &gone, &drive).await.unwrap());
            trashed.push(gone);
            chats.push(create_ai_chat(&node, &NoPush, who).await.unwrap());
            let about = doc(db, &drive, &format!("{who} about")).await;
            let entry = post_comment(&node, &NoPush, &about, None, who, None, None)
                .await
                .unwrap();
            comments.push(entry.split('#').next().unwrap().to_string());
            assert_eq!(
                ensure_inbox(db, &drive).await.unwrap(),
                slot_id(&drive, "inbox").unwrap()
            );
            rows.push(add_task(db, &drive, who).await);
        }
        meet((&a, &ann), (&b, &ann), &drive, server.as_ref()).await;

        for db in [Some(&a), Some(&b), server.as_ref()].into_iter().flatten() {
            for (key, items) in [
                ("trash", &trashed),
                ("ai-chats", &chats),
                ("comments", &comments),
            ] {
                let folder = slot_id(&drive, key).unwrap();
                for item in items {
                    assert_eq!(parent_of(db, item).await, folder, "{key} {hosted}");
                }
            }
            assert_eq!(
                inside(db, &drive, crate::notify::INBOX_CLASS).await.len(),
                1
            );
            assert!(is_subject_trashed(db, &trashed[0], &drive, false));
            assert!(is_subject_trashed(db, &trashed[1], &drive, false));
            // Trash, Comments, AI chats and the two documents with a comment.
            assert_eq!(inside(db, &drive, urls::FOLDER).await.len(), 5);
            assert_one_task_table(db, &drive, &[&rows[0], &rows[1]]).await;
        }
    }
    slot::set_minting(false);
}

/// What the test above prevents. It keeps that test honest.
#[tokio::test]
async fn while_minting_is_off_two_devices_make_two() {
    slot::set_minting(false);
    let (a, ann, _) = drive_of("standard_off").await;
    let drive = a.ensure_private_drive_for(&ann).await.unwrap();
    let b = device("standard_off_b", &ann, &a, &drive).await;
    for (db, who) in [(&a, "a"), (&b, "b")] {
        let gone = doc(db, &drive, who).await;
        trash(db, &gone, &drive).await.unwrap();
        add_task(db, &drive, who).await;
        let node = AtomicNode::from_db(db.clone());
        let chat = create_ai_chat(&node, &NoPush, who).await.unwrap();
        assert_eq!(parent_of(db, &chat).await, drive);
    }
    meet((&a, &ann), (&b, &ann), &drive, None).await;
    for db in [&a, &b] {
        assert_eq!(inside(db, &drive, urls::TABLE).await.len(), 2);
        let trashes = inside(db, &drive, urls::FOLDER).await;
        assert_eq!(trashes.len(), 2);
        assert!(trashes.iter().all(|t| !is_slot_id(t)));
    }
}

#[tokio::test]
async fn two_people_share_the_task_table_of_a_drive() {
    slot::set_minting(true);
    for hosted in [false, true] {
        let name = format!("standard_two_people_{hosted}");
        let (a, ann, drive) = drive_of(&name).await;
        let bob = a.create_agent(Some("Bob")).await.unwrap();
        grant(&a, &drive, urls::WRITE, &bob).await;
        let b = device(&format!("{name}_b"), &bob, &a, &drive).await;
        let server = match hosted {
            true => Some(device(&format!("{name}_hub"), &ann, &a, &drive).await),
            false => None,
        };
        let rows = [
            add_task(&a, &drive, "from Ann").await,
            add_task(&b, &drive, "from Bob").await,
        ];
        meet((&a, &ann), (&b, &bob), &drive, server.as_ref()).await;
        for db in [&a, &b] {
            assert_one_task_table(db, &drive, &[&rows[0], &rows[1]]).await;
        }
    }
    slot::set_minting(false);
}

#[tokio::test]
async fn someone_who_may_only_add_gets_a_table_that_the_server_takes() {
    slot::set_minting(true);
    let (a, _, drive) = drive_of("standard_append").await;
    let bob = a.create_agent(Some("Bob")).await.unwrap();
    grant(&a, &drive, urls::APPEND, &bob).await;
    grant(&a, &drive, urls::READ, &bob).await;
    let b = device("standard_append_b", &bob, &a, &drive).await;
    // The server takes each of these commits, checking his rights.
    let row = add_task_and(&b, &drive, "from Bob", &ToServer(&a)).await;
    let table = slot_id(&drive, "tasks").unwrap();
    assert_eq!(parent_of(&a, &row).await, table);

    // Someone who may edit it finishes what Bob could not.
    let second = add_task(&a, &drive, "from Ann").await;
    reconcile(&b, &a, &drive, &bob).await;
    for db in [&a, &b] {
        assert_one_task_table(db, &drive, &[&row, &second]).await;
    }
    slot::set_minting(false);
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Made {
    drive: String,
    row: String,
    /// Loro updates by subject, base64.
    updates: BTreeMap<String, String>,
}

/// Who made the fixtures. Its key is 32 times the same byte, so that no secret
/// has to be stored in them.
fn fixture_agent() -> Agent {
    let key = crate::agents::encode_base64(&[7; 32]);
    Agent::new_from_private_key(Some("Fixture"), &key).unwrap()
}

fn fixture(name: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

/// The web app and this library each made the first task table of one drive.
/// `lib/tests/fixtures/task-table-by-ts.json` is what the web made
/// (`task-table.fixture.test.ts`, which merges the other file).
#[tokio::test]
async fn the_task_table_of_the_web_app_is_the_same_one() {
    slot::set_minting(true);
    let path = fixture("task-table-by-rust.json");
    if std::env::var("UPDATE_FIXTURES").is_ok() {
        let db = Db::init_temp("standard_fixture").await.unwrap();
        let ann = fixture_agent();
        db.add_resource(&ann.to_resource().unwrap()).await.unwrap();
        db.set_default_agent(ann);
        let drive = db.create_drive("Shared").await.unwrap();
        let row = add_task(&db, &drive, "from Rust").await;
        let table = slot_id(&drive, "tasks").unwrap();
        let mut subjects = vec![drive.clone(), table.clone()];
        for class in [urls::CLASS, urls::VIEW] {
            subjects.extend(inside(&db, &table, class).await);
        }
        subjects.push(row.clone());
        let made = Made {
            drive,
            row,
            updates: subjects
                .into_iter()
                .map(|s| {
                    let bytes = db.get_loro_snapshot_bytes(&s).unwrap();
                    (s, STANDARD.encode(bytes))
                })
                .collect(),
        };
        std::fs::write(&path, serde_json::to_string_pretty(&made).unwrap() + "\n").unwrap();
    }
    let read = |name: &str| -> Made {
        serde_json::from_str(&std::fs::read_to_string(fixture(name)).unwrap()).unwrap()
    };
    let (ours, theirs) = (
        read("task-table-by-rust.json"),
        read("task-table-by-ts.json"),
    );
    assert_eq!(ours.drive, theirs.drive);
    let drive = ours.drive;

    // Made here, now: the web's copy arrives afterwards.
    let db = Db::init_temp("standard_from_web").await.unwrap();
    db.set_default_agent(fixture_agent());
    let put = |subject: String, update: String| {
        let db = db.clone();
        async move {
            let bytes = STANDARD.decode(update).unwrap();
            db.persist_replicated_loro_snapshot(&subject, bytes, None)
                .await
                .unwrap();
        }
    };
    put(drive.clone(), ours.updates[&drive].clone()).await;
    let row = add_task(&db, &drive, "from here").await;
    for (subject, update) in theirs.updates {
        put(subject, update).await;
    }
    assert_one_task_table(&db, &drive, &[&row, &theirs.row]).await;
    let mine = slot_id(&slot_id(&drive, "tasks").unwrap(), "view/mine").unwrap();
    let mine = db.get_resource(&mine.as_str().into()).await.unwrap();
    let Ok(Value::Json(filters)) = mine.get(crate::standard_slots::mine_filter().0) else {
        panic!("no filters");
    };
    assert_eq!(filters.as_array().unwrap().len(), 1);
    slot::set_minting(false);
}
