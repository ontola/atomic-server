//! Sync per store handle: a handle has its own server session, and a write
//! through it goes out over that session, not another handle's. The server is
//! a recorder standing in for the hub (`SyncSession::set_test_sink`); the
//! transport itself is tested in `atomic_lib`.

use crate::api::resources::{AtomicStore, AtomicValue, Datatype, PropValue};
use crate::api::simple::tests::shared_drive;
use atomic_lib::{
    sync::outbox::{CommitRefused, CommitTransport},
    urls,
};
use atomic_lib::Storelike;
use std::sync::{Arc, Mutex};
use tokio_tungstenite::tungstenite;

/// A hub that records successful deliveries or asks the client to retry.
#[derive(Clone, Default)]
pub(super) struct Recorder {
    seen: Arc<Mutex<Vec<String>>>,
    busy: bool,
    origin: Option<&'static str>,
}

impl CommitTransport for Recorder {
    fn server_origin(&self) -> Option<&str> {
        self.origin
    }

    async fn post_commit(&mut self, commit_json: &str) -> Result<String, CommitRefused> {
        if self.busy {
            return Err(CommitRefused {
                code: atomic_lib::sync::protocol::error_code::BUSY,
                message: "retry later".into(),
            });
        }
        let mut seen = self.seen.lock().unwrap();
        seen.push(commit_json.to_string());
        Ok(format!("did:ad:commit:recorded-{}", seen.len()))
    }
}

impl Recorder {
    fn commits(&self) -> Vec<String> {
        self.seen.lock().unwrap().clone()
    }

    fn signed_by(&self, agent: &str) -> bool {
        let seen = self.commits();
        !seen.is_empty() && seen.iter().all(|json| json.contains(agent))
    }
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "atomic-bridge-session-{name}-{}-{}",
        std::process::id(),
        super::state::now_ms()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn open(dir: &std::path::Path) -> AtomicStore {
    AtomicStore::open(dir.to_string_lossy().into_owned(), None, None, None)
        .await
        .unwrap()
}

fn folder(name: &str, parent: &str) -> Vec<PropValue> {
    let text = |datatype, text: &str| AtomicValue {
        datatype,
        text: text.into(),
        items: vec![],
        props: vec![],
        unsupported_datatype: None,
    };
    vec![
        PropValue {
            property: urls::IS_A.into(),
            value: AtomicValue {
                items: vec![text(Datatype::Link, urls::FOLDER)],
                ..text(Datatype::Array, "")
            },
        },
        PropValue {
            property: urls::NAME.into(),
            value: text(Datatype::String, name),
        },
        PropValue {
            property: urls::PARENT.into(),
            value: text(Datatype::Link, parent),
        },
    ]
}

#[tokio::test]
async fn sign_out_cancels_an_unanswered_upgrade() {
    use tokio::time::{timeout, Duration};

    let dir = temp_dir("cancel");
    let store = open(&dir).await;
    store.setup("Alice".into()).await.unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let opening = store.open_ws_sync(origin, true);
    tokio::pin!(opening);
    let (mut stalled, _) = tokio::select! {
        accepted = listener.accept() => accepted.unwrap(),
        result = &mut opening => panic!("unexpected early result: {result:?}"),
    };
    timeout(Duration::from_secs(2), async {
        store.sign_out().await;
        assert!(opening.await.is_err());
        use tokio::io::AsyncReadExt;
        let _ = stalled.read_to_end(&mut Vec::new()).await;
    })
    .await
    .expect("sign-out must release the socket without waiting for the server");
    assert!(!store.is_syncing());
    assert!(store.agent_subject().is_none());
    assert!(store.drive().is_none());
    assert!(store.sync.origin().is_none());
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn a_write_goes_out_over_its_own_handles_session() {
    let dir = temp_dir("own");
    let (a, b) = (open(&dir).await, open(&dir).await);
    assert!(a.shares_store_with(&b), "one file, two handles");
    let (sa, sb) = (a.setup("Alice".into()).await.unwrap(), b.setup("Bob".into()).await.unwrap());
    // Nothing connected yet: the write waits in the outbox.
    assert!(!a.is_syncing() && !b.is_syncing());
    let queued = a
        .create_resource_with_values(folder("Offline", &sa.drive))
        .await
        .unwrap();
    assert!(a.node().outbox().has_pending(&queued));
    assert!(!a.push_pending().await, "no session, nothing sent");

    let (hub_a, hub_b) = (Recorder::default(), Recorder::default());
    a.sync.set_test_sink(hub_a.clone());
    b.sync.set_test_sink(hub_b.clone());
    assert!(a.sign_in("typo".into()).await.is_err());
    assert!(a.is_syncing() && b.is_syncing());

    // Opening a session sends what waited (here: the explicit push).
    assert!(a.push_pending().await);
    assert!(!a.node().outbox().has_pending(&queued));
    assert!(hub_a.signed_by(&sa.agent_subject));
    assert!(hub_b.commits().is_empty(), "b's session saw nothing of a's write");

    let before = hub_a.commits().len();
    let by_b = b
        .create_resource_with_values(folder("From Bob", &sb.drive))
        .await
        .unwrap();
    assert!(!b.node().outbox().has_pending(&by_b), "sent without being asked");
    assert!(hub_b.signed_by(&sb.agent_subject));
    assert_eq!(hub_a.commits().len(), before, "a's session saw nothing of b's write");

    // Closing a handle's session stops its writes going out; the other's
    // keeps working.
    b.close_ws_sync().await;
    assert!(!b.is_syncing() && a.is_syncing());
    let held = b
        .create_resource_with_values(folder("Held back", &sb.drive))
        .await
        .unwrap();
    assert!(b.node().outbox().has_pending(&held));
    b.sync.set_test_sink(Recorder { busy: true, ..Recorder::default() });
    assert!(!b.push_pending().await);
    assert!(b.is_syncing(), "a backlog does not mean the session closed");
    assert!(b.node().outbox().has_pending(&held));
    b.close_ws_sync().await;
    // Reconnect while the refused entry is backing off. No new save or
    // explicit push should be needed to wake delivery when it becomes due.
    let before_retry = hub_b.commits().len();
    let (keep_open, requests) = tokio::sync::mpsc::channel(1);
    let deliver = super::ws_sync::SyncSession::deliver(&b.db, hub_b.clone(), requests, || {
        std::future::ready([sb.drive.clone()].into())
    });
    let observe = async {
        while b.node().outbox().has_pending(&held) {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        drop(keep_open);
    };
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        tokio::join!(deliver, observe);
    }).await.expect("a deferred write needs no second save");
    assert!(hub_b.commits().len() > before_retry);
    assert!(hub_b.signed_by(&sb.agent_subject));
    let sent_by_b = hub_b.commits().len();
    a.create_resource_with_values(folder("More", &sa.drive))
        .await
        .unwrap();
    assert_eq!(hub_b.commits().len(), sent_by_b);
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn delivery_uses_the_servers_confirmed_drives_across_local_switches() {
    let dir = temp_dir("routes");
    let store = open(&dir).await;
    let a = store.setup("Alice".into()).await.unwrap().drive;
    let b = store.db.create_drive("Second").await.unwrap();
    let first = store.create_resource_with_values(folder("Offline A", &a)).await.unwrap();
    let second = store.create_resource_with_values(folder("Offline B", &b)).await.unwrap();
    let hub = Recorder::default();
    let deliver = |drives: std::collections::BTreeSet<String>| {
        let (_, requests) = tokio::sync::mpsc::channel(1);
        super::ws_sync::SyncSession::deliver(&store.db, hub.clone(), requests, move || {
            std::future::ready(drives.clone())
        })
    };
    deliver(Default::default()).await;
    assert!(hub.commits().is_empty(), "a socket alone grants no drive");
    store.set_drive(b.clone());
    deliver([a.clone()].into()).await;
    assert!(!store.node().outbox().has_pending(&first));
    assert!(store.node().outbox().has_pending(&second));
    assert!(hub.commits().iter().all(|json| json.contains(&first)));
    store.set_drive(a);
    deliver([b].into()).await;
    assert!(!store.node().outbox().has_pending(&second));
    assert!(hub.commits().iter().any(|json| json.contains(&second)));
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn a_peer_or_second_hub_cannot_acknowledge_a_servers_queued_writes() {
    use atomic_lib::sync::outbox::Outbox;

    let dir = temp_dir("server-route");
    let store = open(&dir).await;
    let drive = store.setup("Alice".into()).await.unwrap().drive;
    let note = store.create_resource_with_values(folder("Pending", &drive)).await.unwrap();
    let a = "https://a.example";
    let b = "https://b.example";
    assert!(Outbox::confirm_server(&store.db, &drive, a, true).await.unwrap());
    assert!(!Outbox::confirm_server(&store.db, &drive, b, false).await.unwrap());
    for origin in [None, Some(b)] {
        let mut other = Recorder { origin, ..Recorder::default() };
        Outbox::drain_drives(&store.db, &mut other, [&drive]).await.unwrap();
        assert!(other.commits().is_empty());
        assert!(store.node().outbox().has_pending(&note));
    }
    assert!(Outbox::confirm_server(&store.db, &drive, b, true).await.unwrap());
    let mut server = Recorder { origin: Some(b), ..Recorder::default() };
    Outbox::drain_drives(&store.db, &mut server, [&drive]).await.unwrap();
    assert!(!server.commits().is_empty());
    assert!(!store.node().outbox().has_pending(&note));
    std::fs::remove_dir_all(dir).ok();
}

#[tokio::test]
async fn handles_on_other_files_sync_independently() {
    let (dir_a, dir_b) = (temp_dir("file-a"), temp_dir("file-b"));
    let (a, b) = (open(&dir_a).await, open(&dir_b).await);
    let (sa, sb) = (a.setup("Alice".into()).await.unwrap(), b.setup("Bob".into()).await.unwrap());
    let (hub_a, hub_b) = (Recorder::default(), Recorder::default());
    a.sync.set_test_sink(hub_a.clone());
    b.sync.set_test_sink(hub_b.clone());
    a.create_resource_with_values(folder("A's", &sa.drive)).await.unwrap();
    b.create_resource_with_values(folder("B's", &sb.drive)).await.unwrap();
    assert!(hub_a.signed_by(&sa.agent_subject));
    assert!(hub_b.signed_by(&sb.agent_subject));
    std::fs::remove_dir_all(dir_a).ok();
    std::fs::remove_dir_all(dir_b).ok();
}

#[tokio::test]
async fn the_free_functions_are_the_default_handle() {
    let drive = shared_drive().await.to_string();
    // Closing the default session would also stop the real-server test's reconnect.
    let _guard = super::tests::PRIVATE_DRIVE.lock().await;
    let default = AtomicStore::global().unwrap();
    // A write by a free function waits in the outbox of the default store
    // while its session is closed, and `close_ws_sync` is safe without one.
    super::ws_sync::close_ws_sync().await;
    assert!(!default.is_syncing());
    let subject = crate::api::resources::create_resource_with_values(folder("Via free fn", &drive))
        .await
        .unwrap();
    assert!(default.node().outbox().has_pending(&subject));
    assert!(!default.push_pending().await);
    assert!(!super::ws_sync::drain_outbox(&default.db).await);
}

/// A real server session on a localhost WebSocket: `atomic_lib`'s engine over
/// `store`, without the HTTP server around it.
struct Hub {
    store: AtomicStore,
    origin: String,
}

struct HubSocket(tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>);

impl atomic_lib::sync::transport::AtomicTransport for HubSocket {
    async fn send(&mut self, frame: Vec<u8>) -> atomic_lib::errors::AtomicResult<()> {
        let sent =
            futures::SinkExt::send(&mut self.0, tungstenite::Message::Binary(frame.into())).await;
        sent.map_err(|e| e.to_string().into())
    }

    async fn recv(&mut self) -> atomic_lib::errors::AtomicResult<Option<Vec<u8>>> {
        while let Some(Ok(message)) = futures::StreamExt::next(&mut self.0).await {
            if let tungstenite::Message::Binary(frame) = message {
                return Ok(Some(frame.to_vec()));
            }
        }
        Ok(None)
    }
}

impl Hub {
    /// A hub that holds `subjects` of `from`, and who its agent is.
    async fn holding(name: &str, from: &AtomicStore, subjects: &[&str]) -> Hub {
        let store = open(&temp_dir(name)).await;
        store.setup(name.into()).await.unwrap();
        let agent = from.agent_subject().unwrap();
        for subject in std::iter::once(&agent.as_str()).chain(subjects) {
            let resource = from.db.get_resource(&(*subject).into()).await.unwrap();
            store
                .db
                .add_resource_opts(&resource, false, true, true)
                .await
                .unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let db = store.db.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let db = db.as_ref().clone();
                tokio::spawn(async move {
                    // A plain HTTP request gets no answer.
                    let Ok(stream) = tokio_tungstenite::accept_async(stream).await else { return };
                    let mut socket = HubSocket(stream);
                    let _ = atomic_lib::sync::session::SyncSession::new(db)
                        .serve(&mut socket)
                        .await;
                });
            }
        });
        Hub { store, origin }
    }

    async fn has(&self, subject: &str) -> bool {
        self.store.db.has_resource_locally(subject)
    }

    /// Whether `subject` arrives within five seconds.
    async fn receives(&self, subject: &str) -> bool {
        for _ in 0..200 {
            if self.has(subject).await {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        false
    }
}

fn server_of(store: &AtomicStore, drive: &str) -> Option<String> {
    atomic_lib::sync::outbox::Outbox::drive_server(&store.db, drive).unwrap()
}

/// What signing in does: the app starts on a server it guessed, and the
/// account then says where the drive really is.
#[tokio::test]
async fn an_account_or_a_choice_moves_a_drive_and_a_guess_does_not() {
    let device = open(&temp_dir("moves")).await;
    let drive = device.setup("Alice".into()).await.unwrap().drive;
    let guess = Hub::holding("guess", &device, &[&drive]).await;
    let account = Hub::holding("account", &device, &[&drive]).await;
    let empty = Hub::holding("empty", &device, &[]).await;

    device
        .open_ws_sync(guess.origin.clone(), false)
        .await
        .unwrap();
    assert_eq!(
        server_of(&device, &drive).as_deref(),
        Some(guess.origin.as_str())
    );

    device
        .open_ws_sync(account.origin.clone(), true)
        .await
        .unwrap();
    let edit = device
        .create_resource_with_values(folder("For the account", &drive))
        .await
        .unwrap();
    assert!(account.receives(&edit).await);
    assert!(!guess.has(&edit).await);

    // The guess again, as on a start with an old setting: the drive stays,
    // the caller hears it, and the edit waits for its own server.
    let refused = device
        .open_ws_sync(guess.origin.clone(), false)
        .await
        .unwrap_err();
    assert_eq!(refused.kind, crate::api::error::ErrorKind::NotFound);
    assert!(refused.message.contains(&account.origin), "{refused}");
    let waits = device
        .create_resource_with_values(folder("Waits", &drive))
        .await
        .unwrap();
    assert!(!device.push_pending().await);
    assert!(!guess.has(&waits).await);

    // The person switches to a server that does not have it: said, not hidden,
    // and the drive keeps its server.
    let missing = device
        .open_ws_sync(empty.origin.clone(), true)
        .await
        .unwrap_err();
    assert_eq!(missing.kind, crate::api::error::ErrorKind::NotFound);
    assert!(missing.message.contains("does not have this drive. Use"), "{missing}");
    assert!(
        device.is_syncing(),
        "connected, so the drive can be put there"
    );
    assert!(!empty.has(&waits).await);
    assert_eq!(
        server_of(&device, &drive).as_deref(),
        Some(account.origin.as_str())
    );

    // The person switches to one that does (a new address, or back).
    device
        .open_ws_sync(guess.origin.clone(), true)
        .await
        .unwrap();
    assert!(guess.receives(&waits).await);
    assert!(!account.has(&waits).await);
}

#[tokio::test]
async fn an_invitation_to_one_document_delivers_the_guests_edits() {
    let alice = open(&temp_dir("host")).await;
    let drive = alice.setup("Alice".into()).await.unwrap().drive;
    let doc = alice
        .create_resource_with_values(folder("Shared", &drive))
        .await
        .unwrap();
    let (bob_dir, lookup) = (temp_dir("guest"), |s: &str| atomic_lib::Subject::from(s));
    let bob = open(&bob_dir).await;
    let made = bob.setup("Bob".into()).await.unwrap();
    let mut shared = alice.db.get_resource(&lookup(&doc)).await.unwrap();
    for right in [urls::READ, urls::WRITE] {
        let guests = vec![made.agent_subject.clone().into()];
        shared
            .set_unsafe(right.into(), atomic_lib::Value::ResourceArray(guests))
            .unwrap();
    }
    alice
        .db
        .add_resource_opts(&shared, false, true, true)
        .await
        .unwrap();
    let hub = Hub::holding("invite-hub", &alice, &[&drive, &doc]).await;

    // Bob's own drive is on this device alone; only the invitation is there.
    bob.open_ws_sync(hub.origin.clone(), false)
        .await
        .unwrap_err();
    bob.sync.follow_drive(&bob.db, &doc).await.unwrap();
    assert!(
        !bob.db.has_resource_locally(&drive),
        "the guest may not read the drive"
    );
    let answer = bob
        .create_resource_with_values(folder("From Bob", &doc))
        .await
        .unwrap();
    assert!(hub.receives(&answer).await);
    assert_eq!(
        server_of(&bob, &made.drive),
        None,
        "his own drive stays his"
    );

    // Also in a new session, which nobody told about the invitation, and also
    // when an older version never recorded where the document lives.
    for (name, forget) in [("After a restart", false), ("After an upgrade", true)] {
        bob.close_ws_sync().await;
        if forget {
            atomic_lib::sync::outbox::Outbox::forget_server(&bob.db, &hub.origin).unwrap();
            let renamed = vec![folder(name, &doc).swap_remove(1)];
            bob.save_resource_changes(doc.clone(), renamed, vec![])
                .await
                .unwrap();
        }
        let _ = bob
            .open_ws_sync(hub.origin.clone(), false)
            .await;
        let later = bob
            .create_resource_with_values(folder(name, &doc))
            .await
            .unwrap();
        assert!(hub.receives(&later).await, "{name}");
    }
}

/// A document says itself which drive it is in. That must not lead the edits
/// of a drive this device holds to whoever serves the document.
#[tokio::test]
async fn a_document_cannot_claim_a_drive_of_the_guest() {
    let bob = open(&temp_dir("claimed")).await;
    let drive = bob.setup("Bob".into()).await.unwrap().drive;
    let private = bob
        .create_resource_with_values(folder("Private", &drive))
        .await
        .unwrap();
    let mallory = open(&temp_dir("mallory")).await;
    let hers = mallory.setup("Mallory".into()).await.unwrap().drive;
    let bait = mallory
        .create_resource_with_values(folder("Bait", &hers))
        .await
        .unwrap();
    let mut resource = mallory
        .db
        .get_resource(&bait.as_str().into())
        .await
        .unwrap();
    let everyone = vec![urls::PUBLIC_AGENT.into()];
    resource
        .set_unsafe(
            urls::READ.into(),
            atomic_lib::Value::ResourceArray(everyone),
        )
        .unwrap();
    resource
        .set_unsafe(
            urls::DRIVE_PROP.into(),
            atomic_lib::Value::AtomicUrl(drive.as_str().into()),
        )
        .unwrap();
    mallory
        .db
        .add_resource_opts(&resource, false, true, true)
        .await
        .unwrap();
    let hub = Hub::holding("mallory-hub", &mallory, &[&bait]).await;

    bob.open_ws_sync(hub.origin.clone(), false)
        .await
        .unwrap_err();
    assert!(bob.sync.follow_drive(&bob.db, &bait).await.is_err());
    assert!(!bob.db.has_resource_locally(&bait), "nothing stays of it");
    assert_eq!(server_of(&bob, &drive), None);
    assert!(!bob.push_pending().await);
    assert!(!hub.has(&private).await);
}

/// Drive 2 was moved to another server; its old one still has a copy. Going
/// back there for drive 1 must not take drive 2 along.
#[tokio::test]
async fn switching_for_one_drive_leaves_the_others_where_they_are() {
    let device = open(&temp_dir("one-drive")).await;
    let first = device.setup("Alice".into()).await.unwrap().drive;
    let second = device.db.create_drive("Second").await.unwrap();
    let old = Hub::holding("both", &device, &[&first, &second]).await;
    let new = Hub::holding("second", &device, &[&second]).await;

    device
        .open_ws_sync(old.origin.clone(), true)
        .await
        .unwrap();
    device.sync.follow_drive(&device.db, &second).await.unwrap();
    assert_eq!(server_of(&device, &second).as_ref(), Some(&old.origin));
    // What "Sync drive here" records.
    atomic_lib::sync::outbox::Outbox::confirm_server(&device.db, &second, &new.origin, true)
        .await
        .unwrap();

    device
        .open_ws_sync(old.origin.clone(), true)
        .await
        .unwrap();
    assert!(device.sync.follow_drive(&device.db, &second).await.is_err());
    assert_eq!(server_of(&device, &first).as_ref(), Some(&old.origin));
    assert_eq!(server_of(&device, &second).as_ref(), Some(&new.origin));
}

/// A page of a drive on another server than the one in use: it is fetched from
/// there, with what it sits in, and the session stays where it is.
#[tokio::test]
async fn a_missing_page_comes_from_its_drives_server_without_switching() {
    use atomic_lib::{host::Lookup, sync::outbox::Outbox};

    let alice = open(&temp_dir("far-owner")).await;
    let far = alice.setup("Alice".into()).await.unwrap().drive;
    let list = alice.create_resource_with_values(folder("List", &far)).await.unwrap();
    let page = alice.create_resource_with_values(folder("Task", &list)).await.unwrap();
    let hidden = alice.create_resource_with_values(folder("Hidden", &far)).await.unwrap();
    let bob = open(&temp_dir("far-reader")).await;
    let made = bob.setup("Bob".into()).await.unwrap();
    // Bob may read the list and what is in it, not the rest of the drive.
    let mut shared = alice.db.get_resource(&list.as_str().into()).await.unwrap();
    let readers = vec![made.agent_subject.clone().into()];
    shared
        .set_unsafe(urls::READ.into(), atomic_lib::Value::ResourceArray(readers))
        .unwrap();
    alice.db.add_resource_opts(&shared, false, true, true).await.unwrap();
    let theirs = Hub::holding("far-hub", &alice, &[&far, &list, &page, &hidden]).await;
    let own = Hub::holding("near-hub", &bob, &[&made.drive]).await;
    bob.open_ws_sync(own.origin.clone(), true).await.unwrap();
    Outbox::confirm_server(&bob.db, &far, &theirs.origin, true).await.unwrap();

    let ask = |subject: String, server: Option<String>| {
        let bob = &bob;
        async move { bob.sync.fetch_missing(&bob.db, &subject, server.as_deref()).await }
    };
    // The server in use does not have it.
    assert_eq!(ask(page.clone(), None).await, Lookup::NotFound);
    assert!(!bob.db.has_resource_locally(&page));

    // As the page asks it: by the drive.
    let answer = bob
        .embed_call("fetchMissing".into(), serde_json::json!([page, far]).to_string())
        .await
        .unwrap();
    assert_eq!(answer, "\"found\"");
    assert!(bob.db.has_resource_locally(&page));
    assert!(bob.db.has_resource_locally(&list), "with what it sits in");
    assert!(bob.is_syncing());
    assert_eq!(bob.sync.origin().as_ref(), Some(&own.origin));
    assert_eq!(server_of(&bob, &made.drive).as_ref(), Some(&own.origin));

    let server = Some(theirs.origin.clone());
    assert_eq!(ask(hidden.clone(), server.clone()).await, Lookup::Refused);
    assert!(!bob.db.has_resource_locally(&hidden));
    assert_eq!(ask("atomic:nowhere".into(), server).await, Lookup::NotFound);
    let nobody = Some("http://127.0.0.1:9".to_string());
    assert_eq!(ask(hidden, nobody).await, Lookup::Unreachable);
}

/// An app's values are kept under hashed Properties. The definition that names
/// one can be missing on a device that holds only part of the drive.
#[tokio::test]
async fn a_missing_property_definition_comes_from_the_drives_server() {
    use atomic_lib::{property_identity::property_id, sync::outbox::Outbox, Value};

    let owner = open(&temp_dir("term-owner")).await;
    let drive = owner.setup("Owner".into()).await.unwrap().drive;
    let id = property_id(&drive, "entrypoint", urls::ATOMIC_URL).unwrap();
    let mut term = atomic_lib::Resource::new(id.clone());
    for (property, value) in [
        (urls::PARENT, Value::AtomicUrl(drive.as_str().into())),
        (urls::DRIVE_PROP, Value::AtomicUrl(drive.as_str().into())),
        (urls::SHORTNAME, Value::Slug("entrypoint".into())),
        (urls::DATATYPE_PROP, Value::AtomicUrl(urls::ATOMIC_URL.into())),
    ] {
        term.set_unsafe(property.into(), value).unwrap();
    }
    owner.db.add_resource_opts(&term, false, true, true).await.unwrap();
    let theirs = Hub::holding("term-hub", &owner, &[&drive, &id]).await;

    let device = open(&temp_dir("term-device")).await;
    device.setup("Reader".into()).await.unwrap();
    Outbox::confirm_server(&device.db, &drive, &theirs.origin, true)
        .await
        .unwrap();
    assert!(!device.db.has_resource_locally(&id));

    let answer = device
        .embed_call("fetchMissing".into(), serde_json::json!([id, drive]).to_string())
        .await
        .unwrap();
    assert_eq!(answer, "\"found\"");
    let read = device
        .embed_call(
            "getResourcesWithSnapshots".into(),
            serde_json::json!([[id]]).to_string(),
        )
        .await
        .unwrap();
    assert!(read.contains("entrypoint"), "{read}");
}

/// One page brings the root of its drive along. The rest of that drive still
/// has to come, so the drive does not count as here.
#[tokio::test]
async fn a_drive_of_which_only_a_page_came_is_still_looked_for() {
    use atomic_lib::{host::Lookup, sync::first_transfer};

    let owner = open(&temp_dir("page-owner")).await;
    let far = owner.setup("Owner".into()).await.unwrap().drive;
    let page = owner.create_resource_with_values(folder("Page", &far)).await.unwrap();
    let device = open(&temp_dir("page-device")).await;
    let made = device.setup("Reader".into()).await.unwrap();
    let mut root = owner.db.get_resource(&far.as_str().into()).await.unwrap();
    let readers = vec![made.agent_subject.clone().into()];
    root.set_unsafe(urls::READ.into(), atomic_lib::Value::ResourceArray(readers))
        .unwrap();
    owner.db.add_resource_opts(&root, false, true, true).await.unwrap();
    let theirs = Hub::holding("page-hub", &owner, &[&far, &page]).await;

    let server = Some(theirs.origin.as_str());
    let answer = device.sync.fetch_missing(&device.db, &page, server).await;
    assert_eq!(answer, Lookup::Found);
    assert!(device.db.has_resource_locally(&far));
    assert!(first_transfer::is_unfinished(&device.db, &far));
    // Not every minute: nobody has begun to send the rest.
    assert!(!first_transfer::is_cut_off(&device.db, &far));
}

/// The old server accepted this edit, so it is in no queue any more. The new
/// one has an older copy of the drive.
#[tokio::test]
async fn a_new_server_gets_what_the_old_one_had_accepted() {
    let device = open(&temp_dir("accepted")).await;
    let drive = device.setup("Alice".into()).await.unwrap().drive;
    let old = Hub::holding("accepted-old", &device, &[&drive]).await;
    let new = Hub::holding("accepted-new", &device, &[&drive]).await;
    device
        .open_ws_sync(old.origin.clone(), false)
        .await
        .unwrap();
    let edit = device
        .create_resource_with_values(folder("Accepted", &drive))
        .await
        .unwrap();
    assert!(old.receives(&edit).await);
    assert!(device.push_pending().await, "nothing is waiting");

    device
        .open_ws_sync(new.origin.clone(), true)
        .await
        .unwrap();
    assert!(new.receives(&edit).await);
}

/// A server that has something else under the drive's id does not serve it.
#[tokio::test]
async fn an_answer_that_is_not_the_drive_does_not_record_a_server() {
    let device = open(&temp_dir("other-answer")).await;
    let drive = device.setup("Alice".into()).await.unwrap().drive;
    let hub = Hub::holding("other-answer-hub", &device, &[]).await;
    let mut other = atomic_lib::Resource::new(drive.clone());
    for (property, value) in [
        (urls::NAME, atomic_lib::Value::String("Not a drive".into())),
        (
            urls::READ,
            atomic_lib::Value::ResourceArray(vec![urls::PUBLIC_AGENT.into()]),
        ),
    ] {
        other.set_unsafe(property.into(), value).unwrap();
    }
    hub.store
        .db
        .add_resource_opts(&other, false, true, true)
        .await
        .unwrap();

    let refused = device
        .open_ws_sync(hub.origin.clone(), true)
        .await
        .unwrap_err();
    assert!(refused.message.contains("something else"), "{refused}");
    assert_eq!(server_of(&device, &drive), None);
}

/// The guest does not hold the drive, so nothing confirms that a second server
/// with the same document keeps it.
#[tokio::test]
async fn a_followed_document_does_not_move_a_drive_the_guest_lacks() {
    let alice = open(&temp_dir("two-hosts")).await;
    let drive = alice.setup("Alice".into()).await.unwrap().drive;
    let doc = alice
        .create_resource_with_values(folder("Shared", &drive))
        .await
        .unwrap();
    let mut shared = alice.db.get_resource(&doc.as_str().into()).await.unwrap();
    let everyone = vec![urls::PUBLIC_AGENT.into()];
    shared
        .set_unsafe(
            urls::READ.into(),
            atomic_lib::Value::ResourceArray(everyone),
        )
        .unwrap();
    alice
        .db
        .add_resource_opts(&shared, false, true, true)
        .await
        .unwrap();
    let first = Hub::holding("doc-first", &alice, &[&drive, &doc]).await;
    let second = Hub::holding("doc-second", &alice, &[&drive, &doc]).await;

    let bob = open(&temp_dir("two-hosts-guest")).await;
    bob.setup("Bob".into()).await.unwrap();
    let _ = bob
        .open_ws_sync(first.origin.clone(), false)
        .await;
    bob.sync.follow_drive(&bob.db, &doc).await.unwrap();
    assert_eq!(server_of(&bob, &drive).as_ref(), Some(&first.origin));
    let _ = bob
        .open_ws_sync(second.origin.clone(), false)
        .await;
    assert!(bob.sync.follow_drive(&bob.db, &doc).await.is_err());
    assert_eq!(server_of(&bob, &drive).as_ref(), Some(&first.origin));
    assert!(bob.db.has_resource_locally(&doc), "it was here before");

    // Someone who knows the drive's server, but has nothing of it yet.
    let carol = open(&temp_dir("two-hosts-other")).await;
    carol.setup("Carol".into()).await.unwrap();
    atomic_lib::sync::outbox::Outbox::confirm_server(&carol.db, &drive, &first.origin, true)
        .await
        .unwrap();
    let _ = carol.open_ws_sync(second.origin.clone(), false).await;
    assert!(carol.sync.follow_drive(&carol.db, &doc).await.is_err());
    assert!(!carol.db.has_resource_locally(&doc));
    let _ = carol.open_ws_sync(first.origin.clone(), false).await;
    carol.sync.follow_drive(&carol.db, &doc).await.unwrap();
    assert!(carol.db.has_resource_locally(&doc));
}

/// Another device renames `subject` on the server.
async fn rename_at(hub: &Hub, subject: &str, name: &str) {
    let resource = hub.store.db.get_resource(&subject.into()).await.unwrap();
    let state = resource.materialized_state().unwrap();
    let doc = atomic_lib::loro::AtomicLoroDoc::from_snapshot(&state).unwrap();
    doc.set_property(urls::NAME, &atomic_lib::Value::String(name.into()))
        .unwrap();
    doc.commit();
    atomic_lib::sync::ws_apply::apply_state_update(&hub.store.db, subject, &doc.export_snapshot())
        .await
        .unwrap();
}

async fn name_of(store: &AtomicStore, subject: &str) -> String {
    let resource = store.db.get_resource(&subject.into()).await.unwrap();
    resource.get(urls::NAME).unwrap().to_string()
}

/// Following a drive that is here already brings what changed on its server:
/// the root at once, the rest with the catch-up.
#[tokio::test]
async fn a_followed_drive_catches_up_with_its_server() {
    let device = open(&temp_dir("catch-up")).await;
    let drive = device.setup("Alice".into()).await.unwrap().drive;
    let page = device.create_resource_with_values(folder("Page", &drive)).await.unwrap();
    let hub = Hub::holding("catch-up-hub", &device, &[&drive, &page]).await;
    rename_at(&hub, &drive, "Renamed drive").await;
    rename_at(&hub, &page, "Renamed page").await;

    device.open_ws_sync(hub.origin.clone(), false).await.unwrap();
    assert_eq!(name_of(&device, &drive).await, "Renamed drive");
    device.sync.follow_and_catch_up(&device.db, &drive).await.unwrap();
    for _ in 0..200 {
        if name_of(&device, &page).await == "Renamed page" {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("the catch-up did not arrive");
}

/// What was found in a drive nobody follows here is refreshed when it is
/// fetched again, also when this account cannot read the drive itself. A page
/// of a drive without a server stays as it is.
#[tokio::test]
async fn fetching_again_refreshes_what_came_from_that_server() {
    use atomic_lib::host::Lookup;

    let device = open(&temp_dir("again")).await;
    let made = device.setup("Reader".into()).await.unwrap();
    let kept = device.create_resource_with_values(folder("Kept", &made.drive)).await.unwrap();
    let readers = || atomic_lib::Value::ResourceArray(vec![made.agent_subject.clone().into()]);
    for root_is_readable in [true, false] {
        let owner = open(&temp_dir("again-owner")).await;
        let far = owner.setup("Owner".into()).await.unwrap().drive;
        let page = owner.create_resource_with_values(folder("Page", &far)).await.unwrap();
        let shared = if root_is_readable { &far } else { &page };
        let mut resource = owner.db.get_resource(&shared.as_str().into()).await.unwrap();
        resource.set_unsafe(urls::READ.into(), readers()).unwrap();
        owner.db.add_resource_opts(&resource, false, true, true).await.unwrap();
        let hub = Hub::holding("again-hub", &owner, &[&far, &page]).await;
        let fetch = |subject: String| {
            let (device, server) = (&device, hub.origin.as_str());
            async move { device.sync.fetch_missing(&device.db, &subject, Some(server)).await }
        };

        assert_eq!(fetch(page.clone()).await, Lookup::Found);
        assert_eq!(device.db.has_resource_locally(&far), root_is_readable);
        assert_eq!(server_of(&device, &far), None, "edits do not go there");
        rename_at(&hub, &page, "Renamed").await;
        assert_eq!(fetch(page.clone()).await, Lookup::Found);
        assert_eq!(name_of(&device, &page).await, "Renamed");

        // The rest of the drive arrives in another way, without a server.
        if !root_is_readable {
            let root = owner.db.get_resource(&far.as_str().into()).await.unwrap();
            let root = root.materialized_state().unwrap();
            atomic_lib::sync::ws_apply::apply_state_update(&device.db, &far, &root)
                .await
                .unwrap();
        }
        atomic_lib::sync::first_transfer::completed(&device.db, &far, "", true).unwrap();
        rename_at(&hub, &page, "Renamed again").await;
        fetch(page.clone()).await;
        // Its server is known once it answers for the drive itself.
        let (name, server) = match root_is_readable {
            true => ("Renamed again", Some(&hub.origin)),
            false => ("Renamed", None),
        };
        assert_eq!(name_of(&device, &page).await, name);
        assert_eq!(server_of(&device, &far).as_ref(), server);

        let mut copy = device.db.get_resource(&kept.as_str().into()).await.unwrap();
        copy.set_unsafe(urls::READ.into(), readers()).unwrap();
        hub.store.db.add_resource_opts(&copy, false, true, true).await.unwrap();
        rename_at(&hub, &kept, "Something else").await;
        fetch(kept.clone()).await;
        assert_eq!(name_of(&device, &kept).await, "Kept");
        assert_eq!(server_of(&device, &made.drive), None);
    }
}

/// A drive of which a part is here, from before servers were recorded. What is
/// missing comes from the server in use when that has the drive.
#[tokio::test]
async fn a_missing_part_of_a_drive_without_a_recorded_server_arrives() {
    use atomic_lib::host::Lookup;

    let device = open(&temp_dir("part")).await;
    let made = device.setup("Reader".into()).await.unwrap();
    let owner = open(&temp_dir("part-owner")).await;
    let far = owner.setup("Owner".into()).await.unwrap().drive;
    let here = owner.create_resource_with_values(folder("Here", &far)).await.unwrap();
    let list = owner.create_resource_with_values(folder("List", &far)).await.unwrap();
    let page = owner.create_resource_with_values(folder("Page", &list)).await.unwrap();
    let mut root = owner.db.get_resource(&far.as_str().into()).await.unwrap();
    let readers = vec![made.agent_subject.clone().into()];
    root.set_unsafe(urls::READ.into(), atomic_lib::Value::ResourceArray(readers))
        .unwrap();
    owner.db.add_resource_opts(&root, false, true, true).await.unwrap();
    for subject in [&far, &here] {
        let resource = owner.db.get_resource(&subject.as_str().into()).await.unwrap();
        device.db.add_resource_opts(&resource, false, true, true).await.unwrap();
    }

    // The server in use has a page of the drive, but not the drive.
    let other = Hub::holding("part-other", &owner, &[&page]).await;
    let mut shared = other.store.db.get_resource(&page.as_str().into()).await.unwrap();
    let readers = vec![made.agent_subject.clone().into()];
    shared
        .set_unsafe(urls::READ.into(), atomic_lib::Value::ResourceArray(readers))
        .unwrap();
    other.store.db.add_resource_opts(&shared, false, true, true).await.unwrap();
    device.open_ws_sync(other.origin.clone(), true).await.ok();
    device.sync.fetch_missing(&device.db, &page, None).await;
    assert_eq!(server_of(&device, &far), None);

    let hub = Hub::holding("part-hub", &owner, &[&far, &here, &list, &page]).await;
    device.open_ws_sync(hub.origin.clone(), true).await.ok();
    assert_eq!(server_of(&device, &far), None, "nobody opened the drive yet");
    let args = serde_json::json!([list, far]).to_string();
    let answer = device.embed_call("fetchMissing".into(), args).await.unwrap();
    assert_eq!(answer, "\"found\"");
    let answer = device.sync.fetch_missing(&device.db, &page, None).await;
    assert_eq!(answer, Lookup::Found);
    assert!(device.db.has_resource_locally(&list));
    assert_eq!(server_of(&device, &far).as_ref(), Some(&hub.origin));
}

/// Someone moves a page to a drive on another server. The session is on one
/// server at a time; the page follows once it is on the new one.
#[tokio::test]
async fn a_page_moved_to_a_drive_on_another_server_arrives() {
    use atomic_lib::sync::outbox::Outbox;

    let owner = open(&temp_dir("move-owner")).await;
    let from = owner.setup("Owner".into()).await.unwrap().drive;
    let to = owner.db.create_drive("To").await.unwrap();
    let page = owner.create_resource_with_values(folder("Page", &from)).await.unwrap();
    let device = open(&temp_dir("move-reader")).await;
    let reader = device.setup("Reader".into()).await.unwrap().agent_subject;
    for drive in [&from, &to] {
        let mut root = owner.db.get_resource(&drive.as_str().into()).await.unwrap();
        let readers = atomic_lib::Value::ResourceArray(vec![reader.clone().into()]);
        root.set_unsafe(urls::READ.into(), readers).unwrap();
        owner.db.add_resource_opts(&root, false, true, true).await.unwrap();
    }
    let old = Hub::holding("move-old", &owner, &[&from]).await;
    let new = Hub::holding("move-new", &owner, &[&to]).await;
    let parent = || async {
        let page = device.db.get_resource(&page.as_str().into()).await.ok()?;
        Some(page.get(urls::PARENT).unwrap().to_string())
    };
    let sync = |hub: &Hub, drive: &str| {
        let (origin, drive) = (hub.origin.clone(), drive.to_string());
        let device = &device;
        async move {
            // The reader's own drive is on neither.
            let _ = device.open_ws_sync(origin, false).await;
            device.sync.follow_and_catch_up(&device.db, &drive).await.unwrap();
        }
    };
    let parent = &parent;
    let arrives = |drive: String| async move {
        for _ in 0..200 {
            if parent().await.as_ref() == Some(&drive) {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        false
    };
    owner.open_ws_sync(old.origin.clone(), true).await.unwrap();
    assert!(old.receives(&page).await);
    assert!(owner.push_pending().await);
    sync(&old, &from).await;
    assert!(arrives(from.clone()).await);

    Outbox::confirm_server(&owner.db, &to, &new.origin, true).await.unwrap();
    let parent_is = vec![folder("Page", &to).swap_remove(2)];
    owner.save_resource_changes(page.clone(), parent_is, vec![]).await.unwrap();
    owner.close_ws_sync().await;
    let _ = owner.open_ws_sync(new.origin.clone(), false).await;
    assert!(new.receives(&page).await);

    sync(&new, &to).await;
    assert!(arrives(to.clone()).await);
    // The old server was never told.
    sync(&old, &from).await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert!(arrives(to).await);
}

/// A phone on a hub that serves its drive, for the background runs below.
async fn phone_and_hub(name: &str) -> (AtomicStore, Hub) {
    let phone = open(&temp_dir(name)).await;
    let drive = phone.setup("Phone".into()).await.unwrap().drive;
    let hub = Hub::holding(&format!("{name}-hub"), &phone, &[&drive]).await;
    (phone, hub)
}

#[tokio::test]
async fn a_background_run_closes_only_what_it_opened() {
    let (phone, hub) = phone_and_hub("run-own").await;
    let away = || false;

    assert!(phone.sync.begin_run(1, away));
    phone.open_session(&hub.origin, false, Some(1)).await.unwrap();
    assert!(phone.is_syncing());
    phone.sync.close_run(1);
    assert!(!phone.is_syncing());

    // The next one in the same process: the agent is still there, the session
    // is not.
    assert!(phone.agent_subject().is_some());
    assert!(phone.sync.begin_run(2, away));
    phone.open_session(&hub.origin, false, Some(2)).await.unwrap();
    // Another run's end is not this one's.
    phone.sync.close_run(1);
    assert!(phone.is_syncing());

    // Run 2 was stopped before it could close; run 3 cleans up after it.
    assert!(phone.sync.begin_run(3, away));
    phone.open_session(&hub.origin, false, Some(3)).await.unwrap();
    phone.sync.close_run(3);
    assert!(!phone.is_syncing());

    // An app in the background had a session: it has one after the run.
    phone.open_ws_sync(hub.origin.clone(), false).await.unwrap();
    assert!(phone.sync.begin_run(4, away));
    phone.open_session(&hub.origin, false, Some(4)).await.unwrap();
    phone.sync.close_run(4);
    assert!(phone.is_syncing());
}

#[tokio::test]
async fn an_app_that_opens_during_a_background_run_keeps_its_session() {
    let (phone, hub) = phone_and_hub("run-app").await;
    let away = || false;

    // It signs in while the run is catching up.
    assert!(phone.sync.begin_run(1, away));
    phone.open_session(&hub.origin, false, Some(1)).await.unwrap();
    phone.open_ws_sync(hub.origin.clone(), false).await.unwrap();
    phone.sync.close_run(1);
    assert!(phone.is_syncing());

    // It is open already.
    assert!(!phone.sync.begin_run(2, || true));
    assert!(phone.is_syncing());

    // It comes between the start of the run and its connection.
    phone.close_ws_sync().await;
    assert!(phone.sync.begin_run(3, away));
    phone.open_ws_sync(hub.origin.clone(), false).await.unwrap();
    assert!(phone.open_session(&hub.origin, false, Some(3)).await.is_err());
    phone.sync.close_run(3);
    assert!(phone.is_syncing());

    // It is in the foreground, but has not signed in again (yet).
    phone.close_ws_sync().await;
    assert!(phone.sync.begin_run(4, away));
    phone.sync.keep_open();
    phone.open_session(&hub.origin, false, Some(4)).await.unwrap();
    phone.sync.close_run(4);
    assert!(phone.is_syncing());

    // Signed out during a run: the run does not connect again.
    assert!(phone.sync.begin_run(5, away));
    phone.sync.leave_account();
    assert!(phone.open_session(&hub.origin, false, Some(5)).await.is_err());
    assert!(!phone.is_syncing());
}

/// Being told of a share, and reading that, puts nothing on someone's lists.
/// Opening it does, while they may read it.
#[tokio::test]
async fn a_share_is_listed_when_its_notification_is_opened() {
    use crate::host::ShortWaitPusher;
    use atomic_lib::{host::lists::private_drive_list, Value};

    let alice = open(&temp_dir("share-owner")).await;
    let made = alice.setup("Alice".into()).await.unwrap();
    let household = alice.db.create_drive("Household").await.unwrap();
    let page = alice
        .create_resource_with_values(folder("Groceries", &household))
        .await
        .unwrap();
    let hidden = alice
        .create_resource_with_values(folder("Diary", &household))
        .await
        .unwrap();
    let bob = open(&temp_dir("share-reader")).await;
    let reader = bob.setup("Bob".into()).await.unwrap();
    let mut shared = alice.db.get_resource(&page.as_str().into()).await.unwrap();
    let readers = vec![reader.agent_subject.clone().into()];
    shared
        .set_unsafe(urls::READ.into(), Value::ResourceArray(readers))
        .unwrap();
    alice.db.add_resource_opts(&shared, false, true, true).await.unwrap();
    let hub = Hub::holding("share-hub", &alice, &[&household, &page, &hidden]).await;
    // Bob's private drive is on no server.
    let _ = bob.open_ws_sync(hub.origin.clone(), true).await;

    // The page was shared, and another one that he lost access to since.
    let share = |subject: &str, name: &str| {
        serde_json::json!({
            "subject": subject, "name": name, "by": made.agent_subject,
            "at": 1, "commit": format!("atomic:commit:{name}"),
        })
    };
    let answer = serde_json::json!({
        "shares": [share(&page, "Groceries"), share(&hidden, "Diary")]
    });
    let (node, pusher) = (bob.node(), ShortWaitPusher(bob.pusher()));
    let sources = atomic_lib::host::news::Sources {
        node: &node,
        pusher: &pusher,
        conversations: &bob.conversations,
        chat_rooms: &bob.chat_rooms,
        profiles: &bob.profiles,
    };
    bob.news.record_shares(sources, &answer.to_string()).await.unwrap();

    let lists = || async {
        let shared = private_drive_list(&bob.db, urls::SHARED_WITH_ME).await;
        let drives = private_drive_list(&bob.db, urls::DRIVES).await;
        (shared.unwrap(), drives.unwrap().contains(&household))
    };
    let list = bob.list_notifications(10).await.unwrap();
    let list: Vec<serde_json::Value> = serde_json::from_str(&list).unwrap();
    assert_eq!(list.len(), 2);
    for notification in &list {
        let subject = notification["subject"].as_str().unwrap().to_string();
        bob.mark_notification_read(subject).await.unwrap();
    }
    bob.sync.fetch_missing(&bob.db, &page, None).await;
    assert!(bob.db.has_resource_locally(&page), "looked at by hand");
    assert_eq!(lists().await, (vec![], false));

    for notification in &list {
        let subject = notification["subject"].as_str().unwrap().to_string();
        bob.open_notification(subject).await.unwrap();
    }
    assert_eq!(lists().await, (vec![page], true));
}
