//! Sync over an Iroh endpoint that the app runs itself, next to a protocol of
//! its own. One process per test file: the peer is global.
#![cfg(all(feature = "iroh", feature = "db"))]

#[path = "support/peer_rights.rs"]
#[allow(dead_code)] // the rights have their own test files
mod peer_rights;

use atomic_lib::{
    iroh::{
        address_lookup::{AddressLookup, EndpointData},
        endpoint::Connection,
        protocol::{AcceptError, ProtocolHandler, Router},
        Endpoint,
    },
    sync::{app_stream, local_directory, peer, protocol},
    urls, Db, Storelike,
};
use peer_rights::{alices_store, dialer_to, local_addr, local_endpoint};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

const APP_ALPN: &[u8] = b"test-app/1";
const SOON: Duration = Duration::from_secs(10);

async fn within(mut check: impl AsyncFnMut() -> bool) -> bool {
    let until = tokio::time::Instant::now() + SOON;
    while tokio::time::Instant::now() < until {
        if check().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

/// The app's own protocol: says back what it gets, on every stream.
#[derive(Debug)]
struct Echo;

impl ProtocolHandler for Echo {
    async fn accept(&self, connection: Connection) -> Result<(), AcceptError> {
        while let Ok((mut send, mut recv)) = connection.accept_bi().await {
            tokio::io::copy(&mut recv, &mut send).await?;
            send.finish()?;
        }
        Ok(())
    }
}

async fn echo(connection: &Connection) -> Vec<u8> {
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    send.write_all(b"hello app").await.unwrap();
    send.finish().unwrap();
    recv.read_to_end(100).await.unwrap()
}

/// What the endpoint announces through its address lookups.
#[derive(Debug, Clone, Default)]
struct Announced(Arc<Mutex<Option<String>>>);

impl AddressLookup for Announced {
    fn publish(&self, data: &EndpointData) {
        *self.0.lock().unwrap() = data.user_data().map(|d| d.to_string());
    }
}

/// Another device that answers a sync and an app stream from a script, because
/// this process can only run one real peer. Gives its incoming connections.
async fn scripted_device() -> (Endpoint, tokio::sync::mpsc::UnboundedReceiver<Connection>) {
    let endpoint = local_endpoint().await;
    endpoint.set_alpns(vec![b"atomic/1".to_vec(), app_stream::APP_ALPN.to_vec()]);
    let (connections, accepted) = tokio::sync::mpsc::unbounded_channel();
    let accepting = endpoint.clone();
    tokio::spawn(async move {
        while let Some(incoming) = accepting.accept().await {
            let connection = incoming.await.unwrap();
            connections.send(connection.clone()).unwrap();
            tokio::spawn(async move {
                use tokio::io::AsyncReadExt;
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                while let Ok(len) = recv.read_u32().await {
                    let mut frame = vec![0; len as usize];
                    recv.read_exact(&mut frame).await.unwrap();
                    let answer = match frame[0] {
                        // No capabilities, so a plain SYNC follows.
                        protocol::tag::AUTH => vec![protocol::tag::AUTH_OK],
                        protocol::tag::SYNC => {
                            let sync = protocol::decode_sync(&frame[1..]).unwrap();
                            protocol::encode_sync_ok(&sync.drive)
                        }
                        _ => continue,
                    };
                    send.write_all(&(answer.len() as u32).to_be_bytes())
                        .await
                        .unwrap();
                    send.write_all(&answer).await.unwrap();
                }
            });
        }
    });
    (endpoint, accepted)
}

async fn folder(store: &Db, drive: &str, name: &str) -> String {
    let made = store.create_resource(urls::FOLDER, drive, name, None).await;
    made.unwrap().to_string()
}

async fn arrives(store: &Db, subject: &str) -> bool {
    within(async || store.get_resource(&subject.into()).await.is_ok()).await
}

#[tokio::test(flavor = "multi_thread")]
async fn sync_shares_the_endpoint_of_an_app() {
    let (a, drive, ours) = alices_store("peer_app_endpoint_a").await;
    let secret = a.get_default_agent().unwrap().build_secret().unwrap();
    let b = Db::init_temp("peer_app_endpoint_b").await.unwrap();
    b.load_agent_from_secret(&secret).await.unwrap();

    let endpoint = local_endpoint().await;
    let announced = Announced::default();
    endpoint.address_lookup().unwrap().add(announced.clone());
    endpoint.set_user_data_for_address_lookup(Some("the app's".parse().unwrap()));
    let node = endpoint.id().to_string();

    let protocols = peer::start_with_endpoint(a.clone(), endpoint.clone())
        .await
        .unwrap();
    let router = protocols
        .register(Router::builder(endpoint.clone()))
        .accept(APP_ALPN, Echo)
        .spawn();
    assert_eq!(peer::get_node_id(), Some(node.as_str()));
    assert_eq!(peer::endpoint().unwrap().id(), endpoint.id());
    // One peer per process, whoever owns the endpoint.
    assert!(peer::start_with_endpoint(a.clone(), endpoint.clone())
        .await
        .is_err());
    assert!(peer::start(a.clone()).await.is_err());

    // Both ways, next to the app's own protocol.
    let other = dialer_to(&endpoint).await;
    let app_connection = other.connect(endpoint.id(), APP_ALPN).await.unwrap();
    assert_eq!(echo(&app_connection).await, b"hello app");
    peer::sync_drive_with_peer_using(&other, &node, &drive, &b, true)
        .await
        .unwrap();
    assert!(b.get_resource(&ours.as_str().into()).await.is_ok());
    let theirs = folder(&b, &drive, "Theirs").await;
    peer::sync_drive_with_peer_using(&other, &node, &drive, &b, true)
        .await
        .unwrap();
    assert!(arrives(&a, &theirs).await);
    let live = folder(&a, &drive, "Live").await;
    assert!(arrives(&b, &live).await, "a live change is pushed");

    // Connections this device makes itself, and an app stream it accepts.
    let (far, mut dialed) = scripted_device().await;
    peer::add_endpoint_addr(&endpoint, local_addr(&far)).unwrap();
    let far_id = far.id().to_string();
    peer::sync_drive_with_peer_outcome(&far_id, &drive, &a)
        .await
        .unwrap();
    assert!(peer::live_peer_ids().contains(&far_id));
    let _dialed_stream = app_stream::dial(&a, &far_id, &drive, "test/app")
        .await
        .unwrap();
    let mut incoming = app_stream::listen("test/app");
    let stream = app_stream::dial_using(&other, &b, &node, &drive, "test/app")
        .await
        .unwrap();
    let _accepted_stream = incoming.recv().await.unwrap();

    // What to announce stays the app's.
    local_directory::advertise(std::slice::from_ref(&drive));
    local_directory::advertise_on(&endpoint, std::slice::from_ref(&drive));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        announced.0.lock().unwrap().as_deref(),
        Some("the app's"),
        "the user data of the endpoint"
    );

    // Stop ends all of ours, and nothing of the app.
    peer::stop().await;
    assert!(peer::endpoint().is_none());
    assert!(!endpoint.is_closed() && !router.is_shutdown());
    tokio::time::timeout(SOON, stream.closed())
        .await
        .expect("the accepted app stream ends");
    for what in ["sync", "app stream"] {
        let connection = dialed.recv().await.unwrap();
        tokio::time::timeout(SOON, connection.closed())
            .await
            .unwrap_or_else(|_| panic!("the dialed {what} ends"));
    }
    // Both ends of every live link were in this process.
    assert!(within(async || peer::live_peer_count() == 0).await);
    assert_eq!(echo(&app_connection).await, b"hello app");
    let again = other.connect(endpoint.id(), APP_ALPN).await.unwrap();
    assert_eq!(echo(&again).await, b"hello app");

    // While stopped: nothing in, nothing out.
    let missed = folder(&a, &drive, "Missed").await;
    let refused = peer::sync_drive_with_peer_using(&other, &node, &drive, &b, true).await;
    assert!(refused.is_err());
    assert!(
        app_stream::dial_using(&other, &b, &node, &drive, "test/app")
            .await
            .is_err()
    );
    assert!(incoming.try_recv().is_err());
    assert!(b.get_resource(&missed.as_str().into()).await.is_err());
    let out = peer::sync_drive_with_peer_using(&endpoint, &far_id, &drive, &a, true).await;
    assert!(out.unwrap_err().to_string().contains("stopped"));
    assert!(dialed.try_recv().is_err());

    // Another endpoint would be another device.
    let second = local_endpoint().await;
    assert!(peer::start_with_endpoint(a.clone(), second).await.is_err());

    // Again on the same endpoint: what was registered works again.
    let unused = peer::start_with_endpoint(a.clone(), endpoint.clone())
        .await
        .unwrap();
    peer::sync_drive_with_peer_using(&other, &node, &drive, &b, true)
        .await
        .unwrap();
    assert!(b.get_resource(&missed.as_str().into()).await.is_ok());
    assert!(
        app_stream::dial_using(&other, &b, &node, &drive, "test/app")
            .await
            .is_ok()
    );
    assert_eq!(echo(&app_connection).await, b"hello app");

    // Registered on the router of another endpoint it serves nobody.
    let elsewhere = local_endpoint().await;
    let _wrong = unused.register(Router::builder(elsewhere.clone())).spawn();
    let id = elsewhere.id().to_string();
    let lost = dialer_to(&elsewhere).await;
    let refused = peer::sync_drive_with_peer_using(&lost, &id, &drive, &b, true).await;
    assert!(refused.is_err());
}
