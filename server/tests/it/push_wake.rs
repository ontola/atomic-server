//! `/push-devices`: a phone is woken for a message someone else sent, by a
//! request that says nothing, and forgotten once its push service answers 410.
//!
//! Run: cargo test -p atomic-server --test it push_wake

use std::io::{Read, Write};
use std::sync::mpsc;
use std::time::Duration;

use atomic_lib::{
    agents::Agent, client::connected::Client, db::trees::Tree, errors::AtomicResult, urls,
    Resource, Value,
};

use crate::common::{start_server_with_store, wait_for_server};

/// A push service: passes on the path and body of each request, and answers
/// `410 Gone`.
fn push_service() -> (String, mpsc::Receiver<(String, String)>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut request = String::new();
            let mut buf = [0u8; 4096];
            // Until the body is in: it ends with the closing brace.
            while !request.ends_with('}') {
                match stream.read(&mut buf) {
                    Ok(n) if n > 0 => request.push_str(&String::from_utf8_lossy(&buf[..n])),
                    _ => break,
                }
            }
            let _ = stream
                .write_all(b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            let path = request.split(' ').nth(1).unwrap_or_default().to_string();
            let body = request.split("\r\n\r\n").nth(1).unwrap_or_default();
            let _ = tx.send((path, body.to_string()));
        }
    });
    (origin, rx)
}

async fn register(server_url: &str, agent: &Agent, endpoint: &str) {
    let url = format!("{server_url}/push-devices");
    let body = serde_json::json!({ "endpoint": endpoint }).to_string();
    let mut request = reqwest::Client::new().post(&url);
    let headers =
        atomic_lib::client::get_authentication_headers_v2("POST", &url, body.as_bytes(), agent)
            .unwrap();
    for (key, value) in headers {
        request = request.header(key, value);
    }
    let status = request.body(body).send().await.unwrap().status();
    assert_eq!(status, 204);
}

fn list(items: &[&str]) -> Value {
    Value::ResourceArray(items.iter().map(|i| (*i).into()).collect())
}

#[tokio::test]
async fn a_message_wakes_the_phone_of_the_other_person() -> AtomicResult<()> {
    let (push, pushed) = push_service();
    let (port, store) =
        start_server_with_store("push_wake", &["--notify-private-push-origin", &push]);
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{port}");
    let alice_client = Client::new(&server_url).await?;
    let bob_client = Client::new(&server_url).await?;
    let alice = alice_client.new_agent("Alice").await?;
    let bob = bob_client.new_agent("Bob").await?;
    register(&server_url, &alice, &format!("{push}/alice")).await;
    register(&server_url, &bob, &format!("{push}/bob")).await;
    let rows = || store.kv.scan_prefix(Tree::PluginMeta, b"push-device/v1/");
    assert_eq!(rows().count(), 2);

    let mut talk = Resource::new("did:ad:placeholder".into());
    talk.set_unsafe(urls::IS_A.into(), list(&[urls::DRIVE, urls::CONVERSATION]))?;
    let members = list(&[alice.subject.as_str(), bob.subject.as_str()]);
    talk.set_unsafe(urls::READ.into(), members.clone())?;
    talk.set_unsafe(urls::APPEND.into(), members)?;
    talk.set_unsafe(urls::CONVERSATION_KEYS.into(), Value::String("{}".into()))?;
    let talk = talk.save_remote(alice_client.store()).await?;
    let mut message = Resource::new("did:ad:placeholder".into());
    message.set_unsafe(urls::IS_A.into(), list(&[urls::SEALED_MESSAGE]))?;
    message.set_unsafe(urls::PARENT.into(), Value::AtomicUrl(talk.as_str().into()))?;
    message.set_unsafe(urls::SEALED.into(), Value::String("ciphertext".into()))?;
    message.save_remote(alice_client.store()).await?;

    let (path, body) = tokio::task::spawn_blocking(move || {
        let first = pushed
            .recv_timeout(Duration::from_secs(8))
            .expect("no push");
        assert!(
            pushed.recv_timeout(Duration::from_secs(1)).is_err(),
            "one phone, once"
        );
        first
    })
    .await
    .map_err(|e| e.to_string())?;
    assert_eq!(path, "/bob");
    assert_eq!(body, r#"{"wake":"sync"}"#);
    assert_eq!(rows().count(), 1, "Bob's device is gone, Alice's is not");
    Ok(())
}
