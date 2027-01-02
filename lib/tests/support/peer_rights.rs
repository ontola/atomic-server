//! What another device may and may not do on a device that accepts sync. Run
//! against both ways to start the sync (`peer_rights_own_endpoint.rs` and
//! `peer_rights_app_endpoint.rs`): the outcomes must be the same. Two files,
//! because there is one peer per process.

use atomic_lib::{
    agents::{Agent, ForAgent},
    iroh::{
        endpoint::{presets, Connection, RecvStream, SendStream},
        Endpoint, EndpointAddr, RelayMode,
    },
    sync::{
        app_stream, engine, peer,
        protocol::{self, error_code, tag},
    },
    urls, Db, Storelike, Value,
};
use std::{collections::HashMap, time::Duration};
use tokio::io::AsyncReadExt;

const SYNC_ALPN: &[u8] = b"atomic/1";
const CHANNEL: &str = "test/rights";

/// An endpoint that needs no internet.
pub async fn local_endpoint() -> Endpoint {
    Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Disabled)
        .bind()
        .await
        .unwrap()
}

/// `endpoint` as another one on this computer reaches it.
pub fn local_addr(endpoint: &Endpoint) -> EndpointAddr {
    let port = endpoint
        .bound_sockets()
        .iter()
        .find(|s| s.is_ipv4())
        .unwrap()
        .port();
    EndpointAddr::new(endpoint.id()).with_ip_addr(([127, 0, 0, 1], port).into())
}

/// A device whose dials reach `host`.
pub async fn dialer_to(host: &Endpoint) -> Endpoint {
    let endpoint = local_endpoint().await;
    peer::add_endpoint_addr(&endpoint, local_addr(host)).unwrap();
    endpoint
}

async fn write(send: &mut SendStream, frame: &[u8]) {
    send.write_all(&(frame.len() as u32).to_be_bytes())
        .await
        .unwrap();
    send.write_all(frame).await.unwrap();
}

/// The next frame, `None` once the other side closed the stream.
async fn read_any(recv: &mut RecvStream) -> Option<Vec<u8>> {
    let len = recv.read_u32().await.ok()?;
    let mut frame = vec![0; len as usize];
    recv.read_exact(&mut frame).await.ok()?;
    Some(frame)
}

/// [`read_any`] without what the other side sends by itself: its name, its own
/// proof and the live traffic.
async fn read(recv: &mut RecvStream) -> Option<Vec<u8>> {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), read_any(recv))
            .await
            .expect("an answer within 10 s")?;
        if ![tag::HELLO, tag::AUTH, tag::KEEPALIVE, tag::UPDATE].contains(&frame[0]) {
            return Some(frame);
        }
    }
}

/// The code of the ERROR that comes next. Nothing follows it.
async fn refusal(recv: &mut RecvStream) -> u16 {
    let code = error(&read(recv).await.expect("an ERROR, not silence"));
    assert!(read(recv).await.is_none(), "the stream is closed");
    code
}

fn error(frame: &[u8]) -> u16 {
    assert_eq!(frame[0], tag::ERROR, "an ERROR, not 0x{:02x}", frame[0]);
    protocol::decode_error(&frame[1..]).unwrap().code
}

fn full_sync(drive: &str) -> Vec<u8> {
    protocol::encode_sync(drive, "", &[], &HashMap::new())
}

struct Device {
    store: Db,
    agent: Agent,
    endpoint: Endpoint,
}

impl Device {
    async fn new(name: &str, host: &Endpoint) -> Self {
        let store = Db::init_temp(&format!("peer_rights_{name}")).await.unwrap();
        let (agent, _) = store.setup(name).await.unwrap();
        Self {
            store,
            agent,
            endpoint: dialer_to(host).await,
        }
    }

    async fn open(&self, host: &Endpoint) -> (Connection, SendStream, RecvStream) {
        let connection = self.endpoint.connect(host.id(), SYNC_ALPN).await.unwrap();
        let (send, recv) = connection.open_bi().await.unwrap();
        (connection, send, recv)
    }

    fn proof(&self, drive: &str, node: &str) -> Vec<u8> {
        protocol::encode_auth(&self.agent, &peer::auth_subject_for(drive, node)).unwrap()
    }

    /// A stream on which this device proved who it is, for `drive`.
    async fn authenticated(
        &self,
        host: &Endpoint,
        drive: &str,
    ) -> (Connection, SendStream, RecvStream) {
        let (connection, mut send, mut recv) = self.open(host).await;
        let proof = self.proof(drive, &host.id().to_string());
        write(&mut send, &proof).await;
        assert_eq!(read(&mut recv).await.unwrap()[0], tag::AUTH_OK);
        (connection, send, recv)
    }

    async fn sync(&self, host: &Endpoint, drive: &str) -> Result<usize, String> {
        let node = host.id().to_string();
        peer::sync_drive_with_peer_using(&self.endpoint, &node, drive, &self.store, true)
            .await
            .map_err(|e| e.to_string())
    }

    async fn app_stream(&self, host: &Endpoint, drive: &str) -> Result<(), String> {
        let node = host.id().to_string();
        app_stream::dial_using(&self.endpoint, &self.store, &node, drive, CHANNEL)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

async fn name_of(store: &Db, subject: &str) -> Option<String> {
    let resource = store.get_resource(&subject.into()).await.ok()?;
    Some(resource.get(urls::NAME).ok()?.to_string())
}

async fn rename(store: &Db, subject: &str, name: &str) {
    let mut resource = store.get_resource(&subject.into()).await.unwrap();
    resource.ensure_materialized().unwrap();
    resource
        .set_unsafe(urls::NAME.into(), Value::String(name.into()))
        .unwrap();
    resource.save_locally(store).await.unwrap();
}

/// A store with a drive of Alice and a folder in it.
pub async fn alices_store(name: &str) -> (Db, String, String) {
    let store = Db::init_temp(name).await.unwrap();
    let (_alice, drive) = store.setup("Alice").await.unwrap();
    let folder = store
        .create_resource(urls::FOLDER, &drive, "Ours", None)
        .await
        .unwrap();
    (store, drive, folder.to_string())
}

/// `host` accepts sync for `store`, made by [`alices_store`].
pub async fn check(host: &Endpoint, store: &Db, drive: &str, folder: &str) {
    let node = host.id().to_string();
    let alice = Device::new("Alice", host).await;
    alice
        .store
        .load_agent_from_secret(&store.get_default_agent().unwrap().build_secret().unwrap())
        .await
        .unwrap();
    let alice = Device {
        agent: store.get_default_agent().unwrap(),
        ..alice
    };
    let reader = Device::new("Rita", host).await;
    let stranger = Device::new("Mallory", host).await;
    let mut shared = store.get_resource(&drive.into()).await.unwrap();
    shared
        .push(urls::READ, reader.agent.subject.to_string().into(), true)
        .unwrap();
    shared.save_locally(store).await.unwrap();

    // Anything before AUTH.
    let (_open, mut send, mut recv) = alice.open(host).await;
    write(&mut send, &full_sync(drive)).await;
    assert_eq!(refusal(&mut recv).await, error_code::AUTH_REQUIRED);

    // A proof that the owner made for another node, sent on to this one.
    let (_open, mut send, mut recv) = alice.open(host).await;
    write(&mut send, &alice.proof(drive, &"ab".repeat(32))).await;
    assert_eq!(refusal(&mut recv).await, error_code::AUTH_FAILED);
    // And one that names no node.
    let (_open, mut send, mut recv) = alice.open(host).await;
    write(
        &mut send,
        &protocol::encode_auth(&alice.agent, drive).unwrap(),
    )
    .await;
    assert_eq!(refusal(&mut recv).await, error_code::AUTH_FAILED);

    // A proof for one drive opens no other.
    for frame in [
        full_sync(drive),
        protocol::encode_sync_push(drive, &[], true),
    ] {
        let (_open, mut send, mut recv) =
            alice.authenticated(host, "did:key:z6MkAnotherDrive").await;
        write(&mut send, &frame).await;
        assert_eq!(refusal(&mut recv).await, error_code::AUTH_REQUIRED);
    }

    // An agent without rights on the drive gets none of it.
    let (_open, mut send, mut recv) = stranger.authenticated(host, drive).await;
    write(&mut send, &full_sync(drive)).await;
    assert_eq!(read(&mut recv).await.unwrap()[0], tag::ERROR);
    // Nor does anything follow on a stream that stays open.
    while let Ok(Some(frame)) =
        tokio::time::timeout(Duration::from_secs(1), read_any(&mut recv)).await
    {
        let harmless = [tag::HELLO, tag::AUTH, tag::KEEPALIVE, tag::ERROR];
        assert!(harmless.contains(&frame[0]), "got 0x{:02x}", frame[0]);
    }
    assert!(stranger.sync(host, drive).await.is_err());
    assert_eq!(name_of(&stranger.store, folder).await, None);
    assert_eq!(name_of(&stranger.store, drive).await, None);

    // One who may read gets it.
    reader.sync(host, drive).await.unwrap();
    assert_eq!(name_of(&reader.store, folder).await.unwrap(), "Ours");

    // But cannot change it, not even with a change that the owner made.
    alice.sync(host, drive).await.unwrap();
    for peer in peer::live_peer_ids() {
        peer::remove_live_peer_any(&peer);
    }
    rename(&alice.store, folder, "Changed").await;
    let snapshots = engine::collect_readable_snapshots(
        &alice.store,
        &ForAgent::AgentSubject(alice.agent.subject.clone()),
        &[folder.to_string()],
    )
    .await;
    let entries: Vec<_> = snapshots
        .iter()
        .map(|(subject, bytes)| (subject.as_str(), bytes.as_slice()))
        .collect();
    assert_eq!(entries.len(), 1);
    let push = protocol::encode_sync_push(drive, &entries, true);
    let (_open, mut send, mut recv) = reader.authenticated(host, drive).await;
    write(&mut send, &push).await;
    assert_eq!(
        error(&read(&mut recv).await.unwrap()),
        error_code::SYNC_REJECTED
    );
    assert_eq!(name_of(store, folder).await.unwrap(), "Ours");
    // The same frame from the owner is taken, so the rights refused it.
    let (_open, mut send, mut recv) = alice.authenticated(host, drive).await;
    write(&mut send, &push).await;
    assert_eq!(read(&mut recv).await.unwrap()[0], tag::SYNC_OK);
    assert_eq!(name_of(store, folder).await.unwrap(), "Changed");

    // App streams: who may read the drive, with a proof for this node.
    let mut incoming = app_stream::listen(CHANNEL);
    let refused = stranger.app_stream(host, drive).await.unwrap_err();
    assert!(refused.contains("may not read"), "{refused}");
    let open = stranger
        .endpoint
        .connect(host.id(), app_stream::APP_ALPN)
        .await
        .unwrap();
    let (mut send, mut recv) = open.open_bi().await.unwrap();
    write(&mut send, CHANNEL.as_bytes()).await;
    write(&mut send, &alice.proof(drive, &"ab".repeat(32))).await;
    assert_eq!(refusal(&mut recv).await, error_code::AUTH_FAILED);
    assert!(incoming.try_recv().is_err(), "the app saw nothing of it");
    reader.app_stream(host, drive).await.unwrap();
    let accepted = incoming.recv().await.unwrap();
    assert_eq!(accepted.peer_agent, reader.agent.subject.to_string());
    assert_ne!(accepted.peer_node, node);
}
