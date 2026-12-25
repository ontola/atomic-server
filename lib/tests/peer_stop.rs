//! Stopping the Iroh peer closes its sockets, and a later start continues
//! under the same node id. One process per test file: the peer is global.
#![cfg(all(feature = "iroh", feature = "db"))]

use atomic_lib::{sync::peer, Db, Storelike};
use std::net::UdpSocket;
use std::time::Duration;

async fn within(limit: Duration, mut check: impl AsyncFnMut() -> bool) -> bool {
    let until = tokio::time::Instant::now() + limit;
    while tokio::time::Instant::now() < until {
        if check().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// Another device, that knows where the peer of this process is.
async fn dialer() -> iroh::Endpoint {
    let endpoint = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .bind()
        .await
        .unwrap();
    peer::add_endpoint_addr(&endpoint, peer::endpoint().unwrap().addr()).unwrap();
    endpoint
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_peer_is_silent_and_starts_again() {
    let a = Db::init_temp("peer_stop_a").await.unwrap();
    let (alice, drive) = a.setup("Alice").await.unwrap();
    let b = Db::init_temp("peer_stop_b").await.unwrap();
    b.load_agent_from_secret(&alice.build_secret().unwrap())
        .await
        .unwrap();

    let (id, router) = peer::start(a.clone()).await.unwrap();
    drop(router);
    let port = peer::endpoint().unwrap().bound_sockets()[0].port();
    assert!(UdpSocket::bind(("0.0.0.0", port)).is_err());

    let other = dialer().await;
    peer::sync_drive_with_peer_using(&other, &id.to_string(), &drive, &b, true)
        .await
        .unwrap();
    assert!(peer::live_peer_count() > 0);

    peer::stop().await;
    assert!(peer::endpoint().is_none());
    assert_eq!(peer::live_peer_count(), 0);
    assert!(
        within(Duration::from_secs(5), async || {
            UdpSocket::bind(("0.0.0.0", port)).is_ok()
        })
        .await,
        "the socket is still open"
    );
    // A second stop has nothing to do.
    peer::stop().await;

    // Written while silent; it arrives after the next start.
    let folder = a
        .create_resource(
            "https://atomicdata.dev/classes/Folder",
            &drive,
            "While away",
            None,
        )
        .await
        .unwrap();
    let (again, _router) = peer::start(a.clone()).await.unwrap();
    assert_eq!(again, id);
    let fresh = dialer().await;
    peer::sync_drive_with_peer_using(&fresh, &id.to_string(), &drive, &b, true)
        .await
        .unwrap();
    assert!(b.get_resource(&folder.as_str().into()).await.is_ok());

    // One push loop, not two: a live change arrives.
    let live = a
        .create_resource(
            "https://atomicdata.dev/classes/Folder",
            &drive,
            "Live again",
            None,
        )
        .await
        .unwrap();
    assert!(
        within(Duration::from_secs(10), async || {
            b.get_resource(&live.as_str().into()).await.is_ok()
        })
        .await
    );
}
