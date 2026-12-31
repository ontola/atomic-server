//! The durable outbox: local writes that have not reached a hub yet.
//!
//! Port of the browser's `local-outbox.ts` (`planning/unified-sync.md`
//! "Outbox modernization" item 6, `planning/serverless-p2p.md` P2) so a
//! Rust binding gets the same guarantees the web app has: an edit made
//! offline survives an app kill, is signed once per subject when a
//! connection exists, backs off on failure and is parked, still visible,
//! when the hub says it can never succeed by retrying.
//!
//! Sign-at-drain shape: the outbox tracks **dirty subjects**, not signed
//! commits. A local commit marks its subject dirty and records the Loro
//! version the hub is known to hold (`base_version`); the drain exports
//! everything since that version from the stored snapshot, signs ONE commit
//! per subject per pass and sends it as a `COMMIT` frame. Two things are
//! stored verbatim instead of re-derived: a genesis envelope (its signature
//! is the subject, so it cannot be re-signed) and a destroy envelope.
//!
//! Entries live in [`Tree::Outbox`] under the signing agent, so a second
//! identity on the same device never drains the first one's writes. An outbox
//! is the queue of one signer: the device's default agent ([`Outbox::new`]) or
//! an app's own agent ([`Outbox::for_signer`]), which signs its commits at
//! drain time. [`Outbox::drain_drives`] drains the default agent's queue and
//! then every app agent's, for the drives the caller names. Every other write
//! stays on disk, and [`Outbox::undelivered`] says why it waits.

use crate::agents::Agent;
use crate::commit::{CommitBuilder, CommitResponse};
use crate::db::trees::{Method, Operation, Tree};
use crate::errors::AtomicResult;
use crate::loro::AtomicLoroDoc;
use crate::sync::protocol::error_code;
use crate::{Db, Storelike};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// Consecutive failures a blocking-classified refusal must reach before the
/// entry is parked. A `401` under sign-at-drain is often transient: a child
/// races ahead of its parent's genesis ack. The backoff sums to well over a
/// minute by the eighth attempt, past any ordering race.
pub const BLOCK_AFTER_FAILURES: u32 = 8;

const BACKOFF_BASE_MS: i64 = 1_000;
const BACKOFF_MAX_MS: i64 = 30_000;

/// Exponential backoff before a failed entry is attempted again: 1s, 2s, 4s
/// … capped at 30s. Zero for an entry that never failed.
pub fn backoff_ms(failures: u32) -> i64 {
    if failures == 0 {
        return 0;
    }
    let shift = (failures - 1).min(20);
    (BACKOFF_BASE_MS << shift).min(BACKOFF_MAX_MS)
}

/// How long to wait for `at`, within the bounds of a backoff.
fn delay_until(at: i64) -> std::time::Duration {
    let delay = at
        .saturating_sub(crate::utils::now())
        .clamp(BACKOFF_BASE_MS, BACKOFF_MAX_MS);
    std::time::Duration::from_millis(delay as u64)
}

/// Marks a recorded server the app found by itself ([`Outbox::may_serve`]).
const FOUND: &str = "found:";

/// The name `origin` goes by now. One server answers under its old name as
/// well; a drive recorded there is on the same machine. Twin of
/// `publicNodeOrigin` in the data-browser's `discoverHomeServer.ts`. This exact
/// name only: other `atomicserver.eu` hosts may have no new one.
pub fn public_node_origin(origin: &str) -> &str {
    match origin {
        "https://node1.atomicserver.eu" => "https://node1.atomic.place",
        _ => origin,
    }
}

/// One dirty subject.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboxEntry {
    /// The subject's pure id.
    pub subject: String,
    /// Owning drive at the time of the write. A delete has no snapshot left
    /// by delivery time, so record the previous resource's drive atomically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drive: Option<String>,
    /// When the subject first went dirty since its last successful drain.
    pub enqueued_at: i64,
    /// Bumped on every queued write, so a drain can tell whether a
    /// subject was edited again while its commit was in flight.
    #[serde(default)]
    pub generation: u64,
    /// Encoded Loro `VersionVector` of the last state the hub holds. The
    /// drain exports everything after it. `None` sends the whole snapshot.
    #[serde(default)]
    pub base_version: Option<Vec<u8>>,
    /// A pre-signed commit sent verbatim before any delta: the genesis of a
    /// new resource, or a destroy. Cleared once acknowledged.
    #[serde(default)]
    pub envelope_json: Option<String>,
    /// The envelope is a destroy: nothing follows it and the entry is
    /// removed once it is acknowledged.
    #[serde(default)]
    pub destroy: bool,
    /// Consecutive failed attempts; drives [`backoff_ms`]. Reset on success
    /// and on a fresh local edit.
    #[serde(default)]
    pub failures: u32,
    #[serde(default)]
    pub last_attempt_at: Option<i64>,
    #[serde(default)]
    pub last_error: Option<String>,
    /// The [`error_code`] of the last refusal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_code: Option<u16>,
    /// Tried again after a sync of its drive since the last edit
    /// ([`Outbox::retry_missing_parent`]): that happens once.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub retried: bool,
    /// Parked after a refusal retrying cannot fix. Stays visible; skipped by
    /// the drain until a fresh local edit re-arms it, or a sync that may have
    /// brought the parent it was refused for.
    #[serde(default)]
    pub blocked: bool,
}

/// Whether `drive` is a Drive this device holds.
fn holds_drive(db: &Db, drive: &str) -> bool {
    db.get_resource_shallow(&drive.into())
        .is_ok_and(|r| r.has_class(crate::urls::DRIVE))
}

impl OutboxEntry {
    /// The drive this edit belongs to: the one recorded when it was written,
    /// else the one the local store finds above the resource. `None` when
    /// that is no drive at all (an orphan, or a delete queued by a version
    /// that recorded none): never whichever drive happens to be open.
    async fn owner(&self, db: &Db) -> Option<String> {
        if self.drive.is_some() || self.destroy {
            return self.drive.as_deref().map(pure);
        }
        let resource = db
            .get_resource_shallow(&self.subject.as_str().into())
            .ok()?;
        let drive = pure(&super::ws_apply::owning_drive(db, &resource).await);
        let known = resource.get_drive().is_some()
            || super::ws_apply::own_profile_drive(db, &self.subject).is_some()
            || holds_drive(db, &drive)
            || Outbox::drive_server(db, &drive).ok()?.is_some();
        known.then_some(drive)
    }

    fn ready_at(&self) -> Option<i64> {
        (!self.blocked).then(|| {
            self.last_attempt_at
                .unwrap_or(0)
                .saturating_add(backoff_ms(self.failures))
        })
    }
}

/// Why a hub refused a commit, as the `ERROR` frame carries it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitRefused {
    /// One of [`error_code`], or `UNKNOWN` when the hub did not classify. The
    /// drain decides on this alone, never on the message.
    pub code: u16,
    pub message: String,
}

impl CommitRefused {
    /// The write can never succeed: drop it.
    pub fn is_terminal(&self) -> bool {
        matches!(
            self.code,
            error_code::GENESIS_COLLISION
                | error_code::MISSING_REQUIRED_PROPERTY
                | error_code::IMMUTABLE_COMMIT
                | error_code::GENESIS_BEFORE_DESTROY
        )
    }

    /// Retrying cannot help but the write is not necessarily lost: park it.
    pub fn is_blocking(&self) -> bool {
        matches!(
            self.code,
            error_code::UNAUTHORIZED_WRITE
                | error_code::MISSING_CLASS
                | error_code::SYNC_REJECTED
                | error_code::MISSING_PARENT
                | error_code::INVALID_SIGNATURE
                | error_code::CAUSALITY_CONFLICT
        )
    }
}

impl std::fmt::Display for CommitRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "COMMIT refused (code {}): {}", self.code, self.message)
    }
}

/// Where a drain sends its commits: anything that can deliver one `COMMIT`
/// frame and report the matching `COMMIT_OK` or `ERROR`. The WebSocket
/// client implements it; tests use the in-process [`ChannelTransport`].
///
/// [`ChannelTransport`]: crate::sync::transport::ChannelTransport
pub trait CommitTransport: Send {
    /// A peer or in-process transport has no server origin. Its ACK must
    /// never settle a write owed to a particular server.
    fn server_origin(&self) -> Option<&str> {
        None
    }

    /// Additional recipient checks (e.g. a peer's read rights) after filtering
    /// by the drives selected for this connection. A skip leaves no failure.
    fn permits(
        &mut self,
        _db: &Db,
        _drive: &str,
        _entry: &OutboxEntry,
    ) -> impl std::future::Future<Output = bool> + Send {
        std::future::ready(true)
    }

    /// Deliver `commit_json`; `Ok` carries the commit id the hub stored it
    /// under.
    fn post_commit(
        &mut self,
        commit_json: &str,
    ) -> impl std::future::Future<Output = Result<String, CommitRefused>> + Send;
}

/// What one drain pass did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DrainReport {
    /// Commits the hub acknowledged (a genesis and its delta count twice).
    pub sent: usize,
    /// Entries left dirty for a later pass (transient failure or backoff).
    pub deferred: usize,
    /// Entries parked this pass.
    pub blocked: usize,
    /// Entries dropped this pass because the hub said they can never apply.
    pub dropped: usize,
    /// Entries still in the outbox after the pass, blocked ones included.
    pub remaining: usize,
}

/// Handle on the outbox of one signer: the store's default agent, or an app's
/// agent ([`Outbox::for_signer`]).
#[derive(Clone)]
pub struct Outbox {
    db: Db,
    /// `None` is the store's default agent, looked up on every use (it can
    /// change while the outbox lives).
    signer: Option<Agent>,
}

impl Outbox {
    pub fn new(db: Db) -> Self {
        Self { db, signer: None }
    }

    /// The outbox of `agent`, which signs the commits of its drain. The agent
    /// needs its private key. `Outbox::new` is the default agent's.
    pub fn for_signer(db: Db, agent: Agent) -> Self {
        Self {
            db,
            signer: Some(agent),
        }
    }

    /// Whoever signs for this outbox.
    fn signer(&self) -> AtomicResult<Agent> {
        match &self.signer {
            Some(agent) => Ok(agent.clone()),
            None => self.db.get_default_agent(),
        }
    }

    /// The outboxes of every signer on this device: the default agent's, then
    /// one for each app agent that has a key (revoked ones are skipped), once
    /// per agent.
    pub fn all_signers(db: &Db) -> Vec<Outbox> {
        let mut outboxes = vec![Outbox::new(db.clone())];
        let mut seen: HashSet<String> = HashSet::new();
        if let Ok(default) = db.get_default_agent() {
            seen.insert(default.subject.pure_id());
        }
        for agent in db.app_agent_keys() {
            if seen.insert(agent.subject.pure_id()) {
                outboxes.push(Outbox::for_signer(db.clone(), agent));
            }
        }
        outboxes
    }

    /// Whether any signer on this device has a queued entry. A queue that
    /// cannot be read may still hold edits, so it counts as pending.
    pub fn any_pending(db: &Db) -> bool {
        Self::all_signers(db)
            .iter()
            .any(|outbox| outbox.has_entries().unwrap_or(true))
    }

    /// Where the server of each drive of this account is recorded.
    fn route_prefix(db: &Db) -> AtomicResult<String> {
        let agent = db.get_default_agent()?.subject.pure_id();
        Ok(format!("outbox-server:{agent}\0"))
    }

    /// The server of `drive`, and whether it was chosen rather than found.
    fn route(db: &Db, drive: &str) -> AtomicResult<Option<(String, bool)>> {
        let key = Self::route_prefix(db)? + &pure(drive);
        let Some(value) = db.kv.get(Tree::PluginMeta, key.as_bytes())? else {
            return Ok(None);
        };
        let value = String::from_utf8(value).map_err(|_| "Invalid outbox server")?;
        let (origin, chosen) = match value.strip_prefix(FOUND) {
            Some(origin) => (origin, false),
            None => (value.as_str(), true),
        };
        Ok(Some((public_node_origin(origin).to_string(), chosen)))
    }

    /// The server this account's edits to `drive` go to, also while offline.
    /// Looked up for every send. A peer can still receive live updates of the
    /// drive, but its ACK does not replace the server's.
    pub fn drive_server(db: &Db, drive: &str) -> AtomicResult<Option<String>> {
        Ok(Self::route(db, drive)?.map(|(origin, _)| origin))
    }

    /// Whether `origin` may become the server of `drive`.
    ///
    /// Who may replace a drive's server: the person (switching to a server, or
    /// moving the whole drive to it) and the person's account, which knows
    /// where it hosts the drive. Those are `chosen`. A server the app merely
    /// found (a saved guess, the public directory, a drive that happens to be
    /// on the connected server) fills in a missing one or corrects an earlier
    /// find, and never replaces a chosen one.
    pub fn may_serve(db: &Db, drive: &str, origin: &str, chosen: bool) -> AtomicResult<bool> {
        let origin = public_node_origin(origin);
        Ok(chosen
            || Self::route(db, drive)?
                .is_none_or(|(current, was_chosen)| current == origin || !was_chosen))
    }

    /// Make `origin`, which was seen to serve `drive`, the server of that
    /// drive. `false` when it may not be ([`Self::may_serve`]). A server the
    /// drive did not have before is offered the edits the last one refused.
    pub async fn confirm_server(
        db: &Db,
        drive: &str,
        origin: &str,
        chosen: bool,
    ) -> AtomicResult<bool> {
        let origin = public_node_origin(origin);
        let key = Self::route_prefix(db)? + &pure(drive);
        let guard = db.subject_locks.lock(&key).await;
        if !Self::may_serve(db, drive, origin, chosen)? {
            return Ok(false);
        }
        let before = Self::route(db, drive)?;
        let chosen = chosen || before.as_ref().is_some_and(|(_, chosen)| *chosen);
        let value = format!("{}{origin}", if chosen { "" } else { FOUND });
        db.kv
            .insert(Tree::PluginMeta, key.as_bytes(), value.as_bytes())?;
        super::ws_apply::forget_found(db, drive)?;
        db.flush()?;
        drop(guard);
        if before.is_none_or(|(server, _)| server != origin) {
            Self::retry_refused(db, &pure(drive)).await?;
        }
        Ok(true)
    }

    /// Forget the refusals of the edits of `drive`. Each entry is read again
    /// under its subject's lock, because an edit or a drain may be changing it.
    /// Call it after the new server is stored: a drain that still talks to the
    /// old one then records nothing any more.
    async fn retry_refused(db: &Db, drive: &str) -> AtomicResult<()> {
        Self::retry_where(db, drive, false, |entry| entry.failures > 0)
            .await
            .map(|_| ())
    }

    /// A sync of `drive` with whoever refused its edits has finished, which may
    /// have brought a parent that was not there. Edits parked for that are
    /// tried once more; one that is refused again waits for the next edit.
    /// Returns how many there are.
    pub async fn retry_missing_parent(db: &Db, drive: &str) -> AtomicResult<usize> {
        Self::retry_where(db, &pure(drive), true, |entry| {
            entry.blocked && !entry.retried && entry.last_code == Some(error_code::MISSING_PARENT)
        })
        .await
    }

    async fn retry_where(
        db: &Db,
        drive: &str,
        retried: bool,
        wanted: impl Fn(&OutboxEntry) -> bool,
    ) -> AtomicResult<usize> {
        let mut count = 0;
        for queue in Self::all_signers(db) {
            for entry in queue.entries()? {
                if !wanted(&entry) || entry.owner(db).await.as_deref() != Some(drive) {
                    continue;
                }
                let _guard = db.subject_locks.lock(&entry.subject).await;
                if let Some(mut current) = queue.get(&entry.subject)?.filter(&wanted) {
                    current.blocked = false;
                    current.failures = 0;
                    current.last_error = None;
                    current.last_code = None;
                    current.retried = retried;
                    queue.put(&current)?;
                    count += 1;
                }
            }
        }
        Ok(count)
    }

    /// The drives of this account whose server is `origin`.
    pub fn drives_on(db: &Db, origin: &str) -> AtomicResult<BTreeSet<String>> {
        let prefix = Self::route_prefix(db)?;
        let origin = public_node_origin(origin);
        let mut drives = BTreeSet::new();
        for row in db.kv.scan_prefix(Tree::PluginMeta, prefix.as_bytes()) {
            let (key, value) = row?;
            let server = String::from_utf8_lossy(&value);
            if public_node_origin(server.strip_prefix(FOUND).unwrap_or(&server)) == origin {
                drives.insert(String::from_utf8_lossy(&key[prefix.len()..]).into_owned());
            }
        }
        Ok(drives)
    }

    /// The person removed `origin`: nothing waits for it any longer.
    pub fn forget_server(db: &Db, origin: &str) -> AtomicResult<()> {
        let prefix = Self::route_prefix(db)?;
        for drive in Self::drives_on(db, origin)? {
            db.kv
                .remove(Tree::PluginMeta, format!("{prefix}{drive}").as_bytes())?;
        }
        db.flush()
    }

    /// Every queued entry on this device, with the drive it belongs to and the
    /// server of that drive.
    async fn routed_entries(
        db: &Db,
    ) -> AtomicResult<Vec<(OutboxEntry, Option<String>, Option<String>)>> {
        let mut entries = Vec::new();
        for outbox in Self::all_signers(db) {
            for entry in outbox.entries()? {
                let drive = entry.owner(db).await;
                let server = match &drive {
                    Some(drive) => Self::drive_server(db, drive)?,
                    None => None,
                };
                entries.push((entry, drive, server));
            }
        }
        Ok(entries)
    }

    /// The drives with queued edits.
    pub async fn pending_drives(db: &Db) -> AtomicResult<BTreeSet<String>> {
        let entries = Self::routed_entries(db).await?;
        Ok(entries.into_iter().filter_map(|(_, d, _)| d).collect())
    }

    /// What to ask a server about to find the drive of an edit that has no
    /// server yet: the drive, or the resource itself where that is all this
    /// account may read (an invitation to one document).
    pub async fn without_server(db: &Db) -> AtomicResult<BTreeSet<String>> {
        let entries = Self::routed_entries(db).await?;
        let roots = entries.into_iter().filter_map(|entry| match entry {
            (_, _, Some(_)) => None,
            (_, Some(drive), _) if holds_drive(db, &drive) => Some(drive),
            (entry, ..) => (!entry.destroy).then_some(entry.subject),
        });
        Ok(roots.collect())
    }

    /// Why queued edits do not go out, in words for the person, while the
    /// server in use is `origin`. `None` when everything can be sent as soon
    /// as there is a connection.
    pub async fn undelivered(db: &Db, origin: Option<&str>) -> AtomicResult<Option<String>> {
        let origin = origin.map(public_node_origin);
        let mut reasons: BTreeMap<String, usize> = BTreeMap::new();
        for (entry, drive, server) in Self::routed_entries(db).await? {
            let reason = match (drive, server, origin) {
                _ if entry.blocked => format!(
                    "refused: {}",
                    entry.last_error.as_deref().unwrap_or("no reason given")
                ),
                (None, ..) => "not sent: this device does not know for which drive".into(),
                (_, Some(server), _) if Some(server.as_str()) != origin => {
                    format!("waiting for {server}. Switch to that server to send your changes")
                }
                (_, None, Some(origin)) => format!(
                    "only on this device: {origin} does not have that drive. \
                     Open the drive and use \u{201c}Sync drive here\u{201d}"
                ),
                _ => continue,
            };
            *reasons.entry(reason).or_default() += 1;
        }
        Ok(reasons
            .into_iter()
            .max_by_key(|(_, count)| *count)
            .map(|(reason, count)| match count {
                1 => format!("1 change is {reason}."),
                _ => format!("{count} changes are {reason}."),
            }))
    }

    /// When a connection to `origin` that serves `drives` should try again:
    /// the moment the first deferred entry it can send becomes eligible. A
    /// parked entry needs a fresh edit, so it never starts a timer.
    pub async fn retry_delay(
        db: &Db,
        drives: impl IntoIterator<Item = impl AsRef<str>>,
        origin: Option<&str>,
    ) -> AtomicResult<Option<std::time::Duration>> {
        let origin = origin.map(public_node_origin);
        let drives: HashSet<String> = drives.into_iter().map(|d| pure(d.as_ref())).collect();
        let mut next: Option<i64> = None;
        for (entry, drive, server) in Self::routed_entries(db).await? {
            let (Some(at), Some(drive)) = (entry.ready_at(), drive) else {
                continue;
            };
            if drives.contains(&drive) && server.as_deref() == origin {
                next = Some(next.map_or(at, |old| old.min(at)));
            }
        }
        Ok(next.map(delay_until))
    }

    /// [`Self::retry_delay`] for every entry that `transport` permits, in
    /// whichever drive: what [`Self::drain_drives`] would send over it. An
    /// entry it does not permit starts no timer.
    pub async fn retry_delay_over<T: CommitTransport>(
        db: &Db,
        transport: &mut T,
    ) -> AtomicResult<Option<std::time::Duration>> {
        let mut next: Option<i64> = None;
        for (entry, drive, server) in Self::routed_entries(db).await? {
            let (Some(at), Some(drive)) = (entry.ready_at(), drive) else {
                continue;
            };
            if server.as_deref() == transport.server_origin()
                && next.is_none_or(|old| at < old)
                && transport.permits(db, &drive, &entry).await
            {
                next = Some(at);
            }
        }
        Ok(next.map(delay_until))
    }

    /// Deliver the queued writes of `drives` for every signer on this device,
    /// the node's agent first. Attempts each entry that is neither blocked nor
    /// backing off, in dependency order, one subject at a time. An empty set
    /// sends nothing; writes of other drives stay untouched.
    ///
    /// Never returns `Err` for a refused commit; those become entry state.
    /// `Err` means the store or the transport itself failed and the pass
    /// stopped.
    pub async fn drain_drives<T: CommitTransport>(
        db: &Db,
        transport: &mut T,
        drives: impl IntoIterator<Item = impl AsRef<str>>,
    ) -> AtomicResult<DrainReport> {
        let drives: HashSet<String> = drives.into_iter().map(|d| pure(d.as_ref())).collect();
        // A sign-in change during a POST must not move its acknowledgement
        // (or the next signature) to another account's queue.
        let db = db.with_own_agent(Some(db.get_default_agent()?));
        let now = crate::utils::now();
        let mut report = DrainReport::default();
        for queue in Self::all_signers(&db) {
            let mut candidates = Vec::new();
            let mut parents = HashMap::new();
            // Most queues are empty or waiting. Do not build a list for them.
            for entry in queue.iter_entries()? {
                let entry = entry?;
                if entry.ready_at().is_none_or(|at| at > now) {
                    continue;
                }
                let Some(drive) = entry.owner(&db).await.filter(|d| drives.contains(d)) else {
                    continue;
                };
                let tier = queue.tier(&entry.subject, &mut parents);
                candidates.push((tier, entry, drive));
            }
            drop(parents);
            candidates.sort_by_key(|(tier, entry, _)| (*tier, entry.enqueued_at));

            for (_, entry, drive) in candidates {
                if !transport.permits(&db, &drive, &entry).await {
                    continue;
                }
                match queue.drain_subject(entry, &drive, transport).await? {
                    SubjectOutcome::Sent(n) => report.sent += n,
                    SubjectOutcome::Deferred => report.deferred += 1,
                    SubjectOutcome::Blocked => report.blocked += 1,
                    SubjectOutcome::Dropped => report.dropped += 1,
                }
            }
            report.remaining += queue.pending_subjects()?.len();
        }
        Ok(report)
    }

    fn agent_prefix(&self) -> AtomicResult<Vec<u8>> {
        let agent = self.signer()?;
        Ok(agent_prefix(&agent.subject.pure_id()))
    }

    fn key(&self, subject: &str) -> AtomicResult<Vec<u8>> {
        let mut key = self.agent_prefix()?;
        key.extend_from_slice(pure(subject).as_bytes());
        Ok(key)
    }

    fn get(&self, subject: &str) -> AtomicResult<Option<OutboxEntry>> {
        let key = self.key(subject)?;
        Ok(self
            .db
            .kv
            .get(Tree::Outbox, &key)?
            .and_then(|bytes| serde_json::from_slice(&bytes).ok()))
    }

    fn insert(&self, entry: &OutboxEntry) -> AtomicResult<Operation> {
        Ok(Operation {
            tree: Tree::Outbox,
            method: Method::Insert,
            key: self.key(&entry.subject)?,
            val: Some(serde_json::to_vec(entry)?),
        })
    }

    /// `subject`, parked for a parent that is not there.
    #[cfg(all(test, any(feature = "ws", feature = "iroh")))]
    pub(crate) fn park_for_missing_parent(&self, subject: &str) {
        let mut entry = self.get(subject).unwrap().unwrap();
        entry.blocked = true;
        entry.failures = BLOCK_AFTER_FAILURES;
        entry.last_code = Some(error_code::MISSING_PARENT);
        self.put(&entry).unwrap();
    }

    #[cfg(all(test, feature = "ws"))]
    pub(crate) fn is_parked(&self, subject: &str) -> bool {
        self.get(subject)
            .unwrap()
            .is_some_and(|entry| entry.blocked)
    }

    fn put(&self, entry: &OutboxEntry) -> AtomicResult<()> {
        self.db.kv.apply_batch(&[self.insert(entry)?])
    }

    /// Forget a subject's entry, acknowledged or not.
    pub fn clear(&self, subject: &str) -> AtomicResult<()> {
        let key = self.key(subject)?;
        self.db.kv.apply_batch(&[Operation {
            tree: Tree::Outbox,
            method: Method::Delete,
            key,
            val: None,
        }])
    }

    /// Only decodable Rust entries participate in scheduling and delivery.
    /// The browser also stores opaque rows under this prefix. A row the
    /// database cannot read is an error, never an empty queue.
    fn iter_entries(
        &self,
    ) -> AtomicResult<impl Iterator<Item = AtomicResult<OutboxEntry>> + use<>> {
        let prefix = self.agent_prefix()?;
        Ok(self
            .db
            .kv
            .scan_prefix_lazy(Tree::Outbox, &prefix)
            .filter_map(|row| match row {
                Ok((_, value)) => serde_json::from_slice(&value).ok().map(Ok),
                Err(e) => Some(Err(e)),
            }))
    }

    fn has_entries(&self) -> AtomicResult<bool> {
        Ok(self.iter_entries()?.next().transpose()?.is_some())
    }

    /// Every entry of this signer, oldest first.
    pub fn entries(&self) -> AtomicResult<Vec<OutboxEntry>> {
        let mut entries = self.iter_entries()?.collect::<AtomicResult<Vec<_>>>()?;
        entries.sort_by_key(|e| e.enqueued_at);
        Ok(entries)
    }

    /// Subjects with an entry, blocked ones included. A bulk reconcile must
    /// not push these: the drain is their only writer.
    pub fn pending_subjects(&self) -> AtomicResult<HashSet<String>> {
        self.iter_entries()?.map(|e| Ok(e?.subject)).collect()
    }

    pub fn has_pending(&self, subject: &str) -> bool {
        self.get(subject).ok().flatten().is_some()
    }

    /// Record a commit this device just applied locally, signed by this
    /// outbox's signer (the default agent unless made by
    /// [`Outbox::for_signer`]). Commits by anyone else (a peer's, a hub's, or
    /// another signer's) are ignored: they are not this queue's to deliver.
    ///
    /// A genesis or destroy keeps its signed envelope to send verbatim; any
    /// other commit only moves the dirty bit, and the drain re-exports the
    /// accumulated delta. A fresh edit re-arms a blocked entry. Production
    /// writes queue in the same batch through `Db::for_local_write`.
    #[cfg(test)]
    pub(crate) async fn mark_dirty(&self, response: &CommitResponse) -> AtomicResult<bool> {
        let queue = Self::for_signer(self.db.clone(), self.signer()?);
        let _guard = self
            .db
            .subject_locks
            .lock(&response.commit.subject.pure_id())
            .await;
        let Some(op) = queue.dirty_operation(response).await? else {
            return Ok(false);
        };
        self.db.kv.apply_batch(&[op])?;
        Ok(true)
    }

    /// The caller pins the signer and holds the subject lock until the batch lands.
    pub(crate) async fn dirty_operation(
        &self,
        response: &CommitResponse,
    ) -> AtomicResult<Option<Operation>> {
        let commit = &response.commit;
        if commit.signer.pure_id() != self.signer()?.subject.pure_id() || commit.signature.is_none()
        {
            return Ok(None);
        }
        let subject = commit.subject.pure_id();
        let now = crate::utils::now();
        let is_genesis = commit.is_genesis == Some(true);
        let is_destroy = commit.destroy == Some(true);

        let mut entry = self.get(&subject)?.unwrap_or_else(|| OutboxEntry {
            subject: subject.clone(),
            drive: None,
            enqueued_at: now,
            generation: 0,
            // The hub holds everything before this commit's ops.
            base_version: commit
                .loro_update
                .as_deref()
                .and_then(|u| AtomicLoroDoc::update_range(u).ok())
                .map(|(start, _)| start.encode()),
            envelope_json: None,
            destroy: false,
            failures: 0,
            last_attempt_at: None,
            last_error: None,
            last_code: None,
            retried: false,
            blocked: false,
        });

        let resource = response
            .resource_new
            .as_ref()
            .or(response.resource_old.as_ref());
        let recorded = entry.drive.take();
        entry.drive = match resource {
            Some(resource) if is_destroy || resource.get_drive().is_some() => Some(pure(
                &super::ws_apply::owning_drive(&self.db, resource).await,
            )),
            None if is_destroy => recorded,
            // Found when it is sent: an ancestor may still arrive.
            _ => None,
        };
        if is_genesis || is_destroy {
            let json = crate::client::commit_to_wire_json(commit, &self.db).await?;
            entry.envelope_json = Some(json);
            entry.destroy = is_destroy;
            if is_genesis {
                // The genesis envelope carries its own ops; the delta the
                // drain signs afterwards starts where they end.
                entry.base_version = commit
                    .loro_update
                    .as_deref()
                    .and_then(|u| AtomicLoroDoc::update_range(u).ok())
                    .map(|(_, end)| end.encode());
            }
        }

        entry.generation = entry.generation.wrapping_add(1);
        entry.blocked = false;
        entry.failures = 0;
        entry.last_error = None;
        entry.last_code = None;
        entry.retried = false;
        self.insert(&entry).map(Some)
    }

    /// Ordering tier: agents first (a child's rights walk needs its signer),
    /// then drive roots, then everything else by depth, so a child's genesis
    /// never reaches the hub before its parent's.
    fn tier(&self, subject: &str, parents: &mut HashMap<String, Option<String>>) -> (u8, u32) {
        if crate::identifiers::is_agent_id(subject) {
            return (0, 0);
        }
        let mut depth = 0u32;
        let mut current = pure(subject);
        while depth < 20 {
            // Cache edges, not depths: a cycle still stops at the original
            // per-subject limit. Ordering needs only the materialized parent.
            let parent = parents.entry(current.clone()).or_insert_with(|| {
                let resource = self
                    .db
                    .get_resource_shallow(&current.as_str().into())
                    .ok()?;
                Some(pure(&resource.get(crate::urls::PARENT).ok()?.to_string()))
            });
            let Some(parent) = parent else {
                break;
            };
            if *parent == current {
                break;
            }
            depth += 1;
            current.clone_from(parent);
        }
        if depth == 0 {
            // No parent chain: a drive root (or an orphan, which also has
            // nothing to wait for).
            return (1, 0);
        }
        (2, depth)
    }

    async fn drain_subject<T: CommitTransport>(
        &self,
        mut entry: OutboxEntry,
        drive: &str,
        transport: &mut T,
    ) -> AtomicResult<SubjectOutcome> {
        let subject = entry.subject.clone();
        let mut sent = 0;
        let mut guard = self.db.subject_locks.lock(&subject).await;
        if self.get(&subject)?.as_ref() != Some(&entry) {
            return Ok(SubjectOutcome::Deferred);
        }

        // Send a pre-signed envelope first, then any edits since genesis.
        // Capture the dirty entry and snapshot under the same lock as
        // apply_commit. Release it for the network round trip.
        loop {
            if Self::drive_server(&self.db, drive)?.as_deref() != server_of(transport) {
                return Ok(SubjectOutcome::Sent(sent));
            }
            let (json, exported) = if let Some(json) = &entry.envelope_json {
                (json.clone(), None)
            } else if let Some((json, version)) = self.export_delta(&entry).await? {
                (json, Some(version))
            } else {
                self.clear(&subject)?;
                return Ok(SubjectOutcome::Sent(sent));
            };

            drop(guard);
            let result = transport.post_commit(&json).await;
            guard = self.db.subject_locks.lock(&subject).await;
            // A transfer can complete while a previous recipient is replying.
            if Self::drive_server(&self.db, drive)?.as_deref() != server_of(transport) {
                return Ok(SubjectOutcome::Sent(sent));
            }
            if result.is_ok() {
                sent += 1;
            }
            let Some(mut current) = self.get(&subject)? else {
                return Ok(SubjectOutcome::Sent(sent));
            };
            if current != entry {
                // A fresh edit can still benefit from this ACK. Never
                // overwrite a replacement envelope or park a newer edit.
                if result.is_ok()
                    && current.generation > entry.generation
                    && current.drive == entry.drive
                    && current.envelope_json == entry.envelope_json
                    && current.base_version == entry.base_version
                    && !entry.destroy
                {
                    current.envelope_json = None;
                    if let Some(version) = exported {
                        current.base_version = Some(version);
                    }
                    self.put(&current)?;
                }
                return Ok(SubjectOutcome::Sent(sent));
            }

            match result {
                Ok(_) if entry.envelope_json.is_some() && !entry.destroy => {
                    entry.envelope_json = None;
                    entry.failures = 0;
                    entry.last_error = None;
                    entry.last_code = None;
                    self.put(&entry)?;
                }
                Err(refused) if !(entry.destroy && refused.code == error_code::DESTROY_SETTLED) => {
                    // A missing dependency needs the full snapshot next time.
                    if exported.is_some() && refused.code == error_code::PENDING_DEPS {
                        entry.base_version = None;
                    }
                    return self.record_refusal(entry, refused);
                }
                _ => {
                    self.clear(&subject)?;
                    return Ok(SubjectOutcome::Sent(sent));
                }
            }
        }
    }

    async fn export_delta(&self, entry: &OutboxEntry) -> AtomicResult<Option<(String, Vec<u8>)>> {
        let subject = &entry.subject;
        let Some(snapshot) = self.db.kv.get(Tree::LoroSnapshots, subject.as_bytes())? else {
            return Ok(None);
        };
        let doc = AtomicLoroDoc::from_snapshot(&snapshot)?;
        let export_vv = doc.oplog_vv();
        let delta = match entry.base_version.as_deref() {
            Some(bytes) => {
                let base = loro::VersionVector::decode(bytes)
                    .map_err(|e| format!("outbox base version undecodable: {e}"))?;
                doc.export_updates_since(&base)
            }
            None => doc.export_all_updates(),
        };
        if delta.is_empty() {
            return Ok(None);
        }

        let agent = self.signer()?;
        let resource = self.db.get_resource(&subject.as_str().into()).await?;
        let mut builder = CommitBuilder::new(resource.get_subject().clone());
        builder.set_loro_update(delta);
        let commit = builder.sign(&agent, &self.db, &resource).await?;
        let json = crate::client::commit_to_wire_json(&commit, &self.db).await?;

        Ok(Some((json, export_vv.encode())))
    }

    fn record_refusal(
        &self,
        mut entry: OutboxEntry,
        refused: CommitRefused,
    ) -> AtomicResult<SubjectOutcome> {
        if refused.is_terminal() {
            tracing::warn!(
                "outbox: dropping {}: {refused}",
                &entry.subject[..entry.subject.len().min(30)]
            );
            self.clear(&entry.subject)?;
            return Ok(SubjectOutcome::Dropped);
        }
        entry.failures += 1;
        entry.last_attempt_at = Some(crate::utils::now());
        entry.last_error = Some(refused.message.clone());
        entry.last_code = Some(refused.code);
        if refused.is_blocking() && entry.failures >= BLOCK_AFTER_FAILURES {
            entry.blocked = true;
            self.put(&entry)?;
            tracing::warn!(
                "outbox: parked {} after {} refusals: {refused}",
                &entry.subject[..entry.subject.len().min(30)],
                entry.failures
            );
            return Ok(SubjectOutcome::Blocked);
        }
        self.put(&entry)?;
        Ok(SubjectOutcome::Deferred)
    }
}

/// [`Outbox::retry_missing_parent`], for a sync that is done whatever comes of
/// it. Returns how many edits can be sent again.
#[cfg(any(feature = "ws", feature = "iroh"))]
pub(crate) async fn retry_after_sync(db: &Db, drive: &str) -> usize {
    Outbox::retry_missing_parent(db, drive)
        .await
        .unwrap_or_else(|e| {
            tracing::warn!("outbox: edits of {drive} could not be tried again: {e}");
            0
        })
}

fn server_of(transport: &impl CommitTransport) -> Option<&str> {
    transport.server_origin().map(public_node_origin)
}

enum SubjectOutcome {
    Sent(usize),
    Deferred,
    Blocked,
    Dropped,
}

fn pure(subject: &str) -> String {
    crate::Subject::from_raw(subject, None).pure_id()
}

/// `{agent}\0`: the key prefix of every entry in `agent`'s outbox.
fn agent_prefix(agent: &str) -> Vec<u8> {
    let mut key = pure(agent).into_bytes();
    key.push(0);
    key
}

/// Subjects with a queued edit. One can belong to another account or an
/// app agent, so read the shared key format, including blocked entries and
/// opaque values.
#[cfg(feature = "ws")]
pub(crate) fn queued_subjects(db: &Db) -> AtomicResult<HashSet<Vec<u8>>> {
    let mut subjects = HashSet::new();
    for row in db.kv.scan_prefix(Tree::Outbox, &[]) {
        let (key, _) = row?;
        if let Some(subject) = key.split(|&byte| byte == 0).nth(1) {
            subjects.insert(subject.to_vec());
        }
    }
    Ok(subjects)
}

/// Rows another client keeps in [`Tree::Outbox`] under its own value format.
///
/// The browser tab runs its own drain (`browser/lib/src/local-outbox.ts`) and
/// only needs the table as durable storage: one opaque JSON value per dirty
/// subject, keyed `{agent}\0{subject}` like [`OutboxEntry`] rows so the
/// canonical-scheme rewrite and the per-agent split apply to it too. These
/// values do not parse as [`OutboxEntry`], so [`Outbox::entries`] skips them.
pub mod raw {
    use super::*;

    /// Every stored value of `agent`'s outbox, in key order.
    pub fn entries(db: &Db, agent: &str) -> AtomicResult<Vec<Vec<u8>>> {
        let prefix = agent_prefix(agent);
        db.kv
            .scan_prefix(Tree::Outbox, &prefix)
            .map(|row| row.map(|(_, value)| value))
            .collect()
    }

    /// Store `puts` (`(subject, value)`) and remove `deletes` for `agent`, in
    /// one batch.
    pub fn write(
        db: &Db,
        agent: &str,
        puts: &[(String, Vec<u8>)],
        deletes: &[String],
    ) -> AtomicResult<()> {
        let prefix = agent_prefix(agent);
        let key = |subject: &str| {
            let mut key = prefix.clone();
            key.extend_from_slice(pure(subject).as_bytes());
            key
        };
        let mut ops: Vec<Operation> = deletes
            .iter()
            .map(|subject| Operation {
                tree: Tree::Outbox,
                method: Method::Delete,
                key: key(subject),
                val: None,
            })
            .collect();
        ops.extend(puts.iter().map(|(subject, value)| Operation {
            tree: Tree::Outbox,
            method: Method::Insert,
            key: key(subject),
            val: Some(value.clone()),
        }));
        if ops.is_empty() {
            return Ok(());
        }
        db.kv.apply_batch(&ops)
    }
}

/// A request/response transport is a commit transport: send the frame,
/// read until the matching `COMMIT_OK` or `ERROR`. Other frames the
/// responder may send in between (an `UPDATE` echo) are skipped.
impl CommitTransport for crate::sync::transport::ChannelTransport {
    async fn post_commit(&mut self, commit_json: &str) -> Result<String, CommitRefused> {
        use crate::sync::protocol::{self, tag};
        use crate::sync::transport::AtomicTransport;

        let request_id = self.next_request_id();
        self.send(protocol::encode_commit(request_id, commit_json))
            .await
            .map_err(|e| CommitRefused {
                code: error_code::UNKNOWN,
                message: format!("transport: {e}"),
            })?;
        loop {
            let frame = match self.recv().await {
                Ok(Some(frame)) => frame,
                Ok(None) => {
                    return Err(CommitRefused {
                        code: error_code::UNKNOWN,
                        message: "transport closed before COMMIT_OK".into(),
                    })
                }
                Err(e) => {
                    return Err(CommitRefused {
                        code: error_code::UNKNOWN,
                        message: format!("transport: {e}"),
                    })
                }
            };
            match frame.first() {
                Some(&tag::COMMIT_OK) => {
                    if let Some(ok) = protocol::decode_commit_ok(&frame[1..]) {
                        if ok.request_id == request_id {
                            return Ok(ok.commit_id);
                        }
                    }
                }
                Some(&tag::ERROR) => {
                    if let Some(err) = protocol::decode_error(&frame[1..]) {
                        if err.request_id == request_id {
                            return Err(CommitRefused {
                                code: err.code,
                                message: err.message,
                            });
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(all(test, feature = "db"))]
mod tests {
    use super::*;
    use crate::sync::session::SyncSession;
    use crate::sync::transport::ChannelTransport;
    use crate::{commit::CommitOpts, runtime::AtomicNode, urls, Commit, Resource, Value};

    /// Drain and schedule for the active drive, over a transport that names
    /// no server.
    async fn drain<T: CommitTransport>(db: &Db, transport: &mut T) -> AtomicResult<DrainReport> {
        Outbox::drain_drives(db, transport, db.get_active_drive()).await
    }

    async fn retry_delay(db: &Db) -> Option<std::time::Duration> {
        Outbox::retry_delay(db, db.get_active_drive(), None)
            .await
            .unwrap()
    }

    /// A hub that already holds the device's agent and drive, as it does
    /// once the drive was synced there once.
    async fn hub_for(device: &Db, drive: &str) -> Db {
        let hub = Db::init_temp(&format!("outbox_hub_{}", crate::utils::random_string(6)))
            .await
            .unwrap();
        hub.setup("Hub").await.unwrap();
        let agent = device.get_default_agent().unwrap();
        let agent_resource = device.get_resource(&agent.subject).await.unwrap();
        hub.add_resource_opts(&agent_resource, false, true, true)
            .await
            .unwrap();
        let drive_resource = device.get_resource(&drive.into()).await.unwrap();
        hub.add_resource_opts(&drive_resource, false, true, true)
            .await
            .unwrap();
        hub
    }

    /// Serve `hub` on one end of an in-process pipe; the other end is the
    /// device's transport.
    fn serve(hub: Db) -> ChannelTransport {
        let (device_end, mut hub_end) = ChannelTransport::pair();
        tokio::spawn(async move {
            let mut session = SyncSession::new(hub);
            let _ = session.serve(&mut hub_end).await;
        });
        device_end
    }

    async fn create_and_edit(device: &Db, drive: &str) -> (String, CommitResponse) {
        let subject = device
            .create_resource(urls::FOLDER, drive, "note", None)
            .await
            .unwrap();
        let mut resource = device.get_resource(&subject.as_str().into()).await.unwrap();
        resource
            .set(
                urls::NAME.into(),
                Value::String("edited offline".into()),
                device,
            )
            .await
            .unwrap();
        let response = resource.save_locally(device).await.unwrap();
        (subject, response)
    }

    /// `create_resource` and `save_locally` are the local write paths; the
    /// binding records each with `mark_dirty`.
    async fn record_all(outbox: &Outbox, device: &Db, subject: &str) {
        for envelope in crate::envelopes::envelopes(device, subject) {
            let commit = crate::commit::Commit::from_json_ad(&envelope.json).unwrap();
            let response = CommitResponse {
                commit,
                commit_resource: Resource::new("x".into()),
                resource_new: None,
                resource_old: None,
                add_atoms: vec![],
                remove_atoms: vec![],
                changed_props: Default::default(),
                source_id: None,
                broadcast_update: None,
                vv_before: None,
            };
            outbox.mark_dirty(&response).await.unwrap();
        }
    }

    #[tokio::test]
    async fn offline_create_and_edit_reach_the_hub_in_one_pass() {
        let device = Db::init_temp("outbox_device_create").await.unwrap();
        device.set_envelope_retention(crate::envelopes::EnvelopeRetention::All);
        let (_agent, drive) = device.setup("Alice").await.unwrap();
        let hub = hub_for(&device, &drive).await;

        let outbox = Outbox::new(device.clone());
        let (subject, edit) = create_and_edit(&device, &drive).await;
        // The genesis went through create_resource, the edit through
        // save_locally; both are the binding's job to record.
        record_all(&outbox, &device, &subject).await;
        assert!(outbox.mark_dirty(&edit).await.unwrap());
        let entry = outbox.get(&subject).unwrap().expect("entry");
        assert!(entry.envelope_json.is_some(), "genesis kept verbatim");
        assert!(entry.base_version.is_some());
        assert!(outbox.has_pending(&subject));

        let mut transport = serve(hub.clone());
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.sent, 2, "genesis then one delta: {report:?}");
        assert_eq!(report.remaining, 0, "{report:?}");
        assert!(!outbox.has_pending(&subject));

        let on_hub = hub.get_resource(&subject.as_str().into()).await.unwrap();
        assert_eq!(
            on_hub.get(urls::NAME).unwrap().to_string(),
            "edited offline",
            "the delta signed at drain time carried the offline edit"
        );
    }

    #[tokio::test]
    async fn entries_survive_a_reopen() {
        let dir = std::env::temp_dir().join(format!(
            "atomic-outbox-reopen-{}-{}",
            std::process::id(),
            crate::utils::random_string(6)
        ));
        let uploads = dir.join("uploads");
        std::fs::create_dir_all(&uploads).unwrap();
        let device = crate::db::test::open_test_store(&dir).await;
        let agent = device.create_agent(None).await.unwrap();
        device.set_default_agent(agent.clone());
        device.populate().await.unwrap();
        let drive = device.create_drive("Offline").await.unwrap();
        let mut builder = CommitBuilder::new("placeholder".into());
        builder.set(urls::NAME.into(), Value::String("offline".into()));
        builder.set(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()));
        let genesis = Commit::create_did(builder, &agent, &device).await.unwrap();
        let subject = genesis.subject.clone();
        let wire = crate::client::commit_to_wire_json(&genesis, &device)
            .await
            .unwrap();
        let node = AtomicNode::from_db(device);
        let opts = CommitOpts {
            validate_signature: true,
            update_index: true,
            ..CommitOpts::no_validations_no_index()
        };
        node.apply_local_commit(genesis, &opts).await.unwrap();
        let origin = "https://my-server.example";
        assert!(Outbox::confirm_server(node.db(), &drive, origin, false)
            .await
            .unwrap());
        drop(node);

        let reopened = crate::db::test::open_test_store(&dir).await;
        reopened.set_default_agent(agent);
        assert!(reopened.get_resource(&subject).await.is_ok());
        assert_eq!(
            Outbox::drive_server(&reopened, &drive).unwrap().as_deref(),
            Some(origin)
        );
        let entries = Outbox::new(reopened).entries().unwrap();
        assert_eq!(entries[0].drive, Some(pure(&drive)));
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].subject, subject.pure_id());
        assert_eq!(entries[0].envelope_json.as_deref(), Some(wire.as_str()));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn outboxes_are_scoped_to_the_signing_agent() {
        let device = Db::init_temp("outbox_scope").await.unwrap();
        let (alice, drive) = device.setup("Alice").await.unwrap();
        let (_subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        assert_eq!(outbox.entries().unwrap().len(), 1);

        let bob = device.create_agent(Some("Bob")).await.unwrap();
        device.set_default_agent(bob);
        assert!(
            outbox.entries().unwrap().is_empty(),
            "Bob must not see Alice's queue"
        );
        assert!(
            !outbox.mark_dirty(&edit).await.unwrap(),
            "a commit signed by someone else is not Bob's to deliver"
        );
        device.set_default_agent(alice);
        assert_eq!(outbox.entries().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_late_ack_cannot_erase_a_destroy_or_touch_another_account() {
        struct DuringPost {
            node: AtomicNode,
            destroy: Commit,
            bob: Agent,
        }
        impl CommitTransport for DuringPost {
            async fn post_commit(&mut self, _: &str) -> Result<String, CommitRefused> {
                self.node
                    .apply_local_commit(
                        self.destroy.clone(),
                        &CommitOpts::no_validations_no_index(),
                    )
                    .await
                    .unwrap();
                self.node.set_agent(self.bob.clone());
                Ok("acked".into())
            }
        }

        let device = Db::init_temp("outbox_late_ack").await.unwrap();
        let (alice, drive) = device.setup("Alice").await.unwrap();
        let bob = device.create_agent(Some("Bob")).await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let queue = Outbox::new(device.clone());
        queue.mark_dirty(&edit).await.unwrap();
        let other = Outbox::for_signer(device.clone(), bob.clone());
        let original = queue.get(&subject).unwrap().unwrap();
        other.put(&original).unwrap();

        let resource = device.get_resource(&subject.as_str().into()).await.unwrap();
        let mut builder = CommitBuilder::new(resource.get_subject().clone());
        builder.destroy(true);
        let destroy = builder.sign(&alice, &device, &resource).await.unwrap();
        let mut transport = DuringPost {
            node: AtomicNode::from_db(device.clone()),
            destroy,
            bob,
        };
        drain(&device, &mut transport).await.unwrap();
        assert_eq!(other.get(&subject).unwrap(), Some(original));
        let pending = Outbox::for_signer(device, alice)
            .get(&subject)
            .unwrap()
            .unwrap();
        assert!(pending.destroy && pending.envelope_json.is_some());
    }

    struct Refusing(CommitRefused);
    impl CommitTransport for Refusing {
        async fn post_commit(&mut self, _: &str) -> Result<String, CommitRefused> {
            Err(self.0.clone())
        }
    }

    /// The codes and dispositions every client shares, with the TypeScript
    /// outbox (`browser/lib/src/local-outbox.test.ts` reads the same file).
    fn fixture() -> Vec<serde_json::Value> {
        let raw = include_str!("../../tests/fixtures/commit-refusals.json");
        serde_json::from_str::<serde_json::Value>(raw).unwrap()["codes"]
            .as_array()
            .unwrap()
            .clone()
    }

    #[test]
    fn dispositions_match_the_shared_fixture() {
        for row in fixture() {
            let code = row["code"].as_u64().unwrap() as u16;
            let refused = CommitRefused {
                code,
                message: "wording is irrelevant".into(),
            };
            let got = match (refused.is_terminal(), refused.is_blocking()) {
                (true, false) => "drop",
                (false, true) => "park",
                (false, false) => "retry",
                (true, true) => "both",
            };
            assert_eq!(got, row["disposition"], "{row}");
        }
    }

    /// A new `error_code` constant without a fixture row fails here, so a code
    /// cannot be added to Rust alone.
    #[test]
    fn every_error_code_has_a_fixture_row() {
        let source = include_str!("protocol.rs");
        let block = &source[source.find("pub mod error_code {").unwrap()..];
        let block = &block[..block.find("\n}\n").unwrap()];
        let mut declared = vec![];
        for line in block.lines() {
            if let Some(rest) = line.trim().strip_prefix("pub const ") {
                let (name, value) = rest.split_once(": u16 = ").unwrap();
                declared.push((
                    name.to_string(),
                    value.trim_end_matches(';').parse::<u64>().unwrap(),
                ));
            }
        }
        let rows: Vec<(String, u64)> = fixture()
            .iter()
            .map(|r| {
                (
                    r["name"].as_str().unwrap().to_string(),
                    r["code"].as_u64().unwrap(),
                )
            })
            .collect();
        assert_eq!(declared, rows);
    }

    #[tokio::test]
    async fn pending_deps_resends_a_snapshot_not_the_delta() {
        let device = Db::init_temp("outbox_pending_deps").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        assert!(outbox
            .get(&subject)
            .unwrap()
            .unwrap()
            .base_version
            .is_some());

        let mut transport = Refusing(CommitRefused {
            code: error_code::PENDING_DEPS,
            message: "depends on ops the server does not have".into(),
        });
        drain(&device, &mut transport).await.unwrap();
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert!(entry.base_version.is_none(), "{entry:?}");
        assert!(!entry.blocked);
    }

    #[tokio::test]
    async fn a_settled_destroy_is_acknowledged_by_its_refusal() {
        let device = Db::init_temp("outbox_settled_destroy").await.unwrap();
        device.set_active_drive("did:ad:drive").unwrap();
        let outbox = Outbox::new(device.clone());
        let subject = "did:ad:gone".to_string();
        outbox
            .put(&OutboxEntry {
                subject: subject.clone(),
                drive: device.get_active_drive(),
                enqueued_at: 0,
                generation: 1,
                base_version: None,
                envelope_json: Some("{}".into()),
                destroy: true,
                failures: 0,
                last_attempt_at: None,
                last_error: None,
                last_code: None,
                retried: false,
                blocked: false,
            })
            .unwrap();
        let mut transport = Refusing(CommitRefused {
            code: error_code::DESTROY_SETTLED,
            message: "has no such resource to destroy".into(),
        });
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.remaining, 0, "{report:?}");
        assert!(!outbox.has_pending(&subject));
    }

    #[test]
    fn causality_conflict_is_blocking_not_terminal() {
        let refusal = CommitRefused {
            code: error_code::CAUSALITY_CONFLICT,
            message: "stale".into(),
        };
        assert!(refusal.is_blocking());
        assert!(!refusal.is_terminal());
    }

    #[tokio::test]
    async fn unauthorized_backs_off_then_parks_and_a_fresh_edit_rearms() {
        let device = Db::init_temp("outbox_block").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();

        let mut transport = Refusing(CommitRefused {
            code: error_code::UNAUTHORIZED_WRITE,
            message: "No write right".into(),
        });
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.deferred, 1, "{report:?}");
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert_eq!(entry.failures, 1);
        assert!(!entry.blocked);
        assert_eq!(entry.last_error.as_deref(), Some("No write right"));

        // Within the backoff window the entry is not attempted again.
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.deferred, 0, "{report:?}");
        assert_eq!(outbox.get(&subject).unwrap().unwrap().failures, 1);
        assert!(retry_delay(&device).await.is_some());

        // Past enough failures a blocking refusal parks the entry.
        for _ in 1..BLOCK_AFTER_FAILURES {
            let mut e = outbox.get(&subject).unwrap().unwrap();
            e.last_attempt_at = Some(0);
            outbox.put(&e).unwrap();
            drain(&device, &mut transport).await.unwrap();
        }
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert!(entry.blocked, "{entry:?}");
        assert_eq!(entry.failures, BLOCK_AFTER_FAILURES);
        assert!(outbox.has_pending(&subject), "parked entries stay visible");
        assert_eq!(retry_delay(&device).await, None);

        // A fresh local edit re-arms it.
        outbox.mark_dirty(&edit).await.unwrap();
        let entry = outbox.get(&subject).unwrap().unwrap();
        assert!(!entry.blocked);
        assert_eq!(entry.failures, 0);
    }

    /// An edit parked for a parent that is not there is tried once more after a
    /// sync of its drive. Any other refusal is not.
    #[tokio::test]
    async fn a_missing_parent_is_tried_again_once_after_a_sync() {
        let device = Db::init_temp("outbox_missing_parent").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        let entry = || outbox.get(&subject).unwrap().unwrap();
        let park = async |code: u16| {
            let mut transport = Refusing(CommitRefused {
                code,
                message: "wording is irrelevant".into(),
            });
            for _ in 0..BLOCK_AFTER_FAILURES {
                let mut entry = outbox.get(&subject).unwrap().unwrap();
                assert!(!entry.blocked);
                entry.last_attempt_at = Some(0);
                outbox.put(&entry).unwrap();
                drain(&device, &mut transport).await.unwrap();
            }
            assert!(outbox.get(&subject).unwrap().unwrap().blocked);
        };
        let again = async |drive: &str| Outbox::retry_missing_parent(&device, drive).await;

        outbox.mark_dirty(&edit).await.unwrap();
        park(error_code::UNAUTHORIZED_WRITE).await;
        assert_eq!(again(&drive).await.unwrap(), 0);

        outbox.mark_dirty(&edit).await.unwrap();
        park(error_code::MISSING_PARENT).await;
        assert_eq!(again("did:ad:another").await.unwrap(), 0);
        assert!(entry().blocked);
        assert_eq!(again(&drive).await.unwrap(), 1);
        assert_eq!((entry().blocked, entry().failures), (false, 0));

        park(error_code::MISSING_PARENT).await;
        assert_eq!(again(&drive).await.unwrap(), 0);
        // Until the next edit.
        outbox.mark_dirty(&edit).await.unwrap();
        park(error_code::MISSING_PARENT).await;
        assert_eq!(again(&drive).await.unwrap(), 1);
        let report = drain(&device, &mut Recording::default()).await.unwrap();
        assert_eq!(report.remaining, 0, "{report:?}");
    }

    #[tokio::test]
    async fn terminal_refusal_drops_the_entry() {
        let device = Db::init_temp("outbox_terminal").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        let mut transport = Refusing(CommitRefused {
            code: error_code::GENESIS_COLLISION,
            message: "is_genesis: true, but the resource already exists".into(),
        });
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.dropped, 1, "{report:?}");
        assert!(!outbox.has_pending(&subject));
    }

    /// A genesis refused as older than a destroy is the same on every
    /// attempt: the entry is dropped and reported, never retried.
    #[tokio::test]
    async fn genesis_before_destroy_drops_the_entry() {
        let device = Db::init_temp("outbox_genesis_before_destroy")
            .await
            .unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let (subject, edit) = create_and_edit(&device, &drive).await;
        let outbox = Outbox::new(device.clone());
        outbox.mark_dirty(&edit).await.unwrap();
        let refused = CommitRefused {
            code: error_code::GENESIS_BEFORE_DESTROY,
            message: "wording is irrelevant".into(),
        };
        assert!(refused.is_terminal() && !refused.is_blocking());
        let report = drain(&device, &mut Refusing(refused)).await.unwrap();
        assert_eq!(report.dropped, 1, "{report:?}");
        assert!(!outbox.has_pending(&subject));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        assert_eq!(backoff_ms(0), 0);
        assert_eq!(backoff_ms(1), 1_000);
        assert_eq!(backoff_ms(2), 2_000);
        assert_eq!(backoff_ms(5), 16_000);
        assert_eq!(backoff_ms(6), 30_000);
        assert_eq!(backoff_ms(40), 30_000);
    }

    #[tokio::test]
    async fn drain_order_puts_parents_before_children() {
        let device = Db::init_temp("outbox_order").await.unwrap();
        let (_alice, drive) = device.setup("Alice").await.unwrap();
        let outbox = Outbox::new(device.clone());
        let folder = device
            .create_resource(urls::FOLDER, &drive, "folder", None)
            .await
            .unwrap();
        let child = device
            .create_resource(urls::FOLDER, &folder, "child", None)
            .await
            .unwrap();
        // Record the child first so enqueue order alone would be wrong.
        record_all(&outbox, &device, &child).await;
        record_all(&outbox, &device, &folder).await;
        let mut parents = HashMap::new();
        device.reset_fetch_counters();
        let tiers = (
            outbox.tier(&pure(&drive), &mut parents),
            outbox.tier(&pure(&folder), &mut parents),
            outbox.tier(&pure(&child), &mut parents),
        );
        assert!(tiers.0 < tiers.1 && tiers.1 < tiers.2, "{tiers:?}");
        assert_eq!(outbox.tier("did:ad:agent:x", &mut parents), (0, 0));
        assert_eq!(device.get_resource_call_count(), 0);
        assert_eq!(device.get_resource_shallow_call_count(), 3);
    }

    #[tokio::test]
    async fn scheduling_skips_opaque_rows_and_counts_blocked_entries() {
        let device = Db::init_temp("outbox_mixed_rows").await.unwrap();
        let agent = device.get_default_agent().unwrap().subject.to_string();
        let outbox = Outbox::new(device.clone());
        raw::write(
            &device,
            &agent,
            &[
                ("did:ad:a".into(), b"broken".to_vec()),
                ("did:ad:b".into(), br#"{"subject":"browser"}"#.to_vec()),
            ],
            &[],
        )
        .unwrap();
        assert!(!Outbox::any_pending(&device));
        assert_eq!(retry_delay(&device).await, None);

        for (subject, time) in [("did:ad:c", 2), ("did:ad:d", 1)] {
            let entry = serde_json::from_value(serde_json::json!({
                "subject": subject, "enqueued_at": time, "blocked": true
            }))
            .unwrap();
            outbox.put(&entry).unwrap();
        }
        assert!(Outbox::any_pending(&device));
        assert_eq!(retry_delay(&device).await, None);
        assert_eq!(outbox.pending_subjects().unwrap().len(), 2);
        let entries = outbox.entries().unwrap();
        assert_eq!(entries[0].subject, "did:ad:d");
        assert_eq!(entries[1].subject, "did:ad:c");
        let mut transport = Recording::default();
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.remaining, 2);
        assert!(transport.0.is_empty());
    }

    #[tokio::test]
    async fn cached_parent_edges_preserve_cycle_limits() {
        let outbox = Outbox::new(Db::init_temp("outbox_cycles").await.unwrap());
        let mut parents = HashMap::from([
            (pure("did:ad:a"), Some(pure("did:ad:b"))),
            (pure("did:ad:b"), Some(pure("did:ad:a"))),
            (pure("did:ad:root"), Some(pure("did:ad:root"))),
        ]);
        assert_eq!(outbox.tier("did:ad:a", &mut parents), (2, 20));
        assert_eq!(outbox.tier("did:ad:root", &mut parents), (1, 0));
    }

    #[tokio::test]
    #[ignore = "measures parent lookups for a large outbox"]
    async fn one_thousand_siblings_read_their_parent_once() {
        let device = Db::init_temp("outbox_siblings").await.unwrap();
        let outbox = Outbox::new(device.clone());
        let drive = device.create_drive("Drive").await.unwrap();
        let agent = device.get_default_agent().unwrap().subject.to_string();
        let mut puts = Vec::new();
        for index in 0..1000 {
            let subject = format!("did:ad:sibling{index}");
            let mut resource = Resource::new(subject.as_str().into());
            resource
                .set_unsafe(urls::PARENT.into(), Value::AtomicUrl(drive.as_str().into()))
                .unwrap();
            device
                .add_resource_opts(&resource, false, false, false)
                .await
                .unwrap();
            let entry = serde_json::json!({"subject": subject, "enqueued_at": index});
            puts.push((subject, serde_json::to_vec(&entry).unwrap()));
        }
        raw::write(&device, &agent, &puts, &[]).unwrap();
        device.reset_fetch_counters();
        let mut parents = HashMap::new();
        let mut decoded = 0;
        for entry in outbox.iter_entries().unwrap() {
            let entry = entry.unwrap();
            decoded += 1;
            assert_eq!(outbox.tier(&entry.subject, &mut parents), (2, 1));
        }
        assert_eq!(decoded, 1000);
        assert_eq!(device.get_resource_call_count(), 0);
        assert_eq!(device.get_resource_shallow_call_count(), 1001);
    }

    #[tokio::test]
    async fn raw_rows_are_scoped_per_agent_and_keyed_by_canonical_subject() {
        let device = Db::init_temp("outbox_raw").await.unwrap();
        let alice = "did:ad:agent:alice";
        let bob = "__anonymous__";
        raw::write(
            &device,
            alice,
            &[
                ("did:ad:one".into(), b"{\"subject\":\"one\"}".to_vec()),
                ("did:ad:two".into(), b"{\"subject\":\"two\"}".to_vec()),
            ],
            &[],
        )
        .unwrap();
        raw::write(&device, bob, &[("did:ad:one".into(), b"bob".to_vec())], &[]).unwrap();
        assert_eq!(raw::entries(&device, alice).unwrap().len(), 2);
        assert_eq!(raw::entries(&device, bob).unwrap(), vec![b"bob".to_vec()]);

        // Either spelling of a subject addresses the same row, so a delete
        // after the canonical-scheme rewrite still finds it.
        raw::write(&device, alice, &[], &["atomic:one".into()]).unwrap();
        assert_eq!(
            raw::entries(&device, alice).unwrap(),
            vec![b"{\"subject\":\"two\"}".to_vec()]
        );
        // Browser rows are not Rust entries: the Rust outbox skips them.
        assert!(Outbox::new(device.clone())
            .entries()
            .map(|e| e.is_empty())
            .unwrap_or(true));
    }

    /// A transport that keeps what it is sent and accepts it.
    #[derive(Default)]
    struct Recording(Vec<String>);
    impl CommitTransport for Recording {
        async fn post_commit(&mut self, json: &str) -> Result<String, CommitRefused> {
            self.0.push(json.to_string());
            Ok("did:ad:commit:recorded".into())
        }
    }

    /// A [`Recording`] that names its server.
    struct At(&'static str, Recording);
    impl CommitTransport for At {
        fn server_origin(&self) -> Option<&str> {
            Some(self.0)
        }
        async fn post_commit(&mut self, json: &str) -> Result<String, CommitRefused> {
            self.1.post_commit(json).await
        }
    }

    #[tokio::test]
    async fn delivery_is_drive_scoped_for_new_legacy_and_deleted_resources() {
        use crate::host::{create::create_resource_of_class, NoPush};

        let db = Db::init_temp("outbox_drive_scope").await.unwrap();
        let (alice, a) = db.setup("Alice").await.unwrap();
        let b = db.create_drive("Second").await.unwrap();
        let node = AtomicNode::from_db(db.clone());
        let queue = node.outbox();
        let first = create_resource_of_class(&node, &NoPush, &a, urls::FOLDER, "A")
            .await
            .unwrap();
        let second = create_resource_of_class(&node, &NoPush, &b, urls::FOLDER, "B")
            .await
            .unwrap();
        // Pre-upgrade entries do not record a drive. Recover it from the
        // locally stored subject, never from the currently selected drive.
        let mut legacy = queue.get(&second).unwrap().unwrap();
        legacy.drive = None;
        queue.put(&legacy).unwrap();

        let gone = db
            .create_resource(urls::FOLDER, &b, "gone", None)
            .await
            .unwrap();
        let old = db.get_resource(&gone.as_str().into()).await.unwrap();
        let mut builder = CommitBuilder::new(gone.as_str().into());
        builder.destroy(true);
        let destroy = builder.sign(&alice, &db, &old).await.unwrap();
        node.apply_local_commit(destroy, &crate::host::own_commit_opts())
            .await
            .unwrap();
        assert_eq!(queue.get(&gone).unwrap().unwrap().drive, Some(pure(&b)));

        db.set_active_drive(&a).unwrap();
        let mut hub_a = Recording::default();
        let report = drain(&db, &mut hub_a).await.unwrap();
        assert_eq!(report.remaining, 2);
        assert!(report.sent > 0);
        assert_eq!(retry_delay(&db).await, None);
        assert!(hub_a.0.iter().all(|json| json.contains(&first)));
        assert_eq!(queue.get(&second).unwrap().unwrap(), legacy);

        let mut hub_b = Recording::default();
        let alias = format!(
            "{}?drive=https://example.com",
            b.replace("did:ad:", "atomic:")
        );
        let report = Outbox::drain_drives(&db, &mut hub_b, [alias])
            .await
            .unwrap();
        assert_eq!(report.remaining, 0);
        assert!(hub_b.0.iter().any(|json| json.contains(&gone)));
        assert!(hub_b.0.iter().any(|json| json.contains(&second)));
        assert!(hub_b.0.iter().all(|json| !json.contains(&first)));
    }

    #[tokio::test]
    async fn a_found_server_never_replaces_a_chosen_one() {
        let db = Db::init_temp("outbox_who_replaces").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        let (a, b, c) = ("https://a.test", "https://b.test", "https://c.test");
        let server = |db: &Db| Outbox::drive_server(db, &drive).unwrap();
        let confirm = async |origin: &str, chosen| {
            Outbox::confirm_server(&db, &drive, origin, chosen)
                .await
                .unwrap()
        };

        assert!(confirm(a, false).await);
        assert!(confirm(b, false).await, "a find corrects an earlier find");
        assert!(confirm(c, true).await, "a choice replaces a find");
        assert!(!confirm(a, false).await);
        assert_eq!(server(&db).as_deref(), Some(c));
        assert!(confirm(c, false).await, "finding it again is no conflict");
        assert!(!confirm(a, false).await, "and does not undo the choice");
        assert!(confirm(b, true).await, "a new choice replaces the old one");
        assert_eq!(
            Outbox::drives_on(&db, b).unwrap(),
            BTreeSet::from([pure(&drive)])
        );
        assert!(Outbox::drives_on(&db, c).unwrap().is_empty());

        let bob = db.with_own_agent(Some(Agent::new(Some("Bob")).unwrap()));
        assert_eq!(server(&bob), None, "another account chose nothing");

        Outbox::forget_server(&db, b).unwrap();
        assert_eq!(server(&db), None);
        assert!(confirm(a, false).await);
    }

    /// A phone recorded this server under its old name, as chosen. Its new name
    /// is the same server: nothing moves, and the edits go out.
    #[tokio::test]
    async fn the_old_name_of_a_server_is_the_same_server() {
        let db = Db::init_temp("outbox_old_name").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        let old = "https://node1.atomicserver.eu";
        let new = "https://node1.atomic.place";
        let key = Outbox::route_prefix(&db).unwrap() + &pure(&drive);
        let store = |value: &str| {
            db.kv
                .insert(Tree::PluginMeta, key.as_bytes(), value.as_bytes())
                .unwrap()
        };
        let here = BTreeSet::from([pure(&drive)]);

        for stored in [old.to_string(), format!("{FOUND}{old}")] {
            store(&stored);
            assert_eq!(
                Outbox::drive_server(&db, &drive).unwrap().as_deref(),
                Some(new)
            );
            for origin in [old, new] {
                assert!(Outbox::may_serve(&db, &drive, origin, false).unwrap());
                assert_eq!(Outbox::drives_on(&db, origin).unwrap(), here);
                assert_eq!(Outbox::undelivered(&db, Some(origin)).await.unwrap(), None);
            }
        }

        // Sends over either name, as the drain compares the two.
        let queue = Outbox::new(db.clone());
        for connected in [old, new] {
            store(old);
            let edit = OutboxEntry {
                subject: "did:ad:edit".into(),
                drive: Some(pure(&drive)),
                enqueued_at: 0,
                generation: 1,
                base_version: None,
                envelope_json: Some("{}".into()),
                destroy: true,
                failures: 0,
                last_attempt_at: None,
                last_error: None,
                last_code: None,
                retried: false,
                blocked: false,
            };
            queue.put(&edit).unwrap();
            let mut server = At(connected, Recording::default());
            Outbox::drain_drives(&db, &mut server, [&drive])
                .await
                .unwrap();
            assert!(!server.1 .0.is_empty(), "over {connected}");
            assert!(!queue.has_pending(&edit.subject));
        }

        // Connecting by the new name is no new choice, and keeps the old one.
        store(old);
        assert!(Outbox::confirm_server(&db, &drive, new, false)
            .await
            .unwrap());
        assert_eq!(
            db.kv
                .get(Tree::PluginMeta, key.as_bytes())
                .unwrap()
                .unwrap(),
            new.as_bytes()
        );
        let other = "https://other.test";
        assert!(!Outbox::may_serve(&db, &drive, other, false).unwrap());

        // Removing it by either name forgets it.
        for origin in [old, new] {
            store(old);
            Outbox::forget_server(&db, origin).unwrap();
            assert_eq!(Outbox::drive_server(&db, &drive).unwrap(), None);
        }

        // Only this name.
        for untouched in [
            "https://node2.atomicserver.eu",
            "http://node1.atomicserver.eu",
            "https://atomicserver.eu",
        ] {
            assert_eq!(public_node_origin(untouched), untouched);
        }
    }

    #[tokio::test]
    async fn another_server_gets_the_edits_the_old_one_refused() {
        let db = Db::init_temp("outbox_refused_then_moved").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        let other = db.create_drive("Second").await.unwrap();
        let bob = db.with_own_agent(Some(Agent::new(Some("Bob")).unwrap()));
        let (a, b) = ("https://a.test", "https://b.test");
        for (db, drive) in [(&db, &drive), (&db, &other), (&bob, &drive)] {
            Outbox::confirm_server(db, drive, a, true).await.unwrap();
        }
        let parked = |subject: &str, drive: &str| OutboxEntry {
            subject: subject.into(),
            drive: Some(pure(drive)),
            enqueued_at: 0,
            generation: 1,
            base_version: None,
            envelope_json: Some("{}".into()),
            destroy: true,
            failures: BLOCK_AFTER_FAILURES,
            last_attempt_at: Some(crate::utils::now()),
            last_error: Some("No write right".into()),
            last_code: Some(error_code::UNAUTHORIZED_WRITE),
            retried: false,
            blocked: true,
        };
        let (mine, elsewhere) = (
            parked("did:ad:mine", &drive),
            parked("did:ad:other", &other),
        );
        let queue = Outbox::new(db.clone());
        let bobs = Outbox::new(bob.clone());
        queue.put(&mine).unwrap();
        queue.put(&elsewhere).unwrap();
        bobs.put(&mine).unwrap();

        // Confirming the same server is no reason to try again.
        Outbox::confirm_server(&db, &drive, a, true).await.unwrap();
        assert_eq!(queue.get(&mine.subject).unwrap().unwrap(), mine);

        Outbox::confirm_server(&db, &drive, b, true).await.unwrap();
        let entry = queue.get(&mine.subject).unwrap().unwrap();
        assert!(!entry.blocked);
        assert_eq!((entry.failures, entry.last_error), (0, None));
        assert_eq!(queue.get(&elsewhere.subject).unwrap().unwrap(), elsewhere);
        assert_eq!(bobs.get(&mine.subject).unwrap().unwrap(), mine);
        let mut server = At(b, Recording::default());
        Outbox::drain_drives(&db, &mut server, [&drive])
            .await
            .unwrap();
        assert_eq!(server.1 .0.len(), 1, "sent at once, without a new edit");
        assert!(!queue.has_pending(&mine.subject));
    }

    #[tokio::test]
    async fn the_person_hears_why_an_edit_waits() {
        let db = Db::init_temp("outbox_undelivered").await.unwrap();
        let (_, drive) = db.setup("Alice").await.unwrap();
        let node = AtomicNode::from_db(db.clone());
        let queue = node.outbox();
        let (a, b) = ("https://a.test", "https://b.test");
        let why = async |origin| {
            Outbox::undelivered(&db, origin)
                .await
                .unwrap()
                .unwrap_or_default()
        };
        crate::host::create::create_resource_of_class(
            &node,
            &crate::host::NoPush,
            &drive,
            urls::FOLDER,
            "note",
        )
        .await
        .unwrap();

        // On this device alone, by choice: nothing to report.
        assert_eq!(why(None).await, "");
        assert!(why(Some(a)).await.contains("only on this device"));
        // Its server is offline: normal, it goes out later.
        Outbox::confirm_server(&db, &drive, a, true).await.unwrap();
        assert_eq!(why(Some(a)).await, "");
        // The app uses another server, or none at all.
        assert!(why(Some(b)).await.contains("waiting for https://a.test"));
        assert!(why(None).await.contains("waiting for https://a.test"));

        // A refusal that retrying cannot fix.
        for mut entry in queue.entries().unwrap() {
            entry.blocked = true;
            entry.last_error = Some("No write right".into());
            queue.put(&entry).unwrap();
        }
        assert!(why(Some(a)).await.contains("refused: No write right"));
        for entry in queue.entries().unwrap() {
            queue.clear(&entry.subject).unwrap();
        }
        assert_eq!(why(Some(b)).await, "");

        // A delete queued by a version that recorded no drive, and an edit of
        // a resource that has no parent left.
        let mut orphan = Resource::new("did:ad:orphan".into());
        orphan
            .set_unsafe(urls::NAME.into(), Value::String("orphan".into()))
            .unwrap();
        db.add_resource_opts(&orphan, false, false, true)
            .await
            .unwrap();
        for (subject, destroy) in [("did:ad:gone", true), ("did:ad:orphan", false)] {
            let entry = OutboxEntry {
                subject: subject.into(),
                drive: None,
                enqueued_at: 0,
                generation: 1,
                base_version: None,
                envelope_json: destroy.then(|| "{}".into()),
                destroy,
                failures: 0,
                last_attempt_at: None,
                last_error: None,
                last_code: None,
                retried: false,
                blocked: false,
            };
            queue.put(&entry).unwrap();
            assert!(why(Some(a)).await.contains("for which drive"), "{subject}");
            let mut hub = Recording::default();
            Outbox::drain_drives(&db, &mut hub, [&drive]).await.unwrap();
            assert!(hub.0.is_empty(), "never sent along with another drive");
            queue.clear(subject).unwrap();
        }
    }

    #[tokio::test]
    async fn app_agent_commits_queue_under_the_app_prefix_and_drain_signed_by_the_app() {
        let device = Db::init_temp("outbox_app_signer").await.unwrap();
        let (alice, drive) = device.setup("Alice").await.unwrap();
        let app = Agent::new(Some("App")).unwrap();
        let key = crate::db::app_agent::AppAgentKey::new(&drive, "did:ad:the-app");
        device
            .set_app_agent(
                &key,
                &crate::db::app_agent::AppAgent::new(
                    app.subject.to_string(),
                    app.build_secret().unwrap(),
                    0,
                ),
            )
            .unwrap();
        let subject = device
            .create_resource(urls::FOLDER, &drive, "note", None)
            .await
            .unwrap();
        let mut resource = device.get_resource(&subject.as_str().into()).await.unwrap();
        resource
            .set(
                urls::NAME.into(),
                Value::String("by the app".into()),
                &device,
            )
            .await
            .unwrap();
        let by_app = resource.save_as(&app, &device).await.unwrap();

        // Not the default agent's to deliver; the app's outbox takes it.
        let default_outbox = Outbox::new(device.clone());
        assert!(!default_outbox.mark_dirty(&by_app).await.unwrap());
        let app_outbox = Outbox::for_signer(device.clone(), app.clone());
        assert!(app_outbox.mark_dirty(&by_app).await.unwrap());
        assert!(default_outbox.entries().unwrap().is_empty());
        assert_eq!(app_outbox.entries().unwrap().len(), 1);
        assert!(app_outbox.has_pending(&subject));
        assert!(!default_outbox.has_pending(&subject));
        assert_eq!(
            raw::entries(&device, &app.subject.to_string())
                .unwrap()
                .len(),
            1
        );
        assert!(raw::entries(&device, &alice.subject.to_string())
            .unwrap()
            .is_empty());
        assert!(Outbox::any_pending(&device));

        // drain_all reaches the app's queue and signs as the app.
        assert_eq!(device.app_agent_keys().len(), 1);
        let mut transport = Recording::default();
        let report = drain(&device, &mut transport).await.unwrap();
        assert_eq!(report.sent, 1, "{report:?}");
        assert_eq!(report.remaining, 0, "{report:?}");
        assert_eq!(transport.0.len(), 1);
        let wire: serde_json::Value = serde_json::from_str(&transport.0[0]).unwrap();
        let signer = wire[urls::SIGNER].as_str().unwrap();
        assert_eq!(pure(signer), pure(&app.subject.to_string()));
        assert!(!Outbox::any_pending(&device));

        // A revoked key is not drained any more.
        device.delete_app_agent(&key).unwrap();
        assert!(device.app_agent_keys().is_empty());
    }
}
