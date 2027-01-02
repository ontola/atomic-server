//! A server opens its peer without waiting for the relay, and other devices
//! reach it right away. One process per test file: the peer is global.
#![cfg(all(feature = "iroh", feature = "db"))]

use atomic_lib::{sync::peer, Db, Storelike};
use std::time::Duration;

#[tokio::test(flavor = "multi_thread")]
async fn a_background_start_accepts_a_peer_before_the_relay() {
    let a = Db::init_temp("peer_start_background_a").await.unwrap();
    let (alice, drive) = a.setup("Alice").await.unwrap();
    let b = Db::init_temp("peer_start_background_b").await.unwrap();
    b.load_agent_from_secret(&alice.build_secret().unwrap())
        .await
        .unwrap();

    let (id, _router) = peer::start_in_background(a.clone(), None).await.unwrap();
    let endpoint = peer::endpoint().unwrap();
    assert!(
        endpoint.addr().relay_urls().next().is_none(),
        "the start waited for a relay"
    );

    let other = iroh::Endpoint::builder(iroh::endpoint::presets::N0)
        .relay_mode(iroh::RelayMode::Disabled)
        .bind()
        .await
        .unwrap();
    // No relay and no lookup: straight to the socket that is open now.
    let port = endpoint.bound_sockets()[0].port();
    peer::add_endpoint_addr(
        &other,
        iroh::EndpointAddr::new(id).with_ip_addr(([127, 0, 0, 1], port).into()),
    )
    .unwrap();
    peer::sync_drive_with_peer_using(&other, &id.to_string(), &drive, &b, true)
        .await
        .unwrap();

    // A change made now is pushed: the live loop does not wait either.
    let live = a
        .create_resource(
            "https://atomicdata.dev/classes/Folder",
            &drive,
            "Right away",
            None,
        )
        .await
        .unwrap();
    for _ in 0..100 {
        if b.get_resource(&live.as_str().into()).await.is_ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("the live change did not arrive");
}
