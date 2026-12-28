//! `/shared-with-me`: how someone's app hears that they were added by their
//! Atomic ID. Their private drive is not on this server, as with Cloud Vault.
//!
//! Run: cargo test -p atomic-server --test it shared_with_me

use std::time::Duration;

use atomic_lib::{
    agents::Agent, client::connected::Client, errors::AtomicResult, urls, Resource, Storelike,
    Value,
};
use serde_json::Value as Json;

use crate::common::{start_server_with_store, wait_for_server};

async fn shares(server_url: &str, agent: &Agent) -> Vec<Json> {
    let url = format!("{server_url}/shared-with-me");
    let body = atomic_lib::client::fetch_body(&url, "application/json", Some(agent))
        .await
        .unwrap();
    let json: Json = serde_json::from_str(&body).unwrap();
    json["shares"].as_array().unwrap().clone()
}

/// The server keeps a share just after it applied the commit.
async fn shares_once(server_url: &str, agent: &Agent, count: usize) -> Vec<Json> {
    for _ in 0..50 {
        let found = shares(server_url, agent).await;
        if found.len() == count {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("not {count} shares");
}

fn list(items: &[&str]) -> Value {
    Value::ResourceArray(items.iter().map(|i| (*i).into()).collect())
}

async fn make(client: &Client, class: &str, parent: Option<&str>, name: &str) -> String {
    let mut resource = Resource::new("did:ad:placeholder".into());
    resource
        .set_unsafe(urls::IS_A.into(), list(&[class]))
        .unwrap();
    resource.set_name(name).unwrap();
    if let Some(parent) = parent {
        resource
            .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(parent.into()))
            .unwrap();
    }
    resource.save_remote(client.store()).await.unwrap()
}

async fn set_readers(client: &Client, subject: &str, readers: &[&str]) {
    let mut resource = client.get_resource(subject).await.unwrap();
    resource
        .set_unsafe(urls::READ.into(), list(readers))
        .unwrap();
    resource.save_remote(client.store()).await.unwrap();
}

#[tokio::test]
async fn someone_added_by_atomic_id_hears_of_it_while_they_may_read_it() -> AtomicResult<()> {
    let (port, store) = start_server_with_store("shared_with_me", &[]);
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{port}");
    let alice_client = Client::new(&server_url).await?;
    let bob_client = Client::new(&server_url).await?;
    let alice = alice_client.new_agent("Alice").await?;
    let bob = bob_client.new_agent("Bob").await?;
    let bobs_home = {
        let device = atomic_lib::Db::init_redb(None).await?;
        device.set_default_agent(bob.clone());
        device.private_drive_subject()?
    };
    assert!(!store.has_stored_resource(&bobs_home.as_str().into()));

    let drive = make(&alice_client, urls::DRIVE, None, "Household").await;
    let page = make(&alice_client, urls::FOLDER, Some(&drive), "Groceries").await;
    let private = make(&alice_client, urls::FOLDER, Some(&drive), "Diary").await;
    assert!(shares(&server_url, &bob).await.is_empty());

    // One page inside a drive that Bob cannot read.
    set_readers(&alice_client, &page, &[bob.subject.as_str()]).await;
    let [share] = &shares_once(&server_url, &bob, 1).await[..] else {
        unreachable!()
    };
    assert_eq!(share["subject"], page.as_str());
    assert_eq!(share["name"], "Groceries");
    assert_eq!(share["by"], alice.subject.as_str());
    assert!(share["at"].as_i64().unwrap() > 0);
    assert!(share["commit"].as_str().unwrap().contains(":commit:"));
    assert!(shares(&server_url, &alice).await.is_empty(), "not hers");

    set_readers(&alice_client, &drive, &[bob.subject.as_str()]).await;
    shares_once(&server_url, &bob, 2).await;

    // Not even its name after that.
    set_readers(&alice_client, &drive, &[]).await;
    set_readers(&alice_client, &page, &[]).await;
    assert!(shares(&server_url, &bob).await.is_empty());
    assert!(bob_client.get_resource(&private).await.is_err());

    let url = format!("{server_url}/shared-with-me");
    let unsigned = reqwest::get(&url).await.map_err(|e| e.to_string())?;
    assert_eq!(unsigned.status(), 401);
    Ok(())
}

/// The server signs the right of someone who opens an invite, who put it on
/// their lists by that.
#[tokio::test]
async fn an_accepted_invite_is_not_told() -> AtomicResult<()> {
    let (port, _store) = start_server_with_store("shared_by_invite", &[]);
    wait_for_server(port).await;
    let server_url = format!("http://localhost:{port}");
    let alice_client = Client::new(&server_url).await?;
    let bob_client = Client::new(&server_url).await?;
    let alice = alice_client.new_agent("Alice").await?;
    let bob = bob_client.new_agent("Bob").await?;
    let drive = make(&alice_client, urls::DRIVE, None, "Household").await;
    let token = atomic_lib::invite_token::InviteToken::new_for_server(
        drive.clone(),
        true,
        atomic_lib::utils::now() + 60_000,
        &alice,
        Some(1),
        Some(&server_url),
    )?
    .encode()?;
    atomic_lib::client::helpers::accept_invite_at_server(&server_url, &token, &bob).await?;
    bob_client.get_resource(&drive).await?;

    let page = make(&alice_client, urls::DRIVE, None, "Later").await;
    set_readers(&alice_client, &page, &[bob.subject.as_str()]).await;
    let found = shares_once(&server_url, &bob, 1).await;
    assert_eq!(found[0]["subject"], page.as_str());
    Ok(())
}
