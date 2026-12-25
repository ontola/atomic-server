//! `GET /access-statement`: a server signs that somebody has a right of their
//! own on a resource, for a service that cannot look into the drive.
//!
//! Run: cargo test -p atomic-server --test it access_statement

use atomic_lib::{
    agents::{decode_base64, Agent},
    client::{connected::Client, get_authentication_headers},
    urls, Resource, Storelike, Value,
};
use ed25519_dalek::{Signature, VerifyingKey};

use crate::common::{start_server, wait_for_server};

const NONCE: &str = "nonce-of-16-or-more_chars";

async fn ask(base: &str, query: &str, agent: Option<&Agent>) -> (u16, serde_json::Value) {
    let url = format!("{base}/access-statement?{query}");
    let mut request = reqwest::Client::new().get(&url);
    if let Some(agent) = agent {
        for (key, value) in get_authentication_headers(&url, agent).unwrap() {
            request = request.header(key, value);
        }
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or_default())
}

fn query(subject: &str, right: &str) -> String {
    let subject = urlencoding::encode(subject);
    format!("subject={subject}&right={right}&nonce={NONCE}")
}

fn agents(agents: &[&str]) -> Value {
    Value::ResourceArray(agents.iter().map(|a| (*a).into()).collect())
}

#[tokio::test]
async fn a_statement_says_who_has_a_right_of_their_own() {
    let port = start_server("access_statement");
    wait_for_server(port).await;
    let base = format!("http://localhost:{port}");

    let [owner, member, stranger] =
        ["owner", "member", "stranger"].map(|name| Agent::new(Some(name)).unwrap());
    let client = Client::new(&base).await.unwrap();
    client.store().set_default_agent(owner.clone());

    // Everybody may read this drive; the owner and the member are named in it.
    let mut drive = Resource::new("did:ad:placeholder".into());
    for (property, value) in [
        (urls::IS_A, agents(&[urls::DRIVE])),
        (urls::WRITE, agents(&[owner.subject.as_str()])),
        (
            urls::READ,
            agents(&[urls::PUBLIC_AGENT, member.subject.as_str()]),
        ),
    ] {
        drive.set_unsafe(property.into(), value).unwrap();
    }
    let drive = drive.save_remote(client.store()).await.unwrap();
    let mut page = client.new_resource(&drive).unwrap();
    page.set_name("Page").unwrap();
    let page = page.save_remote(client.store()).await.unwrap();

    // The node key is made while the server starts, which HTTP does not wait for.
    let mut answer = (0, serde_json::Value::Null);
    for _ in 0..300 {
        answer = ask(&base, &query(&page, "read"), Some(&member)).await;
        if answer.0 == 200 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let (status, signed) = answer;
    assert_eq!(status, 200, "{signed}");

    let text = signed["statement"].as_str().unwrap();
    let node: [u8; 32] = {
        let hex = signed["node"].as_str().unwrap();
        assert_eq!(hex.len(), 64);
        std::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
    };
    let signature = decode_base64(signed["signature"].as_str().unwrap()).unwrap();
    let signature = Signature::from_slice(&signature).unwrap();
    let key = VerifyingKey::from_bytes(&node).unwrap();
    let message = format!("atomic-access-statement/v1\n{text}");
    key.verify_strict(message.as_bytes(), &signature).unwrap();
    key.verify_strict(text.as_bytes(), &signature)
        .expect_err("the purpose is part of what is signed");

    let statement: serde_json::Value = serde_json::from_str(text).unwrap();
    assert_eq!(statement["subject"], page.as_str());
    assert_eq!(statement["drive"], drive.as_str());
    assert_eq!(statement["agent"], member.subject.as_str());
    assert_eq!(statement["right"], "read");
    assert_eq!(statement["nonce"], NONCE);
    let valid = statement["expiresAt"].as_i64().unwrap() - atomic_lib::utils::now();
    assert!((60_000..=120_000).contains(&valid), "valid for {valid} ms");

    let missing = format!("{page}x");
    for (what, query, agent, expected) in [
        ("owner writes", query(&page, "write"), Some(&owner), 200),
        (
            "the drive itself",
            query(&drive, "read"),
            Some(&member),
            200,
        ),
        ("member writes", query(&page, "write"), Some(&member), 401),
        ("public only", query(&page, "read"), Some(&stranger), 401),
        ("not signed in", query(&page, "read"), None, 401),
        ("unknown", query(&missing, "read"), Some(&member), 404),
        (
            "on another server",
            query("https://elsewhere.invalid/x", "read"),
            Some(&member),
            404,
        ),
        ("other right", query(&page, "append"), Some(&owner), 400),
        (
            "nonce with other text",
            query(&page, "read").replace(NONCE, "a%22%2C%22right%22%3A%22write"),
            Some(&owner),
            400,
        ),
    ] {
        let (status, body) = ask(&base, &query, agent).await;
        assert_eq!(status, expected, "{what}: {body}");
    }
}
