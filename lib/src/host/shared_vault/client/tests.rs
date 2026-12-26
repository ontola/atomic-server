use super::*;
use crate::agents::Agent;
use crate::host::log::{append_log_entry, recent_log_entries};
use crate::host::NoPush;
use crate::invite_token::grant_rights;
use crate::runtime::AtomicNode;
use crate::vault::sync::parse_segment_key;
use crate::Value;
use std::sync::{Arc, Mutex};

const VAULT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The parts of the account service a vault uses, in memory.
#[derive(Default)]
struct Service {
    epoch: u32,
    envelope: String,
    objects: BTreeMap<String, Stored>,
    checkpoints: Vec<u64>,
    requests: Vec<String>,
    /// Refuse the next request whose path ends with this.
    fail: Option<&'static str>,
    /// Do the next request whose path ends with this, but lose the answer.
    lose: Option<&'static str>,
}

/// A reservation until it is confirmed.
struct Stored {
    epoch: u32,
    size: usize,
    body: Option<Vec<u8>>,
    confirmed: bool,
}

/// The id the service gives with `already_stored` for a number that is only
/// reserved.
const NIL: &str = "00000000-0000-0000-0000-000000000000";

#[derive(Clone)]
pub(crate) struct Account {
    service: Arc<Mutex<Service>>,
    writer_id: String,
}

fn service() -> Arc<Mutex<Service>> {
    Arc::new(Mutex::new(Service {
        epoch: 1,
        ..Default::default()
    }))
}

impl Account {
    fn new(service: &Arc<Mutex<Service>>, id: &str) -> Self {
        Self {
            service: service.clone(),
            writer_id: id.repeat(64),
        }
    }
    fn requests(&self) -> Vec<String> {
        std::mem::take(&mut self.service.lock().unwrap().requests)
    }
}

impl Service {
    fn answer(&mut self, writer_id: &str, path: &str, body: &Json) -> AtomicResult<Json> {
        // The account that enrolled the drive.
        let owner = writer_id.starts_with('c');
        let state = json!({"drive_pseudonym": VAULT, "key_epoch": self.epoch});
        let what = path.rsplit('/').next().unwrap();
        Ok(match what {
            "enroll" => json!({ "enrollment": state }),
            "writer-id" => json!({ "writer_id": writer_id }),
            "state" => {
                let mut lanes = BTreeMap::<String, u32>::new();
                for (key, _) in self.objects.iter().filter(|(_, o)| o.confirmed) {
                    if let Some((lane, n)) = parse_segment_key(key) {
                        let head = lanes.entry(lane).or_default();
                        *head = (*head).max(n);
                    }
                }
                let checkpoints: Vec<_> = self
                    .checkpoints
                    .iter()
                    .map(|n| json!({ "checkpoint_n": n }))
                    .collect();
                json!({"enrollment": state, "lanes": lanes, "checkpoints": checkpoints})
            }
            "rekey" => {
                if body["previous_epoch"] != json!(self.epoch) {
                    return Err("key epoch mismatch".into());
                }
                self.epoch += 1;
                self.envelope = body["envelope"].as_str().unwrap().into();
                json!({"key_epoch": self.epoch})
            }
            "key" => {
                json!({"drive_pseudonym": VAULT, "key_epoch": self.epoch, "envelope": self.envelope})
            }
            "objects" => self
                .objects
                .iter()
                .filter(|(_, o)| o.confirmed && (owner || o.epoch == self.epoch))
                .map(|(key, o)| json!({"object_id": key, "object_key": key, "key_epoch": o.epoch}))
                .collect(),
            "download-urls" => {
                let ids = body["object_ids"].as_array().unwrap();
                assert!(ids.len() <= 64);
                let links: Vec<_> = ids
                    .iter()
                    .map(|id| json!({"object_id": id, "object_key": id, "url": id}))
                    .collect();
                json!({ "downloads": links })
            }
            "upload-urls" => {
                assert_eq!(body["shared"], json!(true));
                let object = &body["objects"][0];
                if object["key_epoch"] != json!(self.epoch) {
                    return Err("object declares another key epoch".into());
                }
                let checkpoint = object["kind"] == json!("checkpoint");
                if checkpoint && !owner {
                    return Err("only the owner may store checkpoints".into());
                }
                let key = if checkpoint {
                    crate::vault::sync::checkpoint_key(
                        VAULT,
                        object["checkpoint_n"].as_u64().unwrap(),
                    )
                } else {
                    crate::vault::sync::segment_key(
                        VAULT,
                        object["lane_device_pubkey"].as_str().unwrap(),
                        object["segment"].as_u64().unwrap() as u32,
                    )
                };
                // `key_is_occupied`: an unfinished pack may be sent again, an
                // unfinished checkpoint holds its number.
                match self.objects.get(&key) {
                    Some(o) if o.confirmed || checkpoint => {
                        let id = if o.confirmed { &key } else { NIL };
                        json!({"uploads": [{
                            "object_id": id, "object_key": key, "url": "", "already_stored": true
                        }]})
                    }
                    _ => {
                        self.objects.insert(
                            key.clone(),
                            Stored {
                                epoch: self.epoch,
                                size: object["size_bytes"].as_u64().unwrap() as usize,
                                body: None,
                                confirmed: false,
                            },
                        );
                        json!({"uploads": [{"object_id": key, "object_key": key, "url": key}]})
                    }
                }
            }
            "confirm-upload" => {
                let entry = &body["confirmations"][0];
                let key = entry["object_id"].as_str().unwrap();
                let object = self.objects.get_mut(key).ok_or("object not found")?;
                if !object.confirmed {
                    if object.epoch != self.epoch {
                        return Err("key epoch mismatch on confirmation".into());
                    }
                    if entry["size_bytes"] != json!(object.size) {
                        return Err("size mismatch".into());
                    }
                    assert_eq!(object.body.as_ref().map(Vec::len), Some(object.size));
                    object.confirmed = true;
                    if let Some(n) = parse_checkpoint_key(key) {
                        self.objects.retain(|key, o| {
                            o.confirmed || parse_checkpoint_key(key).is_none_or(|k| k > n)
                        });
                    }
                }
                json!({"confirmed": 1})
            }
            "checkpoint" => {
                let n = body["checkpoint_n"].as_u64().unwrap();
                let id = body["checkpoint_object_id"].as_str().unwrap();
                if !self.objects.get(id).is_some_and(|o| o.confirmed) {
                    return Err("checkpoint object not found".into());
                }
                if self.checkpoints.contains(&n) {
                    return Err("checkpoint already published".into());
                }
                self.checkpoints.push(n);
                json!({})
            }
            other => return Err(format!("unknown request {other}").into()),
        })
    }
}

#[async_trait]
impl Transport for Account {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        let mut service = self.service.lock().unwrap();
        let what = path.rsplit('/').next().unwrap();
        service.requests.push(format!("{method} {what}"));
        if service.fail.take_if(|f| *f == what).is_some() {
            return Err("offline".into());
        }
        let answer = service.answer(&self.writer_id, path, &body.unwrap_or_default())?;
        if service.lose.take_if(|f| *f == what).is_some() {
            return Err("connection lost".into());
        }
        Ok(answer)
    }
    async fn put(
        &self,
        url: &str,
        _headers: &[(String, String)],
        body: Vec<u8>,
    ) -> AtomicResult<()> {
        let mut service = self.service.lock().unwrap();
        service.requests.push("PUT".into());
        let object = service.objects.get_mut(url).ok_or("no such upload")?;
        object.body = Some(body);
        Ok(())
    }
    async fn get(&self, url: &str, _headers: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        let mut service = self.service.lock().unwrap();
        service.requests.push("GET object".into());
        Ok(service.objects[url].body.clone().unwrap())
    }
}

pub(crate) struct Family {
    service: Arc<Mutex<Service>>,
    pub a: Db,
    pub b: Db,
    pub bob: Agent,
    pub drive: Subject,
    pub phone_a: Account,
    pub phone_b: Account,
}

pub(crate) async fn family(name: &str) -> AtomicResult<Family> {
    let a = Db::init_temp(&format!("{name}_a")).await?;
    let b = Db::init_temp(&format!("{name}_b")).await?;
    a.setup("Alice").await?;
    let (bob, _) = b.setup("Bob").await?;
    let drive = Subject::from_raw(&a.create_drive("Family").await?, None);
    grant_rights(bob.subject.as_str(), drive.as_str(), true, &a).await?;
    // The invite brought the drive to the other phone before.
    let root = a.get_resource(&drive).await?;
    b.add_resource_opts(&root, false, true, true).await?;
    let service = service();
    Ok(Family {
        phone_a: Account::new(&service, "c"),
        phone_b: Account::new(&service, "d"),
        service,
        a,
        b,
        bob,
        drive,
    })
}

impl Family {
    /// The messages of a pairing, as they travel between two phones.
    pub async fn pair(&self) -> AtomicResult<()> {
        let invitation = Invitation::open(&self.a, &self.phone_a, &self.drive).await?;
        let hello: Hello = wire(&invitation.hello(&self.a)?)?;
        let request: Enrollment = wire(&enroll(&self.b, &hello).await?)?;
        assert_eq!(request.writer(), self.bob.subject.as_str());
        let offer = invitation.offer(&self.a, &[request]).await?;
        let received: Pairing = wire(offer.pairing())?;
        let reply: Acceptance = wire(&accept(&self.b, &self.phone_b, &hello, &received).await?)?;
        offer.finish(&self.a, &self.phone_a, vec![reply]).await
    }
    pub async fn sync_a(&self, changed: bool) -> AtomicResult<SyncReport> {
        sync(&self.a, &self.phone_a, &self.drive, changed).await
    }
    pub async fn sync_b(&self, changed: bool) -> AtomicResult<SyncReport> {
        sync(&self.b, &self.phone_b, &self.drive, changed).await
    }
    pub async fn log(&self, db: &Db, text: &str) -> AtomicResult<()> {
        append_log_entry(
            &AtomicNode::from_db(db.clone()),
            &NoPush,
            self.drive.as_str(),
            &json!({ "t": text }),
            Some("2026-12-24"),
            None,
        )
        .await?;
        Ok(())
    }
    pub async fn entries(&self, db: &Db) -> AtomicResult<Vec<String>> {
        let mut texts: Vec<_> = recent_log_entries(db, self.drive.as_str(), 100)
            .await?
            .iter()
            .map(|e| e["t"].as_str().unwrap().to_string())
            .collect();
        texts.sort();
        Ok(texts)
    }
}

fn wire<T: Serialize, R: serde::de::DeserializeOwned>(value: &T) -> AtomicResult<R> {
    Ok(serde_json::from_slice(&serde_json::to_vec(value)?)?)
}

#[tokio::test]
async fn two_phones_that_are_never_online_together_share_the_log() -> AtomicResult<()> {
    let f = family("vault_client_share").await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    let first = f.sync_a(true).await?;
    assert!(first.uploaded);
    assert_eq!(f.sync_b(false).await?.downloaded, 1);
    assert_eq!(f.entries(&f.b).await?, ["feeding"]);

    f.log(&f.b, "sleep").await?;
    f.log(&f.a, "diaper").await?;
    let sent = f.sync_b(true).await?;
    assert!(sent.uploaded && sent.bytes < 4_000, "{sent:?}");
    f.sync_a(true).await?;
    f.sync_b(false).await?;
    for db in [&f.a, &f.b] {
        assert_eq!(f.entries(db).await?, ["diaper", "feeding", "sleep"]);
    }
    Ok(())
}

#[tokio::test]
async fn a_pass_without_news_is_one_request() -> AtomicResult<()> {
    let f = family("vault_client_idle").await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    f.phone_a.requests();
    for _ in 0..3 {
        assert_eq!(f.sync_a(false).await?, SyncReport::default());
        assert_eq!(f.sync_b(false).await?, SyncReport::default());
    }
    assert_eq!(f.phone_a.requests(), vec!["GET state"; 6]);
    Ok(())
}

/// Every pass of the owner names the writers that lost the right to write,
/// until the vault has a key without them.
#[tokio::test]
async fn a_writer_without_the_right_to_write_is_reported() -> AtomicResult<()> {
    let f = family("vault_client_former").await?;
    let bob = f.bob.subject.to_string();
    let former = async || -> AtomicResult<_> { Ok(f.sync_a(false).await?.former_writers) };
    let set = async |property: &str, value: Value| -> AtomicResult<()> {
        let mut root = f.a.get_resource(&f.drive).await?;
        root.set(property.into(), value, &f.a).await?;
        root.save_locally(&f.a).await?;
        Ok(())
    };
    let owner = f.a.get_default_agent()?.subject.to_string();
    f.pair().await?;
    assert!(f.sync_a(true).await?.former_writers.is_empty());
    // The same agent, spelled both ways.
    let legacy = crate::identifiers::to_legacy_scheme(&bob);
    let canonical = crate::identifiers::canonicalize_scheme(&bob);
    assert_ne!(legacy, canonical);
    for in_link in [&legacy, &canonical] {
        update(&f.a, &f.drive, |l| l.writers = vec![in_link.clone()])?;
        for granted in [&legacy, &canonical] {
            set(urls::WRITE, vec![owner.clone(), granted.clone()].into()).await?;
            assert!(former().await?.is_empty(), "{in_link} {granted}");
        }
    }

    // The right can also come from everyone having it, or from a parent.
    let everyone = urls::PUBLIC_AGENT.to_string();
    set(urls::WRITE, vec![owner.clone(), everyone].into()).await?;
    assert!(former().await?.is_empty());
    set(urls::WRITE, vec![owner].into()).await?;
    let mut parent =
        f.a.get_resource(&f.a.create_drive("Above").await?.into())
            .await?;
    let mut root = f.a.get_resource_shallow(&f.drive)?;
    root.set_unsafe(
        urls::PARENT.into(),
        Value::AtomicUrl(parent.get_subject().clone()),
    )?;
    assert!(!may_write(&f.a, &root, &bob).await);
    parent.push(urls::WRITE, bob.as_str().into(), true)?;
    parent.save_locally(&f.a).await?;
    assert!(may_write(&f.a, &root, &bob).await);

    f.sync_a(true).await?;
    f.phone_a.requests();
    for _ in 0..2 {
        assert_eq!(former().await?, [canonical.as_str()]);
    }
    assert_eq!(f.phone_a.requests(), ["GET state"; 2]);
    // Only the owner can do something about it.
    assert!(former_writers(&f.b, &f.drive).await?.is_empty());

    crate::host::shared_vault::exchange::invite(&f.a, &f.phone_a, &f.drive, &[], true).await?;
    assert!(f.sync_a(true).await?.former_writers.is_empty());
    Ok(())
}

/// A pass must not go looking for a parent that is not on this device.
#[tokio::test]
async fn the_rights_of_writers_are_read_without_a_request() -> AtomicResult<()> {
    let f = family("vault_client_local").await?;
    f.pair().await?;
    f.sync_a(true).await?;
    crate::client::helpers::allow_private_fetch_on_this_thread();
    let server = std::net::TcpListener::bind("127.0.0.1:0")?;
    server.set_nonblocking(true)?;
    let mut root = f.a.get_resource_shallow(&f.drive)?;
    let owner = f.a.get_default_agent()?.subject.to_string();
    root.set_unsafe(urls::WRITE.into(), vec![owner].into())?;
    root.set_unsafe(
        urls::PARENT.into(),
        Value::AtomicUrl(format!("http://{}/above", server.local_addr()?).into()),
    )?;
    f.a.add_resource_opts(&root, false, false, true).await?;
    let report = f.sync_a(false).await?;
    assert_eq!(report.former_writers, [f.bob.subject.to_string()]);
    assert!(server.accept().is_err(), "the parent was fetched");
    Ok(())
}

#[tokio::test]
async fn an_interrupted_upload_is_sent_again() -> AtomicResult<()> {
    let f = family("vault_client_retry").await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    for step in ["upload-urls", "confirm-upload"] {
        f.log(&f.b, step).await?;
        f.service.lock().unwrap().fail = Some(step);
        assert!(f.sync_b(true).await.is_err());
        assert!(f.sync_b(true).await?.uploaded);
    }
    // Confirmed at the service, but this phone never heard.
    f.log(&f.b, "lost answer").await?;
    f.service.lock().unwrap().lose = Some("confirm-upload");
    assert!(f.sync_b(true).await.is_err());
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    assert_eq!(
        f.entries(&f.a).await?,
        ["confirm-upload", "lost answer", "upload-urls"]
    );
    Ok(())
}

/// Runs a second pass of the same phone while the first waits for the listing,
/// and writes another entry once that one is done.
struct Overlap<'a> {
    family: &'a Family,
    locked: bool,
    done: std::sync::atomic::AtomicBool,
}

#[async_trait]
impl Transport for Overlap<'_> {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        let f = self.family;
        let answer = f.phone_b.api(method, path, body).await?;
        let first = || !self.done.swap(true, std::sync::atomic::Ordering::SeqCst);
        if path.ends_with("/objects") && first() {
            if self.locked {
                // Waits for the outer pass, so it only ends here without the lock.
                let second = f.sync_b(true);
                let _ = tokio::time::timeout(std::time::Duration::from_secs(1), second).await;
            } else {
                pass(&f.b, &f.phone_b, &f.drive, true).await?;
            }
            f.log(&f.b, "second").await?;
        }
        Ok(answer)
    }
    async fn put(&self, url: &str, h: &[(String, String)], body: Vec<u8>) -> AtomicResult<()> {
        self.family.phone_b.put(url, h, body).await
    }
    async fn get(&self, url: &str, h: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        self.family.phone_b.get(url, h).await
    }
}

/// `locked` is what the app gets. Without the lock the second pass takes the
/// number the first one is about to use, as another process could.
async fn overlapping_passes(name: &str, locked: bool) -> AtomicResult<()> {
    let f = family(name).await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    f.log(&f.b, "first").await?;
    let http = Overlap {
        family: &f,
        locked,
        done: Default::default(),
    };
    if locked {
        sync(&f.b, &http, &f.drive, true).await?;
    } else {
        pass(&f.b, &http, &f.drive, true).await?;
    }
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    assert_eq!(f.entries(&f.a).await?, ["first", "second"]);
    Ok(())
}

#[tokio::test]
async fn overlapping_passes_lose_no_edit() -> AtomicResult<()> {
    overlapping_passes("vault_client_overlap", true).await
}

#[tokio::test]
async fn a_taken_segment_number_loses_no_edit() -> AtomicResult<()> {
    overlapping_passes("vault_client_taken", false).await
}

#[tokio::test]
async fn an_aborted_checkpoint_upload_does_not_block_the_next_pass() -> AtomicResult<()> {
    let f = family("vault_client_aborted").await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    // Sent and not confirmed, then confirmed and not published.
    for step in ["confirm-upload", "checkpoint"] {
        f.service.lock().unwrap().fail = Some(step);
        assert!(f.sync_a(true).await.is_err());
    }
    assert!(f.sync_a(true).await?.uploaded);
    assert_eq!(f.service.lock().unwrap().checkpoints, [3]);
    assert!(f.sync_b(false).await?.downloaded > 0);
    assert_eq!(f.entries(&f.b).await?, ["feeding"]);
    Ok(())
}

#[tokio::test]
async fn an_edit_stored_just_before_a_rotation_reaches_the_owner() -> AtomicResult<()> {
    let f = family("vault_client_rotate").await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    f.log(&f.b, "before").await?;
    assert!(f.sync_b(true).await?.uploaded);
    f.pair().await?;
    f.log(&f.b, "after").await?;
    // The owner goes first under a new key.
    let err = f.sync_b(true).await.unwrap_err();
    assert!(err.to_string().contains("first checkpoint"), "{err}");
    f.sync_a(false).await?;
    assert_eq!(f.entries(&f.a).await?, ["before"]);
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    assert_eq!(f.entries(&f.a).await?, ["after", "before"]);
    // No gap in the lane is left behind, so a quiet pass is one request again.
    f.phone_a.requests();
    f.sync_a(false).await?;
    assert_eq!(f.phone_a.requests(), ["GET state"]);
    Ok(())
}

/// Another device of the owner may go first under the new key without ever
/// having seen what this one stored under the earlier key.
#[tokio::test]
async fn what_the_first_checkpoint_after_a_rotation_lacks_is_sent_again() -> AtomicResult<()> {
    let f = family("vault_client_tablet").await?;
    let tablet = Db::init_temp("vault_client_tablet_c").await?;
    tablet.set_default_agent(f.a.get_default_agent()?);
    let root = f.a.get_resource(&f.drive).await?;
    tablet.add_resource_opts(&root, false, true, true).await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.pair().await?;
    let invitation = Invitation {
        drive: f.drive.clone(),
        pseudonym: VAULT.into(),
        epoch: 3,
    };
    enroll_own(&tablet, &invitation.hello(&f.a)?)?;
    sync(&tablet, &f.phone_a, &f.drive, true).await?;
    f.sync_a(true).await?;
    sync(&tablet, &f.phone_a, &f.drive, false).await?;
    f.sync_b(true).await?;
    for db in [&tablet, &f.b] {
        assert_eq!(f.entries(db).await?, ["feeding"]);
    }
    Ok(())
}

/// The account has one vault per drive: a backup beside a shared vault would
/// write to it with another key.
#[tokio::test]
async fn a_shared_vault_replaces_the_backup_of_the_drive() -> AtomicResult<()> {
    use crate::host::vault_backup::{own_drives, set_backup_choice, BackupChoice};
    let f = family("vault_client_backup").await?;
    let drive = f.drive.to_string();
    set_backup_choice(&f.a, &drive, BackupChoice::On)?;
    let choice = async || -> AtomicResult<_> {
        let own = own_drives(&f.a).await?;
        Ok(own
            .into_iter()
            .find(|d| d.subject == drive)
            .map(|d| d.choice))
    };
    assert_eq!(choice().await?, Some(BackupChoice::On));
    f.pair().await?;
    assert_eq!(choice().await?, Some(BackupChoice::Off));
    unlink(&f.a, &f.drive)?;
    assert_eq!(choice().await?, Some(BackupChoice::On));
    Ok(())
}

#[tokio::test]
async fn an_unlink_during_a_pass_stays() -> AtomicResult<()> {
    let f = family("vault_client_unlink").await?;
    f.pair().await?;
    let http = Unlinks(&f);
    assert!(sync(&f.a, &http, &f.drive, true).await.is_err());
    assert!(link(&f.a, &f.drive)?.is_none());
    Ok(())
}

struct Unlinks<'a>(&'a Family);

#[async_trait]
impl Transport for Unlinks<'_> {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        unlink(&self.0.a, &self.0.drive)?;
        self.0.phone_a.api(method, path, body).await
    }
    async fn put(&self, url: &str, h: &[(String, String)], body: Vec<u8>) -> AtomicResult<()> {
        self.0.phone_a.put(url, h, body).await
    }
    async fn get(&self, url: &str, h: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        self.0.phone_a.get(url, h).await
    }
}

#[tokio::test]
async fn a_rotation_whose_answer_was_lost_still_works() -> AtomicResult<()> {
    let f = family("vault_client_rekey").await?;
    f.service.lock().unwrap().lose = Some("rekey");
    assert!(f.pair().await.is_err());
    // A later pairing has to know who takes part.
    let writers = link(&f.a, &f.drive)?.unwrap().writers;
    assert_eq!(writers, [f.bob.subject.to_string()]);
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.sync_b(false).await?;
    assert_eq!(f.entries(&f.b).await?, ["feeding"]);

    // One that never happened leaves the working key in place.
    f.service.lock().unwrap().fail = Some("rekey");
    assert!(f.pair().await.is_err());
    f.log(&f.b, "sleep").await?;
    f.sync_b(true).await?;
    f.sync_a(false).await?;
    assert_eq!(f.entries(&f.a).await?, ["feeding", "sleep"]);
    Ok(())
}

#[tokio::test]
async fn a_key_this_phone_did_not_agree_to_is_refused() -> AtomicResult<()> {
    let f = family("vault_client_pin").await?;
    f.pair().await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    // The owner starts over without the other phone.
    let alone = Invitation::open(&f.a, &f.phone_a, &f.drive).await?;
    alone
        .offer(&f.a, &[])
        .await?
        .finish(&f.a, &f.phone_a, vec![])
        .await?;
    f.sync_a(true).await?;
    let err = f.sync_b(true).await.unwrap_err();
    assert!(err.to_string().contains("Pair this device again"), "{err}");
    f.pair().await?;
    f.log(&f.a, "again").await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    assert_eq!(f.entries(&f.b).await?, ["again"]);
    Ok(())
}

#[tokio::test]
async fn only_the_creator_of_the_drive_can_invite() -> AtomicResult<()> {
    let f = family("vault_client_creator").await?;
    let hello = Hello {
        drive: f.drive.to_string(),
        owner: f.bob.subject.to_string(),
        pseudonym: VAULT.into(),
        epoch: 2,
    };
    assert!(enroll(&f.a, &hello).await.is_err());
    unlink(&f.a, &f.drive)?;
    assert!(f.sync_a(true).await.is_err());
    Ok(())
}

#[test]
fn sessions_only_go_over_https() {
    let auth = || Auth::Bearer("token".into());
    assert!(HttpTransport::new("http://atomic.place", auth()).is_err());
    assert!(HttpTransport::new("https://atomic.place", auth()).is_ok());
    assert!(HttpTransport::new("http://localhost:3030", auth()).is_ok());
}
