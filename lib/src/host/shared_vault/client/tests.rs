use super::*;
use crate::agents::Agent;
use crate::host::log::{append_log_entry, recent_log_entries};
use crate::host::NoPush;
use crate::invite_token::grant_rights;
use crate::runtime::AtomicNode;
use crate::vault::sync::parse_segment_key;
use crate::{urls, Value};
use std::sync::{Arc, Mutex, MutexGuard};

pub(super) const VAULT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The parts of the account service a vault uses, in memory.
#[derive(Default)]
pub(super) struct Service {
    pub epoch: u32,
    envelope: String,
    pub objects: BTreeMap<String, Stored>,
    pub checkpoints: BTreeMap<u64, Published>,
    /// The accounts that take part besides the owner.
    pub roster: Vec<String>,
    pub requests: Vec<String>,
    /// The body of each request that has one.
    pub bodies: Vec<(String, Json)>,
    /// Refuse the next request whose path ends with this. `PUT` for an upload.
    pub fail: Option<&'static str>,
    /// Do the next request whose path ends with this, but lose the answer.
    pub lose: Option<&'static str>,
    /// What happens at the request after this many others, once.
    pub fault: Option<(usize, Fault)>,
    /// Refuse every new upload of a segment, as for an account that is full.
    pub full: bool,
    /// Upload links made before this moment have expired.
    pub clock: u32,
    /// Delete what a new checkpoint covers or contains right away. The real
    /// one waits a month for most of it.
    pub prunes: bool,
}

/// The coverage and `contains` a checkpoint was published with.
type Published = (BTreeMap<String, u32>, Vec<u64>);

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Fault {
    Refused,
    /// Done, and the answer does not arrive.
    Lost,
    /// Done, and the app is stopped: it does not get to handle anything.
    Killed,
}

/// A reservation until it is confirmed.
pub(super) struct Stored {
    id: String,
    /// The account that asked for it.
    pub by: String,
    pub epoch: u32,
    size: usize,
    hash: String,
    md5: String,
    issued: u32,
    body: Option<Vec<u8>>,
    pub confirmed: bool,
}

/// The id the service gives with `already_stored` for a number that stands
/// for other bytes.
const NIL: &str = "00000000-0000-0000-0000-000000000000";

/// What someone without a place in the vault hears, whatever they ask.
const STRANGER: &str = "Cloud Vault enrollment not found";

#[derive(Clone)]
pub(crate) struct Account {
    service: Arc<Mutex<Service>>,
    pub(super) writer_id: String,
    /// Told when a [`Fault::Killed`] is reached.
    pub(super) killed: Arc<tokio::sync::Notify>,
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
            killed: Default::default(),
        }
    }
    pub(super) fn requests(&self) -> Vec<String> {
        std::mem::take(&mut self.service.lock().unwrap().requests)
    }
}

impl Service {
    fn heads(&self) -> BTreeMap<String, u32> {
        let mut heads = self
            .checkpoints
            .last_key_value()
            .map(|(_, (coverage, _))| coverage.clone())
            .unwrap_or_default();
        for (key, _) in self.objects.iter().filter(|(_, o)| o.confirmed) {
            if let Some((lane, n)) = parse_segment_key(key) {
                let head = heads.entry(lane).or_default();
                *head = (*head).max(n);
            }
        }
        heads
    }

    /// The older checkpoints that are stored and not in the newest one.
    fn unsuperseded(&self) -> Vec<u64> {
        let Some((newest, (_, contains))) = self.checkpoints.last_key_value() else {
            return Vec::new();
        };
        let stored = |n: &u64| {
            let key = crate::vault::sync::checkpoint_key(VAULT, *n);
            self.objects.get(&key).is_some_and(|o| o.confirmed)
        };
        self.checkpoints
            .keys()
            .copied()
            .filter(|n| n < newest && !contains.contains(n) && stored(n))
            .collect()
    }

    fn prune(&mut self) {
        let Some((newest, (coverage, contains))) = self.checkpoints.last_key_value() else {
            return;
        };
        self.objects.retain(|key, o| {
            let covered = parse_segment_key(key)
                .is_some_and(|(lane, n)| coverage.get(&lane).is_some_and(|c| n <= *c));
            let contained =
                parse_checkpoint_key(key).is_some_and(|n| n < *newest && contains.contains(&n));
            !o.confirmed || !(covered || contained)
        });
    }

    fn answer(&mut self, writer_id: &str, path: &str, body: &Json) -> AtomicResult<Json> {
        // The account that enrolled the drive.
        let owner = writer_id.starts_with('c');
        let state = json!({"drive_pseudonym": VAULT, "key_epoch": self.epoch});
        let what = path.rsplit('/').next().unwrap();
        let rostered = self.roster.iter().any(|id| id == writer_id);
        if !owner && !rostered && what != "writer-id" {
            return Err(STRANGER.into());
        }
        if !owner && matches!(what, "rekey" | "remove" | "checkpoint" | "enroll") {
            return Err("only the owner".into());
        }
        Ok(match what {
            "enroll" => json!({ "enrollment": state }),
            "writer-id" => json!({ "writer_id": writer_id }),
            "state" => {
                let checkpoints: Vec<_> = self
                    .checkpoints
                    .keys()
                    .map(|n| json!({ "checkpoint_n": n }))
                    .collect();
                json!({
                    "enrollment": state,
                    "lanes": self.heads(),
                    "checkpoints": checkpoints,
                    "unsuperseded_checkpoints": self.unsuperseded(),
                })
            }
            "rekey" => {
                if body["previous_epoch"] != json!(self.epoch) {
                    return Err("key epoch mismatch".into());
                }
                self.epoch += 1;
                self.envelope = body["envelope"].as_str().unwrap().into();
                self.roster = serde_json::from_value(body["writers"].clone())?;
                json!({"key_epoch": self.epoch})
            }
            "remove" => {
                if body["key_epoch"] != json!(self.epoch) {
                    return Err("key epoch mismatch".into());
                }
                let ids: Vec<String> = serde_json::from_value(body["writer_ids"].clone())?;
                let before = self.roster.len();
                self.roster.retain(|id| !ids.contains(id));
                json!({ "removed": before - self.roster.len() })
            }
            "key" => {
                json!({"drive_pseudonym": VAULT, "key_epoch": self.epoch, "envelope": self.envelope})
            }
            "objects" => self
                .objects
                .iter()
                .filter(|(_, o)| o.confirmed && (owner || o.epoch == self.epoch))
                .map(|(key, o)| json!({"object_id": o.id, "object_key": key, "key_epoch": o.epoch}))
                .collect(),
            "download-urls" => {
                let ids = body["object_ids"].as_array().unwrap();
                assert!(ids.len() <= 64);
                let mut links = Vec::new();
                for id in ids {
                    let found = self.objects.iter().find(|(_, o)| json!(o.id) == *id);
                    let (key, o) = found.ok_or("object not found")?;
                    if !owner && o.epoch != self.epoch {
                        return Err("object does not belong to this key epoch".into());
                    }
                    links.push(json!({"object_id": id, "object_key": key, "url": key}));
                }
                json!({ "downloads": links })
            }
            "upload-urls" => self.reserve(owner, writer_id, body)?,
            "confirm-upload" => {
                let entry = &body["confirmations"][0];
                let id = entry["object_id"].as_str().unwrap();
                let found = self.objects.iter().find(|(_, o)| o.id == id);
                let (key, by) = found
                    .map(|(k, o)| (k.clone(), &o.by))
                    .ok_or("object not found")?;
                if !owner && by != writer_id {
                    return Err("object does not belong to this writer".into());
                }
                let object = self.objects.get_mut(&key).unwrap();
                if !object.confirmed {
                    if object.epoch != self.epoch {
                        return Err("key epoch mismatch on confirmation".into());
                    }
                    if entry["size_bytes"] != json!(object.size)
                        || entry["content_hash"] != json!(object.hash)
                    {
                        return Err("size or hash mismatch".into());
                    }
                    assert_eq!(object.body.as_ref().map(Vec::len), Some(object.size));
                    object.confirmed = true;
                    if let Some(n) = parse_checkpoint_key(&key) {
                        self.objects.retain(|key, o| {
                            o.confirmed || parse_checkpoint_key(key).is_none_or(|k| k > n)
                        });
                    }
                }
                json!({"confirmed": 1})
            }
            "checkpoint" => {
                let n = body["checkpoint_n"].as_u64().unwrap();
                let id = &body["checkpoint_object_id"];
                if !self
                    .objects
                    .values()
                    .any(|o| o.confirmed && json!(o.id) == *id)
                {
                    return Err("checkpoint object not found".into());
                }
                if self.checkpoints.contains_key(&n) {
                    return Err("checkpoint already published".into());
                }
                let coverage: BTreeMap<String, u32> =
                    serde_json::from_value(body["coverage"].clone())?;
                self.checkpoints.insert(
                    n,
                    (coverage, serde_json::from_value(body["contains"].clone())?),
                );
                if self.prunes {
                    self.prune();
                }
                json!({})
            }
            other => return Err(format!("unknown request {other}").into()),
        })
    }

    /// One object per number: see the `already_stored` rules in the client.
    fn reserve(&mut self, owner: bool, writer_id: &str, body: &Json) -> AtomicResult<Json> {
        assert_eq!(body["shared"], json!(true));
        let object = &body["objects"][0];
        if object["key_epoch"] != json!(self.epoch) {
            return Err("object declares another key epoch".into());
        }
        let key = if object["kind"] == json!("checkpoint") {
            if !owner {
                return Err("only the owner may store checkpoints".into());
            }
            crate::vault::sync::checkpoint_key(VAULT, object["checkpoint_n"].as_u64().unwrap())
        } else {
            let lane = object["lane_device_pubkey"].as_str().unwrap();
            let segment = object["segment"].as_u64().unwrap() as u32;
            crate::vault::sync::segment_key(VAULT, lane, segment)
        };
        let hash = object["content_hash"].as_str().unwrap().to_string();
        let md5 = object["content_md5"].as_str().unwrap().to_string();
        let taken = |id: &str| {
            json!({"uploads": [{
                "object_id": id, "object_key": key, "url": "", "already_stored": true
            }]})
        };
        let lane = |key: &str| parse_segment_key(key).map(|(lane, _)| lane);
        let in_lane = |k: &String| lane(&key).is_some() && lane(k) == lane(&key);
        if self
            .objects
            .iter()
            .any(|(k, o)| in_lane(k) && o.by != writer_id)
        {
            return Ok(taken(NIL));
        }
        match self.objects.get(&key) {
            Some(o) if o.confirmed && o.hash == hash => return Ok(taken(&o.id)),
            Some(o) if o.confirmed || (o.hash != hash && o.issued == self.clock) => {
                return Ok(taken(NIL))
            }
            _ => {}
        }
        if self.full && lane(&key).is_some() {
            return Err("quota exceeded".into());
        }
        let id = format!("{key}#{hash}");
        let answer = json!({"uploads": [{
            "object_id": id, "object_key": key, "url": key,
            "headers": [["content-md5", md5]],
        }]});
        self.objects.insert(
            key,
            Stored {
                id,
                by: writer_id.into(),
                epoch: self.epoch,
                size: object["size_bytes"].as_u64().unwrap() as usize,
                hash,
                md5,
                issued: self.clock,
                body: None,
                confirmed: false,
            },
        );
        Ok(answer)
    }

    /// Whether this request fails (`Err`), or its answer is lost.
    fn trouble(&mut self, what: &str) -> AtomicResult<Option<Fault>> {
        match &mut self.fault {
            Some((0, fault)) => {
                let fault = *fault;
                self.fault = None;
                return match fault {
                    Fault::Refused => Err("offline".into()),
                    fault => Ok(Some(fault)),
                };
            }
            Some((left, _)) => *left -= 1,
            None => {}
        }
        if self.fail.take_if(|f| *f == what).is_some() {
            return Err("offline".into());
        }
        Ok(self.lose.take_if(|f| *f == what).map(|_| Fault::Lost))
    }
}

impl Account {
    async fn deliver<T>(&self, answer: AtomicResult<T>, fault: Option<Fault>) -> AtomicResult<T> {
        match fault {
            Some(Fault::Killed) => {
                self.killed.notify_one();
                std::future::pending().await
            }
            Some(_) => Err("connection lost".into()),
            None => answer,
        }
    }

    fn do_put(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: Vec<u8>,
    ) -> AtomicResult<Option<Fault>> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use md5::{Digest, Md5};
        let mut service = self.service.lock().unwrap();
        service.requests.push("PUT".into());
        let fault = service.trouble("PUT")?;
        let object = service.objects.get_mut(url).ok_or("no such upload")?;
        let signed = [("content-md5".to_string(), object.md5.clone())];
        if headers != signed || STANDARD.encode(Md5::digest(&body)) != object.md5 {
            return Err("the link is for other bytes".into());
        }
        object.body = Some(body);
        Ok(fault)
    }

    fn do_api(
        &self,
        method: &str,
        path: &str,
        body: Option<Json>,
    ) -> AtomicResult<(AtomicResult<Json>, Option<Fault>)> {
        let mut service = self.service.lock().unwrap();
        let what = path.rsplit('/').next().unwrap();
        service.requests.push(format!("{method} {what}"));
        if let Some(body) = &body {
            service.bodies.push((path.to_string(), body.clone()));
        }
        let fault = service.trouble(what)?;
        let answer = service.answer(&self.writer_id, path, &body.unwrap_or_default());
        Ok((answer, fault))
    }
}

#[async_trait]
impl Transport for Account {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        let (answer, fault) = self.do_api(method, path, body)?;
        self.deliver(answer, fault).await
    }
    async fn put(&self, url: &str, h: &[(String, String)], body: Vec<u8>) -> AtomicResult<()> {
        let fault = self.do_put(url, h, body)?;
        self.deliver(Ok(()), fault).await
    }
    async fn get(&self, url: &str, _headers: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        let (body, fault) = {
            let mut service = self.service.lock().unwrap();
            service.requests.push("GET object".into());
            let fault = service.trouble("GET object")?;
            (service.objects[url].body.clone().unwrap(), fault)
        };
        self.deliver(Ok(body), fault).await
    }
}

/// The data folder of an install, copied to another one.
pub(crate) async fn copy(db: &Db) -> AtomicResult<Db> {
    let copy = Db::init_redb(Some("https://localhost".into())).await?;
    for tree in Tree::ALL {
        for row in db.kv.iter_tree(tree) {
            let (key, value) = row?;
            copy.kv.insert(tree, &key, &value)?;
        }
    }
    copy.set_default_agent(db.get_default_agent()?);
    Ok(copy)
}

pub(crate) struct Family {
    pub(super) service: Arc<Mutex<Service>>,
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
    pub(super) fn cloud(&self) -> MutexGuard<'_, Service> {
        self.service.lock().unwrap()
    }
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
    /// Take Bob's right to write away, on the device of `db`.
    pub async fn revoke(&self, db: &Db) -> AtomicResult<()> {
        let owner = db.get_default_agent()?.subject.to_string();
        let mut root = db.get_resource(&self.drive).await?;
        root.set(urls::WRITE.into(), vec![owner].into(), db).await?;
        root.save_locally(db).await?;
        Ok(())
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

    // The right of everyone lets nobody take part.
    let everyone = urls::PUBLIC_AGENT.to_string();
    set(urls::WRITE, vec![owner.clone(), everyone].into()).await?;
    assert_eq!(former().await?, [canonical.as_str()]);
    set(urls::WRITE, vec![owner].into()).await?;
    f.sync_a(true).await?;
    f.phone_a.requests();
    for _ in 0..2 {
        assert_eq!(former().await?, [canonical.as_str()]);
    }
    assert_eq!(f.phone_a.requests(), ["GET state"; 2]);
    // Only the owner can do something about it.
    assert!(link(&f.b, &f.drive)?.unwrap().writers.is_empty());

    crate::host::shared_vault::exchange::invite(&f.a, &f.phone_a, &f.drive, &[], true).await?;
    assert!(f.sync_a(true).await?.former_writers.is_empty());
    Ok(())
}

/// The drive was dropped from this device to free space. The next pass brings it
/// back, and only then tells who may write it.
#[tokio::test]
async fn a_pass_brings_back_a_dropped_drive() -> AtomicResult<()> {
    let f = family("vault_client_dropped").await?;
    f.pair().await?;
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.sync_b(true).await?;
    let other = f.a.create_drive("Other").await?;
    f.a.set_active_drive(&other)?;
    for outbox in crate::sync::outbox::Outbox::all_signers(&f.a) {
        for entry in outbox.entries()? {
            outbox.clear(&entry.subject)?;
        }
    }
    f.a.keep_only_drives(&[other]).await?;
    f.a.drop_local_drives(&[f.drive.to_string()]).await?;
    assert!(f.a.get_resource_shallow(&f.drive).is_err());
    assert!(f.sync_a(false).await?.former_writers.is_empty());
    assert_eq!(f.entries(&f.a).await?, ["feeding"]);
    assert_eq!(f.cloud().roster.len(), 1);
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
        f.cloud().fail = Some(step);
        assert!(f.sync_a(true).await.is_err());
    }
    assert!(f.sync_a(true).await?.uploaded);
    assert!(f.cloud().checkpoints.keys().eq(&[3]));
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
    f.cloud().lose = Some("rekey");
    assert!(f.pair().await.is_err());
    // A later pairing has to know who takes part.
    let writers = link(&f.a, &f.drive)?.unwrap().writers;
    assert_eq!(writers, [f.bob.subject.to_string()]);
    f.log(&f.a, "feeding").await?;
    f.sync_a(true).await?;
    f.sync_b(false).await?;
    assert_eq!(f.entries(&f.b).await?, ["feeding"]);

    // One that never happened leaves the working key in place.
    f.cloud().fail = Some("rekey");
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
    assert!(err.to_string().contains("not found"), "{err}");
    // Nor when the service lets the account in.
    let account = f.phone_b.writer_id.clone();
    f.cloud().roster.push(account);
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
