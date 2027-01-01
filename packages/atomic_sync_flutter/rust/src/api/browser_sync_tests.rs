//! Two devices of one person, the other one a plain `WebRtcSync` as in a
//! browser, and a signalling service that does what the hosted one does.

use super::super::resources::AtomicStore;
use super::*;
use crate::api::simple::{peers, tests::shared_drive, tests::PRIVATE_DRIVE};
use atomic_lib::invite_token::InviteToken;
use atomic_lib::sync::outbox::Outbox;
use atomic_lib::sync::webrtc::{Options, WebRtcSync};
use atomic_lib::{urls, Storelike};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

type Rooms = Arc<Mutex<HashMap<String, HashMap<String, mpsc::UnboundedSender<String>>>>>;

async fn signalling() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let portal = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let rooms = Rooms::default();
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(introduce(socket, rooms.clone()));
        }
    });
    portal
}

async fn introduce(socket: TcpStream, rooms: Rooms) -> Option<()> {
    let mut socket = tokio_tungstenite::accept_async(socket).await.ok()?;
    let join: Json = serde_json::from_str(socket.next().await?.ok()?.to_text().ok()?).ok()?;
    let (room, own) = (join["room"].as_str()?, join["peer"].as_str()?);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let joined = {
        let mut rooms = rooms.lock().unwrap();
        let peers = rooms.entry(room.into()).or_default();
        for other in peers.values() {
            let _ = other.send(json!({"type": "peer", "peer": own}).to_string());
        }
        let joined = json!({"type": "joined", "peers": peers.keys().collect::<Vec<_>>()});
        peers.insert(own.into(), tx);
        joined
    };
    socket.send(Message::text(joined.to_string())).await.ok()?;
    loop {
        tokio::select! {
            message = socket.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    let mut message: Json = serde_json::from_str(&text).ok()?;
                    message["from"] = own.into();
                    let to = message["to"].as_str()?.to_string();
                    if let Some(peer) = rooms.lock().unwrap()[room].get(&to) {
                        let _ = peer.send(message.to_string());
                    }
                }
                Some(Ok(_)) => {}
                _ => break,
            },
            Some(text) = rx.recv() => socket.send(Message::text(text)).await.ok()?,
        }
    }
    let mut rooms = rooms.lock().unwrap();
    let peers = rooms.get_mut(room)?;
    peers.remove(own);
    for other in peers.values() {
        let _ = other.send(json!({"type": "left", "peer": own}).to_string());
    }
    Some(())
}

async fn device(name: &str) -> AtomicStore {
    let name = format!("atomic-browser-sync-{name}-{}", std::process::id());
    let dir = std::env::temp_dir().join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    AtomicStore::open(dir.to_string_lossy().into(), None, None, None).await.unwrap()
}

async fn eventually(what: &str, check: impl Fn() -> bool) {
    for _ in 0..600 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("never happened: {what}");
}

fn options(portal: &str) -> BrowserSyncOptions {
    // No outside address is needed, or contacted.
    BrowserSyncOptions { portal: portal.into(), max_drives: None, ice_servers: Some(vec![]) }
}

fn listed(store: &AtomicStore, home: &str) -> Vec<String> {
    let home = store.db.get_resource_shallow(&home.into()).ok();
    let drives = home.and_then(|home| home.get(urls::DRIVES).ok()?.to_subjects(None).ok());
    drives.unwrap_or_default()
}

/// The account of a new device is only in a browser: the browser's private
/// drive arrives, and a drive that was made here before it is listed then.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_device_gets_the_account_from_a_browser() {
    // The app's own store, which tells which devices are connected.
    shared_drive().await;
    // No other device connects meanwhile.
    let _guard = PRIVATE_DRIVE.lock().await;
    let portal = signalling().await;
    let other = device("browser").await;
    let made = other.setup("Alice".into()).await.unwrap();
    let home = made.drive;
    let second = other.db.create_drive("Second").await.unwrap();

    let new = device("new").await;
    assert!(new.load_agent(made.agent_secret).await.unwrap().needs_sync);
    let waits = new.db.create_drive("Made while waiting").await.unwrap();
    assert!(listed(&new, &home).is_empty(), "never write a list we do not hold");

    // Nothing runs before it was asked for.
    assert!(new.browser_sync_statuses().is_empty());
    let (told, mut heard) = mpsc::unbounded_channel();
    tokio::spawn(native::watch(new.db.clone(), move |now| told.send(now).is_ok()));
    assert_eq!(heard.recv().await.unwrap(), []);

    new.start_browser_sync(options(&portal)).await.unwrap();
    let service = native::running(&new.db).unwrap();
    new.start_browser_sync(options(&portal)).await.unwrap();
    assert!(Arc::ptr_eq(&service, &native::running(&new.db).unwrap()));

    let browser = Options {
        portal: Some(portal.clone()),
        ice_servers: Some(vec![]),
        ..Default::default()
    };
    let browser = WebRtcSync::start(other.db.as_ref().clone(), browser);
    let lists = |store: &AtomicStore, drive: &str| {
        listed(store, &home).iter().any(|listed| key(listed) == key(drive))
    };
    eventually("both drives are listed here", || lists(&new, &second) && lists(&new, &waits)).await;
    eventually("the other drive is here", || new.db.has_resource_locally(&second)).await;
    eventually("the browser has it too", || lists(&other, &waits)).await;

    // It counts as a device, everywhere devices are shown.
    eventually("the browser counts", || linked_to(&new.db, &home) == 1).await;
    assert!(linked_drives(&new.db).iter().any(|drive| key(drive) == key(&home)));
    let search: Json = serde_json::from_str(&peers::peer_search_status()).unwrap();
    assert_eq!((&search["state"], &search["devices"]), (&json!("connected"), &json!(1)));
    let rows: Json = serde_json::from_str(&peers::live_unsaved_peers_json()).unwrap();
    assert!(rows.as_array().unwrap().contains(&json!({"node_id": "", "name": ""})));

    new.stop_browser_sync().await;
    assert!(new.browser_sync_statuses().is_empty());
    let last = async {
        let mut connected = false;
        while let Some(now) = heard.recv().await {
            connected |= now.iter().any(|status| status.connected > 0);
            if connected && now.is_empty() {
                return;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), last).await.expect("told of both");
    browser.stop().await;
}

/// A drive with a server gets no room, and that follows a change of server.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_drive_that_a_server_carries_is_left_out() {
    let store = device("carried").await;
    let home = store.setup("Alice".into()).await.unwrap().drive;
    let carried = store.db.create_drive("Carried").await.unwrap();
    let server = "https://carried.example";
    assert!(Outbox::confirm_server(&store.db, &carried, server, true).await.unwrap());
    store.start_browser_sync(options(&signalling().await)).await.unwrap();

    let same = crate::api::simple::sync::same_drive;
    let has_room = |drive: &str| {
        store.browser_sync_statuses().iter().any(|s| same(&s.drive, drive) && s.discoverable)
    };
    eventually("the other drive has a room", || has_room(&home)).await;
    assert!(!has_room(&carried));

    Outbox::forget_server(&store.db, server).unwrap();
    server_changed(&store.db);
    eventually("it has a room without a server", || has_room(&carried)).await;
    assert!(Outbox::confirm_server(&store.db, &carried, server, true).await.unwrap());
    server_changed(&store.db);
    eventually("the room is closed again", || !has_room(&carried)).await;
    store.stop_browser_sync().await;
}

#[tokio::test]
async fn an_address_that_cannot_be_used_is_refused() {
    let store = device("refused").await;
    for portal in ["", "atomic.place", "http://atomic.place", "ws://atomic.place/x"] {
        let refused = store.start_browser_sync(options(portal)).await;
        assert!(refused.is_err(), "{portal}");
        assert!(native::running(&store.db).is_none());
    }
}

fn key(drive: &str) -> String {
    drive.rsplit(':').next().unwrap().into()
}

/// An invite for `drive` as a browser and the app make it.
fn invite(from: &AtomicStore, drive: &str, expires: i64) -> InviteToken {
    let me = from.db.get_default_agent().unwrap();
    InviteToken::new_for_peers(drive, true, expires, &me).unwrap()
}

/// Someone with another account opens the link: they get the drive from the
/// inviter's browser, it goes on their own list, and it is open.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pasted_invite_brings_the_drive_and_lists_it() {
    let portal = signalling().await;
    let alice = device("inviter").await;
    alice.setup("Alice".into()).await.unwrap();
    let shared = alice.db.create_drive("Household").await.unwrap();
    let in_an_hour = atomic_lib::utils::now() + 3_600_000;
    let token = invite(&alice, &shared, in_an_hour).encode().unwrap();

    let bob = device("invited").await;
    let home = bob.setup("Bob".into()).await.unwrap().drive;
    let off = bob.accept_invite(token.clone()).await.unwrap_err();
    assert!(off.message.contains("in a browser"), "{}", off.message);

    bob.start_browser_sync(options(&portal)).await.unwrap();
    let browser = Options { portal: Some(portal), ice_servers: Some(vec![]), ..Default::default() };
    let browser = WebRtcSync::start(alice.db.as_ref().clone(), browser);
    let joined = bob.accept_invite(token.clone()).await.unwrap();
    assert!(joined.write && !joined.sync_pending);
    assert_eq!(key(&bob.drive().unwrap()), key(&shared));
    let times_listed = || {
        let drives = listed(&bob, &home);
        drives.iter().filter(|drive| key(drive) == key(&shared)).count()
    };
    assert_eq!(times_listed(), 1);
    bob.accept_invite(token).await.expect("it can be opened again");
    assert_eq!(times_listed(), 1);

    // The app's own agent has root access in its store; that is no right to edit.
    let private = alice.db.create_drive("Read only").await.unwrap();
    let me = alice.db.get_default_agent().unwrap();
    let read = InviteToken::new_for_peers(&private, false, in_an_hour, &me).unwrap();
    let joined = bob.accept_invite(read.encode().unwrap()).await.unwrap();
    assert_eq!(key(&bob.drive().unwrap()), key(&private));
    assert!(!joined.write);
    // A link to edit gives the right that is missing, on both sides.
    let edit = invite(&alice, &private, in_an_hour).encode().unwrap();
    assert!(bob.accept_invite(edit.clone()).await.unwrap().write);
    let bobs = atomic_lib::agents::ForAgent::from(bob.db.get_default_agent().unwrap());
    for db in [&alice.db, &bob.db] {
        let drive = db.get_resource(&private.as_str().into()).await.unwrap();
        let plain = db.with_own_agent(None);
        atomic_lib::hierarchy::check_write(&plain, &drive, &bobs).await.unwrap();
    }
    assert!(bob.accept_invite(edit).await.unwrap().write, "it can be opened again");
    // A link to read takes no rights away.
    let read = InviteToken::new_for_peers(&shared, false, in_an_hour, &me).unwrap();
    assert!(bob.accept_invite(read.encode().unwrap()).await.unwrap().write);
    bob.stop_browser_sync().await;
    browser.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_invite_that_cannot_be_opened_says_why() {
    let alice = device("away").await;
    alice.setup("Alice".into()).await.unwrap();
    let shared = alice.db.create_drive("Household").await.unwrap();
    let bob = device("waiting").await;
    let home = bob.setup("Bob".into()).await.unwrap().drive;
    let open = bob.drive();
    bob.start_browser_sync(options(&signalling().await)).await.unwrap();

    let now = atomic_lib::utils::now();
    let good = invite(&alice, &shared, now + 3_600_000);
    let old = invite(&alice, &shared, now - 1).encode().unwrap();
    let mut changed = good.clone();
    changed.write = false;
    let quickly = Duration::from_secs(1);
    for (token, why) in [(old, "expired"), (changed.encode().unwrap(), "signature")] {
        let refused = tokio::time::timeout(quickly, bob.accept_invite(token)).await;
        let error = refused.expect("before anyone is contacted").unwrap_err();
        assert!(error.message.contains(why), "{}", error.message);
    }

    let alone = bob.accept_invite(good.encode().unwrap());
    let error = tokio::time::timeout(Duration::from_secs(45), alone).await;
    let error = error.expect("within a bounded time").unwrap_err();
    assert_eq!(error.message, atomic_lib::sync::invite::OFFLINE);
    assert!(listed(&bob, &home).iter().all(|drive| key(drive) != key(&shared)));
    assert_eq!(bob.drive(), open);
    bob.stop_browser_sync().await;
}

/// Bob may read the drive and has it. What does not open the drive for editing
/// says so in time, and leaves the drive as it was.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_link_to_edit_a_drive_that_is_here_can_fail_too() {
    let portal = signalling().await;
    let alice = device("owner").await;
    alice.setup("Alice".into()).await.unwrap();
    let shared = alice.db.create_drive("Household").await.unwrap();
    let me = alice.db.get_default_agent().unwrap();
    let in_an_hour = atomic_lib::utils::now() + 3_600_000;
    let bob = device("reader").await;
    bob.setup("Bob".into()).await.unwrap();
    bob.start_browser_sync(options(&portal)).await.unwrap();
    let browser = Options { portal: Some(portal), ice_servers: Some(vec![]), ..Default::default() };
    let browser = WebRtcSync::start(alice.db.as_ref().clone(), browser);
    let read = InviteToken::new_for_peers(&shared, false, in_an_hour, &me).unwrap();
    assert!(!bob.accept_invite(read.encode().unwrap()).await.unwrap().write);

    // What the app wants to make there is refused before it is stored.
    let document = |parent: String| {
        let node = bob.node();
        async move {
            let push = atomic_lib::host::NoPush;
            atomic_lib::host::create::create_document(&node, &push, &parent, "By Bob", "").await
        }
    };
    let refused = AtomicError::from(document(shared.clone()).await.unwrap_err());
    assert_eq!(refused.kind, super::super::error::ErrorKind::Unauthorized);
    assert_eq!(refused.message, "You can only read this, so nothing was changed.");
    document(bob.db.private_drive_subject().unwrap()).await.unwrap();

    let edit = invite(&alice, &shared, in_an_hour);
    let expired = invite(&alice, &shared, atomic_lib::utils::now() - 1);
    let mut changed = read.clone();
    changed.write = true;
    // Bob cannot let themself in, and neither can a stranger.
    let stranger = atomic_lib::agents::Agent::new(Some("Stranger")).unwrap();
    let own = invite(&bob, &shared, in_an_hour);
    for token in [&expired, &changed, &own] {
        let accepted = bob.accept_invite(token.encode().unwrap()).await;
        assert!(accepted.map_or(true, |accepted| !accepted.write));
    }
    let other = InviteToken::new_for_peers(&shared, true, in_an_hour, &stranger).unwrap();
    let refused = bob.accept_invite(other.encode().unwrap()).await.unwrap_err();
    assert_eq!(refused.message, native::NO_RIGHT_YET);
    let drive = alice.db.get_resource(&shared.as_str().into()).await.unwrap();
    assert!(!drive.get_subjects(urls::WRITE).contains(&bob.agent_subject().unwrap()));

    browser.stop().await;
    let refused = bob.accept_invite(edit.encode().unwrap()).await.unwrap_err();
    assert_eq!(refused.message, atomic_lib::sync::invite::OFFLINE);
    assert!(!atomic_lib::sync::webrtc::may_write(&bob.db, &shared).await);
    bob.stop_browser_sync().await;
}
