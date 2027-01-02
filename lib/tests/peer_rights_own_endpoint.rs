//! The rights on a device that runs its own endpoint (`peer::start`).
#![cfg(all(feature = "iroh", feature = "db"))]

#[path = "support/peer_rights.rs"]
mod peer_rights;

#[tokio::test(flavor = "multi_thread")]
async fn rights_on_our_own_endpoint() {
    let (store, drive, folder) = peer_rights::alices_store("peer_rights_own").await;
    let (_, router) = atomic_lib::sync::peer::start(store.clone()).await.unwrap();
    peer_rights::check(router.endpoint(), &store, &drive, &folder).await;
}
