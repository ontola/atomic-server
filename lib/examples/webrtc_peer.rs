//! A native node that syncs drives with web browsers over WebRTC
//! ([`atomic_lib::sync::webrtc`]), driven by commands on stdin, one per line,
//! each answered by a line of JSON. Made for
//! `browser/e2e/scripts/verify-native-peer-sync.mjs`; handy by hand too.
//!
//! ```sh
//! cargo run -p atomic_lib --features webrtc --example webrtc_peer -- <folder> <portal>
//! ```
//!
//! `folder` keeps the database (a new agent is made in an empty one). `portal`
//! is the site whose `/webrtc-signal` is used, `http://127.0.0.1:6791` for the
//! `peer_signaling` example of `atomic-saas`.

use atomic_lib::agents::Agent;
use atomic_lib::invite_token::InviteToken;
use atomic_lib::sync::webrtc::{automatic_room, Options, PeerRoom, WebRtcSync};
use atomic_lib::{errors::AtomicResult, urls, Db, Storelike, Value};
use serde_json::{json, Value as Json};
use std::time::{Duration, Instant};

const COMMANDS: &str = "\
agent                              who this node is
secret | sign-in SECRET            of that agent | be that agent
home                               make the agent's private drive
list DRIVE                         list a drive in the private drive
drive NAME                         make a drive
share DRIVE AGENT                  let AGENT read and write it
share-read DRIVE AGENT             let AGENT only read it
start | stop                       peer sync, off at first
join DRIVE AGENT [INVITE]          take a drive from AGENT
invite DRIVE                       an invite to write in it
has SUBJECT                        whether it is stored here
status                             how each drive is doing
folder DRIVE NAME                  make a folder
file DRIVE SIZE                    make a file of SIZE bytes
set SUBJECT PROPERTY TEXT
wait SUBJECT PROPERTY TEXT         until it has that value
wait-blob HASH | wait-gone SUBJECT
delete SUBJECT";

struct Node {
    db: Db,
    portal: String,
    sync: Option<WebRtcSync>,
}

#[tokio::main]
async fn main() -> AtomicResult<()> {
    let mut args = std::env::args().skip(1);
    let (Some(folder), Some(portal)) = (args.next(), args.next()) else {
        return Err(format!("Usage: webrtc_peer <folder> <portal>\n\n{COMMANDS}").into());
    };
    if std::env::var("RUST_LOG").is_ok() {
        use tracing_subscriber::layer::SubscriberExt;
        use tracing_subscriber::util::SubscriberInitExt;
        tracing_subscriber::registry()
            .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
            .with(tracing_subscriber::filter::LevelFilter::DEBUG)
            .init();
    }
    let folder = std::path::PathBuf::from(folder);
    std::fs::create_dir_all(&folder)?;
    let db = Db::init_redb_file(&folder.join("store.redb"), None, &folder.join("uploads")).await?;
    db.populate().await?;
    db.set_default_agent(Agent::new(Some("Native"))?);
    let mut node = Node {
        db,
        portal,
        sync: None,
    };
    // Blocks only this thread: the runtime has others for the sync.
    for line in std::io::stdin().lines() {
        let line = line?;
        let answer = match node.run(&line).await {
            Ok(answer) => answer,
            Err(e) => json!({ "error": e.to_string() }),
        };
        println!("{answer}");
    }
    if let Some(sync) = node.sync {
        sync.stop().await;
    }
    Ok(())
}

impl Node {
    async fn run(&mut self, line: &str) -> AtomicResult<Json> {
        let mut words = line.splitn(4, ' ');
        let command = words.next().unwrap_or_default();
        let mut word = || words.next().ok_or(COMMANDS);
        let db = &self.db;
        Ok(match command {
            "agent" => json!(db.get_default_agent()?.subject.to_string()),
            "secret" => json!(db.get_default_agent()?.build_secret()?),
            "sign-in" => {
                db.set_default_agent(Agent::from_secret(word()?)?);
                json!(true)
            }
            "home" => json!(atomic_lib::identifiers::canonicalize_scheme(
                &db.ensure_private_drive().await?
            )),
            "list" => {
                let mut home = db.get_resource(&db.private_drive_subject()?.into()).await?;
                home.set_unsafe(urls::DRIVES.into(), vec![word()?.to_string()].into())?;
                home.save_locally(db).await?;
                json!(true)
            }
            "invite" => {
                let expires = atomic_lib::utils::now() + 600_000;
                let agent = db.get_default_agent()?;
                json!(InviteToken::new_for_peers(word()?, true, expires, &agent)?.encode()?)
            }
            "has" => json!(db.get_resource_shallow(&word()?.into()).is_ok()),
            "drive" => json!(atomic_lib::identifiers::canonicalize_scheme(
                &db.create_drive(word()?).await?
            )),
            command @ ("share" | "share-read") => {
                let mut drive = db.get_resource(&word()?.into()).await?;
                let agents = vec![
                    db.get_default_agent()?.subject.to_string(),
                    word()?.to_string(),
                ];
                let rights = [urls::READ, urls::WRITE];
                let count = if command == "share" { 2 } else { 1 };
                for right in &rights[..count] {
                    drive.set_unsafe((*right).into(), agents.clone().into())?;
                }
                drive.save_locally(db).await?;
                json!(true)
            }
            "start" => {
                let options = Options {
                    portal: Some(self.portal.clone()),
                    // On one machine or network no address from outside is needed.
                    ice_servers: std::env::var("ATOMIC_PEER_USE_ICE_SERVERS")
                        .is_err()
                        .then(Vec::new),
                    ..Default::default()
                };
                self.sync = Some(WebRtcSync::start(db.clone(), options));
                json!(true)
            }
            "stop" => {
                let started = Instant::now();
                if let Some(sync) = self.sync.take() {
                    sync.stop().await;
                }
                json!({ "ms": started.elapsed().as_millis() as u64 })
            }
            "join" => {
                let drive = word()?.to_string();
                let sync = self.sync.as_ref().ok_or("Not started")?;
                sync.join(PeerRoom {
                    room: automatic_room(&drive),
                    signaling_url: format!("{}/webrtc-signal", self.portal),
                    expected_peer: Some(word()?.to_string()),
                    invitation: words.next().map(str::to_string),
                    asks_to_edit: true,
                    drive,
                })?;
                json!(true)
            }
            "status" => {
                let statuses = self.sync.as_ref().map(WebRtcSync::statuses);
                json!(statuses.unwrap_or_default())
            }
            "folder" => {
                let drive = word()?;
                json!(
                    db.create_resource(urls::FOLDER, drive, word()?, None)
                        .await?
                )
            }
            "file" => {
                let drive = word()?;
                let size: u32 = word()?.parse()?;
                let bytes: Vec<u8> = (0..size).map(|i| (i * 7 % 253) as u8).collect();
                let hash = blake3::hash(&bytes);
                db.put_blob(hash.as_bytes(), &bytes).await?;
                let hex = hash.to_hex().to_string();
                let blob = atomic_lib::identifiers::blob_subject(&hex);
                let url = format!("/download/files/{hex}");
                let props = vec![
                    (urls::FILENAME, Value::String("native.bin".into())),
                    (urls::INTERNAL_ID, Value::String(hex.clone())),
                    (urls::BLOB, Value::AtomicUrl(blob.into())),
                    (urls::DOWNLOAD_URL, Value::String(url)),
                ];
                let subject = db
                    .create_resource(urls::FILE, drive, "native.bin", Some(props))
                    .await?;
                json!({ "subject": subject, "hash": hex })
            }
            "set" => {
                let mut resource = db.get_resource(&word()?.into()).await?;
                let property = word()?.to_string();
                resource.set_unsafe(property, Value::String(word()?.into()))?;
                resource.save_locally(db).await?;
                json!(true)
            }
            "wait" => {
                let (subject, property, wanted) = (word()?.into(), word()?, word()?);
                until(|| async {
                    let resource = db.get_resource_shallow(&subject).ok();
                    let value = resource.and_then(|r| r.get(property).ok().map(|v| v.to_string()));
                    value.as_deref() == Some(wanted)
                })
                .await?
            }
            "wait-gone" => {
                let subject = word()?.into();
                until(|| async { db.get_resource_shallow(&subject).is_err() }).await?
            }
            "wait-blob" => {
                let hash = blake3::Hash::from_hex(word()?).map_err(|e| e.to_string())?;
                until(|| async { db.has_blob(hash.as_bytes()).await.unwrap_or(false) }).await?
            }
            "delete" => {
                let mut resource = db.get_resource(&word()?.into()).await?;
                resource.destroy(db).await?;
                json!(true)
            }
            _ => return Err(COMMANDS.into()),
        })
    }
}

async fn until<F: std::future::Future<Output = bool>>(done: impl Fn() -> F) -> AtomicResult<Json> {
    let started = Instant::now();
    while !done().await {
        if started.elapsed() > Duration::from_secs(60) {
            return Err("Not within a minute".into());
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    Ok(json!({ "ms": started.elapsed().as_millis() as u64 }))
}
