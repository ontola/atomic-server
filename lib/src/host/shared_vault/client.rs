//! Runs a shared Cloud Vault from an app: turning it on, pairing the other
//! writers and one short pass that brings local changes and fetches those of
//! the others.
//!
//! A pass that finds nothing new costs one small request (`GET /state`), and
//! no connection stays open in between. The host decides when to run one:
//! after a local change, when the app opens, on a push hint, and now and then
//! in the background.
//!
//! What a device pins ([`Link`]) lives in its own store: the drive, its
//! creator, the pseudonym the service gave, and the key epochs this device
//! took part in. An epoch it never agreed to is refused, so the service
//! cannot move a device to another key by itself.

use super::{Acceptance, Enrollment, Heads, Pairing, Session, StoredKey};
use crate::agents::{agent_key, ForAgent};
use crate::db::removed_drives::AccountService;
use crate::db::trees::Tree;
use crate::db::Db;
use crate::errors::AtomicResult;
use crate::hierarchy::{check_write, MAX_PARENT_DEPTH};
use crate::identifiers::{agent_pubkey_spellings, agent_subject};
use crate::storelike::Storelike;
use crate::vault::store::{MemoryVaultStore, VaultObjectStore};
use crate::vault::sync::{
    drive_prefix, forget_shipped, parse_checkpoint_key, plan_pull, read_lane_state, SegmentKind,
};
use crate::{urls, Resource, Subject};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use std::collections::{BTreeMap, BTreeSet};

/// Objects per `download-urls` request; the service takes at most 64.
const URL_BATCH: usize = 64;

/// How often one pass picks another number after a taken one, as the web
/// client does.
const MAX_COLLISIONS: usize = 8;

const NO_LINK: &str = "This drive has no shared vault on this device";

/// The HTTP side of the vault, so tests can stand in for the service.
#[async_trait]
pub trait Transport: Send + Sync {
    /// A request to the account service, `path` below `/api/cloud-vault/`.
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json>;
    /// Upload sealed bytes to a presigned URL.
    async fn put(&self, url: &str, headers: &[(String, String)], body: Vec<u8>)
        -> AtomicResult<()>;
    /// Download sealed bytes from a presigned URL.
    async fn get(&self, url: &str, headers: &[(String, String)]) -> AtomicResult<Vec<u8>>;
}

/// What this device holds about the vault of one drive.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Link {
    pub drive: String,
    /// The drive's creator, who holds the vault and its quota.
    pub owner: String,
    pub pseudonym: String,
    /// The key epochs this device agreed to. More than one only while a
    /// pairing is not known to have finished.
    epochs: BTreeSet<u32>,
    /// The envelope of the epoch last used. Holds the drive key wrapped for
    /// each agent, never the key itself.
    key: Option<StoredKey>,
    /// On the owner's device: the agents that take part besides the owner.
    #[serde(default)]
    pub writers: Vec<String>,
}

/// What one pass did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncReport {
    /// Objects of other devices that were fetched and applied.
    pub downloaded: usize,
    /// This device's changes were uploaded.
    pub uploaded: bool,
    /// Sealed bytes sent and received, without HTTP overhead.
    pub bytes: u64,
    /// On the device the owner paired from: agents that still take part but
    /// may no longer write the drive. They hold the key until the owner pairs
    /// again with `replace` ([`super::exchange::invite`]). That needs the
    /// devices of the remaining writers, so a pass cannot do it by itself.
    pub former_writers: Vec<String>,
}

fn link_name(drive: &Subject) -> String {
    format!("shared_vault_link:{}", drive.pure_id())
}

/// The vault link of `drive` on this device, if it has one.
pub fn link(db: &Db, drive: &Subject) -> AtomicResult<Option<Link>> {
    db.kv
        .get(Tree::PluginMeta, link_name(drive).as_bytes())?
        .map(|bytes| Ok(serde_json::from_slice(&bytes)?))
        .transpose()
}

static LINK_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn save(db: &Db, drive: &Subject, link: &Link) -> AtomicResult<()> {
    db.kv.insert(
        Tree::PluginMeta,
        link_name(drive).as_bytes(),
        &serde_json::to_vec(link)?,
    )?;
    // A pin that is lost in a kill would leave this device out of the vault.
    db.flush()
}

/// Change the stored link. A pass reads it, waits on the network and then
/// writes, while a pairing may pin an epoch or the person may unlink.
fn update(db: &Db, drive: &Subject, change: impl FnOnce(&mut Link)) -> AtomicResult<()> {
    let _guard = LINK_WRITE.lock().map_err(|_| "vault link lock poisoned")?;
    let mut link = link(db, drive)?.ok_or(NO_LINK)?;
    change(&mut link);
    save(db, drive, &link)
}

/// Stop using the vault on this device. Other devices and the stored objects
/// are untouched.
pub fn unlink(db: &Db, drive: &Subject) -> AtomicResult<()> {
    let _guard = LINK_WRITE.lock().map_err(|_| "vault link lock poisoned")?;
    db.kv
        .remove(Tree::PluginMeta, link_name(drive).as_bytes())?;
    db.flush()
}

/// This installation's lane: made once and never shared between devices.
fn device(db: &Db) -> AtomicResult<[u8; 32]> {
    const KEY: &[u8] = b"shared_vault_device";
    if let Some(bytes) = db.kv.get(Tree::PluginMeta, KEY)? {
        return bytes
            .as_slice()
            .try_into()
            .map_err(|_| "The device id of the vault is damaged".into());
    }
    let id = rand::random::<[u8; 32]>();
    db.kv.insert(Tree::PluginMeta, KEY, &id)?;
    db.flush()?;
    Ok(id)
}

#[derive(Deserialize)]
struct State {
    enrollment: EnrollmentState,
    #[serde(default)]
    lanes: BTreeMap<String, u32>,
    #[serde(default)]
    checkpoints: Vec<CheckpointState>,
}

impl State {
    /// The newest published checkpoint, 0 for none.
    fn last_checkpoint(&self) -> u64 {
        let numbers = self.checkpoints.iter().map(|c| c.checkpoint_n);
        numbers.max().unwrap_or(0)
    }
}

#[derive(Deserialize)]
struct EnrollmentState {
    drive_pseudonym: String,
    key_epoch: u32,
}

#[derive(Deserialize)]
struct CheckpointState {
    checkpoint_n: u64,
}

#[derive(Deserialize)]
struct Object {
    object_id: String,
    object_key: String,
    key_epoch: u32,
}

#[derive(Deserialize)]
struct Presigned {
    #[serde(default)]
    object_id: String,
    object_key: String,
    url: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    already_stored: bool,
}

async fn state(http: &dyn Transport, pseudonym: &str) -> AtomicResult<State> {
    let json = http.api("GET", &format!("{pseudonym}/state"), None).await?;
    let state: State = serde_json::from_value(json)?;
    if state.enrollment.drive_pseudonym != pseudonym {
        return Err("The account service answered for another vault".into());
    }
    Ok(state)
}

/// The listing of the vault with the bodies that were fetched, and whatever a
/// pass seals.
#[derive(Default)]
struct Staged {
    keys: Vec<String>,
    bodies: MemoryVaultStore,
}

impl VaultObjectStore for Staged {
    fn put(&self, key: &str, bytes: &[u8]) -> AtomicResult<()> {
        self.bodies.put(key, bytes)
    }
    fn get(&self, key: &str) -> AtomicResult<Vec<u8>> {
        self.bodies.get(key)
    }
    fn list(&self, prefix: &str) -> AtomicResult<Vec<String>> {
        Ok(self
            .keys
            .iter()
            .filter(|key| key.starts_with(prefix))
            .cloned()
            .collect())
    }
}

/// The owner's half of a pairing. Holds what must stay on this device until
/// every writer has answered.
pub struct Invitation {
    drive: Subject,
    pseudonym: String,
    epoch: u32,
}

/// What the owner tells a writer first.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hello {
    pub drive: String,
    pub owner: String,
    pub pseudonym: String,
    pub epoch: u32,
}

/// An offer that waits for the writers' answers.
pub struct Offer {
    invitation: Invitation,
    pairing: Pairing,
}

impl Invitation {
    /// Start sharing `drive`, or change who takes part. Only its creator can,
    /// signed in to the account that will hold the vault.
    pub async fn open(db: &Db, http: &dyn Transport, drive: &Subject) -> AtomicResult<Self> {
        let owner = db.get_default_agent()?.subject.to_string();
        let answer = http
            .api(
                "POST",
                "enroll",
                Some(json!({"drive_subject": drive.as_str(), "agent_subject": owner})),
            )
            .await?;
        let enrolled: EnrollmentState = serde_json::from_value(
            answer
                .get("enrollment")
                .cloned()
                .ok_or("The account service did not start a vault")?,
        )?;
        let current = state(http, &enrolled.drive_pseudonym).await?;
        Ok(Self {
            drive: drive.clone(),
            pseudonym: enrolled.drive_pseudonym,
            epoch: current
                .enrollment
                .key_epoch
                .checked_add(1)
                .ok_or("No key epochs left")?,
        })
    }

    pub fn hello(&self, db: &Db) -> AtomicResult<Hello> {
        Ok(Hello {
            drive: self.drive.to_string(),
            owner: db.get_default_agent()?.subject.to_string(),
            pseudonym: self.pseudonym.clone(),
            epoch: self.epoch,
        })
    }

    /// Offer the new key to these writers. The set replaces the earlier one:
    /// a writer that is left out loses access.
    pub async fn offer(self, db: &Db, writers: &[Enrollment]) -> AtomicResult<Offer> {
        let pairing = Pairing::issue(db, &self.drive, self.epoch, writers, &self.pseudonym).await?;
        Ok(Offer {
            invitation: self,
            pairing,
        })
    }
}

impl Offer {
    pub fn pairing(&self) -> &Pairing {
        &self.pairing
    }

    /// Put the new key in place once every writer has answered. The pin is
    /// saved before the request, so a lost answer does not lock this device
    /// out of a rotation that did happen.
    pub async fn finish(
        self,
        db: &Db,
        http: &dyn Transport,
        replies: Vec<Acceptance>,
    ) -> AtomicResult<()> {
        let Invitation {
            drive,
            pseudonym,
            epoch,
        } = self.invitation;
        let owner = db.get_default_agent()?.subject.to_string();
        let writers: Vec<String> = replies.iter().map(|reply| reply.agent.clone()).collect();
        let rekey = self.pairing.finish(db, &drive, epoch, replies)?;
        agree(db, &drive, &owner, &pseudonym, epoch)?;
        // Until the answer is in, either set may be the one that takes part,
        // and a later pairing must not leave someone out unnoticed.
        update(db, &drive, |link| {
            for writer in &writers {
                if !link.writers.contains(writer) {
                    link.writers.push(writer.clone());
                }
            }
        })?;
        http.api(
            "POST",
            &format!("{pseudonym}/rekey"),
            Some(serde_json::to_value(&rekey)?),
        )
        .await?;
        update(db, &drive, |link| link.writers = writers)
    }
}

/// Pin that this device takes part in `epoch` of the vault.
fn agree(db: &Db, drive: &Subject, owner: &str, pseudonym: &str, epoch: u32) -> AtomicResult<()> {
    let _guard = LINK_WRITE.lock().map_err(|_| "vault link lock poisoned")?;
    let mut link = link(db, drive)?
        .filter(|link| link.pseudonym == pseudonym && link.owner == owner)
        .unwrap_or_else(|| Link {
            drive: drive.to_string(),
            owner: owner.into(),
            pseudonym: pseudonym.into(),
            epochs: BTreeSet::new(),
            key: None,
            writers: Vec::new(),
        });
    link.epochs.insert(epoch);
    save(db, drive, &link)
}

/// A writer's first answer: ask to be let in to the vault `hello` names. The
/// drive must already be on this device, made by the agent that says it owns
/// the vault.
pub async fn enroll(db: &Db, hello: &Hello) -> AtomicResult<Enrollment> {
    let drive = Subject::from_raw(&hello.drive, None);
    check_creator(db, &drive, &hello.owner)?;
    Enrollment::sign(&db.get_default_agent()?, &drive, &hello.owner, hello.epoch).await
}

/// Another device of the owner. It signs in to the owner's account and opens
/// the key with the owner's agent, so it only has to pin the new epoch.
pub(super) fn enroll_own(db: &Db, hello: &Hello) -> AtomicResult<()> {
    let drive = Subject::from_raw(&hello.drive, None);
    check_creator(db, &drive, &hello.owner)?;
    agree(db, &drive, &hello.owner, &hello.pseudonym, hello.epoch)
}

fn check_creator(db: &Db, drive: &Subject, owner: &str) -> AtomicResult<()> {
    let root = db.get_resource_shallow(drive)?;
    if root
        .genesis_signer()
        .is_some_and(|id| super::same_agent(&id, owner))
    {
        Ok(())
    } else {
        Err("Only the creator of the drive can share its vault".into())
    }
}

/// A writer's second answer: take the offered key. Needs this device to be
/// signed in to its own account.
pub async fn accept(
    db: &Db,
    http: &dyn Transport,
    hello: &Hello,
    pairing: &Pairing,
) -> AtomicResult<Acceptance> {
    let drive = Subject::from_raw(&hello.drive, None);
    check_creator(db, &drive, &hello.owner)?;
    if pairing.drive_pseudonym != hello.pseudonym {
        return Err("The offer is for another vault".into());
    }
    let handle = http
        .api("GET", &format!("{}/writer-id", hello.pseudonym), None)
        .await?;
    let writer_id = handle
        .get("writer_id")
        .and_then(Json::as_str)
        .ok_or("The account service gave no writer id")?;
    let reply = pairing
        .accept(
            &db.get_default_agent()?,
            &drive,
            &hello.owner,
            hello.epoch,
            writer_id.into(),
            device(db)?,
        )
        .await?;
    agree(db, &drive, &hello.owner, &hello.pseudonym, hello.epoch)?;
    Ok(reply)
}

/// One pass: fetch what others wrote, bring what this device wrote.
///
/// `changed` says whether this device may hold changes the vault lacks (after
/// a local write, and once after a start). Without it a pass only looks
/// whether others wrote something. An error leaves everything pending, so the
/// host calls again with `changed` later. A call during another pass of the
/// same drive waits for it.
pub async fn sync(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    changed: bool,
) -> AtomicResult<SyncReport> {
    let _one_pass = db.subject_locks.lock(&link_name(drive)).await;
    let mut report = pass(db, http, drive, changed).await?;
    // Afterwards: another device of the owner may have taken the right away.
    report.former_writers = former_writers(db, drive).await?;
    Ok(report)
}

/// See [`SyncReport::former_writers`]. Reads only what is stored here.
async fn former_writers(db: &Db, drive: &Subject) -> AtomicResult<Vec<String>> {
    let writers = link(db, drive)?.map(|l| l.writers).unwrap_or_default();
    if writers.is_empty() {
        return Ok(writers);
    }
    let mut root = db.get_resource_shallow(drive)?;
    if !ancestors_are_here(db, &root) {
        // The rights check would fetch them: the drive's own grants decide.
        root.remove_propval(urls::PARENT)?;
        root.remove_propval(urls::DRIVE_PROP)?;
    }
    let mut former = Vec::new();
    for writer in writers {
        if !may_write(db, &root, &writer).await {
            former.push(writer);
        }
    }
    Ok(former)
}

fn ancestors_are_here(db: &Db, resource: &Resource) -> bool {
    let parent = |r: &Resource| r.get(urls::PARENT).ok().map(|p| p.to_string());
    let mut next = parent(resource);
    for _ in 0..MAX_PARENT_DEPTH {
        let Some(subject) = next else { return true };
        let Ok(ancestor) = db.get_resource_shallow(&subject.into()) else {
            return false;
        };
        next = parent(&ancestor);
    }
    true
}

/// Whether the drive grants `agent` the right to write. Tries each spelling of
/// the key, so that it counts the agents a pairing accepts
/// ([`super::same_agent`]).
async fn may_write(db: &Db, root: &Resource, agent: &str) -> bool {
    let key = agent_key(agent).unwrap_or_default();
    for spelling in agent_pubkey_spellings(&key) {
        let agent = ForAgent::AgentSubject(agent_subject(&spelling).into());
        if check_write(db, root, &agent).await.is_ok() {
            return true;
        }
    }
    false
}

async fn pass(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    changed: bool,
) -> AtomicResult<SyncReport> {
    let link = link(db, drive)?.ok_or(NO_LINK)?;
    let device = device(db)?;
    let lane = hex::encode(device);
    let mut report = SyncReport::default();

    let mut now = state(http, &link.pseudonym).await?;
    let epoch = now.enrollment.key_epoch;
    if !link.epochs.contains(&epoch) {
        return Err("The vault has a new key. Pair this device again".into());
    }
    let (held, previous) = match link.key {
        Some(key) if key.key_epoch == epoch => (Some(key), None),
        previous => (None, previous),
    };
    let seen = read_lane_state(db, &link.pseudonym, &lane);
    // With no listing yet this asks only whether anything is new at all.
    let behind = plan_pull(&seen, &lane, &now.lanes, &[], now.last_checkpoint(), &[]).behind;
    if !changed && !behind && held.is_some() {
        return Ok(report);
    }

    let new_key = held.is_none();
    let key = match held {
        Some(key) => key,
        None => {
            let json = http
                .api("GET", &format!("{}/key", link.pseudonym), None)
                .await?;
            serde_json::from_value(json)?
        }
    };
    let connect = |key: &StoredKey, epoch| {
        Session::connect(
            db,
            drive.clone(),
            &link.owner,
            epoch,
            &link.pseudonym,
            key,
            device,
        )
    };
    let mut session = connect(&key, epoch)?;

    let listed: Vec<Object> = serde_json::from_value(
        http.api("GET", &format!("{}/objects", link.pseudonym), None)
            .await?,
    )?;
    let newest = listed
        .iter()
        .filter_map(|o| parse_checkpoint_key(&o.object_key))
        .max();
    if newest > Some(now.last_checkpoint()) {
        // Published since the first request, or stored and never published.
        now = state(http, &link.pseudonym).await?;
        if now.enrollment.key_epoch != epoch {
            return Err("The vault got a new key during this pass".into());
        }
    }
    let mut heads = Heads {
        drive_pseudonym: link.pseudonym.clone(),
        key_epoch: epoch,
        last_checkpoint: now.last_checkpoint(),
        lanes: now.lanes,
    };

    if new_key {
        // What a writer stored just before the rotation is only readable with
        // the earlier key, and only the owner still gets it.
        if let Some(old) = &previous {
            let before = connect(old, old.key_epoch)?;
            heads.key_epoch = old.key_epoch;
            let staged = fetch(db, http, &listed, &heads, &lane, &mut report).await?;
            if let Err(e) = before.pull(&staged, &heads).await {
                tracing::warn!("Shared vault: objects of the earlier key left out: {e}");
            }
            heads.key_epoch = epoch;
        }
        forget_shipped(db, &link.pseudonym, &lane)?;
        // The key opens, so the earlier epochs are over.
        update(db, drive, |link| {
            link.epochs = link.epochs.split_off(&epoch);
            link.key = Some(key);
        })?;
    }

    let staged = fetch(db, http, &listed, &heads, &lane, &mut report).await?;
    // The number of an unpublished checkpoint is used up all the same.
    heads.last_checkpoint = heads.last_checkpoint.max(newest.unwrap_or(0));
    for _ in 0..=MAX_COLLISIONS {
        let Some(prepared) = session.prepare(&staged, &heads).await? else {
            return Ok(report);
        };
        if upload(http, &link.pseudonym, &staged, &prepared).await? {
            report.bytes += prepared.confirm()?.sealed_bytes;
            report.uploaded = true;
            return Ok(report);
        }
        // Other bytes hold this number, so this export is not in the vault:
        // drop it and seal again under the next one.
        match parse_checkpoint_key(&prepared.summary.object_key) {
            Some(n) => heads.last_checkpoint = n,
            None => {
                heads.lanes.insert(lane.clone(), prepared.segment);
            }
        }
    }
    Err("No free object number in the vault".into())
}

/// Download what this device lacks of the epoch in `heads`.
async fn fetch(
    db: &Db,
    http: &dyn Transport,
    listed: &[Object],
    heads: &Heads,
    lane: &str,
    report: &mut SyncReport,
) -> AtomicResult<Staged> {
    let prefix = drive_prefix(&heads.drive_pseudonym);
    // A checkpoint that was never published anchors nothing: the service does
    // not tell anyone about it.
    let ids: BTreeMap<&String, &String> = listed
        .iter()
        .filter(|o| o.key_epoch == heads.key_epoch && o.object_key.starts_with(&prefix))
        .filter(|o| parse_checkpoint_key(&o.object_key) <= Some(heads.last_checkpoint))
        .map(|o| (&o.object_key, &o.object_id))
        .collect();
    let staged = Staged {
        keys: ids.keys().map(|key| key.to_string()).collect(),
        ..Default::default()
    };
    let seen = read_lane_state(db, &heads.drive_pseudonym, lane);
    let plan = plan_pull(&seen, lane, &heads.lanes, &staged.keys, 0, &[]);
    for batch in plan.objects.chunks(URL_BATCH) {
        let wanted: Vec<_> = batch.iter().filter_map(|key| ids.get(key)).collect();
        let answer = http
            .api(
                "POST",
                &format!("{}/download-urls", heads.drive_pseudonym),
                Some(json!({ "object_ids": wanted })),
            )
            .await?;
        let urls = presigned(answer, "downloads")?;
        for key in batch {
            let from = urls
                .iter()
                .find(|u| &u.object_key == key)
                .ok_or("Missing a download link")?;
            let body = http.get(&from.url, &from.headers).await?;
            report.bytes += body.len() as u64;
            report.downloaded += 1;
            staged.bodies.put_owned(key, body)?;
        }
    }
    Ok(staged)
}

fn presigned(answer: Json, field: &str) -> AtomicResult<Vec<Presigned>> {
    Ok(serde_json::from_value(
        answer.get(field).cloned().ok_or("Missing object links")?,
    )?)
}

/// Store what was sealed. `false` when its number is taken by other bytes:
/// then nothing was sent, and the receipt must not be confirmed.
async fn upload(
    http: &dyn Transport,
    pseudonym: &str,
    staged: &Staged,
    prepared: &super::Prepared<'_, '_>,
) -> AtomicResult<bool> {
    let summary = &prepared.summary;
    let answer = http
        .api(
            "POST",
            &format!("{pseudonym}/upload-urls"),
            Some(prepared.upload_request()),
        )
        .await?;
    let to = presigned(answer, "uploads")?
        .into_iter()
        .find(|u| u.object_key == summary.object_key)
        .ok_or("The account service named another object")?;
    if to.already_stored {
        return Ok(false);
    }
    let body = staged.bodies.get(&summary.object_key)?;
    http.put(&to.url, &to.headers, body).await?;
    http.api(
        "POST",
        &format!("{pseudonym}/confirm-upload"),
        Some(json!({"confirmations": [
            {"object_id": to.object_id, "size_bytes": summary.sealed_bytes}
        ]})),
    )
    .await?;
    if summary.kind == SegmentKind::Checkpoint {
        let n = parse_checkpoint_key(&summary.object_key).ok_or("Unexpected checkpoint name")?;
        http.api(
            "POST",
            &format!("{pseudonym}/checkpoint"),
            Some(json!({
                "checkpoint_n": n,
                "checkpoint_object_id": to.object_id,
                "coverage": summary.coverage,
                "contains": summary.contains,
            })),
        )
        .await?;
    }
    Ok(true)
}

/// [`Transport`] over HTTPS, signed in with an account session.
#[cfg(not(target_arch = "wasm32"))]
pub struct HttpTransport {
    http: reqwest::Client,
    origin: url::Url,
    auth: Auth,
}

/// How the account session travels.
#[derive(Clone)]
pub enum Auth {
    /// The token of a linked device.
    Bearer(String),
    /// The `session_token` cookie of an agent sign-in.
    Cookie(String),
}

#[cfg(not(target_arch = "wasm32"))]
impl HttpTransport {
    /// `origin` is the account service, `https://host`. Plain HTTP only
    /// reaches this machine, for tests.
    #[allow(clippy::disallowed_methods)] // the app's configured account service, never an address from data
    pub fn new(origin: &str, auth: Auth) -> AtomicResult<Self> {
        let origin = url::Url::parse(origin).map_err(|e| format!("Invalid origin: {e}"))?;
        let local = matches!(origin.host_str(), Some("localhost" | "127.0.0.1"));
        if origin.scheme() != "https" && !(local && origin.scheme() == "http") {
            return Err("The account service must use HTTPS".into());
        }
        let http = crate::client::helpers::http_client_builder()
            .timeout(std::time::Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("Could not set up HTTP: {e}"))?;
        Ok(Self { http, origin, auth })
    }

    async fn ask(
        request: reqwest::RequestBuilder,
    ) -> AtomicResult<Result<reqwest::Response, Refusal>> {
        // The URL can hold a signature, so it stays out of the message.
        let answer = request
            .send()
            .await
            .map_err(|e| format!("Account service not reachable: {}", e.without_url()))?;
        let status = answer.status();
        if status.is_success() {
            return Ok(Ok(answer));
        }
        let reason = answer
            .json::<Json>()
            .await
            .ok()
            .and_then(|b| b.get("error").and_then(Json::as_str).map(str::to_owned))
            .unwrap_or_default();
        Ok(Err(Refusal {
            status: status.as_u16(),
            reason,
        }))
    }

    async fn send(request: reqwest::RequestBuilder) -> AtomicResult<reqwest::Response> {
        Ok(Self::ask(request).await??)
    }

    /// `path` is below `/api/`.
    async fn ask_account(
        &self,
        method: &str,
        path: &str,
        body: Option<Json>,
    ) -> AtomicResult<Result<Json, Refusal>> {
        let url = self
            .origin
            .join(&format!("/api/{path}"))
            .map_err(|e| format!("Invalid path: {e}"))?;
        let method =
            reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| "Invalid HTTP method")?;
        let request = self.http.request(method, url);
        let request = match &self.auth {
            Auth::Bearer(token) => request.bearer_auth(token),
            Auth::Cookie(cookie) => request
                .header("Cookie", format!("session_token={cookie}"))
                .header("Origin", self.origin.origin().ascii_serialization()),
        };
        let request = match body {
            Some(body) => request.json(&body),
            None => request,
        };
        let answer = match Self::ask(request).await? {
            Ok(answer) => answer,
            Err(refusal) => return Ok(Err(refusal)),
        };
        let bytes = answer
            .bytes()
            .await
            .map_err(|e| format!("Account service answer cut off: {}", e.without_url()))?;
        if bytes.is_empty() {
            return Ok(Ok(Json::Null));
        }
        Ok(Ok(serde_json::from_slice(&bytes)?))
    }
}

/// An answer that is not a success.
#[cfg(not(target_arch = "wasm32"))]
struct Refusal {
    status: u16,
    reason: String,
}

#[cfg(not(target_arch = "wasm32"))]
impl From<Refusal> for crate::errors::AtomicError {
    fn from(Refusal { status, reason }: Refusal) -> Self {
        format!("Request refused ({status}): {reason}").into()
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[async_trait]
impl AccountService for HttpTransport {
    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<Json>,
    ) -> AtomicResult<Result<Json, u16>> {
        let answer = self.ask_account(method, path, body).await?;
        Ok(answer.map_err(|refusal| refusal.status))
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[async_trait]
impl Transport for HttpTransport {
    async fn api(&self, method: &str, path: &str, body: Option<Json>) -> AtomicResult<Json> {
        let path = format!("cloud-vault/{path}");
        Ok(self.ask_account(method, &path, body).await??)
    }

    async fn put(
        &self,
        url: &str,
        headers: &[(String, String)],
        body: Vec<u8>,
    ) -> AtomicResult<()> {
        let mut request = self.http.put(url).body(body);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        Self::send(request).await.map(|_| ())
    }

    async fn get(&self, url: &str, headers: &[(String, String)]) -> AtomicResult<Vec<u8>> {
        let mut request = self.http.get(url);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        let bytes = Self::send(request)
            .await?
            .bytes()
            .await
            .map_err(|e| format!("Vault object cut off: {}", e.without_url()))?;
        Ok(bytes.to_vec())
    }
}

#[cfg(test)]
pub(crate) mod tests;
