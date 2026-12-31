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

use super::outbox::Outbox;
use super::{
    content_hash, upload_request, Acceptance, Enrollment, Heads, Pairing, Session, StoredKey,
};
use crate::agents::{agent_key, same_agent, ForAgent};
use crate::db::removed_drives::AccountService;
use crate::db::trees::Tree;
use crate::db::Db;
use crate::errors::{AtomicError, AtomicResult};
use crate::hierarchy::{check_write, MAX_PARENT_DEPTH};
use crate::identifiers::{agent_pubkey_spellings, agent_subject};
use crate::storelike::Storelike;
use crate::vault::lane::{begin_lane, OwnLane};
use crate::vault::store::{MemoryVaultStore, VaultObjectStore};
use crate::vault::sync::{
    commit_lane_state, drive_prefix, forget_shipped, merge_into_stored, parse_checkpoint_key,
    parse_segment_key, plan_pull, read_lane_state, BackupSummary, SegmentKind,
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
    /// On the owner's devices: the agents that take part besides the owner.
    #[serde(default)]
    pub writers: Vec<String>,
    /// Their accounts at the service, as `(agent, writer id)`. An agent has
    /// two while a pairing is not known to have finished.
    #[serde(default)]
    accounts: BTreeSet<(String, String)>,
    /// The writer ids this device had the service take off since the last
    /// pairing.
    #[serde(default)]
    cut: BTreeSet<String>,
    /// On a writer's device: the lane the service lets it write, and in which
    /// epoch.
    #[serde(default)]
    lane: Option<(String, u32)>,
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
    /// On the owner's devices that took part in the pairing: agents that were
    /// paired but may no longer write the drive. The service has closed the
    /// vault to them, at the latest during this pass. They hold the key until
    /// the owner pairs again with `replace` ([`super::exchange::invite`]).
    /// That needs the devices of the remaining writers, so a pass cannot do it
    /// by itself.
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

fn lane_bytes(lane: &str) -> AtomicResult<[u8; 32]> {
    let bytes = hex::decode(lane).ok();
    Ok(bytes
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or("The lane of this device is damaged")?)
}

#[derive(Deserialize)]
struct State {
    enrollment: EnrollmentState,
    #[serde(default)]
    lanes: BTreeMap<String, u32>,
    #[serde(default)]
    checkpoints: Vec<CheckpointState>,
    /// Older checkpoints the newest does not contain. One can have edits that
    /// are in no segment.
    #[serde(default)]
    unsuperseded_checkpoints: Vec<u64>,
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
        let accounts: BTreeSet<_> = replies
            .iter()
            .map(|reply| (reply.agent.clone(), reply.writer.writer_id.clone()))
            .collect();
        let rekey = self.pairing.finish(db, &drive, epoch, replies)?;
        agree(db, &drive, &owner, &pseudonym, epoch)?;
        // Until the answer is in, either set may be the one that takes part,
        // and a later pairing must not leave someone out unnoticed.
        update(db, &drive, |link| {
            for (writer, id) in &accounts {
                if !link.writers.contains(writer) {
                    link.writers.push(writer.clone());
                }
                link.cut.remove(id);
            }
            link.accounts.extend(accounts.clone());
        })?;
        http.api(
            "POST",
            &format!("{pseudonym}/rekey"),
            Some(serde_json::to_value(&rekey)?),
        )
        .await?;
        update(db, &drive, |link| link.pair_with(accounts))
    }
}

impl Link {
    fn pair_with(&mut self, accounts: BTreeSet<(String, String)>) {
        self.writers = accounts.iter().map(|(agent, _)| agent.clone()).collect();
        self.accounts = accounts;
        self.cut.clear();
    }
}

/// Who takes part, for the owner's other devices.
#[derive(Serialize, Deserialize)]
pub(super) struct Roster {
    accounts: BTreeSet<(String, String)>,
    /// The drive as the inviting device has it. The rights in it are what
    /// `accounts` goes with: a device that has not seen someone get the right
    /// to write would take them for a former writer.
    #[serde(with = "super::outbox::base64_bytes")]
    root: Vec<u8>,
}

impl Roster {
    pub fn read(db: &Db, drive: &Subject) -> AtomicResult<Self> {
        Ok(Self {
            accounts: link(db, drive)?.ok_or(NO_LINK)?.accounts,
            root: db
                .get_loro_snapshot(drive)
                .ok_or("The drive is not on this device")?,
        })
    }

    /// Keep it on another device of the owner.
    pub async fn keep(self, db: &Db, drive: &Subject) -> AtomicResult<()> {
        merge_into_stored(db, &drive.pure_id(), &self.root).await?;
        update(db, drive, |link| link.pair_with(self.accounts))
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
            accounts: BTreeSet::new(),
            cut: BTreeSet::new(),
            lane: None,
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
    // The heads are not known yet: the first pass compares the lane with them.
    let lane = match OwnLane::read(db, &hello.pseudonym) {
        Some(own) => own.lane,
        None => begin_lane(db, &hello.pseudonym, &BTreeMap::new())?.lane,
    };
    let reply = pairing
        .accept(
            &db.get_default_agent()?,
            &drive,
            &hello.owner,
            hello.epoch,
            writer_id.into(),
            lane_bytes(&lane)?,
        )
        .await?;
    agree(db, &drive, &hello.owner, &hello.pseudonym, hello.epoch)?;
    update(db, &drive, |link| link.lane = Some((lane, hello.epoch)))?;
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
    cut_former_writers(db, http, drive).await?;
    let result = pass(db, http, drive, changed).await;
    // Again, also after a pass that stopped halfway: it can have brought that
    // another device of the owner took the right away.
    let former_writers = cut_former_writers(db, http, drive).await?;
    Ok(SyncReport {
        former_writers,
        ..result?
    })
}

/// Have the service close the vault to who may no longer write the drive. A
/// request only for those this device has not done yet. Returns all of them:
/// see [`SyncReport::former_writers`].
async fn cut_former_writers(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
) -> AtomicResult<Vec<String>> {
    let former = former_writers(db, drive).await?;
    let Some(link) = link(db, drive)? else {
        return Ok(former);
    };
    let ids: BTreeSet<String> = link
        .accounts
        .into_iter()
        .filter(|(agent, id)| former.iter().any(|f| same_agent(f, agent)) && !link.cut.contains(id))
        .map(|(_, id)| id)
        .collect();
    if !ids.is_empty() {
        http.api(
            "POST",
            &format!("{}/writers/remove", link.pseudonym),
            Some(json!({ "writer_ids": ids })),
        )
        .await?;
        update(db, drive, |now| {
            // Not when a pairing started meanwhile: it may let them in again.
            if now.epochs == link.epochs {
                now.cut.extend(ids);
            }
        })?;
    }
    Ok(former)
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
    mut changed: bool,
) -> AtomicResult<SyncReport> {
    let link = link(db, drive)?.ok_or(NO_LINK)?;
    let vault = link.pseudonym.as_str();
    let mut report = SyncReport::default();

    let mut now = state(http, vault).await?;
    let epoch = now.enrollment.key_epoch;
    if !link.epochs.contains(&epoch) {
        return Err("The vault has a new key. Pair this device again".into());
    }
    let (held, previous) = match link.key {
        Some(key) if key.key_epoch == epoch => (Some(key), None),
        previous => (None, previous),
    };

    // Before the lane is compared with the heads: they can count a segment
    // this device stored without hearing so.
    let earlier = OwnLane::read(db, vault);
    let mut unsent = None;
    match resume(db, http, drive, vault, epoch, &mut now.lanes).await? {
        Resumed::Nothing => {}
        Resumed::Stored(bytes) => {
            report.uploaded = true;
            report.bytes += bytes;
        }
        Resumed::Dropped => changed = true,
        Resumed::Unsent(e) => unsent = Some(e),
    }
    let mut own = begin_lane(db, vault, &now.lanes)?;
    // The vault may lack what the earlier lane counted as stored.
    changed |= earlier.is_none_or(|earlier| earlier.lane != own.lane);

    let seen = read_lane_state(db, vault, &own.lane);
    // With no listing yet this asks only whether anything is new at all.
    let behind = plan_pull(
        &seen,
        &own.lane,
        &now.lanes,
        &[],
        now.last_checkpoint(),
        &now.unsuperseded_checkpoints,
    )
    .behind;
    if !changed && !behind && held.is_some() {
        return unsent.map_or(Ok(report), Err);
    }

    let new_key = held.is_none();
    let key = match held {
        Some(key) => key,
        None => {
            let json = http.api("GET", &format!("{vault}/key"), None).await?;
            serde_json::from_value(json)?
        }
    };

    let mut listed: Vec<Object> =
        serde_json::from_value(http.api("GET", &format!("{vault}/objects"), None).await?)?;
    let newest = listed
        .iter()
        .filter_map(|o| parse_checkpoint_key(&o.object_key))
        .max();
    if newest > Some(now.last_checkpoint()) {
        // Published since the first request, or stored and never published.
        let again = state(http, vault).await?;
        if again.enrollment.key_epoch != epoch {
            return Err("The vault got a new key during this pass".into());
        }
        // Not its lanes: they can count a segment that is not in the listing.
        now.checkpoints = again.checkpoints;
        now.unsuperseded_checkpoints = again.unsuperseded_checkpoints;
    }
    // A checkpoint that was never published anchors nothing: the service does
    // not tell anyone about it.
    let published = now.last_checkpoint();
    listed.retain(|o| parse_checkpoint_key(&o.object_key) <= Some(published));
    for (lane, segment) in listed
        .iter()
        .filter_map(|o| parse_segment_key(&o.object_key))
    {
        let head = now.lanes.entry(lane).or_default();
        *head = (*head).max(segment);
    }
    if unsent.is_none() {
        // Another copy of this database can have written the lane meanwhile.
        own = begin_lane(db, vault, &now.lanes)?;
    }
    let mut heads = Heads {
        drive_pseudonym: vault.into(),
        key_epoch: epoch,
        last_checkpoint: published,
        lanes: now.lanes,
    };
    let older = &now.unsuperseded_checkpoints;
    let connect = |key: &StoredKey, epoch, lane: &str| {
        let mut session = Session::connect(
            db,
            drive.clone(),
            &link.owner,
            epoch,
            vault,
            key,
            lane_bytes(lane)?,
        )?;
        session.unsuperseded = older.clone();
        AtomicResult::Ok(session)
    };
    let mut session = connect(&key, epoch, &own.lane)?;

    if new_key {
        // What a writer stored just before the rotation is only readable with
        // the earlier key, and only the owner still gets it. A round reads one
        // of the older checkpoints, and there is no later pass for the rest.
        if let Some(old) = &previous {
            let before = connect(old, old.key_epoch, &own.lane)?;
            heads.key_epoch = old.key_epoch;
            for _ in 0..=older.len() {
                let staged =
                    fetch(db, http, &listed, &heads, older, &own.lane, &mut report).await?;
                if staged.bodies.is_empty() {
                    break;
                }
                if let Err(e) = before.pull(&staged, &heads).await {
                    tracing::warn!("Shared vault: objects of the earlier key left out: {e}");
                    break;
                }
            }
            heads.key_epoch = epoch;
        }
        forget_shipped(db, vault, &own.lane)?;
        // The key opens, so the earlier epochs are over.
        update(db, drive, |link| {
            link.epochs = link.epochs.split_off(&epoch);
            link.key = Some(key);
        })?;
    }

    // The number of an unpublished checkpoint is used up all the same.
    heads.last_checkpoint = published.max(newest.unwrap_or(0));
    for _ in 0..=MAX_COLLISIONS {
        let staged = fetch(db, http, &listed, &heads, older, &session.lane, &mut report).await?;
        if let Some(e) = unsent {
            // The number after the unfinished one cannot be used yet, but what
            // others wrote need not wait for it.
            session.pull(&staged, &heads).await?;
            return Err(e);
        }
        let Some(prepared) = session.prepare(&staged, &heads).await? else {
            return Ok(report);
        };
        let object = Outbox {
            epoch,
            object_key: prepared.summary.object_key.clone(),
            sealed: prepared.sealed.clone(),
        };
        let checkpoint = prepared.summary.kind == SegmentKind::Checkpoint;
        if !checkpoint {
            object.write(db, vault)?;
        }
        let publish = checkpoint.then_some(&prepared.summary);
        if upload(db, http, drive, vault, &object, false, publish).await? {
            report.bytes += prepared.confirm()?.sealed_bytes;
            report.uploaded = true;
            Outbox::clear(db, vault)?;
            return Ok(report);
        }
        // Other bytes hold this number, so this export is not in the vault:
        // drop it and seal again. Checkpoints share their numbers, so there
        // the next one will do. In the lane only a copy of this database can
        // have taken it.
        if checkpoint {
            heads.last_checkpoint += 1;
        } else {
            let segment = prepared.segment;
            Outbox::clear(db, vault)?;
            session.lane = leave_lane(db, vault, &session.lane, segment, &heads.lanes)?;
        }
    }
    Err("No free object number in the vault".into())
}

/// Go on in a fresh lane, because `segment` of `lane` is somebody else's. It
/// need not be stored yet, so the heads may not say so.
fn leave_lane(
    db: &Db,
    vault: &str,
    lane: &str,
    segment: u32,
    heads: &BTreeMap<String, u32>,
) -> AtomicResult<String> {
    let mut heads = heads.clone();
    let head = heads.entry(lane.to_string()).or_default();
    *head = (*head).max(segment);
    Ok(begin_lane(db, vault, &heads)?.lane)
}

/// What became of the segment an earlier pass was uploading.
enum Resumed {
    Nothing,
    /// It is in the vault, with this many bytes.
    Stored(u64),
    /// Its number is of no use any more; its changes are still to be sent.
    Dropped,
    /// It could not be sent now, and it is not in the vault.
    Unsent(AtomicError),
}

/// Finish the upload an earlier pass left in the [`Outbox`]: the same bytes
/// under the same number. Raises the heads by what it stored.
async fn resume(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    vault: &str,
    epoch: u32,
    heads: &mut BTreeMap<String, u32>,
) -> AtomicResult<Resumed> {
    let Some(object) = Outbox::read(db, vault)? else {
        return Ok(Resumed::Nothing);
    };
    let head = |lane: &str| heads.get(lane).copied().unwrap_or(0);
    let next = OwnLane::read(db, vault).map(|own| (own.lane, own.segment.saturating_add(1)));
    // Of use only as the next number of the lane this device writes now, under
    // the key it was sealed with. A head below what this device knows to be
    // stored is another matter still: `begin_lane` starts over then.
    let Some((lane, segment)) = parse_segment_key(&object.object_key).filter(|at| {
        object.epoch == epoch && next.as_ref() == Some(at) && head(&at.0).saturating_add(1) >= at.1
    }) else {
        Outbox::clear(db, vault)?;
        return Ok(Resumed::Dropped);
    };
    let head = head(&lane);
    match upload(db, http, drive, vault, &object, head >= segment, None).await {
        Ok(true) => {
            commit_lane_state(db, vault, &lane, segment)?;
            Outbox::clear(db, vault)?;
            heads.insert(lane, head.max(segment));
            Ok(Resumed::Stored(object.sealed.len() as u64))
        }
        Ok(false) => {
            Outbox::clear(db, vault)?;
            leave_lane(db, vault, &lane, segment, heads)?;
            Ok(Resumed::Dropped)
        }
        // The stored one can be this one: only an answer tells.
        Err(e) if head >= segment => Err(e),
        Err(e) => Ok(Resumed::Unsent(e)),
    }
}

/// Download what this device lacks of the epoch in `heads`.
async fn fetch(
    db: &Db,
    http: &dyn Transport,
    listed: &[Object],
    heads: &Heads,
    unsuperseded: &[u64],
    lane: &str,
    report: &mut SyncReport,
) -> AtomicResult<Staged> {
    let prefix = drive_prefix(&heads.drive_pseudonym);
    let ids: BTreeMap<&String, &String> = listed
        .iter()
        .filter(|o| o.key_epoch == heads.key_epoch && o.object_key.starts_with(&prefix))
        .map(|o| (&o.object_key, &o.object_id))
        .collect();
    let staged = Staged {
        keys: ids.keys().map(|key| key.to_string()).collect(),
        ..Default::default()
    };
    let seen = read_lane_state(db, &heads.drive_pseudonym, lane);
    let plan = plan_pull(&seen, lane, &heads.lanes, &staged.keys, 0, unsuperseded);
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

/// Have the service let this device write `lane`, unless it does already. The
/// owner may write any lane.
async fn register(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    lane: &str,
    epoch: u32,
) -> AtomicResult<()> {
    let link = link(db, drive)?.ok_or(NO_LINK)?;
    let wanted = Some((lane.to_string(), epoch));
    let me = db.get_default_agent()?.subject.to_string();
    if link.lane == wanted || same_agent(&me, &link.owner) {
        return Ok(());
    }
    http.api(
        "POST",
        &format!("{}/lanes", link.pseudonym),
        Some(json!({ "lane_device_pubkey": lane, "key_epoch": epoch })),
    )
    .await?;
    update(db, drive, |link| link.lane = wanted)
}

/// Store sealed bytes under the number in their name, and publish them when
/// they are a checkpoint. `false` when other bytes hold the number: then this
/// object is not in the vault and must not be committed. `used`: the service
/// counts the number as stored already.
async fn upload(
    db: &Db,
    http: &dyn Transport,
    drive: &Subject,
    vault: &str,
    object: &Outbox,
    used: bool,
    checkpoint: Option<&BackupSummary>,
) -> AtomicResult<bool> {
    if let Some((lane, _)) = parse_segment_key(&object.object_key) {
        register(db, http, drive, &lane, object.epoch).await?;
    }
    let sent = send(http, vault, object, used, checkpoint).await;
    if sent.is_err() {
        // The service keeps a limited number of lanes for an account, so this
        // one may have been dropped. Register it again the next time.
        let _ = update(db, drive, |link| link.lane = None);
    }
    sent
}

async fn send(
    http: &dyn Transport,
    vault: &str,
    object: &Outbox,
    used: bool,
    checkpoint: Option<&BackupSummary>,
) -> AtomicResult<bool> {
    let Outbox {
        epoch,
        object_key,
        sealed,
    } = object;
    let request = upload_request(object_key, *epoch, sealed);
    let path = format!("{vault}/upload-urls");
    let to = presigned(http.api("POST", &path, Some(request)).await?, "uploads")?
        .into_iter()
        .find(|u| u.object_key == *object_key)
        .ok_or("The account service named another object")?;
    if to.already_stored {
        // With the nil id the number is somebody else's.
        if to.object_id.bytes().all(|b| matches!(b, b'0' | b'-')) {
            return Ok(false);
        }
    } else if used {
        // Stored once and gone since, covered by a checkpoint. Others read
        // past this number, so nobody would read these bytes under it.
        return Ok(false);
    } else {
        http.put(&to.url, &to.headers, sealed.clone()).await?;
        http.api(
            "POST",
            &format!("{vault}/confirm-upload"),
            Some(json!({"confirmations": [{
                "object_id": to.object_id,
                "size_bytes": sealed.len(),
                "content_hash": content_hash(sealed),
            }]})),
        )
        .await?;
    }
    if let Some(summary) = checkpoint {
        let n = parse_checkpoint_key(object_key).ok_or("Unexpected checkpoint name")?;
        http.api(
            "POST",
            &format!("{vault}/checkpoint"),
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

#[cfg(test)]
mod lane_tests;
