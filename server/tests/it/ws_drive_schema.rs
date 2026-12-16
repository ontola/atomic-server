//! The server sends a drive's schema block once per drive per connection,
//! ahead of its answer to the first `SYNC`, and not again on later ones.
//!
//! Run with: cargo test -p atomic-server --test it ws_drive_schema

use atomic_lib::{
    client::{
        connected::Client,
        ws::{WsClient, WsMessage},
    },
    schema::json_schema::{ensure_ontology_with, EnsureTarget, OntologyPlan, PropertyPlan},
    sync::protocol,
    urls, Value,
};
use std::time::Duration;
use tokio::sync::broadcast::Receiver;

use crate::common::{start_server, wait_for_server};

/// Every `DRIVE_SCHEMA` frame that arrives within two seconds: long enough
/// for the server to answer the `SYNC` just sent, and everything before it.
async fn schemas_received(rx: &mut Receiver<WsMessage>) -> Vec<protocol::DriveSchema> {
    let mut schemas = Vec::new();
    let window = tokio::time::sleep(Duration::from_secs(2));
    tokio::pin!(window);
    loop {
        tokio::select! {
            _ = &mut window => return schemas,
            message = rx.recv() => match message {
                Ok(WsMessage::DriveSchema { schema }) => schemas.push(schema),
                Ok(WsMessage::Error { message, .. }) => panic!("SYNC refused: {message}"),
                Ok(_) => continue,
                Err(e) => panic!("connection closed: {e}"),
            },
        }
    }
}

#[tokio::test]
async fn the_schema_block_is_sent_once_per_drive_per_connection() {
    let port = start_server("ws_drive_schema");
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{port}");
    let ws_url = format!("ws://localhost:{port}/ws");

    let client = Client::new(&server_url).await.unwrap();
    let alice = client.new_agent("Alice").await.unwrap();
    let drive = client.new_drive(&alice, "Issues").await.unwrap();
    let schema = ensure_ontology_with(
        client.store(),
        &drive.as_str().into(),
        &OntologyPlan {
            shortname: "issues".into(),
            properties: vec![PropertyPlan {
                shortname: "priority".into(),
                datatype: urls::INTEGER.into(),
                ..Default::default()
            }],
            ..Default::default()
        },
        &alice,
        &EnsureTarget {
            remote: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let priority = schema.properties["priority"].clone();
    let mut row = client.new_resource(&drive).unwrap();
    row.set_unsafe(priority.clone(), Value::Integer(2)).unwrap();
    row.save_remote(client.store()).await.unwrap();

    let ws = WsClient::connect(&ws_url).await.unwrap();
    ws.authenticate(&alice).await.unwrap();
    let mut rx = ws.subscribe();
    let sync = || protocol::encode_sync(&drive, "", &[], &Default::default());

    ws.send_binary(sync()).await.unwrap();
    let first = schemas_received(&mut rx).await;
    assert_eq!(first.len(), 1, "one block ahead of the first answer");
    assert_eq!(first[0].properties[&priority].shortname, "priority");

    ws.send_binary(sync()).await.unwrap();
    assert!(
        schemas_received(&mut rx).await.is_empty(),
        "a second SYNC on the same connection gets no block"
    );

    // A new connection gets it again.
    let again = WsClient::connect(&ws_url).await.unwrap();
    again.authenticate(&alice).await.unwrap();
    let mut rx = again.subscribe();
    again.send_binary(sync()).await.unwrap();
    assert_eq!(schemas_received(&mut rx).await.len(), 1);
}
