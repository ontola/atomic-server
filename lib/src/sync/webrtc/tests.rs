//! Real nodes, real WebRTC on this machine, and a signalling service that does
//! what the hosted one does.

use super::*;
use crate::agents::Agent;
use crate::{Db, Value};
use futures::{SinkExt, StreamExt};
use serde_json::{json, Value as Json};
use std::sync::Mutex;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

type Peers = HashMap<String, mpsc::UnboundedSender<String>>;

/// The signalling service, and what it saw.
struct Signalling {
    portal: String,
    rooms: Arc<Mutex<HashMap<String, Peers>>>,
    task: JoinHandle<()>,
}

impl Drop for Signalling {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Signalling {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let portal = format!("http://{}", listener.local_addr().unwrap());
        let rooms = Arc::new(Mutex::new(HashMap::new()));
        let shared = rooms.clone();
        let task = tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(serve(socket, shared.clone()));
            }
        });
        Self {
            portal,
            rooms,
            task,
        }
    }

    fn options(&self) -> Options {
        Options {
            portal: Some(self.portal.clone()),
            // No outside address is needed, or contacted.
            ice_servers: Some(vec![]),
            ..Default::default()
        }
    }

    fn room(&self, drive: &str, expected_peer: Option<&Agent>) -> PeerRoom {
        PeerRoom {
            drive: drive.into(),
            room: automatic_room(drive),
            signaling_url: format!("{}/webrtc-signal", self.portal),
            expected_peer: expected_peer.map(|agent| agent.subject.to_string()),
            invitation: None,
            asks_to_edit: false,
        }
    }

    fn members(&self, drive: &str) -> usize {
        let rooms = self.rooms.lock().unwrap();
        rooms.get(&automatic_room(drive)).map_or(0, HashMap::len)
    }
}

async fn serve(socket: TcpStream, rooms: Arc<Mutex<HashMap<String, Peers>>>) -> Option<()> {
    let mut socket = tokio_tungstenite::accept_async(socket).await.ok()?;
    let text = socket.next().await?.ok()?.into_text().ok()?;
    let join: Json = serde_json::from_str(&text).ok()?;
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
    let mut open = socket.send(Message::text(joined.to_string())).await.is_ok();
    while open {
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
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => open = false,
            },
            Some(text) = rx.recv() => open = socket.send(Message::text(text)).await.is_ok(),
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

async fn new_db() -> Db {
    Db::init_temp(&format!("webrtc-{}", &random_token()[..16]))
        .await
        .unwrap()
}

/// A device with a new agent and a drive.
async fn with_drive() -> (Db, Agent, String) {
    let db = new_db().await;
    let (agent, drive) = db.setup("Alice").await.unwrap();
    let drive = crate::identifiers::canonicalize_scheme(&drive);
    (db, agent, drive)
}

/// An empty device of `agent`.
async fn empty(agent: &Agent) -> Db {
    let db = new_db().await;
    db.set_default_agent(agent.clone());
    db
}

async fn eventually<F: std::future::Future<Output = bool>>(what: &str, check: impl Fn() -> F) {
    let deadline = Instant::now() + Duration::from_secs(45);
    while !check().await {
        assert!(Instant::now() < deadline, "not in time: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn text(db: &Db, subject: &str, property: &str) -> Option<String> {
    let resource = db.get_resource_shallow(&subject.into()).ok()?;
    Some(resource.get(property).ok()?.to_string())
}

async fn has(db: &Db, subject: &str, property: &str, value: &str) {
    eventually(&format!("{property} is {value}"), || async {
        text(db, subject, property).await.as_deref() == Some(value)
    })
    .await;
}

async fn edit(db: &Db, subject: &str, property: &str, value: &str) {
    let mut resource = db.get_resource(&subject.into()).await.unwrap();
    let value = Value::String(value.into());
    resource.set_unsafe(property.into(), value).unwrap();
    resource.save_locally(db).await.unwrap();
}

async fn folder(db: &Db, drive: &str, name: &str) -> String {
    db.create_resource(urls::FOLDER, drive, name, None)
        .await
        .unwrap()
}

fn connected(sync: &WebRtcSync, drive: &str) -> usize {
    sync.statuses().get(drive).map_or(0, |s| s.connected)
}

async fn meet(syncs: [&WebRtcSync; 2], drive: &str) {
    eventually("connected", || async {
        syncs.iter().all(|sync| connected(sync, drive) == 1)
    })
    .await;
}

/// The whole life of a pair: a drive arrives on an empty device, edits and a
/// deletion cross live both ways, work done apart comes together again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_devices_keep_a_drive_in_sync() {
    let signalling = Signalling::start().await;
    let (a, agent, drive) = with_drive().await;
    let b = empty(&agent).await;
    let mut changes = b.subscribe_events();
    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    let sync_b = WebRtcSync::start(b.clone(), signalling.options());
    sync_b.join(signalling.room(&drive, Some(&agent))).unwrap();

    meet([&sync_a, &sync_b], &drive).await;
    eventually("the drive arrives", || async { holds(&b, &drive) }).await;
    assert_eq!(sync_a.statuses()[&drive].relayed, 0);

    // Live, both ways.
    let shared = folder(&a, &drive, "From A").await;
    has(&b, &shared, urls::NAME, "From A").await;
    edit(&b, &shared, urls::NAME, "From B").await;
    has(&a, &shared, urls::NAME, "From B").await;
    // The app on the receiving side hears of it, as of a change from outside.
    let mut announced = false;
    while let Ok(event) = changes.try_recv() {
        if let DbEvent::Changed {
            subject,
            source_id: Some(_),
            ..
        } = event
        {
            announced |= subject.pure_id() == shared;
        }
    }
    assert!(announced, "a change from a peer is a DbEvent with a source");

    // Many messages per frame: 2 MB of text and a 2 MB file.
    let long = "one two three four ".repeat(110_000);
    edit(&a, &shared, urls::DESCRIPTION, &long).await;
    has(&b, &shared, urls::DESCRIPTION, &long).await;
    let bytes: Vec<u8> = (0..2_000_000u32).map(|i| (i * 7 % 253) as u8).collect();
    let hash = blake3::hash(&bytes);
    b.put_blob(hash.as_bytes(), &bytes).await.unwrap();
    let blob = crate::identifiers::blob_subject(&hash.to_hex());
    let props = vec![
        (urls::INTERNAL_ID, Value::String(hash.to_hex().to_string())),
        (urls::BLOB, Value::AtomicUrl(blob.into())),
    ];
    b.create_resource(urls::FILE, &drive, "big", Some(props))
        .await
        .unwrap();
    eventually("the file arrives", || async {
        a.get_blob(hash.as_bytes()).await.unwrap().as_ref() == Some(&bytes)
    })
    .await;

    // A deletion.
    let mut doomed = b.get_resource(&shared.as_str().into()).await.unwrap();
    doomed.destroy(&b).await.unwrap();
    eventually("the deletion arrives", || async {
        a.get_resource_shallow(&shared.as_str().into()).is_err()
    })
    .await;

    // Apart: both write, and the other side notices the departure.
    let kept = folder(&a, &drive, "Kept").await;
    has(&b, &kept, urls::NAME, "Kept").await;
    sync_b.stop().await;
    eventually("the departure is seen", || async {
        connected(&sync_a, &drive) == 0
    })
    .await;
    edit(&a, &kept, urls::NAME, "Apart A").await;
    edit(&b, &kept, urls::DESCRIPTION, "Apart B").await;
    let sync_b = WebRtcSync::start(b.clone(), signalling.options());
    for db in [&a, &b] {
        has(db, &kept, urls::NAME, "Apart A").await;
        has(db, &kept, urls::DESCRIPTION, "Apart B").await;
    }
    sync_a.stop().await;
    sync_b.stop().await;
    assert!(sync_a.statuses().is_empty());
    eventually("the room is empty", || async {
        signalling.members(&drive) == 0
    })
    .await;
}

/// A device that was only signed in gets the private drive and the drives it
/// lists from the person's other device, and from nobody else.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_device_takes_its_first_copy_from_its_own_agent_only() {
    let signalling = Signalling::start().await;
    let (a, alice, home) = with_drive().await;
    assert_eq!(home, a.private_drive_subject().unwrap());
    let second = crate::identifiers::canonicalize_scheme(&a.create_drive("Second").await.unwrap());
    let note = folder(&a, &second, "In the second").await;

    // Eve has a copy in which she may do everything, and waits in the room.
    let eve = Agent::new(Some("Eve")).unwrap();
    let e = empty(&eve).await;
    let mut taken = a.get_resource(&home.as_str().into()).await.unwrap();
    for right in [urls::READ, urls::WRITE] {
        let both = vec![alice.subject.to_string(), eve.subject.to_string()];
        taken.set_unsafe(right.into(), both.into()).unwrap();
    }
    taken
        .set_unsafe(urls::NAME.into(), Value::String("Eve's".into()))
        .unwrap();
    e.add_resource(&taken).await.unwrap();
    assert!(holds(&e, &home));
    let sync_e = WebRtcSync::start(e.clone(), signalling.options());
    sync_e.join(signalling.room(&home, None)).unwrap();

    let new = empty(&alice).await;
    let sync_new = WebRtcSync::start(new.clone(), signalling.options());
    eventually("Eve is refused", || async {
        let status = sync_new.statuses().remove(&home);
        status.is_some_and(|s| s.last_error.is_some())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(!holds(&new, &home));
    assert!(new.get_resource_shallow(&home.as_str().into()).is_err());
    assert_eq!(connected(&sync_new, &home), 0);

    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    eventually("the drives arrive", || async {
        holds(&new, &home) && holds(&new, &second) && holds(&new, &note)
    })
    .await;
    assert!(new.holds_private_drive(&home));
    assert_ne!(
        text(&new, &home, urls::NAME).await.as_deref(),
        Some("Eve's")
    );
    // The name of the person comes along, and a later one goes back.
    let me = crate::identifiers::canonicalize_scheme(&alice.subject.to_string());
    has(&new, &me, urls::NAME, "Alice").await;
    edit(&new, &me, urls::NAME, "Alice B").await;
    has(&a, &me, urls::NAME, "Alice B").await;
    assert_ne!(
        text(&e, &me, urls::NAME).await.as_deref(),
        Some("Alice B"),
        "nobody else gets it"
    );
    // The rooms stayed open through it, and carry on as ordinary ones.
    edit(&new, &note, urls::NAME, "From the new device").await;
    has(&a, &note, urls::NAME, "From the new device").await;
    for sync in [&sync_a, &sync_new, &sync_e] {
        sync.stop().await;
    }
}

/// Someone who found the room, but has no rights, gets nothing and changes
/// nothing. A member with rights and another agent does take part.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stranger_gets_nothing_and_a_member_does() {
    let signalling = Signalling::start().await;
    let (a, alice, drive) = with_drive().await;
    let bob = Agent::new(Some("Bob")).unwrap();
    let mut resource = a.get_resource(&drive.as_str().into()).await.unwrap();
    for right in [urls::READ, urls::WRITE] {
        let both = vec![alice.subject.to_string(), bob.subject.to_string()];
        resource.set_unsafe(right.into(), both.into()).unwrap();
    }
    resource.save_locally(&a).await.unwrap();

    let eve = Agent::new(Some("Eve")).unwrap();
    let e = empty(&eve).await;
    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    let sync_e = WebRtcSync::start(e.clone(), signalling.options());
    sync_e.join(signalling.room(&drive, Some(&alice))).unwrap();
    eventually("the stranger is turned away", || async {
        let failed = |sync: &WebRtcSync| {
            sync.statuses()
                .get(&drive)
                .is_some_and(|status| status.last_error.is_some())
        };
        failed(&sync_a) && failed(&sync_e)
    })
    .await;

    let b = empty(&bob).await;
    let sync_b = WebRtcSync::start(b.clone(), signalling.options());
    sync_b.join(signalling.room(&drive, Some(&alice))).unwrap();
    eventually("the member gets the drive", || async { holds(&b, &drive) }).await;
    let note = folder(&b, &drive, "By Bob").await;
    has(&a, &note, urls::NAME, "By Bob").await;

    assert_eq!(connected(&sync_a, &drive), 1);
    assert_eq!(connected(&sync_e, &drive), 0);
    for subject in [&drive, &note] {
        assert!(e.get_resource_shallow(&subject.as_str().into()).is_err());
    }
    for sync in [&sync_a, &sync_b, &sync_e] {
        sync.stop().await;
    }
}

/// How many `SYNC` frames went out for each drive, from every side.
static SYNCS: Mutex<BTreeMap<String, usize>> = Mutex::new(BTreeMap::new());

pub(super) fn note_sync(drive: &str) {
    *SYNCS.lock().unwrap().entry(drive.into()).or_default() += 1;
}

fn syncs(drive: &str) -> usize {
    SYNCS.lock().unwrap().get(drive).copied().unwrap_or(0)
}

/// Waits until neither side compared the drive for five seconds.
async fn quiet(drive: &str) {
    eventually("both sides are quiet", || async {
        let before = syncs(drive);
        tokio::time::sleep(Duration::from_secs(5)).await;
        syncs(drive) == before
    })
    .await;
}

/// Devices that are level do not go on comparing the drive. What no live frame
/// carries still crosses at once, and so does the loss of access.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn level_devices_are_quiet_until_something_changes() {
    let signalling = Signalling::start().await;
    let (a, alice, drive) = with_drive().await;
    let bob = Agent::new(Some("Bob")).unwrap();
    let share = |with: Vec<String>| {
        let (a, drive) = (a.clone(), drive.clone());
        async move {
            let mut resource = a.get_resource(&drive.as_str().into()).await.unwrap();
            for right in [urls::READ, urls::WRITE] {
                resource
                    .set_unsafe(right.into(), with.clone().into())
                    .unwrap();
            }
            resource.save_locally(&a).await.unwrap();
        }
    };
    let (alice_id, bob_id) = (alice.subject.to_string(), bob.subject.to_string());
    share(vec![alice_id.clone(), bob_id]).await;
    let b = empty(&bob).await;
    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    let sync_b = WebRtcSync::start(b.clone(), signalling.options());
    sync_b.join(signalling.room(&drive, Some(&alice))).unwrap();
    meet([&sync_a, &sync_b], &drive).await;
    let note = folder(&a, &drive, "Note").await;
    has(&b, &note, urls::NAME, "Note").await;

    quiet(&drive).await;
    let before = syncs(&drive);
    tokio::time::sleep(Duration::from_secs(10)).await;
    // One each at most, for what was missed after all.
    let sent = syncs(&drive) - before;
    assert!(sent <= 2, "{sent} rounds in ten quiet seconds");

    // Another peer brought this to A: it is not sent on live.
    let started = Instant::now();
    let mut resource = a.get_resource(&note.as_str().into()).await.unwrap();
    let name = Value::String("From a third".into());
    resource.set_unsafe(urls::NAME.into(), name).unwrap();
    let source = Some("webrtc:third".into());
    crate::sync::ws_apply::import_scope(source, a.add_resource(&resource))
        .await
        .unwrap();
    has(&b, &note, urls::NAME, "From a third").await;
    assert!(started.elapsed() < Duration::from_secs(6));

    quiet(&drive).await;
    let started = Instant::now();
    share(vec![alice_id]).await;
    eventually("the link ends", || async {
        connected(&sync_a, &drive) == 0
    })
    .await;
    assert!(started.elapsed() < Duration::from_secs(6));
    for sync in [&sync_a, &sync_b] {
        sync.stop().await;
    }
}

/// Someone with an invite, who has nothing yet, is let in by the device of the
/// person who made it. Once the drive is on their own list, their other device
/// gets it too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_invited_device_gets_the_drive() {
    let signalling = Signalling::start().await;
    let (a, alice, drive) = with_drive().await;
    let b = new_db().await;
    let (bob, _) = b.setup("Bob").await.unwrap();
    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    let sync_b = WebRtcSync::start(b.clone(), signalling.options());
    let expires = crate::utils::now() + 60_000;
    let invite = crate::invite_token::InviteToken::new_for_peers(&drive, true, expires, &alice)
        .and_then(|token| token.encode())
        .unwrap();
    let room = PeerRoom {
        invitation: Some(invite),
        ..signalling.room(&drive, Some(&alice))
    };
    sync_b.join(room).unwrap();
    eventually("the drive arrives", || async { holds(&b, &drive) }).await;
    let note = folder(&b, &drive, "By Bob").await;
    has(&a, &note, urls::NAME, "By Bob").await;

    b.list_drive_in_home(&drive).await.unwrap();
    let legacy = drive.replace("atomic:", "did:ad:");
    b.list_drive_in_home(&legacy).await.unwrap();
    let home = b.private_drive_subject().unwrap();
    let home = b.get_resource(&home.as_str().into()).await.unwrap();
    assert_eq!(home.get_subjects(urls::DRIVES).len(), 1);
    let other = empty(&bob).await;
    let sync_other = WebRtcSync::start(other.clone(), signalling.options());
    has(&other, &note, urls::NAME, "By Bob").await;
    for sync in [&sync_a, &sync_b, &sync_other] {
        sync.stop().await;
    }
}

/// Someone who may read a drive and has it. What the owner refuses from them
/// holds nothing up. An invite to edit gives them the right after all, once:
/// not again when the owner took it back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_reader_becomes_a_writer_with_an_invite() {
    let signalling = Signalling::start().await;
    let (a, alice, drive) = with_drive().await;
    let b = new_db().await;
    let (bob, _) = b.setup("Bob").await.unwrap();
    let grant = |right: &'static str, with: Vec<String>| {
        let (a, drive) = (a.clone(), drive.clone());
        async move {
            let mut resource = a.get_resource(&drive.as_str().into()).await.unwrap();
            resource.set_unsafe(right.into(), with.into()).unwrap();
            resource.save_locally(&a).await.unwrap();
        }
    };
    let (alice_id, bob_id) = (alice.subject.to_string(), bob.subject.to_string());
    grant(urls::READ, vec![alice_id.clone(), bob_id]).await;
    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    let sync_b = WebRtcSync::start(b.clone(), signalling.options());
    let room = signalling.room(&drive, Some(&alice));
    sync_b.join(room.clone()).unwrap();
    eventually("the drive arrives", || async { holds(&b, &drive) }).await;
    assert!(!may_write(&b, &drive).await);

    let refused = folder(&b, &drive, "By Bob").await;
    tokio::time::sleep(Duration::from_secs(5)).await;
    let started = Instant::now();
    let note = folder(&a, &drive, "By Alice").await;
    has(&b, &note, urls::NAME, "By Alice").await;
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(!a.has_resource_locally(&refused));
    let status = &sync_a.statuses()[&drive];
    assert_eq!((status.connected, &status.last_error), (1, &None));

    let expires = crate::utils::now() + 60_000;
    let invite = crate::invite_token::InviteToken::new_for_peers(&drive, true, expires, &alice)
        .and_then(|token| token.encode())
        .unwrap();
    let mut asking = PeerRoom {
        invitation: Some(invite),
        ..room
    };
    // A link that is only joined again asks for nothing.
    sync_b.join(asking.clone()).unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    meet([&sync_a, &sync_b], &drive).await;
    assert!(!may_write(&b, &drive).await);
    asking.asks_to_edit = true;
    sync_b.join(asking).unwrap();
    eventually("Bob may edit", || may_write(&b, &drive)).await;
    has(&a, &refused, urls::NAME, "By Bob").await;

    grant(urls::WRITE, vec![alice_id]).await;
    eventually("Bob may not edit", || async {
        !may_write(&b, &drive).await
    })
    .await;
    sync_a.stop().await;
    eventually("they part", || async { connected(&sync_b, &drive) == 0 }).await;
    let sync_a = WebRtcSync::start(a.clone(), signalling.options());
    meet([&sync_a, &sync_b], &drive).await;
    let note = folder(&a, &drive, "Later").await;
    has(&b, &note, urls::NAME, "Later").await;
    assert!(!may_write(&b, &drive).await);
    for sync in [&sync_a, &sync_b] {
        sync.stop().await;
    }
}

/// Which drives get a room, and that this follows the agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rooms_follow_the_drives_and_the_agent() {
    let signalling = Signalling::start().await;
    let (db, agent, first) = with_drive().await;
    let canonical = |drive: String| crate::identifiers::canonicalize_scheme(&drive);
    let second = canonical(db.create_drive("Second").await.unwrap());
    let hosted = canonical(db.create_drive("Hosted").await.unwrap());
    let last = canonical(db.create_drive("Last").await.unwrap());

    // The service the person chose goes before the portal.
    let chosen = WebRtcSync::start(
        db.clone(),
        Options {
            signaling_url: Some(format!("{}/other-path", signalling.portal)),
            portal: Some("http://127.0.0.1:1".into()),
            ice_servers: Some(vec![]),
            ..Default::default()
        },
    );
    eventually("rooms at the chosen service", || async {
        chosen.statuses().values().any(|status| status.discoverable)
    })
    .await;
    chosen.stop().await;

    // Without a portal nobody is contacted.
    let quiet = WebRtcSync::start(db.clone(), Options::default());
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(quiet.statuses().is_empty());
    quiet.stop().await;

    let skipped = hosted.clone();
    let sync = WebRtcSync::start(
        db.clone(),
        Options {
            max_rooms: 2,
            skip_drive: Some(Arc::new(move |drive| drive == skipped)),
            ..signalling.options()
        },
    );
    let rooms = |sync: &WebRtcSync| sync.statuses().into_keys().collect::<Vec<_>>();
    eventually("two rooms", || async { rooms(&sync).len() == 2 }).await;
    assert!(rooms(&sync).contains(&last), "the active drive goes first");
    assert!(!rooms(&sync).contains(&hosted));
    let other = if rooms(&sync).contains(&first) {
        &second
    } else {
        &first
    };
    db.set_active_drive(other).unwrap();
    sync.rescan();
    eventually("the new active drive has a room", || async {
        rooms(&sync).contains(other) && rooms(&sync).len() == 2
    })
    .await;

    // Signed out: every room closes. Signed in: they come back.
    db.clear_default_agent();
    eventually("no rooms", || async {
        rooms(&sync).is_empty() && signalling.members(other) == 0
    })
    .await;
    db.set_default_agent(agent);
    eventually("rooms again", || async { rooms(&sync).len() == 2 }).await;
    drop(sync);
    eventually("dropping it leaves the rooms", || async {
        signalling.members(other) == 0
    })
    .await;
}

/// A service that refuses everyone is not hammered.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusing_service_is_asked_less_and_less() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let portal = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = asked.clone();
    let service = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            // Accepts the socket and closes it at the join, as a full room does.
            if let Ok(mut socket) = tokio_tungstenite::accept_async(socket).await {
                let _ = socket.next().await;
                count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
        }
    });
    let (db, _, drive) = with_drive().await;
    let sync = WebRtcSync::start(
        db,
        Options {
            portal: Some(portal),
            ..Default::default()
        },
    );
    tokio::time::sleep(Duration::from_secs(12)).await;
    // At 0, 3 and 9 seconds, give or take a fifth.
    let times = asked.load(std::sync::atomic::Ordering::Relaxed);
    assert!((2..=3).contains(&times), "{times}");
    let status = sync.statuses().remove(&drive).unwrap();
    assert!(!status.discoverable);
    assert!(status.last_error.unwrap().contains("refused"));
    sync.stop().await;
    service.abort();
}
