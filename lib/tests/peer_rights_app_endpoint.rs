//! The rights on a device that syncs over the endpoint of an app
//! (`peer::start_with_endpoint`).
#![cfg(all(feature = "iroh", feature = "db"))]

#[path = "support/peer_rights.rs"]
mod peer_rights;

use atomic_lib::{iroh::protocol::Router, sync::peer};

#[tokio::test(flavor = "multi_thread")]
async fn rights_on_the_endpoint_of_an_app() {
    let (store, drive, folder) = peer_rights::alices_store("peer_rights_app").await;
    let endpoint = peer_rights::local_endpoint().await;
    let protocols = peer::start_with_endpoint(store.clone(), endpoint.clone())
        .await
        .unwrap();
    let _router = protocols
        .register(Router::builder(endpoint.clone()))
        .spawn();
    peer_rights::check(&endpoint, &store, &drive, &folder).await;
}
