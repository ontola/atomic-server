//! The bytes of a file that the desktop app's virtual drive stored in chunks
//! follow the drive to another server: each chunk is asked for by its own hash.

use atomic_lib::{
    agents::{Agent, ForAgent},
    client::ws::{WsClient, WsMessage},
    db::trees::Tree,
    identifiers,
    sync::{
        engine, protocol,
        replicate::{merge_drive_with_host, take_drive_from_host, ReplicateOutcome},
    },
    urls,
    values::SubResource,
    Db, Storelike, Value,
};

use crate::common::{start_server_with_store, wait_for_server};

const CHUNK: usize = 1024 * 1024;

fn bytes(seed: u8, len: usize) -> Vec<u8> {
    let mut out = vec![0; len];
    blake3::Hasher::new()
        .update(&[seed])
        .finalize_xof()
        .fill(&mut out);
    out
}

/// The File values for `data`, as `desktop/src/vfs.rs` `commit_file` makes it: over 4 MiB in chunks.
async fn stored(db: &Db, data: &[u8]) -> Vec<(&'static str, Value)> {
    let whole = blake3::hash(data);
    let blob = |hash: &blake3::Hash| identifiers::blob_subject(&hash.to_hex());
    let mut props = vec![
        (urls::INTERNAL_ID, Value::String(whole.to_hex().to_string())),
        (urls::BLOB, Value::AtomicUrl(blob(&whole).into())),
        (urls::MIMETYPE, Value::String("application/pdf".into())),
        (
            urls::DOWNLOAD_URL,
            Value::String(format!("/download/files/{}", whole.to_hex())),
        ),
    ];
    if data.len() > 4 * CHUNK {
        let mut refs = Vec::new();
        for chunk in data.chunks(CHUNK) {
            let hash = blake3::hash(chunk);
            db.put_blob(hash.as_bytes(), chunk).await.unwrap();
            refs.push(SubResource::from(blob(&hash)));
        }
        props.push((urls::CHUNKS, Value::ResourceArray(refs)));
    } else {
        db.put_blob(whole.as_bytes(), data).await.unwrap();
    }
    props
}

async fn file(db: &Db, drive: &str, name: &str, data: &[u8]) -> String {
    let props = stored(db, data).await;
    db.create_resource(urls::FILE, drive, name, Some(props))
        .await
        .unwrap()
}

async fn has(db: &Db, data: &[u8]) -> bool {
    db.has_blob(blake3::hash(data).as_bytes()).await.unwrap()
}

/// How many chunks of `data` are in `db`.
async fn chunks_here(db: &Db, data: &[u8]) -> usize {
    let mut here = 0;
    for chunk in data.chunks(CHUNK) {
        here += has(db, chunk).await as usize;
    }
    here
}

fn forget(db: &Db, data: &[u8]) {
    let key = *blake3::hash(data).as_bytes();
    db.kv.remove(Tree::Blobs, &key).unwrap();
}

async fn download(port: u16, data: &[u8]) -> (u16, bool) {
    let hash = blake3::hash(data).to_hex();
    let url = format!("http://localhost:{port}/download/files/{hash}");
    let response = reqwest::get(url).await.unwrap();
    let status = response.status().as_u16();
    (status, response.bytes().await.unwrap() == data)
}

/// `node` is what the desktop app embeds: a server of its own that runs as the
/// person. `host` is where the drive is hosted.
struct Servers {
    host_port: u16,
    host: Db,
    node_port: u16,
    node: Db,
    alice: Agent,
    drive: String,
}

impl Servers {
    async fn start(name: &'static str) -> Self {
        let (host_port, host) = start_server_with_store(name, &[]);
        let (node_port, node) = start_server_with_store(name, &[]);
        wait_for_server(host_port).await;
        wait_for_server(node_port).await;
        let alice = node.create_agent(Some("Alice")).await.unwrap();
        node.set_default_agent(alice.clone());
        let drive = node.create_drive("Work").await.unwrap();
        Self {
            host_port,
            host,
            node_port,
            node,
            alice,
            drive,
        }
    }

    async fn merge(&self) -> ReplicateOutcome {
        let ws = format!("ws://localhost:{}/ws", self.host_port);
        merge_drive_with_host(&self.node, &self.drive, &ws, self.alice.clone())
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn a_file_in_chunks_reaches_the_host_and_an_edit_sends_only_what_changed() {
    let s = Servers::start("chunked_push").await;
    let small = bytes(1, CHUNK);
    let large = bytes(2, 12 * CHUNK);
    file(&s.node, &s.drive, "small.pdf", &small).await;
    let subject = file(&s.node, &s.drive, "large.pdf", &large).await;

    let outcome = s.merge().await;
    assert!(outcome.in_sync && !outcome.files_missing, "{outcome:?}");
    assert_eq!(outcome.blobs_served, 13);
    assert_eq!(chunks_here(&s.host, &large).await, 12);
    assert!(!has(&s.host, &large).await, "nothing is stored twice");
    assert_eq!(download(s.host_port, &large).await, (200, true));
    assert_eq!(download(s.host_port, &small).await, (200, true));

    let mut edited = large.clone();
    edited[5 * CHUNK..6 * CHUNK].copy_from_slice(&bytes(3, CHUNK));
    let mut resource = s.node.get_resource(&subject.as_str().into()).await.unwrap();
    for (property, value) in stored(&s.node, &edited).await {
        resource.set(property.into(), value, &s.node).await.unwrap();
    }
    resource.save(&s.node).await.unwrap();
    let outcome = s.merge().await;
    assert!(outcome.in_sync && !outcome.files_missing, "{outcome:?}");
    assert_eq!(outcome.blobs_served, 1, "only the chunk that changed");
    assert_eq!(download(s.host_port, &edited).await, (200, true));

    let outcome = s.merge().await;
    assert_eq!((outcome.pushed, outcome.blobs_served), (0, 0));
    assert!(outcome.in_sync && !outcome.files_missing);
}

/// The other way: a node takes the resources of a drive from its host, and a
/// file when somebody opens it. A host that pushes sends the bytes as well.
#[tokio::test]
async fn a_file_in_chunks_on_the_host_can_be_opened_and_pushed_from_there() {
    let s = Servers::start("chunked_take").await;
    s.merge().await;
    let own = s.host.get_default_agent().unwrap();
    s.host.set_default_agent(s.alice.clone());
    let large = bytes(4, 6 * CHUNK);
    file(&s.host, &s.drive, "large.pdf", &large).await;
    s.host.set_default_agent(own);

    let ws = format!("ws://localhost:{}/ws", s.host_port);
    let outcome = take_drive_from_host(&s.node, &s.drive, &ws, s.alice.clone())
        .await
        .unwrap();
    assert_eq!(outcome.pulled, 1);
    assert_eq!(chunks_here(&s.node, &large).await, 0);
    assert_eq!(
        download(s.node_port, &large).await,
        (404, false),
        "not here is no server error"
    );
    assert_eq!(download(s.host_port, &large).await, (200, true));
    let client = WsClient::connect(&ws).await.unwrap();
    client.authenticate(&s.alice).await.unwrap();
    for chunk in large.chunks(CHUNK) {
        let got = client.fetch_blob(blake3::hash(chunk).as_bytes()).await;
        assert_eq!(got.unwrap(), chunk);
    }

    // The history is level now, and the bytes still follow.
    let ws = format!("ws://localhost:{}/ws", s.node_port);
    let outcome = merge_drive_with_host(&s.host, &s.drive, &ws, s.alice.clone())
        .await
        .unwrap();
    assert!(outcome.in_sync && !outcome.files_missing, "{outcome:?}");
    assert_eq!(download(s.node_port, &large).await, (200, true));
}

#[tokio::test]
async fn bytes_that_did_not_arrive_are_reported_and_follow_at_the_next_merge() {
    let s = Servers::start("chunked_repair").await;
    let large = bytes(5, 10 * CHUNK);
    file(&s.node, &s.drive, "large.pdf", &large).await;
    let late: Vec<&[u8]> = large.chunks(CHUNK).skip(6).collect();
    late.iter().for_each(|chunk| forget(&s.node, chunk));

    let outcome = s.merge().await;
    assert!(outcome.in_sync && outcome.files_missing, "{outcome:?}");
    assert_eq!(chunks_here(&s.host, &large).await, 6);
    assert_eq!(download(s.host_port, &large).await, (404, false));

    for chunk in late {
        let hash = blake3::hash(chunk);
        s.node.put_blob(hash.as_bytes(), chunk).await.unwrap();
    }
    let outcome = s.merge().await;
    assert_eq!((outcome.pushed, outcome.blobs_served), (0, 4));
    assert!(outcome.in_sync && !outcome.files_missing, "{outcome:?}");
    assert_eq!(download(s.host_port, &large).await, (200, true));
}

/// A backup can bring a file in chunks back as one blob.
#[tokio::test]
async fn a_file_in_chunks_that_is_only_here_as_a_whole_follows_as_a_whole() {
    let s = Servers::start("chunked_whole").await;
    let large = bytes(6, 6 * CHUNK);
    file(&s.node, &s.drive, "large.pdf", &large).await;
    large.chunks(CHUNK).for_each(|chunk| forget(&s.node, chunk));
    let whole = blake3::hash(&large);
    s.node.put_blob(whole.as_bytes(), &large).await.unwrap();

    s.merge().await;
    let outcome = s.merge().await;
    assert!(outcome.in_sync && !outcome.files_missing, "{outcome:?}");
    assert!(has(&s.host, &large).await);
    assert_eq!(download(s.host_port, &large).await, (200, true));
}

/// What a sender from before this does: push, answer each `BLOB_REQUEST` with
/// the blob of that hash, and know nothing of chunks.
#[tokio::test]
async fn an_older_sender_delivers_every_chunk() {
    let s = Servers::start("chunked_old_sender").await;
    s.merge().await;
    let large = bytes(7, 12 * CHUNK);
    let subject = file(&s.node, &s.drive, "large.pdf", &large).await;
    let ws = format!("ws://localhost:{}/ws", s.host_port);
    let client = WsClient::connect(&ws).await.unwrap();
    client.authenticate(&s.alice).await.unwrap();
    let mut incoming = client.subscribe();
    let state =
        engine::collect_readable_snapshots(&s.node, &ForAgent::from(&s.alice), &[subject]).await;
    let state = [(state[0].0.as_str(), state[0].1.as_slice())];
    for push in protocol::encode_sync_push_chunks(&s.drive, &state) {
        client.send_binary(push).await.unwrap();
    }

    let mut most = 0;
    let mut waiting = Vec::new();
    for _ in 0..12 {
        // Everything it asks before it gets an answer.
        while let Ok(Ok(message)) =
            tokio::time::timeout(std::time::Duration::from_millis(200), incoming.recv()).await
        {
            if let WsMessage::BlobRequest { hash } = message {
                waiting.push(hash);
            }
        }
        most = most.max(waiting.len());
        let hash = waiting.remove(0);
        let chunk = s.node.get_blob(&hash).await.unwrap().unwrap();
        client
            .send_binary(protocol::encode_blob_response(&hash, &chunk))
            .await
            .unwrap();
    }
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(most, 4, "a large file is asked for a few chunks at a time");
    assert_eq!(download(s.host_port, &large).await, (200, true));
}
