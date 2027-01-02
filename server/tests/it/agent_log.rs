//! What a server does with the key logs of agents
//! ([`atomic_lib::agent_log`]): a replaced key is refused on every way in, an
//! open socket of that key ends, and by default logs are not accepted.
//!
//! Run with: cargo test -p atomic-server --test it agent_log

use atomic_lib::{
    agent_log::make::Owner,
    agents::{Agent, ForAgent},
    client::{helpers::get_authentication_headers, ws::WsClient},
    sync::{
        protocol,
        replicate::{replicate_drive_to_remote, ReplicateAuth},
    },
    Db, Storelike, Value,
};
use std::time::Duration;

use crate::common::{start_server_with_store, wait_for_server};

const ACCEPT: &[&str] = &["--accept-agent-logs"];

struct Node {
    url: String,
    ws: String,
    store: Db,
}

async fn node(name: &str, args: &[&str]) -> Node {
    let (port, store) = start_server_with_store(name, args);
    wait_for_server(port).await;
    Node {
        url: format!("http://localhost:{port}"),
        ws: format!("ws://localhost:{port}/ws"),
        store,
    }
}

impl Node {
    /// The status of a request that is signed by `agent`.
    async fn get(&self, path: &str, agent: Option<&Agent>) -> reqwest::Response {
        let url = format!("{}{path}", self.url);
        let mut request = reqwest::Client::new().get(&url);
        request = request.header("Accept", "application/ad+json");
        for (name, value) in agent
            .map(|agent| get_authentication_headers(&url, agent).unwrap())
            .unwrap_or_default()
        {
            request = request.header(name, value);
        }
        request.send().await.unwrap()
    }

    async fn log_of(&self, owner: &Owner) -> Option<Vec<u8>> {
        let agent = urlencoding::encode(owner.day_one.subject.as_str()).into_owned();
        let response = self.get(&format!("/agent-log?agent={agent}"), None).await;
        match response.status().as_u16() {
            200 => Some(response.bytes().await.unwrap().to_vec()),
            404 => None,
            status => panic!("{status}"),
        }
    }

    async fn sign_in(&self, agent: &Agent) -> Result<WsClient, String> {
        let ws = WsClient::connect(&self.ws).await.unwrap();
        ws.authenticate(agent).await.map_err(|e| e.to_string())?;
        Ok(ws)
    }
}

#[tokio::test]
async fn a_replaced_key_is_refused_and_its_socket_ends() {
    let node = node("agent_log", ACCEPT).await;
    let alice = Owner::new();
    let page = "/search?q=x";
    let old = alice.agent(0);
    assert_eq!(node.get(page, Some(&old)).await.status(), 200);
    let thief = node.sign_in(&old).await.unwrap();
    assert!(!thief.is_closed());
    assert_eq!(node.log_of(&alice).await, None);

    // The owner has the new key and the log. This server knows neither.
    assert!(node.sign_in(&alice.agent(1)).await.is_err());
    let own = Db::init_temp("agent_log_owner").await.unwrap();
    own.set_accept_agent_logs(true);
    own.merge_agent_log(&alice.log(1), true).unwrap();
    let owner = WsClient::connect(&node.ws).await.unwrap();
    owner
        .authenticate_from(&own, &alice.agent(1))
        .await
        .unwrap();

    let ended = tokio::time::timeout(Duration::from_secs(10), thief.wait_closed());
    ended.await.expect("the socket of the old key ends");
    assert!(!owner.is_closed());
    assert!(node.sign_in(&old).await.is_err());
    assert_eq!(node.get(page, Some(&old)).await.status(), 401);
    assert_eq!(node.get(page, Some(&alice.agent(1))).await.status(), 200);
    assert_eq!(node.log_of(&alice).await, Some(alice.log(1)));
}

#[tokio::test]
async fn by_default_logs_are_not_accepted() {
    let node = node("agent_log_off", &[]).await;
    let alice = Owner::new();
    let ws = WsClient::connect(&node.ws).await.unwrap();
    let log = protocol::encode_agent_log("", &alice.log(1));
    ws.send_binary(log.clone()).await.unwrap();
    ws.authenticate(&alice.agent(0)).await.unwrap();
    let caps = ws.server_capabilities();
    assert!(!caps.iter().any(|cap| cap == protocol::CAP_AGENT_LOG));
    ws.send_binary(log).await.unwrap();
    node.sign_in(&alice.agent(0)).await.unwrap();
    assert!(node.sign_in(&alice.agent(1)).await.is_err());
    assert_eq!(node.store.agent_log(&alice.id()).unwrap(), None);

    // One that it has from before still counts, but it is not handed out.
    node.store.set_accept_agent_logs(true);
    node.store.merge_agent_log(&alice.log(1), true).unwrap();
    assert!(node.log_of(&alice).await.is_some());
    node.store.set_accept_agent_logs(false);
    assert!(node.sign_in(&alice.agent(0)).await.is_err());
    node.sign_in(&alice.agent(1)).await.unwrap();
    assert_eq!(node.log_of(&alice).await, None);
}

/// A copy of a drive comes with the logs of who may use it.
#[tokio::test]
async fn replication_carries_the_logs_of_a_drive() {
    let node = node("agent_log_replicate", ACCEPT).await;
    let db = Db::init_temp("agent_log_replicate_src").await.unwrap();
    db.set_accept_agent_logs(true);
    let (agent, drive) = db.setup("Alice").await.unwrap();
    let alice = Owner::of(agent.clone());
    let (bob, stranger) = (Owner::new(), Owner::new());
    for other in [&bob, &stranger] {
        db.merge_agent_log(&other.log(1), true).unwrap();
    }
    let mut root = db.get_resource(&drive.as_str().into()).await.unwrap();
    let writers = [&agent, &bob.day_one].map(|agent| agent.subject.to_string().into());
    let writers = Value::ResourceArray(writers.to_vec());
    root.set_unsafe(atomic_lib::urls::WRITE.into(), writers)
        .unwrap();
    root.save_locally(&db).await.unwrap();
    db.merge_agent_log(&alice.log(1), true).unwrap();
    db.set_default_agent(alice.agent(1));

    let outcome = replicate_drive_to_remote(
        &db,
        &drive,
        &node.ws,
        &ForAgent::AgentSubject(agent.subject.clone()),
        ReplicateAuth::Agent(Box::new(alice.agent(1))),
    )
    .await
    .unwrap();
    assert!(outcome.in_sync);
    assert_eq!(node.log_of(&alice).await, Some(alice.log(1)));
    assert_eq!(node.log_of(&bob).await, Some(bob.log(1)));
    assert_eq!(node.log_of(&stranger).await, None);
}
